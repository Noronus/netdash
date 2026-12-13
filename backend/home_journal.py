"""Browser-confirmed changes for OpenWrt and the switch."""
import collections
import secrets
import shlex
import threading
import time

DEADMAN = 60

WATCHDOG = r"""
mode=$1
key=$2
w=/tmp/netdash-rollback
exec 9>/tmp/netdash-rollback.lock
if [ "$mode" = timer ]; then sleep 60; fi
flock -x 9 || exit 1
[ "$(cat "$w/key" 2>/dev/null)" = "$key" ] || { [ "$mode" = timer ] && exit 0; exit 1; }
reload_packages() {
    ok=0
    if grep -qx firewall "$w/packages"; then /etc/init.d/firewall reload >/dev/null || ok=1; fi
    if grep -qx dhcp "$w/packages"; then /etc/init.d/dnsmasq reload >/dev/null || ok=1; /etc/init.d/odhcpd reload >/dev/null || ok=1; fi
    if grep -qx wireless "$w/packages"; then wifi reload >/dev/null || ok=1; fi
    return "$ok"
}
if [ "$mode" = confirm ]; then
    for pkg in $(cat "$w/packages"); do uci commit "$pkg" || exit 1; done
    rm -rf "$w"
    exit
fi
ok=1
for pkg in $(cat "$w/packages"); do
    if [ -n "$(uci -q changes "$pkg")" ]; then uci revert "$pkg" || ok=0; fi
done
reload_packages || ok=0
[ "$ok" = 1 ] && rm -rf "$w"
"""

APPLY = r"""
set -eu
w=/tmp/netdash-rollback
umask 077
exec 9>/tmp/netdash-rollback.lock
flock -x 9
[ ! -e "$w" ]
key=$1; watch=$2; shift 2
for item in "$@"; do
    pkg=$\{item%%:*}
    expected=$\{item#*:}
    [ -z "$(uci -q changes "$pkg")" ]
    [ "$(sha256sum "/etc/config/$pkg" | cut -d' ' -f1)" = "$expected" ]
done
mkdir "$w"
trap 'rm -rf "$w"' EXIT
printf '%s\n' "$key" >"$w/key"
for item in "$@"; do
    pkg=$\{item%%:*}
    printf '%s\n' "$pkg" >>"$w/packages"
done
cat >"$w/batch"
trap - EXIT
# Close the inherited flock descriptor before detaching the rollback timer.
setsid sh -c "$watch" netdash timer "$key" </dev/null >/dev/null 2>&1 9>&- &
sh -e "$w/batch"
rm "$w/batch"
if grep -qx firewall "$w/packages"; then
    fw4 check >/dev/null
    /etc/init.d/firewall reload >/dev/null
fi
if grep -qx dhcp "$w/packages"; then
    /etc/init.d/dnsmasq reload >/dev/null
    /etc/init.d/odhcpd reload >/dev/null
fi
if grep -qx wireless "$w/packages"; then wifi reload >/dev/null; fi
echo applied
""".replace("\\{", "{")


class RouterChange:
    def __init__(self, ssh, packages, batch):
        self.ssh = ssh
        self.packages = packages
        self.batch = batch
        self.key = secrets.token_hex(16)

    def apply(self):
        args = [pkg + ":" + checksum for pkg, checksum in self.packages.items()]
        try:
            self.ssh.run("sh", "-c", APPLY, "netdash", self.key, WATCHDOG, *args, stdin=self.batch, timeout=25)
        except Exception:
            try:
                self.revert()
            except Exception:
                pass
            raise RuntimeError("OpenWrt hat die Änderung abgelehnt. Der Router stellt einen begonnenen Schreibvorgang zurück.")

    def confirm(self):
        self.ssh.run("sh", "-c", WATCHDOG, "netdash", "confirm", self.key)

    def revert(self):
        self.ssh.run("sh", "-c", WATCHDOG, "netdash", "rollback", self.key)


class Journal:
    def __init__(self):
        self.lock = threading.RLock()
        self.pending = None
        self.timer = None
        self.deadline = None
        self.history = collections.deque(maxlen=20)

    def note(self, text):
        self.history.appendleft({"t": int(time.time()), "what": text})

    def apply(self, label, change, arm=True):
        with self.lock:
            self.expire()
            if self.pending:
                raise ValueError("Bitte die laufende Änderung zuerst bestätigen oder zurücknehmen")
            self.pending = change
            self.deadline = time.time() + DEADMAN
            try:
                change.apply()
            except Exception:
                if getattr(change, "retry_rollback", False):
                    self.note(label + " · Fehler, Rücknahme läuft")
                    self.arm(2)
                else:
                    self.clear()
                raise
            if arm:
                self.arm(max(0, self.deadline - time.time()))
            self.note(label + " · warte auf Browser")

    def arm(self, delay):
        self.timer = threading.Timer(delay, self.expire, kwargs={"force": True})
        self.timer.daemon = True
        self.timer.start()

    def clear(self):
        if self.timer:
            self.timer.cancel()
        self.pending, self.deadline, self.timer = None, None, None

    def confirm(self):
        with self.lock:
            if not self.pending or self.deadline <= time.time():
                raise ValueError("Keine Änderung wartet auf Bestätigung")
            self.pending.confirm()
            self.clear()
            self.note("Änderung bestätigt")

    def revert(self):
        with self.lock:
            if self.pending:
                self.pending.revert()
                self.clear()
                self.note("Änderung zurückgenommen")
            return []

    def expire(self, force=False):
        with self.lock:
            if not self.pending or (not force and time.time() < self.deadline):
                return
            if isinstance(self.pending, RouterChange):
                self.clear()
                self.note("Frist abgelaufen · OpenWrt führt die Rücknahme aus")
                return
            try:
                self.revert()
            except Exception:
                self.arm(5)

    def txn(self, dirty=False):
        with self.lock:
            current = "applied" if self.pending else "dirty" if dirty else "clean"
            return {"status": current, "deadline": self.deadline, "pending": int(dirty or bool(self.pending)),
                    "remaining": max(0, round(self.deadline - time.time())) if self.deadline else None,
                    "can_undo": False, "history": list(self.history)}


def uci_batch(commands, package):
    if any(len(command) != 2 or not command[1].startswith(package + ".") for command in commands):
        raise ValueError("UCI-Befehl gehört nicht zur Änderung")
    return "\n".join(shlex.join(("uci", *command)) for command in commands) + "\n"
