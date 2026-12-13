"""Time machine: the network as it was at a moment, and what changed since then. Read-only.

Sources (all existing data, nothing is collected here): presence_span, alert, traffic, iftraffic, notify_flap,
confighist (OPNsense backups, confighist_snap) and priv_glob (new DNS domains) when those tables exist.
"""
import time

TOP = 15
MAX_ITEMS = 200
TICK_DAYS = 7
MAX_TICKS = 400


def _int(v, name):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        raise ValueError("%s must be a unix time" % name)


class Feature:
    name = "timemachine"

    def __init__(self, app):
        self.app = app
        self.db = app.db

    # ------------------------------------------------------------ helpers
    def _has(self, table):
        return bool(self.db.q("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)))

    def _name(self, mac):
        meta = (getattr(self.app.devices, "meta", None) or {}).get(mac) or {}
        return meta.get("name") or meta.get("last_name") or mac

    def _revisions(self):
        """OPNsense config backups as [{time,user,descr,file}] newest first"""
        for f in getattr(self.app, "features", None) or []:
            if getattr(f, "name", "") == "confighist":
                try:
                    return list(f.backups())
                except Exception:
                    return []
        return []

    def _wan(self, hour):
        names = []
        try:
            names = sorted(getattr(self.app.ifaces, "wan_devs", None) or [])
        except Exception:
            pass
        if not names:
            return {"rx": 0, "tx": 0, "total": 0}
        ph = ",".join("?" * len(names))
        r = self.db.q("SELECT sum(rx), sum(tx) FROM iftraffic WHERE hour=? AND ifname IN (%s)" % ph,
                      [hour] + names)[0]
        rx, tx = r[0] or 0, r[1] or 0
        return {"rx": rx, "tx": tx, "total": rx + tx}

    def _online_at(self, t):
        rows = self.db.q("SELECT DISTINCT mac FROM presence_span WHERE start<=? AND (end IS NULL OR end>?)", (t, t))
        return {r[0] for r in rows}

    # ------------------------------------------------------------ API
    def get(self, path, query, user):
        if path == "range":
            return self.range()
        if path == "at":
            return self.at(_int(query.get("t"), "t"))
        if path == "changes":
            now = int(time.time())
            since = _int(query.get("since"), "since")
            u = query.get("until", "now")
            until = now if u in ("now", "", None) else _int(u, "until")
            if until < since:
                raise ValueError("until must not be before since")
            return self.changes(since, until)
        return None

    def range(self):
        now = int(time.time())
        cands = []
        for sql in ("SELECT min(start) FROM presence_span", "SELECT min(t) FROM alert",
                    "SELECT min(hour) FROM iftraffic"):
            try:
                v = self.db.q(sql)[0][0]
            except Exception:
                v = None
            if v:
                cands.append(int(v))
        first = min(cands) if cands else now
        lo = max(first, now - TICK_DAYS * 86400)
        ticks = []
        for t, kind, level in self.db.q("SELECT t, kind, level FROM alert WHERE t>=? ORDER BY t LIMIT ?",
                                        (lo, MAX_TICKS)):
            ticks.append({"t": t, "k": "alert", "level": level, "kind": kind})
        for r in self._revisions():
            if r["time"] >= lo:
                ticks.append({"t": r["time"], "k": "config"})
        for t, in self.db.q("SELECT first_seen FROM device WHERE first_seen>=? ORDER BY first_seen LIMIT ?",
                            (lo, MAX_TICKS)):
            ticks.append({"t": t, "k": "device"})
        ticks.sort(key=lambda x: x["t"])
        return {"first": first, "now": now, "ticks": ticks[-MAX_TICKS:]}

    def at(self, t):
        hour = t // 3600 * 3600
        macs = self._online_at(t)
        online = sorted(({"mac": m, "name": self._name(m)} for m in macs), key=lambda d: d["name"].lower())
        alerts = [{"id": r[0], "t": r[1], "kind": r[2], "level": r[3], "title": r[4]} for r in self.db.q(
            "SELECT id, t, kind, level, title FROM alert WHERE t<=? AND (resolved IS NULL OR resolved>?) "
            "ORDER BY t DESC LIMIT ?", (t, t, MAX_ITEMS))]
        top = [{"mac": r[0], "name": self._name(r[0]), "up": r[1] or 0, "down": r[2] or 0} for r in self.db.q(
            "SELECT mac, up, down FROM traffic WHERE hour=? ORDER BY up+down DESC LIMIT ?", (hour, TOP))]
        rev = None
        for r in self._revisions():          # newest first
            if r["time"] <= t:
                rev = {"time": r["time"], "user": r.get("user"), "descr": r.get("descr"), "file": r.get("file")}
                break
        return {"t": t, "hour": hour, "online": online, "alerts": alerts, "traffic": top,
                "wan": self._wan(hour), "revision": rev}

    def changes(self, since, until):
        out = {"since": since, "until": until}
        first_seen = self.db.q("SELECT mac, first_seen FROM device WHERE first_seen>? AND first_seen<=? "
                               "ORDER BY first_seen LIMIT ?", (since, until, MAX_ITEMS))
        out["appeared"] = [{"mac": m, "name": self._name(m), "t": t} for m, t in first_seen]
        a, b = self._online_at(since), self._online_at(until)
        out["gone"] = sorted(({"mac": m, "name": self._name(m)} for m in a - b),
                             key=lambda d: d["name"].lower())[:MAX_ITEMS]
        out["returned"] = sorted(({"mac": m, "name": self._name(m)} for m in b - a),
                                 key=lambda d: d["name"].lower())[:MAX_ITEMS]
        groups = {}
        for t, kind, level, title in self.db.q(
                "SELECT t, kind, level, title FROM alert WHERE t>? AND t<=? ORDER BY t DESC LIMIT 1000",
                (since, until)):
            g = groups.setdefault(kind, {"kind": kind, "n": 0, "level": level, "items": []})
            g["n"] += 1
            if level == "bad" or (level == "warn" and g["level"] == "info"):
                g["level"] = level
            if len(g["items"]) < 10:
                g["items"].append({"t": t, "level": level, "title": title})
        out["alerts"] = sorted(groups.values(), key=lambda g: -g["n"])
        out["config"] = [{"t": r["time"], "user": r.get("user"), "descr": r.get("descr"), "file": r.get("file")}
                         for r in reversed(self._revisions()) if since < r["time"] <= until][:MAX_ITEMS]
        out["adguard"] = [{"id": r[0], "t": r[1]} for r in self.db.q(
            "SELECT id, t FROM confighist_snap WHERE src='adguard' AND t>? AND t<=? ORDER BY t LIMIT ?",
            (since, until, MAX_ITEMS))] if self._has("confighist_snap") else []
        flaps = []
        if self._has("notify_flap"):
            flaps = [{"port": r[0], "t": r[1], "up": bool(r[2])} for r in self.db.q(
                "SELECT port, t, up FROM notify_flap WHERE t>? AND t<=? ORDER BY t LIMIT ?",
                (since, until, MAX_ITEMS))]
        out["flaps"] = flaps
        dom = None
        if self._has("priv_glob"):
            n = self.db.q("SELECT count(*) FROM priv_glob WHERE first_seen>? AND first_seen<=?", (since, until))[0][0]
            dom = {"n": n, "items": [{"dom": r[0], "t": r[1]} for r in self.db.q(
                "SELECT dom, first_seen FROM priv_glob WHERE first_seen>? AND first_seen<=? "
                "ORDER BY first_seen DESC LIMIT 20", (since, until))]}
        out["domains"] = dom
        return out
