"""Docker-to-DNS/proxy wiring: which Unraid container has a reverse proxy entry and a DNS rewrite.

Read-only. Ports and labels come from a separate GraphQL query (every 5 min, using the Unraid client
settings of app.unraid); containers, states and images come from the regular Unraid collector.
"""
import re
import threading
import time

from remote import http_json

PORTS_Q = "{ docker { containers { names ports { privatePort publicPort type } labels } } }"
PORTS_Q_PLAIN = "{ docker { containers { names ports { privatePort publicPort type } } } }"


def slug(name):
    return re.sub(r"[^a-z0-9-]", "-", (name or "").lower()).strip("-")


class Feature:
    name = "containers"

    def __init__(self, app):
        self.app = app
        self.lock = threading.Lock()
        self.ports = {}      # container name -> [{private, public, type}]
        self.labels = {}
        self.proxy = None    # (entries, suffix)
        self.at = 0

    def start(self):
        self.app.every("containers_wiring", 300, self.refresh, 45)

    def _query(self):
        cfg = getattr(self.app.unraid, "cfg", None) or {}
        if not cfg.get("key") or not cfg.get("url"):
            return []
        for q in (PORTS_Q, PORTS_Q_PLAIN):
            r = http_json(cfg["url"], method="POST", data={"query": q}, headers={"x-api-key": cfg["key"]}, timeout=15)
            if r.get("data") and not r.get("errors"):
                return r["data"]["docker"]["containers"] or []
        return []

    def refresh(self):
        ports, labels = {}, {}
        for c in self._query():
            n = (c.get("names") or ["?"])[0].lstrip("/")
            seen, lst = set(), []
            for p in c.get("ports") or []:
                k = (p.get("privatePort"), p.get("publicPort"), p.get("type"))
                if k not in seen:
                    seen.add(k)
                    lst.append({"private": k[0], "public": k[1], "type": k[2]})
            ports[n] = lst
            if isinstance(c.get("labels"), dict):
                labels[n] = c["labels"]
        proxy = None
        if self.app.proxy:
            try:
                entries = self.app.proxy.list()
                proxy = (entries, self.app.proxy.suffix(entries))
            except Exception:
                proxy = self.proxy
        with self.lock:
            self.ports, self.labels, self.proxy, self.at = ports, labels, proxy, time.time()

    def _match(self, name, ports, entries, un_ip):
        s = slug(name)
        for e in entries:
            if (e["domain"] or "").split(".")[0] == s:
                return e
        pub = {str(p["public"]) for p in ports if p.get("public")}
        for e in entries:
            if pub and str(e.get("port")) in pub and (not un_ip or e.get("host") == un_ip):
                return e
        return None

    def list(self):
        if not self.at:
            self.refresh()
        un = self.app.state.get("unraid") or {}
        with self.lock:
            ports, proxy = self.ports, self.proxy
        entries, suffix = proxy or ([], "")
        out = []
        for c in un.get("containers") or []:
            ps = [p for p in ports.get(c["name"], []) if p.get("public")]
            e = self._match(c["name"], ps, entries, un.get("ip"))
            out.append({"name": c["name"], "state": c.get("state"), "image": c.get("image"), "ports": ps,
                        "proxy_host": e["domain"] if e else None, "rewrite": e.get("rewrite") if e else None,
                        "suggested_host": slug(c["name"]) + suffix})
        return out

    def full(self):
        return None

    def get(self, path, q, user):
        if path in ("", "list"):
            return self.list()
        return None
