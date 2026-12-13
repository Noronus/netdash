"""Demo data for the latency feature (same shapes as backend/feat_latency.py)."""
import math
import random
import time

TARGETS = [
    {"id": "gw", "host": "192.0.2.1", "label": "WAN gateway"},
    {"id": "cf", "host": "1.1.1.1", "label": "Cloudflare"},
    {"id": "q9", "host": "9.9.9.9", "label": "Quad9"},
]
BASE = {"gw": 4.5, "cf": 12.0, "q9": 15.0}
RANGES = {"3h": (3 * 3600, 60), "24h": (86400, 300), "7d": (7 * 86400, 1800), "30d": (30 * 86400, 7200)}
JOB = {"t0": 0, "host": ""}


def _pt(tid, t, step):
    r = random.Random(hash((tid, t // 60)) & 0xffffff)
    base = BASE[tid]
    day = 1 + 0.25 * max(0, math.sin((t % 86400) / 86400 * 2 * math.pi - 1.8))
    p50 = base * day * (1 + r.random() * 0.06)
    spread = base * 0.12 * (1 + 2 * r.random() * (r.random() < .08))
    loss = 0.0
    if tid == "cf":  # loss episode about 40 min ago, and a smaller one yesterday
        age = (time.time() - t) / 60
        if 34 <= age <= 41:
            loss, p50 = (100.0 if 36 <= age <= 38 else 35.0), p50 * 3.2
        elif 1150 <= age <= 1160:
            loss, p50 = 12.0, p50 * 1.8
    down = 1 if loss >= 100 else 0
    if down:
        return {"t": t, "p10": None, "p25": None, "p50": None, "p75": None, "p90": None, "max": None, "loss": 100.0, "down": down, "blame": "ISP"}
    return {"t": t, "p10": round(p50 - spread * .9, 2), "p25": round(p50 - spread * .4, 2), "p50": round(p50, 2),
            "p75": round(p50 + spread * .5, 2), "p90": round(p50 + spread * 1.4, 2),
            "max": round(p50 + spread * (2.5 + 6 * r.random() * (r.random() < .2)), 2), "loss": loss, "down": 0,
            "blame": ("beyond ISP" if loss else None)}


def full(devs, t):
    out = []
    for tg in TARGETS:
        p = _pt(tg["id"], int(t // 60 * 60), 60)
        out.append({"id": tg["id"], "label": tg["label"], "host": tg["host"], "p50": p["p50"], "loss": p["loss"],
                    "status": "bad" if p["loss"] >= 20 else "warn" if p["loss"] >= 2 else "ok"})
    return {"targets": out}


HOPS = [("192.0.2.1", 0.6, 0.2), ("198.51.100.1", 4.8, 0.5), ("198.51.100.17", 5.4, 0.7), (None, None, None),
        ("203.0.113.9", 6.1, 0.9), ("203.0.113.34", 19.8, 1.4), ("203.0.113.58", 20.5, 1.1), ("192.0.2.77", 21.2, 1.0),
        ("192.0.2.200", 21.9, 0.8)]


def _trace(host, age):
    n = min(len(HOPS), 2 + int(age * 2.5))
    hops = []
    for i, (a, avg, jit) in enumerate(HOPS[:n]):
        h = {"n": i + 1, "addr": a, "loss": 100.0 if a is None else 0.0, "avg": avg, "best": avg, "worst": avg, "jitter": None}
        if a and age > 4:
            h.update(loss=10.0 if i == 6 else 0.0, avg=avg, best=round(avg - jit, 2), worst=round(avg + jit * 3.1, 2), jitter=jit)
        hops.append(h)
    return hops


def get(path, q, devs):
    now = time.time()
    if path == "series":
        tid, rng = q.get("target", "gw"), q.get("range", "24h")
        if tid not in BASE or rng not in RANGES:
            raise ValueError("Unknown target or range")
        span, step = RANGES[rng]
        end = int(now // step * step)
        pts = [_pt(tid, t, step) for t in range(end - span, end + 1, step)]
        if step > 60:  # coarser buckets: down counts as 1 only when a bucket is mostly lost
            pts = [dict(p, down=p["down"]) for p in pts]
        return {"target": tid, "range": rng, "step": step, "from": int(now - span), "to": int(now), "points": pts}
    if path == "targets":
        return {"targets": TARGETS, "custom": False}
    if path == "besttime":
        tid = q.get("target", "gw")
        if tid not in BASE:
            raise ValueError("Unknown target")
        cells = []
        for d in range(7):
            row = []
            for h in range(24):
                evening = 1 + 0.5 * max(0, math.sin((h - 15) / 9 * math.pi)) * (1.3 if d >= 4 else 1)
                r = random.Random(hash((tid, d, h)) & 0xffff)
                row.append({"p50": round(BASE[tid] * evening * (1 + r.random() * .05), 1),
                            "loss": round(r.random() * 2.5 if evening > 1.4 else 0.0, 2), "n": 240})
            cells.append(row)
        flat = sorted(((c["p50"] + 10 * c["loss"], d, h) for d, row in enumerate(cells) for h, c in enumerate(row)))
        best = []
        for _, d, h in flat:
            if any(b["wd"] == d and abs(b["h"] - h) <= 1 for b in best):
                continue
            best.append({"wd": d, "h": h, "p50": cells[d][h]["p50"], "loss": cells[d][h]["loss"]})
            if len(best) == 3:
                break
        return {"target": tid, "days": 30, "cells": cells, "best": best}
    if path == "routes":
        tid = q.get("target", "gw")
        if tid not in BASE:
            raise ValueError("Unknown target")
        now = int(time.time())
        a = ["192.0.2.1", "198.51.100.1", None, "203.0.113.9", "203.0.113.34", TARGETS[1]["host"]]
        b = ["192.0.2.1", "198.51.100.1", "198.51.100.17", "192.0.2.77", "192.0.2.78", TARGETS[1]["host"]]
        return {"target": tid, "routes": [{"t": now - 3 * 3600, "hops": b}, {"t": now - 9 * 86400, "hops": a}]}
    if path == "bufferbloat":
        now = int(time.time())
        mk = lambda t, g, ad, au: {"t": t, "grade": g, "target": "Cloudflare", "idle": 11.2, "down": round(11.2 + ad, 1),
                                   "up": round(11.2 + au, 1), "add_down": ad, "add_up": au, "phases": True, "targets": {}}
        return {"history": [mk(now - 3600, "B", 41.0, 18.5), mk(now - 3 * 86400, "A", 12.3, 6.0), mk(now - 9 * 86400, "C", 130.2, 77.0)]}
    if path == "trace":
        if q.get("id") != "demo":
            raise ValueError("Trace not found")
        if not JOB["t0"] or now - JOB["t0"] > 600:  # demo POST is a stub: the first poll starts the fake job
            JOB.update(t0=now, host="example.org")
        age = now - JOB["t0"]
        state = "trace" if age < 4 else "ping" if age < 7 else "done"
        hops = _trace(JOB["host"], age)
        return {"id": "demo", "host": JOB["host"], "state": state, "hops": hops,
                "done": len(hops) if state == "done" else 0, "total": len([h for h in hops if h["addr"]]),
                "error": None, "t": int(JOB["t0"])}
    return None


def post(path, body, devs):
    if path == "trace":
        JOB.update(t0=time.time(), host=str(body.get("host") or "example.org"))
        return {"id": "demo"}
    if path == "targets":
        return {"targets": TARGETS}
    return None
