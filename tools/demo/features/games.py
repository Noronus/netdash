"""Demo games: one live match plus eight finished ones, in the shapes of backend/feat_games.py."""
import math
import random

GAMES = [("Counter-Strike 2", 27015, "198.51.100.17"), ("Valorant / Riot", 7350, "203.0.113.44"),
         ("Rocket League / Riot", 8210, "192.0.2.90")]
DEFAULT_IGNORE = ["53", "123", "443", "500", "1900", "3478-3481", "4500", "5060-5061", "5353", "5004",
                  "19302-19309", "50000-50100", "51820"]
_settings = {"devices": [], "ignore_ports": list(DEFAULT_IGNORE)}
_names = {}


def _pc(devs):
    for d in devs:
        if d.get("icon") in ("desktop", "game", "laptop"):
            return d
    return devs[0] if devs else {"mac": "02:00:00:00:00:01", "name": "Gaming PC"}


def _grade(p95, loss, jit):
    for g, a, b, c in (("A", 40, .5, 8), ("B", 70, 1, 15), ("C", 110, 2.5, 30), ("D", 180, 5, 60)):
        if p95 < a and loss < b and jit < c:
            return g
    return "F"


def _series(rnd, n, base, spikes):
    out = []
    for i in range(n):
        v = base + 4 * math.sin(i / 17) + rnd.random() * 5
        if i in spikes:
            v = base * (3 + rnd.random() * 2)
        out.append([i * 2.0, None if rnd.random() < 0.004 else round(v, 1)])
    return out


def _sessions(devs, t):
    pc = _pc(devs)
    out = []
    for i in range(8):
        rnd = random.Random(i + 5)
        g, port, ip = GAMES[i % 3]
        base = [14, 24, 38, 58, 21, 85, 17, 130][i]
        n = rnd.randint(500, 1500)
        spikes = {rnd.randrange(n) for _ in range(rnd.choice([0, 2, 5, 12]))}
        series = _series(rnd, n, base, spikes)
        ok = sorted(x[1] for x in series if x[1] is not None)
        med = ok[len(ok) // 2]
        p95 = ok[int(len(ok) * .95)]
        loss = round(100 * (n - len(ok)) / n + (i == 7) * 3, 2)
        vals = [x[1] for x in series if x[1] is not None]
        jit = round(sum(abs(a - b) for a, b in zip(vals, vals[1:])) / (len(vals) - 1), 1)
        sp = [{"t": x[0], "rtt": x[1]} for x in series if x[1] and x[1] > 2 * med and x[1] > med + 10]
        start = int(t - (8 - i) * 86400 * 0.9 - rnd.randint(0, 20000))
        dur = int(n * 2)
        grade = _grade(p95, loss, jit)
        st = {"sent": n, "ok": len(ok), "loss": loss, "avg": round(sum(ok) / len(ok), 1), "p50": med, "p95": p95,
              "min": ok[0], "max": ok[-1], "jitter": jit}
        out.append({"id": i + 1, "game": g, "mac": pc["mac"], "device": pc.get("name") or "Gaming PC",
                    "server_ip": ip, "port": port, "host": None, "server_name": None, "game_src": "port",
                    "start": start, "end": start + dur, "duration": dur, "bytes_up": dur * 9000,
                    "bytes_down": dur * 21000, "pkts_up": dur * 62, "pkts_down": dur * 70,
                    "target": {"kind": "hop" if i == 1 else "server", "ip": "192.0.2.1" if i == 1 else ip},
                    "stats": st, "spike_count": len(sp), "grade": grade, "grade_note": "Absolute grade " + grade,
                    "baseline": {"n": 0}, "series": series, "spikes": sp[:100]})
    return out




def _live(devs, t):
    pc = _pc(devs)
    rnd = random.Random(int(t) // 2)
    series = [round(26 + 5 * math.sin((t - k * 2) / 9) + random.Random(int(t) // 2 - k).random() * 4
                    + (30 if (int(t) // 2 - k) % 41 == 0 else 0), 1) for k in range(89, -1, -1)]
    series[40] = None
    ok = [x for x in series if x is not None]
    nm = _names.get("live:1") or "Counter-Strike 2"
    return {"id": "live:1", "mac": pc["mac"], "device": pc.get("name") or "Gaming PC", "game": nm,
            "game_src": "a2s", "server_ip": "198.51.100.17", "port": 27015, "host": None,
            "server_name": "Example community server #3", "since": int(t - 1260),
            "target": {"kind": "server", "ip": "198.51.100.17"}, "tracing": False, "rtt": series[-1],
            "series": series, "avg": round(sum(ok) / len(ok), 1), "p95": sorted(ok)[int(len(ok) * .95)],
            "jitter": round(sum(abs(a - b) for a, b in zip(ok, ok[1:])) / (len(ok) - 1), 1),
            "loss": round(100 / 90, 2), "bytes_up": 11_400_000, "bytes_down": 26_800_000,
            "pkts_up": 78_000, "pkts_down": 86_000, "nkey": "198.51.100.0/24:27015"}


def full(devs, t):
    pc = _pc(devs)
    lv = _live(devs, t)
    last = _sessions(devs, t)[-1]
    return {"live": [{"mac": pc["mac"], "game": lv["game"], "since": lv["since"], "rtt": lv["rtt"]}],
            "last": {"id": last["id"], "game": last["game"], "grade": last["grade"]}}


def get(path, query, devs):
    t = __import__("time").time()
    if path == "live":
        return {"live": [_live(devs, t)], "error": None}
    ss = _sessions(devs, t)
    if path == "sessions":
        lim = int(query.get("limit", 50))
        rows = []
        for s in reversed(ss):
            st = s["stats"]
            rows.append({k: s[k] for k in ("id", "game", "mac", "device", "server_ip", "port", "start", "duration",
                                           "grade", "bytes_up", "bytes_down")}
                        | {"avg": st["avg"], "p95": st["p95"], "jitter": st["jitter"], "loss": st["loss"]})
        return {"sessions": rows[:lim]}
    if path == "session":
        sid = int(query.get("id", 0))
        s = next((x for x in ss if x["id"] == sid), None)
        if not s:
            raise ValueError("session not found")
        s = dict(s)
        prev = [x for x in ss if x["game"] == s["game"] and x["id"] < sid][-10:][::-1]
        s["history"] = [{"id": p["id"], "start": p["start"], "grade": p["grade"], "avg": p["stats"]["avg"],
                         "p95": p["stats"]["p95"], "jitter": p["stats"]["jitter"], "loss": p["stats"]["loss"]}
                        for p in prev]
        p95s = sorted(h["p95"] for h in s["history"])
        s["baseline"] = {"n": len(p95s), "p95": p95s[len(p95s) // 2] if p95s else None}
        return s
    if path == "settings":
        return {**_settings, "default_ignore": DEFAULT_IGNORE,
                "candidates": [{"mac": d["mac"], "name": d.get("name"), "icon": d.get("icon"),
                                "auto": d.get("icon") in ("desktop", "game", "laptop", "vr")} for d in devs]}
    raise ValueError("unknown path")


def post(path, body, devs):
    if path == "rename":
        _names[body.get("id")] = str(body.get("game") or "")[:60]
        return {"ok": True, "game": _names[body.get("id")]}
    if path == "settings":
        _settings["devices"] = body.get("devices") or []
        _settings["ignore_ports"] = body.get("ignore_ports") or []
        return get("settings", {}, devs)
    return {"ok": True}
