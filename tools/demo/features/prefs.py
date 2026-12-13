"""Demo data for the prefs feature: nothing is stored, the dashboard falls back to its defaults."""


def full(devs, t):
    return None


def get(path, query, devs):
    key = query.get("key", "")
    if path == "history":
        return {"key": key, "items": []}
    return {"key": key, "value": None}
