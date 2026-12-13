"""Demo data for the config history (made-up revisions and a diff built from a small fake config)."""
import difflib
import time

NOW = time.time()
USERS = ["admin", "admin", "root", "admin"]
DESCR = ["/firewall_rules_edit.php made changes", "/services_unbound.php made changes", "/system_gateways.php made changes",
         "/vpn_wireguard_peers.php made changes", "/ui/nginx/settings made changes", "/system_general.php made changes",
         "/firewall_nat_edit.php made changes", "/services_dhcp.php made changes"]


def _items():
    out = []
    for i in range(24):
        t = int(NOW - 3600 * (2 + i * 7 + (i % 3) * 5))
        out.append({"file": "config-%d.%04d.xml" % (t, 1000 + i), "time": t, "size": 182000 + i * 137,
                    "user": USERS[i % len(USERS)] + "@192.0.2.%d" % (10 + i % 5), "descr": DESCR[i % len(DESCR)]})
    return out


def _doc(n):
    """fake config text; revision n differs from n+1 in a few places"""
    L = ["<opnsense>", "  <system>", "    <hostname>fw</hostname>", "    <domain>home.example.org</domain>",
         "    <user>", "      <name>admin</name>", "      <password>••• %06x</password>" % (0xa1b2c3 + n // 6), "    </user>", "  </system>",
         "  <interfaces>", "    <lan>", "      <if>igb1</if>", "      <ipaddr>192.168.1.1</ipaddr>", "      <subnet>%d</subnet>" % (24 if n < 5 else 23), "    </lan>", "  </interfaces>",
         "  <filter>"]
    for r in range(14):
        if r == 6 and n % 3 == 0:
            continue
        L += ["    <rule>", "      <type>pass</type>", "      <interface>lan</interface>", "      <source>", "        <network>lan</network>", "      </source>",
              "      <descr>Rule %d%s</descr>" % (r, " (temporary)" if r == 9 and n % 2 else ""), "    </rule>"]
    L += ["  </filter>", "  <unbound>", "    <enable>1</enable>", "    <forwarding>%d</forwarding>" % (n % 2), "  </unbound>", "</opnsense>"]
    return L


def _snap_doc(i):
    rules = ["||ads.example.net^", "||tracker.example.org^"] + (["@@||cdn.example.com^$important"] if i > 1 else [])
    L = ['{', ' "clients": {', '  "clients": [', '   {', '    "ids": ["192.168.1.20"],', '    "name": "Desktop"', '   }', '  ]', ' },',
         ' "dns_info": {', '  "cache_size": %d,' % (4194304 if i < 3 else 8388608), '  "upstream_dns": ["https://dns.example.net/dns-query"]', ' },',
         ' "filtering": {', '  "enabled": true,', '  "user_rules": [']
    L += ['   "%s"%s' % (r, "," if k < len(rules) - 1 else "") for k, r in enumerate(rules)]
    L += ['  ]', ' },', ' "rewrites": [', '  {', '   "answer": "192.168.1.1",', '   "domain": "app.home.example.org"', '  }', ' ]', '}']
    return L


def _diff(a, b):
    hunks, cur, total = [], None, 0
    for ln in difflib.unified_diff(a, b, n=3, lineterm=""):
        if ln.startswith(("---", "+++")):
            continue
        if ln.startswith("@@"):
            p = ln.split()
            cur = {"old_start": int(p[1].split(",")[0][1:]), "new_start": int(p[2].split(",")[0][1:]), "lines": []}
            hunks.append(cur)
        else:
            cur["lines"].append({"t": ln[0], "s": ln[1:]})
            total += 1
    return {"hunks": hunks, "lines": total, "truncated": False,
            "added": sum(1 for h in hunks for x in h["lines"] if x["t"] == "+"),
            "removed": sum(1 for h in hunks for x in h["lines"] if x["t"] == "-")}


def full(devs, t):
    return {"latest": _items()[0]["time"]}


def get(path, q, devs):
    items = _items()
    if path in ("", "list"):
        return {"items": items, "current": {"file": "current", "time": int(NOW - 600), "size": 182400, "user": "admin@192.0.2.10", "descr": "/system_general.php made changes"}}
    if path == "snapshots":
        return {"src": "adguard", "items": [{"id": 6 - i, "time": int(NOW - i * 86400 * 2), "size": 900 + i * 40} for i in range(6)]}
    if path == "diff":
        if q.get("src"):
            return _diff(_snap_doc(int(q.get("a", 1)) % 5), _snap_doc(int(q.get("b", 2)) % 5))
        idx = {it["file"]: k for k, it in enumerate(items)}
        k = lambda n: -1 if n == "current" else idx.get(n)
        a, b = k(q.get("a")), k(q.get("b", "current"))
        if a is None or b is None:
            raise ValueError("Unknown config revision")
        return _diff(_doc(30 - a), _doc(30 - b))
    return None
