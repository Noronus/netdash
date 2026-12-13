"""Config history with diffs: OPNsense config backups (/conf/backup) plus snapshots of the AdGuard settings.

Secrets are masked before diffing (value replaced by a bullet marker and a short hash, so a change stays
visible while the value does not). Nothing here writes to the network or to the firewall configuration.
"""
import difflib
import hashlib
import json
import os
import re
import threading
import time
import xml.etree.ElementTree as ET

CONF_DIR = "/conf"
MAX_LIST = 200
MAX_LINES = 5000
MAX_FILE = 16 * 1024 * 1024
KEEP_SNAPS = 200
SECRET_RE = re.compile(r"password|passwd|secret|key|psk|privkey|private|token|apikey|api_key|sharedkey|prv|"
                       r"pre-shared|bcrypt|hash|crypt|authkey|community", re.I)
BLOB_RE = re.compile(r"^[A-Za-z0-9+/=\s]{200,}$")
FILE_RE = re.compile(r"^config-(\d+)(\.\d+)?\.xml$")
REV_RE = re.compile(r"<revision>.*?</revision>", re.S)


def mask(value):
    """bullet marker + short hash of the value; empty values stay empty"""
    if value is None or not value.strip():
        return value or ""
    return "••• " + hashlib.sha1(value.strip().encode("utf-8", "replace")).hexdigest()[:6]


def _lines(el, depth, out, skip_revision=True):
    ind = "  " * depth
    tag = el.tag
    attrs = "".join(' %s="%s"' % (k, v) for k, v in sorted(el.attrib.items()))
    kids = list(el)
    if not kids:
        txt = (el.text or "").strip()
        if txt and (SECRET_RE.search(tag) or BLOB_RE.match(txt)):
            txt = mask(txt)
        if "\n" in txt:   # multi-line values: one line each, keeps the diff readable
            out.append("%s<%s%s>" % (ind, tag, attrs))
            out.extend("%s  %s" % (ind, ln) for ln in txt.splitlines())
            out.append("%s</%s>" % (ind, tag))
        else:
            out.append("%s<%s%s>%s</%s>" % (ind, tag, attrs, txt, tag) if txt else "%s<%s%s/>" % (ind, tag, attrs))
        return
    out.append("%s<%s%s>" % (ind, tag, attrs))
    for k in kids:
        if skip_revision and depth == 0 and k.tag == "revision":
            continue
        _lines(k, depth + 1, out)
    out.append("%s</%s>" % (ind, tag))


def normalise_xml(data):
    root = ET.fromstring(data)
    out = []
    _lines(root, 0, out)
    return out


def _mask_json(o, key=""):
    if isinstance(o, dict):
        return {k: _mask_json(v, k) for k, v in o.items()}
    if isinstance(o, list):
        return [_mask_json(v, key) for v in o]
    if isinstance(o, str) and o and (SECRET_RE.search(key) or BLOB_RE.match(o)):
        return mask(o)
    return o


def unified(a_lines, b_lines, ctx=3):
    """structured unified diff: hunks with old/new start and typed lines, capped at MAX_LINES lines"""
    hunks, cur, total, trunc = [], None, 0, False
    for ln in difflib.unified_diff(a_lines, b_lines, "a", "b", n=ctx, lineterm=""):
        if ln.startswith("---") or ln.startswith("+++"):
            continue
        if ln.startswith("@@"):
            m = re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", ln)
            cur = {"old_start": int(m.group(1)), "new_start": int(m.group(3)), "lines": []}
            hunks.append(cur)
            continue
        if total >= MAX_LINES:
            trunc = True
            break
        cur["lines"].append({"t": ln[0], "s": ln[1:]})
        total += 1
    return {"hunks": hunks, "lines": total, "truncated": trunc,
            "added": sum(1 for h in hunks for x in h["lines"] if x["t"] == "+"),
            "removed": sum(1 for h in hunks for x in h["lines"] if x["t"] == "-")}


class Feature:
    name = "confighist"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.rev_cache = {}      # (file, size) -> revision dict
        self.list_cache = (0, None)
        app.db.x("""CREATE TABLE IF NOT EXISTS confighist_snap (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, src TEXT, t INTEGER, h TEXT, data TEXT)""")
        app.db.x("CREATE INDEX IF NOT EXISTS confighist_snap_src ON confighist_snap(src, id)")

    def start(self):
        self.app.every("confighist_snap", 300, self.snapshot, 60)

    # ------------------------------------------------------------ OPNsense backups
    def _revision(self, path, size):
        key = (path, size)
        if key in self.rev_cache:
            return self.rev_cache[key]
        rev = {"user": None, "descr": None}
        try:
            with open(path, "rb") as f:
                raw = f.read(MAX_FILE).decode("utf-8", "replace")
            m = REV_RE.search(raw)
            if m:
                r = ET.fromstring(m.group(0))
                rev = {"user": (r.findtext("username") or "").strip() or None,
                       "descr": (r.findtext("description") or "").strip() or None}
        except Exception:
            pass
        if len(self.rev_cache) > 600:
            self.rev_cache.clear()
        self.rev_cache[key] = rev
        return rev

    def backups(self):
        t, d = self.list_cache
        if d is not None and time.time() - t < 20:
            return d
        bdir = os.path.join(CONF_DIR, "backup")
        items = []
        try:
            names = os.listdir(bdir)
        except OSError:
            names = []
        for n in names:
            m = FILE_RE.match(n)
            if not m:
                continue
            try:
                items.append((float(m.group(1) + (m.group(2) or "")), n, os.stat(os.path.join(bdir, n)).st_size))
            except OSError:
                pass
        items.sort(reverse=True)
        out = []
        for ts, n, size in items[:MAX_LIST]:
            rev = self._revision(os.path.join(bdir, n), size)
            out.append({"file": n, "time": int(ts), "size": size, "user": rev["user"], "descr": rev["descr"]})
        self.list_cache = (time.time(), out)
        return out

    def current(self):
        p = os.path.join(CONF_DIR, "config.xml")
        try:
            st = os.stat(p)
        except OSError:
            return None
        rev = self._revision(p, (st.st_size, int(st.st_mtime)))
        return {"file": "current", "time": int(st.st_mtime), "size": st.st_size, "user": rev["user"], "descr": rev["descr"]}

    def _path(self, name):
        if name == "current":
            return os.path.join(CONF_DIR, "config.xml")
        if not isinstance(name, str) or name not in {b["file"] for b in self.backups()}:
            raise ValueError("Unknown config revision")
        return os.path.join(CONF_DIR, "backup", name)

    def _norm_file(self, name):
        p = self._path(name)
        try:
            if os.path.getsize(p) > MAX_FILE:
                raise ValueError("Config file is too large to diff")
            with open(p, "rb") as f:
                return normalise_xml(f.read())
        except ET.ParseError:
            raise ValueError("Config file is not valid XML")
        except OSError:
            raise ValueError("Config file is not readable")

    # ------------------------------------------------------------ snapshots (AdGuard)
    def _adguard_doc(self):
        ag = self.app.adguard
        if not ag or not getattr(ag, "auth", None) or not (ag.cfg or {}).get("url"):
            return None
        doc = {}
        try:
            doc["dns_info"] = ag.api("/control/dns_info")
            f = ag.api("/control/filtering/status")
            doc["filtering"] = {
                "enabled": f.get("enabled"), "interval": f.get("interval"),
                "user_rules": f.get("user_rules") or [],
                "filters": sorted(({"name": x.get("name"), "url": x.get("url"), "enabled": x.get("enabled")}
                                   for x in f.get("filters") or []), key=lambda x: str(x["url"])),
                "whitelist_filters": sorted(({"name": x.get("name"), "url": x.get("url"), "enabled": x.get("enabled")}
                                             for x in f.get("whitelist_filters") or []), key=lambda x: str(x["url"]))}
            rw = ag.api("/control/rewrite/list") or []
            doc["rewrites"] = sorted(({"domain": r.get("domain"), "answer": r.get("answer")} for r in rw),
                                     key=lambda r: (str(r["domain"]), str(r["answer"])))
            cl = ag.api("/control/clients") or {}
            cl.pop("auto_clients", None)
            doc["clients"] = cl
        except Exception:
            return None   # partial data would look like a change
        return doc

    def snapshot(self):
        docs = {"adguard": self._adguard_doc()}
        for src, doc in docs.items():
            if not doc:
                continue
            text = json.dumps(_mask_json(doc), indent=1, sort_keys=True, ensure_ascii=False)
            h = hashlib.sha1(text.encode()).hexdigest()
            with self.lock:
                last = self.app.db.q("SELECT h FROM confighist_snap WHERE src=? ORDER BY id DESC LIMIT 1", (src,))
                if last and last[0][0] == h:
                    continue
                self.app.db.x("INSERT INTO confighist_snap(src, t, h, data) VALUES(?,?,?,?)",
                              (src, int(time.time()), h, text))
                self.app.db.x("DELETE FROM confighist_snap WHERE src=? AND id NOT IN "
                              "(SELECT id FROM confighist_snap WHERE src=? ORDER BY id DESC LIMIT ?)", (src, src, KEEP_SNAPS))

    def _snap_lines(self, sid):
        try:
            sid = int(sid)
        except (TypeError, ValueError):
            raise ValueError("Invalid snapshot id")
        r = self.app.db.q("SELECT data FROM confighist_snap WHERE id=?", (sid,))
        if not r:
            raise ValueError("Unknown snapshot")
        return r[0][0].splitlines()

    # ------------------------------------------------------------ API
    def full(self):
        b = self.backups()
        return {"latest": b[0]["time"] if b else None}

    def get(self, path, q, user):
        if path in ("", "list"):
            return {"items": self.backups(), "current": self.current()}
        if path == "snapshots":
            src = q.get("src", "adguard")
            rows = self.app.db.q("SELECT id, t, length(data) FROM confighist_snap WHERE src=? ORDER BY id DESC LIMIT ?",
                                 (src, KEEP_SNAPS))
            return {"src": src, "items": [{"id": r[0], "time": r[1], "size": r[2]} for r in rows]}
        if path == "diff":
            if q.get("src"):
                if q["src"] != "adguard":
                    raise ValueError("Unknown source")
                return unified(self._snap_lines(q.get("a")), self._snap_lines(q.get("b")))
            a, b = q.get("a"), q.get("b", "current")
            return unified(self._norm_file(a), self._norm_file(b))
        return None
