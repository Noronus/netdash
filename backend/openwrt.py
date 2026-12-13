"""OpenWrt collectors using ubus, kernel counters and nlbwmon."""
import collections
import ipaddress
import json
import re
import shlex
import threading
import time

import local
from sshlink import sections


def decoded(raw, default):
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return default


def uci_rows(text, package):
    rows = {}
    for line in text.splitlines():
        lhs, sep, rhs = line.partition("=")
        parts = lhs.split(".")
        if not sep or len(parts) < 2 or parts[0] != package:
            continue
        if len(parts) == 2:
            rows[parts[1]] = {"type": rhs}
        elif parts[1] in rows:
            try:
                vals = shlex.split(rhs)
                rows[parts[1]][parts[2]] = " ".join(vals)
            except ValueError:
                continue
    return rows


NETWORK = r"""
echo @interfaces; ubus call network.interface dump
echo @addresses; ip -j address show
echo @neighbors; ip -j neigh show
echo @leases; cat /tmp/dhcp.leases 2>/dev/null
echo @leases6; ubus call luci-rpc getDHCPLeases '{}' 2>/dev/null
echo @hosts; uci -q show dhcp | grep -E '^dhcp\.(@host\[[0-9]+\]|[^.]+=(host)$)'
echo @trunk; ubus call network.device status '{"name":"lan1"}'
echo @modem; ping -c 1 -W 1 192.168.100.1 2>/dev/null
echo @wanping; gw=$(ip -4 route show default | awk '/default via/{print $3;exit}'); [ -z "$gw" ] || ping -4 -c 1 -W 1 "$gw" 2>/dev/null
echo @wan6ping; gw=$(ip -6 route show default | awk '/default via/{print $3;exit}'); [ -z "$gw" ] || ping -6 -I eth1 -c 1 -W 1 "$gw" 2>/dev/null
echo @dns; uci -q get dhcp.@dnsmasq[0].server
echo @end
"""
COUNTERS = r"""
echo @if; cat /proc/net/dev
echo @nl; nlbw -c json -g mac,ip; echo
echo @cpu; head -n1 /proc/stat
echo @load; cat /proc/loadavg
echo @uptime; cat /proc/uptime
echo @memory; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
echo @temp; for t in /sys/class/thermal/thermal_zone*/temp; do [ ! -r "$t" ] || cat "$t"; done
echo @states; cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null
echo @end
"""
RADIOS = r"""
for ap in $(ubus list 'hostapd.*'); do
    dev=$\{ap#hostapd.}
    id=$(echo "$dev" | tr '-' '_')
    echo "@radio_$id"; ubus call iwinfo info "{\"device\":\"$dev\"}"
    echo "@clients_$id"; ubus call "$ap" get_clients
    echo "@assoc_$id"; ubus call iwinfo assoclist "{\"device\":\"$dev\"}"
done
echo @end
""".replace("\\{", "{")


NLBW_REFRESH = 30  # seconds, nlbwmon `refresh_interval` on the Router


class OpenWrt:
    def __init__(self, app, ssh):
        self.app = app
        self.ssh = ssh
        self.state = app.state
        self.board = {}
        self.sqm = {}
        self.previous = {}
        self.cpu_previous = None
        self.snapshot_t = 0
        self.seeded = False
        self.if_hist = collections.defaultdict(lambda: collections.deque(maxlen=450))
        self.dev_hist = collections.defaultdict(lambda: collections.deque(maxlen=450))
        self.cpu_hist = collections.deque(maxlen=450)
        self.by_dev = {}
        self.own_ips = set()
        self.wan_devs = set()
        self.nlbw = {}
        self.nlbw_ip4 = {}
        self.dev_rate = {}
        self.wifi_seen = {}

    def children(self):
        return {n: i["children"] for n, i in self.by_dev.items() if i.get("children")}

    def descr(self, dev):
        return self.by_dev.get(dev, {}).get("descr", dev)

    def interface_history(self):
        return {key: list(value) for key, value in self.if_hist.copy().items()}

    def device_history(self, mac):
        return list(self.dev_hist[mac])

    def slow(self):
        read = sections(self.ssh.command(
            "echo @board; ubus call system board; echo @sqm; uci -q show sqm; "
            "echo @wireguard; wg show all latest-handshakes 2>/dev/null; echo @end"))
        self.board = decoded(read.get("board"), {})
        self.sqm = next((r for r in uci_rows(read.get("sqm", ""), "sqm").values()
                         if r.get("type") == "queue"), {})
        self.state.put("wireguard", [])

    def network(self):
        read = sections(self.ssh.command(NETWORK))
        logical = decoded(read.get("interfaces"), {}).get("interface", [])
        addresses = {x["ifname"]: x for x in decoded(read.get("addresses"), [])}
        interfaces = {}
        gateways = []
        public = {}
        label = {"wan": "WAN", "wan6": "WAN6", "lan": "Server-LAN", "client": "Client-WLAN",
                 "guest": "Gäste", "loopback": "Loopback"}
        trunk = decoded(read.get("trunk"), {})
        vlans = []
        self.wan_devs = {i.get("l3_device") or i.get("device") for i in logical if i["interface"] in ("wan", "wan6")}
        for i in logical:
            name = i["interface"]
            dev = i.get("l3_device") or i.get("device")
            if not dev:
                continue
            wan = name in ("wan", "wan6")
            v4 = [a for a in i.get("ipv4-address", []) if a.get("address")]
            v6 = [a for a in i.get("ipv6-address", []) if a.get("address")]
            v6 += [{**p["local-address"], "mask": p["mask"]} for p in i.get("ipv6-prefix-assignment", [])
                   if p.get("local-address", {}).get("address")]
            cidrs = lambda addr: [f'{a["address"]}/{a["mask"]}' for a in addr]
            nets = [str(ipaddress.ip_network(a, strict=False)) for a in cidrs(v4 + v6)]
            match = re.fullmatch(r"br-lan\.(\d+)", dev)
            vlan = int(match[1]) if match else None
            if vlan:
                vlans.append(dev)
            key = dev + ":6" if name == "wan6" else dev
            interfaces[key] = {
                "device": key, "netif": dev, "ifname": name, "descr": label.get(name, name),
                "nets": nets, "wan": wan, "kind": "wan" if wan else "vlan" if vlan else
                "loopback" if dev == "lo" else "vpn" if i.get("proto") == "wireguard" else "net",
                "vlan": vlan, "parent": "lan1" if vlan else None,
                "status": "up" if i.get("up") else "down", "addr4": ", ".join(cidrs(v4)),
                "addr6": ", ".join(cidrs(v6) + cidrs(i.get("ipv6-prefix", []))),
            }
            if name == "wan" and v4:
                public["ipv4"] = v4[0]["address"]
            if name == "wan6":
                public["ipv6_prefix"] = next(iter(cidrs(i.get("ipv6-prefix", []))), None)
            if wan:
                gw = next((r["nexthop"] for r in i.get("route", []) if not r.get("mask") and r.get("nexthop")), "")
                up = i.get("up") and bool(gw)
                probe = read.get(name + "ping", "")
                delay = re.search(r"(?:round-trip|rtt).*?=\s*[\d.]+/([\d.]+)", probe)
                loss = re.search(r"(\d+)% packet loss", probe)
                gateways.append({"name": name.upper(), "address": gw, "status": "online" if up else "offline",
                                 "status_translated": "Online" if up else "Offline",
                                 "loss": loss[1] + " %" if loss else "", "delay": delay[1] + " ms" if delay else "",
                                 "stddev": "", "monitor": gw})
        for dev, info in addresses.items():
            if dev in interfaces or not re.fullmatch(r"lan\d+|wg[\w.-]+|tailscale\d+", dev):
                continue
            trunk_port = dev == "lan1"
            interfaces[dev] = {"device": dev, "netif": dev, "ifname": dev,
                               "descr": "lan1 · Switch-Trunk" if trunk_port else dev, "nets": [], "wan": False,
                               "kind": "port" if dev.startswith("lan") else "vpn",
                               "children": vlans if trunk_port else [],
                               "status": "up" if "LOWER_UP" in info.get("flags", []) else "down",
                               "media": trunk.get("speed") if trunk_port else None}
        self.by_dev = interfaces
        self.own_ips = {a["local"] for x in addresses.values() for a in x.get("addr_info", [])}
        self.app.devices.own_macs = {x["address"].lower() for x in addresses.values()
                                     if local.norm_mac(x.get("address"))}
        self.state.put("interfaces", list(interfaces.values()))
        self.state.put("gateways", gateways)
        modem = re.search(r"(?:round-trip|rtt).*?=\s*[\d.]+/([\d.]+)", read.get("modem", ""))
        self.state.put("modem", {"ip": "192.168.100.1", "reachable": bool(modem),
                                 "ms": float(modem[1]) if modem else None})
        self.state.put("public_ip", public)
        self.state.put("router_dns", read.get("dns", "").split())
        self.app.devices.populate(read)

    def wifi(self):
        if not self.app.enabled("wifi"):
            self.state.put("unifi", {})
            self.state.fail("wifi", "disabled")
            return
        read = sections(self.ssh.command(RADIOS +
            r"echo @config; uci show wireless | grep -E '^wireless\.[^.]+=(wifi-iface|wifi-device)$|\.(ssid|disabled|device|macfilter|maclist)='; echo @end"))
        clients, aps, wlans, radios = {}, [], {}, []
        t = int(time.time())
        for key, raw in read.items():
            if not key.startswith("radio_"):
                continue
            info = decoded(raw, {})
            bssid = local.norm_mac(info.get("bssid"))
            ssid = info.get("ssid")
            if not bssid or not ssid:
                continue
            suffix = key[6:]
            band = "ng" if info.get("frequency", 0) < 3000 else "na"
            radio = "2,4 GHz" if band == "ng" else "5 GHz"
            guest = "guest" in ssid.lower()
            aps.append({"mac": bssid, "name": f"Router · {radio}", "type": "uap", "model": "Router",
                        "state": 1, "radio_table_stats": [], "num_sta": 0})
            wlan = wlans.setdefault(ssid, {"id": ssid, "name": ssid, "enabled": True, "hidden": False,
                                           "security": "wpa" if info.get("encryption", {}).get("enabled") else "open",
                                           "wpa": " / ".join(str(v) for v in info.get("encryption", {}).get("wpa", [])),
                                           "bands": [], "guest": guest, "has_pass": False})
            wlan["bands"].append(band)
            associated = {e["mac"].lower(): e for e in decoded(read.get("assoc_" + suffix), {}).get("results", [])}
            current = decoded(read.get("clients_" + suffix), {}).get("clients", {})
            for m, client in current.items():
                mac = local.norm_mac(m)
                if not mac or not client.get("assoc", True):
                    continue
                a = associated.get(mac, {})
                since = self.wifi_seen.get(mac, t)
                clients[mac] = {
                    "mac": mac, "wired": False, "essid": ssid, "ap_mac": bssid, "radio": band, "channel": info.get("channel"),
                    "signal": a.get("signal", client.get("signal")), "rssi": a.get("signal"),
                    "tx_rate": (a.get("tx") or {}).get("rate") or (client.get("rate") or {}).get("tx"),
                    "rx_rate": (a.get("rx") or {}).get("rate") or (client.get("rate") or {}).get("rx"),
                    "uptime": a.get("connected_time") or max(1, t - since), "assoc_time": since, "guest": guest,
                    "proto": info.get("htmode"),
                    "device": suffix.replace("_", "-"),
                }
            aps[-1]["num_sta"] = sum(c["ap_mac"] == bssid for c in clients.values())
            radios.append({"name": suffix.replace("_", "-"), "band": radio, "ssid": ssid,
                           "channel": info.get("channel"), "width": info.get("htmode"),
                           "clients": aps[-1]["num_sta"], "noise": info.get("noise")})
        blocked = set()
        for row in uci_rows(read.get("config", ""), "wireless").values():
            if row.get("macfilter") == "deny":
                blocked.update(mac.lower() for mac in row.get("maclist", "").split())
            ssid = row.get("ssid")
            if row.get("type") == "wifi-iface" and ssid not in wlans and ssid:
                wlans[ssid] = {"id": ssid, "name": ssid, "enabled": row.get("disabled") != "1",
                               "hidden": False, "security": "", "wpa": "", "bands": [], "guest": "guest" in ssid,
                               "has_pass": False}
        self.wifi_seen = {m: self.wifi_seen.get(m, t) for m in clients}
        self.state.put("unifi", {"clients": clients, "devices": aps, "wlans": list(wlans.values()), "blocked": sorted(blocked)})
        self.state.put("wifi", radios)

    def counters(self):
        read = sections(self.ssh.command(COUNTERS))
        t = time.time()
        bandwidth = decoded(read.get("nl"), {})
        # Grouped by MAC and IP: the totals are summed per MAC, the per-IP rows tell which IPv4 a
        # device used even after its lease and ARP entry are gone (IPv6-only neighbours).
        nlbw, ip4 = {}, {}
        for row in bandwidth.get("data", []):
            r = dict(zip(bandwidth.get("columns", []), row))
            mac = local.norm_mac(r.get("mac"))
            if not mac or mac == "00:00:00:00:00:00":
                continue
            total = nlbw.setdefault(mac, {"mac": mac, "conns": 0, "rx_bytes": 0, "rx_pkts": 0, "tx_bytes": 0, "tx_pkts": 0})
            for k in ("conns", "rx_bytes", "rx_pkts", "tx_bytes", "tx_pkts"):
                total[k] += r.get(k) or 0
            if r.get("ip") and ":" not in r["ip"]:
                ip4.setdefault(mac, []).append((r.get("rx_bytes", 0) + r.get("tx_bytes", 0), r["ip"]))
        self.nlbw = nlbw
        self.nlbw_ip4 = {m: max(v)[1] for m, v in ip4.items()}
        rates = {"devices": {}, "interfaces": {}}
        counters = {name.strip(): (int(values.split()[0]), int(values.split()[8]))
                    for line in read.get("if", "").splitlines() if ":" in line
                    for name, values in [line.split(":", 1)]}
        # All rates are bytes per second, like the OPNsense collectors; the UI converts to bit/s.
        for name, i in self.by_dev.items():
            rx, tx = counters.get(i["netif"], (0, 0))
            dr, dt, age = self.delta("if:" + name, t, rx, tx)
            rates["interfaces"][name] = {"rx": dr / age, "tx": dt / age}
            self.if_hist[name].append((round(t), dr / age, dt / age))
            if dr or dt:
                self.app.acc_if.add(name, t, dr, dt)
        for mac, data in self.nlbw.items():
            up, down, _ = self.delta("mac:" + mac, t, data["tx_bytes"], data["rx_bytes"])
            r = self.device_rate(mac, t, up, down)
            rates["devices"][mac] = {"up": r[0], "down": r[1], "conns": data["conns"]}
            self.dev_hist[mac].append((round(t), r[0], r[1]))
            if up or down:
                self.app.acc_dev.add(mac, t, up, down)
        self.carry_over(t, counters)
        mem = {line.split(":")[0]: int(line.split()[1]) * 1024 for line in read.get("memory", "").splitlines()}
        cpu_times = [int(v) for v in read.get("cpu", "").split()[1:9]]
        cpu = None
        if len(cpu_times) >= 5:
            total, idle = sum(cpu_times), cpu_times[3] + cpu_times[4]
            if self.cpu_previous and total > self.cpu_previous[0]:
                cpu = round((1 - (idle - self.cpu_previous[1]) / (total - self.cpu_previous[0])) * 100, 1)
                self.cpu_hist.append((round(t), cpu))
            self.cpu_previous = (total, idle)
        uptime = int(float((read.get("uptime") or "0").split()[0]))
        states = int(read.get("states") or 0)
        rates["states"] = states
        self.state.put("traffic", rates)
        self.state.put("system", {"model": self.board.get("model") or "Router", "os": self.board.get("release", {}).get("description"),
                                  "cpu": cpu, "cores": 4, "cpu_hist": list(self.cpu_hist), "uptime": uptime,
                                  "boot": int(t) - uptime, "load": [float(v) for v in read.get("load", "").split()[:3]],
                                  "mem_total": mem.get("MemTotal", 0),
                                  "mem_used": mem.get("MemTotal", 0) - mem.get("MemAvailable", 0),
                                  "temps": [{"sensor": f"SoC {i + 1}", "c": int(v) / 1000}
                                            for i, v in enumerate(read.get("temp", "").splitlines()) if v.isdigit()],
                                  "arc": 0, "disk_total": 0, "disk_used": 0, "pf_states": states, "sqm": self.sqm})

    def carry_over(self, t, counters):
        """Keep "today" complete across dashboard restarts. The router counters (nlbwmon per MAC,
        /proc/net/dev per interface) keep running while netdash is down, so the first poll after a
        start books the bytes since the last saved snapshot. A gap that crosses midnight is split
        by time; a counter that went backwards (router reboot, new nlbwmon period) is skipped."""
        current = {"mac:" + m: (d["tx_bytes"], d["rx_bytes"]) for m, d in self.nlbw.items()}
        current.update({"if:" + n: counters.get(i["netif"], (0, 0)) for n, i in self.by_dev.items()})
        db = self.app.db
        if not self.by_dev or not self.nlbw:
            return
        if not self.seeded:
            self.seeded = True
            if not db.kv_get("traffic_since"):
                db.kv_set("traffic_since", int(t))
            snap = db.kv_get("router_counters") or {}
            then = snap.get("t") or 0
            lt = time.localtime(t)
            midnight = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))
            if 0 < then < t and t - then < 3 * 86400:
                share = 1.0 if then >= midnight else max(0.0, (t - midnight) / (t - then))
                for key, (a, b) in current.items():
                    old = snap.get("c", {}).get(key)
                    if not old or a < old[0] or b < old[1] or not share:
                        continue
                    da, dbb = int((a - old[0]) * share), int((b - old[1]) * share)
                    if not (da or dbb):
                        continue
                    kind, _, name = key.partition(":")
                    if kind == "mac":
                        self.app.acc_dev.add(name, t, da, dbb)
                    else:
                        self.app.acc_if.add(name, t, da, dbb)
        if t - self.snapshot_t >= 60:
            self.snapshot_t = t
            db.kv_set("router_counters", {"t": int(t), "c": current})

    def device_rate(self, mac, t, up, down):
        """nlbwmon only refreshes its counters every `refresh_interval` (30 s here), so a 3 s poll sees
        one large step and zeros in between. Spread each step over the time since the previous step
        and hold that rate until the next one, so the overview and the device list show a steady rate
        from the first refresh on."""
        last_t, held = self.dev_rate.get(mac, (None, (0, 0)))
        if up or down:
            span = t - last_t if last_t else NLBW_REFRESH
            held = (up / max(span, 3), down / max(span, 3))
            self.dev_rate[mac] = (t, held)
        elif last_t is None or t - last_t > 2.5 * NLBW_REFRESH:
            held = (0, 0)
            self.dev_rate[mac] = (last_t, held)
        return held

    def delta(self, key, t, a, b):
        older = self.previous.get(key)
        self.previous[key] = (t, a, b)
        if older and min(a - older[1], b - older[2]) >= 0:
            return a - older[1], b - older[2], max(t - older[0], .1)
        return 0, 0, 1


class OpenWrtDevices(local.Devices):
    def __init__(self, app, ifaces):
        super().__init__(app.state, app.db, ifaces, None)
        self.app = app
        self.refresh_lock = threading.Lock()

    def collect(self):
        # Local metadata changes become visible immediately without a second network poll.
        devices = self.state.get("devices") or {}
        out = {}
        with self.refresh_lock:
            for mac, dev in devices.items():
                m = self.meta.get(mac, {})
                out[mac] = {**dev, "custom_name": m.get("name"), "icon": m.get("icon"), "place": m.get("place"),
                            "note": m.get("note"), "name": m.get("name") or dev.get("hostname") or dev["ip"] or mac}
            self.state.put("devices", out)

    def populate(self, read):
        with self.refresh_lock:
            self._populate(read)

    def _populate(self, read):
        t = int(time.time())
        records = collections.defaultdict(lambda: {"ipv4": [], "ipv6": [], "alive": False})
        names = self.state.get("dns_names") or {}
        containers = self.state.get("unraid") or {}
        host_ip = containers.get("ip")
        owned = {ip for c in containers.get("containers", []) for ip in c.get("ips", [])}
        neighbors = decoded(read.get("neighbors"), [])
        host_mac = next((local.norm_mac(n.get("lladdr")) for n in neighbors if n.get("dst") == host_ip), None)
        ip_map = {ip: host_mac for ip in owned if host_mac}
        ip_if = {}

        def add(mac, ip=None, dev=None, active=False, name=None, **fields):
            mac = local.norm_mac(mac)
            if not mac or mac in self.own_macs:
                return
            if ip:
                try:
                    addr = ipaddress.ip_address(ip)
                except ValueError:
                    return
                ip = str(addr)
                ip_map[ip] = mac
                if ip in owned and mac == host_mac and ip != host_ip:
                    return
                ip_if[ip] = dev
                ips = records[mac]["ipv" + str(addr.version)]
                if ip not in ips:
                    ips.append(ip)
            d = records[mac]
            d["alive"] = d["alive"] or active
            if dev:
                d["netif"] = dev
            if name and name != "*":
                d["hostname"] = name
            d.update(fields)

        for n in neighbors:
            dev, ip = n.get("dev"), n.get("dst")
            if dev not in self.ifaces.by_dev or dev in self.ifaces.wan_devs:
                continue
            add(n.get("lladdr"), ip, dev, bool(set(n.get("state", [])) & {"REACHABLE", "DELAY", "PROBE"}))
        for line in read.get("leases", "").splitlines():
            parts = line.split()
            if len(parts) >= 4 and parts[0].isdigit():
                expiry, mac, ip, name = parts[:4]
                add(mac, ip, None, False, name, dhcp="dynamic", lease_expire=int(expiry) or None)
        leases6 = decoded(read.get("leases6"), {}).get("dhcp6_leases", {})
        for values in leases6.values() if isinstance(leases6, dict) else []:
            for lease in values if isinstance(values, list) else []:
                for address in lease.get("ip6addrs", []):
                    add(lease.get("macaddr"), str(address).split("/")[0], None, False, lease.get("hostname"))
        static = uci_rows(read.get("hosts", ""), "dhcp")
        for row in static.values():
            if row.get("type") == "host":
                for mac in row.get("mac", "").split():
                    add(mac, row.get("ip"), None, False, row.get("name"), dhcp="static")
        wifi = (self.state.get("unifi") or {}).get("clients", {})
        old = self.state.get("devices") or {}
        for mac in wifi:
            add(mac, active=True)
        for mac, prev in old.items():
            if mac not in records:
                add(mac, prev.get("ip"), prev.get("netif"), False, prev.get("hostname"))
        for mac, m in self.meta.items():
            if mac not in records:
                add(mac, m.get("last_ip"), m.get("last_if"), False, m.get("last_name"))
        # A device seen only through an IPv6 neighbour entry (lease and ARP entry expired) keeps the
        # IPv4 it last used according to nlbwmon or the device table, so it shows up under its known
        # name and address instead of as a separate "2001:db8:…" device.
        taken = {ip for d in records.values() for ip in d["ipv4"]}
        for mac, d in records.items():
            if d["ipv4"] or not d["ipv6"] or mac == host_mac:
                continue
            last = self.meta.get(mac, {}).get("last_ip") or ""
            fallback = self.ifaces.nlbw_ip4.get(mac) or (last if last.count(".") == 3 else None)
            if fallback and fallback not in taken:
                d["ipv4"].append(fallback)
                taken.add(fallback)
                ip_map.setdefault(fallback, mac)
        batch = []
        for mac, d in records.items():
            m = self.meta.setdefault(mac, {})
            prior = old.get(mac, {})
            v4, v6 = d["ipv4"], d["ipv6"]
            primary = host_ip if mac == host_mac else next(iter(v4 + sorted(v6, key=lambda x: x.startswith("fe80:"))), None)
            netif = d.get("netif") or prior.get("netif") or m.get("last_if")
            if not netif and primary:
                a = ipaddress.ip_address(primary)
                netif = next((n for n, i in self.ifaces.by_dev.items() if not i["wan"] and
                              any(a in ipaddress.ip_network(c) for c in i["nets"])), None)
            net = self.ifaces.by_dev.get(netif, {})
            hostname = next((names[ip] for ip in v4 + v6 if ip in names), None) or (
                "Unraid" if mac == host_mac else d.get("hostname") or m.get("last_name"))
            active = d.pop("alive")
            if prior.get("wifi_known") and mac not in wifi:
                active = False
            first = m.get("first_seen") or t
            last = t if active else m.get("last_seen") or t
            online_since = (m.get("online_since") if prior.get("online") else None) or t if active else None
            d.update(mac=mac, ip=primary, netif=netif, network=net.get("descr"), networks=net.get("nets", []),
                     hostname=hostname, custom_name=m.get("name"), name=m.get("name") or hostname or primary or mac,
                     icon=m.get("icon"), place=m.get("place"), note=m.get("note"), vendor=self.vendor(mac),
                     online=active, first_seen=first, last_seen=last, online_since=online_since,
                     private_mac=bool(int(mac[:2], 16) & 2), wifi_known=mac in wifi or prior.get("wifi_known", False),
                     containers=[c["name"] for c in containers.get("containers", []) if c.get("ips") and mac == host_mac])
            m.update(first_seen=first, last_seen=last, online_since=online_since, last_ip=primary, last_if=netif,
                     last_name=hostname)
            batch.append((mac, first, last, online_since, primary, netif, hostname))
        self.db.many("INSERT INTO device(mac,first_seen,last_seen,online_since,last_ip,last_if,last_name) "
                     "VALUES(?,?,?,?,?,?,?) ON CONFLICT(mac) DO UPDATE SET first_seen=excluded.first_seen, "
                     "last_seen=excluded.last_seen, online_since=excluded.online_since, last_ip=excluded.last_ip, "
                     "last_if=excluded.last_if,last_name=excluded.last_name", batch)
        with self.lock:
            self.ip2mac, self.ip_if = ip_map, ip_if
            self.mac_if = {m: d["netif"] for m, d in records.items() if d["netif"]}
        self.state.put("devices", dict(records))
