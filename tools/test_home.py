"""Offline regressions for the Heimnetz adapters. No hardware connections."""
import datetime
import hashlib
import importlib.machinery
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from home_actions import HomeActions, HomeSwitch
from home_dns import HomeAdGuard
from home_firewall import HomeFirewall
from home_journal import Journal, RouterChange, uci_batch
from home_proxy import NpmProxy
from home_routes import post
from home_services import HomeUnraid, Kuma
from openwrt import uci_rows
from store import State


class ConfigTarget:
    def __init__(self):
        self.saved = {}
        self.running = {}
        self.watchdog = False

    def run(self, *args, **kwargs):
        if len(args) > 6:
            self.watchdog = True
            self.pending_key = args[4]
            self.running[args[-1].split(":")[0]] = kwargs["stdin"]
        else:
            assert args[-1] == self.pending_key
            if args[-2] == "confirm":
                self.saved = self.running.copy()
            else:
                self.running = self.saved.copy()
            self.watchdog = False

    def deadline(self):
        if self.watchdog:
            self.running = self.saved.copy()
            self.watchdog = False


class RouterJournalTests(unittest.TestCase):
    def setUp(self):
        self.target = ConfigTarget()
        self.journal = Journal()
        self.addCleanup(self.journal.clear)

    def configure(self):
        cmd = uci_batch([("set", "firewall.test=rule"), ("set", "firewall.test.name=VLAN 'Gast'")], "firewall")
        self.journal.apply("Test", RouterChange(self.target, {"firewall": hashlib.sha256(b"").hexdigest()}, cmd), arm=False)

    def test_commit_requires_browser(self):
        self.configure()
        self.assertNotEqual(self.target.running, self.target.saved)
        self.assertTrue(self.target.watchdog)
        self.assertEqual(self.journal.txn()["status"], "applied")
        self.journal.confirm()
        self.assertEqual(self.target.running, self.target.saved)
        self.assertFalse(self.target.watchdog)

    def test_remote_watchdog_restores_when_dashboard_stops(self):
        self.configure()
        self.journal.clear()
        self.target.deadline()
        self.assertEqual(self.target.running, self.target.saved)

    def test_revert_and_concurrent_change(self):
        self.configure()
        with self.assertRaises(ValueError):
            self.configure()
        self.journal.revert()
        self.assertEqual(self.target.running, self.target.saved)

    def test_firewall_keeps_unedited_ipv6_rules_and_order(self):
        db = Mock()
        cfg = "firewall.lan=zone\nfirewall.lan.name='lan'\nfirewall.wan=zone\nfirewall.wan.name='wan'\n"
        cfg += "firewall.@rule[0]=rule\nfirewall.@rule[0].name='Alpha'\nfirewall.@rule[0].dest_ip='2001:db8::/64'\n"
        cfg += "firewall.@rule[1]=rule\nfirewall.@rule[1].name='Beta'\n"
        router = Mock(command=Mock(return_value="@hash\nabc /etc/config/firewall\n@config\n" + cfg + "@end"))
        fw = HomeFirewall(NS(router=router, state=State(), db=db, journal=self.journal))
        fw.collect()
        a, b = fw.rules()
        fw.move(b["uuid"], a["uuid"])
        fw.toggle(a["uuid"], False)
        self.assertEqual([r["description"] for r in fw.rules()], ["Beta", "Alpha"])
        self.assertEqual(fw.rules()[1]["destination"], "2001:db8::/64")
        self.assertEqual(fw.commands[1], ("set", "firewall.@rule[1].enabled=0"))

    def test_uci_lists_parse_without_printing_values(self):
        self.assertEqual(uci_rows("firewall.lan=zone\nfirewall.lan.network='lan' 'client'", "firewall")["lan"]["network"], "lan client")


class SwitchTests(unittest.TestCase):
    def test_switch_persists_after_confirm_and_timeout_restores(self):
        from home_actions import SwitchChange

        sw = Mock()
        sw.sysinfo.return_value = {"sysMac": "xx"}
        method = Mock()
        j = Journal()
        self.addCleanup(j.clear)
        with patch("switch.Switch.save_config") as persist:
            j.apply("VLAN", SwitchChange(sw, method, ("MGE1", 1, []), ("MGE1", 2, [6])), arm=False)
            method.assert_called_once_with("MGE1", 2, [6])
            persist.assert_not_called()
            j.confirm()
            persist.assert_called_once_with(sw)
            j.apply("VLAN", SwitchChange(sw, method, ("MGE1", 2, [6]), ("MGE1", 1, [])), arm=False)
            j.expire(force=True)
            method.assert_called_with("MGE1", 2, [6])
            self.assertEqual(persist.call_count, 2)

    def test_management_ports_and_confirmation_are_enforced(self):
        sw = HomeSwitch.__new__(HomeSwitch)
        sw.protected = {"MGE2", "TE1"}
        sw.uplink = "TE1"
        for name, confirm in (("MGE2", True), ("TE1", True), ("MGE1", False)):
            with self.assertRaises(ValueError):
                sw.verify_write(name, confirm)
        sw.verify_write("MGE1", True)


class DnsTests(unittest.TestCase):
    def test_log_resumes_after_partial_line_and_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = State()
            db = Mock()
            db.kv_get.side_effect = lambda _, default: default
            begin = time.time() - 10
            devices = NS(lock=threading.Lock(), ip2mac={"2001:db8::2": "aa"})
            app = NS(state=state, db=db, devices=devices, acc_dns=Mock(), ifaces=NS(own_ips={"192.168.1.1"}),
                     router_ips=set(), unraid_ssh=None, enabled=lambda _: True)
            ag = HomeAdGuard(app, {"querylog_dir": tmp})
            ag.set_dns_config({"dns": {"upstream_dns": ["https://dns10.quad9.net/dns-query"]}})
            current = Path(tmp) / "querylog.json"

            def query(i, **kwargs):
                row = {"T": datetime.datetime.fromtimestamp(begin + i, datetime.timezone.utc).isoformat(),
                       "IP": "2001:db8::2", "QH": "example.org", "QT": "AAAA", "Elapsed": 2000000, **kwargs}
                return json.dumps(row).encode() + b"\n"

            second = query(2, Cached=True)
            current.write_bytes(query(1, Upstream="https://dns10.quad9.net:443/dns-query") + second[:22])
            ag.collect_log()
            self.assertEqual(state.get("dns_flow")["total"], 1)
            with current.open("ab") as f:
                f.write(second[22:] + query(3, IP="192.168.1.1", Upstream="https://dns10.quad9.net:443/dns-query"))
            current.rename(current.with_suffix(".json.1"))
            last = query(4, Upstream="https://dns.nextdns.io/example")
            ag.auth = "local-test"
            ag.api = Mock(return_value={"data": [{
                "time": json.loads(last)["T"], "client": "2001:db8::2", "question": {"name": "example.org.", "type": "AAAA"},
                "upstream": "https://dns.nextdns.io/example", "reason": "NotFilteredNotFound", "status": "NOERROR", "elapsedMs": "2",
            }]})
            ag.collect_live()
            live_id = state.get("dns_live")["recent"][0]["id"]
            current.write_bytes(last)
            ag.collect_log()
            flow = state.get("dns_flow")
            self.assertEqual(flow["recent"][0]["id"], live_id)
            self.assertEqual(len(flow["recent"]), 4)
            # a query forwarded by the router is a normal forward, not a fallback
            self.assertEqual(flow["counts"], {"forwarded": 2, "cache": 1, "blocked": 0, "local": 0, "special": 0,
                                              "fallback": 0, "nextdns": 1})
            self.assertEqual(sum(flow["win"]["counts"].values()), 4)
            self.assertEqual(flow["win"]["router"], 1)
            self.assertEqual(flow["p50"], 2)
            self.assertEqual(flow["routerQueries"], 1)
            self.assertEqual(flow["upstreamFallback"], 0)
            self.assertEqual(ag.device_detail("aa")["recent"][0]["kind"], "nextdns")
            ag.collect_log()
            self.assertEqual(state.get("dns_flow")["total"], 4)

    def test_kinds_follow_current_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = State()
            db = Mock()
            db.kv_get.side_effect = lambda _, default: default
            app = NS(state=state, db=db, devices=NS(lock=threading.Lock(), ip2mac={}), acc_dns=Mock(),
                     ifaces=NS(own_ips={"192.168.1.1", "127.0.0.1"}), router_ips={"192.168.1.1"}, unraid_ssh=None,
                     enabled=lambda _: True)
            state.put("unraid", {"containers": [
                {"name": "proxy-a", "state": "running", "ips": ["192.168.1.12"]},
                {"name": "vpn-exit", "image": "qmcgaw/gluetun", "state": "running", "status": "healthy", "ips": ["192.168.1.13"]},
                {"name": "proxy-b", "state": "running", "ips": [], "network_owner": "vpn-exit"}]})
            ag = HomeAdGuard(app, {"querylog_dir": tmp})
            ag.set_dns_config({
                "dns": {"upstream_dns": ["127.0.0.1:5353", "[/mask.icloud.com/]192.168.1.1"],
                        "fallback_dns": ["https://dns10.quad9.net/dns-query"]},
                "clients": {"persistent": [{"name": "iPad", "ids": ["192.168.2.50"],
                                            "upstreams": ["127.0.0.1:5353", "[/usher.ttvnw.net/]192.168.1.12"]}]},
                "filtering": {"rewrites": [{"domain": "a.example", "answer": "203.0.113.1"}]},
                "user_rules": ["|y.example^$dnsrewrite=NOERROR;A;192.168.1.13", "||ads.example^"]})
            ag.exits = {"vpn-exit": {"provider": "mullvad", "country": "Sweden", "city": None}}
            begin = time.time() - 6
            rows = [("192.168.2.10", "y.example", {"Result": {"Reason": 11}}),
                    ("192.168.2.10", "sub.y.example", {"Result": {"Reason": 11}}),
                    ("192.168.2.50", "usher.ttvnw.net", {"Upstream": "192.168.1.12:53"}),
                    ("192.168.2.50", "mask.icloud.com", {"Upstream": "192.168.1.1:53"}),
                    ("192.168.2.10", "a.example", {"Result": {"Reason": 9}}),
                    ("192.168.2.10", "x.example", {"Upstream": "https://dns10.quad9.net:443/dns-query"}),
                    ("127.0.0.1", "example.com", {"Upstream": "127.0.0.1:5353"})]
            (Path(tmp) / "querylog.json").write_bytes(b"".join(json.dumps({
                "T": datetime.datetime.fromtimestamp(begin + i, datetime.timezone.utc).isoformat(), "IP": ip, "QH": dom,
                "QT": "A", "Elapsed": 1000000, **extra}).encode() + b"\n" for i, (ip, dom, extra) in enumerate(rows)))
            ag.collect_log()
            flow = state.get("dns_flow")
            self.assertEqual({k: v for k, v in flow["counts"].items() if v},
                             {"special": 2, "local": 3, "fallback": 1, "forwarded": 1})
            # the rewrite to the ad proxy stays "local" but carries its target; an unrelated rule hit does not
            self.assertEqual(flow["win"]["targets"], {"192.168.1.12": 1, "192.168.1.1": 1, "192.168.1.13": 1})
            self.assertEqual([q.get("target") for q in flow["recent"] if q["domain"].endswith("y.example")], [None, "192.168.1.13"])
            self.assertEqual(flow["win"]["router"], 0)
            self.assertEqual([(s["target"], s["name"], s["router"]) for s in flow["special"]],
                             [("192.168.1.1", "Router", True), ("192.168.1.12", "proxy-a", False), ("192.168.1.13", "proxy-b", False)])
            proxy = flow["special"][2]
            self.assertEqual((proxy["rewrite"], proxy["count"], proxy["running"], proxy["domains"]), (True, 1, True, ["y.example"]))
            self.assertEqual(proxy["exit"], {"provider": "mullvad", "country": "Sweden", "city": None, "via": "vpn-exit", "ok": True})
            self.assertIn("Ausgang mullvad Sweden", next(h["detail"] for h in flow["hops"] if h["id"] == "sp:192.168.1.13"))
            self.assertEqual(flow["rewrites"], {"hosts": 1, "rules": 1})
            self.assertFalse(flow["nextdns"])


class RoutesTests(unittest.TestCase):
    def test_write_rejected_before_parsing_body_in_readonly_mode(self):
        handler = Mock(app=NS(read_only=True))
        for path in ("/api/firewall/apply", "/api/wifi/apply", "/api/switch/port", "/api/proxy", "/api/service",
                     "/api/kuma/monitor", "/api/vps/wg", "/api/adguard/domain"):
            self.assertTrue(post(handler, path, "admin"))
            self.assertEqual(handler.send_json.call_args.args[1], 403)
        handler.read_json.assert_not_called()

    def test_device_actions_pick_vlan_and_stage_reservation(self):
        mac = "12:34:56:78:90:ab"
        state = State()
        state.put("devices", {mac: {"netif": "br-lan.2", "networks": ["192.168.2.0/24", "2001:db8:2::/64"]}})
        journal, router = Mock(lock=threading.RLock()), Mock()
        router.command.return_value = "@hash\nabc /etc/config/dhcp\n@config\n@end"
        app = NS(state=state, router=router, ifaces=NS(own_ips=set()),
                 devices=NS(ip2mac={}), journal=journal, fw=Mock())
        actions = HomeActions(app)
        actions.wol(mac)
        router.run.assert_called_with("etherwake", "-i", "br-lan.2", "-b", mac)
        actions.static(mac, "2001:db8:2::1234", "test")
        change = journal.apply.call_args.args[1]
        self.assertEqual(change.packages, {"dhcp": "abc"})
        self.assertIn(".hostid=1234", change.batch)
        with self.assertRaises(ValueError):
            actions.static(mac, "2001:db8:6::1234", "test")

    def test_container_actions_only_target_known_local_container(self):
        state = State()
        state.put("unraid", {"containers": [{"name": "test-container"}, {"name": "netdash"}]})
        app = NS(state=state, unraid_ssh=Mock())
        un = HomeUnraid(app, {})
        for action in ("start", "stop", "restart"):
            self.assertTrue(un.action("test-container", action))
            app.unraid_ssh.run.assert_called_with("docker", action, "--", "test-container", timeout=45)
        with self.assertRaises(ValueError):
            un.action("netdash", "stop")


class IntegrationWritesTests(unittest.TestCase):
    def test_proxy_creation_compensates_for_rewrite_failure(self):
        p = NpmProxy(Mock(), {"answer_ip": "192.0.2.2"}, {})
        p.api = Mock(side_effect=[{"id": 3}, {}])
        p.add_rewrite = Mock(side_effect=RuntimeError("AdGuard unavailable"))
        with self.assertRaises(RuntimeError):
            p.create("app.example.org", "2001:db8::10", 443, https=True)
        req, rollback = p.api.call_args_list
        self.assertEqual(req.args[:2], ("POST", "/nginx/proxy-hosts"))
        self.assertEqual(req.args[2]["forward_host"], "2001:db8::10")
        self.assertEqual(rollback.args, ("DELETE", "/nginx/proxy-hosts/3"))

    def test_kuma_writes_use_socket_api(self):
        client = Mock()
        client.call.side_effect = [{"ok": True}, {"ok": True, "monitorID": 8}]
        with patch("socketio.Client", return_value=client):
            k = Kuma(Mock(), {"url": "http://127.0.0.1", "user": "mock", "pass": "mock"})
            result = k.update({"action": "add", "name": "Test", "url": "http://[2001:db8::1]/", "interval": 45})
        self.assertEqual(result["id"], 8)
        self.assertEqual(client.call.call_args.args[0], "add")
        self.assertEqual(client.call.call_args.args[1]["interval"], 45)
        client.disconnect.assert_called_once()


class VpsForwardTests(unittest.TestCase):
    def test_ipv6_and_ipv4_rules_are_separate(self):
        loader = importlib.machinery.SourceFileLoader("netdash_vps_test", str(ROOT / "extras" / "vps" / "netdash-vps"))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        module = importlib.util.module_from_spec(spec)
        with patch("subprocess.run", return_value=NS(stdout="[]")):
            loader.exec_module(module)
        fwds = [{"enabled": True, "proto": "tcp", "port": 8443, "to_port": 443, "to_ip": address, "comment": ""}
                for address in ("192.168.1.10", "2001:db8::67")]
        first, second = module.forward_table(fwds, 4), module.forward_table(fwds, 6)
        self.assertIn("192.168.1.10:443", first)
        self.assertIn("[2001:db8::67]:443", second)
        self.assertNotIn("2001:db8", first)
        self.assertNotIn("192.168.1", second)


if __name__ == "__main__":
    unittest.main()
