"""Notify: delivers journal alerts to ntfy / Discord / webhook / Gatus and adds extra alert sources.

Delivery
  * Settings live in kv `notify`: {channels:[{id,type,url,token?,enabled}], min_level, kinds:{kind:bool},
    cooldown_s, resolved, quiet:{from,to,min_level}, sources:{name:bool}}. No channels by default = nothing is sent.
  * Alerts arrive through `app.alerts.listeners` and are queued; ONE worker thread sends them
    (10 s timeout, 3 attempts with backoff, cooldown per kind+title, quiet hours).
  * "Resolved" messages: Alerts.resolve() has no listener hook, so __init__ wraps the instance method
    `app.alerts.resolve` (monkey patch on the instance only). The wrapper checks whether an open alert of
    kind+ref existed, calls the original, and queues a "resolved" message for it.
  * Delivery log: the last 100 sends (in memory) with status.

Extra sources (polled every 30 s from app.state, each toggled in settings.sources, default on)
  gateway, wireguard, ipv6, flaps, pools, services. They only write journal entries (raise_/resolve).
"""
import datetime
import ipaddress
import json
import math
import queue
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

LEVELS = {"info": 0, "warn": 1, "bad": 2}
TYPES = ("ntfy", "discord", "webhook", "gatus")
SOURCES = ("gateway", "wireguard", "ipv6", "flaps", "pools", "services")
DEFAULTS = {"channels": [], "min_level": "warn", "kinds": {}, "cooldown_s": 300, "resolved": True,
            "quiet": {"from": "23:00", "to": "07:00", "min_level": "bad", "enabled": False},
            "sources": {s: True for s in SOURCES}}
NTFY_PRIO = {"info": "2", "warn": "3", "bad": "5"}
NTFY_TAGS = {"info": "information_source", "warn": "warning", "bad": "rotating_light"}
DISCORD_COLOR = {"info": 0x3B82F6, "warn": 0xF59E0B, "bad": 0xEF4444, "ok": 0x22C55E}
TIMEOUT = 10
ATTEMPTS = 3
FLAP_WINDOW = 600
FLAP_MAX = 3
WG_STALE = 300
POOL_FULL_PCT = 90
POOL_DAYS = 30
KEEP_DAYS = 35


def _check_url(u):
    u = (u or "").strip()
    p = urllib.parse.urlsplit(u)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise ValueError("URL must start with http:// or https://")
    return u


def _hm(s, default):
    try:
        h, m = str(s).split(":")
        return int(h) * 60 + int(m)
    except Exception:
        return default


def _num(v):
    try:
        return float(str(v).replace("%", "").replace("ms", "").strip())
    except Exception:
        return None


def forecast(points):
    """points [(day, used)] -> (slope per day, days until full is computed by the caller)"""
    n = len(points)
    if n < 3:
        return None
    xs = [p[0] for p in points]
    if max(xs) - min(xs) < 3:
        return None
    mx = sum(xs) / n
    my = sum(p[1] for p in points) / n
    den = sum((x - mx) ** 2 for x in xs)
    if den == 0:
        return None
    return sum((p[0] - mx) * (p[1] - my) for p in points) / den


class Feature:
    name = "notify"

    def __init__(self, app):
        self.app = app
        self.q = queue.Queue(maxsize=200)
        self.log = []                 # newest first, max 100
        self.loglock = threading.Lock()
        self.last_sent = {}           # kind|title -> t
        self.polls = {}               # per-source scratch state (memory only)
        app.db.x("""CREATE TABLE IF NOT EXISTS notify_flap (port TEXT, t INTEGER, up INTEGER)""")
        app.db.x("CREATE INDEX IF NOT EXISTS notify_flap_t ON notify_flap(t)")
        app.db.x("""CREATE TABLE IF NOT EXISTS notify_pool (pool TEXT, day INTEGER, used REAL, size REAL,
                    PRIMARY KEY (pool, day))""")
        app.alerts.listeners.append(self.on_alert)
        self._orig_resolve = app.alerts.resolve
        app.alerts.resolve = self._resolve_wrapper     # instance-level monkey patch, see module docstring

    # ------------------------------------------------------------ settings
    def settings(self):
        s = self.app.db.kv_get("notify") or {}
        out = json.loads(json.dumps(DEFAULTS))
        for k in ("min_level", "cooldown_s", "resolved"):
            if k in s:
                out[k] = s[k]
        out["channels"] = [c for c in (s.get("channels") or []) if isinstance(c, dict)]
        out["kinds"] = dict(s.get("kinds") or {})
        out["quiet"].update(s.get("quiet") or {})
        out["sources"].update(s.get("sources") or {})
        return out

    def _public_settings(self):
        s = self.settings()
        s["channels"] = [dict({k: v for k, v in c.items() if k != "token"}, token_set=bool(c.get("token")))
                         for c in s["channels"]]
        return s

    def _save(self, body):
        old = self.settings()
        s = {}
        chans = []
        seen = set()
        for c in (body.get("channels") or [])[:12]:
            typ = c.get("type")
            if typ not in TYPES:
                raise ValueError("Channel type: ntfy, discord, webhook or gatus")
            url = _check_url(c.get("url"))
            cid = str(c.get("id") or "")[:16] or "c%d" % int(time.time() * 1000 % 10 ** 9)
            while cid in seen:
                cid += "x"
            seen.add(cid)
            prev = next((o for o in old["channels"] if o.get("id") == cid), {})
            tok = c.get("token")
            token = prev.get("token", "") if tok is None else str(tok).strip()[:500]
            chans.append({"id": cid, "type": typ, "url": url, "token": token, "enabled": bool(c.get("enabled", True))})
        s["channels"] = chans
        ml = body.get("min_level", old["min_level"])
        s["min_level"] = ml if ml in LEVELS else "warn"
        s["kinds"] = {str(k)[:40]: bool(v) for k, v in (body.get("kinds") or {}).items()}
        try:
            s["cooldown_s"] = max(0, min(86400, int(body.get("cooldown_s", old["cooldown_s"]))))
        except (TypeError, ValueError):
            raise ValueError("Cooldown must be a number of seconds")
        s["resolved"] = bool(body.get("resolved", True))
        q = body.get("quiet") or {}
        qm = q.get("min_level", "bad")
        s["quiet"] = {"enabled": bool(q.get("enabled")), "from": str(q.get("from") or "23:00")[:5],
                      "to": str(q.get("to") or "07:00")[:5], "min_level": qm if qm in LEVELS else "bad"}
        for k in ("from", "to"):
            if _hm(s["quiet"][k], None) is None:
                raise ValueError("Quiet hours: use HH:MM")
        s["sources"] = {n: bool((body.get("sources") or {}).get(n, True)) for n in SOURCES}
        self.app.db.kv_set("notify", s)
        return self._public_settings()

    # ------------------------------------------------------------ queue and delivery
    def on_alert(self, kind, level, title, detail):
        self._enqueue({"kind": kind, "level": level, "title": title, "detail": detail or "", "resolved": False})

    def _resolve_wrapper(self, kind, ref):
        try:
            rows = self.app.db.q("SELECT title, level, detail FROM alert WHERE kind=? AND ref=? AND resolved IS NULL",
                                 (kind, ref))
        except Exception:
            rows = []
        r = self._orig_resolve(kind, ref)
        for title, level, detail in rows[:3]:
            self._enqueue({"kind": kind, "level": level, "title": title, "detail": detail or "", "resolved": True})
        return r

    def _enqueue(self, m):
        m["t"] = int(time.time())
        if not self.settings()["channels"]:
            return
        try:
            self.q.put_nowait(m)
        except queue.Full:
            pass

    def _allowed(self, m, s):
        lv = LEVELS.get(m["level"], 1)
        if lv < LEVELS.get(s["min_level"], 1):
            return "below min level"
        if s["kinds"].get(m["kind"]) is False:
            return "kind muted"
        if m["resolved"] and not s["resolved"]:
            return "resolved messages off"
        q = s["quiet"]
        if q.get("enabled"):
            now = datetime.datetime.now()
            cur = now.hour * 60 + now.minute
            a, b = _hm(q["from"], 1380), _hm(q["to"], 420)
            inq = (a <= cur < b) if a <= b else (cur >= a or cur < b)
            if inq and lv < LEVELS.get(q["min_level"], 2):
                return "quiet hours"
        if not m["resolved"]:
            key = m["kind"] + "|" + m["title"]
            cd = s["cooldown_s"]
            if cd and time.time() - self.last_sent.get(key, 0) < cd:
                return "cooldown"
        return None

    def _worker(self):
        while True:
            m = self.q.get()
            try:
                s = self.settings()
                why = self._allowed(m, s)
                if why:
                    continue
                if not m["resolved"]:
                    self.last_sent[m["kind"] + "|" + m["title"]] = time.time()
                    if len(self.last_sent) > 2000:
                        cut = time.time() - 86400
                        self.last_sent = {k: v for k, v in self.last_sent.items() if v > cut}
                for c in s["channels"]:
                    if c.get("enabled", True):
                        self._deliver(c, m, retries=ATTEMPTS)
            except Exception as e:
                self._log({"channel": "-", "type": "-", "title": m.get("title"), "ok": False, "error": str(e)[:200]})

    def _log(self, e):
        e["t"] = int(time.time())
        with self.loglock:
            self.log.insert(0, e)
            del self.log[100:]

    def _build(self, c, m):
        """-> (url, headers, body bytes) for one channel and message"""
        typ, url, tok = c["type"], c["url"], c.get("token") or ""
        title = ("✔ resolved: " + m["title"]) if m["resolved"] else m["title"]
        htitle = ("resolved: " + m["title"]) if m["resolved"] else m["title"]   # HTTP headers are latin-1 only
        lvl = "info" if m["resolved"] else m["level"]
        h = {"User-Agent": "netdash"}
        if typ == "ntfy":
            h.update({"Title": htitle.encode("latin-1", "replace").decode("latin-1"),
                      "Priority": "2" if m["resolved"] else NTFY_PRIO.get(lvl, "3"),
                      "Tags": "white_check_mark" if m["resolved"] else NTFY_TAGS.get(lvl, "warning")})
            if tok:
                h["Authorization"] = "Bearer " + tok
            return url, h, (m["detail"] or title).encode()
        if typ == "discord":
            h["Content-Type"] = "application/json"
            col = DISCORD_COLOR["ok" if m["resolved"] else lvl]
            body = {"embeds": [{"title": title[:250], "description": (m["detail"] or "")[:1800], "color": col,
                                "footer": {"text": "netdash · " + m["kind"]},
                                "timestamp": datetime.datetime.utcfromtimestamp(m["t"]).strftime("%Y-%m-%dT%H:%M:%SZ")}]}
            return url, h, json.dumps(body).encode()
        if typ == "gatus":
            p = urllib.parse.urlsplit(url)
            ok = m["resolved"] or lvl == "info"
            qs = urllib.parse.parse_qsl(p.query)
            qs = [(k, v) for k, v in qs if k not in ("success", "error")]
            qs.append(("success", "true" if ok else "false"))
            if not ok:
                qs.append(("error", (title + (": " + m["detail"] if m["detail"] else ""))[:200]))
            url = urllib.parse.urlunsplit((p.scheme, p.netloc, p.path, urllib.parse.urlencode(qs), ""))
            if tok:
                h["Authorization"] = "Bearer " + tok
            return url, h, b""
        h["Content-Type"] = "application/json"
        if tok:
            h["Authorization"] = "Bearer " + tok
        body = {"kind": m["kind"], "level": m["level"], "title": m["title"], "detail": m["detail"], "t": m["t"]}
        if m["resolved"]:
            body["resolved"] = True
        return url, h, json.dumps(body).encode()

    def _deliver(self, c, m, retries=ATTEMPTS):
        err = None
        for i in range(retries):
            try:
                url, h, body = self._build(c, m)
                req = urllib.request.Request(url, data=body, headers=h, method="POST")
                with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                    code = r.status
                    r.read(512)
                if 200 <= code < 300:
                    self._log({"channel": c.get("id"), "type": c["type"], "title": m["title"], "kind": m["kind"],
                               "resolved": m["resolved"], "ok": True, "status": code, "tries": i + 1})
                    return True, "HTTP %d" % code
                err = "HTTP %d" % code
            except urllib.error.HTTPError as e:
                err = "HTTP %d" % e.code
                if e.code in (400, 401, 403, 404):      # retrying will not help
                    break
            except Exception as e:
                err = (type(e).__name__ + ": " + str(getattr(e, "reason", e)))[:160]
            if i + 1 < retries:
                time.sleep(2 ** i * 2)
        self._log({"channel": c.get("id"), "type": c["type"], "title": m["title"], "kind": m["kind"],
                   "resolved": m["resolved"], "ok": False, "error": err, "tries": retries})
        return False, err

    # ------------------------------------------------------------ extra alert sources
    def start(self):
        threading.Thread(target=self._worker, name="notify-send", daemon=True).start()
        self.app.every("notify_sources", 30, self.poll, 20)
        self.app.every("notify_prune", 3600, self.prune, 120)

    def prune(self):
        cut = int(time.time() - KEEP_DAYS * 86400)
        self.app.db.x("DELETE FROM notify_flap WHERE t<?", (cut,))
        self.app.db.x("DELETE FROM notify_pool WHERE day<?", (int(cut // 86400),))

    def poll(self):
        on = self.settings()["sources"]
        for name in SOURCES:
            if not on.get(name, True):
                continue
            try:
                getattr(self, "src_" + name)()
            except Exception as e:
                self.polls["err_" + name] = str(e)

    def _raise(self, kind, title, detail, level, ref):
        self.app.alerts.raise_(kind, title, detail, level=level, ref=ref, dedup_s=86400)

    def src_gateway(self):
        st = self.polls.setdefault("gw", {})
        for g in self.app.state.get("gateways") or []:
            if not isinstance(g, dict) or not g.get("name"):
                continue
            n = g["name"]
            status = str(g.get("status") or "").lower()
            loss = _num(g.get("loss"))
            down = "down" in status or "offline" in str(g.get("status_translated") or "").lower()
            bad = down or (loss is not None and loss > 20)
            s = st.setdefault(n, {"bad": 0, "alert": False})
            if bad:
                s["bad"] += 1
                if s["bad"] >= 3 and not s["alert"]:
                    s["alert"] = True
                    why = "gateway down" if down else "packet loss %.0f %%" % loss
                    self._raise("gateway", "WAN gateway %s: %s" % (n, why),
                                "Status %s, loss %s, delay %s" % (g.get("status_translated") or status, g.get("loss"), g.get("delay")),
                                "bad", n)
            else:
                s["bad"] = 0
                if s["alert"]:
                    s["alert"] = False
                    self.app.alerts.resolve("gateway", n)

    def src_wireguard(self):
        st = self.polls.setdefault("wg", {})
        for p in self.app.state.get("wireguard") or []:
            if not isinstance(p, dict) or p.get("type") != "peer":
                continue
            key = str(p.get("public-key") or "")
            age = p.get("latest-handshake-age")
            if not key or age is None:
                continue                      # never had a handshake
            label = p.get("name") or key[:8]
            ref = "%s:%s" % (p.get("if"), key[:12])
            if age > WG_STALE:
                if not st.get(ref):
                    st[ref] = True
                    self._raise("wireguard", "WireGuard peer %s: no handshake for %d min" % (label, age // 60),
                                "Last handshake %d s ago on %s" % (age, p.get("if")), "warn", ref)
            elif st.get(ref):
                st[ref] = False
                self.app.alerts.resolve("wireguard", ref)

    @staticmethod
    def _prefix(addr6):
        items = addr6 if isinstance(addr6, (list, tuple)) else str(addr6 or "").replace(",", " ").split()
        for a in items:
            a = str(a).split("%")[0]
            try:
                ip = ipaddress.ip_interface(a if "/" in a else a + "/64")
            except ValueError:
                continue
            a6 = ip.ip
            if ip.version == 6 and not (a6.is_link_local or a6.is_loopback or a6.is_multicast or a6.is_unspecified
                                        or (int(a6) >> 121) == 0x7E):     # fc00::/7 = ULA
                return str(ipaddress.ip_network((int(ip.ip) >> 64 << 64, 64)))
        return None

    def src_ipv6(self):
        rows = self.app.state.get("ifinfo") or []
        wan = next((r for r in rows if str(r.get("identifier") or "").lower() == "wan"), None) \
            or next((r for r in rows if str(r.get("description") or "").upper() == "WAN"), None)
        if not wan:
            return
        pre = self._prefix(wan.get("addr6"))
        if not pre:
            return
        old = self.app.db.kv_get("notify_v6prefix")
        if old != pre:
            self.app.db.kv_set("notify_v6prefix", pre)
            if old:
                self.app.alerts.raise_("ipv6", "WAN IPv6 prefix changed", "%s -> %s" % (old, pre), level="info", ref=pre)

    def src_flaps(self):
        sw = self.app.state.get("switch") or {}
        last = self.polls.setdefault("ports", {})
        now = int(time.time())
        for p in sw.get("ports") or []:
            n = str(p.get("name") or p.get("idx"))
            up = 1 if p.get("up") else 0
            if n in last and last[n] != up:
                self.app.db.x("INSERT INTO notify_flap(port,t,up) VALUES(?,?,?)", (n, now, up))
            last[n] = up
            c = self.app.db.q("SELECT count(*) FROM notify_flap WHERE port=? AND t>?", (n, now - FLAP_WINDOW))[0][0]
            fl = self.polls.setdefault("flapping", {})
            if c > FLAP_MAX:
                if not fl.get(n):
                    fl[n] = True
                    self._raise("link_flap", "Switch port %s is flapping" % n,
                                "%d link changes in the last 10 minutes" % c, "warn", n)
            elif c == 0 and fl.get(n):
                fl[n] = False
                self.app.alerts.resolve("link_flap", n)

    def src_pools(self):
        un = self.app.state.get("unraid") or {}
        day = int(time.time() // 86400)
        alerting = self.polls.setdefault("poolalert", {})
        for p in un.get("pools") or []:
            size, used = p.get("fs_size"), p.get("fs_used")
            if not size or used is None:
                continue
            self.app.db.x("INSERT OR REPLACE INTO notify_pool(pool,day,used,size) VALUES(?,?,?,?)",
                          (p["name"], day, used, size))
            f = self._pool_forecast(p["name"], used, size)
            pctu = 100.0 * used / size
            reasons = []
            if pctu >= POOL_FULL_PCT:
                reasons.append("%.0f %% used" % pctu)
            if f["days"] is not None and f["days"] < POOL_DAYS:
                reasons.append("full in ~%d days" % f["days"])
            if reasons:
                if not alerting.get(p["name"]):
                    alerting[p["name"]] = True
                    self._raise("pool_full", "Pool %s: %s" % (p["name"], ", ".join(reasons)),
                                "Growth trend over the last 30 days", "bad" if pctu >= 95 else "warn", p["name"])
            elif alerting.get(p["name"]):
                alerting[p["name"]] = False
                self.app.alerts.resolve("pool_full", p["name"])

    def _pool_forecast(self, pool, used, size):
        rows = self.app.db.q("SELECT day, used FROM notify_pool WHERE pool=? AND day>=? ORDER BY day",
                             (pool, int(time.time() // 86400) - 30))
        slope = forecast([(r[0], r[1]) for r in rows])
        days = None
        if slope and slope > 0:
            days = max(0, int(math.ceil((size - used) / slope)))
        return {"slope": slope, "days": days, "rows": rows}

    def src_services(self):
        st = self.polls.setdefault("svc", {})
        for s in self.app.state.get("services") or []:
            if not isinstance(s, dict):
                continue
            n = s.get("id") or s.get("name")
            if not n:
                continue
            run = bool(s.get("running"))
            if run:
                if st.get(n) == "stopped":
                    self.app.alerts.resolve("service", n)
                st[n] = "running"
            elif st.get(n) == "running":
                st[n] = "stopped"
                self._raise("service", "Service %s stopped" % (s.get("description") or n), "It was running before", "warn", n)

    # ------------------------------------------------------------ API
    def full(self):
        s = self.settings()
        chans = [c for c in s["channels"] if c.get("enabled", True)]
        with self.loglock:
            fails = sum(1 for e in self.log[:10] if not e.get("ok"))
        return {"channels": len(chans), "recent_failures": fails}

    def get(self, path, query, user):
        if path == "settings":
            return self._public_settings()
        if path == "log":
            with self.loglock:
                return {"log": list(self.log)}
        if path == "flaps":
            days = max(1, min(30, int(query.get("days") or 7)))
            now = int(time.time())
            rows = self.app.db.q("SELECT port, t, up FROM notify_flap WHERE t>? ORDER BY t", (now - days * 86400,))
            ports = {}
            for port, t, up in rows:
                ports.setdefault(port, []).append([t, up])
            cur = {str(p.get("name") or p.get("idx")): bool(p.get("up"))
                   for p in (self.app.state.get("switch") or {}).get("ports") or []}
            out = [{"port": k, "events": v, "up": cur.get(k), "flaps": len(v)} for k, v in ports.items()]
            out.sort(key=lambda x: -x["flaps"])
            return {"days": days, "t": now, "ports": out}
        if path == "pools":
            un = self.app.state.get("unraid") or {}
            out = []
            for p in un.get("pools") or []:
                size, used = p.get("fs_size"), p.get("fs_used")
                if not size or used is None:
                    continue
                f = self._pool_forecast(p["name"], used, size)
                out.append({"name": p["name"], "size": size * 1024, "used": used * 1024,
                            "history": [[r[0] * 86400, r[1] * 1024] for r in f["rows"]],
                            "slope_per_day": None if f["slope"] is None else f["slope"] * 1024,
                            "days_to_full": f["days"]})
            return {"pools": out}
        return None

    def post(self, path, body, user):
        if path == "settings":
            return self._save(body or {})
        if path == "test":
            cid = (body or {}).get("channel") or (body or {}).get("id")
            c = next((c for c in self.settings()["channels"] if c.get("id") == cid), None)
            if not c:
                raise ValueError("Unknown channel")
            m = {"kind": "test", "level": "info", "title": "netdash test message",
                 "detail": "If you can read this, the channel works.", "resolved": False, "t": int(time.time())}
            ok, msg = self._deliver(c, m, retries=1)
            return {"ok": ok, "message": msg}
        return None
