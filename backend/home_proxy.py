"""Nginx Proxy Manager API adapter, with read-only SQLite discovery over the VPS jump."""
import ipaddress
import json
import shlex
from urllib.parse import urlsplit
import threading
import time

import proxy

NPM_QUERY = """
SELECT id,domain_names,forward_host,forward_port,forward_scheme,certificate_id,ssl_forced,
       allow_websocket_upgrade,locations,enabled,meta FROM proxy_host WHERE is_deleted=0 ORDER BY id
"""


class NpmProxy(proxy.Proxy):
    def __init__(self, app, config, adguard_cfg):
        super().__init__(None, None, adguard_cfg, config.get("answer_ip"))
        self.app = app
        self.config = config
        self.auth_lock = threading.Lock()
        self.auth_cache = (0, "")
        self.cache = (0, [])

    def vps_local_url(self):
        """The NPM admin API is plain HTTP, so curl runs on the VPS and may only talk to an address
        that belongs to the VPS itself. Nothing on the dashboard host ever connects to this URL."""
        url = str(self.config.get("url") or "").strip().rstrip("/")
        if not url:
            raise RuntimeError("NPM-API ist nicht eingerichtet")
        parts = urlsplit(url)
        try:
            host = ipaddress.ip_address((parts.hostname or "").strip("[]"))
            port = parts.port
        except ValueError:
            host = None
        if parts.scheme not in ("http", "https") or host is None or parts.path or parts.query or parts.username:
            raise RuntimeError("NPM-URL muss eine IP-Adresse des VPS sein, z. B. http://127.0.0.1:81")
        return url, str(host)

    def request(self, method, path, data=None, token=None):
        url, host = self.vps_local_url()
        lines = [
            "silent", "show-error", "fail", "max-time = 15", "proto = \"=http,https\"",
            "url = " + json.dumps(url.rstrip("/") + "/api" + path, ensure_ascii=False),
            "request = " + json.dumps(method),
            "header = \"Content-Type: application/json\"",
        ]
        if token:
            lines.append("header = " + json.dumps("Authorization: Bearer " + token))
        if data is not None:
            lines.append("data-binary = " + json.dumps(json.dumps(data, ensure_ascii=False), ensure_ascii=False))
        # `ip route get` answers "local ..." only for addresses the VPS kernel delivers to itself
        # (127.0.0.1, or the NPM admin bind on the VPS's own wg0 address). Any other address would
        # leave the VPS, so the credentials are never sent in that case.
        check = ("ip route get %s | grep -q '^local ' || { echo 'NPM-Adresse liegt nicht auf dem VPS' >&2; exit 3; }"
                 % shlex.quote(host))
        raw = self.app.vps.shell(check + "; exec curl --config -", stdin="\n".join(lines) + "\n", timeout=20)
        return json.loads(raw) if raw.strip() else {}

    def token(self):
        with self.auth_lock:
            t, value = self.auth_cache
            if t > time.time():
                return value
            data = self.request("POST", "/tokens", {"identity": self.config["user"], "secret": self.config["pass"]})
            token = data["token"]
            self.auth_cache = (time.time() + 900, token)
            return token

    def configured(self):
        if not (self.config.get("user") and self.config.get("pass")):
            return False
        try:
            self.vps_local_url()
        except RuntimeError:
            return False
        return True

    def api(self, method, path, data=None):
        return self.request(method, path, data, self.token())

    def rows(self):
        if self.configured():
            return self.api("GET", "/nginx/proxy-hosts")
        db = self.config.get("db")
        if not db:
            raise RuntimeError("not configured")
        raw = self.app.vps.shell(shlex.join(["sqlite3", "-readonly", "-json", db, NPM_QUERY]))
        rows = json.loads(raw or "[]")
        for row in rows:
            for k in ("domain_names", "locations", "meta"):
                row[k] = json.loads(row[k] or ("{}" if k == "meta" else "[]"))
        return rows

    def list(self):
        t, cached = self.cache
        if time.time() - t < 15:
            return cached
        rws = self.rewrites()
        rows = self.rows()
        out = []
        for row in rows:
            key = str(row["id"])
            tls = row["forward_scheme"] == "https"
            host, port = row["forward_host"], row["forward_port"]
            websocket = bool(row["allow_websocket_upgrade"])
            entries = [{"uuid": key + "/root", "path": "/", "tls": tls, "websocket": websocket,
                        "servers": [{"uuid": key, "host": host, "port": port}]}]
            for i, loc in enumerate(row.get("locations") or []):
                k = key + "/" + str(i)
                entries.append({"uuid": k, "path": loc.get("path") or "/", "tls": loc.get("forward_scheme") == "https",
                                "servers": [{"uuid": k, "host": loc.get("forward_host"), "port": loc.get("forward_port")}]})
            for domain in row.get("domain_names") or []:
                out.append({"uuid": key + ":" + domain, "domain": domain, "certificate": row.get("certificate_id") or None,
                            "https_only": bool(row["ssl_forced"]), "host": host, "port": port, "https": tls,
                            "websocket": websocket, "locations": entries, "rewrite": rws.get(domain),
                            "enabled": bool(row.get("enabled")), "writable": self.configured()})
        out.sort(key=lambda r: r["domain"])
        self.cache = (time.time(), out)
        return out

    def collect(self):
        self.list()
        self.app.state.put("npm", True)

    def health(self, domains):
        # NPM reports whether nginx accepted each generated configuration. A DNS rewrite is
        # allowed to point elsewhere, so a request to that name would test a different proxy.
        rows = self.rows()
        return {d: {"ok": row.get("meta", {}).get("nginx_online"), "enabled": bool(row.get("enabled"))}
                for row in rows for d in row.get("domain_names", []) if d in domains and isinstance(row.get("meta"), dict)}

    def add_rewrite(self, domain, answer=None):
        if not answer and not self.answer_ip:
            raise ValueError("DNS-Ziel unter Einstellungen → Nginx Proxy Manager eintragen")
        if not proxy.DOMAIN_RE.fullmatch(domain):
            raise ValueError("Ungültige Domain")
        result = super().add_rewrite(domain, answer)
        self.cache = (0, [])
        return result

    @staticmethod
    def host_payload(host, port, https, websocket):
        host = str(host or "").strip().strip("[]")
        try:
            import ipaddress
            host = str(ipaddress.ip_address(host))
        except ValueError:
            if not proxy.HOST_RE.fullmatch(host):
                raise ValueError("Ungültiges Ziel")
        port = int(port)
        if not 1 <= port <= 65535:
            raise ValueError("Ungültiger Port")
        return {"forward_scheme": "https" if https else "http", "forward_host": host, "forward_port": port,
                "allow_websocket_upgrade": bool(websocket)}

    def create(self, domain, host, port, https=False, websocket=False, rewrite=True):
        domain = str(domain or "").strip().lower().rstrip(".")
        if not proxy.DOMAIN_RE.fullmatch(domain):
            raise ValueError("Ungültige Domain")
        if rewrite and not self.answer_ip:
            raise ValueError("DNS-Ziel unter Einstellungen → Nginx Proxy Manager eintragen")
        payload = {**self.host_payload(host, port, https, websocket), "domain_names": [domain], "certificate_id": 0,
                   "ssl_forced": False, "block_exploits": True, "caching_enabled": False, "access_list_id": 0,
                   "advanced_config": "", "meta": {}, "locations": []}
        with self.lock:
            new = self.api("POST", "/nginx/proxy-hosts", payload)
            dns = False
            try:
                if rewrite:
                    dns = self.add_rewrite(domain)
            except Exception:
                self.api("DELETE", "/nginx/proxy-hosts/" + str(int(new["id"])))
                raise
            self.cache = (0, [])
        return {"ok": True, "uuid": str(new["id"]), "dns": dns}

    def update(self, uuid, host, port, https=False, websocket=False):
        key, _, _ = uuid.partition(":")
        with self.lock:
            r = self.api("PUT", "/nginx/proxy-hosts/" + str(int(key)), self.host_payload(host, port, https, websocket))
            self.cache = (0, [])
        return {"ok": True, "uuid": str(r["id"])}

    def delete(self, uuid, rewrite=True):
        key, _, domain = uuid.partition(":")
        key = str(int(key))
        with self.lock:
            row = self.api("GET", "/nginx/proxy-hosts/" + key)
            if len(row.get("domain_names", [])) > 1:
                raise ValueError("Proxy-Host mit mehreren Domains in NPM verwalten")
            self.api("DELETE", "/nginx/proxy-hosts/" + key)
            self.cache = (0, [])
            if rewrite and domain in row.get("domain_names", []):
                self.del_rewrite(domain)
        return {"ok": True}
