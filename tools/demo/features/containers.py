"""Demo data for the container wiring card (made-up containers, ports and proxy entries)."""

ROWS = [
    ("grafana", "RUNNING", "grafana/grafana:latest", [(3000, 3000, "tcp")], "grafana.home.example.org", "192.168.1.1"),
    ("jellyfin", "RUNNING", "jellyfin/jellyfin:latest", [(8096, 8096, "tcp")], "jellyfin.home.example.org", None),
    ("nextcloud", "RUNNING", "nextcloud:stable", [(80, 8080, "tcp")], "cloud.home.example.org", "192.168.1.1"),
    ("paperless", "RUNNING", "paperless-ngx:latest", [(8000, 8010, "tcp")], None, None),
    ("vaultwarden", "RUNNING", "vaultwarden/server:latest", [(80, 8222, "tcp")], None, None),
    ("syncthing", "EXITED", "syncthing/syncthing:latest", [(8384, 8384, "tcp"), (22000, 22000, "tcp")], None, None),
    ("homepage", "RUNNING", "gethomepage/homepage:latest", [(3000, 3100, "tcp")], "homepage.home.example.org", "192.168.1.1"),
]


def full(devs, t):
    return None


def get(path, q, devs):
    if path in ("", "list"):
        return [{"name": n, "state": st, "image": img, "ports": [{"private": a, "public": b, "type": c} for a, b, c in ps],
                 "proxy_host": ph, "rewrite": rw, "suggested_host": n + ".home.example.org"}
                for n, st, img, ps, ph, rw in ROWS]
    return None
