"""RT-BOOTLOG — the boot lines the desktop run threw away.

`pythonw -m hub.desktop_app` is how the hub actually runs on this machine, and
pythonw is the GUI-subsystem host: no console, and the launcher's
`Start-Process -RedirectStandardOutput` lands on `hub/hub-live.log` — measured
**0 bytes after a full boot**, same for `hub-live.err.log`, while the same code
under `python -m hub` prints its whole policy block. So in exactly the run the
operator uses, every boot line was discarded:

    SOCKS proxy from config: 127.0.0.1:9055
    [hub] reclaimed 2 item row(s) left mid-download by a stopped hub
    [hub] retention: item rows kept (retention_days 0); ledger trimmed to 1000 events

RT-POSTURE and RT-RETAIN dealt with it by re-publishing policy on `/health`. That
works for the three fields it was applied to and nothing else; the sweep count,
the reclaim count and the re-seal warnings were still unreachable. This module is
the general fix: keep the lines in the process, serve them, and let the CLI and
the console read them back. Nothing writes a new log file — a file on this share
is a second copy of the truth that can be stale, unlocked and inherited-writable.

Scope is deliberate. `attach()` runs at the top of an entry point, `freeze()` at
the end of boot. Worker prints keep going to stdout untouched: they are volume,
not policy, and a ring that swallows them turns a boot log into a scroll-back.
"""

from __future__ import annotations

import sys
from collections import deque
from typing import Any, Dict, Iterable, List, Optional, TextIO

# Boot prints ~15 lines; 240 holds every path through boot_server() twice, so a
# surprise (an ACL warning per target) cannot push the retention line out.
DEFAULT_LIMIT = 240


class _Null:
    """Stands in for sys.stdout when there is no console at all.

    Under pythonw with no redirection `sys.stdout` is None and `print()` is a
    no-op — the case that loses the lines silently rather than loudly. The tee
    still records them.
    """

    def write(self, text: str) -> int:
        return len(text)

    def flush(self) -> None:
        return None


class _Tee:
    """Writes through to the real stream and records each complete line.

    Unknown attributes delegate to the wrapped stream on purpose: uvicorn's
    logging handler and pystray both reach for things like `.buffer`,
    `.encoding`, `.fileno()` and `.isatty()`, and an AttributeError raised
    inside somebody else's `print()` turns a logging nicety into a boot failure.
    Recording is wrapped separately for the same reason — a line we could not
    parse must never be able to break the thing it is watching.
    """

    def __init__(self, stream: Any, sink, tag: str) -> None:
        self._stream = stream
        self._sink = sink
        self._tag = tag
        self._partial = ""

    # -- the only two methods print() and the interpreter are guaranteed to call
    def write(self, text: str) -> int:
        try:
            written = self._stream.write(text)
        except Exception:
            written = len(text)
        try:
            self._record(text)
        except Exception:
            pass
        return written if isinstance(written, int) else len(text)

    def flush(self) -> None:
        try:
            self._stream.flush()
        except Exception:
            pass

    def writelines(self, lines: Iterable[str]) -> None:
        for line in lines:
            self.write(line)

    # -- rest of the stream interface
    def __getattr__(self, name: str) -> Any:
        return getattr(self.__dict__["_stream"], name)

    def __repr__(self) -> str:
        return f"<bootlog tee {self._tag} -> {self._stream!r}>"

    def pending(self) -> str:
        return self._partial

    def _record(self, text: str) -> None:
        buf = self._partial + str(text)
        while True:
            cut = buf.find("\n")
            if cut < 0:
                break
            line, buf = buf[:cut], buf[cut + 1:]
            line = line.rstrip("\r")
            if line.strip():
                self._sink(self._tag, line)
        self._partial = buf


_state: Dict[str, Any] = {
    "ring": deque(maxlen=DEFAULT_LIMIT),
    "limit": DEFAULT_LIMIT,
    "dropped": 0,
    "attached": False,
    "frozen": False,
    "tees": {},
    "saved": {},
}


def _sink(tag: str, line: str) -> None:
    ring = _state["ring"]
    if ring.maxlen is not None and len(ring) == ring.maxlen:
        _state["dropped"] += 1
    ring.append(f"{line}" if tag == "out" else f"[stderr] {line}")


def attach(limit: int = DEFAULT_LIMIT) -> bool:
    """Wrap sys.stdout/sys.stderr and start recording. Idempotent.

    Returns True when this call did the wrapping, False when a boot already owns
    the capture — a hub has one boot per process, and re-attaching would double
    the tee and record every line twice.
    """
    if _state["attached"]:
        return False
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = DEFAULT_LIMIT
    if limit < 1:
        limit = DEFAULT_LIMIT
    _state["ring"] = deque(maxlen=limit)
    _state["limit"] = limit
    _state["dropped"] = 0
    _state["frozen"] = False
    _state["attached"] = True
    for tag, name in (("out", "stdout"), ("err", "stderr")):
        stream = getattr(sys, name, None)
        tee = _Tee(stream if stream is not None else _Null(), _sink, tag)
        _state["saved"][name] = stream
        _state["tees"][name] = tee
        setattr(sys, name, tee)
    return True


def freeze() -> bool:
    """Stop recording and put the real streams back. Returns False if not attached.

    Anything still buffered without a newline is kept — a `print(..., end="")`
    at the end of boot is a line the operator should still see.
    """
    if not _state["attached"] or _state["frozen"]:
        return False
    _state["frozen"] = True
    for name, tee in _state["tees"].items():
        tail = tee.pending().strip()
        if tail:
            _sink(tee._tag, tail)
            tee._partial = ""
        tee._stream = _Null()          # further writes go nowhere, as before boot
        restored = _state["saved"].get(name)
        if getattr(sys, name, None) is tee:
            setattr(sys, name, restored)
    return True


def captured() -> bool:
    """True when this process recorded a boot. False means the hub predates
    RT-BOOTLOG (started before this build) — the honest answer is 'restart it',
    not an empty list that reads like a silent boot."""
    return bool(_state["attached"])


def frozen() -> bool:
    return bool(_state["frozen"])


def lines(limit: Optional[int] = None) -> List[str]:
    ring = _state["ring"]
    items = list(ring)
    try:
        want = int(limit) if limit is not None else 0
    except (TypeError, ValueError):
        want = 0
    return items[-want:] if want > 0 else items


def posture() -> Dict[str, Any]:
    """The /health shape. Same doctrine as egress.posture() and the retention
    block: rebuilt per request from live state, so it cannot go stale and a
    test can move the answer by moving the state. Lines are not here — they
    belong to /api/bootlog, which the console does not poll every 5 s."""
    return {
        "captured": captured(),
        "frozen": frozen(),
        "count": len(_state["ring"]),
        "limit": _state["limit"],
        "dropped": _state["dropped"],
    }


def snapshot(limit: Optional[int] = None) -> Dict[str, Any]:
    """The /api/bootlog body. `captured` first because it decides how to read
    an empty `lines` list."""
    body = posture()
    body["lines"] = lines(limit)
    return body


def reset() -> None:
    """Test seam: put the module back to a fresh interpreter's state."""
    for name in ("stdout", "stderr"):
        tee = _state["tees"].get(name)
        if isinstance(tee, _Tee) and getattr(sys, name, None) is tee:
            setattr(sys, name, _state["saved"].get(name))
    _state["ring"] = deque(maxlen=DEFAULT_LIMIT)
    _state["limit"] = DEFAULT_LIMIT
    _state["dropped"] = 0
    _state["attached"] = False
    _state["frozen"] = False
    _state["tees"] = {}
    _state["saved"] = {}
