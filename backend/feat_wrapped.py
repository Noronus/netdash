"""Monthly recap ("wrapped"): totals, busiest device and hour, DNS, outages, speedtests, new devices."""
import calendar
import time

from feat_wanhist import wan_ifaces


def _month_bounds(ym):
    y, m = int(ym[:4]), int(ym[5:7])
    if not (1 <= m <= 12 and 2000 <= y <= 2100):
        raise ValueError("invalid month")
    a = time.mktime((y, m, 1, 0, 0, 0, 0, 0, -1))
    ny, nm = (y + 1, 1) if m == 12 else (y, m + 1)
    b = time.mktime((ny, nm, 1, 0, 0, 0, 0, 0, -1))
    return int(a), int(b)


def _ym(t):
    return time.strftime("%Y-%m", time.localtime(t))


class Feature:
    name = "wrapped"

    def __init__(self, app):
        self.app = app

    def _months(self):
        seen = set()
        for tbl in ("iftraffic", "traffic"):
            for (h,) in self.app.db.q("SELECT DISTINCT hour/86400*86400 FROM %s" % tbl):
                seen.add(_ym(h + 43200))
        return sorted(seen, reverse=True)

    def get(self, path, q, user):
        if path == "months":
            return {"months": self._months()}
        if path == "month":
            ym = q.get("ym")
            if not ym:
                cur = _ym(time.time())
                lt = time.localtime()
                prev = "%04d-%02d" % ((lt.tm_year - 1, 12) if lt.tm_mon == 1 else (lt.tm_year, lt.tm_mon - 1))
                ym = prev
                if self._data_days(prev) < 3:
                    ym = cur
            return self._month(ym)
        return None

    def _data_days(self, ym):
        a, b = _month_bounds(ym)
        r = self.app.db.q("SELECT count(DISTINCT hour/86400) FROM iftraffic WHERE hour>=? AND hour<?", (a, b))
        return r[0][0] if r else 0

    def _month(self, ym):
        db = self.app.db
        a, b = _month_bounds(ym)
        names = wan_ifaces(self.app)
        meta = self.app.devices.meta

        def nm(mac):
            m = meta.get(mac) or {}
            return m.get("name") or m.get("last_name") or m.get("unifi_name") or mac

        rx = tx = 0
        busiest_hour = None
        days = set()
        if names:
            ph = ",".join("?" * len(names))
            rows = db.q("SELECT hour, sum(rx), sum(tx) FROM iftraffic WHERE ifname IN (%s) AND hour>=? AND hour<? "
                        "GROUP BY hour" % ph, list(names) + [a, b])
            for h, r, t in rows:
                r, t = r or 0, t or 0
                rx += r
                tx += t
                days.add(time.strftime("%Y-%m-%d", time.localtime(h)))
                if busiest_hour is None or r + t > busiest_hour["bytes"]:
                    busiest_hour = {"t": h, "bytes": r + t, "rx": r, "tx": t}
        top = db.q("SELECT mac, sum(up), sum(down) FROM traffic WHERE hour>=? AND hour<? GROUP BY mac "
                   "ORDER BY sum(up)+sum(down) DESC LIMIT 1", (a, b))
        for (h,) in db.q("SELECT DISTINCT hour/86400*86400 FROM traffic WHERE hour>=? AND hour<?", (a, b)):
            days.add(time.strftime("%Y-%m-%d", time.localtime(h + 43200)))
        busiest_dev = {"mac": top[0][0], "name": nm(top[0][0]), "up": top[0][1] or 0, "down": top[0][2] or 0} if top else None
        dq = db.q("SELECT sum(queries), sum(blocked) FROM dns WHERE hour>=? AND hour<?", (a, b))
        dtop = db.q("SELECT mac, sum(queries) FROM dns WHERE hour>=? AND hour<? GROUP BY mac ORDER BY sum(queries) DESC LIMIT 1", (a, b))
        out_min = 0
        incidents = 0
        for kind in ("uptime", "latency"):
            for al in self.app.alerts.list(since=a, limit=1000, kind=kind):
                if al["t"] < b and al["resolved"]:
                    out_min += max(0, al["resolved"] - al["t"]) / 60
                    incidents += 1
        tests = [s for s in (db.kv_get("speedtests", []) or []) if a <= s.get("t", 0) < b]
        fast = max(tests, key=lambda s: s.get("down", 0), default=None)
        slow = min(tests, key=lambda s: s.get("down", 0), default=None)
        new = db.q("SELECT count(*) FROM device WHERE first_seen>=? AND first_seen<?", (a, b))[0][0]
        last_day = calendar.monthrange(int(ym[:4]), int(ym[5:7]))[1]
        return {
            "ym": ym, "days_in_month": last_day, "days_with_data": len(days),
            "wan": {"rx": rx, "tx": tx, "total": rx + tx},
            "busiest_device": busiest_dev,
            "busiest_hour": busiest_hour,
            "dns": {"queries": dq[0][0] or 0, "blocked": dq[0][1] or 0,
                    "top_client": {"mac": dtop[0][0], "name": nm(dtop[0][0]), "queries": dtop[0][1]} if dtop else None},
            "outage": {"minutes": round(out_min, 1), "incidents": incidents},
            "speedtests": {"count": len(tests), "fastest": fast, "slowest": slow},
            "new_devices": new,
        }
