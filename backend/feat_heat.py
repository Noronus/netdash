"""Device-by-hour heatmap: the busiest devices and their traffic per hour (table traffic(mac, hour, up, down))."""
import threading
import time

TTL = 60


class Feature:
    name = "heat"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.cache = {}

    def get(self, path, q, user):
        if path != "devices":
            return None
        try:
            days = max(1, min(14, int(q.get("days", 7) or 7)))
            limit = max(1, min(100, int(q.get("limit", 25) or 25)))
        except (TypeError, ValueError):
            raise ValueError("days and limit must be numbers")
        key = (days, limit)
        now = time.time()
        with self.lock:
            hit = self.cache.get(key)
            if hit and now - hit[0] < TTL:
                return hit[1]
        out = self._build(days, limit, now)
        with self.lock:
            if len(self.cache) > 16:
                self.cache.clear()
            self.cache[key] = (now, out)
        return out

    def _build(self, days, limit, now):
        end = int(now // 3600 * 3600)
        n = days * 24
        t0 = end - (n - 1) * 3600
        rows = self.app.db.q(
            "SELECT mac, sum(up + down) AS s FROM traffic WHERE hour>=? GROUP BY mac ORDER BY s DESC LIMIT ?",
            (t0, limit))
        macs = [r[0] for r in rows]
        cells = {m: [0] * n for m in macs}
        if macs:
            ph = ",".join("?" * len(macs))
            for mac, h, up, down in self.app.db.q(
                    "SELECT mac, hour, up, down FROM traffic WHERE hour>=? AND mac IN (%s)" % ph, [t0] + macs):
                i = (int(h) - t0) // 3600
                if 0 <= i < n:
                    cells[mac][i] += (up or 0) + (down or 0)
        devs = [{"mac": m, "total": int(s or 0), "cells": cells[m]} for m, s in rows]
        return {"t0": t0, "hours": n, "max": max([max(d["cells"]) for d in devs] or [0]), "devices": devs}
