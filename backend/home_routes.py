"""Home-specific operations that retain upstream routes and session auth."""
import re


def post(handler, path, user):
    app = handler.app
    local = (path.startswith("/api/integrations/") or path in (
        "/api/dns/hidden", "/api/updates/check", "/api/diag/stop", "/api/vps/test") or
        re.fullmatch(r"/api/device/[0-9a-f:]{17}(?:/ping)?", path) or
        path == "/api/firewall/revert")
    if app.read_only and not local:
        handler.send_json({"error": "Lesemodus · Schreibaktionen sind für diese Instanz deaktiviert"}, 403)
        handler.close_connection = True
        return True
    handled = ("/api/switch/vlans", "/api/switch/port", "/api/switch/save",
               "/api/firewall/advanced", "/api/kuma/monitor", "/api/wifi/apply", "/api/unifi/client")
    if path not in handled:
        if path.startswith("/api/unifi/"):
            handler.send_json({"error": "OpenWrt-WLAN unter WLAN verwalten"}, 400)
            return True
        return False
    try:
        body = handler.read_json()
        if path == "/api/switch/save":
            raise ValueError("Die Konfiguration wird nach Bestätigung im Browser gespeichert")
        if path == "/api/switch/vlans":
            vlans = app.switch.request_vlans(str(body.get("port")), body.get("untagged"), body.get("tagged") or [],
                                            body.get("confirmed") is True)
            result = {"vlans": vlans}
        elif path == "/api/switch/port":
            app.switch.request_port(str(body.get("port")), body.get("descr", ""), body.get("enabled", True),
                                    body.get("speed") or "auto", body.get("confirmed") is True)
            result = {"unsaved": True}
        elif path == "/api/firewall/advanced":
            result = {"uuid": app.fw.edit_advanced(body)}
        elif path in ("/api/wifi/apply", "/api/unifi/client"):
            result = app.wifi_action(body)
        else:
            result = app.kuma.update(body)
        handler.send_json({"ok": True, **result, "txn": app.fw.txn()})
    except (ValueError, KeyError, TypeError) as e:
        handler.send_json({"error": str(e)}, 400)
    except (RuntimeError, OSError) as e:
        handler.send_json({"error": str(e)}, 502)
    return True
