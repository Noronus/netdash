"""Demo data for the heartbeat feature (made-up jobs and hosts, documentation names only)."""
import time

CHECKS = [  # id, name, period_s, grace_s, last ping ago, status
    (1, "Nightly backup", 86400, 3600, 5 * 3600, "ok"),
    (2, "ZFS scrub", 7 * 86400, 7200, 3 * 86400, "ok"),
    (3, "Certificate renewal", 86400, 1800, 30 * 3600, "late"),
    (4, "Photo sync", 3600, 300, 700, "fail"),
    (5, "Report mailer", 86400, 600, None, "new"),
]
CERTS = [("grafana.home.example.org", 4), ("nas.home.example.org", 19), ("media.home.example.org", 52),
         ("www.example.org", 71), ("git.home.example.org", 84)]


def _view(t):
    out = []
    for i, name, per, grace, ago, st in CHECKS:
        tok = "demo%02dxxxxxxxxxxxxxxxxxxxx" % i
        lp = int(t - ago) if ago is not None else None
        pings = [{"t": int(t - ago - k * per), "status": "ok", "body": ""} for k in range(5)] if ago is not None else []
        if st == "fail":
            pings[0].update(status="fail", body="rsync: connection unexpectedly closed (code 12)")
        out.append({"id": i, "name": name, "token": tok, "period_s": per, "grace_s": grace, "last_ping": lp,
                    "last_status": "fail" if st == "fail" else ("ok" if lp else None), "created": int(t - 20 * 86400),
                    "status": st, "path": "/api/pub/heartbeat/" + tok, "pings": pings})
    return out


def _certs(t):
    return [{"host": h, "source": "proxy", "not_after": int(t + d * 86400), "days": d, "error": None} for h, d in CERTS]


def full(devs, t):
    v = _view(time.time())
    return {"checks": [{"id": c["id"], "name": c["name"], "status": c["status"], "last_ping": c["last_ping"],
                        "period_s": c["period_s"]} for c in v],
            "certs_soon": sum(1 for _, d in CERTS if d < 30)}


def get(path, query, devs):
    if path in ("", "list"):
        return {"checks": _view(time.time())}
    if path == "certs":
        return {"certs": _certs(time.time())}
    return None
