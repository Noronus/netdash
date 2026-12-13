"""One-click verify checklist: gateway, internet, DNS path, leaks, firewall hygiene, MTU, tunnels, clock, disk.

POST run  -> runs every check in its own thread (15 s budget overall) and stores the result
GET  last -> the stored result of the last run

All checks detect what exists on this box instead of assuming a setup; each one catches its own
errors and answers pass / warn / fail / skip with a reason. Commands are argument lists, no shell.
"""
import glob
import ipaddress
import os
import re
import shutil
import subprocess
import threading
import time

BUDGET = 15.0
KV = "verify_last"
TUNNEL_PREFIX = ("wg", "wt", "tun", "ovpn", "ipsec", "tap")
UNBOUND_DIR = "/var/unbound"
AGH_YAML = ("/usr/local/AdGuardHome/AdGuardHome.yaml", "/usr/local/etc/AdGuardHome/AdGuardHome.yaml")


def run(argv, timeout=8):
    """(returncode, stdout+stderr); (None, reason) when the tool is missing or hangs"""
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, shell=False)
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except FileNotFoundError:
        return None, "%s not installed" % argv[0]
    except subprocess.TimeoutExpired:
        return None, "%s timed out" % argv[0]
    except OSError as e:
        return None, "%s: %s" % (argv[0], e)


def ping(host, count=3, size=None, df=False, v6=False, wait=4):
    """(received, sent, avg_ms|None, error|None)"""
    argv = ["ping", "-n", "-c", str(count), "-t", str(wait)]
    if v6:
        argv.insert(1, "-6")
    if df:
        argv.append("-D")
    if size:
        argv += ["-s", str(size)]
    argv.append(host)
    rc, out = run(argv, timeout=wait + count + 1)
    if rc is None:
        return 0, count, None, out
    m = re.search(r"(\d+) packets transmitted, (\d+) (?:packets )?received", out)
    rx = int(m.group(2)) if m else 0
    m2 = re.search(r"= [\d.]+/([\d.]+)/", out)
    return rx, count, float(m2.group(1)) if m2 else None, None if m else (out.strip().splitlines() or ["no output"])[-1][:120]


def drill(name, server, port=53, timeout=4):
    """(ok, ms|None, note)"""
    rc, out = run(["drill", "-p", str(port), name, "@" + server], timeout=timeout + 2)
    if rc is None:
        return False, None, out
    m = re.search(r"rcode:\s*(\w+)", out)
    rcode = m.group(1) if m else None
    ans = re.search(r"ANSWER:\s*(\d+)", out)
    ms = re.search(r"Query time:\s*(\d+)", out)
    ok = rcode == "NOERROR" and bool(ans and int(ans.group(1)) > 0)
    return ok, int(ms.group(1)) if ms else None, rcode or "no answer"


def parse_ep(tok):
    """'192.0.2.1:53' / '2001:db8::1[53]' -> (ip, port)"""
    m = re.match(r"^(.*)\[(\d+)\]$", tok) or re.match(r"^(\d+\.\d+\.\d+\.\d+):(\d+)$", tok)
    return (m.group(1), int(m.group(2))) if m else (tok, None)


def unbound_files():
    """main config plus every include (globs allowed) and the other conf files under /var/unbound"""
    seen, todo = [], [os.path.join(UNBOUND_DIR, "unbound.conf")]
    while todo and len(seen) < 40:
        f = todo.pop(0)
        if f in seen or not os.path.isfile(f):
            continue
        seen.append(f)
        try:
            for line in open(f, errors="replace"):
                m = re.match(r'\s*include(?:-toplevel)?:\s*"?([^"\s]+)"?', line)
                if m:
                    pat = m.group(1) if m.group(1).startswith("/") else os.path.join(UNBOUND_DIR, m.group(1))
                    todo += sorted(glob.glob(pat))
        except OSError:
            pass
    for f in sorted(glob.glob(UNBOUND_DIR + "/**/*.conf", recursive=True))[:40]:
        if f not in seen:
            seen.append(f)
    return seen


def unbound_info():
    """{'port': int, 'forward': [(addr, port, tls)], 'found': bool} from the Unbound configuration"""
    files = [f for f in unbound_files() if os.path.isfile(f)]
    info = {"found": bool(files), "port": 53, "forward": []}
    for f in files:
        try:
            lines = open(f, errors="replace").read().splitlines()
        except OSError:
            continue
        zone, block = None, None
        for raw in lines:
            line = raw.split("#", 1)[0].strip() if not raw.strip().startswith("forward-addr") else raw.strip()
            if not line:
                continue
            m = re.match(r"^([a-z-]+):\s*(.*)$", line)
            if not m:
                continue
            key, val = m.group(1), m.group(2).strip().strip('"')
            if key in ("server", "forward-zone", "stub-zone", "remote-control", "view", "auth-zone", "python", "dynlib", "cachedb"):
                block, zone = key, ({"name": None, "addrs": [], "tls": False} if key == "forward-zone" else None)
                if zone is not None:
                    info.setdefault("zones", []).append(zone)
                continue
            if block == "server" and key == "port" and val.isdigit():
                info["port"] = int(val)
            elif block == "forward-zone" and zone is not None:
                if key == "name":
                    zone["name"] = val
                elif key == "forward-addr":
                    zone["addrs"].append(val.split()[0])
                elif key == "forward-tls-upstream":
                    zone["tls"] = val.lower() == "yes"
    for z in info.get("zones", []):
        if z["name"] == ".":
            for a in z["addrs"]:
                a = a.split("#")[0]
                host, _, port = a.partition("@")
                info["forward"].append((host, int(port) if port.isdigit() else (853 if z["tls"] else 53), z["tls"]))
    return info


def agh_port():
    """DNS port of AdGuard Home from its YAML (dns: port:), None when not found"""
    for f in AGH_YAML:
        try:
            txt = open(f, errors="replace").read()
        except OSError:
            continue
        m = re.search(r"^dns:\s*\n(?:[ \t]+.*\n)*?[ \t]+port:\s*(\d+)", txt, re.M)
        if m:
            return int(m.group(1))
    return None


class Feature:
    name = "verify"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.running = False
        self._pf = {}
        self._pf_lock = threading.Lock()
        self._ctx = {}

    # ---------------------------------------------------------------- helpers
    def _devs(self):
        by = getattr(self.app.ifaces, "by_dev", {}) or {}
        wan = getattr(self.app.ifaces, "wan_devs", set()) or set()
        return by, wan

    def _wan_addrs(self):
        by, wan = self._devs()
        out = []
        for d in wan:
            for a in by.get(d, {}).get("addrs", []):
                out.append(a.split("%")[0])
        return out

    def _lan_ip(self):
        by, wan = self._devs()
        for d, i in sorted(by.items()):
            if d in wan or d.startswith(TUNNEL_PREFIX) or d.startswith("lo"):
                continue
            for a in i.get("addrs", []):
                if "." in a:
                    return a
        return None

    def _pfctl(self, key, argv):
        """pfctl output once per run (several checks read the same listing)"""
        with self._pf_lock:
            if key not in self._pf:
                self._pf[key] = run(argv, timeout=8)
            return self._pf[key]

    def _pf_rules(self, flag):
        rc, out = self._pfctl(flag + "*", ["pfctl", "-a", "*", flag])
        if rc != 0:
            rc, out = self._pfctl(flag, ["pfctl", flag])
        return rc, out

    def _forwarders(self):
        if "fwd" not in self._ctx:
            try:
                self._ctx["fwd"] = unbound_info()
            except Exception:
                self._ctx["fwd"] = {"found": False, "port": 53, "forward": []}
        return self._ctx["fwd"]

    # ---------------------------------------------------------------- checks: each returns (status, detail)
    def c_gateway(self):
        gws = self.app.state.get("gateways") or []
        targets = []
        for g in gws:
            for k in ("address", "monitor"):
                v = (g.get(k) or "").strip()
                try:
                    ipaddress.ip_address(v)
                    targets.append((g.get("name") or v, v))
                    break
                except ValueError:
                    continue
        if not targets:
            return "skip", "no gateway with an address known (OPNsense API not connected?)"
        res = []
        for name, ip in targets[:4]:
            rx, tx, avg, err = ping(ip, 3, v6=":" in ip)
            res.append((name, ip, rx, tx, avg, err))
        det = "; ".join("%s %s: %d/%d%s" % (r[0], r[1], r[2], r[3], " %.1f ms" % r[4] if r[4] is not None else "") for r in res)
        # the first gateway is the default route; extra gateways (failover, tunnels without monitoring) are informational
        if res[0][2] == 0:
            return ("fail" if not any(r[2] for r in res) else "warn"), det
        return "pass", det

    def c_inet4(self):
        got = []
        for ip in ("1.1.1.1", "9.9.9.9"):
            rx, tx, avg, err = ping(ip, 2, wait=3)
            if rx:
                got.append("%s %.1f ms" % (ip, avg or 0))
        if got:
            return "pass", ", ".join(got) + " answered"
        return "fail", "no answer from 1.1.1.1 or 9.9.9.9"

    def c_inet6(self):
        has = False
        for a in self._wan_addrs():
            try:
                if ":" in a and ipaddress.ip_address(a).is_global:
                    has = True
            except ValueError:
                pass
        if not has:
            return "skip", "no global IPv6 address on a WAN interface"
        rx, tx, avg, err = ping("2606:4700:4700::1111", 3, v6=True)
        if err and "not installed" not in err and not rx and "illegal option" in err.lower():
            rc, out = run(["ping6", "-n", "-c", "3", "2606:4700:4700::1111"], timeout=12)
            m = re.search(r"(\d+) packets received", out or "")
            rx = int(m.group(1)) if m else 0
        if rx:
            return "pass", "2606:4700:4700::1111 answered%s" % (" in %.1f ms" % avg if avg else "")
        return "fail", "no answer over IPv6" + (" (%s)" % err if err else "")

    def c_dns_local(self):
        ub = self._forwarders()
        ports = []
        ap = agh_port()
        if ap:
            ports.append(("AdGuard Home", ap))
        if ub["found"] and ub["port"] != ap and (ub["port"] != 53 or not ap):
            ports.append(("Unbound", ub["port"]))
        if not ports:
            ports = [("resolver", 53)]
        lan = self._lan_ip()
        bad, good = [], []
        for label, port in ports:
            for host in ("127.0.0.1", lan):
                if not host:
                    continue
                ok, ms, note = drill("example.org", host, port)
                (good if ok else bad).append("%s %s:%d%s" % (label, host, port, " %s ms" % ms if ok and ms is not None else " " + str(note)))
        if not good and any("not installed" in b or "timed out" in b for b in bad) and not any("NOERROR" in b for b in bad):
            return ("skip" if all("not installed" in b for b in bad) else "fail"), "; ".join(bad)
        if not bad:
            return "pass", "example.org resolved via " + ", ".join(good)
        return ("warn" if good else "fail"), "failed: " + ", ".join(bad) + ("; ok: " + ", ".join(good) if good else "")

    def c_upstream(self):
        ub = self._forwarders()
        if not ub["found"]:
            return "skip", "no Unbound configuration under %s" % UNBOUND_DIR
        if not ub["forward"]:
            return "pass", "recursive (Unbound resolves from the root servers, no forwarding)"
        ok, bad = [], []
        for host, port, tls in ub["forward"][:6]:
            if tls:
                ok.append("%s (DNS over TLS, not probed)" % host)
                continue
            good, ms, note = drill("example.org", host, port)
            (ok if good else bad).append("%s%s" % (host, " %s ms" % ms if good and ms is not None else " " + str(note)))
        det = "forwarding to " + ", ".join(ok + bad)
        if bad and not ok:
            return "fail", det + " - none answered"
        return ("warn" if bad else "pass"), det + (" (no answer: %s)" % ", ".join(bad) if bad else "")

    def c_leak(self):
        wan = set(self._wan_addrs())
        by, wan_devs = self._devs()
        if not wan and not wan_devs:
            return "skip", "no WAN interface address known"
        rc, out = self._pfctl("ss", ["pfctl", "-ss"])
        if rc != 0:
            return "skip", "pfctl -ss: %s" % (out.strip().splitlines() or ["failed"])[-1][:100]
        fwd = {h for h, _, _ in self._forwarders().get("forward", [])}
        n_exp, unexpected = 0, {}
        for line in out.splitlines():
            if ":53" not in line and "[53]" not in line and ":853" not in line and "[853]" not in line:
                continue
            m = re.match(r"^\s*(\S+)\s+(?:tcp|udp)\s+(.+?)\s+(->|<-)\s+(\S+)", line)
            if not m:
                continue
            iface, left, arrow, right = m.group(1), m.group(2), m.group(3), m.group(4)
            if arrow == "->":
                srcs, dst = left, right
            else:
                srcs, dst = right, left
            dip, dport = parse_ep(dst.strip())
            if dport not in (53, 853):
                continue
            src_ips = [parse_ep(t.strip("()"))[0] for t in srcs.split()]
            if not (set(src_ips) & wan or iface in wan_devs):
                continue
            if dip in fwd and iface.startswith(TUNNEL_PREFIX):
                n_exp += 1
                continue
            unexpected["%s:%d" % (dip, dport)] = unexpected.get("%s:%d" % (dip, dport), 0) + 1
        if not unexpected:
            return "pass", "no DNS states leave via WAN" + (" (%d expected through a tunnel)" % n_exp if n_exp else "")
        top = sorted(unexpected.items(), key=lambda x: -x[1])[:5]
        return "warn", "%d state(s) to port 53/853 from a WAN address: %s" % (
            sum(unexpected.values()), ", ".join("%s (%d)" % t for t in top))

    def c_redirect(self):
        rc, out = self._pf_rules("-sn")
        if rc != 0:
            return "skip", "pfctl -sn: %s" % (out.strip().splitlines() or ["failed"])[-1][:100]
        hits = [l for l in out.splitlines() if re.match(r"^\s*rdr\b", l) and re.search(r"port\s*=?\s*(53|domain)\b", l)]
        if hits:
            return "pass", "%d redirect rule(s) for port 53" % len(hits)
        return "warn", "no port 53 redirect: clients can bypass the DNS filter"

    def c_dot(self):
        rc, out = self._pf_rules("-sr")
        if rc != 0:
            return "skip", "pfctl -sr: %s" % (out.strip().splitlines() or ["failed"])[-1][:100]
        hits = [l for l in out.splitlines() if re.match(r"^\s*block\b", l) and re.search(r"\b(853|domain-s)\b", l)]
        if hits:
            return "pass", "%d block rule(s) for port 853" % len(hits)
        return "warn", "no block rule for port 853: clients can use DNS over TLS to bypass the filter"

    def c_mtu(self):
        rx, tx, avg, err = ping("1.1.1.1", 2, size=1472, df=True, wait=2)
        if rx:
            return "pass", "1500 bytes pass without fragmenting"
        if err and "not installed" in err:
            return "skip", err
        rx, tx, avg, err = ping("1.1.1.1", 2, size=1452, df=True, wait=2)
        if rx:
            return "warn", "1472 bytes payload fails, 1452 works (path MTU about 1480)"
        for size in (1400, 1280):
            rx, tx, avg, err = ping("1.1.1.1", 2, size=size, df=True, wait=2)
            if rx:
                return "warn", "only payloads up to %d bytes pass (path MTU about %d; normal behind DS-Lite or PPPoE, a problem only if pages or games stall)" % (size, size + 28)
        return "fail", "no reply with the DF bit set (1.1.1.1 unreachable or filtering ICMP?)"

    def c_wireguard(self):
        rows = self.app.state.get("wireguard")
        if rows is None:
            return "skip", "WireGuard data not available"
        peers = [r for r in rows if r.get("type") == "peer" and r.get("enabled") not in ("0", 0, False)]
        if not peers:
            return "skip", "no enabled WireGuard peers"
        stale = []
        for p in peers:
            age = p.get("latest-handshake-age")
            if age is None and p.get("latest-handshake"):
                age = time.time() - int(p["latest-handshake"])
            if age is None or age > 180:
                stale.append(p.get("name") or (p.get("public-key") or "?")[:8])
        if not stale:
            return "pass", "%d peer(s) shook hands within 180 s" % len(peers)
        # road-warrior peers (phones, laptops) are idle most of the time: only warn when no peer is connected at all
        det = "%d of %d peer(s) idle (no handshake within 180 s): %s" % (len(stale), len(peers), ", ".join(stale[:6]))
        return ("warn" if len(stale) == len(peers) else "pass"), det

    def c_gatus(self):
        eps = self.app.state.get("gatus")
        if not eps:
            return "skip", "no Gatus endpoints"
        bad = [e.get("name") for e in eps if e.get("ok") is False]
        unk = [e.get("name") for e in eps if e.get("ok") is None]
        if bad:
            return "fail", "%d of %d failing: %s" % (len(bad), len(eps), ", ".join(map(str, bad[:6])))
        if unk:
            return "warn", "%d endpoint(s) without result: %s" % (len(unk), ", ".join(map(str, unk[:6])))
        return "pass", "all %d endpoints ok" % len(eps)

    def c_clock(self):
        rc, out = run(["ntpq", "-pn"], timeout=6)
        if rc is None:
            return "skip", out
        for line in out.splitlines():
            if line[:1] in ("*", "o"):
                f = line[1:].split()
                try:
                    off = float(f[8])
                except (IndexError, ValueError):
                    continue
                st = "pass" if abs(off) < 100 else "warn" if abs(off) < 500 else "fail"
                return st, "offset %.1f ms to %s" % (off, f[0])
        if "refused" in out.lower() or rc != 0:
            return "skip", "ntpq: " + (out.strip().splitlines() or ["failed"])[-1][:100]
        return "warn", "NTP running but no synchronised peer yet"

    def c_disk(self):
        u = shutil.disk_usage("/")
        free = 100.0 * u.free / u.total
        return ("pass" if free > 10 else "fail"), "%.0f %% free of %.1f GB on /" % (free, u.total / 1e9)

    def c_updates(self):
        ups = self.app.state.get("updates")
        if ups is None:
            return "skip", "update check has not run yet"
        n = [u.get("name") for u in ups if u.get("update")]
        return "pass", ("%d update(s) pending: %s" % (len(n), ", ".join(map(str, n[:6])))) if n else "nothing pending (info only)"

    CHECKS = [
        ("gateway", "WAN gateway reachable", "c_gateway"),
        ("inet4", "Internet IPv4", "c_inet4"),
        ("inet6", "Internet IPv6", "c_inet6"),
        ("dns", "DNS resolves on this box", "c_dns_local"),
        ("upstream", "Resolver upstream", "c_upstream"),
        ("leak", "DNS leak", "c_leak"),
        ("redirect", "Foreign DNS redirected", "c_redirect"),
        ("dot", "DoT blocked", "c_dot"),
        ("mtu", "MTU", "c_mtu"),
        ("wireguard", "WireGuard tunnels", "c_wireguard"),
        ("gatus", "Gatus endpoints", "c_gatus"),
        ("clock", "Clock", "c_clock"),
        ("disk", "Disk space", "c_disk"),
        ("updates", "Pending updates", "c_updates"),
    ]

    # ---------------------------------------------------------------- run
    def _one(self, cid, title, fn, out):
        t0 = time.time()
        try:
            st, detail = getattr(self, fn)()
        except Exception as e:
            st, detail = "fail", "check crashed: %s" % e
        out[cid] = {"id": cid, "title": title, "status": st, "detail": detail, "ms": int((time.time() - t0) * 1000)}

    def run_all(self):
        with self.lock:
            if self.running:
                raise ValueError("A run is already in progress")
            self.running = True
        try:
            self._pf, self._ctx = {}, {}
            out = {}
            t0 = time.time()
            threads = []
            for cid, title, fn in self.CHECKS:
                th = threading.Thread(target=self._one, args=(cid, title, fn, out), daemon=True)
                th.start()
                threads.append(th)
            for th in threads:
                th.join(max(0.0, BUDGET - (time.time() - t0)))
            res = []
            for cid, title, _ in self.CHECKS:
                res.append(out.get(cid) or {"id": cid, "title": title, "status": "fail", "ms": int(BUDGET * 1000),
                                            "detail": "did not finish within %d s" % BUDGET})
            data = {"t": int(time.time()), "ms": int((time.time() - t0) * 1000), "results": res}
            self.app.db.kv_set(KV, data)
            return data
        finally:
            self.running = False

    # ---------------------------------------------------------------- API
    def last(self):
        return self.app.db.kv_get(KV) or {"t": None, "ms": None, "results": []}

    def full(self):
        d = self.app.db.kv_get(KV)
        if not d:
            return {"t": None}
        c = {"pass": 0, "warn": 0, "fail": 0, "skip": 0}
        for r in d.get("results", []):
            c[r["status"]] = c.get(r["status"], 0) + 1
        return {"t": d.get("t"), "ms": d.get("ms"), **c}

    def get(self, path, query, user):
        if path == "last":
            return self.last()
        return None

    def post(self, path, body, user):
        if path == "run":
            return self.run_all()
        return None
