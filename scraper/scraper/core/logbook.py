"""Structured log with redaction and mandatory reasons.

Two promises, both enforced in code rather than by reviewer vigilance. First,
no decision line is written without a reason code: :meth:`Logbook.decide`
raises :class:`MissingReason` on a missing or malformed one, so "we did the
thing" can never become a log entry, and a reason that does not look like a
reason code is refused too. Second, nothing secret reaches the file: values
under a credential-bearing key collapse to a length-only marker, and any
URL-shaped value loses its query string — signed URLs keep their secrets in the
query.

The file is JSON Lines, one object per event, so a tail is parseable without a
parser and a crash mid-write costs one line.
"""

from __future__ import annotations

import json
import re
import time
from collections import deque
from collections.abc import Callable, Mapping
from pathlib import Path

from .targets import redact_target

# Names whose values never leave the process. Matched after normalising case and
# underscore-to-hyphen, so ``x_api_key`` and ``X-API-Key`` both land here.
SENSITIVE_KEYS = frozenset(
    {
        "cookie",
        "set-cookie",
        "authorization",
        "x-api-key",
        "api-key",
        "token",
        "access-token",
        "refresh-token",
        "key",
        "signature",
        "sig",
        "auth",
        "password",
        "session",
    }
)
# Substrings that make a key sensitive regardless of what surrounds them.
SENSITIVE_SUBSTRINGS = ("cookie", "authorization", "credential", "secret")

REASON_RE = re.compile(r"^[a-z0-9][a-z0-9._:-]*$")
# M-53: the anchor demanded the whole string be the URL, so a URL embedded in
# longer text kept its signed query in the JSONL. Redact every URL-shaped
# substring, anchored or not.
URL_RE = re.compile(r"[a-z][a-z0-9+.-]*://[^\s\"']+", re.IGNORECASE)

__all__ = ["Logbook", "MissingReason", "redact_value", "sensitive_key"]


class MissingReason(RuntimeError):
    """A decision was logged with no reason code, or one that is not a code."""


def sensitive_key(name: object) -> bool:
    """Whether a field name carries a credential and must be masked."""
    flat = str(name).strip().lower().replace("_", "-")
    if flat in SENSITIVE_KEYS:
        return True
    return any(marker in flat for marker in SENSITIVE_SUBSTRINGS)


def redact_value(value: object) -> object:
    """Mask a value: URLs lose their query, credentials lose everything.

    Dicts and lists recurse so nested headers and JSON payloads are covered;
    anything unserialisable becomes its repr length marker rather than the
    object itself, so a stray session object cannot smuggle cookies through.
    """
    if isinstance(value, Mapping):
        out: dict[str, object] = {}
        for key, item in value.items():
            if sensitive_key(key):
                out[str(key)] = f"[redacted:{len(_as_text(item))} chars]"
            else:
                out[str(key)] = redact_value(item)
        return out
    if isinstance(value, (list, tuple, set, frozenset)):
        return [redact_value(item) for item in value]
    if isinstance(value, str):
        if URL_RE.match(value):
            return _safe_redact_url(value)
        if URL_RE.search(value):
            return URL_RE.sub(lambda m: _safe_redact_url(m.group(0)), value)
        return value
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    return f"[{type(value).__name__}]"


def _as_text(value: object) -> str:
    if isinstance(value, str):
        return value
    return str(value)


def _safe_redact_url(value: str) -> str:
    try:
        return redact_target(value)
    except Exception:  # noqa: BLE001 - a malformed URL logs the path, nothing more
        return value.split("?", 1)[0]


class Logbook:
    """Append-only JSONL event log with a reason-code gate.

    ``path`` may be ``None`` for a memory-only logbook (tests, in-process CLI
    probes); ``tail`` then reads what is in memory instead of the file.
    """

    def __init__(
        self, path: str | Path | None = None, clock: Callable[[], float] = time.time
    ) -> None:
        self.path = str(path) if path is not None else None
        self.clock = clock
        self._memory: deque[dict[str, object]] = deque(maxlen=1000)

    def event(self, kind: str, **fields: object) -> dict[str, object]:
        """Write one event. Every field goes through :func:`redact_value`."""
        record: dict[str, object] = {"ts": self.clock(), "kind": str(kind)}
        for key, value in fields.items():
            if sensitive_key(key):
                record[key] = f"[redacted:{len(_as_text(value))} chars]"
            else:
                record[key] = redact_value(value)
        self._append(record)
        return record

    def decide(
        self,
        action: str,
        decision: object,
        reason: str | None = None,
        **fields: object,
    ) -> dict[str, object]:
        """Write a policy decision line, refusing to write one without a reason.

        ``decision`` is any object exposing ``allowed``/``technique``/
        ``site_class`` (``policy.Decision``); the reason defaults to the
        decision's own so callers cannot accidentally log a grant they did not
        look at.
        """
        code = reason if reason is not None else getattr(decision, "reason", None)
        if not isinstance(code, str) or not REASON_RE.match(code):
            raise MissingReason(
                f"decision {action!r}: reason must match {REASON_RE.pattern}, got {code!r}"
            )
        return self.event(
            "decision",
            action=str(action),
            allowed=bool(getattr(decision, "allowed", False)),
            technique=str(getattr(decision, "technique", "")),
            site_class=str(getattr(decision, "site_class", "")),
            reason=code,
            **fields,
        )

    def tail(self, n: int = 10) -> list[dict[str, object]]:
        """The last ``n`` events, oldest first."""
        if self.path is None:
            return list(self._memory)[-max(0, int(n)) :]
        file_path = Path(self.path)
        if not file_path.exists():
            return []
        # M-92: the tail is the last n lines; reading the whole ledger to slice
        # the last ten is a whole-file read on every doctor call. Walk back from
        # the end in chunks until more lines than asked for are held.
        want = max(0, int(n)) + 1
        blocks: list[bytes] = []
        pos = file_path.stat().st_size
        seen = 0
        step = 64 * 1024
        with open(file_path, "rb") as handle:
            while pos > 0 and seen <= want:
                read_back = min(step, pos)
                pos -= read_back
                handle.seek(pos)
                block = handle.read(read_back)
                blocks.append(block)
                seen += block.count(b"\n")
        if not blocks:
            return []
        text = b"".join(reversed(blocks)).decode("utf-8", "replace")
        lines = [line for line in text.splitlines() if line.strip()]
        if pos > 0 and lines:
            # Bytes remain before the kept region: the first line of the joined
            # text is cut mid-line and is not a record.
            lines = lines[1:]
        out: list[dict[str, object]] = []
        for line in lines[-max(0, int(n)):]:  # noqa: keep the ask exact
            try:
                parsed = json.loads(line)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                out.append(parsed)
        return out

    def lines(self) -> list[dict[str, object]]:
        """Everything, oldest first — what the enumeration ledger reads back."""
        return self.tail(1_000_000)

    def _append(self, record: dict[str, object]) -> None:
        self._memory.append(record)
        if self.path is None:
            return
        file_path = Path(self.path)
        file_path.parent.mkdir(parents=True, exist_ok=True)
        with file_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, sort_keys=True, default=str) + "\n")
