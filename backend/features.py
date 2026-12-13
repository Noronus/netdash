"""Optional feature modules (feat_*.py) and the shared alert journal.

A feature module defines `class Feature` with these members (all optional except name):

    name = "presence"                     # key under full["x"] and prefix of its API paths
    def __init__(self, app): ...          # app is main.App (state, db, devices, every(), ...)
    def start(self): ...                  # schedule collectors with self.app.every(...)
    def full(self): ...                   # small JSON-able summary, sent with every full update
    def get(self, path, query, user): ... # GET /api/x/<name>/...  -> obj | (obj, code) | None
    def post(self, path, body, user): ...  # POST /api/x/<name>/... -> obj | (obj, code) | None
    def public(self, path, query, ip): ... # GET/POST /api/pub/<name>/... without login (heartbeats)

`path` is the part after /api/x/<name>/ (or /api/pub/<name>/), `query` a dict of first
values. A ValueError raised by get/post becomes a 400 with its message.
"""
import importlib
import threading
import time
import traceback

MODULES = [
    "feat_alerts",
    "feat_presence",
    "feat_latency",
    "feat_heartbeat",
    "feat_verify",
    "feat_tripwire",
    "feat_confighist",
    "feat_bandwidth",
    "feat_uptime",
    "feat_wanhist",
    "feat_wrapped",
    "feat_containers",
    "feat_syslog",
    "feat_prefs",
    "feat_notify",
    "feat_games",
    "feat_privacy",
    "feat_geo",
    "feat_heat",
    "feat_timemachine",
    "feat_diskio",
]


class Alerts:
    """Journal of things worth a look (new device, bandwidth rule, tripwire, missed heartbeat ...).

    Stored in the SQLite table `alert`; the newest open ones travel with every full update.
    """

    def __init__(self, db):
        self.db = db
        self.lock = threading.Lock()
        db.x("""CREATE TABLE IF NOT EXISTS alert (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, kind TEXT, level TEXT,
                    title TEXT, detail TEXT, ref TEXT, ack INTEGER DEFAULT 0, resolved INTEGER)""")
        db.x("CREATE INDEX IF NOT EXISTS alert_t ON alert(t)")
        self.listeners = []

    def raise_(self, kind, title, detail="", level="warn", ref=None, dedup_s=0):
        """add an alert; with dedup_s, an open alert of the same kind+ref inside that window is kept instead"""
        with self.lock:
            if dedup_s and ref is not None:
                r = self.db.q("SELECT id FROM alert WHERE kind=? AND ref=? AND resolved IS NULL AND t>?",
                              (kind, ref, int(time.time() - dedup_s)))
                if r:
                    return r[0][0]
            self.db.x("INSERT INTO alert(t, kind, level, title, detail, ref) VALUES(?,?,?,?,?,?)",
                      (int(time.time()), kind, level, title[:200], (detail or "")[:1000], ref))
            aid = self.db.q("SELECT max(id) FROM alert")[0][0]
        for fn in self.listeners:
            try:
                fn(kind, level, title, detail)
            except Exception:
                pass
        return aid

    def resolve(self, kind, ref):
        """mark the open alerts of kind+ref as over (an incident ends)"""
        self.db.x("UPDATE alert SET resolved=? WHERE kind=? AND ref=? AND resolved IS NULL",
                  (int(time.time()), kind, ref))

    def ack(self, aid=None):
        if aid is None:
            self.db.x("UPDATE alert SET ack=1 WHERE ack=0")
        else:
            self.db.x("UPDATE alert SET ack=1 WHERE id=?", (int(aid),))

    def list(self, since=0, limit=200, kind=None):
        sql = "SELECT id, t, kind, level, title, detail, ref, ack, resolved FROM alert WHERE t>=?"
        args = [int(since)]
        if kind:
            sql += " AND kind=?"
            args.append(kind)
        sql += " ORDER BY id DESC LIMIT ?"
        args.append(int(limit))
        keys = ("id", "t", "kind", "level", "title", "detail", "ref", "ack", "resolved")
        return [dict(zip(keys, r)) for r in self.db.q(sql, args)]

    def unread(self):
        return self.db.q("SELECT count(*) FROM alert WHERE ack=0")[0][0]

    def prune(self, keep_days=180):
        self.db.x("DELETE FROM alert WHERE t<?", (int(time.time() - keep_days * 86400),))


def load(app, log):
    app.alerts = Alerts(app.db)
    out = []
    for name in MODULES:
        try:
            mod = importlib.import_module(name)
        except ModuleNotFoundError as e:
            if e.name == name:
                continue          # feature not shipped
            log("feature %s import failed: %s" % (name, traceback.format_exc(limit=3)))
            continue
        except Exception:
            log("feature %s import failed: %s" % (name, traceback.format_exc(limit=3)))
            continue
        try:
            out.append(mod.Feature(app))
        except Exception:
            log("feature %s init failed: %s" % (name, traceback.format_exc(limit=3)))
    return out


def start(feats, log):
    for f in feats:
        if hasattr(f, "start"):
            try:
                f.start()
            except Exception:
                log("feature %s start failed: %s" % (f.name, traceback.format_exc(limit=3)))


def full(feats):
    out = {}
    for f in feats:
        if hasattr(f, "full"):
            try:
                out[f.name] = f.full()
            except Exception as e:
                out[f.name] = {"error": "%s: %s" % (type(e).__name__, e)}
    return out


def _split(prefix, path):
    rest = path[len(prefix):]
    name, _, sub = rest.partition("/")
    return name, sub


def dispatch(feats, kind, path, arg, user_or_ip, log):
    """kind: get | post | public. Returns (obj, code) or None when no feature handles it."""
    prefix = "/api/pub/" if kind == "public" else "/api/x/"
    if not path.startswith(prefix):
        return None
    name, sub = _split(prefix, path)
    for f in feats:
        if f.name != name or not hasattr(f, kind):
            continue
        try:
            r = getattr(f, kind)(sub, arg, user_or_ip) if kind != "post" else f.post(sub, arg, user_or_ip)
        except ValueError as e:
            return {"error": str(e)}, 400
        except Exception as e:
            log("feature %s %s %s failed: %s" % (name, kind, sub, traceback.format_exc(limit=4)))
            return {"error": "Error: %s" % e}, 500
        if r is None:
            return {"error": "not found"}, 404
        if isinstance(r, tuple):
            return r
        return r, 200
    return None
