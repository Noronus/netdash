"""Demo data for the uptime feature: 90-slot strips per endpoint and an incident timeline."""
import random
import time

EPS = [  # group, name, base ms, bad slots
    ("Core", "Gateway", 2, [40, 41]),
    ("Core", "DNS resolver", 6, []),
    ("Services", "NAS web UI", 38, [12, 13, 14, 70]),
    ("Services", "Media server", 55, [88, 89]),
    ("Services", "Photo library", 90, []),
    ("External", "Website", 140, [20]),
]
H = 3600


def _strips(t):
    out = []
    for gi, (g, n, base, bad) in enumerate(EPS):
        r = random.Random(gi * 7 + 1)
        res = []
        for i in range(90):
            ok = i not in bad
            ms = round(base * (0.7 + r.random() * 0.9) + (r.random() < 0.05) * base * 3, 1) if ok else 0
            res.append({"t": t - (89 - i) * 300, "ok": ok, "ms": ms,
                        "errors": [] if ok else ["[CONNECTION] == success"]})
        good = sorted(x["ms"] for x in res if x["ok"])
        out.append({"key": "%s_%s" % (g, n), "name": n, "group": g, "results": res,
                    "p50": good[len(good) // 2], "p95": good[int(len(good) * 0.95)],
                    "uptime": round(100.0 * sum(x["ok"] for x in res) / len(res), 1)})
    return out


def _incidents(t):
    d = lambda hours: int(t - hours * H)
    rows = [  # kind, level, title, detail, start h ago, end h ago (None: open)
        ("uptime", "bad", "Media server down", "[CONNECTION] == success", 2, None),
        ("heartbeat", "warn", "Certificate renewal missed its ping", "Expected every 86400 s (+1800 s grace)", 30, None),
        ("heartbeat", "bad", "Photo sync reported a failure", "rsync: connection unexpectedly closed (code 12)", 9, 8),
        ("latency", "warn", "High latency to the upstream resolver", "p95 180 ms", 52, 50),
        ("uptime", "bad", "NAS web UI down", "[STATUS] == 200", 75, 74.5),
        ("bandwidth", "warn", "Bandwidth rule: Guests above 50 Mbit/s", "", 100, None),
        ("tripwire", "bad", "Unexpected DHCP server on LAN", "Offer from 192.168.1.250", 120, None),
        ("new_device", "info", "New device: Unknown phone", "aa:bb:cc:00:00:01", 140, None),
    ]
    out = []
    for i, (k, lv, ti, de, s, e) in enumerate(rows):
        res = k in ("uptime", "heartbeat", "latency")
        start, end = d(s), (d(e) if e is not None else None)
        out.append({"id": i + 1, "kind": k, "level": lv, "title": ti, "detail": de, "start": start, "end": end,
                    "ack": 0, "ongoing": end is None and res,
                    "duration": (end - start) if end else (int(t - start) if res else None)})
    return out


def full(devs, t):
    return {}


def get(path, query, devs):
    t = int(time.time())
    if path == "strips":
        return {"endpoints": _strips(t)}
    if path == "incidents":
        days = int(query.get("days", 7) or 7)
        return {"incidents": [i for i in _incidents(t) if i["start"] >= t - days * 86400], "days": days}
    return None
