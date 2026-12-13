"""Demo data for the wrapped feature (same shapes as backend/feat_wrapped.py)."""
import time


def _months():
    lt = time.localtime()
    y, m = lt.tm_year, lt.tm_mon
    out = []
    for _ in range(6):
        out.append("%04d-%02d" % (y, m))
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    return out


def get(path, query, devs):
    if path == "months":
        return {"months": _months()}
    if path == "month":
        ms = _months()
        ym = query.get("ym") or ms[1]
        seed = sum(map(ord, ym))
        top = max(devs, key=lambda d: d.get("month_down", 0) + d.get("month_up", 0)) if devs else None
        rx = (1.1 + seed % 7 / 10.0) * 1e12
        t0 = time.mktime((int(ym[:4]), int(ym[5:7]), 14, 20, 0, 0, 0, 0, -1))
        return {
            "ym": ym, "days_in_month": 30, "days_with_data": 30,
            "wan": {"rx": int(rx), "tx": int(rx * 0.08), "total": int(rx * 1.08)},
            "busiest_device": {"mac": top["mac"], "name": top["name"], "up": int(rx * 0.02), "down": int(rx * 0.42)} if top else None,
            "busiest_hour": {"t": int(t0), "bytes": int(9.2e9), "rx": int(8.7e9), "tx": int(5e8)},
            "dns": {"queries": 412000 + seed * 13, "blocked": 61000 + seed * 3,
                    "top_client": {"mac": top["mac"], "name": top["name"], "queries": 98000} if top else None},
            "outage": {"minutes": 14.5, "incidents": 2},
            "speedtests": {"count": 12,
                           "fastest": {"t": int(t0) - 86400 * 3, "down": 497.2, "up": 49.6},
                           "slowest": {"t": int(t0) - 86400 * 9, "down": 212.4, "up": 31.0}},
            "new_devices": 3,
        }
    return None
