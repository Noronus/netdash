"""Presence history, new-device queue and radar data.

Every 30 s the device list is read and online/offline transitions are written to presence_span(mac, start, end);
an open span (end IS NULL) means the device is online right now.
"""
import re
import time

TICK = 30
KEEP_S = 90 * 86400
NEW_S = 14 * 86400
RANGES = {"24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400}
MAC_RE = re.compile(r"^[0-9a-f]{2}(:[0-9a-f]{2}){5}$")


def _mac(v):
    m = str(v or "").strip().lower().replace("-", ":")
    if not MAC_RE.match(m):
        raise ValueError("invalid MAC address")
    return m


class Feature:
    name = "presence"

    def __init__(self, app):
        self._full, self._full_t = None, 0
        self.app = app
        self.db = app.db
        self.db.x("CREATE TABLE IF NOT EXISTS presence_span (mac TEXT, start INTEGER, end INTEGER)")
        self.db.x("CREATE INDEX IF NOT EXISTS presence_span_mac ON presence_span(mac, start)")
        self.db.x("CREATE INDEX IF NOT EXISTS presence_span_end ON presence_span(end)")
        self._close_dangling()
        self._cache = None

    def _close_dangling(self):
        """spans still open from before a restart end at the last heartbeat we wrote (or at their start)"""
        hb = int(self.db.kv_get("presence_hb", 0) or 0)
        self.db.x("UPDATE presence_span SET end = MAX(start, MIN(?, ?)) WHERE end IS NULL",
                  (hb or int(time.time()), int(time.time())))

    def start(self):
        self.app.every("presence", TICK, self.tick, 20)

    # ---- collector
    def _devices(self):
        return self.app.build_devices() or []

    def tick(self):
        now = int(time.time())
        devs = self._devices()
        if not self.db.kv_get("presence_seeded"):
            macs = sorted(d["mac"] for d in devs)
            self.db.kv_set("presence_trusted", macs)
            self.db.kv_set("presence_alerted", macs)
            self.db.kv_set("presence_seeded", True)
        online = {d["mac"] for d in devs if d.get("online")}
        openm = {r[0] for r in self.db.q("SELECT mac FROM presence_span WHERE end IS NULL")}
        for m in online - openm:
            self.db.x("INSERT INTO presence_span(mac, start, end) VALUES(?,?,NULL)", (m, now))
        for m in openm - online:
            self.db.x("UPDATE presence_span SET end=? WHERE mac=? AND end IS NULL", (now, m))
        self.db.kv_set("presence_hb", now)
        self._alert_new(devs, now)
        if now % 3600 < TICK:
            self.db.x("DELETE FROM presence_span WHERE end IS NOT NULL AND end < ?", (now - KEEP_S,))
        self._cache = None

    def _alert_new(self, devs, now):
        trusted = set(self.db.kv_get("presence_trusted", []) or [])
        alerted = set(self.db.kv_get("presence_alerted", []) or [])
        changed = False
        for d in devs:
            m = d["mac"]
            if m in trusted or m in alerted or (d.get("first_seen") or 0) < now - NEW_S:
                continue
            alerted.add(m)
            changed = True
            self.app.alerts.raise_("new_device", "New device: %s" % (d.get("name") or m),
                                   "%s on %s (%s)" % (d.get("ip") or "no IP", d.get("network") or "unknown network",
                                                      d.get("vendor") or "unknown vendor"),
                                   level="info", ref=m, dedup_s=86400)
        if changed:
            self.db.kv_set("presence_alerted", sorted(alerted))

    # ---- queue
    def _queue(self):
        now = time.time()
        trusted = set(self.db.kv_get("presence_trusted", []) or [])
        out = []
        for d in self._devices():
            if d["mac"] in trusted or (d.get("first_seen") or 0) < now - NEW_S:
                continue
            out.append({"mac": d["mac"], "name": d.get("name"), "vendor": d.get("vendor"), "ip": d.get("ip"),
                        "network": d.get("network"), "online": bool(d.get("online")),
                        "first_seen": d.get("first_seen"), "blocked": bool(d.get("blocked"))})
        out.sort(key=lambda x: -(x["first_seen"] or 0))
        return out

    def full(self):
        # build_devices() is not free: recompute the summary at most every 30 s
        t = time.time()
        if t - self._full_t > 30 or self._full is None:
            q = self._queue()
            self._full, self._full_t = {"new": len(q), "queue": [x["mac"] for x in q[:5]]}, t
        return self._full

    # ---- API
    def get(self, path, query, user):
        if path in ("history", ""):
            rng = query.get("range", "24h")
            if rng not in RANGES:
                raise ValueError("range must be 24h, 7d or 30d")
            now = int(time.time())
            cut = now - RANGES[rng]
            spans = {}
            for m, s, e in self.db.q("SELECT mac, start, end FROM presence_span WHERE (end IS NULL OR end > ?) "
                                     "ORDER BY start", (cut,)):
                s2, e2 = max(s, cut), min(e if e is not None else now, now)
                if e2 > s2 or e is None:
                    spans.setdefault(m, []).append([s2, max(e2, s2)])
            devs = []
            for d in self._devices():
                devs.append({"mac": d["mac"], "name": d.get("name"), "online": bool(d.get("online")),
                             "first_seen": d.get("first_seen"), "last_seen": d.get("last_seen"),
                             "spans": spans.get(d["mac"], [])})
            return {"range": rng, "from": cut, "to": now, "devices": devs}
        if path == "queue":
            return {"queue": self._queue()}
        return None

    def post(self, path, body, user):
        body = body or {}
        if path in ("trust", "untrust"):
            m = _mac(body.get("mac"))
            t = set(self.db.kv_get("presence_trusted", []) or [])
            t = (t | {m}) if path == "trust" else (t - {m})
            self.db.kv_set("presence_trusted", sorted(t))
            self._full = None
            return {"ok": True, "trusted": path == "trust"}
        if path == "block":
            m = _mac(body.get("mac"))
            r = self.app.actions.block(m, True)
            t = set(self.db.kv_get("presence_trusted", []) or [])
            if m in t:
                self.db.kv_set("presence_trusted", sorted(t - {m}))
            return r if isinstance(r, dict) else {"ok": True}
        return None
