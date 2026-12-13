"""Latency: smoke-ping collector (percentile bands per minute) and a path lens (traceroute + per-hop ping).

Targets are kept in kv `latency_targets` ([{id, host, label}]); with none saved, the WAN gateway,
1.1.1.1 and 9.9.9.9 are used. One probe per target per minute: 20 pings, 0.2 s apart (FreeBSD ping,
root may use -i 0.2). Minute rows are kept for 30 days; longer ranges are aggregated at query time.
"""
import ipaddress
import json
import re
import signal
import secrets
import shutil
import statistics
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor

try:
    from diag import _target as _diag_target   # shared host validation (IP or hostname, no shell)
except Exception:  # pragma: no cover
    _diag_target = None

HOST_RE = re.compile(r"^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,62}\.)*[A-Za-z0-9-]{0,62}$")
TIME_RE = re.compile(r"time[=<]\s*([0-9.]+)\s*ms")
SENT_RE = re.compile(r"(\d+) packets transmitted")
HOP_RE = re.compile(r"^\s*(\d+)\s+(.*)$")
ADDR_RE = re.compile(r"^[0-9A-Fa-f:.]+$")
ID_RE = re.compile(r"^[a-z0-9]{1,16}$")
RANGES = {"3h": (3 * 3600, 60), "24h": (86400, 300), "7d": (7 * 86400, 1800), "30d": (30 * 86400, 7200)}
KEEP_S = 30 * 86400
PROBES = 20
MAX_TARGETS = 8
JOB_KEEP_S = 600
BLAME_LOSS = 5.0          # percent loss in a minute that counts as "loss" (1 of 20 pings)
BLAME_PINGS = 5
BB_BASE_S = 5             # idle baseline before a speedtest
BB_MAX_S = 160            # a probe session never outlives this
ROUTE_EVERY = 1800
SEQ_RE = re.compile(r"icmp_seq=(\d+)")
BB_GRADES = [(5, "A+"), (30, "A"), (60, "B"), (200, "C"), (400, "D")]
DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def grade(added):
    for lim, g in BB_GRADES:
        if added < lim:
            return g
    return "F"


def prefix(a):
    """/24 (v4) or /48 (v6) of a hop address, so moves inside one block do not count as route changes"""
    try:
        ip = ipaddress.ip_address(a)
        return str(ipaddress.ip_network("%s/%d" % (a, 24 if ip.version == 4 else 48), strict=False))
    except ValueError:
        return a


def route_sig(hops):
    return [prefix(h) for h in hops if h]


def trace_hops(host):
    """one bounded traceroute -> list of hop addresses (None for '*'), trailing silent hops cut"""
    argv = ["traceroute6" if is_v6(host) else "traceroute", "-n", "-q", "1", "-w", "1", "-m", "20", host]
    try:
        out = subprocess.run(argv, capture_output=True, text=True, timeout=45).stdout or ""
    except Exception:
        return []
    hops = []
    for line in out.splitlines():
        m = HOP_RE.match(line)
        if not m:
            continue
        rest = m.group(2).split()
        hops.append(rest[0] if rest and rest[0] != "*" and ADDR_RE.match(rest[0]) else None)
    while hops and hops[-1] is None:
        hops.pop()
    return hops


def check_host(h):
    h = (h or "").strip()
    if not h or h.startswith("-") or "%" in h:
        raise ValueError("Host: IP address or hostname")
    try:
        return str(ipaddress.ip_address(h))
    except ValueError:
        pass
    if not HOST_RE.match(h):
        raise ValueError("Host: IP address or hostname")
    return h


def is_v6(h):
    try:
        return ipaddress.ip_address(h).version == 6
    except ValueError:
        return False


def ping_cmd(host, count, interval, timeout):
    """FreeBSD 14: ping -6 handles IPv6 (ping6 is the same binary); older systems only have ping6"""
    if is_v6(host):
        base = ["ping", "-6"] if not shutil.which("ping6") else ["ping6"]
    else:
        base = ["ping", "-4"]
    return base + ["-c", str(count), "-i", str(interval), "-W", "1000", "-t", str(timeout), host]


def run_ping(host, count, interval, timeout):
    """-> (rtts in ms, sent count)"""
    try:
        r = subprocess.run(ping_cmd(host, count, interval, timeout), capture_output=True, text=True,
                           timeout=timeout + 4)
        out = r.stdout or ""
    except Exception:
        return [], count
    rtts = [float(m) for m in TIME_RE.findall(out)]
    m = SENT_RE.search(out)
    sent = int(m.group(1)) if m else count
    return rtts, max(sent, len(rtts), 1)


def pctl(sorted_v, p):
    if not sorted_v:
        return None
    k = (len(sorted_v) - 1) * p / 100.0
    lo = int(k)
    hi = min(lo + 1, len(sorted_v) - 1)
    return sorted_v[lo] + (sorted_v[hi] - sorted_v[lo]) * (k - lo)


class Feature:
    name = "latency"

    def __init__(self, app):
        self.app = app
        self.db = app.db
        self.db.x("""CREATE TABLE IF NOT EXISTS lat_min (
                        target TEXT, t INTEGER, p10 REAL, p25 REAL, p50 REAL, p75 REAL, p90 REAL,
                        mx REAL, loss REAL, PRIMARY KEY (target, t))""")
        try:
            self.db.x("ALTER TABLE lat_min ADD COLUMN blame TEXT")
        except Exception:
            pass   # column exists
        self.db.x("CREATE TABLE IF NOT EXISTS lat_route (target TEXT, t INTEGER, hops TEXT)")
        self.db.x("CREATE INDEX IF NOT EXISTS lat_route_i ON lat_route (target, t)")
        app.latency_probe = self   # diag.py calls latency_probe_start() / latency_probe_stop() around a speedtest
        self.probe_s = None
        self.route_pending = {}
        self.lock = threading.Lock()
        self.last = {}     # target id -> {t, p50, loss}
        self.streak = {}   # target id -> [bad minutes, good minutes, alerting]
        self.job = None

    # ------------------------------------------------------------ targets
    def _gateway(self):
        gws = self.app.state.get("gateways") or []
        cands = [g for g in gws if isinstance(g, dict) and (g.get("monitor") or g.get("address"))]

        def addr(g):
            for k in ("monitor", "address"):
                v = (g.get(k) or "").strip()
                if v and v != "~":
                    try:
                        return str(ipaddress.ip_address(v))
                    except ValueError:
                        pass
            return None
        cands = [g for g in cands if addr(g)]
        online = [g for g in cands if "online" in str(g.get("status_translated", "")).lower()
                  or g.get("status") in ("none", "online")]
        pick = (online or cands or [None])[0]
        return addr(pick) if pick else None

    def targets(self):
        saved = self.db.kv_get("latency_targets") or []
        if saved:
            return saved
        out = []
        gw = self._gateway()
        if gw:
            out.append({"id": "gw", "host": gw, "label": "WAN gateway"})
        out.append({"id": "cf", "host": "1.1.1.1", "label": "Cloudflare"})
        out.append({"id": "q9", "host": "9.9.9.9", "label": "Quad9"})
        return out

    # ------------------------------------------------------------ collector
    def start(self):
        self.app.every("latency", 60, self.collect, 25)
        self.app.every("latency_prune", 86400, self.prune, 600)
        self.app.every("latency_route", ROUTE_EVERY, self.route_scan, 300)

    def prune(self):
        self.db.x("DELETE FROM lat_min WHERE t < ?", (int(time.time()) - KEEP_S,))
        self.db.x("DELETE FROM lat_route WHERE t < ?", (int(time.time()) - 180 * 86400,))

    def probe(self, tg):
        rtts, sent = run_ping(tg["host"], PROBES, 0.2, 8)
        s = sorted(rtts)
        loss = round(100.0 * (1 - len(rtts) / sent), 1) if sent else 100.0
        row = [pctl(s, p) for p in (10, 25, 50, 75, 90)] + [s[-1] if s else None]
        return tg["id"], row, max(0.0, loss)

    def collect(self):
        tgs = self.targets()[:MAX_TARGETS]
        if not tgs:
            return
        t = int(time.time() // 60 * 60)
        with ThreadPoolExecutor(max_workers=len(tgs)) as ex:
            res = list(ex.map(self.probe, tgs))
        try:
            blame = self.blame(tgs, res)
        except Exception:
            blame = {}
        rows = []
        for tid, r, loss in res:
            rows.append((tid, t, *r, loss, blame.get(tid)))
        self.db.many("INSERT OR REPLACE INTO lat_min (target,t,p10,p25,p50,p75,p90,mx,loss,blame) "
                     "VALUES(?,?,?,?,?,?,?,?,?,?)", rows)
        for tg, (tid, r, loss) in zip(tgs, res):
            self.last[tid] = {"t": t, "p50": r[2], "loss": loss}
            try:
                self.judge(tg, r[2], loss)
            except Exception:
                pass

    # ------------------------------------------------------------ loss blame
    def first_public_hop(self, tid):
        r = self.db.q("SELECT hops FROM lat_route WHERE target=? ORDER BY t DESC LIMIT 1", (tid,))
        if not r:
            return None
        try:
            for a in json.loads(r[0][0]):
                if a and ipaddress.ip_address(a).is_global:
                    return a
        except ValueError:
            pass
        return None

    def blame(self, tgs, res):
        """-> {target id: 'local' | 'ISP' | 'beyond ISP' | 'target'} for targets that lost packets this minute"""
        loss = {tid: l for tid, _, l in res}
        lossy = [tg for tg in tgs if loss.get(tg["id"], 0) >= BLAME_LOSS]
        if not lossy:
            return {}
        gw = self._gateway()
        hosts = {tg["host"]: loss[tg["id"]] for tg in tgs}
        hop_of = {tg["id"]: self.first_public_hop(tg["id"]) for tg in lossy}
        need = {h for h in [gw, *hop_of.values()] if h and h not in hosts}
        if need:
            with ThreadPoolExecutor(max_workers=len(need)) as ex:
                for h, (rtts, sent) in zip(sorted(need), ex.map(lambda h: run_ping(h, BLAME_PINGS, 0.2, 4), sorted(need))):
                    hosts[h] = round(100.0 * (1 - len(rtts) / sent), 1)
        gw_bad = bool(gw) and hosts.get(gw, 0) >= BLAME_LOSS
        out = {}
        for tg in lossy:
            hop = hop_of[tg["id"]]
            if tg["host"] == gw or gw_bad:
                out[tg["id"]] = "local"
            elif hop and hop != tg["host"] and hosts.get(hop, 0) >= BLAME_LOSS:
                out[tg["id"]] = "ISP"
            elif any(o["id"] != tg["id"] and o["host"] != gw for o in lossy):
                out[tg["id"]] = "beyond ISP"
            else:
                out[tg["id"]] = "target"
        return out

    # ------------------------------------------------------------ route changes
    def route_scan(self):
        for tg in self.targets()[:MAX_TARGETS]:
            tid = tg["id"]
            hops = trace_hops(tg["host"])
            if not any(hops):
                continue
            last = self.db.q("SELECT hops FROM lat_route WHERE target=? ORDER BY t DESC LIMIT 1", (tid,))
            now = int(time.time())
            if not last:
                self.db.x("INSERT INTO lat_route VALUES(?,?,?)", (tid, now, json.dumps(hops)))
                continue
            old = json.loads(last[0][0])
            sig = route_sig(hops)
            if sig == route_sig(old):
                self.route_pending.pop(tid, None)
                continue
            if self.route_pending.get(tid) != sig:   # a change must show up in two scans in a row
                self.route_pending[tid] = sig
                continue
            self.route_pending.pop(tid, None)
            self.db.x("INSERT INTO lat_route VALUES(?,?,?)", (tid, now, json.dumps(hops)))
            lbl = tg.get("label") or tg["host"]
            self.app.alerts.raise_("route", "%s: route changed" % lbl,
                                   "%d hops now (was %d)" % (len([h for h in hops if h]), len([h for h in old if h])),
                                   level="info", ref=tid, dedup_s=3600)
            time.sleep(1)

    def routes(self, target):
        if not any(t["id"] == target for t in self.targets()):
            raise ValueError("Unknown target")
        rows = self.db.q("SELECT t, hops FROM lat_route WHERE target=? ORDER BY t DESC LIMIT 30", (target,))
        return {"target": target, "routes": [{"t": t, "hops": json.loads(h)} for t, h in rows]}

    # ------------------------------------------------------------ best time
    def besttime(self, target):
        if not any(t["id"] == target for t in self.targets()):
            raise ValueError("Unknown target")
        rows = self.db.q(
            "SELECT CAST(strftime('%w', t, 'unixepoch', 'localtime') AS INTEGER), "
            "CAST(strftime('%H', t, 'unixepoch', 'localtime') AS INTEGER), avg(p50), avg(loss), count(*) "
            "FROM lat_min WHERE target=? AND t>=? GROUP BY 1, 2", (target, int(time.time()) - KEEP_S))
        cells = [[None] * 24 for _ in range(7)]
        flat = []
        for w, h, p50, loss, n in rows:
            d = (w + 6) % 7   # Monday first
            c = {"p50": None if p50 is None else round(p50, 1), "loss": round(loss or 0, 2), "n": n}
            cells[d][h] = c
            if p50 is not None and n >= 30:
                flat.append((p50 + 10 * (loss or 0), d, h, c))
        flat.sort(key=lambda x: x[0])
        best = []
        for _, d, h, c in flat:
            if any(b["wd"] == d and abs(b["h"] - h) <= 1 for b in best):
                continue   # skip the neighbour of a slot already picked
            best.append({"wd": d, "h": h, "p50": c["p50"], "loss": c["loss"]})
            if len(best) == 3:
                break
        return {"target": target, "days": 30, "cells": cells, "best": best}

    # ------------------------------------------------------------ bufferbloat (speedtest hook)
    def latency_probe_start(self):
        """called by diag before a speedtest: ping the gateway and 1.1.1.1 every 200 ms, 5 s idle baseline first"""
        self.latency_probe_stop({})   # drop a stale session
        hosts = {"gw": self._gateway(), "cf": "1.1.1.1"}
        s = {"t0": time.time(), "procs": {}, "lines": {}, "threads": []}
        for k, h in hosts.items():
            if not h:
                continue
            try:
                p = subprocess.Popen(ping_cmd(h, int(BB_MAX_S / 0.2), 0.2, BB_MAX_S), stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True)
            except Exception:
                continue
            s["procs"][k] = p
            s["lines"][k] = []

            def rd(p=p, buf=s["lines"][k]):
                for line in p.stdout:
                    buf.append(line)
            th = threading.Thread(target=rd, daemon=True)
            th.start()
            s["threads"].append(th)
        self.probe_s = s
        time.sleep(BB_BASE_S)
        s["idle_end"] = time.time()

    def latency_probe_stop(self, phases):
        """-> dict stored with the speedtest ({} when nothing usable). phases: {'download': t, 'upload': t}"""
        s, self.probe_s = self.probe_s, None
        if not s:
            return {}
        end = time.time()
        for p in s["procs"].values():
            try:
                p.send_signal(signal.SIGINT)
            except Exception:
                pass
        for th in s["threads"]:
            th.join(3)
        for p in s["procs"].values():
            try:
                if p.poll() is None:
                    p.kill()
                p.wait(timeout=3)
            except Exception:
                pass
        try:
            return self._bb_result(s, end, phases or {})
        except Exception:
            return {}

    def _bb_result(self, s, end, ph):
        t0, idle_end = s["t0"] + 0.02, s.get("idle_end") or end
        d0, u0 = ph.get("download"), ph.get("upload")
        if d0 and u0 and d0 < u0:
            wd, wu = (d0, u0), (u0, end)
        else:   # phases unknown: the whole test counts for both
            wd = wu = (idle_end, end)
        labels = {"gw": "WAN gateway", "cf": "Cloudflare"}
        mean = lambda v: round(sum(v) / len(v), 1) if len(v) >= 5 else None
        per = {}
        for k, lines in s["lines"].items():
            smp = []
            for line in lines:
                a, b = SEQ_RE.search(line), TIME_RE.search(line)
                if a and b:
                    smp.append((t0 + int(a.group(1)) * 0.2, float(b.group(1))))
            win = lambda lo, hi: [r for t, r in smp if lo <= t < hi]
            idle = sorted(win(t0, idle_end))
            per[k] = {"label": labels[k], "idle": round(pctl(idle, 50), 1) if len(idle) >= 5 else None,
                      "down": mean(win(*wd)), "up": mean(win(*wu))}
        main = next((per[k] for k in ("cf", "gw") if k in per and per[k]["idle"] is not None
                     and (per[k]["down"] is not None or per[k]["up"] is not None)), None)
        if not main:
            return {}
        add = lambda v: None if v is None else round(max(0.0, v - main["idle"]), 1)
        ad, au = add(main["down"]), add(main["up"])
        worst = max(v for v in (ad, au) if v is not None)
        return {"bb_grade": grade(worst),
                "bufferbloat": {"grade": grade(worst), "target": main["label"], "idle": main["idle"],
                                "down": main["down"], "up": main["up"], "add_down": ad, "add_up": au,
                                "phases": bool(d0 and u0), "targets": per}}

    def bufferbloat(self):
        hist = [h for h in (self.db.kv_get("speedtests") or []) if isinstance(h, dict) and h.get("bufferbloat")]
        return {"history": [dict(h["bufferbloat"], t=h.get("t")) for h in hist[:20]]}

    def judge(self, tg, p50, loss):
        tid = tg["id"]
        med = None
        rows = self.db.q("SELECT p50 FROM lat_min WHERE target=? AND t>? AND p50 IS NOT NULL",
                         (tid, int(time.time()) - 86400))
        if len(rows) >= 120:
            med = statistics.median(r[0] for r in rows)
        why = None
        if loss >= 20:
            why = "%.0f %% packet loss" % loss
        elif med and p50 is not None and p50 > 3 * med and p50 - med > 10:
            why = "median %.1f ms, 3x the 24 h median of %.1f ms" % (p50, med)
        st = self.streak.setdefault(tid, [0, 0, False])
        if why:
            st[0] += 1
            st[1] = 0
            if st[0] >= 3:
                st[2] = True
                self.app.alerts.raise_("latency", "Latency to %s is bad" % (tg.get("label") or tg["host"]),
                                       "%s (%s): %s" % (tg.get("label") or tg["host"], tg["host"], why),
                                       level="warn", ref=tid, dedup_s=1800)
        else:
            st[1] += 1
            st[0] = 0
            if st[2] and st[1] >= 3:
                st[2] = False
                self.app.alerts.resolve("latency", tid)

    # ------------------------------------------------------------ API
    def full(self):
        out = []
        for tg in self.targets():
            l = self.last.get(tg["id"])
            st = "off"
            if l and time.time() - l["t"] < 300:
                st = "bad" if l["loss"] >= 20 else "warn" if l["loss"] >= 2 or self.streak.get(tg["id"], [0, 0, False])[2] else "ok"
            out.append({"id": tg["id"], "label": tg.get("label") or tg["host"], "host": tg["host"],
                        "p50": l["p50"] if l else None, "loss": l["loss"] if l else None, "status": st})
        return {"targets": out}

    def get(self, path, q, user):
        if path == "series":
            return self.series(q.get("target", ""), q.get("range", "24h"))
        if path == "targets":
            return {"targets": self.targets(), "custom": bool(self.db.kv_get("latency_targets"))}
        if path == "trace":
            return self.trace_status(q.get("id", ""))
        if path == "besttime":
            return self.besttime(q.get("target", ""))
        if path == "routes":
            return self.routes(q.get("target", ""))
        if path == "bufferbloat":
            return self.bufferbloat()
        return None

    def post(self, path, body, user):
        if path == "targets":
            return self.set_targets(body.get("targets"))
        if path == "trace":
            return self.trace_start(body.get("host"))
        return None

    def series(self, target, rng):
        if rng not in RANGES:
            raise ValueError("Range: 3h, 24h, 7d or 30d")
        if not any(t["id"] == target for t in self.targets()):
            raise ValueError("Unknown target")
        span, step = RANGES[rng]
        now = int(time.time())
        rows = self.db.q(
            "SELECT t/?*? AS b, avg(p10), avg(p25), avg(p50), avg(p75), avg(p90), max(mx), avg(loss), "
            "sum(loss>=100), group_concat(blame, '|') FROM lat_min WHERE target=? AND t>=? GROUP BY b ORDER BY b",
            (step, step, target, now - span))
        r1 = lambda v: None if v is None else round(v, 2)
        pts = [{"t": b, "p10": r1(a), "p25": r1(c), "p50": r1(d), "p75": r1(e), "p90": r1(f), "max": r1(g),
                "loss": round(h or 0, 1), "down": int(i or 0), "blame": self._mode(j)}
               for b, a, c, d, e, f, g, h, i, j in rows]
        return {"target": target, "range": rng, "step": step, "from": now - span, "to": now, "points": pts}

    @staticmethod
    def _mode(s):
        if not s:
            return None
        c = {}
        for b in s.split("|"):
            c[b] = c.get(b, 0) + 1
        return max(c, key=c.get)

    def set_targets(self, lst):
        if not isinstance(lst, list) or len(lst) > MAX_TARGETS:
            raise ValueError("At most %d targets" % MAX_TARGETS)
        out, seen = [], set()
        for it in lst:
            if not isinstance(it, dict):
                raise ValueError("Invalid target")
            host = check_host(it.get("host"))
            label = re.sub(r"[\x00-\x1f<>]", "", str(it.get("label") or "")).strip()[:40] or host
            tid = str(it.get("id") or "")
            if not ID_RE.match(tid) or tid in seen:
                tid = secrets.token_hex(4)
            seen.add(tid)
            out.append({"id": tid, "host": host, "label": label})
        old = {t["id"] for t in self.targets()}
        self.db.kv_set("latency_targets", out)
        for gone in old - {t["id"] for t in out}:
            self.last.pop(gone, None)
            self.streak.pop(gone, None)
            self.app.alerts.resolve("latency", gone)
        return {"targets": self.targets()}

    # ------------------------------------------------------------ path lens
    def trace_start(self, host):
        host = check_host(host)
        with self.lock:
            j = self.job
            if j and j["state"] in ("trace", "ping"):
                raise ValueError("A trace is already running")
            self.job = j = {"id": secrets.token_hex(6), "host": host, "state": "trace", "hops": [],
                            "done": 0, "total": 0, "error": None, "t": int(time.time())}
        threading.Thread(target=self._run_trace, args=(j,), daemon=True).start()
        return {"id": j["id"]}

    def trace_status(self, jid):
        with self.lock:
            j = self.job
            if not j or j["id"] != jid:
                raise ValueError("Trace not found")
            if j["state"] in ("done", "error") and time.time() - j["t"] > JOB_KEEP_S:
                self.job = None
                raise ValueError("Trace expired")
            return {k: j[k] for k in ("id", "host", "state", "hops", "done", "total", "error", "t")}

    def _run_trace(self, j):
        try:
            v6 = is_v6(j["host"])
            argv = ["traceroute6" if v6 else "traceroute", "-n", "-q", "1", "-w", "1", "-m", "20", j["host"]]
            p = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            timer = threading.Timer(60, p.kill)
            timer.start()
            try:
                for line in p.stdout:
                    m = HOP_RE.match(line)
                    if not m:
                        continue
                    rest = m.group(2).split()
                    addr = rest[0] if rest and ADDR_RE.match(rest[0]) and rest[0] != "*" else None
                    rtt = None
                    for i, w in enumerate(rest):
                        if w == "ms" and i:
                            try:
                                rtt = float(rest[i - 1])
                            except ValueError:
                                pass
                    hop = {"n": int(m.group(1)), "addr": addr, "loss": 100.0 if not addr else None,
                           "avg": rtt, "best": rtt, "worst": rtt, "jitter": None}
                    with self.lock:
                        j["hops"].append(hop)
            finally:
                timer.cancel()
                p.wait(timeout=5)
            todo = [h for h in j["hops"] if h["addr"]]
            with self.lock:
                j["state"], j["total"] = "ping", len(todo)
            if not todo and not j["hops"]:
                raise RuntimeError("traceroute returned no hops")

            def one(h):
                rtts, sent = run_ping(h["addr"], 10, 0.2, 6)
                with self.lock:
                    h["loss"] = round(100.0 * (1 - len(rtts) / sent), 1)
                    if rtts:
                        h["avg"], h["best"], h["worst"] = round(statistics.mean(rtts), 2), min(rtts), max(rtts)
                        h["jitter"] = round(statistics.pstdev(rtts), 2)
                    j["done"] += 1
            with ThreadPoolExecutor(max_workers=6) as ex:
                list(ex.map(one, todo))
            with self.lock:
                j["state"] = "done"
        except Exception as e:
            with self.lock:
                j["state"], j["error"] = "error", str(e)[:200] or "Trace failed"
        finally:
            j["t"] = int(time.time())
