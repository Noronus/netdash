"""Home device and switch actions."""
import ipaddress
import re
import shlex
import threading

import actions
import switch
from home_journal import RouterChange, uci_batch
from openwrt import uci_rows
from sshlink import sections


class HomeActions(actions.Actions):
    def service(self, sid, action):
        return self.app.unraid.action(sid, action)

    def wol(self, mac):
        dev = self._device(mac)
        iface = dev.get("netif")
        if not iface or not re.fullmatch(r"br-lan\.\d+|lan\d+", iface):
            raise ValueError("LAN/VLAN des Geräts ist unbekannt")
        self.app.router.run("etherwake", "-i", iface, "-b", mac)
        with self.app.journal.lock:
            self.app.journal.note("Wake-on-LAN · " + mac)
        return {"ok": True, "result": f"Magic Packet an {mac} über {iface}"}

    def ping(self, mac):
        dev = self._device(mac)
        addresses = dev["ipv4"] + dev["ipv6"]
        if not addresses:
            raise ValueError("Keine IP-Adresse für dieses Gerät")
        out = []
        for ip in addresses[:4]:
            if ip.startswith("fe80:") and dev.get("netif"):
                ip += "%" + dev["netif"]
            try:
                raw = self.app.router.run("ping", "-6" if ":" in ip else "-4", "-c", "1", "-W", "2", ip)
                match = re.search(r"time[=<]([\d.]+)", raw)
                out.append({"ip": ip, "ok": True, "ms": float(match[1]) if match else None})
            except RuntimeError:
                out.append({"ip": ip, "ok": False, "ms": None})
        result = next((x for x in out if x["ok"]), out[0])
        return {**result, "results": out, "sent": len(out), "received": sum(x["ok"] for x in out)}

    def static(self, mac, ip, hostname, descr=""):
        return self.dhcp_change(mac, ip, hostname)

    def unstatic(self, mac):
        return self.dhcp_change(mac, None, None)

    def dhcp_change(self, mac, ip, hostname):
        dev = self._device(mac)
        if ip:
            new_ip = ipaddress.ip_address(ip)
            if new_ip in {ipaddress.ip_address(a) for a in self.app.ifaces.own_ips} or not any(
                    new_ip in ipaddress.ip_network(n) for n in dev["networks"]):
                raise ValueError("Adresse muss im Gerätenetz liegen und verfügbar sein")
            owner = self.app.devices.ip2mac.get(str(new_ip))
            if owner and owner != mac:
                raise ValueError("Adresse ist bereits vergeben")
            if hostname and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,62}", hostname):
                raise ValueError("Hostname ungültig")
        data = sections(self.app.router.command(
            "echo @hash; sha256sum /etc/config/dhcp; echo @config; uci show dhcp; echo @end"))
        rows = uci_rows(data["config"], "dhcp")
        found = next((key for key, row in rows.items() if row["type"] == "host" and
                      mac in row.get("mac", "").lower().split()), None)
        path = "dhcp." + (found or "nd_" + mac.replace(":", ""))
        cmds = []
        if not ip:
            if not found:
                raise ValueError("Feste Zuordnung fehlt")
            if len(rows[found].get("mac", "").split()) > 1:
                raise ValueError("Zuordnung mit mehreren MAC-Adressen bitte in LuCI verwalten")
            cmds.append(("delete", path))
        else:
            if not found:
                cmds += [("set", path + "=host"), ("set", path + ".mac=" + mac)]
            if new_ip.version == 6:
                if new_ip.is_link_local or new_ip.is_multicast:
                    raise ValueError("Für DHCPv6 eine globale oder ULA-Adresse verwenden")
                # odhcpd stores the static host identifier, so a configured prefix can still change.
                hostid = format(int(new_ip) & ((1 << 64) - 1), "x")
                cmds.append(("set", path + ".hostid=" + hostid))
            else:
                cmds.append(("set", path + ".ip=" + str(new_ip)))
            if hostname:
                cmds.append(("set", path + ".name=" + hostname))
        self.app.journal.apply("DHCP-Zuordnung · " + mac, RouterChange(self.app.router,
                               {"dhcp": data["hash"].split()[0]}, uci_batch(cmds, "dhcp")))
        return {"ok": True, "txn": self.app.fw.txn()}

    def block(self, mac, on):
        dev = self._device(mac)
        fw = self.app.fw
        with fw.lock:
            if fw.commands:
                raise ValueError("Bitte zuerst die offenen Firewall-Änderungen übernehmen oder verwerfen")
            fw.collect()
            label = "Netdash: Internet " + mac
            key = next((k for k, r in fw.base.items() if r.get("name") == label), None)
            if on:
                if key:
                    fw.toggle(key, True)
                else:
                    network = self.app.ifaces.by_dev.get(dev.get("netif"), {}).get("ifname")
                    zone = next((r.get("name") for r in fw.base.values() if r["type"] == "zone" and
                                 network in (r.get("network") or "").split()), None)
                    if not zone or "wan" not in fw.zones():
                        raise ValueError("Firewall-Zone des Geräts oder WAN-Zone fehlt")
                    fw.begin()
                    fw.create_row("rule", {"name": label, "target": "REJECT", "src": zone, "dest": "wan",
                                           "src_mac": mac, "family": "any", "proto": "all"})
            elif key:
                fw.delete(key)
            fw.apply()
        return {"ok": True, "txn": fw.txn()}


class SwitchChange:
    retry_rollback = True

    def __init__(self, adapter, method, previous, new):
        self.switch = adapter
        self.method = method
        self.previous = previous
        self.new = new

    def apply(self):
        self.method(*self.new)

    def confirm(self):
        fresh = self.switch.sysinfo()
        if not fresh.get("sysMac"):
            raise RuntimeError("Switch antwortet nicht")
        switch.Switch.save_config(self.switch)
        self.switch.app.db.kv_set("switch_rollback", None)

    def revert(self):
        self.method(*self.previous)
        switch.Switch.save_config(self.switch)
        self.switch.app.db.kv_set("switch_rollback", None)


class HomeSwitch(switch.Switch):
    def __init__(self, app, cfg):
        self.app = app
        self.protected = {p.strip().upper() for p in (cfg.get("protected_ports") or "MGE2,TE1").split(",")}
        self.resume_lock = threading.Lock()
        self.recovered = False
        super().__init__(app.state, app.devices, cfg)

    def save_config(self):
        # The upstream setters invoke this hook. Only the journal may persist the running config.
        self.unsaved = True

    def verify_write(self, name, explicit):
        if not explicit:
            raise ValueError("Switch-Änderung ausdrücklich bestätigen")
        if name.upper() in self.protected or name == self.uplink:
            raise ValueError("Dieser Port trägt den Verwaltungsweg. Änderungen direkt am Switch vornehmen.")

    def change(self, label, method, previous, new):
        j = self.app.journal
        with j.lock:
            j.expire()
            if j.pending or self.app.db.kv_get("switch_rollback"):
                raise ValueError("Eine Änderung wartet bereits auf Bestätigung oder Rücknahme")
            self.app.db.kv_set("switch_rollback", {"kind": label, "previous": previous})
            j.apply("Switch " + label, SwitchChange(self, method, previous, new))

    def request_vlans(self, name, untagged, tagged, explicit):
        self.verify_write(name, explicit)
        old = self.vlan_info(name)
        if old["untagged"] is None or old["mode"] not in (1, 2):
            raise ValueError("Vorhandene VLAN-Konfiguration lässt sich nicht wiederherstellen")
        if untagged is None:
            raise ValueError("Native VLAN fehlt")
        self.change("VLAN", super().set_vlans, (name, old["untagged"], old["tagged"]), (name, untagged, tagged))
        return self.vlan_info(name)

    def request_port(self, name, descr, enabled, speed, explicit):
        self.verify_write(name, explicit)
        idx = self._port_index(name)
        p = (self.state.get("switch") or {})["ports"][idx]
        prev = (name, p["descr"], p["admin"], p.get("admin_speed") or "auto",
                p.get("admin_duplex") or "auto", p.get("admin_flow") or "disable")
        self.change("Port", super().set_port, prev, (name, descr, enabled, speed, prev[4], prev[5]))

    def collect(self):
        with self.resume_lock:
            pending = self.app.db.kv_get("switch_rollback")
            if not self.recovered and pending and not self.app.read_only and not self.app.journal.pending:
                change = SwitchChange(self, super().set_vlans if pending["kind"] == "VLAN" else super().set_port,
                                      pending["previous"], None)
                if pending["kind"] == "VLAN" and not self.state.get("switch"):
                    super().collect()
                change.revert()
            self.recovered = True
        super().collect()
