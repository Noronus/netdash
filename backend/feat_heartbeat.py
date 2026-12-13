"""Heartbeat checks (dead-man's switch for cron/backup jobs) and TLS certificate expiry.

A job pings /api/pub/heartbeat/<token> (success), .../fail or .../start. No ping within
period + grace raises an alert; the next ping resolves it. Certificates of the reverse proxy
hosts and of https Gatus endpoints are read every 6 h (chain is not verified, only notAfter).
"""
import hmac
import json
import os
import secrets
import socket
import ssl
import tempfile
import threading
import time
import urllib.parse

KEEP_PINGS = 20
BODY_MAX = 2048


def _int(v, lo, hi, what):
    try:
        n = int(v)
    except (TypeError, ValueError):
        raise ValueError("%s must be a number" % what)
    if not lo <= n <= hi:
        raise ValueError("%s must be between %d and %d" % (what, lo, hi))
    return n


def cert_not_after(host, ip=None, port=443, timeout=6):
    """notAfter (epoch) of the certificate served for SNI `host` at ip:port, chain not verified"""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with socket.create_connection((ip or host, port), timeout=timeout) as s:
        with ctx.wrap_socket(s, server_hostname=host) as t:
            der = t.getpeercert(binary_form=True)
    pem = ssl.DER_cert_to_PEM_cert(der)
    fd, path = tempfile.mkstemp(suffix=".pem")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(pem)
        info = ssl._ssl._test_decode_cert(path)
    finally:
        os.unlink(path)
    return ssl.cert_time_to_seconds(info["notAfter"])


class Feature:
    name = "heartbeat"

    def __init__(self, app):
        self.app = app
        self.db = app.db
        self.lock = threading.Lock()
        self.last_ping = {}      # token -> monotonic time of the last accepted ping (rate limit)
        self.bad_ip = {}         # ip -> [window start, count] of unknown tokens
        self.certs = []
        self.db.x("""CREATE TABLE IF NOT EXISTS hb_check (
                        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, token TEXT, period_s INTEGER,
                        grace_s INTEGER, last_ping INTEGER, last_status TEXT, created INTEGER)""")
        self.db.x("""CREATE TABLE IF NOT EXISTS hb_ping (
                        id INTEGER PRIMARY KEY AUTOINCREMENT, check_id INTEGER, t INTEGER, status TEXT, body TEXT)""")
        self.db.x("CREATE INDEX IF NOT EXISTS hb_ping_c ON hb_ping(check_id, id)")
        try:
            self.certs = json.loads(self.db.kv_get("heartbeat_certs") or "[]")
        except Exception:
            self.certs = []

    def start(self):
        self.app.every("heartbeat", 30, self.scan, 20)
        self.app.every("heartbeat_certs", 6 * 3600, self.scan_certs, 90)

    # ------------------------------------------------------------ model
    COLS = "id, name, token, period_s, grace_s, last_ping, last_status, created"

    def _rows(self):
        keys = ("id", "name", "token", "period_s", "grace_s", "last_ping", "last_status", "created")
        return [dict(zip(keys, r)) for r in self.db.q("SELECT %s FROM hb_check ORDER BY name COLLATE NOCASE" % self.COLS)]

    @staticmethod
    def _status(c, now):
        ref = c["last_ping"] or c["created"] or now
        late = now - ref > c["period_s"] + c["grace_s"]
        if c["last_status"] == "fail":
            return "fail"
        if late:
            return "late"
        return "ok" if c["last_ping"] else "new"

    def _view(self, c, now):
        pings = self.db.q("SELECT t, status, body FROM hb_ping WHERE check_id=? ORDER BY id DESC LIMIT ?",
                          (c["id"], KEEP_PINGS))
        return {
            "id": c["id"], "name": c["name"], "token": c["token"], "period_s": c["period_s"], "grace_s": c["grace_s"],
            "last_ping": c["last_ping"], "last_status": c["last_status"], "created": c["created"],
            "status": self._status(c, now),
            "path": "/api/pub/heartbeat/" + c["token"],
            "pings": [{"t": t, "status": s, "body": b or ""} for t, s, b in pings],
        }

    # ------------------------------------------------------------ public ping
    def public(self, path, q, ip):
        parts = [p for p in path.strip("/").split("/") if p]
        if not parts or len(parts) > 2:
            return None
        token = parts[0]
        kind = parts[1] if len(parts) == 2 else "ok"
        if kind not in ("ok", "fail", "start"):
            return None
        now = time.time()
        with self.lock:
            w = self.bad_ip.get(ip)
            if w and now - w[0] < 60 and w[1] >= 30:
                return {"error": "too many requests"}, 429
        found = None
        for c in self._rows():
            if hmac.compare_digest(c["token"].encode(), token.encode()):
                found = c
        if not found:
            with self.lock:
                w = self.bad_ip.get(ip)
                if not w or now - w[0] >= 60:
                    w = self.bad_ip[ip] = [now, 0]
                w[1] += 1
                if len(self.bad_ip) > 500:
                    self.bad_ip = {k: v for k, v in self.bad_ip.items() if now - v[0] < 60}
            return None
        with self.lock:
            if now - self.last_ping.get(found["token"], 0) < 1:
                return {"error": "rate limited"}, 429
            self.last_ping[found["token"]] = now
        body = (q.get("_body") or "")[:BODY_MAX]
        t = int(now)
        cid = found["id"]
        self.db.x("INSERT INTO hb_ping(check_id, t, status, body) VALUES(?,?,?,?)", (cid, t, kind, body))
        self.db.x("DELETE FROM hb_ping WHERE check_id=? AND id NOT IN "
                  "(SELECT id FROM hb_ping WHERE check_id=? ORDER BY id DESC LIMIT ?)", (cid, cid, KEEP_PINGS))
        if kind == "start":
            return {"ok": True}
        self.db.x("UPDATE hb_check SET last_ping=?, last_status=? WHERE id=?", (t, kind, cid))
        al = self.app.alerts
        al.resolve("heartbeat", "%d:miss" % cid)
        if kind == "ok":
            al.resolve("heartbeat", "%d:fail" % cid)
        else:
            al.raise_("heartbeat", "%s reported a failure" % found["name"], body[:500], level="bad",
                      ref="%d:fail" % cid, dedup_s=3600)
        return {"ok": True}

    # ------------------------------------------------------------ scan
    def scan(self):
        now = time.time()
        for c in self._rows():
            if self._status(c, now) == "late":
                self.app.alerts.raise_(
                    "heartbeat", "%s missed its ping" % c["name"],
                    "Expected every %d s (+%d s grace)" % (c["period_s"], c["grace_s"]),
                    level="warn", ref="%d:miss" % c["id"], dedup_s=30 * 86400)
        with self.lock:
            self.last_ping = {k: v for k, v in self.last_ping.items() if now - v < 60}

    # ------------------------------------------------------------ certificates
    def _hosts(self):
        """list of (host, connect_ip or None, source)"""
        out = []
        px = getattr(self.app, "proxy", None)
        if px:
            try:
                for e in px.list():
                    if e.get("domain"):
                        out.append((e["domain"], getattr(px, "answer_ip", None), "proxy"))
            except Exception:
                pass
        try:
            gc = getattr(self.app, "gatuscfg", None)
            if gc and gc.available():
                for ep in gc.load() or []:
                    u = urllib.parse.urlparse(str(ep.get("url") or ""))
                    if u.scheme == "https" and u.hostname:
                        out.append((u.hostname, None, "gatus"))
        except Exception:
            pass
        seen, res = set(), []
        for h, ip, src in out:
            if h not in seen:
                seen.add(h)
                res.append((h, ip, src))
        return res[:60]

    def scan_certs(self):
        now = time.time()
        res = []
        for host, ip, src in self._hosts():
            row = {"host": host, "source": src, "not_after": None, "days": None, "error": None}
            try:
                na = cert_not_after(host, ip)
                row["not_after"] = int(na)
                row["days"] = int((na - now) // 86400)
            except Exception as e:
                row["error"] = ("%s: %s" % (type(e).__name__, e))[:120]
            res.append(row)
            time.sleep(0.2)
        al = self.app.alerts
        for r in res:
            d = r["days"]
            for lvl in ("warn", "bad"):
                ref = "cert:%s:%s" % (r["host"], lvl)
                want = d is not None and ((d < 7) if lvl == "bad" else (7 <= d < 30))
                if want:
                    al.raise_("heartbeat", "Certificate for %s expires in %d days" % (r["host"], max(d, 0)),
                              level=lvl, ref=ref, dedup_s=30 * 86400)
                else:
                    al.resolve("heartbeat", ref)
        res.sort(key=lambda r: (r["days"] is None, r["days"] if r["days"] is not None else 0))
        self.certs = res
        self.db.kv_set("heartbeat_certs", json.dumps(res))

    # ------------------------------------------------------------ API
    def full(self):
        now = time.time()
        rows = self._rows()
        return {
            "checks": [{"id": c["id"], "name": c["name"], "status": self._status(c, now),
                        "last_ping": c["last_ping"], "period_s": c["period_s"]} for c in rows],
            "certs_soon": sum(1 for c in self.certs if c.get("days") is not None and c["days"] < 30),
        }

    def get(self, path, q, user):
        if path in ("", "list"):
            now = time.time()
            return {"checks": [self._view(c, now) for c in self._rows()]}
        if path == "certs":
            return {"certs": self.certs}
        return None

    def post(self, path, b, user):
        if path == "create":
            name, per, grace = self._fields(b)
            token = secrets.token_urlsafe(18)
            self.db.x("INSERT INTO hb_check(name, token, period_s, grace_s, created) VALUES(?,?,?,?,?)",
                      (name, token, per, grace, int(time.time())))
            return {"ok": True, "token": token, "path": "/api/pub/heartbeat/" + token}
        if path == "update":
            cid = _int(b.get("id"), 1, 2 ** 31, "id")
            name, per, grace = self._fields(b)
            self.db.x("UPDATE hb_check SET name=?, period_s=?, grace_s=? WHERE id=?", (name, per, grace, cid))
            return {"ok": True}
        if path == "delete":
            cid = _int(b.get("id"), 1, 2 ** 31, "id")
            self.db.x("DELETE FROM hb_check WHERE id=?", (cid,))
            self.db.x("DELETE FROM hb_ping WHERE check_id=?", (cid,))
            self.app.alerts.resolve("heartbeat", "%d:miss" % cid)
            self.app.alerts.resolve("heartbeat", "%d:fail" % cid)
            return {"ok": True}
        if path == "scan_certs":
            threading.Thread(target=self.scan_certs, daemon=True).start()
            return {"ok": True}
        return None

    @staticmethod
    def _fields(b):
        name = str(b.get("name") or "").strip()
        if not name or len(name) > 80:
            raise ValueError("Name is required (max 80 characters)")
        return name, _int(b.get("period_s"), 10, 366 * 86400, "Period"), _int(b.get("grace_s", 300), 0, 30 * 86400, "Grace")
