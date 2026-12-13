"""Read-only live log pane: seek-based tail of a fixed set of log files (the client only sends source ids)."""
import os

MAX_READ = 256 * 1024
MAX_LINES = 1000

# source id -> (label, candidate paths; the first existing one is used)
SOURCES = [
    ("system", "System", ["/var/log/system/latest.log"]),
    ("resolver", "Resolver (Unbound)", ["/var/log/resolver/latest.log"]),
    ("gateways", "Gateways", ["/var/log/gateways/latest.log"]),
    ("dhcp", "DHCP", ["/var/log/dhcpd/latest.log", "/var/log/kea/latest.log", "/var/log/dnsmasq/latest.log"]),
    ("wireguard", "WireGuard", ["/var/log/wireguard/latest.log"]),
    ("configd", "configd", ["/var/log/configd/latest.log"]),
    ("netdash", "netdash", ["/var/log/netdash/netdash.log"]),
    ("adguard", "AdGuard Home", ["/var/log/AdGuardHome.log", "/var/log/adguardhome.log",
                                 "/usr/local/AdGuardHome/AdGuardHome.log", "/var/log/adguardhome/latest.log"]),
]


def _path(sid):
    for i, _, cands in SOURCES:
        if i == sid:
            return next((p for p in cands if os.path.isfile(p)), None)
    raise ValueError("Unknown log source")


def tail(path, lines=200, after=None, grep=""):
    size = os.path.getsize(path)
    reset = False
    if after is None or after < 0 or after > size:
        reset = after is not None   # file rotated or truncated: start over
        start = max(0, size - MAX_READ)
        initial = True
    else:
        start = after
        initial = False
    with open(path, "rb") as f:
        f.seek(start)
        data = f.read(min(MAX_READ, size - start))
    more = False
    if initial:
        if start > 0:   # drop the partial first line
            nl = data.find(b"\n")
            if nl >= 0:
                data = data[nl + 1:]
                start += nl + 1
            else:
                start += len(data)
                data = b""
    else:
        more = start + len(data) < size
    end = data.rfind(b"\n")
    if end >= 0:
        consumed, text = end + 1, data[:end]
    elif more and len(data) >= MAX_READ:   # one line longer than the read window: skip it
        consumed, text = len(data), data
    else:                                   # incomplete last line: wait for its newline
        consumed, text = 0, b""
    out = text.decode("utf-8", "replace").split("\n") if text else []
    if grep:
        g = grep.lower()
        out = [ln for ln in out if g in ln.lower()]
    return {"lines": out[-lines:], "offset": start + consumed, "size": size, "reset": reset, "more": more}


class Feature:
    name = "syslog"

    def __init__(self, app):
        self.app = app

    def get(self, path, q, user):
        if path in ("", "sources"):
            out = []
            for sid, label, _ in SOURCES:
                p = _path(sid)
                if p:
                    out.append({"id": sid, "label": label, "size": os.path.getsize(p)})
            return {"sources": out}
        if path == "tail":
            p = _path(q.get("src", ""))
            if not p:
                raise ValueError("Log source not available")
            try:
                lines = max(1, min(MAX_LINES, int(q.get("lines", 200) or 200)))
                after = int(q["after"]) if q.get("after") not in (None, "") else None
            except ValueError:
                raise ValueError("Invalid number")
            try:
                return tail(p, lines, after, (q.get("grep") or "")[:200])
            except OSError:
                raise ValueError("Log file is not readable")
        return None
