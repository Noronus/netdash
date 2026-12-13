"""Incremental AdGuard log reader and live DNS flow for Unraid."""
import base64
import collections
import datetime
import ipaddress
import json
import os
import re
import shlex
import threading
import time
import tomllib
from pathlib import Path
from urllib.parse import urlsplit

import remote
from store import hour_of

CHUNK = 2 * 1024 * 1024
KINDS = ("forwarded", "cache", "blocked", "local", "special", "fallback", "nextdns")
# AdGuard answers these itself: rewrites list (9), /etc/hosts (10), $dnsrewrite rules (11)
LOCAL_REASON_NAMES = {"Rewrite": 9, "RewriteEtcHosts": 10, "RewriteRule": 11}
WINDOW = 600   # seconds of history behind the live rates of the flow diagram
LOG_LINE = re.compile(r"^\[([\d-]+ [\d:]+)\] \[(\w+)\] (.*)$")
NAME = r"\[([^\]]+)\]"
# fw4 rule names that enforce the DNS path on the Router (read-only counters)
GUARD_RULES = ("DNS-to-AdGuard-client", "DNS-to-AdGuard-guest", "DNS-Block-DoT", "DNS-Block-v6-out", "DNS-Block-lan-out")


def parse_crypt_log(text):
    """Live state of dnscrypt-proxy since its last start, from `docker logs` at log level NOTICE."""
    lines = text.splitlines()
    start = max((i for i, ln in enumerate(lines) if re.search(r"\] dnscrypt-proxy \d", ln)), default=0)
    servers, warnings = {}, []
    out = {"version": None, "started_log": None, "fastest": None, "live": None}
    for ln in lines[start:]:
        m = LOG_LINE.match(ln)
        if not m:
            continue
        ts, level, msg = m.groups()
        if v := re.match(r"dnscrypt-proxy (\S+)$", msg):
            out["version"], out["started_log"] = v[1], ts
        elif r := re.match(r"Anonymized DNS: routing " + NAME + r" via \[([^\]]*)\]", msg):
            servers.setdefault(r[1], {})["via"] = r[2].split()
        elif r := re.match(r"Anonymizing queries for " + NAME + r" via " + NAME, msg):
            servers.setdefault(r[1], {})["relay"] = r[2]
        elif r := re.match(NAME + r" OK \((\w+)\) - rtt: (\d+)ms", msg):
            s = servers.setdefault(r[1], {})
            s.update(proto=r[2], rtt=int(r[3]), ok=True, checked=ts)
            s.pop("warn", None)
        elif r := re.match(r"Server with the lowest initial latency: (\S+) \(rtt: (\d+)ms\), live servers: (\d+)", msg):
            out["fastest"], out["live"] = r[1], int(r[3])
        elif level in ("WARNING", "ERROR", "CRITICAL", "FATAL"):
            warnings.append({"t": ts, "level": level, "msg": msg[:240]})
            if r := re.match(NAME, msg):
                servers.setdefault(r[1], {})["warn"] = msg[len(r[0]):].strip()[:160]
    out["servers"] = servers
    out["warnings"] = warnings[-6:]
    return out


def parse_guard(text):
    """Counters of the fw4 DNS rules from `nft list ruleset`, summed per rule name (tcp + udp)."""
    rules = {}
    for m in re.finditer(r"counter packets (\d+) bytes (\d+).*?comment \"!fw4: ([^\"]+)\"", text):
        r = rules.setdefault(m[3], {"name": m[3], "packets": 0, "bytes": 0})
        r["packets"] += int(m[1])
        r["bytes"] += int(m[2])
    return rules


def router_servers(entries, proxy):
    """Split dnsmasq server entries into upstream order and local-only (NXDOMAIN) domains."""
    chain, local = [], []
    for e in entries:
        if e.startswith("/"):
            parts = e.strip("/").split("/")
            if len(parts) == 1 or not parts[-1]:
                local.extend(d for d in e.strip("/").split("/") if d)
            continue
        host = e.split("#")[0]
        if e == (proxy or {}).get("addr"):
            chain.append({"server": e, "label": "https-dns-proxy", "detail": proxy.get("upstream") or "DoH",
                          "encrypted": True, "running": proxy.get("running")})
        elif host in ("192.168.1.11",):
            chain.append({"server": e, "label": "AdGuard Home", "detail": "192.168.1.11", "encrypted": None, "running": None})
        else:
            chain.append({"server": e, "label": e, "detail": "Klartext", "encrypted": False, "running": None})
    return chain, local


def timestamp(value):
    try:
        return datetime.datetime.fromisoformat(value).timestamp()
    except (ValueError, TypeError):
        return 0


def upstream_host(upstream):
    try:
        if "://" in upstream:
            return urlsplit(upstream).hostname
        if upstream.startswith("["):
            return upstream.split("]")[0][1:]
        if upstream.count(":") == 1:
            return upstream.split(":")[0]
        return upstream
    except ValueError:
        return ""


def special_routes(lines):
    """Domain-specific upstream lines like '[/a.com/b.com/]192.168.1.12' -> [(domains, upstream)]."""
    out = []
    for line in lines or []:
        line = str(line).strip()
        if not line.startswith("[/") or "]" not in line:
            continue
        doms, _, ups = line[1:].partition("]")
        domains = [d for d in doms.split("/") if d]
        for u in ups.split():
            if u and u != "#":
                out.append((domains, u))
    return out


REWRITE_RULE = re.compile(r"^\|{1,2}([a-z0-9*._-]+)\^\$(.*)$", re.I)


def rewrite_routes(rules):
    """`$dnsrewrite` user rules that answer with a private address: AdGuard sends these names to a LAN proxy.

    Returns ({exact host: ip}, [(suffix, ip)], [{target, domains, clients}]) for the current rules only."""
    exact, suffix, routes = {}, [], collections.OrderedDict()
    for rule in rules or []:
        rule = str(rule).strip()
        m = REWRITE_RULE.match(rule)
        if not m:
            continue
        mods = dict((kv.split("=", 1) + [""])[:2] for kv in m[2].split(","))
        answer = (mods.get("dnsrewrite") or "").split(";")[-1]
        try:
            ip = ipaddress.ip_address(answer)
        except ValueError:
            continue
        if ip.version != 4 or not ip.is_private or ip.is_loopback:
            continue
        host, ip = m[1].lower(), str(ip)
        if rule.startswith("||"):
            suffix.append((host, ip))
        else:
            exact[host] = ip
        r = routes.setdefault(ip, {"target": ip, "upstream": ip, "domains": [], "clients": [], "rewrite": True})
        if host not in r["domains"]:
            r["domains"].append(host)
        for who in (mods.get("client") or "alle").split("|"):
            if who not in r["clients"]:
                r["clients"].append(who)
    for r in routes.values():
        if "alle" in r["clients"]:
            r["clients"] = ["alle"]
    return exact, suffix, list(routes.values())


def public_upstream(upstream):
    if "nextdns.io" in upstream:
        return "NextDNS"
    if "quad9.net" in upstream:
        return "Quad9 DoH"
    if ":" in upstream and "://" in upstream:
        u = urlsplit(upstream)
        return u.scheme + "://" + (u.hostname or "")
    return upstream


def percentile(samples, q):
    if samples:
        v = sorted(samples)
        return round(v[round((len(v) - 1) * q)], 2)
    return None


class QueryLog:
    def __init__(self, ssh, directory, local, name="querylog.json"):
        self.ssh = ssh
        self.directory = directory
        self.local = local
        self.name = name

    def path(self, rotated):
        fname = self.name + (".1" if rotated else "")
        return os.path.join(self.local, fname) if self.local else self.directory.rstrip("/") + "/" + fname

    def stat(self, rotated=False):
        path = self.path(rotated)
        if self.local:
            try:
                s = os.stat(path)
                return s.st_ino, s.st_size
            except FileNotFoundError:
                return None
        raw = self.ssh.command(f"p={shlex.quote(path)}; if [ -f \"$p\" ]; then stat -Lc '%i %s' \"$p\"; fi")
        return tuple(map(int, raw.split())) if raw.strip() else None

    def read(self, rotated, inode, offset, length):
        path = self.path(rotated)
        if self.local:
            with open(path, "rb") as f:
                if os.fstat(f.fileno()).st_ino != inode:
                    raise RuntimeError("DNS-Protokoll während des Lesens rotiert")
                f.seek(offset)
                return f.read(length)
        return self.ssh.command(
            f"exec 3<{shlex.quote(path)}; "
            f"[ \"$(stat -Lc '%i' /proc/$$/fd/3)\" = {inode} ] && "
            f"dd iflag=skip_bytes,count_bytes skip={offset} count={length} status=none <&3",
            binary=True, timeout=25, limit=length)


class HomeAdGuard(remote.AdGuard):
    def __init__(self, app, cfg):
        super().__init__(app.state, app.db, app.devices, app.acc_dns, cfg or {})
        self.app = app
        self.poll_lock = threading.Lock()
        self.query_id = 0
        self.events = collections.deque(maxlen=2000)
        self.event_ids = collections.OrderedDict()
        self.file_time = 0
        self.live_events = {}
        self.minute = collections.deque()
        self.buckets = collections.defaultdict(lambda: {
            "counts": collections.Counter(), "types": collections.Counter(),
            "routes": collections.Counter(), "errors": collections.Counter(),
            "lat": {"hit": [], "miss": []}, "route_lat": collections.defaultdict(list),
            "rw": collections.Counter(),
        })
        self.roles = {}
        self.dns_config = {}
        self.size = 0
        self.started = False
        self.relay_routes = {}
        self.crypt_pos = None
        self.crypt_records = collections.defaultdict(lambda: collections.deque(maxlen=12))
        self.crypt_cfg = {}
        self.crypt = None
        self.guard = None
        self.special = []
        self.rewrites = None
        self.rewrite_map = ({}, [])
        self.rewrite_special = []
        self.exits = {}
        self.exits_at = 0

    def set_cfg(self, cfg):
        with self.poll_lock:
            previous = self.cfg or {}
            super().set_cfg(cfg)
            if any(previous.get(k) != cfg.get(k) for k in ("querylog_dir", "remote_querylog_dir")):
                self.started = False
                self.pos = None
                with self.lock:
                    self.events.clear()
                    self.event_ids.clear()
                    self.live_events.clear()
                    self.file_time = 0
                    self.minute.clear()
                    self.buckets.clear()
                    self.hourly.clear()
                    self.recent.clear()

    def api(self, path):
        if not self.cfg.get("url") or not self.auth:
            raise RuntimeError("not configured")
        return super().api(path)

    def collect_api(self):
        cfg_path = self.cfg.get("config_file")
        cfg_remote = self.cfg.get("remote_config_file")
        try:
            read = {}
            if cfg_path:
                read = Path(cfg_path).read_bytes()
            elif cfg_remote:
                read = self.app.unraid_ssh.run("cat", "--", cfg_remote, binary=True, limit=1024 * 1024)
            if read:
                import yaml
                self.set_dns_config(yaml.safe_load(read) or {})
        except (OSError, RuntimeError, ValueError) as e:
            self.state.fail("dns_config", str(e))

        super().collect_api()
        if self.auth:
            info = self.api("/control/dns_info")
            querylog = self.api("/control/querylog/config")
            clients = self.api("/control/clients")
            self.set_dns_config({"dns": info, "querylog": querylog, "clients": {"persistent": clients.get("clients", [])}})
        if self.dns_config:
            self.state.put("dns_config", True)
        if self.dnscrypt() and (path := self.cfg.get("dnscrypt_toml")):
            try:
                if self.cfg.get("querylog_dir"):
                    raw = Path(path).read_bytes()
                else:
                    raw = self.app.unraid_ssh.run("cat", "--", path, binary=True, limit=1024 * 1024)
                cfg = tomllib.loads(raw.decode())
                self.relay_routes = {r["server_name"]: r["via"] for r in (cfg.get("anonymized_dns") or {}).get("routes", [])}
                self.crypt_cfg = {"servers": list(cfg.get("server_names") or []), "lb": cfg.get("lb_strategy"),
                                  "require": [k for k in ("dnssec", "nolog", "nofilter") if cfg.get("require_" + k)],
                                  "listen": list(cfg.get("listen_addresses") or [])}
                self.state.put("dnscrypt_config", True)
            except (OSError, RuntimeError, ValueError, KeyError) as exc:
                self.state.fail("dnscrypt_config", str(exc))
        if self.dnscrypt():
            try:
                self.collect_crypt()
            except (OSError, RuntimeError, ValueError) as exc:
                self.crypt = {"status": "unknown", "error": str(exc)[:200], "servers": []}
                self.state.fail("dnscrypt", str(exc))
        else:
            self.crypt = None
        try:
            self.collect_exits()
        except (OSError, RuntimeError, ValueError) as exc:
            self.state.fail("dns_exits", str(exc))

    def rewrite_target(self, domain):
        exact, suffix = self.rewrite_map
        return exact.get(domain) or next((ip for host, ip in suffix if domain == host or domain.endswith("." + host)), None)

    def owner_of(self, target, containers):
        """(container that holds the address, service sharing its network or itself)"""
        owner = next((c for c in containers if target in (c.get("ips") or [])), None)
        if owner is None:
            return None, None
        return owner, next((c for c in containers if c.get("network_owner") == owner["name"]), owner)

    def collect_exits(self):
        """Where a rewrite proxy leaves the house: provider and country of its gluetun container (only these env names are read)."""
        if time.time() - self.exits_at < 600:
            return
        containers = (self.state.get("unraid") or {}).get("containers") or []
        with self.lock:
            targets = [r["target"] for r in self.rewrite_special]
        if targets and not containers:
            return
        exits = {}
        for target in targets:
            owner, _ = self.owner_of(target, containers)
            name = (owner or {}).get("name") or ""
            if "gluetun" not in ((owner or {}).get("image") or "") or not re.fullmatch(r"[\w.-]{1,64}", name):
                continue
            raw = self.app.unraid_ssh.command(
                "docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' " + name +
                " | grep -E '^(VPN_SERVICE_PROVIDER|SERVER_COUNTRIES|SERVER_CITIES)='", timeout=12)
            env = dict(ln.split("=", 1) for ln in raw.splitlines() if "=" in ln)
            exits[name] = {"provider": env.get("VPN_SERVICE_PROVIDER") or "VPN",
                           "country": env.get("SERVER_COUNTRIES") or None, "city": env.get("SERVER_CITIES") or None}
        self.exits, self.exits_at = exits, time.time()
        self.state.put("dns_exits", True)

    def collect_crypt(self):
        """Container state and the live resolver/relay choice of dnscrypt-proxy, read on Unraid."""
        name = self.cfg.get("dnscrypt_container") or "dnscrypt"
        if not re.fullmatch(r"[\w.-]{1,64}", name):
            raise ValueError("Containername ungültig")
        raw = self.app.unraid_ssh.command(
            "docker inspect -f '{{.State.Status}} {{.State.StartedAt}} {{.RestartCount}} {{.Config.Image}}' " + name +
            " 2>/dev/null; echo @logs; docker logs --tail 1500 " + name + " 2>&1", timeout=20, limit=2 * 1024 * 1024)
        head, _, logs = raw.partition("@logs")
        parts = head.split()
        live = parse_crypt_log(logs)
        servers = []
        for server in self.crypt_cfg.get("servers") or list(live["servers"]):
            s = live["servers"].get(server, {})
            servers.append({"name": server, "rtt": s.get("rtt"), "relay": s.get("relay"),
                            "via": s.get("via") or self.relay_routes.get(server) or [], "ok": bool(s.get("ok")),
                            "proto": s.get("proto"), "warn": s.get("warn"), "checked": s.get("checked")})
        self.crypt = {"container": name, "status": parts[0] if parts else "missing",
                      "started": parts[1] if len(parts) > 1 else None,
                      "restarts": int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else None,
                      "image": parts[3] if len(parts) > 3 else None,
                      "version": live["version"], "fastest": live["fastest"], "live": live["live"],
                      "servers": servers, "warnings": live["warnings"],
                      **{k: self.crypt_cfg.get(k) for k in ("lb", "require", "listen")}}
        self.state.put("dnscrypt", True)

    def collect_router(self):
        """Read-only view of how the Router enforces the DNS path: fw4 counters and its DoH reserve."""
        read = self.app.router.command(
            "nft list ruleset 2>/dev/null | grep -F 'comment \"!fw4: DNS-'; echo @proxy; "
            "pidof https-dns-proxy >/dev/null && echo up || echo down; "
            "uci -q get https-dns-proxy.config.listen_addr || echo 127.0.0.1; "
            "uci -q get https-dns-proxy.@https-dns-proxy[0].listen_port || echo 5053; "
            "uci -q get https-dns-proxy.@https-dns-proxy[0].resolver_url; echo @end", timeout=12)
        rules_raw, _, rest = read.partition("@proxy")
        lines = rest.split("@end")[0].split()
        rules = parse_guard(rules_raw)
        proxy = None
        if len(lines) >= 4:
            host = urlsplit(lines[3]).hostname or lines[3]
            proxy = {"running": lines[0] == "up", "addr": f"{lines[1]}#{lines[2]}", "url": lines[3],
                     "upstream": "Quad9 DoH" if "quad9.net" in host else host}
        self.guard = {"rules": [rules.get(n, {"name": n, "packets": None, "bytes": None, "missing": True}) for n in GUARD_RULES],
                      "proxy": proxy, "t": time.time()}
        self.state.put("dns_router", True)

    def set_dns_config(self, cfg):
        settings = cfg.get("dns", {}) or {}
        logging = cfg.get("querylog", {}) or {}
        retention = logging.get("interval")
        if isinstance(retention, (int, float)) and retention > 86400:
            retention = str(round(retention / 86400000, 2)).removesuffix(".0") + " Tage"
        dns = {
            "upstreams": [str(s) for s in settings.get("upstream_dns") or [] if s and not s.startswith("[")],
            "fallback": [str(s) for s in settings.get("fallback_dns") or [] if s],
            "cache_bytes": settings.get("cache_size"), "optimistic": settings.get("cache_optimistic"),
            "retention": retention,
        }
        special = collections.OrderedDict()

        def add_special(lines, who):
            for domains, ups in special_routes(lines):
                host = upstream_host(ups) or ups
                r = special.setdefault(host, {"target": host, "upstream": ups, "domains": [], "clients": []})
                r["domains"].extend(d for d in domains if d not in r["domains"])
                if who not in r["clients"]:
                    r["clients"].append(who)
        add_special(settings.get("upstream_dns"), "alle")
        names, roles = {}, {}
        for c in ((cfg.get("clients") or {}).get("persistent") or []):
            add_special(c.get("upstreams"), c.get("name") or "?")
            for identifier in c.get("ids", []):
                try:
                    address = str(ipaddress.ip_address(identifier))
                except ValueError:
                    address = identifier
                if c.get("name"):
                    names[address] = c["name"]
                roles[address] = {"upstreams": c.get("upstreams") or [],
                                  "filtered": c.get("filtering_enabled") if not c.get("use_global_settings", True) else None}
        filtering = cfg.get("filtering") or {}
        for r in special.values():
            if "alle" in r["clients"]:
                r["clients"] = ["alle"]
        with self.lock:
            self.roles, self.dns_config, self.special = roles, dns, list(special.values())
            if "rewrites" in filtering or "user_rules" in cfg:
                exact, suffix, routes = rewrite_routes(cfg.get("user_rules"))
                if [r["target"] for r in routes] != [r["target"] for r in self.rewrite_special]:
                    self.exits_at = 0
                self.rewrite_map, self.rewrite_special = (exact, suffix), routes
                self.rewrites = {"hosts": len([r for r in filtering.get("rewrites") or [] if r.get("enabled", True)]),
                                 "rules": sum("$dnsrewrite" in str(r) and not str(r).startswith("!")
                                              for r in cfg.get("user_rules") or [])}
        self.state.put("dns_names", names)

    def device_path(self, dev):
        role = next((self.roles[a] for a in [dev["mac"], *dev["ipv4"], *dev["ipv6"]] if a in self.roles), {})
        path = "nextdns" if any("nextdns.io" in u for u in role.get("upstreams", [])) else (
            "relay" if self.relay_routes else "direct")
        with self.lock:
            relay_domains = any("mask.icloud.com" in vals[2] or "mask-h2.icloud.com" in vals[2]
                                for vals in self.hourly.get(dev["mac"], {}).values())
            if not relay_domains:
                relay_domains = any(
                    domain in vals[2] for ip in dev["ipv4"] + dev["ipv6"]
                    for vals in self.hourly.get("ip:" + ip, {}).values()
                    for domain in ("mask.icloud.com", "mask-h2.icloud.com"))
        quiet = dev.get("online") and self.started and dev.get("dns_q24", 0) < 50 and (
            dev.get("up", 0) + dev.get("down", 0) > 0 or dev.get("today_up", 0) + dev.get("today_down", 0) > 65536)
        return {"dns_path": path if self.dns_config else None,
                "dns_bypass": "private_relay" if relay_domains or (quiet and re.search(r"iphone|ipad|macbook", dev["name"], re.I)) else None,
                "dns_unfiltered": role.get("filtered") is False,
                "dns_upstreams": [public_upstream(u) for u in role.get("upstreams") or self.dns_config.get("upstreams", [])]}

    def dnscrypt(self):
        return any(u in ("127.0.0.1:5353", "[::1]:5353") for u in self.dns_config.get("upstreams", []))

    def event(self, ts, ip, domain, qtype, ms, upstream, blocked, cached, error, reason=None):
        key = self._key(ip)
        # dnsmasq on the Router forwards to AdGuard from one of its own addresses; loopback is AdGuard's own netns (Kuma)
        router = ip in self.app.router_ips or (ip in self.app.ifaces.own_ips and not ipaddress.ip_address(ip).is_loopback)
        host = upstream_host(upstream) if upstream else ""
        primary = {upstream_host(u) for u in self.dns_config.get("upstreams", [])}
        fallback = bool(host) and host in {upstream_host(f) for f in self.dns_config.get("fallback", [])} and host not in primary
        target = None
        if blocked:
            kind = "blocked"
        elif cached:
            kind = "cache"
        elif not upstream:
            kind = "local"
            # a $dnsrewrite rule that points at a LAN proxy: AdGuard answers, the connection then goes there
            target = self.rewrite_target(domain) if reason == 11 else None
        elif "nextdns.io" in upstream:
            kind = "nextdns"
        elif fallback:
            kind = "fallback"
        elif primary and host not in primary:
            kind, target = "special", host
        else:
            kind = "forwarded"
        stamp = (ts, ip, domain, qtype)
        with self.lock:
            event_id = self.event_ids.get(stamp)
            if event_id is None:
                self.query_id += 1
                event_id = self.query_id
                self.event_ids[stamp] = event_id
                if len(self.event_ids) > 2000:
                    self.event_ids.popitem(last=False)
        return key, fallback, stamp, {"id": event_id, "t": ts, "ip": ip,
                                     "mac": None if key.startswith("ip:") else key, "domain": domain,
                                     "type": qtype, "kind": kind, "ms": ms, "viaRouter": router,
                                     "upstream": public_upstream(upstream), "error": error,
                                     **({"target": target} if target else {}),
                                     **({"rule": reason == 11} if kind == "local" else {})}

    def collect_live(self):
        if not self.auth:
            return
        result = self.api("/control/querylog?limit=150")
        pending = {}
        for r in reversed(result.get("data") or []):
            q = r.get("question") or {}
            t = timestamp(r.get("time"))
            if t < time.time() - 90:
                continue
            try:
                ip = str(ipaddress.ip_address(r.get("client") or ""))
                ms = round(float(r.get("elapsedMs") or 0), 3)
            except (ValueError, TypeError):
                continue
            reason = r.get("reason") or ""
            _, _, stamp, row = self.event(t, ip, (q.get("name") or "").rstrip(".").lower(),
                                          q.get("type") or "?", ms, r.get("upstream") or "",
                                          reason.startswith("Filtered") and reason != "FilteredSafeSearch", r.get("cached"),
                                          r.get("status") in ("SERVFAIL", "FORMERR", "REFUSED", "NOTIMP"),
                                          LOCAL_REASON_NAMES.get(reason))
            pending[stamp] = row
        with self.lock:
            self.live_events = {k: r for k, r in {**self.live_events, **pending}.items()
                                if k[0] > max(self.file_time, time.time() - 90)}
            live = self.live_snapshot()
        self.state.put("dns_live", live)

    def live_snapshot(self):
        """Newest queries plus the mix of the last WINDOW seconds; caller holds self.lock."""
        t = time.time()
        disk = list(self.events)
        live = list(self.live_events.values())
        rows = sorted(disk + live, key=lambda event: -event["t"])
        recent = [dict(q) for q in rows[:300] if not self.is_hidden(q["domain"])]
        resolved = {public_upstream(u) for u in self.dns_config.get("upstreams", [])}
        if self.relay_routes:
            for q in recent:
                if q["kind"] == "forwarded" and q["upstream"] in resolved:
                    matches = [row for row in self.crypt_records.get((q["domain"], q["type"]), [])
                               if abs(row[0] - q["t"]) <= 1.1]
                    if len(matches) == 1:
                        _, q["resolver"], q["relay"] = matches[0]
        # the disk deque is bounded: if it is full, the window only reaches back to its oldest entry
        since = t - WINDOW
        if disk and len(self.events) == self.events.maxlen:
            since = max(since, disk[0]["t"])
        counts, targets, ms = collections.Counter(), collections.Counter(), collections.defaultdict(list)
        router = 0
        for q in rows:
            if q["t"] < since:
                break
            counts[q["kind"]] += 1
            router += bool(q.get("viaRouter"))
            if q.get("target"):
                targets[q["target"]] += 1
            ms[q.get("target") or q["kind"]].append(q["ms"])
        win = {"s": round(max(1.0, t - since)), "counts": {k: counts[k] for k in KINDS}, "targets": dict(targets),
               "router": router, "ms": {k: percentile(v, .5) for k, v in ms.items()}}
        return {"recent": recent,
                "qps": round((sum(ts > t - 60 for ts in self.minute) + sum(q["t"] > t - 60 for q in live)) / 60, 2),
                "rev": self.query_id, "win": win}

    def poll_dnscrypt(self):
        path = self.cfg.get("dnscrypt_query_log")
        if not path or not self.dnscrypt():
            return
        directory, name = os.path.split(path.replace("\\", "/"))
        reader = QueryLog(self.app.unraid_ssh, directory, directory if self.cfg.get("querylog_dir") else None, name)
        st = reader.stat()
        if st is None:
            return
        inode, size = st
        start = self.crypt_pos[1] if self.crypt_pos and self.crypt_pos[0] == inode else max(0, size - CHUNK)
        if start > size:
            start = 0
        if size == start:
            return
        raw = reader.read(False, inode, start, min(CHUNK, size - start))
        nl = raw.rfind(b"\n")
        if nl < 0:
            return
        self.crypt_pos = (inode, start + nl + 1)
        for line in raw[:nl].decode("utf-8", "replace").splitlines():
            cols = line.split("\t")
            if len(cols) < 7:
                continue
            t = timestamp(cols[0].strip("[]"))
            if not t:
                try:
                    t = datetime.datetime.strptime(cols[0].strip("[]"), "%Y-%m-%d %H:%M:%S").timestamp()
                except ValueError:
                    continue
            if t < time.time() - 600:
                continue
            resolver = cols[6]
            relay = cols[7] if len(cols) > 7 and cols[7] != "-" else None
            self.crypt_records[(cols[2].strip('".').lower(), cols[3])].append((t, resolver, relay))
        for key in list(self.crypt_records):
            if self.crypt_records[key][-1][0] < time.time() - 600:
                del self.crypt_records[key]

    def _line(self, raw, persist):
        try:
            e = json.loads(raw)
        except ValueError:
            return
        ts = timestamp(e.get("T"))
        if ts < time.time() - 86400 or ts > time.time() + 60:
            return
        ip = e.get("IP") or ""
        try:
            ip = str(ipaddress.ip_address(ip))
        except ValueError:
            return
        res = e.get("Result") or {}
        blocked = bool(res.get("IsFiltered")) and res.get("Reason") in remote.BLOCK_REASONS
        u = e.get("Upstream") or ""
        domain = (e.get("QH") or "").rstrip(".").lower()
        qtype = e.get("QT") or "?"
        ms = round((e.get("Elapsed") or 0) / 1e6, 3)
        upstream = public_upstream(u)
        error = False
        if u and not blocked:
            try:
                wire = base64.b64decode(e.get("Answer") or "")
                error = not wire or (wire[3] & 15) in (1, 2, 4, 5)
            except (IndexError, ValueError):
                error = True
        key, fallback, stamp, event = self.event(ts, ip, domain, qtype, ms, u, blocked, e.get("Cached"), error,
                                                 res.get("Reason"))
        kind = event["kind"]
        with self.lock:
            h = self.hourly[key].setdefault(hour_of(ts), [0, 0, collections.Counter(), collections.Counter()])
            h[0] += 1
            h[1] += int(blocked)
            h[2][domain] += 1
            if blocked:
                h[3][domain] += 1
            self.recent[key].append((int(ts), domain, qtype, blocked, ip, kind, ms))
            self.events.append(event)
            self.live_events.pop(stamp, None)
            self.file_time = max(self.file_time, ts)
            if ts >= time.time() - 60:
                self.minute.append(ts)
            b = self.buckets[int(ts // 1800) * 1800]
            b["counts"][kind] += 1
            if kind == "local" and event.get("target"):
                b["rw"][event["target"]] += 1
            if event["viaRouter"]:
                b["counts"]["router"] += 1
            if fallback and not blocked and not e.get("Cached"):
                b["counts"]["upstream_fallback"] += 1
            b["types"][qtype] += 1
            if kind != "blocked":
                values = b["lat"]["hit" if kind == "cache" else "miss"]
                if len(values) < 2048:
                    values.append(ms)
            if u and kind not in ("cache", "blocked"):
                b["routes"][upstream] += 1
                b["errors"][upstream] += int(error)
                if len(b["route_lat"][upstream]) < 2048:
                    b["route_lat"][upstream].append(ms)
        if persist and ts > self.last_ts:
            self.acc.add(key, ts, 1, int(blocked))
            self.last_ts = ts

    def bootstrap_offset(self, reader, rotated, inode, size):
        # Read only the portion containing the last day, even with multi-GB retention.
        cut = time.time() - 86400
        end = size
        while end:
            start = max(0, end - CHUNK)
            try:
                data = reader.read(rotated, inode, start, end - start)
            except RuntimeError:
                raise
            if not start:
                return 0
            start_nl = data.find(b"\n")
            next_nl = data.find(b"\n", start_nl + 1)
            if next_nl > start_nl >= 0:
                try:
                    oldest = timestamp(json.loads(data[start_nl + 1:next_nl]).get("T"))
                except ValueError:
                    oldest = 0
                if oldest and oldest <= cut:
                    return start + start_nl + 1
            end = start
        return 0

    def drain(self, reader, rotated, inode, size, offset, budget):
        while offset < size and budget > 0:
            data = reader.read(rotated, inode, offset, min(CHUNK, size - offset))
            budget -= len(data)
            end = data.rfind(b"\n")
            if end < 0:
                if len(data) == CHUNK:
                    offset += CHUNK
                    continue
                break
            for raw in data[:end].split(b"\n"):
                if raw:
                    self._line(raw, True)
            offset += end + 1
            if len(data) < CHUNK:
                break
        return offset

    def collect_log(self):
        if not self.app.enabled("adguard"):
            return
        with self.poll_lock:
            self.poll_log()

    def poll_log(self):
        directory = self.cfg.get("remote_querylog_dir")
        local = self.cfg.get("querylog_dir")
        if not directory and not local:
            raise RuntimeError("not configured")
        reader = QueryLog(self.app.unraid_ssh, directory, local)
        try:
            self.poll_dnscrypt()
        except (OSError, RuntimeError, ValueError) as exc:
            self.state.fail("dnscrypt_log", str(exc))
        cur = reader.stat()
        if cur is None:
            raise RuntimeError("AdGuard-Abfrageprotokoll fehlt")
        old = reader.stat(True)
        inode, size = cur
        self.size = size + (old[1] if old else 0)
        if not self.started:
            offset = self.bootstrap_offset(reader, False, inode, size)
            if not offset and old:
                start = self.bootstrap_offset(reader, True, *old)
                self.drain(reader, True, *old, start, float("inf"))
            self.pos = (inode, offset)
            self.started = True
        previous, offset = self.pos
        if previous != inode:
            if old and old[0] == previous:
                self.drain(reader, True, *old, offset, float("inf"))
            offset = 0
        elif offset > size:
            offset = 0
        self.pos = (inode, self.drain(reader, False, inode, size, offset, 4 * CHUNK))
        self._prune()
        self.state.put("dns_clients", self.summary())
        if time.time() - self.tops_at > 15:
            self.state.put("dns_top", self.global_tops())
            self.tops_at = time.time()
        self.state.put("dns_flow", self.flow())
        self.state.put("dns_log", True)

    def device_detail(self, key, top=15):
        data = super().device_detail(key, top)
        with self.lock:
            rows = list(self.recent.get(key, []))[-100:]
        data["recent"] = [{"t": t, "domain": domain, "type": qt, "blocked": blocked, "ip": ip, "kind": kind, "ms": ms}
                          for t, domain, qt, blocked, ip, kind, ms in reversed(rows) if not self.is_hidden(domain)]
        return data

    def flow(self):
        t = time.time()
        counts = collections.Counter()
        types = collections.Counter()
        routes = collections.Counter()
        errors = collections.Counter()
        lat = []
        hours = collections.defaultdict(collections.Counter)
        all_hit, all_miss = [], []
        route_samples = collections.defaultdict(list)
        rw = collections.Counter()
        with self.lock:
            for h in list(self.buckets):
                if h + 1800 < t - 86400:
                    del self.buckets[h]
            while self.minute and self.minute[0] < t - 60:
                self.minute.popleft()
            for h, b in sorted(self.buckets.items()):
                counts.update(b["counts"])
                types.update(b["types"])
                routes.update(b["routes"])
                rw.update(b["rw"])
                errors.update(b["errors"])
                hours[hour_of(h)].update(b["counts"])
                hit, miss = b["lat"]["hit"], b["lat"]["miss"]
                all_hit.extend(hit)
                all_miss.extend(miss)
                lat.append({"t": h, "hit50": percentile(hit, .5), "hit95": percentile(hit, .95),
                            "miss50": percentile(miss, .5), "miss95": percentile(miss, .95)})
                for name, sample in b["route_lat"].items():
                    route_samples[name].extend(sample)
            live = self.live_snapshot()
            recent, qps = live["recent"], live["qps"]
            cfg = self.dns_config.copy()
            roles = list(self.roles.values())
            special = [dict(r) for r in self.special]
            for r in self.rewrite_special:
                same = next((s for s in special if s["target"] == r["target"]), None)
                if same:
                    same["domains"] = same["domains"] + [d for d in r["domains"] if d not in same["domains"]]
                    same["rewrite"] = True
                else:
                    special.append(dict(r))
            rewrites = self.rewrites
        total_routes = sum(routes.values())
        route_info = [{"resolver": u, "relay": "", "share": c * 100 / max(1, total_routes),
                       "ms": percentile(route_samples[u], .5), "errors": errors[u], "count": c}
                      for u, c in routes.most_common(16)]
        all_ms = all_hit + all_miss
        resolved = [public_upstream(u) for u in cfg.get("upstreams", [])]
        fallback = [public_upstream(u) for u in cfg.get("fallback", [])]
        # only what is configured now is a station; old log lines must not bring back a removed path
        has_nextdns = any("nextdns.io" in u for c in roles for u in c["upstreams"]) or any(
            "nextdns.io" in u for u in cfg.get("upstreams", []))
        crypt = self.dnscrypt()
        anon = crypt and bool(self.relay_routes)
        containers = (self.state.get("unraid") or {}).get("containers") or []
        for r in special:
            owner, box = self.owner_of(r["target"], containers)
            r["router"] = r["target"] in self.app.router_ips
            r["name"] = "Router" if r["router"] else (box or {}).get("name") or r["target"]
            r["running"] = None if box is None else box.get("state") == owner.get("state") == "running"
            samples = [v for u, s in route_samples.items() if upstream_host(u) == r["target"] for v in s]
            r["ms"] = percentile(samples, .5)
            r["count"] = sum(c for u, c in routes.items() if upstream_host(u) == r["target"]) + rw[r["target"]]
            leaves = self.exits.get((owner or {}).get("name")) if r.get("rewrite") else None
            if leaves:
                r["exit"] = {**leaves, "via": owner["name"],
                             "ok": owner.get("state") == "running" and "unhealthy" not in str(owner.get("status"))}
        guard = self.guard or {}
        chain, local_only = router_servers(self.state.get("router_dns") or [], guard.get("proxy"))
        router = [c["label"] + ("" if c["label"] == c["detail"] else " (" + c["detail"] + ")") for c in chain]
        plain = [c["server"] for c in chain if c["encrypted"] is False]
        crypt_live = self.crypt or {}
        crypt_servers = crypt_live.get("servers") or []
        hops = [{"id": "adguard", "state": "ok" if (self.state.get("adguard") or {}).get("running", True) else "bad",
                 "ms": percentile(all_ms, .5), "detail": "Filter · Cache"}]
        if resolved:
            state = "warn" if any(errors[u] for u in resolved) else "ok"
            detail = " · ".join(resolved)
            if crypt and crypt_live:
                running = crypt_live.get("status") == "running"
                state = "bad" if not running else "warn" if state == "warn" or crypt_live.get("warnings") else "ok"
                detail = " · ".join(filter(None, [
                    "läuft" if running else "Container " + (crypt_live.get("status") or "?"),
                    crypt_live.get("version") and "v" + crypt_live["version"],
                    crypt_live.get("live") is not None and f"{crypt_live['live']} Resolver erreichbar", detail]))
            hops.append({"id": "dnscrypt" if crypt else "quad9", "state": state,
                         "ms": percentile([ms for u in resolved for ms in route_samples[u]], .5), "detail": detail})
        if crypt:
            if anon:
                active = [s["relay"] for s in crypt_servers if s.get("relay")]
                relays = active or sorted({r for v in self.relay_routes.values() for r in v})
                hops.append({"id": "relay", "state": "ok" if active or not crypt_live else "warn", "ms": None,
                             "detail": ("aktiv: " if active else "") + " · ".join(relays)})
            rtts = [s["rtt"] for s in crypt_servers if s.get("rtt") is not None]
            ok_servers = [s for s in crypt_servers if s.get("ok") and not s.get("warn")]
            if not anon:
                res_state = "warn"
            elif not crypt_servers or len(ok_servers) == len(crypt_servers):
                res_state = "ok"
            else:
                res_state = "warn" if ok_servers else "bad"
            names = " · ".join(s["name"] + (f" {s['rtt']} ms" if s.get("rtt") is not None else "") for s in crypt_servers)
            hops.append({"id": "resolver", "state": res_state, "ms": min(rtts) if rtts else None,
                         "detail": (names or " · ".join(self.relay_routes)) if anon else "Resolver-Konfiguration fehlt"})
            if fallback:
                hops.append({"id": "quad9", "state": "ok", "ms": percentile([ms for u in fallback for ms in route_samples[u]], .5),
                             "detail": " · ".join(fallback)})
        if has_nextdns:
            hops.append({"id": "nextdns", "state": "warn" if errors["NextDNS"] else "ok",
                         "ms": percentile(route_samples["NextDNS"], .5), "detail": "Gerätespezifische Upstreams"})
        for r in special:
            if not r["router"]:
                leaves = r.get("exit")
                state = "bad" if r["running"] is False else "warn" if leaves and not leaves["ok"] else "ok"
                hops.append({"id": "sp:" + r["target"], "state": state, "ms": r["ms"],
                             "detail": " · ".join(r["domains"]) + " · für " + ", ".join(r["clients"]) + (
                                 " · Rewrite-Regel" if r.get("rewrite") else "") + (
                                 " · Ausgang " + " ".join(filter(None, [leaves["provider"], leaves["country"]])) if leaves else "")})
        if router:
            proxy_down = any(c["encrypted"] and c["running"] is False for c in chain)
            hops.append({"id": "router", "state": "warn" if plain or proxy_down else "ok", "ms": None, "detail": " → ".join(router)})
        total = sum(counts[k] for k in KINDS)
        return {"anonymized": anon, "dnscrypt": crypt, "recent": recent, "counts": {k: counts[k] for k in KINDS}, "hops": hops,
                "lat": lat, "routes": route_info, "qps": qps, "rev": live["rev"], "total": total,
                "p50": percentile(all_ms, .5), "p95": percentile(all_ms, .95),
                "cacheP50": percentile(all_hit, .5), "cacheP95": percentile(all_hit, .95),
                "upstreamP50": percentile(all_miss, .5), "upstreamP95": percentile(all_miss, .95),
                "types": types.most_common(), "hours": [{"t": h, "q": sum(b[k] for k in KINDS), "b": b["blocked"]}
                                                     for h, b in sorted(hours.items())],
                "routerQueries": counts["router"], "upstreamFallback": counts["upstream_fallback"],
                "router": router, "plaintext": plain, "size": self.size,
                "nextdns": has_nextdns, "upstreams": resolved, "fallback": fallback,
                "special": special, "rewrites": rewrites, "win": live["win"],
                "cacheBytes": cfg.get("cache_bytes"), "optimistic": cfg.get("optimistic"),
                "retention": cfg.get("retention"), "complete": self.pos is not None,
                "crypt": self.crypt, "routerChain": chain, "routerLocal": local_only,
                "routerReserve": next((c for c in chain if c["label"] != "AdGuard Home"), None),
                "guard": guard.get("rules"), "guardT": guard.get("t"),
                "agUpstreams": (self.state.get("adguard") or {}).get("upstreams") or []}
