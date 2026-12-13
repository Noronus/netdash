"""Diagnostics from the router, Unraid or the dashboard host."""
import os
import ipaddress
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import threading
import time

from diag import Diag, DNS_TYPES, FILTER_RE, _int, _target
from store import DATA_DIR

TIMEBOX = r"""
limit=$1; shift
"$@" </dev/null &
child=$!
(sleep "$limit"; kill -TERM "$child" 2>/dev/null) </dev/null >/dev/null 2>&1 &
timer=$!
trap 'kill -TERM "$child" "$timer" 2>/dev/null' HUP INT TERM
wait "$child"
status=$?
kill -TERM "$timer" 2>/dev/null || true
exit "$status"
"""


class HomeDiag(Diag):
    def __init__(self, app):
        super().__init__(app)
        self.stop_events = {}

    def sources(self):
        return [{"device": i["netif"], "descr": i["descr"], "v4": (i.get("addr4") or "").split(", "),
                 "v6": (i.get("addr6") or "").split(", ")}
                for key, i in self.app.ifaces.by_dev.items() if key == i["netif"]]

    def command(self, q):
        source = q.get("source", "router")
        tool = q.get("tool")
        if source not in ("router", "unraid", "dashboard"):
            raise ValueError("Unbekannte Quelle")
        dev = q.get("iface") or ""
        if dev and (source != "router" or dev not in self.app.ifaces.by_dev):
            raise ValueError("Schnittstelle nur am Router auswählbar")
        win = source == "dashboard" and os.name == "nt"
        fam = q.get("family")
        if tool == "capture":
            if source != "router" or not dev:
                raise ValueError("Am Router eine Schnittstelle für den Mitschnitt wählen")
            if not (self.app.state.get("diag_tools") or {}).get("tcpdump"):
                raise ValueError("tcpdump fehlt auf dem Router")
            flt = q.get("filter", "").strip()
            if not FILTER_RE.fullmatch(flt) or flt.startswith("-") or len(flt) > 200:
                raise ValueError("Ungültiger Paketfilter")
            return ["tcpdump", "-n", "-U", "-i", dev, "-s", "1024", "-c", str(_int(q.get("count"), 1, 5000, 50)),
                    "-w", "-", "--", *shlex.split(flt)], _int(q.get("seconds"), 1, 300, 15)
        if tool == "speedtest":
            if not self.speedtest_info(source)["installed"]:
                raise ValueError("Ookla speedtest ist auf dieser Quelle nicht verfügbar")
            argv = ["speedtest", "--accept-license", "--accept-gdpr", "-f", "json"]
            sid = q.get("server") or ""
            if sid:
                if not sid.isdigit():
                    raise ValueError("Server-ID muss eine Zahl sein")
                argv += ["-s", sid]
            if dev:
                argv += ["-I", dev]
            return argv, 120
        target = _target(q.get("target"))
        if target.startswith("-"):
            raise ValueError("Ungültiges Ziel")
        family = "-6" if fam == "6" or (fam != "4" and ":" in target) else "-4" if fam == "4" else ""
        flag = [family] if family else []
        if tool == "ping":
            count = _int(q.get("count"), 1, 50, 4)
            size = _int(q.get("size"), 0, 9000, 56)
            flags = (["-n", str(count), "-l", str(size), "-w", "2000"] if win
                     else ["-c", str(count), "-s", str(size), "-W", "2"])
            return ["ping", *flag, *flags, *(["-I", dev] if dev else []), target], count * 2 + 8
        if tool == "traceroute":
            hops = _int(q.get("hops"), 1, 40, 20)
            flags = (["-w", "2000", "-h", str(hops)] + (["-d"] if q.get("numeric") == "1" else []) if win else
                     ["-w", "2", "-q", "1", "-m", str(hops)] + (["-n"] if q.get("numeric") == "1" else []) +
                     (["-I"] if q.get("icmp") == "1" else []) + (["-i", dev] if dev else []))
            program = "tracert" if win else "traceroute6" if source == "router" and family == "-6" else "traceroute"
            return [program, *([] if source == "router" else flag), *flags, target], hops * 3 + 8
        if tool == "dns":
            rtype = (q.get("type") or "A").upper()
            if rtype not in DNS_TYPES:
                raise ValueError("Ungültiger Record-Typ")
            resolver = str(ipaddress.ip_address(q.get("server") or "192.168.1.11"))
            if source == "router" or win:
                if rtype == "PTR" and q.get("reverse") == "1":
                    target = ipaddress.ip_address(target).reverse_pointer
                return ["nslookup", "-type=" + rtype, target, resolver], 14
            return ["dig", "+time=3", "+tries=2", "@" + resolver,
                    *(["-x", target] if rtype == "PTR" and q.get("reverse") == "1" else [target, rtype])], 14
        if tool == "route":
            ip = str(ipaddress.ip_address(target))
            if win:
                return ["powershell", "-NoProfile", "-Command", "Find-NetRoute -RemoteIPAddress '" + ip + "' | Format-List"], 10
            if source == "router" and family == "-6":
                info = next((i for i in self.app.ifaces.by_dev.values() if i.get("ifname") == "wan6"), {})
                source_ips = [s.split("/")[0] for s in (info.get("addr6") or "").split(", ") if s.endswith("/128")]
                if source_ips:
                    return ["sh", "-c", 'ip -6 route get "$1" 2>/dev/null || ip -6 route get "$1" from "$2"',
                            "netdash", ip, source_ips[0]], 10
            return ["ip", *flag, "route", "get", ip], 10
        if tool == "port":
            port = _int(q.get("port"), 1, 65535, 0)
            if not port:
                raise ValueError("Port 1–65535")
            if source == "dashboard":
                return None, 10
            if source == "unraid":
                return ["bash", "-c", 'host=$1; if [ "$3" ]; then host=$(getent "$3" "$host" | head -n1 | cut -d" " -f1); fi; '
                        '[ -n "$host" ] && exec 3<>"/dev/tcp/$host/$2"', "netdash", target, str(port),
                        "ahostsv6" if family == "-6" else "ahostsv4" if family == "-4" else ""], 9
            if family and not re.fullmatch(r"[0-9.]+|[0-9a-fA-F:]+(?:%[\w.-]+)?", target):
                return ["sh", "-c", 'host=$(resolveip -t 3 "$3" "$1" 2>/dev/null | head -n1); '
                        '[ -n "$host" ] && nc "$host" "$2" >/dev/null', "netdash", target, str(port), family], 8
            return ["sh", "-c", 'nc "$1" "$2" >/dev/null', "netdash", target, str(port)], 8
        raise ValueError("Unbekanntes Werkzeug")

    def speedtest_install(self):
        raise ValueError("Ookla-CLI auf der gewünschten Quelle installieren")

    def speedtest_info(self, source="router"):
        tools = self.app.state.get("diag_tools") or {}
        installed = bool(shutil.which("speedtest")) if source == "dashboard" else bool(tools.get("speedtest_" + source))
        return {"installed": installed, "servers": [], "history": self.app.db.kv_get("speedtests", []), "running": False,
                "managed": False}

    def stop(self, rid):
        event = self.stop_events.get(rid)
        if event:
            event.set()
        return super().stop(rid) or bool(event)

    def stream(self, q, write, emit=lambda ev, data: None):
        source = q.get("source", "router")
        tool = q.get("tool")
        argv, limit = self.command(q)
        if argv is None:
            try:
                target = _target(q.get("target"))
                fam = {"4": socket.AF_INET, "6": socket.AF_INET6}.get(q.get("family"), socket.AF_UNSPEC)
                address = socket.getaddrinfo(target, int(q["port"]), fam, socket.SOCK_STREAM)[0]
                started = time.monotonic()
                with socket.socket(address[0], socket.SOCK_STREAM) as s:
                    s.settimeout(5)
                    s.connect(address[4])
                write(f"{target}:{q['port']} offen ({(time.monotonic() - started) * 1000:.1f} ms)")
                return 0, {}
            except OSError as exc:
                write(str(exc))
                return 1, {}
        write("$ " + shlex.join(argv))
        rid = q.get("rid") or secrets.token_hex(8)
        if not re.fullmatch(r"[a-z0-9]{8,32}", rid):
            raise ValueError("Ungültige Diagnose-ID")
        cancel = threading.Event()
        self.stop_events[rid] = cancel
        ssh = self.app.router if source == "router" else self.app.unraid_ssh
        try:
            if tool == "capture":
                raw = ssh.run("sh", "-c", TIMEBOX, "netdash", str(limit), *argv, timeout=limit + 3, binary=True, limit=8 * 1024 * 1024,
                              stop=cancel, allow_error=True, combine=False)
                if len(raw) <= 24:
                    write("Keine Pakete erfasst")
                    return 1, {}
                tok = secrets.token_hex(16)
                path = os.path.join(DATA_DIR, tok + ".pcap")
                with open(path, "wb") as f:
                    f.write(raw)
                for key, val in list(self.pcaps.items()):
                    if time.time() - val["t"] > 7200:
                        self.pcaps.pop(key, None)
                        try:
                            os.unlink(val["path"])
                        except OSError:
                            pass
                name = f"mitschnitt-{q['iface']}-{time.strftime('%Y%m%d-%H%M%S')}.pcap"
                self.pcaps[tok] = {"path": path, "name": name, "t": time.time()}
                write(f"{len(raw)} Bytes im PCAP")
                return 0, {"pcap": tok, "pcap_name": name, "pcap_size": len(raw)}
            if source == "dashboard":
                p = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                self._track({"rid": rid}, p)
                try:
                    raw = p.communicate(timeout=limit)[0].decode(errors="replace")
                    rc = p.returncode
                except subprocess.TimeoutExpired:
                    p.kill()
                    raw = p.communicate()[0].decode(errors="replace")
                    rc = 1
                finally:
                    self.procs.pop(rid, None)
            else:
                try:
                    raw = ssh.run("sh", "-c", TIMEBOX, "netdash", str(limit), *argv, timeout=limit + 3, stop=cancel,
                                  on_line=write if tool != "speedtest" else None)
                    rc = 0
                except RuntimeError as exc:
                    write(str(exc))
                    return 1, {}
            if tool == "port" and not rc:
                write(f"{q['target']}:{q['port']} offen")
            elif tool == "speedtest" and not rc:
                import json
                d = json.loads(raw)
                entry = {"t": int(time.time()), "down": d["download"]["bandwidth"] * 8 / 1e6,
                         "up": d["upload"]["bandwidth"] * 8 / 1e6, "ping": d["ping"]["latency"],
                         "jitter": d["ping"]["jitter"], "loss": d.get("packetLoss"),
                         "loaded_down": 0, "loaded_up": 0, "isp": d.get("isp", ""),
                         "server": d["server"]["name"], "iface": source, "ip": d.get("interface", {}).get("externalIp"),
                         "url": d.get("result", {}).get("url")}
                self.app.db.kv_set("speedtests", ([entry] + self.app.db.kv_get("speedtests", []))[:50])
                emit("result", entry)
            elif source == "dashboard":
                for line in raw.splitlines():
                    write(line)
            return rc, {}
        finally:
            self.stop_events.pop(rid, None)
