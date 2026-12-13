"""Demo geo: plausible countries, same shapes as backend/feat_geo.py."""
import math
import random
import time

ATTR = {"text": "IP geolocation by DB-IP", "url": "https://db-ip.com", "licence": "CC BY 4.0"}
HOME = "DE"
# cc, name, weight (share of traffic), bias to downloads
COUNTRIES = [("US", "United States", 30), ("NL", "Netherlands", 14), ("IE", "Ireland", 10), ("FR", "France", 7),
             ("GB", "United Kingdom", 6), ("SE", "Sweden", 4), ("JP", "Japan", 3), ("SG", "Singapore", 2),
             ("BR", "Brazil", 2), ("AU", "Australia", 1.5), ("CA", "Canada", 3), ("PL", "Poland", 2),
             ("CH", "Switzerland", 1.5), ("ZA", "South Africa", 0.6), ("IN", "India", 1), ("VPN", "VPN tunnel", 4)]
IPS = {"US": "198.51.100.%d", "NL": "203.0.113.%d", "IE": "192.0.2.%d"}


def _w(cc, t, w):
    return w * (0.55 + 0.45 * math.sin(t / 37.0 + sum(map(ord, cc))) ** 2)


def _live(t):
    tot = 4_200_000 * (0.7 + 0.3 * math.sin(t / 60.0))
    ws = {c: _w(c, t, w) for c, _n, w in COUNTRIES}
    s = sum(ws.values())
    out = []
    for cc, name, w in COUNTRIES:
        r = tot * ws[cc] / s
        out.append({"cc": cc, "name": name, "up": int(r * 0.08), "down": int(r * 0.92), "conns": int(3 + w * 4),
                    "day_up": int(w * 2.1e9 * 0.08), "day_down": int(w * 2.1e9)})
    out.sort(key=lambda c: c["up"] + c["down"], reverse=True)
    return out


def _names(devs):
    return [(d["mac"], d["name"]) for d in devs[:12]]


def _link(mac, cc, hours):
    r = random.Random(mac + cc)
    w = dict((c, x) for c, _n, x in COUNTRIES)[cc]
    if r.random() < 0.45 and cc not in ("US", "NL", "IE"):
        return 0, 0
    d = int(w * r.random() * 4e8 * hours / 24)
    return int(d * 0.1), d


def full(devs, t):
    return {"db": True, "countries_now": len(COUNTRIES) - 1}


def post(path, body, devs):
    if path == "download":
        return {"ok": True, "status": _status()}
    if path == "settings":
        return {"ok": True, "status": _status()}
    return None


def _status():
    return {"db": True, "date": "2026-12-01", "month": "2026-12", "size": 8412283, "sha256": "0" * 64,
            "downloaded": int(time.time()) - 86400 * 9, "approx_mb": 8, "error": "", "auto_update": True, "ptr": True,
            "home": HOME, "home_auto": HOME, "attribution": ATTR, "source": "DB-IP IP to Country Lite"}


def get(path, query, devs):
    t = time.time()
    if path in ("status", ""):
        return _status()
    if path == "live":
        cs = _live(t)
        arcs = [{"from": HOME, "to": c["cc"], "up": c["up"], "down": c["down"]} for c in cs if c["cc"] != "VPN"][:25]
        spark = [{"t": int(t // 60 * 60) - 60 * i, "up": int(3e5 * (1 + math.sin(i / 3))), "down": int(3e6 * (1 + math.sin(i / 4)))}
                 for i in range(30, 0, -1)]
        return {"home": HOME, "countries": cs, "arcs": arcs, "up": sum(c["up"] for c in cs), "down": sum(c["down"] for c in cs),
                "spark": spark, "attribution": ATTR, "t": int(t)}
    hours = max(1, min(720, int(query.get("hours", 24) or 24)))
    names = _names(devs)
    if path == "sankey":
        links, dt, ct = [], {}, {}
        for mac, _n in names:
            for cc, _nm, _w2 in COUNTRIES:
                u, d = _link(mac, cc, hours)
                if u or d:
                    links.append({"mac": mac, "cc": cc, "up": u, "down": d})
                    dt[mac] = dt.get(mac, 0) + u + d
                    ct[cc] = ct.get(cc, 0) + u + d
        nm = dict(names)
        cn = {c: n for c, n, _w2 in COUNTRIES}
        return {"hours": hours, "attribution": ATTR, "links": links,
                "devices": sorted(({"mac": m, "name": nm[m], "total": v} for m, v in dt.items()), key=lambda x: -x["total"]),
                "countries": sorted(({"cc": c, "name": cn[c], "total": v} for c, v in ct.items()), key=lambda x: -x["total"])}
    if path == "country":
        cc = str(query.get("cc", "US")).upper()
        cn = {c: n for c, n, _w2 in COUNTRIES}
        if cc not in cn:
            raise ValueError("unknown country")
        devl = []
        for mac, n in names:
            u, d = _link(mac, cc, hours)
            if u or d:
                devl.append({"mac": mac, "name": n, "up": u, "down": d})
        devl.sort(key=lambda x: -(x["up"] + x["down"]))
        base = IPS.get(cc, "198.51.100.%d")
        r = random.Random(cc)
        ips = []
        for i in range(8):
            ds = [{"mac": m, "name": n} for m, n in r.sample(names, min(2, len(names)))]
            ips.append({"ip": base % (10 + i * 7), "up": int(r.random() * 3e7), "down": int(r.random() * 6e8),
                        "last": int(t) - r.randint(1, 3000), "ptr": ("edge-%d.cdn.example.net" % i) if r.random() < 0.6 else None,
                        "devices": ds})
        ips.sort(key=lambda x: -(x["up"] + x["down"]))
        return {"cc": cc, "name": cn[cc], "hours": hours, "devices": devl[:15], "ips": ips, "ptr_enabled": True, "attribution": ATTR}
    return None
