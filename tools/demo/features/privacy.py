"""Demo privacy: deterministic scores, beacons, new domains and bypass attempts per demo device."""
import random
import time

FORMULA = [
    {"key": "domains", "label": "Third-party domains", "weight": 30, "desc": "Distinct registrable domains queried in 7 days. Full marks at about 400."},
    {"key": "blocked", "label": "Blocked share", "weight": 25, "desc": "Share of queries blocked by tracker and ad lists. Full marks at 30 %."},
    {"key": "idle", "label": "Idle chatter", "weight": 25, "desc": "Queries per hour in the device's quiet hours (25th percentile). Full marks at about 120 per hour."},
    {"key": "beacons", "label": "Beacons", "weight": 20, "desc": "Domains called at a steady rhythm (at least 20 queries, variation under 10 %, every 30 s to 1 h). Full marks at 5."},
]
DOMS = ["telemetry.example.com", "metrics.example.net", "ads.example.org", "cdn.example.com", "update.example.net",
        "track.example.org", "api.example.com", "sync.example.net", "pixel.example.org", "time.example.com"]


def _dev(i, d, t):
    r = random.Random(d["mac"])
    nb = r.choice([0, 0, 1, 2, 4])
    dom = r.randint(8, 380)
    share = r.random() * 0.4
    idle = r.randint(0, 150)
    D = min(1, dom / 400)
    parts = {"domains": round(30 * D, 1), "blocked": round(25 * min(1, share / .3), 1),
             "idle": round(25 * min(1, idle / 120), 1), "beacons": round(20 * min(1, nb / 5), 1)}
    top = [{"domain": x, "n": r.randint(40, 4000), "blocked": r.randint(0, 600), "normal": False} for x in DOMS[:r.randint(5, 10)]]
    top.sort(key=lambda x: -x["n"])
    bea = [{"domain": DOMS[(i + k) % len(DOMS)], "period_s": r.choice([30, 60, 300, 900, 3600]), "cv": round(r.random() * .08, 3),
            "n": 64, "last": t - r.randint(5, 200), "normal": False} for k in range(nb)]
    return {"mac": d["mac"], "name": d["name"], "score": int(round(sum(parts.values()))), "breakdown": parts,
            "raw": {"domains": dom, "blocked_share": round(share, 3), "idle_per_hour": idle, "beacons": nb},
            "queries_7d": r.randint(2000, 90000), "top_domains": top, "beacons": bea}


def _all(devs, t):
    out = [_dev(i, d, t) for i, d in enumerate(devs[:14])]
    out.sort(key=lambda d: -d["score"])
    return out


def _new(devs, t, days):
    r = random.Random(7)
    net, dev = [], []
    for k in range(min(30, 6 * days)):
        d = devs[r.randrange(len(devs))] if devs else {"mac": "aa:bb:cc:00:00:01", "name": "Device"}
        x = {"domain": "new%d.example.%s" % (k, r.choice(["com", "net", "org"])), "t": int(t - r.randint(60, days * 86400)),
             "mac": d["mac"], "name": d["name"]}
        (net if k % 3 else dev).append(dict(x, scope="network" if k % 3 else "device"))
    net.sort(key=lambda x: -x["t"])
    dev.sort(key=lambda x: -x["t"])
    return {"days": days, "network": net, "device": dev}


def _bypass(devs, t):
    ds = []
    for i, d in enumerate(devs[:3]):
        ds.append({"mac": d["mac"], "name": d["name"], "attempts_24h": 12 - 4 * i, "attempts_7d": 40 - 10 * i, "last": int(t - 600 * (i + 1)),
                   "targets": [{"dst": "198.51.100.%d" % (7 + i), "port": 53, "n": 30 - 8 * i}, {"dst": "203.0.113.9", "port": 853, "n": 10}]})
    rec = [{"t": int(t - 600 * (i + 1)), "mac": d["mac"], "name": d["name"], "dst": "198.51.100.%d" % (7 + i), "port": 53 if i else 853,
            "via": "state" if i else "block", "n": 3} for i, d in enumerate(devs[:3])]
    return {"devices": ds, "recent": rec}


def full(devs, t):
    return {"new_domains_24h": 5, "beacons": sum(len(d["beacons"]) for d in _all(devs, t)), "bypass_24h": min(3, len(devs))}


def get(path, query, devs):
    t = int(time.time())
    if path in ("devices", ""):
        return {"devices": _all(devs, t), "formula": FORMULA, "since": t - 30 * 86400}
    if path == "device":
        for d in _all(devs, t):
            if d["mac"] == query.get("mac"):
                return dict(d, formula=FORMULA)
        raise ValueError("No data for this device yet")
    if path == "new_domains":
        return _new(devs, t, int(query.get("days") or 7))
    if path == "bypass":
        return _bypass(devs, t)
    return None


def post(path, body, devs):
    if path in ("normal", "unnormal"):
        return {"ok": True}
    return None
