"""Alert journal API: list, acknowledge; the journal itself lives in features.Alerts."""


class Feature:
    name = "alerts"

    def __init__(self, app):
        self.app = app

    def start(self):
        self.app.every("alerts_prune", 86400, self.app.alerts.prune, 900)

    def full(self):
        a = self.app.alerts
        return {"unread": a.unread(), "recent": a.list(limit=8)}

    def get(self, path, q, user):
        if path in ("", "list"):
            return {"alerts": self.app.alerts.list(since=int(q.get("since", 0) or 0),
                                                   limit=min(1000, int(q.get("limit", 200) or 200)),
                                                   kind=q.get("kind"))}
        return None

    def post(self, path, body, user):
        if path == "ack":
            self.app.alerts.ack(body.get("id"))
            return {"ok": True}
        return None
