"""Demo data for the notify feature (same shapes as backend/feat_notify.py)."""
import math

SETTINGS = {
    "channels": [
        {"id": "c1", "type": "ntfy", "url": "https://ntfy.example.org/netdash", "enabled": True, "token_set": True},
        {"id": "c2", "type": "discord", "url": "https://discord.example.org/api/webhooks/1/abc", "enabled": False, "token_set": False},
    ],
    "min_level": "warn", "kinds": {"new_device": False}, "cooldown_s": 300, "resolved": True,
    "quiet": {"enabled": True, "from": "23:00", "to": "07:00", "min_level": "bad"},
    "sources": {"gateway": True, "wireguard": True, "ipv6": True, "flaps": True, "pools": True, "services": True},
}


def full(devs, t):
    return {"channels": 1, "recent_failures": 0}


def _log(t):
    return [
        {"t": t - 120, "channel": "c1", "type": "ntfy", "title": "Switch port MGE3 is flapping", "kind": "link_flap", "resolved": False, "ok": True, "status": 200, "tries": 1},
        {"t": t - 3600, "channel": "c2", "type": "discord", "title": "WireGuard peer Laptop: no handshake for 7 min", "kind": "wireguard", "resolved": False, "ok": False, "error": "HTTP 404", "tries": 3},
        {"t": t - 7200, "channel": "c1", "type": "ntfy", "title": "Service ntopng stopped", "kind": "service", "resolved": False, "ok": True, "status": 200, "tries": 2},
    ]


def get(path, query, devs):
    import time
    t = int(time.time())
    if path == "settings":
        return SETTINGS
    if path == "log":
        return {"log": _log(t)}
    if path == "flaps":
        days = int(query.get("days") or 7)
        ev = []
        base = t - 2 * 3600
        for i in range(6):
            ev.append([base + i * 70, i % 2])
        ev2 = [[t - 3 * 86400, 0], [t - 3 * 86400 + 40, 1], [t - 86400, 0], [t - 86400 + 900, 1]]
        return {"days": days, "t": t, "ports": [
            {"port": "MGE3", "events": ev, "up": True, "flaps": len(ev)},
            {"port": "TE1", "events": ev2, "up": True, "flaps": len(ev2)}]}
    if path == "pools":
        day = 86400
        out = []
        for name, size, used, slope in (("tank", 21.8e12, 12.1e12, 0.045e12), ("ssd", 1.8e12, 1.6e12, 0.012e12)):
            hist = [[(t // day - 29 + i) * day, used - slope * (29 - i) + math.sin(i) * slope * 0.3] for i in range(30)]
            d = int((size - used) / slope)
            out.append({"name": name, "size": size, "used": used, "history": hist, "slope_per_day": slope, "days_to_full": d})
        return {"pools": out}
    return None
