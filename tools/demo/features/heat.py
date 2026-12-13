"""Demo data for the heat feature (same shape as backend/feat_heat.py)."""
import math
import random
import time


def full(devs, t):
    return {}


def get(path, query, devs):
    if path != "devices":
        return None
    days = max(1, min(14, int(query.get("days", 7) or 7)))
    limit = max(1, min(100, int(query.get("limit", 25) or 25)))
    end = int(time.time() // 3600 * 3600)
    n = days * 24
    t0 = end - (n - 1) * 3600
    out = []
    for i, d in enumerate(devs):
        r = random.Random(d["mac"])
        scale = 3e9 / (1 + i) ** 1.2
        peak = r.choice([9, 14, 20, 21, 22])
        cells = []
        for k in range(n):
            h = time.localtime(t0 + k * 3600).tm_hour
            f = math.exp(-((h - peak) ** 2) / 10.0) + 0.05
            cells.append(int(scale * f * r.random() * (0 if r.random() < 0.15 else 1)))
        out.append({"mac": d["mac"], "total": sum(cells), "cells": cells})
    out.sort(key=lambda x: -x["total"])
    out = out[:limit]
    return {"t0": t0, "hours": n, "max": max([max(x["cells"]) for x in out] or [0]), "devices": out}
