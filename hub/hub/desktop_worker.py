"""Server-side reads from the desktop worker, with credentials kept off the wire."""

from __future__ import annotations

import json
import urllib.error
import urllib.request

import keyring

SUMMARY_FIELDS = (
    "total", "activeBacklog", "maxWorkers", "statusCounts", "resourceReserve",
    "bootAt", "rowsSinceBoot",
)
JOB_FIELDS = (
    "itemId", "url", "status", "errorClass", "errorCode", "finalName",
    "bytesDone", "bytesTotal", "lane", "retryAttempt", "updated_at", "output",
    "finalPath",
)


def _get(base: str, token: str, path: str):
    request = urllib.request.Request(base + path,
                                     headers={"authorization": f"Bearer {token}"})
    with urllib.request.urlopen(request, timeout=4) as response:
        return json.loads(response.read().decode("utf-8") or "{}")


def snapshot(base: str) -> dict:
    token = keyring.get_password("ablierated-desktop-hub", "token")
    if not token:
        return {"online": False, "error": "desktop-token-missing", "jobs": []}
    try:
        raw = _get(base, token, "/api/summary")
        rows = _get(base, token, "/api/jobs?limit=20")
        summary = {key: raw.get(key) for key in SUMMARY_FIELDS}
        jobs = [{key: row.get(key) for key in JOB_FIELDS}
                for row in rows if isinstance(row, dict)]
        return {"online": True, "summary": summary, "jobs": jobs}
    except (urllib.error.URLError, OSError, ValueError):
        return {"online": False, "error": "desktop-unreachable", "jobs": []}
