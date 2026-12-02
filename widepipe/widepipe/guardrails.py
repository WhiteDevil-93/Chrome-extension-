"""Opt-in gates and log redaction.

The hard rule: extraction-adjacent operations never happen implicitly. This
package has no extraction path at all, but the opt-in gate is kept so any
future live-capable module cannot be enabled by accident, and so the regression
suite can assert that a missing flag aborts.
"""

from __future__ import annotations

import os
import re

LIVE_ENV = "WIDEPIPE_ENABLE_LIVE_PATH"


class GuardrailError(RuntimeError):
    """An operation was attempted without its explicit opt-in."""


def require_opt_in(operation: str, env: str = LIVE_ENV) -> None:
    """Fail closed unless the operator set the opt-in flag.

    Core has no caller that enables this flag: the CDM/licence path lives in an
    operator-supplied plugin, not here. The flag is checked, never inferred.
    """
    if os.environ.get(env) != "1":
        raise GuardrailError(
            f"{operation} refused: {env}=1 required (core ships no live "
            "CDM/licence implementation)"
        )


_SECRETS = [
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/\-=]+", re.I), r"\1[REDACTED]"),
    (re.compile(r"(token=)[^&\s\"']+", re.I), r"\1[REDACTED]"),
    (re.compile(r"((?:cookie|authorization|x-api-key|set-cookie)\s*[:=]\s*)[^\r\n,;]+", re.I), r"\1[REDACTED]"),
    (re.compile(r"\b(?:X-Amz-Signature|X-Amz-Credential|sig|signature|hmac)=([^&\s\"']+)", re.I), r"\1=[REDACTED]"),
    # A bare credential value (e.g. the value of a Cookie header) has no key
    # prefix to match, so scrub the common session-token shapes on their own.
    (re.compile(r"\b(sid|session|auth|token|jwt|secret|key|phpsessid)=([^\s\"',;&]+)", re.I), r"\1=[REDACTED]"),
]


def redact(value) -> str:
    """Scrub session material before it reaches a log, issue, or chat message.

    Deliberately conservative: a signed URL's query string is dropped whole.
    """
    text = str(value if value is not None else "")
    text = re.sub(r"(\?)[^\s\"']+", r"\1[REDACTED-QUERY]", text)
    for pattern, replacement in _SECRETS:
        text = pattern.sub(replacement, text)
    return text
