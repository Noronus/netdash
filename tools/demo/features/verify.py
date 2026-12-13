"""Demo data for the verify checklist (same shapes as backend/feat_verify.py)."""
import time

RESULTS = [
    ("gateway", "WAN gateway reachable", "pass", "WAN 203.0.113.1: 3/3 4.2 ms", 3010),
    ("inet4", "Internet IPv4", "pass", "1.1.1.1 5.1 ms, 9.9.9.9 6.3 ms answered", 2040),
    ("inet6", "Internet IPv6", "skip", "no global IPv6 address on a WAN interface", 2),
    ("dns", "DNS resolves on this box", "pass", "example.org resolved via AdGuard Home 127.0.0.1:53 12 ms, AdGuard Home 192.168.1.1:53 11 ms", 150),
    ("upstream", "Resolver upstream", "pass", "recursive (Unbound resolves from the root servers, no forwarding)", 5),
    ("leak", "DNS leak", "warn", "2 state(s) to port 53/853 from a WAN address: 198.51.100.53:53 (2)", 410),
    ("redirect", "Foreign DNS redirected", "warn", "no port 53 redirect: clients can bypass the DNS filter", 380),
    ("dot", "DoT blocked", "pass", "1 block rule(s) for port 853", 20),
    ("mtu", "MTU", "pass", "1500 bytes pass without fragmenting", 2020),
    ("wireguard", "WireGuard tunnels", "warn", "1 of 2 peer(s) without a recent handshake: Laptop Ben", 1),
    ("gatus", "Gatus endpoints", "pass", "all 4 endpoints ok", 1),
    ("clock", "Clock", "pass", "offset 1.8 ms to 192.0.2.123", 220),
    ("disk", "Disk space", "pass", "71 % free of 118.4 GB on /", 1),
    ("updates", "Pending updates", "pass", "1 update(s) pending: Access Point", 1),
]
_last = {"t": int(time.time()) - 900, "ms": 3400, "results": [dict(zip(("id", "title", "status", "detail", "ms"), r)) for r in RESULTS]}


def _summary():
    c = {"pass": 0, "warn": 0, "fail": 0, "skip": 0}
    for r in _last["results"]:
        c[r["status"]] += 1
    return {"t": _last["t"], "ms": _last["ms"], **c}


def full(devs, t):
    return _summary()


def get(path, query, devs):
    if path == "last":
        return _last
    return None


def post(path, body, devs):
    if path == "run":
        _last["t"] = int(time.time())
        return _last
    return None
