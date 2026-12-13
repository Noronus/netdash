"""Demo data for the log pane: a small generated log per source; `after` is a line index here (the real one is a byte offset)."""
import time

NOW = time.time()
SRC = [("system", "System", 4210), ("resolver", "Resolver (Unbound)", 8120), ("gateways", "Gateways", 960),
       ("dhcp", "DHCP", 5320), ("wireguard", "WireGuard", 740), ("configd", "configd", 3050), ("netdash", "netdash", 2210)]
MSG = {
    "system": ["sshd[1201]: Accepted publickey for admin from 192.0.2.10 port 51122", "php-cgi[331]: /index.php: Successful login for user 'admin' from: 192.0.2.10",
               "kernel: arp: 192.168.1.50 moved from aa:bb:cc:00:11:22 to aa:bb:cc:00:11:33 on igb1", "filterlog[88]: block in on igb0: 203.0.113.9 > 198.51.100.4",
               "sshd[1305]: error: maximum authentication attempts exceeded for invalid user test from 203.0.113.7", "syslogd: warning: remote host unreachable"],
    "resolver": ["unbound[55]: [55:0] info: server stats for thread 0: 1243 queries", "unbound[55]: [55:0] warning: so-rcvbuf 1048576 was not granted", "unbound[55]: [55:0] info: validation failure <example.org. A IN>"],
    "gateways": ["dpinger[12]: WAN_DHCP 198.51.100.1: Alarm latency 95000us stddev 4000us loss 21%", "dpinger[12]: WAN_DHCP 198.51.100.1: Clear latency 11000us stddev 800us loss 0%"],
    "dhcp": ["dhcpd[77]: DHCPACK on 192.168.1.50 to aa:bb:cc:00:11:22 via igb1", "dhcpd[77]: DHCPREQUEST for 192.168.1.51 from aa:bb:cc:00:11:44 via igb1"],
    "wireguard": ["wireguard: wg0: peer 4f2a... handshake completed", "wireguard: wg0: peer 4f2a... keepalive timeout"],
    "configd": ["configd.py[44]: [3b2c] Executing action 'filter reload'", "configd.py[44]: error: action 'dns reload' failed"],
    "netdash": ["collector ok: dns_log", "warn: switch login slow (4.1 s)", "error: unraid: timed out"],
}


def _line(src, i):
    m = MSG[src]
    ts = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(NOW - (5000 - i) * 7))
    return "%s fw %s" % (ts, m[(i * 7 + i // 3) % len(m)])


def full(devs, t):
    return None


def get(path, q, devs):
    if path in ("", "sources"):
        return {"sources": [{"id": i, "label": l, "size": s} for i, l, s in SRC]}
    if path == "tail":
        src = q.get("src", "")
        if src not in MSG:
            raise ValueError("Unknown log source")
        total = 5000 + int((time.time() - NOW) / 3)
        after = q.get("after")
        start = max(0, total - int(q.get("lines", 200))) if after in (None, "") else min(int(after), total)
        lines = [_line(src, i) for i in range(start, min(total, start + 500))]
        g = (q.get("grep") or "").lower()
        if g:
            lines = [x for x in lines if g in x.lower()]
        return {"lines": lines[-int(q.get("lines", 200)):], "offset": start + len(lines) if not g else total, "size": total, "reset": False, "more": False}
    return None
