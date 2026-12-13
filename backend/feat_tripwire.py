"""Honeypot tripwire: plain TCP listeners on ports nobody should touch; every connection raises an alert.

Off by default. When enabled it binds the configured ports on the internal IPv4 addresses (or the chosen
interfaces), accepts, records the source and closes at once without sending anything.
One selector thread serves all sockets.
"""
import ipaddress
import selectors
import socket
import threading
import time
import traceback

KV = "tripwire"
DEFAULT = {"enabled": False, "ports": [2323, 3389, 5900, 8291], "ifaces": []}
MAX_PORTS = 10
KEEP = 1000
# ports netdash, OPNsense or other base services of the box rely on
RESERVED = {20, 21, 22, 25, 53, 67, 68, 80, 123, 443, 853, 3000, 5353, 8080, 8098, 8099, 8443, 9090}


class Feature:
    name = "tripwire"

    def __init__(self, app):
        self.app = app
        self.lock = threading.RLock()
        self.sel = None
        self.socks = []          # [(sock, ip, port)]
        self.errors = []         # [{ip, port, error}]
        self.thread = None
        self.stop_ev = threading.Event()
        self.wake_r = self.wake_w = None
        self.last_hit = {}       # (src, dst) -> t, to keep a port scan from flooding the table
        self.inserts = 0
        app.db.x("""CREATE TABLE IF NOT EXISTS tripwire_hit (
                      id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, src TEXT, mac TEXT, device TEXT, dst TEXT, port INTEGER)""")
        port = (getattr(app, "cfg", None) or {}).get("port") if isinstance(getattr(app, "cfg", None), dict) else None
        self.reserved = RESERVED | ({int(port)} if isinstance(port, int) else set())

    # ---------------------------------------------------------------- settings
    def settings(self):
        s = dict(DEFAULT)
        s.update(self.app.db.kv_get(KV) or {})
        return s

    def internal_ips(self, ifaces=None):
        """{device: ipv4} of internal interfaces (not WAN, not tunnels, not loopback)"""
        by = getattr(self.app.ifaces, "by_dev", {}) or {}
        wan = getattr(self.app.ifaces, "wan_devs", set()) or set()
        out = {}
        for d, i in sorted(by.items()):
            if d in wan or d.startswith(("wg", "wt", "tun", "ovpn", "ipsec", "lo", "pflog", "enc")):
                continue
            if ifaces and d not in ifaces and i.get("ifname") not in ifaces:
                continue
            for a in i.get("addrs", []):
                try:
                    if isinstance(ipaddress.ip_address(a), ipaddress.IPv4Address):
                        out.setdefault(d, []).append(a)
                except ValueError:
                    pass
        return out

    # ---------------------------------------------------------------- listeners
    def start(self):
        try:
            if self.settings()["enabled"]:
                self.apply()
        except Exception:
            traceback.print_exc()

    def close_all(self):
        with self.lock:
            self.stop_ev.set()
            if self.wake_w:
                try:
                    self.wake_w.send(b"x")
                except OSError:
                    pass
            th = self.thread
        if th and th is not threading.current_thread():
            th.join(2)
        with self.lock:
            for s, _, _ in self.socks:
                try:
                    s.close()
                except OSError:
                    pass
            self.socks = []
            for s in (self.wake_r, self.wake_w):
                if s:
                    try:
                        s.close()
                    except OSError:
                        pass
            self.wake_r = self.wake_w = None
            if self.sel:
                self.sel.close()
                self.sel = None
            self.thread = None

    def apply(self):
        """rebind according to the stored settings"""
        self.close_all()
        s = self.settings()
        with self.lock:
            self.errors = []
            if not s["enabled"]:
                return
            self.sel = selectors.DefaultSelector()
            self.wake_r, self.wake_w = socket.socketpair()
            self.wake_r.setblocking(False)
            self.sel.register(self.wake_r, selectors.EVENT_READ, None)
            for devs in self.internal_ips(s["ifaces"]).values():
                for ip in devs:
                    for port in s["ports"]:
                        try:
                            sk = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                            sk.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                            sk.bind((ip, port))
                            sk.listen(16)
                            sk.setblocking(False)
                            self.sel.register(sk, selectors.EVENT_READ, (ip, port))
                            self.socks.append((sk, ip, port))
                        except OSError as e:
                            self.errors.append({"ip": ip, "port": port, "error": e.strerror or str(e)})
                            try:
                                sk.close()
                            except OSError:
                                pass
            self.stop_ev = threading.Event()
            self.thread = threading.Thread(target=self.loop, args=(self.sel, self.stop_ev), name="tripwire", daemon=True)
            self.thread.start()

    def loop(self, sel, stop):
        while not stop.is_set():
            try:
                events = sel.select(timeout=30)
            except (OSError, ValueError):
                return
            for key, _ in events:
                if key.data is None:
                    try:
                        key.fileobj.recv(64)
                    except OSError:
                        pass
                    continue
                ip, port = key.data
                for _ in range(8):   # a few accepts per wake-up, bounded
                    try:
                        conn, addr = key.fileobj.accept()
                    except (BlockingIOError, InterruptedError):
                        break
                    except OSError:
                        break
                    try:
                        conn.close()
                    except OSError:
                        pass
                    try:
                        self.hit(addr[0], ip, port)
                    except Exception:
                        traceback.print_exc()

    def hit(self, src, dst_ip, port):
        t = time.time()
        k = (src, dst_ip, port)
        if t - self.last_hit.get(k, 0) < 2:
            return
        self.last_hit[k] = t
        if len(self.last_hit) > 2000:
            self.last_hit = {a: b for a, b in self.last_hit.items() if t - b < 60}
        mac = self.app.devices.ip2mac.get(src)
        dev = None
        if mac:
            d = (self.app.state.get("devices") or {}).get(mac) or {}
            dev = d.get("name") or mac
        who = dev or src
        self.app.db.x("INSERT INTO tripwire_hit(t, src, mac, device, dst, port) VALUES(?,?,?,?,?,?)",
                      (int(t), src, mac, dev, dst_ip, port))
        self.inserts += 1
        if self.inserts % 50 == 1:
            self.app.db.x("DELETE FROM tripwire_hit WHERE id <= (SELECT max(id) FROM tripwire_hit) - ?", (KEEP,))
        self.app.alerts.raise_("tripwire", "%s touched port %d" % (who, port),
                               "%s connected to %s:%d" % (src, dst_ip, port), level="bad", ref=src, dedup_s=600)

    # ---------------------------------------------------------------- API
    def hits(self, n=50):
        rows = self.app.db.q("SELECT t, src, mac, device, dst, port FROM tripwire_hit ORDER BY id DESC LIMIT ?", (n,))
        return [{"t": r[0], "src": r[1], "mac": r[2], "device": r[3], "dst": r[4], "port": r[5]} for r in rows]

    def status(self):
        with self.lock:
            bound = [{"ip": ip, "port": p} for _, ip, p in self.socks]
            errs = list(self.errors)
        return {"settings": self.settings(), "bound": bound, "errors": errs, "hits": self.hits(50),
                "interfaces": [{"device": d, "ips": ips} for d, ips in self.internal_ips().items()]}

    def full(self):
        r = self.app.db.q("SELECT count(*), max(t) FROM tripwire_hit WHERE t > ?", (int(time.time()) - 86400,))[0]
        last = self.app.db.q("SELECT t, src, device, port FROM tripwire_hit ORDER BY id DESC LIMIT 1")
        with self.lock:
            n = len(self.socks)
        return {"enabled": bool(self.settings()["enabled"]), "armed": n, "hits_24h": r[0] or 0,
                "last_hit": {"t": last[0][0], "src": last[0][1], "device": last[0][2], "port": last[0][3]} if last else None}

    def get(self, path, query, user):
        if path in ("status", ""):
            return self.status()
        return None

    def post(self, path, body, user):
        if path == "clear":
            self.app.db.x("DELETE FROM tripwire_hit")
            return {"ok": True}
        if path == "settings":
            ports = body.get("ports", [])
            if not isinstance(ports, list):
                raise ValueError("ports must be a list")
            clean = []
            for p in ports:
                try:
                    p = int(p)
                except (TypeError, ValueError):
                    raise ValueError("invalid port: %r" % (p,))
                if not 1 <= p <= 65535:
                    raise ValueError("port %d is outside 1-65535" % p)
                if p in self.reserved:
                    raise ValueError("port %d is used by netdash or OPNsense" % p)
                if p not in clean:
                    clean.append(p)
            if len(clean) > MAX_PORTS:
                raise ValueError("at most %d ports" % MAX_PORTS)
            known = set(self.internal_ips())
            ifs = [str(i) for i in body.get("ifaces", []) or []]
            for i in ifs:
                if i not in known:
                    raise ValueError("unknown or non-internal interface: %s" % i)
            enabled = bool(body.get("enabled"))
            if enabled and not clean:
                raise ValueError("choose at least one port")
            self.app.db.kv_set(KV, {"enabled": enabled, "ports": clean, "ifaces": ifs})
            self.apply()
            out = self.status()
            if enabled and not out["bound"]:
                raise ValueError("Could not bind any port: " + "; ".join(
                    "%s:%d %s" % (e["ip"], e["port"], e["error"]) for e in out["errors"][:3] or [{"ip": "-", "port": 0, "error": "no internal IPv4 address"}]))
            return out
        return None
