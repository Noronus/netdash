"""Demo data for the bandwidth feature (same shapes as backend/feat_bandwidth.py)."""
import math
import random

RULES = [{"id": "r1", "mac": "any", "dir": "down", "mbit": 400, "secs": 120}]


def _wave(seed, t, scale):
    return max(0.0, scale * (0.55 + 0.45 * math.sin(t / 37.0 + seed) * math.sin(t / 11.0 + seed * 2)))


def full(devs, t):
    return {"active_rules": len(RULES), "firing": []}


def get(path, query, devs):
    if path == "rules":
        return {"rules": RULES}
    if path in ("live", ""):
        rows = []
        for d in devs:
            if not d.get("online") or (d.get("down", 0) + d.get("up", 0)) < 1000:
                continue
            seed = int(d["mac"].replace(":", "")[-4:], 16) % 97
            spark = []
            base = d.get("down", 0)
            for i in range(60):
                tt = d.get("_t", 0) + i * 5
                k = 0.5 + 0.5 * math.sin(i / 6.0 + seed)
                spark.append([int(d.get("up", 0) * (0.4 + 0.6 * k)), int(base * (0.3 + 0.7 * k))])
            rows.append({"mac": d["mac"], "name": d["name"], "up": d.get("up", 0), "down": d.get("down", 0),
                         "spark": spark, "t": 0})
        rows.sort(key=lambda r: -(r["up"] + r["down"]))
        return {"devices": rows[:50], "firing": [], "t": 0}
    return None
