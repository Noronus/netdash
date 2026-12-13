"""fw4/UCI rule views and staging on the existing firewall endpoints."""
import hashlib
import ipaddress
import re
import shlex
import time
import uuid

import firewall
from home_journal import RouterChange, uci_batch
from openwrt import uci_rows
from sshlink import sections

ACTION = {"ACCEPT": "pass", "DROP": "block", "REJECT": "reject"}
PROTO = {"tcp": "TCP", "udp": "UDP", "tcp udp": "TCP/UDP", "udp tcp": "TCP/UDP",
         "icmp": "ICMP", "icmpv6": "ICMPv6", "all": "any", "": "any"}
FAMILY = {"ipv4": "inet", "ipv6": "inet6", "any": "inet46"}
KINDS = {"rule", "redirect", "zone"}
ADVANCED = {
    "zone": {"name", "network", "device", "subnet", "input", "output", "forward", "masq", "masq6", "mtu_fix", "log"},
    "redirect": {"name", "src", "src_ip", "src_dip", "src_dport", "src_mac", "dest", "dest_ip", "dest_port",
                 "proto", "family", "target", "reflection", "reflection_src", "enabled"},
}
LIST_KEYS = {"network", "device", "subnet", "proto", "src_mac"}


def option(key, choices):
    return next((k for k, v in choices.items() if v == key), None)


def enabled(row):
    return str(row.get("enabled", "1")) != "0"


class HomeFirewall(firewall.Firewall):
    def __init__(self, app):
        super().__init__(app)
        self.base = {}
        self.digest = None
        self.staged = None
        self.commands = []
        self.pending_view = None
        self.seen = set()

    def collect(self):
        read = sections(self.app.router.command(
            "echo @hash; sha256sum /etc/config/firewall; echo @config; uci show firewall; echo @end"))
        rows = uci_rows(read.get("config", ""), "firewall")
        parsed = {hashlib.sha256(k.encode()).hexdigest()[:32]: {**r, "_section": k}
                  for k, r in rows.items()}
        with self.lock:
            self.base = parsed
            self.digest = read["hash"].split()[0]
            if self.app.journal.pending is None:
                self.pending_view = None
        self.app.state.put("firewall", True)
        self.app.db.kv_set("blocked_macs", sorted({
            m.lower() for r in parsed.values() if enabled(r) and r.get("name", "").startswith("Netdash: Internet ")
            for m in r.get("src_mac", "").split()}))

    def current(self):
        return self.staged if self.staged is not None else self.pending_view if self.pending_view is not None else self.base

    def rule(self, key, row, seq):
        return {"uuid": key, "enabled": enabled(row), "auto": False, "sequence": seq,
                "action": ACTION.get(row.get("target"), "block"), "quick": True,
                "interface": row.get("src", ""), "interface_label": row.get("src", ""),
                "direction": "in", "ipprotocol": FAMILY.get(row.get("family"), "inet46"),
                "protocol": PROTO.get(row.get("proto", ""), row.get("proto")),
                "source": row.get("src_ip", "").lstrip("!"), "source_not": row.get("src_ip", "").startswith("!"),
                "source_port": row.get("src_port", ""), "destination": row.get("dest_ip", "").lstrip("!"),
                "destination_not": row.get("dest_ip", "").startswith("!"), "destination_port": row.get("dest_port", ""),
                "log": row.get("log") == "1", "description": row.get("name", ""),
                "gateway": "", "categories": row.get("dest") or "", "dest_zone": row.get("dest", "")}

    def rules(self):
        return [self.rule(key, row, i) for i, (key, row) in enumerate(self.current().items()) if row["type"] == "rule"]

    def options(self):
        choices = {"action": ACTION.values(), "direction": ["in"], "ipprotocol": FAMILY.values(),
                   "protocol": sorted(set(PROTO.values()))}
        return {"interfaces": [{"value": z, "label": z, "type": "zone"} for z in self.zones()],
                "networks": [{"value": n, "label": n, "type": "networks"} for i in self.app.ifaces.by_dev.values() for n in i["nets"]],
                "choices": {k: [{"value": v, "label": v} for v in vals] for k, vals in choices.items()}}

    def zones(self):
        return [row["name"] for row in self.current().values() if row["type"] == "zone" and row.get("name")]

    def get(self, key):
        row = self.current().get(key)
        return self.rule(key, row, 0) if row else None

    def advanced(self):
        return [{"uuid": key, "kind": row["type"], "enabled": enabled(row),
                 "fields": {k: v for k, v in row.items() if k in ADVANCED[row["type"]]}}
                for key, row in self.current().items() if row["type"] in ADVANCED]

    def begin(self):
        if self.app.journal.pending:
            raise ValueError("Bitte die laufende Änderung bestätigen oder zurücknehmen")
        if not self.digest:
            raise RuntimeError("OpenWrt-Konfiguration fehlt")
        if self.staged is None:
            self.staged = {k: v.copy() for k, v in self.base.items()}
            self.staged_digest = self.digest

    def config_path(self, key):
        row = self.staged.get(key)
        if not row or row["type"] not in KINDS:
            raise ValueError("Regel oder Zone fehlt")
        section = row["_section"]
        if section.startswith("@"):
            keys = [k for k, r in self.staged.items() if r["type"] == row["type"]]
            section = f'@{row["type"]}[{keys.index(key)}]'
        return "firewall." + section

    @staticmethod
    def safe_ip(value, invert):
        raw = str(value or "").strip()
        if raw in ("any", ""):
            return None
        addresses = " ".join(str(ipaddress.ip_network(v, strict=False)) if "/" in v else str(ipaddress.ip_address(v))
                             for v in raw.split())
        return "!" + addresses if invert else addresses

    @staticmethod
    def safe_ports(raw):
        raw = str(raw or "").strip()
        if raw and not re.fullmatch(r"\d{1,5}(?:[-:]\d{1,5})?(?:[ ,]+\d{1,5}(?:[-:]\d{1,5})?)*", raw):
            raise ValueError("Port oder Portbereich ungültig")
        if any(not 1 <= int(p) <= 65535 for p in re.findall(r"\d+", raw)):
            raise ValueError("Port außerhalb 1–65535")
        return " ".join(raw.replace(",", " ").split()) or None

    def rule_fields(self, rule):
        src, dst = rule.get("interface") or "", rule.get("dest_zone") or ""
        if src not in ("", "*", *self.zones()) or dst not in ("", "*", *self.zones()):
            raise ValueError("Eine vorhandene Quell- und Zielzone wählen")
        proto = option(rule.get("protocol"), PROTO) or ("all" if rule.get("protocol") in (None, "", "any") else None)
        target = option(rule.get("action"), ACTION)
        family = option(rule.get("ipprotocol"), FAMILY)
        if not target or not proto or not family:
            raise ValueError("Ungültiges Protokoll, IP-Familie oder Ziel")
        return {"name": str(rule.get("description") or "")[:128], "src": src or None, "dest": dst or None,
                "enabled": "1" if rule.get("enabled", True) else "0", "log": "1" if rule.get("log") else None,
                "target": target, "family": family, "proto": proto,
                "src_ip": self.safe_ip(rule.get("source_net"), rule.get("source_not")),
                "dest_ip": self.safe_ip(rule.get("destination_net"), rule.get("destination_not")),
                "src_port": self.safe_ports(rule.get("source_port")), "dest_port": self.safe_ports(rule.get("destination_port"))}

    def patch_row(self, key, fields):
        path = self.config_path(key)
        row = self.staged[key]
        for k, v in fields.items():
            option_path = path + "." + k
            if v is None:
                if k in row:
                    self.commands.append(("delete", option_path))
                    row.pop(k)
                continue
            if row.get(k) == v:
                continue
            if k in LIST_KEYS and " " in v:
                if k in row:
                    self.commands.append(("delete", option_path))
                self.commands.extend(("add_list", option_path + "=" + term) for term in v.split())
            else:
                self.commands.append(("set", option_path + "=" + v))
            row[k] = v

    def create_row(self, kind, fields):
        key = uuid.uuid4().hex
        section = "nd_" + key[:16]
        self.staged[key] = {"type": kind, "_section": section}
        self.commands.append(("set", f"firewall.{section}={kind}"))
        self.patch_row(key, fields)
        return key

    def add(self, rule):
        with self.lock:
            fields = self.rule_fields(rule)
            self.begin()
            return self.create_row("rule", fields)

    def update(self, key, rule):
        with self.lock:
            fields = self.rule_fields(rule)
            self.begin()
            if self.staged.get(key, {}).get("type") != "rule":
                raise ValueError("Regel fehlt")
            self.patch_row(key, fields)

    def delete(self, key):
        with self.lock:
            self.begin()
            self.commands.append(("delete", self.config_path(key)))
            del self.staged[key]

    def toggle(self, key, enable):
        with self.lock:
            self.begin()
            self.patch_row(key, {"enabled": "1" if enable else "0"})

    def move(self, key, before):
        with self.lock:
            self.begin()
            if key == before:
                return
            if before not in self.staged:
                raise ValueError("Zielposition fehlt")
            path = self.config_path(key)
            keys = list(self.staged)
            keys.remove(key)
            index = keys.index(before)
            self.commands.append(("reorder", path + "=" + str(index)))
            keys.insert(index, key)
            self.staged = {k: self.staged[k] for k in keys}

    def edit_advanced(self, body):
        typ = body.get("kind")
        if typ not in ADVANCED or not isinstance(body.get("fields"), dict):
            raise ValueError("Zone oder Weiterleitung erwartet")
        fields = {}
        for k, v in body["fields"].items():
            if k not in ADVANCED[typ] or not isinstance(v, str) or len(v) > 250 or any(ord(c) < 32 for c in v):
                raise ValueError("UCI-Option ungültig")
            fields[k] = v or None
        if typ == "zone" and not re.fullmatch(r"[\w-]{1,30}", fields.get("name") or ""):
            raise ValueError("Zonenname fehlt oder ist ungültig")
        if typ == "redirect" and fields.get("target", "DNAT") not in ("DNAT", "SNAT"):
            raise ValueError("Ziel muss DNAT oder SNAT sein")
        with self.lock:
            self.begin()
            key = body.get("uuid")
            if key:
                if self.staged.get(key, {}).get("type") != typ:
                    raise ValueError("Eintrag fehlt")
                self.patch_row(key, fields)
            else:
                key = self.create_row(typ, fields)
        return key

    def apply(self):
        with self.lock:
            if not self.commands:
                return
            change = RouterChange(self.app.router, {"firewall": self.staged_digest}, uci_batch(self.commands, "firewall"))
            self.app.journal.apply("Firewall", change)
            self.pending_view = self.staged
            self.staged = None
            self.commands.clear()

    def confirm(self):
        self.app.journal.confirm()
        self.app.safe_refresh(self.collect, "firewall")

    def revert(self):
        with self.lock:
            self.staged = None
            self.commands.clear()
            self.pending_view = None
        return self.app.journal.revert()

    def txn(self):
        result = self.app.journal.txn(bool(self.commands))
        if result["status"] == "dirty":
            result["pending"] = len(self.commands)
        return result

    def collect_log(self):
        raw = self.app.router.command("logread | grep -E 'IN=[^ ]* OUT=[^ ]*' | tail -n 500; true")
        with self.lock:
            current = set()
            for line in raw.splitlines():
                current.add(line)
                if line in self.seen:
                    continue
                kv = dict(re.findall(r"\b([A-Z]+)=([^ ]*)", line))
                self.seq += 1
                self.buf.append({"seq": self.seq, "t": int(time.time()), "if": kv.get("IN") or kv.get("OUT"), "dir": "in",
                                 "action": "block" if re.search(r"drop|reject|block", line, re.I) else "pass",
                                 "proto": kv.get("PROTO", ""), "src": kv.get("SRC", ""), "dst": kv.get("DST", ""),
                                 "sport": kv.get("SPT"), "dport": kv.get("DPT"), "rule": line.split("IN=")[0].rsplit(": ", 1)[-1],
                                 "raw": line})
            self.seen = current
        self.app.state.put("fwlog", True)
