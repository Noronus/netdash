"""Unraid, container lifecycle, Kuma, Tailscale and VPS transport."""
import collections
import datetime
import ipaddress
import json
import re
import shlex
import time
import urllib.parse

import remote
import vps
from sshlink import sections

CONTAINERS = """{{.Name}}|{{.Config.Image}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.FinishedAt}}|{{.State.Health.Status}}|{{.HostConfig.NetworkMode}}|{{range .NetworkSettings.Networks}}{{.IPAddress}},{{.GlobalIPv6Address}},{{end}}"""
CONTAINER_INSPECT = CONTAINERS.replace("{{.State.Health.Status}}", "{{if .State.Health}}{{.State.Health.Status}}{{end}}")
WG_NAMES = re.compile(r"wg-[a-z0-9][a-z0-9-]*")

class HomeUnraid(remote.Unraid):
    def __init__(self, app, cfg):
        super().__init__(app.state, cfg)
        self.app = app
        self.cpu_previous = None

    def host(self):
        return self.cfg.get("host") or super().host()

    def collect(self):
        cmd = (
            "echo @system; hostname; cat /etc/unraid-version; cat /proc/uptime; head -n1 /proc/stat; "
            "grep -m1 'model name' /proc/cpuinfo; getconf _NPROCESSORS_ONLN; "
            "echo @memory; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; "
            "echo @pools; df -P -k -T | awk '$NF ~ /^\\/mnt\\/[^\\/]+$/ && $NF !~ /^\\/mnt\\/(user0?|disks|remotes|rootshare)$/ {print}'; "
            "echo @zfs; zpool list -H -o name 2>/dev/null; "
            "echo @disks; grep -E '^mdState=' /var/local/emhttp/var.ini 2>/dev/null; "
            "echo @auto; cat /var/lib/docker/unraid-autostart 2>/dev/null; "
            "echo @updates; cat /var/lib/docker/unraid-update-status.json 2>/dev/null; echo; "
            "echo @containers; ids=$(docker ps -aq) && { [ -z \"$ids\" ] || docker inspect --format "
            + shlex.quote(CONTAINER_INSPECT) + " $ids; }; "
            "echo @wg; for name in $(docker ps --format '{{.Names}}' --filter name=wg-); do "
            "case $name in wg-*) echo \"@@$name\"; docker exec \"$name\" wg show all latest-handshakes 2>/dev/null;; esac; done; "
            "echo @watchdog; tail -n 8 /var/log/koks-tunnel.log 2>/dev/null; echo @end"
        )
        data = sections(self.app.unraid_ssh.command(cmd, timeout=22))
        sys = data["system"].splitlines()
        host, version, uptime, cpu_raw, model, threads = sys[:6]
        times = [int(v) for v in cpu_raw.split()[1:9]]
        total, idle = sum(times), times[3] + times[4]
        cpu = None
        if self.cpu_previous and total > self.cpu_previous[0]:
            cpu = round((1 - (idle - self.cpu_previous[1]) / (total - self.cpu_previous[0])) * 100, 1)
        self.cpu_previous = total, idle
        mem = {line.split(":")[0]: int(line.split()[1]) * 1024 for line in data["memory"].splitlines()}
        mt, ma = mem["MemTotal"], mem["MemAvailable"]
        pools = []
        for ln in data.get("pools", "").splitlines():
            _, fstype, size, used, avail, percent, path = ln.split(maxsplit=6)
            pools.append({"name": path.rsplit("/", 1)[-1], "size": int(size) * 1024, "fs_size": int(size),
                          "fs_used": int(used), "temp": None, "status": fstype, "percent": int(percent.rstrip("%"))})
        auto = {line.split()[0] for line in data.get("auto", "").splitlines() if line.strip()}
        containers = []
        for ln in data.get("containers", "").splitlines():
            fields = ln.split("|")
            if len(fields) != 8:
                continue
            name, image, state, code, finished, health, mode, ips = fields
            addresses = []
            for value in ips.split(","):
                try:
                    ip = ipaddress.ip_address(value)
                    addresses.append(str(ip))
                except ValueError:
                    continue
            name = name.lstrip("/")
            status = (f"Beendet ({code})" if state == "exited" else health or state)
            containers.append({"name": name, "image": image, "state": state, "status": status,
                               "exit_code": int(code), "finished": finished, "network_mode": mode,
                               "ips": addresses, "auto": name in auto})
        by_name = {c["name"]: c for c in containers}
        # Docker's container:<id> mode has no own addresses. Resolve the network owner.
        ns = self.app.unraid_ssh.command("docker ps -a --no-trunc --format '{{.ID}}|{{.Names}}'")
        names_by_id = dict(line.split("|", 1) for line in ns.splitlines() if "|" in line)
        for c in containers:
            if c["network_mode"].startswith("container:"):
                owner = c["network_mode"].split(":", 1)[1]
                c["network_owner"] = names_by_id.get(owner, owner if owner in by_name else None)
        boot = datetime.datetime.fromtimestamp(time.time() - float(uptime.split()[0]), datetime.timezone.utc).isoformat()
        payload = {"ip": self.host(), "zfs": bool(data.get("zfs")), "hostname": host,
                   "boot": boot, "version": version.split("=")[-1].strip('"'), "cpu_model": model.split(":", 1)[-1].strip(),
                   "threads": int(threads), "cpu": cpu,
                   "mem": {"total": mt, "used": mt - ma, "available": ma, "percentTotal": 100 * (mt - ma) / mt,
                           "swapTotal": mem["SwapTotal"], "swapUsed": mem["SwapTotal"] - mem["SwapFree"]},
                   "array_state": data.get("disks", "").split("=")[-1].strip('"') or "Pools",
                   "pools": pools, "containers": sorted(containers, key=lambda c: c["name"])}
        if self.cfg.get("key") and self.cfg.get("url"):
            try:
                super().collect()
                graphed = self.state.get("unraid") or {}
                for k in ("cpu", "cpu_model", "threads", "mem", "array_state"):
                    if graphed.get(k) is not None:
                        payload[k] = graphed[k]
                for pool in payload["pools"]:
                    if other := next((p for p in graphed.get("pools", []) if p["name"] == pool["name"]), None):
                        pool["temp"] = other["temp"]
            except (KeyError, ValueError, OSError, RuntimeError) as exc:
                self.state.fail("unraid_graphql", type(exc).__name__)
        self.state.put("unraid", payload)
        self.state.put("services", [{"id": c["name"], "name": c["name"], "description": c["status"] + " · " + c["image"],
                                     "running": int(c["state"] == "running"), "locked": 0} for c in payload["containers"]])
        self.state.put("container_updates", data.get("updates") or "")
        wg = []
        name = None
        for ln in data.get("wg", "").splitlines():
            if ln.startswith("@@"):
                name = ln[2:]
                wg.append({"name": name, "ips": by_name.get(name, {}).get("ips", []), "state": "läuft", "handshakes": []})
            elif name:
                vals = ln.split()
                if len(vals) == 3 and vals[2].isdigit():
                    wg[-1]["handshakes"].append({"iface": vals[0], "at": int(vals[2])})
        for c in containers:
            if WG_NAMES.fullmatch(c["name"]) and c["state"] != "running":
                wg.append({"name": c["name"], "ips": c["ips"], "state": c["status"], "handshakes": []})
        self.state.put("unraid_wg", {"tunnels": wg, "watchdog": data.get("watchdog", "").splitlines()})

    def zfs(self, force=False):
        t, d = self.zfs_cache
        if d and not force and time.time() - t < 60:
            return d
        raw = self.app.unraid_ssh.command(
            "zpool list -Hp -o name,size,alloc,free,frag,cap,health; echo ---; "
            "zfs list -Hp -o name,used,avail,refer,usedbysnapshots,usedbychildren,compressratio,quota,type,mountpoint "
            "-t filesystem,volume", timeout=20)
        return self.parse_zfs(raw)

    def action(self, name, action):
        if action not in ("start", "stop", "restart") or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,100}", name):
            raise ValueError("Ungültiger Container oder Aktion")
        if name not in {c["name"] for c in (self.state.get("unraid") or {}).get("containers", [])}:
            raise ValueError("Container unbekannt")
        if name == "netdash":
            raise ValueError("netdash bitte über Unraid verwalten")
        self.app.unraid_ssh.run("docker", action, "--", name, timeout=45)
        return True


KUMA_SQL = """
SELECT m.id,m.name,m.active,m.type,p.name AS parent,
       (SELECT status FROM heartbeat WHERE monitor_id=m.id ORDER BY time DESC,id DESC LIMIT 1) AS status,
       (SELECT ping FROM heartbeat WHERE monitor_id=m.id ORDER BY time DESC,id DESC LIMIT 1) AS ping,
       (SELECT time FROM heartbeat WHERE monitor_id=m.id ORDER BY time DESC,id DESC LIMIT 1) AS time,
       (SELECT json_group_array(status) FROM
          (SELECT status FROM heartbeat WHERE monitor_id=m.id ORDER BY time DESC,id DESC LIMIT 30)) AS hist
FROM monitor m LEFT JOIN monitor p ON m.parent=p.id WHERE m.type != 'group' ORDER BY m.name
"""


class Kuma:
    def __init__(self, app, cfg):
        self.app, self.cfg = app, cfg

    def collect(self):
        if self.cfg.get("api_key"):
            records = self.metrics()
        elif self.cfg.get("db"):
            raw = self.app.unraid_ssh.run("sqlite3", "-readonly", "-json", self.cfg["db"], KUMA_SQL)
            records = []
            for row in json.loads(raw or "[]"):
                records.append({"key": str(row["id"]), "name": row["name"], "group": row.get("parent") or "",
                                "ok": row["status"] == 1 if row["active"] and row["status"] in (0, 1) else None,
                                "state": "Pausiert" if not row["active"] else {0: "Ausfall", 1: "Erreichbar", 2: "Ausstehend",
                                                                            3: "Wartung"}.get(row["status"], "Unbekannt"),
                                "ms": row["ping"] if row["active"] else None, "uptime": None, "t": row.get("time"),
                                "hist": [s == 1 for s in reversed(json.loads(row["hist"])) if s in (0, 1)]})
        else:
            raise RuntimeError("not configured")
        self.app.state.put("gatus", records)
        self.app.state.put("kuma", True)

    def metrics(self):
        import base64
        import urllib.request

        auth = base64.b64encode((":" + self.cfg["api_key"]).encode()).decode()
        req = urllib.request.Request(self.cfg["url"].rstrip("/") + "/metrics", headers={"Authorization": "Basic " + auth})
        with urllib.request.urlopen(req, timeout=8) as response:
            raw = response.read(2 * 1024 * 1024).decode()
        rows = collections.defaultdict(dict)
        for line in raw.splitlines():
            m = re.fullmatch(r'(monitor_status|monitor_response_time)\{(.+)\}\s+(\S+)', line)
            if not m:
                continue
            metric, labels, value = m.groups()
            match = re.search(r'(?:^|,)monitor_name="((?:[^"\\]|\\.)*)"', labels)
            if match and value not in ("NaN", "+Inf", "-Inf"):
                name = json.loads('"' + match[1] + '"')
                rows[(name, labels)][metric] = float(value)
        return [{"key": f"{n}:{i}", "name": n, "group": "", "ok": status == 1 if status in (0, 1) else None,
                 "state": {0: "Ausfall", 1: "Erreichbar", 2: "Ausstehend", 3: "Wartung"}.get(status, "Unbekannt"),
                 "ms": vals.get("monitor_response_time"), "uptime": None, "hist": []}
                for i, ((n, _), vals) in enumerate(rows.items()) if (status := vals.get("monitor_status")) is not None]

    def update(self, body):
        from socketio import Client
        import urllib.parse

        if not (self.cfg.get("url") and self.cfg.get("user") and self.cfg.get("pass")):
            raise ValueError("Kuma Socket.IO-Zugang in den Integrationen eintragen")
        action = body.get("action")
        monitor_id = body.get("id")
        if action != "add":
            monitor_id = int(monitor_id)
            if monitor_id <= 0:
                raise ValueError("Monitor unbekannt")
        client = Client(reconnection=False, request_timeout=8)

        def call(event, data):
            res = client.call(event, data, timeout=10)
            if not isinstance(res, dict) or not res.get("ok"):
                raise RuntimeError("Uptime Kuma hat die Aktion abgelehnt")
            return res

        try:
            client.connect(self.cfg["url"], wait_timeout=8)
            call("login", {"username": self.cfg["user"], "password": self.cfg["pass"], "token": ""})
            if action in ("pause", "resume", "delete"):
                call({"pause": "pauseMonitor", "resume": "resumeMonitor", "delete": "deleteMonitor"}[action], monitor_id)
                return {}
            if action == "get":
                r = call("getMonitor", monitor_id)["monitor"]
                return {"monitor": {k: r.get(k) for k in ("name", "url", "interval", "type")}}
            if action not in ("add", "update"):
                raise ValueError("Unbekannte Kuma-Aktion")
            name = str(body.get("name") or "").strip()
            url = str(body.get("url") or "").strip()
            interval = int(body.get("interval") or 60)
            parsed = urllib.parse.urlsplit(url)
            if not name or len(name) > 150 or parsed.scheme not in ("http", "https") or not parsed.hostname or not 20 <= interval <= 86400:
                raise ValueError("Name, HTTP(S)-URL und Intervall von 20–86400 Sekunden angeben")
            monitor = {"type": "http", "method": "GET", "maxretries": 0, "retryInterval": 60, "resendInterval": 0,
                       "maxredirects": 10, "accepted_statuscodes": ["200-299"], "notificationIDList": {}, "conditions": []}
            if action == "update":
                monitor = call("getMonitor", monitor_id)["monitor"]
                if monitor.get("type") != "http":
                    raise ValueError("Dieser Monitor-Typ wird direkt in Uptime Kuma bearbeitet")
            monitor.update(name=name, url=url, interval=interval)
            r = call("add" if action == "add" else "editMonitor", monitor)
            return {"id": r.get("monitorID") or monitor_id}
        finally:
            if client.connected:
                client.disconnect()


class Tailscale:
    def __init__(self, app):
        self.app = app

    def collect(self):
        data = json.loads(self.app.unraid_ssh.run("tailscale", "status", "--json"))
        peers = []
        for p in (data.get("Peer") or {}).values():
            hs = p.get("LastHandshake", "")
            peers.append({"name": p.get("HostName") or p.get("DNSName"), "fqdn": p.get("DNSName"),
                          "ip": ", ".join(p.get("TailscaleIPs") or []), "status": "Connected" if p.get("Online") else "Offline",
                          "type": "Relay" if p.get("Relay") and not p.get("CurAddr") else "Direkt" if p.get("CurAddr") else "–",
                          "rx": p.get("RxBytes"), "tx": p.get("TxBytes"),
                          "handshake": hs if hs and not hs.startswith("0001") else None})
        value = {"ip": ", ".join(data.get("TailscaleIPs") or []), "fqdn": (data.get("Self") or {}).get("DNSName"),
                 "management": data.get("BackendState") == "Running", "version": data.get("Version"),
                 "peers": sorted(peers, key=lambda p: (p["status"] != "Connected", p["name"] or "")),
                 "health": data.get("Health") or []}
        self.app.state.put("netbird", value)
        self.app.state.put("tailscale", True)
        try:
            raw = self.app.unraid_ssh.command("ip -j -s address show")
            addresses = set(data.get("TailscaleIPs") or [])
            link = next(i for i in json.loads(raw) if any(a.get("local") in addresses for a in i.get("addr_info", [])))
        except (ValueError, RuntimeError, StopIteration):
            return
        stats = link.get("stats64") or link.get("stats") or {}
        key = "unraid:" + link["ifname"]
        t = time.time()
        rx, tx = stats.get("rx", {}).get("bytes", 0), stats.get("tx", {}).get("bytes", 0)
        dr, dt, age = self.app.ifaces.delta("if:" + key, t, rx, tx)
        self.app.ifaces.if_hist[key].append((round(t), dr / age, dt / age))
        if dr or dt:
            self.app.acc_if.add(key, t, dr, dt)
        ips = [(a["family"], a["local"] + "/" + str(a["prefixlen"])) for a in link.get("addr_info") or []]
        self.app.state.put("unraid_tailnet", {
            "device": key, "netif": key, "ifname": link["ifname"], "kind": "vpn", "wan": False,
            "descr": "Unraid · Tailscale", "status": "up" if "UP" in link.get("flags", []) else "down",
            "rx": dr / age, "tx": dt / age, "nets": [],
            "addr4": ", ".join(a for fam, a in ips if fam == "inet"),
            "addr6": ", ".join(a for fam, a in ips if fam == "inet6"),
        })


class HomeVPS(vps.VPS):
    def __init__(self, app, cfg):
        super().__init__(app.state, cfg)
        self.app = app
        self.sink = app._vps_sink
        self.helper = False

    def enabled(self):
        return bool(self.cfg.get("alias") or self.cfg.get("host"))

    def shell(self, cmd, **kwargs):
        alias = self.cfg.get("alias") or "vps"
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,50}", alias):
            raise ValueError("SSH-Alias ungültig")
        return self.app.unraid_ssh.run("ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ControlPath=none",
                                       "-o", "ConnectTimeout=6", "--", alias, cmd, **kwargs)

    def _ssh(self, cmd, inp=None, timeout=25):
        args = cmd.split()
        mutating = args[0] not in ("status", "wg", "ifaces", "fw-status", "wg-config", "test")
        if mutating and self.app.read_only:
            raise ValueError("Lesemodus")
        out = self.shell(shlex.join(("netdash-vps", *args)), stdin=inp, timeout=timeout)
        data = json.loads(out.strip().splitlines()[-1])
        if isinstance(data, dict) and data.get("error"):
            raise ValueError(data["error"])
        return data

    def test(self, ip, port):
        address = str(ipaddress.ip_address(ip))
        if not 1 <= port <= 65535:
            raise ValueError("Port außerhalb 1–65535")
        if self.helper:
            return super().test(address, port)
        if not any(ipaddress.ip_address(address) in ipaddress.ip_network(n) for n in
                   ("10.0.0.0/8", "2001:db8:100::/56", "fd00::/8")):
            raise ValueError("Ziel außerhalb der Heimnetze")
        start = time.monotonic()
        try:
            self.shell(shlex.join(("timeout", "4", "bash", "-c", 'exec 3<>"/dev/tcp/$1/$2"', "netdash", address, str(port))))
            return {"ok": True, "ms": round((time.monotonic() - start) * 1000)}
        except RuntimeError:
            return {"ok": False}

    def fw_apply(self, cfg):
        # Each shell() invocation opens a fresh VPS connection through Unraid.
        with self.lock:
            self._ssh("fw-apply", inp=json.dumps(cfg), timeout=40)
            time.sleep(2)
            self._ssh("fw-status", timeout=12)
            self._ssh("fw-confirm")
            self.history.insert(0, {"t": int(time.time()), "what": "Firewall übernommen und bestätigt"})
        self.collect()
        return {"ok": True}

    def collect(self):
        self.helper = self.shell("command -v netdash-vps >/dev/null && echo yes || true").strip() == "yes"
        if self.helper:
            super().collect()
            return
        raw = sections(self.shell("echo @peers; wg show all endpoints; echo @h; wg show all latest-handshakes; "
                                  "echo @ports; wg show all listen-port; echo @allowed; wg show all allowed-ips; "
                                  "echo @addr; ip -j address; echo @listen; ss -lntuH; "
                                  "echo @nat; iptables-save -c -t nat 2>/dev/null; ip6tables-save -c -t nat 2>/dev/null; "
                                  "echo @filter; iptables-save -c -t filter 2>/dev/null; ip6tables-save -c -t filter 2>/dev/null; "
                                  "echo @end"))
        data = json.loads(raw["addr"])
        tunnels = {}
        n = None
        for line in raw.get("peers", "").splitlines():
            fields = line.split()
            if len(fields) == 3:
                n, key, endpoint = fields
            elif len(fields) == 2 and n:
                key, endpoint = fields
            else:
                continue
            t = tunnels.setdefault(n, {"name": n, "address": "", "port": None, "active": True, "peers": [],
                                       "managed": False, "autostart": False, "has_config": False})
            t["peers"].append({"pub": key, "endpoint": endpoint, "allowed": "", "handshake": None})
        n = None
        for line in raw.get("h", "").splitlines():
            fields = line.split()
            if len(fields) == 3:
                n, key, t = fields
            elif len(fields) == 2 and n:
                key, t = fields
            else:
                continue
            for p in tunnels.get(n, {}).get("peers", []):
                if p["pub"] == key:
                    p["handshake"] = int(t) or None
        for line in raw.get("ports", "").splitlines():
            fields = line.split()
            if len(fields) == 2 and fields[0] in tunnels and fields[1].isdigit():
                tunnels[fields[0]]["port"] = int(fields[1])
        peer_index = {p["pub"]: p for tunnel in tunnels.values() for p in tunnel["peers"]}
        for line in raw.get("allowed", "").splitlines():
            fields = line.split()
            key_index = 0 if fields and fields[0] in peer_index else 1
            if len(fields) > key_index and (peer := peer_index.get(fields[key_index])):
                peer["allowed"] = ", ".join(fields[key_index + 1:])
        for link in data:
            if link["ifname"] in tunnels:
                tunnels[link["ifname"]]["address"] = ", ".join(a["local"] + "/" + str(a["prefixlen"])
                                                             for a in link.get("addr_info", []))
        listeners = []
        for line in raw.get("listen", "").splitlines():
            p = line.split()
            if len(p) > 4 and p[4].rsplit(":", 1)[-1].isdigit():
                listeners.append({"proto": p[0], "port": int(p[4].rsplit(":", 1)[-1]), "addr": p[4].rsplit(":", 1)[0]})
        existing = [{"rule": ln} for ln in raw.get("nat", "").splitlines() if "-j DNAT" in ln]
        fw = [line for line in raw.get("filter", "").splitlines()
              if re.search(r"^:(INPUT|FORWARD|OUTPUT|DOCKER-USER) | -A (INPUT|FORWARD|OUTPUT|DOCKER-USER) ", line)]
        self.state.put("vps", {"name": self.cfg.get("name") or "VPS", "wan_ip": self.cfg.get("host"), "wg": list(tunnels.values()),
                               "fw_error": "VPS-Helfer fehlt. Aktive Tunnel und DNAT sind lesbar.",
                               "forwards": [], "other_nat": existing, "listeners": listeners, "runtime_filter": fw,
                               "history": [], "helper": False})

    def collect_ifaces(self):
        if not self.enabled():
            return
        if self.helper:
            return super().collect_ifaces()
        links = json.loads(self.shell("ip -j -s address"))
        t = time.time()
        out = []
        for i in links:
            name = i["ifname"]
            stats = i.get("stats64") or i.get("stats") or {}
            rx = stats.get("rx", {}).get("bytes", 0)
            tx = stats.get("tx", {}).get("bytes", 0)
            current = self.prev_if[1].get(name) if self.prev_if else None
            age = max(1, t - self.prev_if[0]) if current else 1
            drx, dtx = (max(0, rx - current[0]), max(0, tx - current[1])) if current else (0, 0)
            rates = (drx / age, dtx / age)
            if self.sink:
                self.sink(name, t, drx, dtx, rates)
            kind = ("public" if name in ("eth0", "ens3") else "wireguard" if name.startswith("wg") else
                    "loopback" if name == "lo" else "docker" if name.startswith(("br-", "docker", "veth")) else "other")
            out.append({"name": name, "kind": kind, "label": name, "state": i["operstate"], "mtu": i["mtu"],
                        "addrs": [a["local"] + "/" + str(a["prefixlen"]) for a in i.get("addr_info", [])],
                        "rx": rates[0], "tx": rates[1], "rx_total": rx, "tx_total": tx, "rx_drop": 0, "tx_drop": 0, "t": int(t)})
        self.prev_if = (t, {i["name"]: (i["rx_total"], i["tx_total"]) for i in out})
        self.state.put("vps_ifaces", out)
