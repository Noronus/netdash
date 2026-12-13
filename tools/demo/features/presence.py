"""Demo presence: spans over 30 days, a queue of 2 new devices."""
import random

NEW = 2   # the last NEW demo devices count as new


def _new(devs):
    return devs[-NEW:]


def _spans(i, mac, online, t, cut):
    rnd = random.Random(mac)
    out, x = [], cut
    always = i % 4 == 0
    while x < t:
        if always:
            end = x + rnd.randint(5, 12) * 86400
            out.append([x, min(t, end)])
            x = end + rnd.randint(600, 4000)
        else:
            day = x - x % 86400
            for _ in range(rnd.randint(1, 2)):
                s = day + rnd.randint(6, 20) * 3600
                e = s + rnd.randint(1, 5) * 3600
                if s >= x and s < t:
                    out.append([s, min(e, t)])
            x = day + 86400
    if online and out and out[-1][1] < t:
        out.append([t - 3600 * (1 + i % 5), t])
    return [s for s in out if s[1] > s[0] or s[1] == t]


def _queue(devs, t):
    return [{"mac": d["mac"], "name": d["name"], "vendor": d.get("vendor"), "ip": d.get("ip"), "network": d.get("network"),
             "online": d["online"], "first_seen": int(t - (3600 * (2 + 20 * k))), "blocked": False}
            for k, d in enumerate(_new(devs))]


def full(devs, t):
    q = _queue(devs, t)
    return {"new": len(q), "queue": [x["mac"] for x in q]}


def get(path, query, devs):
    import time
    t = int(time.time())
    if path == "queue":
        return {"queue": _queue(devs, t)}
    if path in ("history", ""):
        rng = query.get("range", "24h")
        secs = {"24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400}.get(rng, 86400)
        cut = t - secs
        newm = {x["mac"]: x["first_seen"] for x in _queue(devs, t)}
        out = []
        for i, d in enumerate(devs):
            fs = newm.get(d["mac"], d.get("first_seen"))
            sp = _spans(i, d["mac"], d["online"], t, max(cut, fs))
            sp = [[max(a, cut), min(b, t)] for a, b in sp if b > cut]
            out.append({"mac": d["mac"], "name": d["name"], "online": d["online"], "first_seen": fs,
                        "last_seen": t if d["online"] else d.get("last_seen"), "spans": sp})
        return {"range": rng, "from": cut, "to": t, "devices": out}
    return None
