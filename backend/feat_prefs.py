"""Small per-installation key/value preferences (e.g. the Overview layout) with a 14-day daily history.

GET  /api/x/prefs/get?key=K        -> {"key", "value"}            (value is null when unset)
GET  /api/x/prefs/history?key=K    -> {"key", "items": [{"d": "YYYY-MM-DD", "v": value}]}  newest first
POST /api/x/prefs/set {key, value} -> {"ok": true}                (value null deletes the key)

Stored in kv: prefs_val_<key> (current value) and prefs_hist_<key> (list of {d, v}, the last
state saved on each of the last 14 days).
"""
import json
import re
import time

KEY_RE = re.compile(r"^[a-z_]{1,40}$")
MAX_BYTES = 16 * 1024
KEEP_DAYS = 14


def _key(k):
    if not isinstance(k, str) or not KEY_RE.match(k):
        raise ValueError("invalid key")
    return k


class Feature:
    name = "prefs"

    def __init__(self, app):
        self.app = app

    def get(self, path, q, user):
        k = _key(q.get("key", ""))
        if path in ("", "get"):
            return {"key": k, "value": self.app.db.kv_get("prefs_val_" + k)}
        if path == "history":
            items = self.app.db.kv_get("prefs_hist_" + k, []) or []
            return {"key": k, "items": sorted(items, key=lambda i: i.get("d", ""), reverse=True)}
        return None

    def post(self, path, body, user):
        if path != "set":
            return None
        k = _key(body.get("key"))
        v = body.get("value")
        raw = json.dumps(v, separators=(",", ":"))
        if len(raw.encode()) > MAX_BYTES:
            raise ValueError("value too large (max 16 kB)")
        db = self.app.db
        if v is None:
            db.x("DELETE FROM kv WHERE k=?", ("prefs_val_" + k,))
            return {"ok": True}
        db.kv_set("prefs_val_" + k, v)
        today = time.strftime("%Y-%m-%d")
        hist = [i for i in (db.kv_get("prefs_hist_" + k, []) or []) if i.get("d") != today]
        hist.append({"d": today, "v": v})
        hist.sort(key=lambda i: i["d"])
        db.kv_set("prefs_hist_" + k, hist[-KEEP_DAYS:])
        return {"ok": True}
