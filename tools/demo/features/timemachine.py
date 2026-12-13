"""Demo data for the timemachine feature (same shapes as backend/feat_timemachine.py)."""
import random
import time

KINDS = [("new_device", "info"), ("latency", "warn"), ("wan_down", "bad"), ("link_flap", "warn")]


def _online(devs, t):
    return [d for d in devs if random.Random("%s%d" % (d["mac"], t // 1800)).random() < 0.75]


def _dev(d):
    return {"mac": d["mac"], "name": d.get("name") or d["mac"]}


def full(devs, t):
    return {}


def _events(now):
    r = random.Random("tm")
    ev = []
    for i in range(14):
        k, lv = r.choice(KINDS)
        ev.append({"t": now - r.randint(600, 7 * 86400), "k": "alert", "level": lv, "kind": k})
    for i in range(4):
        ev.append({"t": now - r.randint(3600, 7 * 86400), "k": "config"})
    for i in range(3):
        ev.append({"t": now - r.randint(3600, 7 * 86400), "k": "device"})
    return sorted(ev, key=lambda e: e["t"])


def get(path, query, devs):
    now = int(time.time())
    if path == "range":
        return {"first": now - 12 * 86400, "now": now, "ticks": _events(now)}
    t = int(float(query.get("t", now) or now))
    if path == "at":
        r = random.Random(t // 3600)
        on = _online(devs, t)
        alerts = [{"id": i, "t": e["t"], "kind": e["kind"], "level": e["level"], "title": "Demo alert (%s)" % e["kind"]}
                  for i, e in enumerate(_events(now)) if e["k"] == "alert" and e["t"] <= t][-3:]
        top = [{"mac": d["mac"], "name": d.get("name") or d["mac"], "up": r.randint(1, 50) * 10 ** 6,
                "down": r.randint(1, 900) * 10 ** 6} for d in on[:15]]
        top.sort(key=lambda x: -(x["up"] + x["down"]))
        rx, tx = r.randint(1, 20) * 10 ** 9, r.randint(1, 3) * 10 ** 9
        return {"t": t, "hour": t // 3600 * 3600, "online": [_dev(d) for d in on], "alerts": alerts, "traffic": top,
                "wan": {"rx": rx, "tx": tx, "total": rx + tx},
                "revision": {"time": now - 3 * 86400, "user": "admin@192.0.2.10", "descr": "/firewall_rules.php made changes",
                             "file": "config-demo.xml"}}
    if path == "changes":
        since = int(float(query.get("since", now - 86400) or 0))
        a, b = _online(devs, since), _online(devs, now)
        ma, mb = {d["mac"] for d in a}, {d["mac"] for d in b}
        ev = [e for e in _events(now) if e["t"] > since]
        groups = {}
        for e in ev:
            if e["k"] == "alert":
                g = groups.setdefault(e["kind"], {"kind": e["kind"], "n": 0, "level": e["level"], "items": []})
                g["n"] += 1
                g["items"].append({"t": e["t"], "level": e["level"], "title": "Demo alert (%s)" % e["kind"]})
        return {"since": since, "until": now,
                "appeared": [{"mac": d["mac"], "name": d.get("name") or d["mac"], "t": e["t"]}
                             for d, e in zip(devs[-3:], [e for e in ev if e["k"] == "device"])],
                "gone": [_dev(d) for d in a if d["mac"] not in mb][:8],
                "returned": [_dev(d) for d in b if d["mac"] not in ma][:8],
                "alerts": list(groups.values()),
                "config": [{"t": e["t"], "user": "admin@192.0.2.10", "descr": "/firewall_rules.php made changes",
                            "file": "config-demo.xml"} for e in ev if e["k"] == "config"],
                "adguard": [{"id": 1, "t": since + 3600}] if since < now - 7200 else [],
                "flaps": [{"port": "Port 5", "t": now - 5000, "up": False}, {"port": "Port 5", "t": now - 4900, "up": True}],
                "domains": {"n": 2, "items": [{"dom": "cdn.example.org", "t": now - 900}, {"dom": "api.example.net", "t": now - 4000}]}}
    return None
