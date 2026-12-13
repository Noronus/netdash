"""Bandwidth: who is eating the line, plus threshold rules that raise alerts.

Samples app.state "traffic" devices (bytes/s) every 2 s into a bounded per-device ring
(5 min, only devices with traffic). Rules live in kv `bw_rules`.
"""
import re
import threading
import time
import uuid

POINTS = 150          # 5 min at 2 s
SPARK = 60
RESOLVE_S = 60
MAX_RULES = 20


class Feature:
    name = "bandwidth"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.ring = {}      # mac -> list[(t, up, down)] bytes/s
        self.over = {}      # (rule id, mac) -> first t above
        self.below = {}     # (rule id, mac) -> first t below while firing
        self.firing = {}    # (rule id, mac) -> dict

    def start(self):
        self.app.every("bandwidth", 2, self.sample, 5)

    def _rules(self):
        return self.app.db.kv_get("bw_rules", []) or []

    def _name(self, mac):
        m = self.app.devices.meta.get(mac) or {}
        return m.get("name") or m.get("last_name") or m.get("unifi_name") or mac

    def sample(self):
        t = int(time.time())
        devs = (self.app.state.get("traffic") or {}).get("devices") or {}
        with self.lock:
            for mac, r in devs.items():
                up, down = int(r.get("up", 0)), int(r.get("down", 0))
                ring = self.ring.get(mac)
                if ring is None:
                    if not (up or down):
                        continue
                    ring = self.ring[mac] = []
                ring.append((t, up, down))
                if len(ring) > POINTS:
                    del ring[:len(ring) - POINTS]
            for mac in list(self.ring):
                if mac not in devs or all(p[1] == 0 and p[2] == 0 for p in self.ring[mac]):
                    if mac not in devs:
                        self.ring.pop(mac, None)
            # bound the number of devices tracked
            if len(self.ring) > 300:
                for mac in sorted(self.ring, key=lambda m: self.ring[m][-1][0])[:len(self.ring) - 300]:
                    del self.ring[mac]
        self._evaluate(t, devs)

    @staticmethod
    def _val(rule, up, down):
        mbit = lambda b: b * 8 / 1e6
        d = rule.get("dir")
        if d == "down":
            return mbit(down)
        if d == "up":
            return mbit(up)
        return max(mbit(down), mbit(up))

    def _evaluate(self, t, devs):
        rules = self._rules()
        live_keys = set()
        for rule in rules:
            macs = list(devs) if rule["mac"] == "any" else [rule["mac"]]
            for mac in macs:
                r = devs.get(mac) or {}
                v = self._val(rule, r.get("up", 0), r.get("down", 0))
                key = (rule["id"], mac)
                if v > rule["mbit"]:
                    self.below.pop(key, None)
                    first = self.over.setdefault(key, t)
                    live_keys.add(key)
                    if t - first >= rule["secs"]:
                        title = "%s above %g Mbit/s" % (self._name(mac), rule["mbit"])
                        if key not in self.firing:
                            self.firing[key] = {"rule": rule["id"], "mac": mac, "name": self._name(mac), "since": t}
                        self.firing[key]["now"] = round(v, 2)
                        self.app.alerts.raise_("bandwidth", title,
                                               "%s %s over %g Mbit/s for %d s (now %.1f)" % (
                                                   self._name(mac), rule["dir"], rule["mbit"], rule["secs"], v),
                                               ref="%s:%s" % key, dedup_s=900)
                else:
                    self.over.pop(key, None)
                    if key in self.firing:
                        b = self.below.setdefault(key, t)
                        live_keys.add(key)
                        if t - b >= RESOLVE_S:
                            self.firing.pop(key, None)
                            self.below.pop(key, None)
                            self.app.alerts.resolve("bandwidth", "%s:%s" % key)
        ids = {r["id"] for r in rules}
        for key in list(self.over):
            if key not in live_keys:
                self.over.pop(key, None)
        for key in list(self.firing):
            if key[0] not in ids:  # rule deleted
                self.firing.pop(key, None)
                self.below.pop(key, None)
                self.app.alerts.resolve("bandwidth", "%s:%s" % key)

    def full(self):
        return {"active_rules": len(self._rules()), "firing": list(self.firing.values())}

    def get(self, path, query, user):
        if path in ("live", ""):
            return self._live()
        if path == "rules":
            return {"rules": self._rules()}
        return None

    def _live(self):
        out = []
        with self.lock:
            snap = {m: list(r) for m, r in self.ring.items()}
        for mac, ring in snap.items():
            if not ring:
                continue
            last = ring[-1]
            n = len(ring)
            if n > SPARK:
                step = n / SPARK
                pts = [ring[min(n - 1, int((i + 1) * step) - 1)] for i in range(SPARK)]
            else:
                pts = ring
            out.append({"mac": mac, "name": self._name(mac), "up": last[1], "down": last[2],
                        "spark": [[p[1], p[2]] for p in pts], "t": last[0]})
        out.sort(key=lambda d: -(d["up"] + d["down"]))
        return {"devices": out[:50], "firing": list(self.firing.values()), "t": int(time.time())}

    def post(self, path, body, user):
        if path != "rules":
            return None
        raw = body.get("rules")
        if not isinstance(raw, list):
            raise ValueError("rules must be a list")
        if len(raw) > MAX_RULES:
            raise ValueError("at most %d rules" % MAX_RULES)
        out = []
        for r in raw:
            if not isinstance(r, dict):
                raise ValueError("invalid rule")
            mac = str(r.get("mac", "any")).lower()
            if mac != "any" and not re.fullmatch(r"([0-9a-f]{2}:){5}[0-9a-f]{2}", mac):
                raise ValueError("invalid device")
            d = r.get("dir", "down")
            if d not in ("down", "up", "both"):
                raise ValueError("direction must be down, up or both")
            try:
                mbit = float(r.get("mbit"))
                secs = int(r.get("secs"))
            except (TypeError, ValueError):
                raise ValueError("Mbit/s and seconds must be numbers")
            if not (0 < mbit <= 100000):
                raise ValueError("Mbit/s out of range")
            if not (5 <= secs <= 86400):
                raise ValueError("seconds must be between 5 and 86400")
            rid = re.sub(r"[^a-z0-9]", "", str(r.get("id") or "").lower())[:16] or uuid.uuid4().hex[:8]
            out.append({"id": rid, "mac": mac, "dir": d, "mbit": mbit, "secs": secs})
        if len({r["id"] for r in out}) != len(out):
            raise ValueError("duplicate rule id")
        self.app.db.kv_set("bw_rules", out)
        return {"ok": True, "rules": out}
