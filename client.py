"""
Plays a realistic session-dependent flow against app.py and records every
request/response as a structured trace entry (timestamp, method, url,
headers, body, status). Run once per scenario with the bug OFF (working
trace) and once with it ON (broken trace).

Usage:
    python client.py none            -> traces/none_working.json
    python client.py token_early_expiry
    python client.py cookie_dropped
    python client.py race_condition
    python client.py header_stripped
    python client.py hard_case
"""

import sys
import json
import time
import requests

BASE = "http://127.0.0.1:5050"
SCENARIOS = [
    "token_early_expiry",
    "cookie_dropped",
    "race_condition",
    "header_stripped",
    "hard_case",
]


class Recorder:
    def __init__(self, scenario):
        self.scenario = scenario
        self.trace = []
        self.session = requests.Session()

    def call(self, label, method, path, **kwargs):
        headers = kwargs.pop("headers", {}) or {}
        if self.scenario != "none":
            headers["X-Bug-Scenario"] = self.scenario
        t0 = time.time()
        resp = self.session.request(method, BASE + path, headers=headers, **kwargs)
        t1 = time.time()
        entry = {
            "label": label,
            "method": method,
            "url": path,
            "request_headers": dict(headers),
            "request_body": kwargs.get("json"),
            "sent_at": t0,
            "received_at": t1,
            "status": resp.status_code,
            "response_headers": dict(resp.headers),
            "response_body": safe_json(resp),
            "cookies_after": self.session.cookies.get_dict(),
        }
        self.trace.append(entry)
        return resp

    def save(self, suffix):
        path = f"traces/{self.scenario}_{suffix}.json"
        with open(path, "w") as f:
            json.dump(self.trace, f, indent=2)
        print(f"wrote {path} ({len(self.trace)} requests)")


def safe_json(resp):
    try:
        return resp.json()
    except Exception:
        return resp.text[:500]


def run_flow(scenario):
    rec = Recorder(scenario)

    r = rec.call("login", "POST", "/login")
    token = r.json().get("token")

    if scenario == "token_early_expiry":
        time.sleep(3)  # let the short-lived token actually expire before use

    # profile is called with the ORIGINAL login token, before any refresh --
    # this is what makes token_early_expiry bite here rather than being
    # silently masked by an immediate refresh.
    r = rec.call("profile", "GET", "/profile", headers={"Authorization": f"Bearer {token}"})
    profile_version = None
    try:
        profile_version = r.json().get("profile_version")
    except Exception:
        pass

    rec.call("refresh_1", "POST", "/session/refresh")
    try:
        token = rec.trace[-1]["response_body"].get("token", token)
    except Exception:
        pass

    if scenario == "race_condition":
        time.sleep(0.15)  # let the background writer mutate the version

    r = rec.call("data", "GET", "/data",
                  headers={"Authorization": f"Bearer {token}"},
                  params={"profile_version": profile_version})

    context = None
    try:
        context = r.json().get("context")
    except Exception:
        pass

    rec.call("refresh_2", "POST", "/session/refresh")
    try:
        maybe_new_token = rec.trace[-1]["response_body"].get("token")
        if rec.trace[-1]["status"] == 200 and maybe_new_token:
            token = maybe_new_token
    except Exception:
        pass

    headers = {"Authorization": f"Bearer {token}"}
    if context:
        headers["X-Client-Context"] = context

    rec.call("checkout", "POST", "/checkout", headers=headers)

    return rec


if __name__ == "__main__":
    scenario = sys.argv[1] if len(sys.argv) > 1 else "none"

    if scenario == "all":
        rec = run_flow("none")
        rec.save("working")
        for s in SCENARIOS:
            rec = run_flow(s)
            rec.save("broken")
    else:
        rec = run_flow(scenario)
        suffix = "working" if scenario == "none" else "broken"
        rec.save(suffix)
