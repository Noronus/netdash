"""Pinned SSH connections shared by the home-network integrations."""
import shlex
import threading
from pathlib import Path


class SSHLink:
    def __init__(self, config=None):
        self.config = config or {}
        self.lock = threading.Lock()
        self.client = None

    def connect(self):
        import paramiko

        c = self.config
        if not c.get("host") or not c.get("known_hosts"):
            raise RuntimeError("not configured")
        with self.lock:
            if self.client:
                transport = self.client.get_transport()
                if transport and transport.is_active():
                    return self.client
                self.client.close()
            client = paramiko.SSHClient()
            try:
                client.load_host_keys(c["known_hosts"])
                password = c.get("password") or None
                if c.get("password_file"):
                    password = Path(c["password_file"]).read_text(encoding="utf-8-sig").rstrip("\r\n")
                client.connect(c["host"], port=int(c.get("port") or 22), username=c.get("username") or "root",
                               password=password, key_filename=c.get("identity_file") or None,
                               timeout=5, banner_timeout=5, auth_timeout=5, channel_timeout=8,
                               look_for_keys=False, allow_agent=False)
                client.get_transport().set_keepalive(25)
            except (OSError, ValueError, paramiko.SSHException) as exc:
                client.close()
                raise RuntimeError("SSH fehlgeschlagen (Verbindung, Anmeldung oder Hostschlüssel)") from exc
            self.client = client
            return client

    def command(self, command, *, timeout=12, limit=4 * 1024 * 1024, binary=False, stdin=None,
                on_line=None, stop=None, allow_error=False, combine=True):
        import time

        channel = self.connect().get_transport().open_session(timeout=5)
        channel.settimeout(timeout)
        try:
            channel.set_combine_stderr(combine)
            channel.exec_command(command)
            if stdin is not None:
                channel.sendall(stdin.encode() if isinstance(stdin, str) else stdin)
            channel.shutdown_write()
            data = bytearray()
            pending = b""

            def take(chunk):
                nonlocal pending
                data.extend(chunk)
                if len(data) > limit:
                    raise RuntimeError("SSH-Antwort zu groß")
                if on_line:
                    *lines, pending = (pending + chunk).split(b"\n")
                    for line in lines:
                        on_line(line.decode("utf-8", "replace"))

            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if stop and stop.is_set():
                    break
                if not combine and channel.recv_stderr_ready():
                    channel.recv_stderr(65536)
                if channel.recv_ready():
                    take(channel.recv(65536))
                elif channel.exit_status_ready():
                    # The exit status can arrive before the last data packets were read. Drain both
                    # buffers until the remote side closes them so no output is cut off.
                    while time.monotonic() < deadline:
                        if channel.recv_ready():
                            take(channel.recv(65536))
                        elif not combine and channel.recv_stderr_ready():
                            channel.recv_stderr(65536)
                        elif channel.eof_received:
                            break
                        else:
                            time.sleep(0.005)
                    while channel.recv_ready():
                        take(channel.recv(65536))
                    if pending and on_line:
                        on_line(pending.decode("utf-8", "replace"))
                    if channel.recv_exit_status() and not allow_error:
                        raise RuntimeError("SSH-Befehl fehlgeschlagen")
                    return bytes(data) if binary else data.decode("utf-8", "replace")
                else:
                    time.sleep(0.015)
            if allow_error:
                return bytes(data) if binary else data.decode("utf-8", "replace")
            raise TimeoutError("SSH-Zeitlimit überschritten")
        finally:
            channel.close()

    def run(self, *argv, **kwargs):
        return self.command(shlex.join(str(arg) for arg in argv), **kwargs)

def sections(text):
    import re

    parts = re.split(r"^@([a-z_0-9]+)\s*$", text, flags=re.MULTILINE)
    return {parts[i]: parts[i + 1].strip() for i in range(1, len(parts), 2)}
