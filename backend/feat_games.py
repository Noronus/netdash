"""Game session detector with match report cards (read-only: it never changes the network).

Detection (every 3 s): `pfctl -ss -v` is parsed for UDP states of the watched devices towards public IPs. Per-state
packet counters are diffed between polls. A flow counts as "gaming traffic" while it moves more than 20 pkt/s in each
direction with an average packet below 400 bytes. After 30 s of that a session starts; it ends after 60 s without.
UDP to the ignore-port list (DNS, NTP, QUIC, voice chat ...) is skipped.

Quality: while a session runs, the server (or, when it drops ICMP, the last answering traceroute hop) is pinged every
2 s from one thread. At the end a report with latency stats and an A-F grade is stored (500 sessions kept).

Grade (absolute, first row whose three limits are all met; lower is better):
    A  p95 < 40 ms   loss < 0.5 %  jitter < 8 ms
    B  p95 < 70 ms   loss < 1 %    jitter < 15 ms
    C  p95 < 110 ms  loss < 2.5 %  jitter < 30 ms
    D  p95 < 180 ms  loss < 5 %    jitter < 60 ms
    F  anything worse
Relative: with at least 3 earlier sessions of the same game, a p95 above 1.5x their median p95 (and at least 15 ms
above it) drops the grade by one letter. A faster-than-usual match is not promoted.
"""
import collections
import ipaddress
import json
import re
import socket
import subprocess
import sys
import threading
import time

TICK = 3
PING_EVERY = 2
MIN_RATE = 20             # packets per second, each way
MAX_AVG_PKT = 400         # bytes
MIN_RUN = 30              # seconds of sustained traffic before a session starts
RUN_GAP = 10              # a pause up to this long does not break a run
END_AFTER = 60            # seconds without gaming traffic that end a session
KEEP = 500
MAX_SAMPLES = 6000        # live RTT samples per session (about 3 h)
SERIES_POINTS = 600
DEFAULT_IGNORE = ["53", "123", "443", "500", "1900", "3478-3481", "4500", "5060-5061", "5353", "5004",
                  "19294-19344", "50000-50100", "51820"]
GAMING_ICONS = {"desktop", "laptop", "game", "vr"}
GAMING_NAME = re.compile(r"playstation|ps[45]\b|xbox|nintendo|switch|steam ?deck|gaming|\bpc\b|desktop", re.I)
SOURCE_RANGE = (26900, 27100)
MAC_RE = re.compile(r"^[0-9a-f]{2}(:[0-9a-f]{2}){5}$")

# well-known server ports, (low, high, name). The narrowest matching range wins.
PORT_GAMES = [
    (3074, 3074, "Call of Duty / Xbox Live"), (3075, 3076, "Xbox Live"), (3724, 3724, "World of Warcraft"),
    (1119, 1119, "Battle.net"), (6112, 6119, "Battle.net"), (5222, 5222, "League of Legends"),
    (5795, 5795, "League of Legends"), (5000, 5500, "League of Legends"), (27015, 27050, "Steam / Source game"),
    (27000, 27031, "Steam game"), (26900, 27014, "Steam / Source game"), (7000, 8000, "Valorant / Riot"),
    (8000, 9000, "Rocket League / Riot"), (9000, 9100, "Fortnite"), (9101, 9999, "Online game"),
    (3659, 3659, "EA game"), (37000, 40000, "Apex Legends"), (30000, 30100, "Online game"),
    (25565, 25575, "Minecraft"), (7777, 7788, "Unreal-based game"), (4380, 4380, "Steam"),
    (14000, 14100, "Online game"), (12000, 12100, "Online game"),
]
PTR_GAMES = [  # substring of the reverse DNS name -> game
    ("riotgames", "Riot game"), ("valve", "Steam / Source game"), ("steam", "Steam / Source game"),
    ("blizzard", "Blizzard game"), ("battle.net", "Blizzard game"), ("epicgames", "Epic game"),
    ("ubisoft", "Ubisoft game"), ("ubi.com", "Ubisoft game"), ("activision", "Call of Duty"),
    ("ea.com", "EA game"), ("xboxlive", "Xbox Live"), ("playstation", "PlayStation Network"),
]

ENDPOINT = re.compile(r"(\d+\.\d+\.\d+\.\d+):(\d+)|([0-9a-fA-F:]+:[0-9a-fA-F:]*)\[(\d+)\]")
PKTS = re.compile(r"(\d+):(\d+) pkts, (\d+):(\d+) bytes")
RTT = re.compile(r"time[=<]([\d.]+)\s*ms")
GRADES = ["A", "B", "C", "D", "F"]
LIMITS = [("A", 40, 0.5, 8), ("B", 70, 1, 15), ("C", 110, 2.5, 30), ("D", 180, 5, 60)]


# ---------------------------------------------------------------- helpers
def parse_ports(items):
    """['53', '3478-3481'] -> [(53, 53), (3478, 3481)]; ValueError for nonsense"""
    out = []
    for it in items or []:
        s = str(it).strip()
        if not s:
            continue
        m = re.fullmatch(r"(\d{1,5})(?:\s*-\s*(\d{1,5}))?", s)
        if not m:
            raise ValueError("invalid port or range: %s" % s[:20])
        lo = int(m.group(1))
        hi = int(m.group(2) or lo)
        if not (1 <= lo <= hi <= 65535):
            raise ValueError("port out of range: %s" % s)
        out.append((lo, hi))
    return out


def port_name(port):
    best = None
    for lo, hi, name in PORT_GAMES:
        if lo <= port <= hi and (best is None or hi - lo < best[0]):
            best = (hi - lo, name)
    return best[1] if best else None


def name_key(ip, port):
    """remembered game names are per server /24 (v6: /48) and port"""
    try:
        a = ipaddress.ip_address(ip)
        net = ipaddress.ip_network("%s/%d" % (ip, 24 if a.version == 4 else 48), strict=False)
        return "%s:%d" % (net, port)
    except ValueError:
        return "%s:%d" % (ip, port)


def _ends(side):
    out = []
    for m in ENDPOINT.finditer(side):
        if m.group(1):
            out.append((m.group(1), int(m.group(2))))
        else:
            out.append((m.group(3), int(m.group(4))))
    return out


def parse_udp_states(text, ip2mac):
    """pfctl -ss -v output -> list of dicts for UDP states with one endpoint among the known device IPs.

    Format (FreeBSD):
      all udp 203.0.113.9:51000 (192.168.1.5:51000) -> 198.51.100.7:27015       MULTIPLE:MULTIPLE
         age 00:01:02, expires in 00:00:30, 120:130 pkts, 12345:23456 bytes, rule 5
    '<-' lines list the responder first. pkts/bytes are initiator:responder.
    """
    out = []
    cur = None
    for line in text.splitlines():
        if not line.startswith(" "):
            cur = None
            if " udp " not in line:
                continue
            p = line.split(None, 2)
            if len(p) < 3 or p[1] != "udp":
                continue
            rest = p[2]
            if " <- " in rest:
                resp_s, init_s = rest.split(" <- ", 1)
            elif " -> " in rest:
                init_s, resp_s = rest.split(" -> ", 1)
            else:
                continue
            ie, re_ = _ends(init_s), _ends(resp_s)
            if not ie or not re_:
                continue
            dev = None
            for side, ends in (("i", ie), ("r", re_)):
                for ip, port in ends:
                    if ip in ip2mac:
                        dev = (side, ip, port)
                        break
                if dev:
                    break
            if not dev:
                continue
            other = re_ if dev[0] == "i" else ie
            cur = {"mac": ip2mac[dev[1]], "dev_ip": dev[1], "dev_port": dev[2], "dev_init": dev[0] == "i",
                   "srv_ip": other[0][0], "srv_port": other[0][1]}
            continue
        if cur is None:
            continue
        m = PKTS.search(line)
        if m:
            a, b, c, d = (int(x) for x in m.groups())
            if cur["dev_init"]:
                cur.update(pu=a, pd=b, bu=c, bd=d)
            else:
                cur.update(pu=b, pd=a, bu=d, bd=c)
            out.append(cur)
            cur = None
    return out


def parse_a2s_info(data):
    """A2S_INFO response (0x49) -> {'name','map','folder','game'} or None"""
    if len(data) < 7 or data[:4] != b"\xff\xff\xff\xff" or data[4] != 0x49:
        return None
    pos = 6
    vals = []
    for _ in range(4):
        end = data.find(b"\x00", pos)
        if end < 0:
            return None
        vals.append(data[pos:end].decode("utf-8", "replace"))
        pos = end + 1
    return dict(zip(("name", "map", "folder", "game"), vals))


def a2s_query(ip, port, timeout=1.0):
    """Valve Source query with the challenge handshake; None when the server does not answer"""
    fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
    req = b"\xff\xff\xff\xffTSource Engine Query\x00"
    s = socket.socket(fam, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    try:
        s.sendto(req, (ip, port))
        data, _ = s.recvfrom(1400)
        if len(data) >= 9 and data[4] == 0x41:        # challenge: send the query again with it appended
            s.sendto(req + data[5:9], (ip, port))
            data, _ = s.recvfrom(1400)
        return parse_a2s_info(data)
    except (OSError, socket.timeout):
        return None
    finally:
        s.close()


def pct_of(vals, p):
    if not vals:
        return None
    s = sorted(vals)
    return s[min(len(s) - 1, max(0, int(round(p * len(s) + 0.5)) - 1))]


def rtt_stats(samples):
    """samples: list of rtt ms or None (lost) -> stats dict + spike indexes"""
    ok = [x for x in samples if x is not None]
    sent = len(samples)
    st = {"sent": sent, "ok": len(ok), "loss": round(100.0 * (sent - len(ok)) / sent, 2) if sent else 0.0,
          "avg": None, "p50": None, "p95": None, "min": None, "max": None, "jitter": None}
    spikes = []
    if ok:
        med = pct_of(ok, 0.5)
        st.update(avg=round(sum(ok) / len(ok), 1), p50=round(med, 1), p95=round(pct_of(ok, 0.95), 1),
                  min=round(min(ok), 1), max=round(max(ok), 1))
        if len(ok) > 1:
            st["jitter"] = round(sum(abs(a - b) for a, b in zip(ok, ok[1:])) / (len(ok) - 1), 1)
        else:
            st["jitter"] = 0.0
        thr = max(2 * med, med + 10)         # more than 2x the median, and not just noise on a tiny ping
        spikes = [i for i, x in enumerate(samples) if x is not None and x > thr]
    return st, spikes


def abs_grade(p95, loss, jitter):
    for g, lp, ll, lj in LIMITS:
        if p95 < lp and loss < ll and (jitter or 0) < lj:
            return g
    return "F"


def grade_session(st, baseline):
    """-> (grade or None, note)"""
    if st.get("p95") is None:
        return None, "No ping replies, so no grade"
    g = abs_grade(st["p95"], st["loss"], st["jitter"])
    note = "Absolute grade %s" % g
    if baseline and baseline.get("n", 0) >= 3 and baseline.get("p95"):
        b = baseline["p95"]
        if st["p95"] > 1.5 * b and st["p95"] - b >= 15 and g != "F":
            g = GRADES[GRADES.index(g) + 1]
            note += ", one letter down: p95 is %.0f ms against %.0f ms in your last %d matches" % (st["p95"], b, baseline["n"])
    return g, note


def downsample(series, n=SERIES_POINTS):
    """series: [[t_offset, rtt|None]]; keep the worst value per bucket so spikes and loss survive"""
    if len(series) <= n:
        return series
    step = len(series) / n
    out = []
    for i in range(n):
        chunk = series[int(i * step):int((i + 1) * step)]
        if not chunk:
            continue
        lost = [c for c in chunk if c[1] is None]
        vals = [c for c in chunk if c[1] is not None]
        out.append(lost[0] if lost and not vals else max(vals, key=lambda c: c[1]) if vals else chunk[0])
    return out


def _ping_cmd(ip):
    if sys.platform.startswith("linux"):
        return ["ping", "-n", "-c", "1", "-W", "1", ip]
    return ["ping", "-n", "-c", "1", "-t", "1", ip]       # FreeBSD: -t is the total timeout in seconds


def ping_once(ip):
    try:
        r = subprocess.run(_ping_cmd(ip), capture_output=True, text=True, timeout=3)
    except Exception:
        return None
    m = RTT.search(r.stdout)
    return float(m.group(1)) if m and r.returncode == 0 else None


def trace_last_hop(ip, server_ip):
    """traceroute -n -q 1 -w 1 -m 15: last answering hop that is not the server itself"""
    try:
        out = subprocess.run(["traceroute", "-n", "-q", "1", "-w", "1", "-m", "15", ip],
                             capture_output=True, text=True, timeout=40).stdout
    except Exception:
        return None
    last = None
    for line in out.splitlines():
        m = re.match(r"\s*\d+\s+(\S+)\s+[\d.]+\s*ms", line)
        if m and m.group(1) != server_ip:
            try:
                ipaddress.ip_address(m.group(1))
                last = m.group(1)
            except ValueError:
                pass
    return last


# ---------------------------------------------------------------- feature
class Feature:
    name = "games"

    def __init__(self, app):
        self.app = app
        self.db = app.db
        self.db.x("""CREATE TABLE IF NOT EXISTS games_session (
                        id INTEGER PRIMARY KEY AUTOINCREMENT, start INTEGER, game TEXT, mac TEXT, grade TEXT,
                        summary TEXT, detail TEXT)""")
        self.db.x("CREATE INDEX IF NOT EXISTS games_session_game ON games_session(game, id)")
        self.lock = threading.RLock()
        self.live = {}            # (mac, srv_ip, srv_port) -> session dict
        self.cand = {}            # same key -> run in progress {'start','last','pu','pd','bu','bd'}
        self.prev = {}            # (dev_ip, dev_port, srv_ip, srv_port) -> (pu, pd, bu, bd)
        self.prev_t = None
        self.seq = 0
        self.err = None
        self.names = {}           # mac -> (t, name, icon, auto) cache for device picker
        self.names_t = 0
        self.last = None
        r = self.db.q("SELECT id, game, grade FROM games_session ORDER BY id DESC LIMIT 1")
        if r:
            self.last = {"id": r[0][0], "game": r[0][1], "grade": r[0][2]}

    def start(self):
        self.app.every("games", TICK, self.tick, 15)
        self.app.every("games_ping", PING_EVERY, self.ping_tick, 20)

    # ---- settings
    def _watched(self):
        picked = self.db.kv_get("games_devices", []) or []
        if picked:
            return set(picked)
        self._refresh_devices()
        return {m for m, (_, _, _, auto) in self.names.items() if auto}

    def _refresh_devices(self):
        if time.time() - self.names_t < 60:
            return
        self.names_t = time.time()
        try:
            devs = self.app.build_devices() or []
        except Exception:
            return
        import icons
        out = {}
        for d in devs:
            icon = d.get("icon")
            if not icon:
                try:
                    icon = icons.guess(d)
                except Exception:
                    icon = "unknown"
            name = d.get("name") or d.get("hostname") or d["mac"]
            auto = icon in GAMING_ICONS or bool(GAMING_NAME.search(name or ""))
            out[d["mac"]] = (0, name, icon, auto)
        self.names = out

    def _ignore(self):
        items = self.db.kv_get("games_ignore")
        return parse_ports(DEFAULT_IGNORE if items is None else items)

    def _settings(self):
        self._refresh_devices()
        picked = self.db.kv_get("games_devices", []) or []
        ign = self.db.kv_get("games_ignore")
        return {"devices": picked, "ignore_ports": DEFAULT_IGNORE if ign is None else ign,
                "default_ignore": DEFAULT_IGNORE,
                "candidates": [{"mac": m, "name": v[1], "icon": v[2], "auto": v[3]}
                               for m, v in sorted(self.names.items(), key=lambda kv: (not kv[1][3], str(kv[1][1]).lower()))]}

    def _dev_name(self, mac):
        v = self.names.get(mac)
        return v[1] if v else mac

    # ---- detection
    def tick(self):
        watched = self._watched()
        if not watched:
            self.prev = {}
            return
        d = self.app.devices
        with d.lock:
            ip2mac = {ip: m for ip, m in d.ip2mac.items() if m in watched}
        if not ip2mac:
            return
        try:
            out = subprocess.run(["pfctl", "-ss", "-v"], capture_output=True, text=True, timeout=15).stdout
        except FileNotFoundError:
            self.err = "pfctl not available"
            return
        self.err = None
        t = time.time()
        dt = (t - self.prev_t) if self.prev_t else None
        ignore = self._ignore()
        cur, agg = {}, {}
        for s in parse_udp_states(out, ip2mac):
            try:
                if not ipaddress.ip_address(s["srv_ip"]).is_global:
                    continue
            except ValueError:
                continue
            if any(lo <= s["srv_port"] <= hi for lo, hi in ignore):
                continue
            sk = (s["dev_ip"], s["dev_port"], s["srv_ip"], s["srv_port"])
            c = (s["pu"], s["pd"], s["bu"], s["bd"])
            cur[sk] = c
            p = self.prev.get(sk)
            if p is None or dt is None:
                continue
            delta = [a - b for a, b in zip(c, p)]
            if min(delta) < 0:
                continue
            a = agg.setdefault((s["mac"], s["dev_ip"], s["srv_ip"], s["srv_port"]), [0, 0, 0, 0])
            for i in range(4):
                a[i] += delta[i]
        self.prev, self.prev_t = cur, t
        if dt is None or dt <= 0:
            return
        with self.lock:
            for key, (pu, pd, bu, bd) in agg.items():
                mac, dev_ip, srv_ip, port = key
                k = (mac, srv_ip, port)
                sess = self.live.get(k)
                if sess:
                    sess["pu"] += pu
                    sess["pd"] += pd
                    sess["bu"] += bu
                    sess["bd"] += bd
                active = (pu / dt > MIN_RATE and pd / dt > MIN_RATE and pu + pd > 0
                          and (bu + bd) / (pu + pd) < MAX_AVG_PKT)
                if not active:
                    continue
                if sess:
                    sess["last"] = t
                    continue
                c = self.cand.get(k)
                if c is None or t - c["last"] > RUN_GAP:
                    c = self.cand[k] = {"start": t - dt, "last": t, "pu": 0, "pd": 0, "bu": 0, "bd": 0, "dev_ip": dev_ip}
                c["last"] = t
                for n, v in zip(("pu", "pd", "bu", "bd"), (pu, pd, bu, bd)):
                    c[n] += v
                if t - c["start"] >= MIN_RUN:
                    self._begin(k, c, dev_ip)
            for k in [k for k, c in self.cand.items() if t - c["last"] > RUN_GAP]:
                del self.cand[k]
            for k, sess in list(self.live.items()):
                if t - sess["last"] >= END_AFTER:
                    del self.live[k]
                    threading.Thread(target=self._finish, args=(sess,), daemon=True).start()

    def _begin(self, k, c, dev_ip):
        mac, srv_ip, port = k
        self.cand.pop(k, None)
        self.seq += 1
        names = self.db.kv_get("games_names", {}) or {}
        nk = name_key(srv_ip, port)
        user = names.get(nk)
        game = user or port_name(port) or "UDP game (port %d)" % port
        s = {"lid": "live:%d" % self.seq, "mac": mac, "dev_ip": dev_ip, "srv_ip": srv_ip, "port": port,
             "start": c["start"], "last": c["last"], "pu": c["pu"], "pd": c["pd"], "bu": c["bu"], "bd": c["bd"],
             "game": game, "game_src": "user" if user else ("port" if port_name(port) else "fallback"),
             "nkey": nk, "host": None, "server_name": None,
             "target": {"kind": "server", "ip": srv_ip}, "samples": collections.deque(maxlen=MAX_SAMPLES),
             "sent": 0, "ok": 0, "trace_done": False, "hop": None}
        self.live[k] = s
        threading.Thread(target=self._identify, args=(s,), daemon=True).start()

    # ---- game name + traceroute, once per session
    def _identify(self, s):
        ip, port = s["srv_ip"], s["port"]
        info = None
        if SOURCE_RANGE[0] <= port <= SOURCE_RANGE[1]:
            for p in dict.fromkeys([port, port + 1, 27015]):
                info = a2s_query(ip, p)
                if info:
                    break
        try:
            host = socket.gethostbyaddr(ip)[0]
        except (OSError, socket.herror, socket.gaierror):
            host = None
        s["host"] = host
        if info:
            s["server_name"] = info["name"][:80]
        if s["game_src"] != "user":
            if info and (info["game"] or info["folder"]):
                s["game"], s["game_src"] = (info["game"] or info["folder"])[:60], "a2s"
            elif host and s["game_src"] == "fallback":
                for sub, nm in PTR_GAMES:
                    if sub in host.lower():
                        s["game"], s["game_src"] = nm, "ptr"
                        break
        hop = trace_last_hop(ip, ip)
        with self.lock:
            s["hop"] = hop
            s["trace_done"] = True

    # ---- ping (one thread for all sessions)
    def ping_tick(self):
        with self.lock:
            sessions = list(self.live.values())
        for s in sessions:
            target = s["target"]["ip"]
            r = ping_once(target)
            with self.lock:
                if s["target"]["ip"] != target:
                    continue
                s["sent"] += 1
                if r is not None:
                    s["ok"] += 1
                s["samples"].append((time.time(), r))
                # the server drops ICMP: fall back to the last traceroute hop that answers
                if (s["target"]["kind"] == "server" and s["ok"] == 0 and s["sent"] >= 4
                        and s["trace_done"] and s["hop"]):
                    s["target"] = {"kind": "hop", "ip": s["hop"]}
                    s["samples"].clear()
                    s["sent"] = s["ok"] = 0

    # ---- reports
    def _finish(self, s):
        series = [[round(t - s["start"], 1), (round(r, 1) if r is not None else None)] for t, r in s["samples"]]
        rtts = [r for _, r in series]
        st, spike_idx = rtt_stats(rtts)
        spikes = sorted(({"t": series[i][0], "rtt": series[i][1]} for i in spike_idx),
                        key=lambda x: -x["rtt"])[:100]
        spikes.sort(key=lambda x: x["t"])
        base = self._baseline(s["game"])
        grade, note = grade_session(st, base)
        end = s["last"]
        summary = {"game": s["game"], "game_src": s["game_src"], "mac": s["mac"], "server_ip": s["srv_ip"],
                   "port": s["port"], "host": s["host"], "server_name": s["server_name"], "start": int(s["start"]),
                   "end": int(end), "duration": int(end - s["start"]), "bytes_up": s["bu"], "bytes_down": s["bd"],
                   "pkts_up": s["pu"], "pkts_down": s["pd"], "target": s["target"], "stats": st,
                   "spike_count": len(spike_idx), "grade": grade, "grade_note": note, "baseline": base,
                   "nkey": s["nkey"]}
        detail = {"series": downsample(series), "spikes": spikes}
        self.db.x("INSERT INTO games_session(start, game, mac, grade, summary, detail) VALUES(?,?,?,?,?,?)",
                  (int(s["start"]), s["game"], s["mac"], grade, json.dumps(summary), json.dumps(detail)))
        sid = self.db.q("SELECT max(id) FROM games_session")[0][0]
        self.db.x("DELETE FROM games_session WHERE id NOT IN (SELECT id FROM games_session ORDER BY id DESC LIMIT ?)",
                  (KEEP,))
        self.last = {"id": sid, "game": s["game"], "grade": grade}
        self.app.alerts.raise_("game", "%s match ended: grade %s" % (s["game"], grade or "n/a"),
                               "%s, p95 %s ms, loss %s %%, jitter %s ms" % (
                                   self._fmt_dur(summary["duration"]), st["p95"], st["loss"], st["jitter"]),
                               level="info", ref="game:%d" % sid, dedup_s=86400)

    @staticmethod
    def _fmt_dur(sec):
        return "%d min" % round(sec / 60) if sec >= 60 else "%d s" % sec

    def _baseline(self, game, before_id=None, n=10):
        rows = self._recent(game, before_id, n)
        p95s = [r["stats"]["p95"] for r in rows if r["stats"].get("p95") is not None]
        if not p95s:
            return {"n": 0}
        loss = [r["stats"]["loss"] for r in rows]
        jit = [r["stats"]["jitter"] for r in rows if r["stats"].get("jitter") is not None]
        return {"n": len(p95s), "p95": round(pct_of(p95s, 0.5), 1), "loss": round(pct_of(loss, 0.5), 2),
                "jitter": round(pct_of(jit, 0.5), 1) if jit else None}

    def _recent(self, game, before_id=None, n=10):
        rows = self.db.q("SELECT id, summary FROM games_session WHERE game=? AND id<? ORDER BY id DESC LIMIT ?",
                         (game, before_id or 1 << 60, n))
        out = []
        for i, sm in rows:
            d = json.loads(sm)
            d["id"] = i
            out.append(d)
        return out

    # ---- views
    def _live_view(self):
        with self.lock:
            sessions = list(self.live.values())
            out = []
            for s in sessions:
                samples = list(s["samples"])
                rtts = [r for _, r in samples]
                st, _ = rtt_stats(rtts[-300:]) if rtts else ({}, [])
                tail = [None if r is None else round(r, 1) for r in rtts[-90:]]
                last_ok = next((r for r in reversed(rtts) if r is not None), None) if rtts and rtts[-1] is not None else None
                out.append({"id": s["lid"], "mac": s["mac"], "device": self._dev_name(s["mac"]), "game": s["game"],
                            "game_src": s["game_src"], "server_ip": s["srv_ip"], "port": s["port"], "host": s["host"],
                            "server_name": s["server_name"], "since": int(s["start"]), "target": s["target"],
                            "tracing": not s["trace_done"], "rtt": None if last_ok is None else round(last_ok, 1),
                            "series": tail, "avg": st.get("avg"), "p95": st.get("p95"), "jitter": st.get("jitter"),
                            "loss": st.get("loss", 0.0), "bytes_up": s["bu"], "bytes_down": s["bd"],
                            "pkts_up": s["pu"], "pkts_down": s["pd"], "nkey": s["nkey"]})
        return out

    def full(self):
        with self.lock:
            live = []
            for s in self.live.values():
                r = s["samples"][-1][1] if s["samples"] else None
                live.append({"mac": s["mac"], "game": s["game"], "since": int(s["start"]),
                             "rtt": None if r is None else round(r, 1)})
        return {"live": live, "last": self.last}

    def get(self, path, query, user):
        if path == "live":
            return {"live": self._live_view(), "error": self.err}
        if path == "sessions":
            try:
                limit = max(1, min(500, int(query.get("limit", 50))))
            except ValueError:
                raise ValueError("invalid limit")
            self._refresh_devices()
            rows = self.db.q("SELECT id, summary FROM games_session ORDER BY id DESC LIMIT ?", (limit,))
            out = []
            for i, sm in rows:
                d = json.loads(sm)
                st = d["stats"]
                out.append({"id": i, "game": d["game"], "mac": d["mac"], "device": self._dev_name(d["mac"]),
                            "server_ip": d["server_ip"], "port": d["port"], "start": d["start"],
                            "duration": d["duration"], "grade": d["grade"], "avg": st["avg"], "p95": st["p95"],
                            "jitter": st["jitter"], "loss": st["loss"], "bytes_up": d["bytes_up"],
                            "bytes_down": d["bytes_down"]})
            return {"sessions": out}
        if path == "session":
            try:
                sid = int(query.get("id", ""))
            except ValueError:
                raise ValueError("invalid id")
            r = self.db.q("SELECT summary, detail FROM games_session WHERE id=?", (sid,))
            if not r:
                raise ValueError("session not found")
            d = json.loads(r[0][0])
            d["id"] = sid
            d["device"] = self._dev_name(d["mac"])
            d.update(json.loads(r[0][1]))
            prev = self._recent(d["game"], sid, 10)
            d["history"] = [{"id": p["id"], "start": p["start"], "grade": p["grade"], "avg": p["stats"]["avg"],
                             "p95": p["stats"]["p95"], "jitter": p["stats"]["jitter"], "loss": p["stats"]["loss"]}
                            for p in prev]
            d["baseline"] = self._baseline(d["game"], sid)
            return d
        if path == "settings":
            return self._settings()
        raise ValueError("unknown path")

    def post(self, path, body, user):
        if path == "rename":
            game = str(body.get("game") or "").strip()[:60]
            if not game:
                raise ValueError("game name is empty")
            sid = body.get("id")
            if isinstance(sid, str) and sid.startswith("live:"):
                with self.lock:
                    s = next((x for x in self.live.values() if x["lid"] == sid), None)
                    if not s:
                        raise ValueError("session is over, rename it from the list")
                    s["game"], s["game_src"] = game, "user"
                    nk = s["nkey"]
            else:
                try:
                    sid = int(sid)
                except (TypeError, ValueError):
                    raise ValueError("invalid id")
                r = self.db.q("SELECT summary FROM games_session WHERE id=?", (sid,))
                if not r:
                    raise ValueError("session not found")
                d = json.loads(r[0][0])
                nk = d.get("nkey") or name_key(d["server_ip"], d["port"])
                d["game"], d["game_src"] = game, "user"
                self.db.x("UPDATE games_session SET game=?, summary=? WHERE id=?", (game, json.dumps(d), sid))
                if self.last and self.last["id"] == sid:
                    self.last["game"] = game
            names = self.db.kv_get("games_names", {}) or {}
            names.pop(nk, None)
            names[nk] = game
            while len(names) > 300:
                names.pop(next(iter(names)))
            self.db.kv_set("games_names", names)
            return {"ok": True, "game": game}
        if path == "settings":
            devs = []
            for m in body.get("devices") or []:
                m = str(m).strip().lower().replace("-", ":")
                if not MAC_RE.match(m):
                    raise ValueError("invalid MAC address")
                if m not in devs:
                    devs.append(m)
            ports = [str(p).strip() for p in (body.get("ignore_ports") or []) if str(p).strip()]
            parse_ports(ports)
            self.db.kv_set("games_devices", devs)
            self.db.kv_set("games_ignore", ports)
            self.prev, self.prev_t = {}, None
            return self._settings()
        raise ValueError("unknown path")
