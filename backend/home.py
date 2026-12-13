"""Compose the home-network adapters around the original API and state store."""
import hashlib
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import threading
import time

import integrations
import local
import switch
import updates
from home_actions import HomeActions, HomeSwitch
from home_diag import HomeDiag
from home_dns import HomeAdGuard
from home_firewall import HomeFirewall
from home_journal import Journal, RouterChange, uci_batch
from home_proxy import NpmProxy
from home_services import HomeUnraid, HomeVPS, Kuma, Tailscale
from openwrt import OpenWrt, OpenWrtDevices, uci_rows
from sshlink import SSHLink, sections
from store import Accumulator, DB, State


def field(label, secret=False):
    return (label, "secret" if secret else "text", "")


SSH_FIELDS = {"host": field("SSH-Host"), "port": field("SSH-Port"), "username": field("SSH-Benutzer"),
              "identity_file": field("Schlüsseldatei"), "known_hosts": field("Datei mit gepinntem Hostschlüssel"),
              "password_file": field("Passwortdatei", True), "password": field("Passwort", True)}

HOME_SCHEMA = {
    "openwrt": {"label": "OpenWrt", "core": True, "desc": "Router · System, Interfaces, nlbwmon, fw4 und DHCP über SSH",
                "fields": SSH_FIELDS},
    "wifi": {"label": "WLAN", "desc": "Router · Clients und Funkdaten über ubus und iwinfo", "fields": {}},
    "unraid": {"label": "Unraid", "desc": "Docker, Speicher, ZFS, SSH und optional die GraphQL-API",
               "fields": {**SSH_FIELDS, "url": field("GraphQL-URL"), "key": field("API-Schlüssel", True)}},
    "adguard": {"label": "AdGuard Home", "desc": "Query-Log, Filter, DNS-Wege und Rewrites",
                "fields": {"url": field("URL"), "user": field("Benutzer"), "pass": field("Passwort", True),
                           "querylog_dir": field("Lokales Protokollverzeichnis"), "config_file": field("Lokale YAML-Datei"),
                           "remote_querylog_dir": field("Protokollverzeichnis auf Unraid"),
                           "remote_config_file": field("YAML-Datei auf Unraid"),
                           "dnscrypt_toml": field("Optionale DNSCrypt-TOML-Datei"),
                           "dnscrypt_query_log": field("Optionales DNSCrypt-Abfrageprotokoll (TSV)")}},
    "kuma": {"label": "Uptime Kuma", "desc": "Monitoring über Prometheus oder lesend über die Kuma-Datenbank",
             "fields": {"url": field("URL"), "api_key": field("Metriken-API-Schlüssel", True),
                        "db": field("SQLite-Datei auf Unraid"), "user": field("Socket.IO Benutzer"),
                        "pass": field("Socket.IO Passwort", True)}},
    "npm": {"label": "Nginx Proxy Manager", "desc": "Proxy-Hosts auf dem VPS über die NPM-API",
            "fields": {"url": field("API-URL auf dem VPS (eigene Adresse, z. B. http://127.0.0.1:81)"), "user": field("Benutzer"), "pass": field("Passwort", True),
                       "db": field("SQLite-Datei auf dem VPS"), "answer_ip": field("Zieladresse für DNS-Rewrites")}},
    "vps": {"label": "VPS", "desc": "WireGuard, Schnittstellen und Firewall über Unraid und den netdash-Helfer",
            "fields": {"alias": field("SSH-Alias auf Unraid"), "host": field("Öffentliche Adresse"), "name": field("Name")}},
    "tailscale": {"label": "Tailscale", "desc": "Peers und Status über die Tailscale-CLI auf Unraid", "fields": {}},
    "switch": {"label": "Realtek", "desc": "Ports, MAC-Tabelle und VLANs über die Realtek-Web-API",
               "fields": {"url": field("URL"), "user": field("Benutzer"), "pass": field("Passwort", True),
                          "password_file": field("Passwortdatei", True), "name": field("Name"),
                          "protected_ports": field("Ports für den Verwaltungsweg"), "uplink": field("Uplink-Port")}},
}


def home_auth(config, user, password):
    if len(user) > 64 or len(password) > 1024 or not config:
        return False
    try:
        expected = bytes.fromhex(config["hash"])
        actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(config["salt"]), n=16384, r=8, p=1)
        return hmac.compare_digest(user.encode(), config["user"].encode()) and hmac.compare_digest(actual, expected)
    except (KeyError, ValueError, TypeError):
        return False


class HomeUpdates(updates.Updates):
    def __init__(self, app, log):
        super().__init__(app, log)
        self.lock = threading.Lock()

    def collect(self, force=False):
        with self.lock:
            self._unraid(force)
            self._switch(force)
            try:
                raw = self.app.router.command("apk list --upgradable 2>/dev/null")
                latest = raw.splitlines()
                board = self.app.ifaces.board.get("release", {})
                self._put({"id": "openwrt", "kind": "openwrt", "name": "OpenWrt · Router", "own": True,
                           "current": board.get("version"), "latest": None, "update": bool(latest),
                           "note": f"{len(latest)} Paketupdates laut lokalem apk-Index"})
            except Exception as e:
                self._fail("openwrt", "OpenWrt · Router", "openwrt", type(e).__name__)
            raw = self.app.state.get("container_updates")
            try:
                status = json.loads(raw or "{}")
            except ValueError:
                status = {}
            counts = {"true": 0, "false": 0}
            for value in status.values() if isinstance(status, dict) else []:
                val = str(value.get("status") if isinstance(value, dict) else value).lower()
                if val in counts:
                    counts[val] += 1
            containers = (self.app.state.get("unraid") or {}).get("containers", [])
            if containers:
                self._put({"id": "containers", "name": "Unraid · Docker", "kind": "container",
                           "current": f"{len(containers)} Container", "latest": None,
                           "update": bool(counts["false"]) if sum(counts.values()) else None,
                           "note": f'{counts["false"]} Updates · {counts["true"]} aktuell laut Unraid' if sum(counts.values())
                           else "Abgleich über Unraid → Docker → Check for Updates"})
            self.app.state.put("updates", list(self.items.values()))


def home_app_type(base, log):
    class HomeApp(base):
        home = True
        router_ips = frozenset(("192.168.1.1", "192.168.2.1", "192.168.6.1"))

        def __init__(self):
            integrations.SCHEMA = HOME_SCHEMA
            self.secrets = integrations.load()
            self.state = State()
            self.db = DB()
            self.opn = None
            self.read_only = os.environ.get("NETDASH_WRITE") != "1"
            self.acc_dev = Accumulator(self.db, "traffic", ["up", "down"], "mac")
            self.acc_if = Accumulator(self.db, "iftraffic", ["rx", "tx"], "ifname")
            self.acc_dns = Accumulator(self.db, "dns", ["queries", "blocked"], "mac")
            self.router = SSHLink(self.config("openwrt"))
            self.unraid_ssh = SSHLink(self.config("unraid"))
            self.ifaces = self.traffic = self.system = OpenWrt(self, self.router)
            self.devices = OpenWrtDevices(self, self.ifaces)
            self.journal = Journal()
            self.fw = HomeFirewall(self)
            self.adguard = HomeAdGuard(self, self.config("adguard"))
            self.unraid = HomeUnraid(self, self.config("unraid"))
            self.vps = HomeVPS(self, self.config("vps"))
            self.proxy = NpmProxy(self, self.config("npm"), self.config("adguard"))
            self.switch = HomeSwitch(self, self.switch_config(self.config("switch")))
            self.switch.uplink = self.config("switch").get("uplink") or "TE1"
            self.kuma = Kuma(self, self.config("kuma"))
            self.tailscale = Tailscale(self)
            self.actions = HomeActions(self)
            self.diag = HomeDiag(self)
            self.updates = HomeUpdates(self, log)
            self.fail_log = {}
            self.totals = {"today": {}, "month": {}, "if_today": {}, "if_month": {}}
            self.sw_uplink = self.switch.uplink

        def config(self, name):
            return self.secrets.get(name) or {}

        @staticmethod
        def switch_config(cfg):
            cfg = cfg.copy()
            if cfg.get("password_file"):
                try:
                    cfg["pass"] = Path(cfg["password_file"]).read_text(encoding="utf-8-sig").rstrip("\r\n")
                except OSError:
                    pass
            return cfg

        def authenticate(self, user, pw):
            return home_auth(self.config("login"), user, pw)

        def safe_refresh(self, fn, key):
            try:
                fn()
            except Exception as exc:
                self.state.fail(key, str(exc))

        def start(self):
            for args in [
                ("openwrt", 10, self.ifaces.network, 0, "openwrt"),
                ("router_system", 3, self.ifaces.counters, 1, "openwrt"),
                ("router_board", 60, self.ifaces.slow, 0, "openwrt"),
                ("firewall", 15, self.fw.collect, 1, "openwrt"),
                ("fwlog", 5, self.fw.collect_log, 0, "openwrt"),
                ("wifi", 7, self.ifaces.wifi, 0, "openwrt"),
                ("dns_log", 5, self.adguard.collect_log, 5, "adguard"),
                ("dns_live", 3, self.adguard.collect_live, 3, "adguard"),
                ("adguard", 30, self.adguard.collect_api, 0, "adguard"),
                ("dns_router", 30, self.adguard.collect_router, 3, "openwrt"),
                ("unraid", 15, lambda: self.unraid.collect(), 0, "unraid"),
                ("kuma", 25, lambda: self.kuma.collect(), 4, "kuma"),
                ("npm", 60, lambda: self.proxy.collect(), 4, "npm"),
                ("tailscale", 20, self.tailscale.collect, 2, "tailscale"),
                ("switch", 25, lambda: self.switch.collect(), 2, "switch"),
                ("switch_links", 5, lambda: self.switch.poll_links(), 8, "switch"),
                ("vps", 30, lambda: self.vps.collect(), 2, "vps"),
                ("vps_if", 10, lambda: self.vps.collect_ifaces(), 4, "vps"),
                ("diag_tools", 90, self.diag_tools, 4, None),
                ("updates", 1800, self.updates.collect, 15, None),
                ("totals", 25, self.compute_totals, 2, None),
                ("prune", 86400, self.db.prune, 600, None),
            ]:
                self.every(*args)

        def diag_tools(self):
            result = {}
            for name, ssh in (("router", self.router), ("unraid", self.unraid_ssh)):
                try:
                    cmds = ssh.command("for c in tcpdump speedtest; do command -v \"$c\" 2>/dev/null || true; done")
                except RuntimeError:
                    continue
                avail = [ln.rsplit("/", 1)[-1] for ln in cmds.splitlines()]
                result["speedtest_" + name] = "speedtest" in avail
                if name == "router":
                    result["tcpdump"] = "tcpdump" in avail
            self.state.put("diag_tools", result)

        def wifi_action(self, body):
            ssid = body.get("ssid")
            command = body.get("cmd")
            mac = local.norm_mac(body.get("mac"))
            client = (self.state.get("unifi") or {}).get("clients", {}).get(mac, {})
            if command == "kick-sta":
                dev = client.get("device") or ""
                if not mac or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,20}", dev):
                    raise ValueError("WLAN-Gerät ist nicht verbunden")
                self.router.run("ubus", "call", "hostapd." + dev, "del_client",
                                json.dumps({"addr": mac, "reason": 5, "deauth": True, "ban_time": 0}))
                with self.journal.lock:
                    self.journal.note("WLAN getrennt · " + mac)
                return {}
            if command in ("block-sta", "unblock-sta") and not mac:
                raise ValueError("MAC-Adresse ungültig")
            if not command and (not isinstance(ssid, str) or not isinstance(body.get("enabled"), bool)):
                raise ValueError("WLAN und Zustand auswählen")
            data = sections(self.router.command(
                "echo @hash; sha256sum /etc/config/wireless; echo @config; "
                r"uci show wireless | grep -E '^wireless\.[^.]+=(wifi-iface|wifi-device)$|\.(ssid|disabled|macfilter|maclist)='; echo @end"))
            rows = uci_rows(data["config"], "wireless")
            commands = []
            for key, row in rows.items():
                if row["type"] != "wifi-iface":
                    continue
                path = "wireless." + key
                filtered = row.get("macfilter")
                listed = row.get("maclist", "").lower().split()
                if not command and row.get("ssid") == ssid:
                    value = "0" if body["enabled"] else "1"
                    commands.append(("set", path + ".disabled=" + value))
                elif command == "block-sta" and row.get("ssid") == client.get("essid") and client:
                    if filtered == "allow" or (filtered != "deny" and listed):
                        raise ValueError("Vorhandene WLAN-Zugriffsliste bitte in LuCI verwalten")
                    if mac not in listed:
                        commands += [("set", path + ".macfilter=deny"), ("add_list", path + ".maclist=" + mac)]
                elif command == "unblock-sta" and filtered == "deny" and mac in listed:
                    commands.append(("del_list", path + ".maclist=" + mac))
            if not commands:
                raise ValueError("WLAN oder Gerät für diese Änderung nicht gefunden")
            change = RouterChange(self.router, {"wireless": data["hash"].split()[0]}, uci_batch(commands, "wireless"))
            self.journal.apply("WLAN · " + (ssid or mac), change)
            return {}

        def test_integration(self, name, cfg):
            try:
                if name in ("openwrt", "unraid"):
                    ssh = SSHLink(cfg)
                    raw = ssh.command("ubus call system board" if name == "openwrt" else "cat /etc/unraid-version")
                    return True, "Verbunden · " + (json.loads(raw).get("model", "") if name == "openwrt" else raw.split("=")[-1].strip())
                if name == "adguard":
                    ag = HomeAdGuard(self, cfg)
                    if ag.auth:
                        return True, "Verbunden · " + str(ag.api("/control/status").get("version") or "AdGuard Home")
                    if cfg.get("querylog_dir") or cfg.get("remote_querylog_dir"):
                        return True, "Lesender Zugriff auf das Query-Log konfiguriert"
                    raise RuntimeError("AdGuard URL und Zugang oder Protokollverzeichnis eintragen")
                if name == "kuma":
                    k = Kuma(self, cfg)
                    if cfg.get("api_key"):
                        return True, str(len(k.metrics())) + " Monitore"
                    self.unraid_ssh.run("sqlite3", "-readonly", cfg["db"], "SELECT count(*) FROM monitor")
                if name == "npm":
                    return True, str(len(NpmProxy(self, cfg, {}).rows())) + " Proxy-Hosts"
                if name == "switch":
                    sw = switch.Switch(State(), self.devices, self.switch_config(cfg))
                    return True, "Verbunden · " + str(sw.sysinfo()["fwVer"])
                if name == "vps":
                    return True, HomeVPS(self, cfg).shell("hostname").strip()
                if name == "tailscale":
                    data = json.loads(self.unraid_ssh.run("tailscale", "status", "--json"))
                    return True, str(len(data.get("Peer") or {})) + " Peers"
                if name == "wifi":
                    return True, str(len(self.router.command("ubus list 'hostapd.*'").splitlines())) + " WLAN-Schnittstellen"
                return True, "Verbunden"
            except Exception as e:
                return False, str(e)[:180]

        def apply_integration(self, name):
            if self.journal.pending and name in ("switch", "openwrt"):
                raise ValueError("Eine Änderung wartet noch auf Bestätigung")
            self.secrets = integrations.load()
            cfg = self.config(name)
            if name == "openwrt":
                self.router = self.ifaces.ssh = SSHLink(cfg)
            elif name == "unraid":
                self.unraid_ssh = SSHLink(cfg)
                self.unraid = HomeUnraid(self, cfg)
            elif name == "adguard":
                self.adguard.set_cfg(cfg)
                self.proxy.ag = cfg
            elif name == "npm":
                self.proxy = NpmProxy(self, cfg, self.config("adguard"))
            elif name == "vps":
                self.vps = HomeVPS(self, cfg)
            elif name == "kuma":
                self.kuma = Kuma(self, cfg)
            elif name == "switch":
                self.switch = HomeSwitch(self, self.switch_config(cfg))
                self.switch.uplink = cfg.get("uplink") or "TE1"
            if not self.enabled(name):
                sections_to_remove = {"tailscale": ("netbird",), "wifi": ("wifi", "unifi"), "kuma": ("gatus",),
                                      "adguard": ("adguard", "dns_flow", "dns_top", "dns_names", "dns_clients"),
                                      "switch": ("switch",), "vps": ("vps", "vps_ifaces"),
                                      "unraid": ("unraid", "unraid_wg", "services")}.get(name, ())
                with self.state.lock:
                    for section in sections_to_remove:
                        self.state.sections.pop(section, None)

        def build_devices(self):
            out = super().build_devices()
            self.sw_uplink = self.config("switch").get("uplink") or self.sw_uplink or "TE1"
            self.switch.uplink = self.sw_uplink
            for dev in out:
                dev.update(self.adguard.device_path(dev))
                data = self.ifaces.nlbw.get(dev["mac"])
                if data:
                    dev["month_up"], dev["month_down"] = data["tx_bytes"], data["rx_bytes"]
                if dev.get("wifi"):
                    dev["wifi"]["radio"] = "ng" if dev["wifi"]["radio"] == "ng" else "na"
                if self.state.get("unraid") and self.unraid.host() == dev["ip"]:
                    dev["vendor"] = "Unraid"
            return out

        def build_full(self):
            data = super().build_full()
            data["setup"] = {"opnsense_api": bool(self.config("openwrt").get("host")), "home": True,
                             "read_only": self.read_only, "npm_write": self.proxy.configured(),
                             "kuma_write": bool(self.config("kuma").get("user") and self.config("kuma").get("pass"))}
            # "today" counts are complete only after netdash has been running since midnight
            data["traffic_since"] = self.db.kv_get("traffic_since")
            for key in ("dns_flow", "modem", "unraid_wg", "wifi", "diag_tools", "public_ip"):
                data[key] = self.state.get(key)
            data["sources"]["unifi"] = data["sources"].get("wifi")
            data["sources"]["netbird"] = data["sources"].get("tailscale")
            for i in data["interfaces"]:
                original = self.ifaces.by_dev.get(i["device"], {})
                for name in ("addr4", "addr6", "media", "status"):
                    i[name] = original.get(name)
            if tailnet := self.state.get("unraid_tailnet"):
                key = tailnet["device"]
                today = self.totals["if_today"].get(key, (0, 0))
                month = self.totals["if_month"].get(key, (0, 0))
                data["interfaces"].append({**tailnet, "today_rx": today[0], "today_tx": today[1],
                                           "month_rx": month[0], "month_tx": month[1]})
            return data

        def build_fast(self):
            data = super().build_fast()
            if tailnet := self.state.get("unraid_tailnet"):
                data["if"][tailnet["device"]] = [tailnet["rx"], tailnet["tx"]]
            if live := self.state.get("dns_live"):
                data["dns_live"] = live
            return data

        def collect_firewall(self):
            return {"entries": self.fw.advanced(), "txn": self.fw.txn()}

    return HomeApp
