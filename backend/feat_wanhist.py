"""WAN traffic history, vnStat style: hours, days, months, years, a day x hour heatmap, speedtests vs contract."""
import time


def wan_ifaces(app):
    return sorted(getattr(app.ifaces, "wan_devs", None) or [])


def wan_rows(app, since, until=None, iface=""):
    """[(hour, rx, tx)] summed over the WAN interfaces (or just `iface`)"""
    names = [iface] if iface else wan_ifaces(app)
    if not names:
        return []
    ph = ",".join("?" * len(names))
    sql = "SELECT hour, sum(rx), sum(tx) FROM iftraffic WHERE ifname IN (%s) AND hour>=?" % ph
    args = list(names) + [int(since)]
    if until is not None:
        sql += " AND hour<?"
        args.append(int(until))
    sql += " GROUP BY hour ORDER BY hour"
    return [(r[0], r[1] or 0, r[2] or 0) for r in app.db.q(sql, args)]


class Feature:
    name = "wanhist"

    def __init__(self, app):
        self.app = app

    def full(self):
        c = self.app.db.kv_get("contract", {}) or {}
        return {"wan": wan_ifaces(self.app), "contract": c}

    def get(self, path, q, user):
        if path == "periods":
            return self._periods(q.get("unit", "day"), q.get("iface", ""))
        if path == "heatmap":
            return self._heatmap(max(1, min(90, int(q.get("days", 30) or 30))), q.get("iface", ""))
        if path == "speedtests":
            return {"tests": self.app.db.kv_get("speedtests", []) or [],
                    "contract": self.app.db.kv_get("contract", {}) or {}}
        return None

    def post(self, path, body, user):
        if path != "contract":
            return None
        try:
            d, u = float(body.get("down_mbit") or 0), float(body.get("up_mbit") or 0)
        except (TypeError, ValueError):
            raise ValueError("Speeds must be numbers")
        if not (0 <= d <= 100000 and 0 <= u <= 100000):
            raise ValueError("Speed out of range")
        c = {"down_mbit": d, "up_mbit": u}
        self.app.db.kv_set("contract", c)
        return {"ok": True, "contract": c}

    def _periods(self, unit, iface):
        if unit not in ("hour", "day", "month", "year"):
            raise ValueError("unit must be hour, day, month or year")
        now = time.time()
        hour_now = int(now // 3600 * 3600)
        if iface and iface not in wan_ifaces(self.app):
            raise ValueError("not a WAN interface")
        if unit == "hour":
            rows = wan_rows(self.app, hour_now - 47 * 3600, None, iface)
            have = {r[0]: r for r in rows}
            out = []
            for h in range(hour_now - 47 * 3600, hour_now + 1, 3600):
                r = have.get(h, (h, 0, 0))
                out.append({"t": h, "label": time.strftime("%H:%M", time.localtime(h)), "rx": r[1], "tx": r[2]})
            return {"unit": unit, "rows": out, "wan": wan_ifaces(self.app)}
        fmt, keep, since = {
            "day": ("%Y-%m-%d", 60, now - 62 * 86400),
            "month": ("%Y-%m", 24, now - 800 * 86400),
            "year": ("%Y", 1000, 0),
        }[unit]
        agg = {}
        first = {}
        for h, rx, tx in wan_rows(self.app, since, None, iface):
            k = time.strftime(fmt, time.localtime(h))
            a = agg.setdefault(k, [0, 0])
            a[0] += rx
            a[1] += tx
            first.setdefault(k, h)
        keys = sorted(agg)[-keep:]
        return {"unit": unit, "rows": [{"t": first[k], "label": k, "rx": agg[k][0], "tx": agg[k][1]} for k in keys],
                "wan": wan_ifaces(self.app)}

    def _heatmap(self, days, iface):
        now = time.time()
        start = time.localtime(now - (days - 1) * 86400)
        d0 = time.mktime((start.tm_year, start.tm_mon, start.tm_mday, 0, 0, 0, 0, 0, -1))
        idx = {}
        dates = []
        for i in range(days):
            t = time.localtime(d0 + i * 86400 + 43200)
            k = time.strftime("%Y-%m-%d", t)
            idx[k] = i
            dates.append(k)
        total = [[0] * 24 for _ in dates]
        rx = [[0] * 24 for _ in dates]
        tx = [[0] * 24 for _ in dates]
        for h, r, t in wan_rows(self.app, d0, None, iface):
            lt = time.localtime(h)
            i = idx.get(time.strftime("%Y-%m-%d", lt))
            if i is None:
                continue
            total[i][lt.tm_hour] += r + t
            rx[i][lt.tm_hour] += r
            tx[i][lt.tm_hour] += t
        return {"days": dates, "total": total, "rx": rx, "tx": tx}
