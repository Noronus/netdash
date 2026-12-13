"""Create a home profile or set the local netdash login without echoing credentials."""
import argparse
import getpass
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))


def home_profile(notes):
    access = notes
    unraid_data = "/mnt/user/appdata"
    return {
        "openwrt": {"host": "192.168.1.1", "username": "root", "known_hosts": str(access / "known_hosts_router"),
                    "password_file": str(notes / "router-password")},
        "wifi": {"enabled": True},
        "unraid": {"host": "192.168.1.10", "username": "root", "known_hosts": str(access / "known_hosts_unraid"),
                   "identity_file": str(access / "id_ed25519"), "url": "http://192.168.1.10/graphql"},
        "adguard": {"url": "http://192.168.1.11:3003", "remote_querylog_dir": unraid_data + "/adguard/work/data",
                    "remote_config_file": unraid_data + "/adguard/conf/AdGuardHome.yaml"},
        "kuma": {"url": "http://192.168.1.11:3000", "db": unraid_data + "/kuma/data/kuma.db"},
        "npm": {"url": "http://10.99.0.1:81", "db": "/opt/npm/data/database.sqlite", "answer_ip": "203.0.113.10"},
        "switch": {"url": "http://192.168.1.2", "user": "admin", "password_file": str(notes / "switch-password"),
                   "name": "Switch", "uplink": "TE1", "protected_ports": "MGE2,TE1"},
        "vps": {"host": "203.0.113.10", "alias": "vps", "name": "VPS"},
        "tailscale": {"enabled": True},
    }


def get_adguard(config):
    import yaml
    from sshlink import SSHLink

    ssh = SSHLink(config["unraid"])
    raw = ssh.run("cat", "/mnt/user/appdata/homepage/etc/services.yaml", binary=True)
    services = yaml.safe_load(raw)

    def widgets(node):
        if isinstance(node, list):
            for item in node:
                yield from widgets(item)
        elif isinstance(node, dict):
            if node.get("type") == "adguard" and node.get("username") and node.get("password"):
                yield node["username"], node["password"]
            for item in node.values():
                yield from widgets(item)

    match = next(widgets(services), None)
    if match and all(isinstance(v, str) and "{{" not in v for v in match):
        config["adguard"].update(user=match[0], **{"pass": match[1]})
        return True
    return False


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--base", type=Path, required=True)
    p.add_argument("--notes", type=Path)
    p.add_argument("--import-adguard", action="store_true")
    p.add_argument("--login", action="store_true")
    args = p.parse_args()
    args.base.mkdir(parents=True, exist_ok=True, mode=0o700)
    profile = args.base / "secrets.json"
    data = json.loads(profile.read_text(encoding="utf-8")) if profile.exists() else {}
    if args.notes:
        for name, settings in home_profile(args.notes.resolve()).items():
            data[name] = {**settings, **data.get(name, {})}
    if args.import_adguard:
        try:
            print("AdGuard-Anmeldung übernommen." if get_adguard(data) else "AdGuard-Konto im Homepage-Widget fehlt.")
        except (OSError, KeyError, ValueError, RuntimeError):
            print("AdGuard-Konto konnte nicht übernommen werden. Der Query-Log bleibt verfügbar.")
    if args.login or "login" not in data:
        user = input("netdash-Benutzer [admin]: ").strip() or "admin"
        password = getpass.getpass("netdash-Passwort: ")
        if len(password) < 12 or getpass.getpass("Passwort wiederholen: ") != password:
            p.error("Passwörter müssen übereinstimmen und mindestens 12 Zeichen lang sein.")
        salt = secrets.token_bytes(16)
        data["login"] = {"user": user, "salt": salt.hex(),
                         "hash": hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1).hex()}
    temp = profile.with_suffix(".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(temp, profile)


if __name__ == "__main__":
    main()
