"""Where does the traffic go: remote IPs of pf states -> country (DB-IP "IP to Country Lite", CC BY 4.0).

The database is not bundled: it is downloaded on the user's click (and, if enabled, once a month) into the data dir.
Every 15 s `pfctl -vvss` is read, byte deltas per state are summed per (device, remote IP) and mapped to a country.
Kept: per minute and country for 24 h (RAM), per hour/device/country for 30 days (SQLite `geo_hour`),
and a bounded table of the busiest remote IPs (RAM) with an optional, lazily resolved PTR name.
"""
import collections
import gzip
import hashlib
import ipaddress
import os
import re
import socket
import subprocess
import threading
import time
import urllib.request
from datetime import date

import mmdb
from store import DATA_DIR

NAME = "geo"
TICK = 15
DB_DIR = os.path.join(DATA_DIR, "geo")
DB_PATH = os.path.join(DB_DIR, "dbip-country-lite.mmdb")
URL = "https://download.db-ip.com/free/dbip-country-lite-%s.mmdb.gz"
ATTRIBUTION = {"text": "IP geolocation by DB-IP", "url": "https://db-ip.com", "licence": "CC BY 4.0"}
MAX_DOWNLOAD = 64 * 1024 * 1024
MAX_DB = 128 * 1024 * 1024
KEEP_DAYS = 30
MINUTES = 1440
MAX_IPS = 1000
MAX_PTR = 2000
TUNNEL_RE = re.compile(r"^(wg|tun|tap|ovpn|ipsec|gif|gre|zt|tailscale|ts)\d*", re.I)
CGNAT = ipaddress.ip_network("100.64.0.0/10")
ADDR_RE = re.compile(r"^[0-9a-fA-F:.]+$")


def _ips(txt):
    """'1.2.3.4:5 (192.168.1.2:6)' / 'fe80::1[53]' -> ordered list of addresses"""
    out = []
    main, _, rest = txt.strip().partition(" ")
    for tok in (main, rest.strip("() ")):
        if not tok:
            continue
        if "[" in tok:
            ip = tok.split("[")[0]
        elif tok.count(":") == 1:
            ip = tok.split(":")[0]
        else:
            ip = tok
        if ADDR_RE.match(ip):
            out.append(ip)
    return out


def _public(ip):
    try:
        a = ipaddress.ip_address(ip.split("%")[0])
    except ValueError:
        return False
    if a.version == 4 and a in CGNAT:
        return False
    return a.is_global and not a.is_multicast


def parse_states(out):
    """pfctl -vvss -> {id: {"i": [ips], "r": [ips], "b": (c, d), "if": origif, "wif": state iface}}"""
    states, cur = {}, None
    for line in out.splitlines():
        if not line.startswith(" "):
            p = line.split(None, 2)
            if len(p) < 3:
                cur = None
                continue
            rest = p[2]
            if " <- " in rest:
                left, right = rest.split(" <- ", 1)
                ini, res = right, left
            elif " -> " in rest:
                left, right = rest.split(" -> ", 1)
                ini, res = left, right
            else:
                cur = None
                continue
            res = re.split(r"\s{2,}", res.strip())[0]
            cur = {"i": _ips(ini), "r": _ips(res), "wif": p[0]}
            continue
        if cur is None:
            continue
        s = line.strip()
        if s.startswith("age "):
            m = re.search(r"(\d+):(\d+) bytes", s)
            if m:
                cur["b"] = (int(m.group(1)), int(m.group(2)))
        elif s.startswith("id: "):
            w = s.split()
            if len(w) >= 4:
                cur["id"] = w[1] + w[3]
        elif s.startswith("origif: "):
            cur["if"] = s.split()[1]
            if "id" in cur and "b" in cur:
                states[cur["id"]] = cur
            cur = None
    return states


def month_ago(d, n):
    y, m = d.year, d.month - n
    while m < 1:
        m += 12
        y -= 1
    return "%04d-%02d" % (y, m)


class Feature:
    name = NAME

    def __init__(self, app):
        self.app = app
        self.db = app.db
        self.lock = threading.Lock()
        self.dl_lock = threading.Lock()
        self.db.x("""CREATE TABLE IF NOT EXISTS geo_hour (
                        hour INTEGER, mac TEXT, cc TEXT, up INTEGER, down INTEGER, PRIMARY KEY(hour, mac, cc))""")
        self.db.x("CREATE INDEX IF NOT EXISTS geo_hour_cc ON geo_hour(cc, hour)")
        self.reader = None
        self.reader_mtime = None
        self.names = {}                       # cc -> English name (learned from lookups)
        self.prev = {}                        # state id -> (c, d)
        self.started = False
        self.prev_t = None
        self.minutes = collections.OrderedDict()   # minute -> {cc: [up, down]}
        self.rates = {}                       # cc -> [up/s, down/s, conns]
        self.rate_hist = collections.deque(maxlen=2)
        self.ips = {}                         # ip -> {cc, up, down, last, macs{mac: bytes}}
        self.ptr = collections.OrderedDict()  # ip -> name or ""
        self.home = None
        self.last_prune = 0
        self.last_auto = 0
        self.dl_error = ""

    # ---- config / db -----------------------------------------------------------
    def cfg(self):
        c = self.db.kv_get("geo_cfg", {}) or {}
        return {"auto_update": bool(c.get("auto_update")), "ptr": bool(c.get("ptr")), "home": c.get("home") or ""}

    def info(self):
        return self.db.kv_get("geo_db", None)

    def _reader(self):
        try:
            mt = os.stat(DB_PATH).st_mtime
        except OSError:
            self.reader = None
            return None
        if self.reader is None or mt != self.reader_mtime:
            try:
                self.reader = mmdb.Reader(DB_PATH)
                self.reader_mtime = mt
            except (OSError, mmdb.MMDBError):
                self.reader = None
        return self.reader

    def _cc(self, ip):
        r = self._reader()
        if r is None:
            return None
        try:
            rec = r.get(ip)
        except (ValueError, mmdb.MMDBError):
            return None
        c = (rec or {}).get("country") if isinstance(rec, dict) else None
        if not isinstance(c, dict) or not c.get("iso_code"):
            return None
        cc = c["iso_code"]
        if cc not in self.names:
            self.names[cc] = (c.get("names") or {}).get("en") or cc
        return cc

    def status(self):
        i = self.info()
        present = os.path.exists(DB_PATH) and bool(i)
        c = self.cfg()
        return {"db": present, "date": (i or {}).get("date"), "month": (i or {}).get("month"),
                "size": (i or {}).get("size"), "sha256": (i or {}).get("sha256"), "downloaded": (i or {}).get("t"),
                "approx_mb": 8, "error": self.dl_error, "auto_update": c["auto_update"], "ptr": c["ptr"],
                "home": self.home_cc(), "home_auto": self.home, "attribution": ATTRIBUTION,
                "source": "DB-IP IP to Country Lite"}

    def download(self):
        """fetch the newest monthly file (this month, else the previous one); validated before it replaces the old one"""
        if not self.dl_lock.acquire(blocking=False):
            raise ValueError("A download is already running")
        try:
            today = date.today()
            err = "no file found"
            for n in (0, 1):
                month = month_ago(today, n)
                try:
                    req = urllib.request.Request(URL % month, headers={"User-Agent": "netdash"})
                    with urllib.request.urlopen(req, timeout=60) as r:
                        raw = r.read(MAX_DOWNLOAD + 1)
                    if len(raw) > MAX_DOWNLOAD:
                        raise ValueError("download too large")
                    d = gzip.GzipFile(fileobj=__import__("io").BytesIO(raw)).read(MAX_DB + 1)   # CRC32 is checked here
                    if len(d) > MAX_DB:
                        raise ValueError("database too large")
                    rd = mmdb.Reader(data=d)
                    if "country" not in str(rd.meta.get("database_type", "")).lower():
                        raise ValueError("not a country database")
                    if rd.country("8.8.8.8") != "US":
                        raise ValueError("sanity lookup failed")
                except Exception as e:
                    err = "%s: %s" % (month, e)
                    continue
                os.makedirs(DB_DIR, exist_ok=True)
                with open(DB_PATH + ".tmp", "wb") as f:
                    f.write(d)
                os.replace(DB_PATH + ".tmp", DB_PATH)
                self.db.kv_set("geo_db", {"month": month, "date": time.strftime("%Y-%m-%d", time.gmtime(rd.meta.get("build_epoch", 0))),
                                          "size": len(d), "sha256": hashlib.sha256(d).hexdigest(), "t": int(time.time())})
                self.reader, self.reader_mtime = None, None
                self.dl_error = ""
                return {"ok": True, "status": self.status()}
            self.dl_error = err
            raise ValueError("Download failed (%s)" % err)
        finally:
            self.dl_lock.release()

    def _auto_update(self):
        if not self.cfg()["auto_update"] or time.time() - self.last_auto < 86400:
            return
        i = self.info()
        if i and i.get("month") == month_ago(date.today(), 0):
            return
        self.last_auto = time.time()
        try:
            self.download()
        except Exception as e:
            self.app.state.fail("geo_update", e)

    # ---- collector -------------------------------------------------------------
    def start(self):
        self.app.every("geo", TICK, self.collect, 20)
        self.app.every("geo_auto", 6 * 3600, self._auto_update, 120)

    def home_cc(self):
        return (self.cfg()["home"] or self.home or self._tz_country() or "").upper() or None

    def _tz_country(self):
        """fallback when the WAN address is private (router behind a modem/NAT): the country of the box's time zone"""
        if getattr(self, "_tzcc", 0) != 0:
            return self._tzcc
        self._tzcc = None
        try:
            m = re.search(r"<timezone>([^<]+)</timezone>", open("/conf/config.xml", encoding="utf-8", errors="replace").read())
            tz = m.group(1).strip() if m else None
            if tz:
                for line in open("/usr/share/zoneinfo/zone.tab", encoding="utf-8"):
                    f = line.split("\t")
                    if len(f) >= 3 and not line.startswith("#") and f[2].strip() == tz:
                        self._tzcc = f[0].strip().upper()
                        break
        except OSError:
            pass
        return self._tzcc

    def collect(self):
        rd = self._reader()
        if rd is None:
            return
        t = time.time()
        dt = (t - self.prev_t) if self.prev_t else None
        dev = self.app.devices
        with dev.lock:
            ip2mac = dict(dev.ip2mac)
            ip_if = dict(getattr(dev, "ip_if", {}))
        out = subprocess.run(["pfctl", "-vvss"], capture_output=True, text=True, timeout=20).stdout
        states = parse_states(out)
        agg = collections.defaultdict(lambda: [0, 0])      # (mac, remote ip or "VPN") -> up, down
        conns = collections.Counter()
        self_ips = collections.Counter()
        for sid, st in states.items():
            c, d = st["b"]
            pc, pd = self.prev.get(sid, (0, 0) if self.started else (c, d))
            dc, dd = c - pc, d - pd
            if dc < 0 or dd < 0:
                dc, dd = c, d
            for side, other, (up, down) in (("i", "r", (dc, dd)), ("r", "i", (dd, dc))):
                mac = None
                for ip in st[side]:
                    m = ip2mac.get(ip)
                    if m and ip_if.get(ip) == st.get("if"):
                        mac = m
                        break
                if not mac:
                    continue
                for ip in st[side]:
                    if not ip2mac.get(ip) and _public(ip):
                        self_ips[ip] += 1
                tunnel = bool(TUNNEL_RE.match(st.get("wif", "")) or TUNNEL_RE.match(st.get("if", "")))
                remote = None
                for ip in st[other]:
                    if _public(ip) and ip not in self.own:
                        remote = ip
                        break
                if tunnel:
                    key = (mac, "VPN")
                elif remote:
                    key = (mac, remote)
                else:
                    break
                conns[key[1]] += 1
                if up or down:
                    agg[key][0] += up
                    agg[key][1] += down
                break
        self.prev = {sid: st["b"] for sid, st in states.items()}
        self.started = True
        if self_ips:
            self.home = self._home_from(self_ips) or self.home
        self.prev_t = t
        if not dt:
            return
        per_cc = collections.defaultdict(lambda: [0, 0])
        per_dev = collections.defaultdict(lambda: [0, 0])
        cc_conns = collections.Counter()
        with self.lock:
            for (mac, ip), (up, down) in agg.items():
                cc = "VPN" if ip == "VPN" else (self._cc(ip) or "??")
                if up or down:
                    per_cc[cc][0] += up
                    per_cc[cc][1] += down
                    per_dev[(mac, cc)][0] += up
                    per_dev[(mac, cc)][1] += down
                    if ip != "VPN":
                        self._note_ip(ip, cc, mac, up, down, t)
                cc_conns[cc] += conns[ip]
            mn = int(t // 60 * 60)
            row = self.minutes.setdefault(mn, {})
            for cc, (up, down) in per_cc.items():
                r = row.setdefault(cc, [0, 0])
                r[0] += up
                r[1] += down
            while len(self.minutes) > MINUTES:
                self.minutes.popitem(last=False)
            cur = {cc: [int(v[0] / dt), int(v[1] / dt), cc_conns.get(cc, 0)] for cc, v in per_cc.items()}
            self.rate_hist.append(cur)
            sm = {}
            for h in self.rate_hist:
                for cc, v in h.items():
                    a = sm.setdefault(cc, [0, 0, 0])
                    a[0] += v[0]
                    a[1] += v[1]
                    a[2] = v[2]
            n = len(self.rate_hist)
            self.rates = {cc: [a[0] // n, a[1] // n, a[2]] for cc, a in sm.items()}
            self._trim_ips(t)
        hour = int(t // 3600 * 3600)
        if per_dev:
            self.db.many("INSERT INTO geo_hour(hour, mac, cc, up, down) VALUES(?,?,?,?,?) "
                         "ON CONFLICT(hour, mac, cc) DO UPDATE SET up=up+excluded.up, down=down+excluded.down",
                         [(hour, m, cc, u, d) for (m, cc), (u, d) in per_dev.items()])
        if t - self.last_prune > 3600:
            self.last_prune = t
            self.db.x("DELETE FROM geo_hour WHERE hour<?", (int(t - KEEP_DAYS * 86400),))
        if self.cfg()["ptr"]:
            self._resolve_some()

    own = frozenset()

    def _home_from(self, counter):
        """the most common public address on the device side of NAT states is the router's own WAN address"""
        ip, _ = counter.most_common(1)[0]
        self.own = frozenset(i for i, _n in counter.most_common(8))
        return self._cc(ip)

    def _note_ip(self, ip, cc, mac, up, down, t):
        e = self.ips.get(ip)
        if e is None:
            e = self.ips[ip] = {"cc": cc, "up": 0, "down": 0, "last": t, "macs": {}}
        e["up"] += up
        e["down"] += down
        e["last"] = t
        if mac in e["macs"] or len(e["macs"]) < 8:
            e["macs"][mac] = e["macs"].get(mac, 0) + up + down

    def _trim_ips(self, t):
        if len(self.ips) <= MAX_IPS:
            for ip in [i for i, e in self.ips.items() if t - e["last"] > 86400]:
                del self.ips[ip]
            return
        # keep the busiest, drop the rest down to 80 %
        keep = sorted(self.ips.items(), key=lambda kv: kv[1]["up"] + kv[1]["down"], reverse=True)[:int(MAX_IPS * 0.8)]
        self.ips = dict(keep)

    def _resolve_some(self):
        """PTR for a few of the busiest IPs per tick; names are cached (also failures), the cache is bounded"""
        with self.lock:
            top = sorted(self.ips.items(), key=lambda kv: kv[1]["up"] + kv[1]["down"], reverse=True)[:40]
        todo = [ip for ip, _ in top if ip not in self.ptr][:3]
        old = socket.getdefaulttimeout()
        socket.setdefaulttimeout(2)
        try:
            for ip in todo:
                try:
                    name = socket.gethostbyaddr(ip)[0]
                except (OSError, UnicodeError):
                    name = ""
                self.ptr[ip] = name[:120]
                while len(self.ptr) > MAX_PTR:
                    self.ptr.popitem(last=False)
        finally:
            socket.setdefaulttimeout(old)

    # ---- API -------------------------------------------------------------------
    def full(self):
        i = self.info()
        return {"db": bool(i) and os.path.exists(DB_PATH), "countries_now": len([c for c in self.rates if c not in ("??",)])}


    def _names(self):
        d = self.app.state.get("devices", {})
        if isinstance(d, dict):
            return {m: (v.get("name") or m) for m, v in d.items()}
        return {}

    def _cname(self, cc):
        return "VPN tunnel" if cc == "VPN" else ("Unknown" if cc == "??" else self.names.get(cc, cc))

    def get(self, path, q, user):
        if path in ("status", ""):
            return self.status()
        if path == "live":
            return self._live()
        if path == "sankey":
            return self._sankey(self._hours(q))
        if path == "country":
            return self._country(str(q.get("cc", "")).upper()[:3], self._hours(q))
        return None

    def post(self, path, body, user):
        if path == "download":
            return self.download()
        if path == "settings":
            c = self.cfg()
            for k in ("auto_update", "ptr"):
                if k in body:
                    c[k] = bool(body[k])
            if "home" in body:
                h = str(body["home"] or "").upper()
                if h and not re.fullmatch(r"[A-Z]{2}", h):
                    raise ValueError("Home must be a two-letter country code")
                c["home"] = h
            self.db.kv_set("geo_cfg", c)
            return {"ok": True, "status": self.status()}
        return None

    @staticmethod
    def _hours(q):
        try:
            return max(1, min(24 * KEEP_DAYS, int(q.get("hours", 24) or 24)))
        except (TypeError, ValueError):
            raise ValueError("hours must be a number")

    def _live(self):
        with self.lock:
            rates = dict(self.rates)
            day = collections.defaultdict(lambda: [0, 0])
            for row in self.minutes.values():
                for cc, (u, d) in row.items():
                    day[cc][0] += u
                    day[cc][1] += d
            last = sorted(self.minutes.items())[-30:]
        countries = []
        for cc in set(rates) | set(day):
            r = rates.get(cc, [0, 0, 0])
            countries.append({"cc": cc, "name": self._cname(cc), "up": r[0], "down": r[1], "conns": r[2],
                              "day_up": day[cc][0], "day_down": day[cc][1]})
        countries.sort(key=lambda c: (c["up"] + c["down"], c["day_up"] + c["day_down"]), reverse=True)
        home = self.home_cc()
        arcs = [{"from": home, "to": c["cc"], "up": c["up"], "down": c["down"]}
                for c in countries if (c["up"] or c["down"]) and c["cc"] not in ("VPN", "??")][:25]
        spark = [{"t": m, "up": sum(v[0] for v in row.values()), "down": sum(v[1] for v in row.values())} for m, row in last]
        return {"home": home, "countries": countries[:60], "arcs": arcs,
                "up": sum(c["up"] for c in countries), "down": sum(c["down"] for c in countries),
                "spark": spark, "attribution": ATTRIBUTION, "t": int(time.time())}

    def _rows(self, hours, cc=None):
        since = int(time.time() - hours * 3600) // 3600 * 3600
        if cc:
            return self.db.q("SELECT mac, cc, sum(up), sum(down) FROM geo_hour WHERE hour>=? AND cc=? GROUP BY mac, cc", (since, cc))
        return self.db.q("SELECT mac, cc, sum(up), sum(down) FROM geo_hour WHERE hour>=? GROUP BY mac, cc", (since,))

    def _sankey(self, hours):
        rows = [(m, cc, u or 0, d or 0) for m, cc, u, d in self._rows(hours)]
        names = self._names()
        dtot, ctot = collections.Counter(), collections.Counter()
        for m, cc, u, d in rows:
            dtot[m] += u + d
            ctot[cc] += u + d
        tdev = [m for m, _ in dtot.most_common(15)]
        tcc = [c for c, _ in ctot.most_common(15)]
        links = collections.defaultdict(lambda: [0, 0])
        for m, cc, u, d in rows:
            k = (m if m in tdev else "other", cc if cc in tcc else "other")
            links[k][0] += u
            links[k][1] += d
        devs = [{"mac": m, "name": names.get(m, m), "total": dtot[m]} for m in tdev]
        if any(k[0] == "other" for k in links):
            devs.append({"mac": "other", "name": "Other devices", "total": sum(dtot[m] for m in dtot if m not in tdev)})
        cs = [{"cc": c, "name": self._cname(c), "total": ctot[c]} for c in tcc]
        if any(k[1] == "other" for k in links):
            cs.append({"cc": "other", "name": "Other countries", "total": sum(ctot[c] for c in ctot if c not in tcc)})
        return {"hours": hours, "devices": devs, "countries": cs,
                "links": [{"mac": m, "cc": c, "up": v[0], "down": v[1]} for (m, c), v in links.items()],
                "attribution": ATTRIBUTION}

    def _country(self, cc, hours):
        if not cc:
            raise ValueError("cc is required")
        names = self._names()
        devs = sorted(({"mac": m, "name": names.get(m, m), "up": u or 0, "down": d or 0} for m, _c, u, d in self._rows(hours, cc)),
                      key=lambda x: x["up"] + x["down"], reverse=True)[:15]
        with self.lock:
            ips = sorted(((ip, e) for ip, e in self.ips.items() if e["cc"] == cc),
                         key=lambda kv: kv[1]["up"] + kv[1]["down"], reverse=True)[:20]
            top = [{"ip": ip, "up": e["up"], "down": e["down"], "last": int(e["last"]), "ptr": self.ptr.get(ip) or None,
                    "devices": [{"mac": m, "name": names.get(m, m)} for m, _b in sorted(e["macs"].items(), key=lambda x: -x[1])[:3]]}
                   for ip, e in ips]
        return {"cc": cc, "name": self._cname(cc), "hours": hours, "devices": devs, "ips": top,
                "ptr_enabled": self.cfg()["ptr"], "attribution": ATTRIBUTION}
