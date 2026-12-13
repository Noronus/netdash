"""Uptime strips (last 90 Gatus results per endpoint) and an incident timeline built from the alert journal."""
import datetime
import threading
import time
import urllib.parse

from remote import http_json

KINDS = ("uptime", "heartbeat", "latency", "tripwire", "bandwidth", "new_device")
RESOLVABLE = ("uptime", "heartbeat", "latency")
SLOTS = 90


def _ts(s):
    """Gatus RFC 3339 timestamp (nanoseconds, Z or offset) -> epoch seconds"""
    if not s:
        return None
    try:
        s = str(s).replace("Z", "+00:00")
        if "." in s:
            head, rest = s.split(".", 1)
            i = 0
            while i < len(rest) and rest[i].isdigit():
                i += 1
            s = head + "." + rest[:6].ljust(6, "0") + rest[i:]
        return datetime.datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def _pct(vals, p):
    if not vals:
        return None
    v = sorted(vals)
    return v[min(len(v) - 1, int(round(p * (len(v) - 1))))]


FAIL_THRESHOLD = 2   # failed scans (one per minute) in a row before an incident opens


class Feature:
    name = "uptime"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.cache = (0, None)
        self.prev = {}       # endpoint key -> last seen ok flag
        self.fails = {}      # endpoint key -> failed scans in a row

    def start(self):
        self.app.every("uptime_incidents", 60, self.scan, 45)

    def strips(self):
        with self.lock:
            t, data = self.cache
            if data is not None and time.time() - t < 30:
                return data
        gat = getattr(self.app, "gatus", None)
        if not gat or not gat.url:
            raise ValueError("Gatus is not configured")
        raw = http_json(gat.url + "/api/v1/endpoints/statuses?page=1&pageSize=100", timeout=10) or []
        out = []
        for ep in raw:
            g, n = ep.get("group") or "", ep.get("name")
            if (g, n) in gat.gone:
                continue
            res = []
            for r in (ep.get("results") or [])[-SLOTS:]:
                res.append({"t": _ts(r.get("timestamp")), "ok": bool(r.get("success")),
                            "ms": round((r.get("duration") or 0) / 1e6, 1), "errors": (r.get("errors") or [])[:3]})
            ms = [r["ms"] for r in res if r["ok"]]
            out.append({"key": ep.get("key") or "%s_%s" % (g, n), "name": n, "group": g, "results": res,
                        "p50": _pct(ms, 0.5), "p95": _pct(ms, 0.95),
                        "uptime": round(100.0 * sum(r["ok"] for r in res) / len(res), 1) if res else None})
        data = {"endpoints": out}
        with self.lock:
            self.cache = (time.time(), data)
        return data

    def scan(self):
        cur = self.app.state.get("gatus") or []
        al = self.app.alerts
        for ep in cur:
            ok = ep.get("ok")
            if ok is None:
                continue
            key = ep.get("key") or "%s_%s" % (ep.get("group") or "", ep.get("name"))
            was = self.prev.get(key)
            self.prev[key] = ok
            # like Gatus' own failure-threshold: one failed check is a blip, two scans in a row are an incident
            n = self.fails[key] = (self.fails.get(key, 0) + 1) if not ok else 0
            if not ok and n == FAIL_THRESHOLD:
                err = "; ".join(ep.get("errors") or [])[:300]
                al.raise_("uptime", "%s down" % ep.get("name"), err, level="bad", ref=key, dedup_s=14 * 86400)
            elif ok and was is not True:
                al.resolve("uptime", key)     # recovered (or recovered while netdash was not looking)

    def get(self, path, q, user):
        if path == "strips":
            return self.strips()
        if path == "incidents":
            try:
                days = max(1, min(90, int(q.get("days", 7) or 7)))
            except ValueError:
                days = 7
            since = time.time() - days * 86400
            now = int(time.time())
            out = []
            for k in KINDS:
                for a in self.app.alerts.list(since=since, limit=500, kind=k):
                    end = a["resolved"]
                    out.append({
                        "id": a["id"], "kind": k, "level": a["level"], "title": a["title"], "detail": a["detail"],
                        "start": a["t"], "end": end, "ack": a["ack"],
                        "ongoing": end is None and k in RESOLVABLE,
                        "duration": (end - a["t"]) if end else ((now - a["t"]) if k in RESOLVABLE else None),
                    })
            out.sort(key=lambda e: -e["start"])
            return {"incidents": out[:500], "days": days}
        return None
