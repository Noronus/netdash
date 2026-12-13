"""Disk I/O of the firewall itself: read/write rates per disk, latency, the processes and ZFS datasets
behind them, and SSD wear from the NVMe health log.

Sources (FreeBSD, no extra packages):
  * `iostat -x -d -w 10` runs as a child process; every block is the average of the last 10 s per disk
    (r/s, w/s, kr/s, kw/s, ms/r, ms/w, %b).
  * `ps -axo pid,inblk,oublk,...`: block reads/writes per process since it started (getrusage); the
    difference between two samples is what the process did in between. These are I/O operations, not
    bytes: FreeBSD has no per-process byte counter.
  * `sysctl kstat.zfs.<pool>.dataset`: bytes read/written per ZFS dataset (logical, before mirror/COW).
  * `nvmecontrol logpage -p 2`: wear (percentage used), data units written, critical warning, temperature.

Storage: one row per disk per minute (table diskio), the five busiest processes per minute (diskproc),
datasets per minute (diskds), one wear sample per disk per day (diskwear). Minute rows are kept 14 days
and folded into hour rows (same tables, res=3600) that are kept 400 days. That costs a few KB per minute,
nothing next to what it measures.
"""
import collections
import os
import re
import subprocess
import threading
import time

from local import run

STEP = 10                 # iostat interval and process sample interval (s)
LIVE = 360                # 10 s points kept in memory -> 1 h
MINUTE_KEEP = 14 * 86400
HOUR_KEEP = 400 * 86400
TOP_PROCS = 5
INTERP = re.compile(r"^(python[\d.]*|php[\d.]*|php-cgi|perl[\d.]*|sh|bash|ruby[\d.]*|node|lua[\d.]*)$")


def proc_name(comm, args):
    """a readable name: interpreters are named after their script (flowd_aggregate.py, not python3.13)"""
    comm = comm.strip()
    if INTERP.match(comm) or comm.startswith("python"):
        for a in args.split()[1:]:
            if a.startswith("-"):
                continue
            if "/" in a or "." in a:
                return os.path.basename(a)
            break
    return comm


class Feature:
    name = "diskio"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.live = collections.deque(maxlen=LIVE)   # (t, {dev: {...}}, [(name, rops, wops)])
        self.disks = {}                              # dev -> {"model", "serial", ...}
        self.wear = {}                               # dev -> health log
        self.prev_ps = None                          # pid -> (name, inblk, oublk)
        self.proc_acc = collections.Counter()        # name -> write ops in the running minute
        self.proc_acc_r = collections.Counter()      # name -> read ops
        self.dev_acc = {}                            # dev -> [rbytes, wbytes, rops, wops, ms_w_sum, n, busy_sum]
        self.prev_ds = None
        self.minute = int(time.time() // 60 * 60)
        self.pool = None
        db = app.db
        db.x("""CREATE TABLE IF NOT EXISTS diskio (t INTEGER, res INTEGER, dev TEXT, rb INTEGER, wb INTEGER,
                    rops INTEGER, wops INTEGER, msw REAL, busy REAL)""")
        db.x("CREATE INDEX IF NOT EXISTS diskio_t ON diskio(res, t)")
        db.x("CREATE TABLE IF NOT EXISTS diskproc (t INTEGER, res INTEGER, name TEXT, rops INTEGER, wops INTEGER)")
        db.x("CREATE INDEX IF NOT EXISTS diskproc_t ON diskproc(res, t)")
        db.x("CREATE TABLE IF NOT EXISTS diskds (t INTEGER, res INTEGER, ds TEXT, rb INTEGER, wb INTEGER)")
        db.x("CREATE INDEX IF NOT EXISTS diskds_t ON diskds(res, t)")
        db.x("""CREATE TABLE IF NOT EXISTS diskwear (day INTEGER, serial TEXT, model TEXT, written INTEGER,
                    pct INTEGER, hours INTEGER, warn INTEGER, PRIMARY KEY(day, serial))""")

    # ------------------------------------------------------------------ collectors
    def start(self):
        if not os.path.exists("/sbin/sysctl") or not os.path.exists("/usr/sbin/iostat"):
            return   # not on FreeBSD (dev box)
        self._scan_disks()
        threading.Thread(target=self._iostat_loop, name="diskio-iostat", daemon=True).start()
        self.app.every("diskio-wear", 600, self._wear, 5)
        self.app.every("diskio-fold", 3600, self._fold, 120)

    def _scan_disks(self):
        disks = {}
        cur = None
        for line in run(["geom", "disk", "list"]).splitlines():
            line = line.strip()
            if line.startswith("Geom name:"):
                cur = line.split(":", 1)[1].strip()
                disks[cur] = {"dev": cur}
            elif cur and ":" in line:
                k, v = [s.strip() for s in line.split(":", 1)]
                if k == "descr":
                    disks[cur]["model"] = v
                elif k == "ident":
                    disks[cur]["serial"] = v
                elif k == "Mediasize":
                    disks[cur]["size"] = int(v.split()[0])
        # nvmeX <-> ndaY by serial number
        for line in run(["nvmecontrol", "devlist"]).splitlines():
            m = re.match(r"\s*(nvme\d+):", line)
            if not m:
                continue
            ctl = m.group(1)
            ser = re.search(r"Serial Number:\s*(\S+)", run(["nvmecontrol", "identify", ctl]))
            for d in disks.values():
                if ser and d.get("serial") == ser.group(1):
                    d["ctl"] = ctl
        # which ZFS pool and vdev a disk belongs to
        try:
            st = run(["zpool", "status", "-P"])
            pool = None
            for line in st.splitlines():
                m = re.match(r"\s*pool:\s*(\S+)", line)
                if m:
                    pool = m.group(1)
                    self.pool = self.pool or pool
                for dev in disks:
                    if re.search(r"/dev/%sp?\d*\s" % re.escape(dev), line + " ") and pool:
                        disks[dev]["pool"] = pool
            labels = run(["glabel", "status", "-s"])
            for line in labels.splitlines():
                p = line.split()
                if len(p) >= 3 and p[0].startswith("gpt/"):
                    dev = re.sub(r"p\d+$", "", p[2])
                    if dev in disks and re.search(r"\b%s\b" % re.escape(p[0]), st):
                        disks[dev]["pool"] = self.pool
        except Exception:
            pass
        with self.lock:
            self.disks = disks

    def _iostat_loop(self):
        while True:
            try:
                devs = list(self.disks) or None
                cmd = ["iostat", "-x", "-d", "-w", str(STEP)] + (devs or [])
                p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
                block, cols, first = {}, None, True
                for line in p.stdout:
                    f = line.split()
                    if not f:
                        continue
                    if f[0] == "device":
                        if block and not first:
                            self._sample(block)
                        if block:
                            first = False
                        block, cols = {}, f
                        continue
                    if cols and len(f) == len(cols) and f[0] in self.disks:
                        try:
                            block[f[0]] = dict(zip(cols[1:], map(float, f[1:])))
                        except ValueError:
                            pass
                p.wait()
            except Exception as e:
                self.app.state.fail("diskio", "%s: %s" % (type(e).__name__, e))
            time.sleep(STEP)

    def _ps(self):
        out = {}
        for line in run(["ps", "-axww", "-o", "pid=", "-o", "inblk=", "-o", "oublk=", "-o", "comm=", "-o", "args="]).splitlines():
            p = line.split(None, 4)
            if len(p) < 4:
                continue
            try:
                out[int(p[0])] = (proc_name(p[3], p[4] if len(p) > 4 else ""), int(p[1]), int(p[2]))
            except ValueError:
                continue
        return out

    def _datasets(self):
        if not self.pool:
            return {}
        names, vals = {}, {}
        for line in run(["sysctl", "kstat.zfs.%s.dataset" % self.pool]).splitlines():
            m = re.match(r"kstat\.zfs\.[^.]+\.dataset\.(objset-0x[0-9a-f]+)\.(dataset_name|nread|nwritten): (.*)", line)
            if not m:
                continue
            o, k, v = m.groups()
            if k == "dataset_name":
                names[o] = v.strip()
            else:
                vals.setdefault(o, [0, 0])[0 if k == "nread" else 1] = int(v)
        return {names[o]: v for o, v in vals.items() if o in names}

    def _sample(self, block):
        t = int(time.time())
        ps = self._ps()
        procs = collections.Counter()
        procs_r = collections.Counter()
        if self.prev_ps is not None:
            for pid, (name, ib, ob) in ps.items():
                old = self.prev_ps.get(pid)
                # a process started during the interval (or a reused pid) counts from zero
                b_in, b_out = (old[1], old[2]) if old and old[0] == name else (0, 0)
                procs_r[name] += max(0, ib - b_in)
                procs[name] += max(0, ob - b_out)
        self.prev_ps = ps
        top = sorted(set(procs) | set(procs_r), key=lambda n: -(procs[n] + procs_r[n]))[:8]
        top = [(n, procs_r[n], procs[n]) for n in top if procs[n] + procs_r[n] > 0]
        devs = {}
        for dev, v in block.items():
            devs[dev] = {"r": v.get("kr/s", 0) * 1024, "w": v.get("kw/s", 0) * 1024, "rops": v.get("r/s", 0),
                         "wops": v.get("w/s", 0), "msr": v.get("ms/r", 0), "msw": v.get("ms/w", 0),
                         "busy": v.get("%b", 0), "q": v.get("qlen", 0)}
        with self.lock:
            self.live.append((t, devs, top))
            m = t // 60 * 60
            if m != self.minute:
                self._flush_minute()
                self.minute = m
            for dev, d in devs.items():
                a = self.dev_acc.setdefault(dev, [0.0] * 7)
                a[0] += d["r"] * STEP
                a[1] += d["w"] * STEP
                a[2] += d["rops"] * STEP
                a[3] += d["wops"] * STEP
                a[4] += d["msw"]
                a[5] += 1
                a[6] += d["busy"]
            self.proc_acc.update(procs)
            self.proc_acc_r.update(procs_r)

    def _flush_minute(self):
        """called with self.lock held; writes the finished minute"""
        t = self.minute
        rows = [(t, 60, dev, int(a[0]), int(a[1]), int(a[2]), int(a[3]), a[4] / max(a[5], 1), a[6] / max(a[5], 1))
                for dev, a in self.dev_acc.items() if a[5]]
        names = set(self.proc_acc) | set(self.proc_acc_r)
        top = sorted(names, key=lambda n: -(self.proc_acc[n] + self.proc_acc_r[n]))[:TOP_PROCS]
        prow = [(t, 60, n, self.proc_acc_r[n], self.proc_acc[n]) for n in top if self.proc_acc[n] + self.proc_acc_r[n] > 0]
        self.dev_acc, self.proc_acc, self.proc_acc_r = {}, collections.Counter(), collections.Counter()
        ds = self._datasets()
        drow = []
        if self.prev_ds is not None:
            for name, (r, w) in ds.items():
                o = self.prev_ds.get(name)
                if o:
                    dr, dw = max(0, r - o[0]), max(0, w - o[1])
                    if dr + dw >= 65536:
                        drow.append((t, 60, name, dr, dw))
        self.prev_ds = ds
        db = self.app.db
        db.many("INSERT INTO diskio VALUES(?,?,?,?,?,?,?,?,?)", rows)
        db.many("INSERT INTO diskproc VALUES(?,?,?,?,?)", prow)
        db.many("INSERT INTO diskds VALUES(?,?,?,?,?)", drow)

    def _wear(self):
        out = {}
        for dev, d in list(self.disks.items()):
            ctl = d.get("ctl")
            if not ctl:
                continue
            txt = run(["nvmecontrol", "logpage", "-p", "2", ctl])

            def num(label):
                m = re.search(r"^%s:\s*(\S+)" % re.escape(label), txt, re.M)   # indented lines are warning bits
                if not m:
                    return None
                v = m.group(1)
                return int(v, 16) if v.startswith("0x") else int(float(v))
            temp = re.search(r"^Temperature:\s+\d+ K, ([\d.]+) C", txt, re.M)
            h = {"pct": num("Percentage used"), "units": num("Data units written"), "read_units": num("Data units (512,000 byte) read"),
                 "hours": num("Power on hours"), "warn": num("Critical Warning State"), "media": num("Media errors"),
                 "unsafe": num("Unsafe shutdowns"), "spare": num("Available spare"),
                 "temp": float(temp.group(1)) if temp else None}
            if h["units"] is not None:
                h["written"] = h["units"] * 512000
            if h["read_units"] is not None:
                h["read"] = h["read_units"] * 512000
            out[dev] = h
            day = int(time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1)))
            if d.get("serial") and h.get("written") is not None:
                self.app.db.x("INSERT OR REPLACE INTO diskwear VALUES(?,?,?,?,?,?,?)",
                              (day, d["serial"], d.get("model", ""), h["written"], h["pct"] or 0, h["hours"] or 0,
                               h["warn"] or 0))
        with self.lock:
            self.wear = out

    def _fold(self):
        """minute rows older than 14 days -> hour rows; hour rows older than 400 days go"""
        db = self.app.db
        cut = int(time.time() - MINUTE_KEEP) // 3600 * 3600
        if not db.q("SELECT 1 FROM diskio WHERE res=60 AND t<? LIMIT 1", (cut,)):
            return
        db.x("""INSERT INTO diskio SELECT t/3600*3600, 3600, dev, sum(rb), sum(wb), sum(rops), sum(wops), avg(msw), avg(busy)
                FROM diskio WHERE res=60 AND t<? GROUP BY t/3600, dev""", (cut,))
        db.x("""INSERT INTO diskproc SELECT t/3600*3600, 3600, name, sum(rops), sum(wops)
                FROM diskproc WHERE res=60 AND t<? GROUP BY t/3600, name""", (cut,))
        db.x("""INSERT INTO diskds SELECT t/3600*3600, 3600, ds, sum(rb), sum(wb)
                FROM diskds WHERE res=60 AND t<? GROUP BY t/3600, ds""", (cut,))
        old = int(time.time() - HOUR_KEEP)
        for tb in ("diskio", "diskproc", "diskds"):
            db.x("DELETE FROM %s WHERE res=60 AND t<?" % tb, (cut,))
            db.x("DELETE FROM %s WHERE res=3600 AND t<?" % tb, (old,))
        db.x("DELETE FROM diskwear WHERE day<?", (old,))

    # ------------------------------------------------------------------ API
    def _disk_info(self):
        out = []
        for dev, d in sorted(self.disks.items()):
            i = dict(d)
            i["health"] = self.wear.get(dev)
            out.append(i)
        return out

    def full(self):
        with self.lock:
            last = self.live[-1] if self.live else None
            return {
                "disks": self._disk_info(),
                "now": last[1] if last else {},
                "top": last[2][:3] if last else [],
                "t": last[0] if last else None,
            }

    def get(self, path, q, user):
        if path == "live":
            with self.lock:
                pts = list(self.live)
            return {"step": STEP, "disks": self._disk_info(),
                    "points": [{"t": t, "devs": d, "top": top} for t, d, top in pts]}
        if path == "history":
            return self._history(q.get("range", "24h"))
        if path == "wear":
            rows = self.app.db.q("SELECT day, serial, model, written, pct, hours, warn FROM diskwear ORDER BY day")
            return {"rows": [dict(zip(("day", "serial", "model", "written", "pct", "hours", "warn"), r)) for r in rows]}
        return None

    RANGES = {"1h": (3600, 60, 60), "24h": (86400, 60, 600), "7d": (7 * 86400, 60, 3600),
              "30d": (30 * 86400, 3600, 6 * 3600), "1y": (365 * 86400, 3600, 86400)}

    def _history(self, rng):
        if rng not in self.RANGES:
            raise ValueError("range must be one of " + ", ".join(self.RANGES))
        span, _, bucket = self.RANGES[rng]
        now = int(time.time())
        t0 = now - span
        db = self.app.db
        # minute and hour rows never overlap: _fold deletes the minutes it has summed up
        src = "(SELECT * FROM %s WHERE t>=:t0)"
        args = {"t0": t0, "b": bucket}
        series = collections.defaultdict(list)
        for b, dev, rb, wb, msw, busy in db.q(
                "SELECT t/:b*:b AS b, dev, sum(rb), sum(wb), avg(msw), avg(busy) FROM " + src % "diskio" +
                " GROUP BY b, dev ORDER BY b", args):
            series[dev].append({"t": b, "r": rb / bucket, "w": wb / bucket, "msw": round(msw or 0, 2),
                                "busy": round(busy or 0, 1)})
        procs = [{"name": n, "rops": r, "wops": w} for n, r, w in db.q(
            "SELECT name, sum(rops), sum(wops) AS s FROM " + src % "diskproc" +
            " GROUP BY name ORDER BY sum(wops)+sum(rops) DESC LIMIT 12", args)]
        ds = [{"ds": n, "rb": r, "wb": w} for n, r, w in db.q(
            "SELECT ds, sum(rb), sum(wb) FROM " + src % "diskds" +
            " GROUP BY ds ORDER BY sum(wb)+sum(rb) DESC LIMIT 12", args)]
        # the busiest buckets (all disks together) and who was busiest in them
        peaks = []
        for b, wb, rb in db.q(
                "SELECT t/:b*:b AS b, sum(wb), sum(rb) FROM " + src % "diskio" +
                " GROUP BY b ORDER BY sum(wb) DESC LIMIT 8", args):
            who = db.q("SELECT name, sum(wops), sum(rops) FROM diskproc WHERE t>=? AND t<? "
                       "GROUP BY name ORDER BY 2 DESC LIMIT 3", (b, b + bucket))
            peaks.append({"t": b, "wb": wb, "rb": rb, "who": [{"name": n, "wops": w, "rops": r} for n, w, r in who]})
        return {"range": rng, "bucket": bucket, "t0": t0, "series": series, "procs": procs, "datasets": ds,
                "peaks": peaks, "disks": self._disk_info()}
