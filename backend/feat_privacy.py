"""Privacy: per-device spy score, beacon detection, first-seen domain feed and DNS bypass attempts.

Sources (nothing rereads the AdGuard query log file):
  * app.adguard.live_snapshot() is polled every 5 s (the live buffer holds the newest 300 queries).
  * `pfctl -ss` every 60 s (only lines touching port 53/853 are parsed) and the blocked entries of
    the filter log kept by app.fw.buf.

Spy score (0-100, higher = chattier), over the last 7 days, for one device:
    score = 30 * D + 25 * B + 25 * I + 20 * K
  D  distinct third-party registrable domains:  min(1, log2(1 + n) / log2(1 + 400))
  B  share of queries answered "blocked" by the tracker/ad lists:  min(1, share / 0.30)
  I  idle chatter: 25th percentile of queries per hour over the hours the device was seen
     (hours without queries count as 0):  min(1, log2(1 + q) / log2(1 + 120))
  K  beacons (regular callbacks, see below):  min(1, beacons / 5)
Domains marked "this is normal" are left out of D, B and K (I counts every query).

Beacon: for one device + registrable domain, at least 20 queries in the last 64 timestamps
(duplicates closer than 2 s are merged), coefficient of variation of the inter-arrival times below
0.1 and a mean period between 30 s and 1 h. Timestamps live in a bounded LRU (64 per pair, 20k pairs)
and are not persisted, so beacons are rediscovered after a restart.

First-seen domains: a registrable domain (eTLD+1 heuristic with a small suffix list) is "new" the
first time it shows up network-wide (or on one device). Everything seen in the first hour after the
module started (and in the first hour of a device) is baseline and never listed.

Limits: DNS only. Hardcoded IPs, DoH/DoT and cached answers do not show up.
"""
import collections
import ipaddress
import math
import re
import statistics
import subprocess
import threading
import time

DAY = 86400
BASELINE_S = 3600
MAX_PAIRS = 20000
RING = 64
BEACON_MIN_N = 20
BEACON_CV = 0.1
BEACON_PERIOD = (30, 3600)
KEEP_S = 30 * DAY
MIN_GAP = 2.0

FORMULA = [
    {"key": "domains", "label": "Third-party domains", "weight": 30,
     "desc": "Distinct registrable domains queried in 7 days. Full marks at about 400."},
    {"key": "blocked", "label": "Blocked share", "weight": 25,
     "desc": "Share of queries blocked by tracker and ad lists. Full marks at 30 %."},
    {"key": "idle", "label": "Idle chatter", "weight": 25,
     "desc": "Queries per hour in the device's quiet hours (25th percentile). Full marks at about 120 per hour."},
    {"key": "beacons", "label": "Beacons", "weight": 20,
     "desc": "Domains called at a steady rhythm (at least 20 queries, variation under 10 %, every 30 s to 1 h). Full marks at 5."},
]

MULTI = {"co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.au", "net.au", "org.au", "edu.au", "co.nz", "co.jp",
         "ne.jp", "or.jp", "co.kr", "co.in", "com.br", "com.cn", "com.hk", "com.tw", "com.sg", "com.mx", "com.tr",
         "com.ar", "co.za", "co.il", "co.id", "com.my", "com.ua", "com.pl", "com.ru", "net.cn", "org.cn",
         "github.io", "herokuapp.com", "cloudfront.net", "azurewebsites.net", "appspot.com", "amazonaws.com",
         "blogspot.com", "web.app", "firebaseapp.com", "pages.dev", "workers.dev", "vercel.app", "netlify.app"}
LOCAL_SUFFIX = (".local", ".lan", ".arpa", ".home", ".internal", ".localdomain", ".home.arpa", ".invalid", ".test", ".example")
DOM_RE = re.compile(r"^[a-z0-9_]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9])?)+$")
EP4 = re.compile(r"(\d+\.\d+\.\d+\.\d+):(\d+)")
EP6 = re.compile(r"([0-9a-fA-F:]*:[0-9a-fA-F:]+)\[(\d+)\]")
PORT_HINT = re.compile(r"[:\[](?:53|853)(?:[\])\s]|$)")


def reg_domain(name):
    """registrable domain (eTLD+1 heuristic) or None for local names, IPs and junk"""
    d = (name or "").strip().lower().rstrip(".")
    if not d or "." not in d or d.endswith(LOCAL_SUFFIX) or not DOM_RE.match(d):
        return None
    if d.replace(".", "").isdigit():
        return None
    p = d.split(".")
    if len(p) >= 3 and ".".join(p[-2:]) in MULTI:
        return ".".join(p[-3:])
    return ".".join(p[-2:])


def _foreign(ip):
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return not (a.is_private or a.is_loopback or a.is_link_local or a.is_multicast or a.is_unspecified)



class Feature:
    name = "privacy"

    def __init__(self, app):
        self.app = app
        self.db = app.db
        self.lock = threading.RLock()
        x = self.db.x
        x("CREATE TABLE IF NOT EXISTS priv_dd (mac TEXT, dom TEXT, day INTEGER, n INTEGER, b INTEGER, PRIMARY KEY(mac,dom,day))")
        x("CREATE TABLE IF NOT EXISTS priv_hour (mac TEXT, h INTEGER, q INTEGER, PRIMARY KEY(mac,h))")
        x("CREATE TABLE IF NOT EXISTS priv_dom (mac TEXT, dom TEXT, first_seen INTEGER, baseline INTEGER, PRIMARY KEY(mac,dom))")
        x("CREATE TABLE IF NOT EXISTS priv_glob (dom TEXT PRIMARY KEY, first_seen INTEGER, mac TEXT, baseline INTEGER)")
        x("CREATE TABLE IF NOT EXISTS priv_dev (mac TEXT PRIMARY KEY, first_t INTEGER)")
        x("CREATE TABLE IF NOT EXISTS priv_bypass (t INTEGER, mac TEXT, dst TEXT, port INTEGER, via TEXT, n INTEGER)")
        x("CREATE INDEX IF NOT EXISTS priv_bypass_t ON priv_bypass(t)")
        x("CREATE INDEX IF NOT EXISTS priv_glob_t ON priv_glob(first_seen)")
        x("CREATE INDEX IF NOT EXISTS priv_dom_t ON priv_dom(first_seen)")
        self.start_t = self.db.kv_get("privacy_start")
        if not self.start_t:
            self.start_t = int(time.time())
            self.db.kv_set("privacy_start", self.start_t)
        self.normal = {tuple(p) for p in self.db.kv_get("privacy_normal", [])}
        self.known_glob = {r[0] for r in self.db.q("SELECT dom FROM priv_glob")}
        self.known_dom = {(r[0], r[1]) for r in self.db.q("SELECT mac,dom FROM priv_dom")}
        self.dev_first = {r[0]: r[1] for r in self.db.q("SELECT mac,first_t FROM priv_dev")}
        self.rings = collections.OrderedDict()      # (mac, dom) -> deque of timestamps
        self.beacons = {}                           # (mac, dom) -> dict
        self.p_dd = {}                              # (mac, dom, day) -> [n, b]
        self.p_hour = {}                            # (mac, h) -> q
        self.last_t = time.time() - 30
        self.last_id = 0
        self.last_flush = time.time()
        self.fw_seq = 0
        self.bseen = {}                             # pf state key -> t (dedup between polls)
        self.fw_gap = {}                            # (mac,dst,port) -> t of last counted fw entry
        self.cache = (0, None)

    def start(self):
        self.app.every("privacy_dns", 5, self.poll, 20)
        self.app.every("privacy_bypass", 60, self.bypass_poll, 40)

    # ------------------------------------------------------------ helpers
    def _names(self):
        return self.app.state.get("devices", {}) or {}

    def _name(self, mac):
        d = self._names().get(mac) or {}
        return d.get("name") or mac

    # ------------------------------------------------------------ DNS ingest
    def poll(self):
        ag = getattr(self.app, "adguard", None)
        if ag is None:
            return
        rows = ag.live_snapshot(since=self.last_t - 1)
        ip2mac = getattr(self.app.devices, "ip2mac", {})
        rows = [r for r in rows if r["id"] > self.last_id]
        rows.sort(key=lambda r: r["id"])
        with self.lock:
            for r in rows:
                self.last_id = max(self.last_id, r["id"])
                self.last_t = max(self.last_t, r["t"])
                mac = r.get("mac") or ip2mac.get(r.get("ip"))
                dom = reg_domain(r.get("domain"))
                if not mac or not dom or str(mac).startswith("ip:"):
                    continue
                self._add(mac, dom, r["t"], r.get("kind") == "blocked")
            if time.time() - self.last_flush > 30:
                self._flush()

    def _add(self, mac, dom, t, blocked):
        day = int(t // DAY) * DAY
        v = self.p_dd.setdefault((mac, dom, day), [0, 0])
        v[0] += 1
        v[1] += 1 if blocked else 0
        hk = (mac, int(t // 3600) * 3600)
        self.p_hour[hk] = self.p_hour.get(hk, 0) + 1
        if mac not in self.dev_first:
            self.dev_first[mac] = int(t)
            self.db.x("INSERT OR IGNORE INTO priv_dev(mac, first_t) VALUES(?,?)", (mac, int(t)))
        if (mac, dom) not in self.known_dom:
            self.known_dom.add((mac, dom))
            base = 1 if (t < self.start_t + BASELINE_S or t < self.dev_first[mac] + BASELINE_S) else 0
            self.db.x("INSERT OR IGNORE INTO priv_dom(mac,dom,first_seen,baseline) VALUES(?,?,?,?)", (mac, dom, int(t), base))
        if dom not in self.known_glob:
            self.known_glob.add(dom)
            base = 1 if t < self.start_t + BASELINE_S else 0
            self.db.x("INSERT OR IGNORE INTO priv_glob(dom,first_seen,mac,baseline) VALUES(?,?,?,?)", (dom, int(t), mac, base))
        # beacon ring (bounded LRU)
        k = (mac, dom)
        ring = self.rings.get(k)
        if ring is None:
            ring = self.rings[k] = collections.deque(maxlen=RING)
            if len(self.rings) > MAX_PAIRS:
                old, _ = self.rings.popitem(last=False)
                self.beacons.pop(old, None)
        else:
            self.rings.move_to_end(k)
        if ring and t - ring[-1] < MIN_GAP:
            return
        ring.append(t)
        if len(ring) >= BEACON_MIN_N:
            self._check_beacon(k, ring)

    def _check_beacon(self, k, ring):
        ts = list(ring)
        iv = [b - a for a, b in zip(ts, ts[1:])]
        mean = sum(iv) / len(iv)
        if BEACON_PERIOD[0] <= mean <= BEACON_PERIOD[1] and mean > 0:
            cv = statistics.pstdev(iv) / mean
            if cv < BEACON_CV:
                self.beacons[k] = {"period_s": round(mean, 1), "cv": round(cv, 3), "n": len(ts), "last": ts[-1]}
                return
        self.beacons.pop(k, None)

    def _flush(self):
        self.last_flush = time.time()
        dd = [(m, d, day, v[0], v[1]) for (m, d, day), v in self.p_dd.items()]
        hh = [(m, h, q) for (m, h), q in self.p_hour.items()]
        self.p_dd, self.p_hour = {}, {}
        self.db.many("INSERT INTO priv_dd(mac,dom,day,n,b) VALUES(?,?,?,?,?) ON CONFLICT(mac,dom,day) "
                     "DO UPDATE SET n=n+excluded.n, b=b+excluded.b", dd)
        self.db.many("INSERT INTO priv_hour(mac,h,q) VALUES(?,?,?) ON CONFLICT(mac,h) DO UPDATE SET q=q+excluded.q", hh)
        cut = time.time() - KEEP_S
        self.db.x("DELETE FROM priv_dd WHERE day<?", (int(cut),))
        self.db.x("DELETE FROM priv_hour WHERE h<?", (int(cut),))
        self.db.x("DELETE FROM priv_bypass WHERE t<?", (int(cut),))
        self.db.x("DELETE FROM priv_dom WHERE first_seen<?", (int(time.time() - 90 * DAY),))
        self.db.x("DELETE FROM priv_glob WHERE first_seen<?", (int(time.time() - 90 * DAY),))
        stale = time.time()
        for k in [k for k, b in self.beacons.items() if stale - b["last"] > max(3 * b["period_s"], 900)]:
            self.beacons.pop(k, None)

    # ------------------------------------------------------------ score
    def _scores(self):
        t0, val = self.cache
        if val is not None and time.time() - t0 < 30:
            return val
        with self.lock:
            self._flush()
        now = time.time()
        cut = int((now - 7 * DAY) // DAY) * DAY
        per = collections.defaultdict(dict)   # mac -> dom -> [n, b]
        for mac, dom, n, b in self.db.q("SELECT mac,dom,sum(n),sum(b) FROM priv_dd WHERE day>=? GROUP BY mac,dom", (cut,)):
            per[mac][dom] = [n, b]
        hours = collections.defaultdict(dict)
        for mac, h, q in self.db.q("SELECT mac,h,q FROM priv_hour WHERE h>=?", (int(now - 7 * DAY),)):
            hours[mac][h] = q
        bea = collections.defaultdict(list)
        for (mac, dom), b in list(self.beacons.items()):
            bea[mac].append(dict(b, domain=dom, normal=(mac, dom) in self.normal))
        out = {}
        for mac, doms in per.items():
            use = {d: v for d, v in doms.items() if (mac, d) not in self.normal}
            n_dom = len(use)
            tot = sum(v[0] for v in use.values())
            blk = sum(v[1] for v in use.values())
            share = blk / tot if tot else 0.0
            hs = hours.get(mac, {})
            if hs:
                lo, hi = min(hs), max(hs)
                vals = sorted(hs.get(h, 0) for h in range(lo, hi + 1, 3600))
                idle = vals[len(vals) // 4]
            else:
                idle = 0
            bl = [b for b in bea.get(mac, []) if not b["normal"]]
            D = min(1.0, math.log2(1 + n_dom) / math.log2(401))
            B = min(1.0, share / 0.30)
            I = min(1.0, math.log2(1 + idle) / math.log2(121))
            K = min(1.0, len(bl) / 5)
            parts = {"domains": round(30 * D, 1), "blocked": round(25 * B, 1), "idle": round(25 * I, 1), "beacons": round(20 * K, 1)}
            top = sorted(((d, v[0], v[1]) for d, v in doms.items()), key=lambda x: -x[1])
            out[mac] = {
                "mac": mac, "name": self._name(mac), "score": int(round(sum(parts.values()))), "breakdown": parts,
                "raw": {"domains": n_dom, "blocked_share": round(share, 3), "idle_per_hour": idle, "beacons": len(bl)},
                "queries_7d": sum(v[0] for v in doms.values()),
                "top_domains": [{"domain": d, "n": n, "blocked": b, "normal": (mac, d) in self.normal} for d, n, b in top],
                "beacons": sorted(bea.get(mac, []), key=lambda b: b["period_s"]),
            }
        self.cache = (now, out)
        return out

    def _devices(self, n_top=5):
        res = []
        for d in self._scores().values():
            d = dict(d)
            d["top_domains"] = d["top_domains"][:n_top]
            res.append(d)
        res.sort(key=lambda d: -d["score"])
        return res

    # ------------------------------------------------------------ bypass
    def bypass_poll(self):
        ip2mac = getattr(self.app.devices, "ip2mac", {})
        agg = collections.Counter()
        now = time.time()
        try:
            out = subprocess.run(["pfctl", "-ss"], capture_output=True, text=True, timeout=20).stdout
        except (OSError, subprocess.SubprocessError):
            out = ""
        seen = {}
        for line in out.splitlines():
            if not PORT_HINT.search(line):
                continue
            e = self._parse_state(line)
            if not e:
                continue
            client, dst, port, proto = e
            mac = ip2mac.get(client)
            if not mac or not _foreign(dst):
                continue
            key = (client, dst, port, proto, e[3])
            seen[key] = now
            if key not in self.bseen:
                agg[(mac, dst, port, "state")] += 1
        self.bseen = {k: v for k, v in {**self.bseen, **seen}.items() if now - v < 120}
        fw = getattr(self.app, "fw", None)
        if fw is not None:
            for e in list(fw.buf):
                if e["seq"] <= self.fw_seq:
                    continue
                self.fw_seq = e["seq"]
                if e.get("action") != "block" or e.get("dir") != "in" or e.get("dport") not in ("53", "853"):
                    continue
                mac = ip2mac.get(e.get("src"))
                if not mac or not _foreign(e.get("dst", "")):
                    continue
                gk = (mac, e["dst"], e["dport"])
                if e["t"] - self.fw_gap.get(gk, 0) < 60:
                    continue
                self.fw_gap[gk] = e["t"]
                agg[(mac, e["dst"], int(e["dport"]), "block")] += 1
            self.fw_gap = {k: v for k, v in self.fw_gap.items() if now - v < 3600}
        rows = [(int(now), m, d, p, via, n) for (m, d, p, via), n in agg.items()]
        self.db.many("INSERT INTO priv_bypass(t,mac,dst,port,via,n) VALUES(?,?,?,?,?,?)", rows)
        for m in {r[1] for r in rows}:
            self.app.alerts.raise_("dns_bypass", "%s tried a foreign DNS server" % self._name(m),
                                   "Direct DNS traffic to an outside server on port 53/853.", ref=m, dedup_s=DAY, level="info")

    @staticmethod
    def _parse_state(line):
        """(client ip, destination ip, destination port, proto) of one `pfctl -ss` line, or None"""
        p = line.split(None, 2)
        if len(p) < 3 or ("<-" not in p[2] and "->" not in p[2]):
            return None
        rest = p[2]
        if "<-" in rest:
            left, right = rest.split("<-", 1)
            m = re.search(r"\(([^)]*)\)", left)
            dst_txt = m.group(1) if m else left          # rdr: original destination in parentheses
            cli_txt = right
        else:
            cli_txt, dst_txt = rest.split("->", 1)
        def ep(txt):
            m = EP4.search(txt)
            if m:
                return m.group(1), int(m.group(2))
            m = EP6.search(txt)
            return (m.group(1), int(m.group(2))) if m else None
        c, d = ep(cli_txt), ep(dst_txt)
        if not c or not d or d[1] not in (53, 853):
            return None
        return c[0], d[0], d[1], p[1]

    def _bypass(self):
        now = int(time.time())
        c24 = {r[0]: r for r in self.db.q("SELECT mac,sum(n),max(t) FROM priv_bypass WHERE t>? GROUP BY mac", (now - DAY,))}
        c7 = {r[0]: r for r in self.db.q("SELECT mac,sum(n),max(t) FROM priv_bypass WHERE t>? GROUP BY mac", (now - 7 * DAY,))}
        devs = []
        for mac, r in c7.items():
            tg = self.db.q("SELECT dst,port,sum(n) FROM priv_bypass WHERE mac=? AND t>? GROUP BY dst,port ORDER BY 3 DESC LIMIT 5",
                           (mac, now - 7 * DAY))
            devs.append({"mac": mac, "name": self._name(mac), "attempts_24h": c24[mac][1] if mac in c24 else 0,
                         "attempts_7d": r[1], "last": r[2],
                         "targets": [{"dst": a, "port": b, "n": c} for a, b, c in tg]})
        devs.sort(key=lambda d: (-d["attempts_24h"], -d["attempts_7d"]))
        recent = [{"t": t, "mac": m, "name": self._name(m), "dst": d, "port": p, "via": v, "n": n}
                  for t, m, d, p, v, n in self.db.q("SELECT t,mac,dst,port,via,n FROM priv_bypass WHERE t>? ORDER BY t DESC LIMIT 100",
                                                   (now - 7 * DAY,))]
        return {"devices": devs, "recent": recent}

    # ------------------------------------------------------------ new domains
    def _new_domains(self, days, mac=None):
        cut = int(time.time() - days * DAY)
        net = [{"domain": d, "t": t, "mac": m, "name": self._name(m), "scope": "network"}
               for d, t, m in self.db.q("SELECT dom,first_seen,mac FROM priv_glob WHERE first_seen>? AND baseline=0 "
                                        "ORDER BY first_seen DESC LIMIT 300", (cut,))
               if not mac or m == mac]
        sql = ("SELECT p.dom,p.first_seen,p.mac FROM priv_dom p LEFT JOIN priv_glob g ON g.dom=p.dom "
               "WHERE p.first_seen>? AND p.baseline=0 AND (g.dom IS NULL OR g.baseline=1 OR g.first_seen<p.first_seen-5) ")
        args = [cut]
        if mac:
            sql += "AND p.mac=? "
            args.append(mac)
        sql += "ORDER BY p.first_seen DESC LIMIT 300"
        dev = [{"domain": d, "t": t, "mac": m, "name": self._name(m), "scope": "device"} for d, t, m in self.db.q(sql, tuple(args))]
        return {"days": days, "network": net, "device": dev}

    # ------------------------------------------------------------ API
    def full(self):
        cut = int(time.time() - DAY)
        n = self.db.q("SELECT count(*) FROM priv_glob WHERE first_seen>? AND baseline=0", (cut,))[0][0]
        b = self.db.q("SELECT count(DISTINCT mac) FROM priv_bypass WHERE t>?", (cut,))[0][0]
        nb = sum(1 for k in list(self.beacons) if k not in self.normal)
        return {"new_domains_24h": n, "beacons": nb, "bypass_24h": b}

    def get(self, path, query, user):
        if path in ("devices", ""):
            return {"devices": self._devices(), "formula": FORMULA, "since": self.start_t}
        if path == "device":
            mac = (query.get("mac") or "").lower()
            d = self._scores().get(mac)
            if not d:
                raise ValueError("No data for this device yet")
            d = dict(d)
            d["top_domains"] = d["top_domains"][:50]
            d["formula"] = FORMULA
            return d
        if path == "new_domains":
            try:
                days = max(1, min(30, int(query.get("days") or 7)))
            except ValueError:
                days = 7
            return self._new_domains(days, (query.get("mac") or "").lower() or None)
        if path == "bypass":
            return self._bypass()
        return None

    def post(self, path, body, user):
        if path in ("normal", "unnormal"):
            mac = str(body.get("mac") or "").lower()
            dom = reg_domain(str(body.get("domain") or "")) or str(body.get("domain") or "").strip().lower()
            if not mac or not dom:
                raise ValueError("mac and domain are required")
            if path == "normal":
                self.normal.add((mac, dom))
            else:
                self.normal.discard((mac, dom))
            self.db.kv_set("privacy_normal", sorted(list(p) for p in self.normal))
            self.cache = (0, None)
            return {"ok": True}
        return None
