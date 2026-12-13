"""Demo data for the wanhist feature (same shapes as backend/feat_wanhist.py)."""
import math
import random
import time

CONTRACT = {"down_mbit": 500, "up_mbit": 50}
IFACE = "igb0"


def _hour_bytes(h):
    lt = time.localtime(h)
    r = random.Random(h)
    evening = 1.0 + 3.5 * math.exp(-((lt.tm_hour - 20.5) ** 2) / 8.0)
    night = 0.15 if lt.tm_hour < 6 else 1.0
    wk = 1.3 if lt.tm_wday >= 5 else 1.0
    rx = int(900e6 * evening * night * wk * (0.6 + r.random() * 0.8))
    return rx, int(rx * (0.06 + r.random() * 0.05))


def _rows(since):
    now = time.time()
    end = int(now // 3600 * 3600)
    h = int(since // 3600 * 3600)
    while h <= end:
        yield (h,) + _hour_bytes(h)
        h += 3600


def _tests():
    now = time.time()
    r = random.Random(7)
    out = []
    for i in range(30):
        bad = r.random() < 0.12
        k = 0.45 if bad else 0.9 + r.random() * 0.1
        out.append({"t": int(now - i * 86400 * 0.9 - r.randint(0, 40000)), "down": round(CONTRACT["down_mbit"] * k, 1),
                    "up": round(CONTRACT["up_mbit"] * (0.5 if bad else 0.92 + r.random() * 0.08), 1),
                    "ping": round(8 + r.random() * 6, 1), "jitter": 1.2, "server": "Example ISP, Berlin"})
    return out


def full(devs, t):
    return {"wan": [IFACE], "contract": CONTRACT}


def get(path, query, devs):
    now = time.time()
    if path == "periods":
        unit = query.get("unit", "day")
        fmt, keep, span = {"hour": ("%H:%M", 48, 48 * 3600), "day": ("%Y-%m-%d", 60, 60 * 86400),
                           "month": ("%Y-%m", 24, 700 * 86400), "year": ("%Y", 10, 700 * 86400)}[unit]
        agg = {}
        first = {}
        step = 3600
        for h, rx, tx in _rows(now - span):
            k = time.strftime(fmt, time.localtime(h)) if unit != "hour" else h
            a = agg.setdefault(k, [0, 0])
            a[0] += rx
            a[1] += tx
            first.setdefault(k, h)
        keys = sorted(agg)[-keep:]
        return {"unit": unit, "wan": [IFACE], "rows": [
            {"t": first[k], "label": (time.strftime("%H:%M", time.localtime(k)) if unit == "hour" else k),
             "rx": agg[k][0], "tx": agg[k][1]} for k in keys]}
    if path == "heatmap":
        days = int(query.get("days", 30) or 30)
        dates, tot, rxm, txm = [], [], [], []
        for i in range(days - 1, -1, -1):
            d0 = now - i * 86400
            dates.append(time.strftime("%Y-%m-%d", time.localtime(d0)))
            lt = time.localtime(d0)
            mid = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))
            row = [_hour_bytes(int(mid + h * 3600)) for h in range(24)]
            rxm.append([r[0] for r in row])
            txm.append([r[1] for r in row])
            tot.append([r[0] + r[1] for r in row])
        return {"days": dates, "total": tot, "rx": rxm, "tx": txm}
    if path == "speedtests":
        return {"tests": _tests(), "contract": CONTRACT}
    return None
