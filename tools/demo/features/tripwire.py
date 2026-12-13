"""Demo data for the tripwire (same shapes as backend/feat_tripwire.py)."""
import time

NOW = time.time()
SETTINGS = {"enabled": True, "ports": [2323, 3389, 5900, 8291], "ifaces": []}


def _hits(devs):
    named = [d for d in devs if d.get("ip")][:3]
    out = []
    for i, d in enumerate(named):
        out.append({"t": int(NOW - 3600 * (2 + 5 * i)), "src": d["ip"], "mac": d["mac"], "device": d["name"],
                    "dst": "192.168.1.1", "port": (3389, 5900, 2323)[i]})
    out.append({"t": int(NOW - 3600 * 30), "src": "192.168.20.77", "mac": None, "device": None, "dst": "192.168.20.1", "port": 8291})
    return out


def full(devs, t):
    hits = _hits(devs)
    day = [h for h in hits if h["t"] > t - 86400]
    last = hits[0] if hits else None
    return {"enabled": SETTINGS["enabled"], "armed": 4 * 2 if SETTINGS["enabled"] else 0, "hits_24h": len(day),
            "last_hit": {"t": last["t"], "src": last["src"], "device": last["device"], "port": last["port"]} if last else None}


def get(path, query, devs):
    if path in ("status", ""):
        return {"settings": SETTINGS, "bound": [{"ip": ip, "port": p} for ip in ("192.168.1.1", "192.168.30.1") for p in SETTINGS["ports"]],
                "errors": [], "hits": _hits(devs), "interfaces": [{"device": "igb1", "ips": ["192.168.1.1"]}, {"device": "vlan30", "ips": ["192.168.30.1"]}]}
    return None
