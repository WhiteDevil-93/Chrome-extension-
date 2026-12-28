"""Signed URLs that went stale: climb back to the page, do not fake a token.

A tokenised media URL carries its own expiry in the query, and it fails with a
403 the moment the clock catches up. There are two ways to react to that. The
tempting one — the one ``lib/sig-surgery.js`` tried, and the reason that file
sits unloaded — is arithmetic: find ``Expires``, add 3600, hope. That fights the
signature beside it, because the signature is computed *over* the expiry; a
bumped number is a corrupted credential, and the host is entitled to answer 403
again for the trouble.

The ladder this module walks instead goes back to the source:

1. is the URL signed at all? if not, there is nothing to refresh (`not-signed`);
2. is it actually expired? expiry unseen is not expiry proven (`not-expired`);
3. re-read the page that minted it — one page read, metered like any other;
4. re-run the page lanes over that document and look for the **same asset**
   (same host and path, same non-volatile query) under a **different** token;
5. take the first candidate that is not itself already expired.

Nothing here rewrites a token. If the page still prints the same stale URL, the
answer is `token-unchanged`, which is a real result the operator can act on,
not a retry loop against a host that has not refreshed anything.

The URL vocabulary lives here so the dedup index cannot invent its own:
:func:`canonical_url` follows the extension's rule that **a signed URL's query
is one credential** — dropping ``Signature`` beside ``Policy`` and
``Key-Pair-Id`` leaves a URL that answers 403, so a signed URL and its stripped
twin are two different things, and an index that folded them would claim we
already had a file we cannot fetch.
"""

from __future__ import annotations

import re
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import parse_qsl, urlsplit

from ..core.budget import PAGE, BudgetExhausted, Governor
from ..core.logbook import Logbook
from ..core.targets import guard
from ..detectors import DomDig, Finding, ManifestHunter
from ..digging._fetch import Fetch, page_get

__all__ = [
    "BUDGET_EXHAUSTED",
    "NO_FRESH_TOKEN",
    "NO_PAGE",
    "NOT_EXPIRED",
    "NOT_SIGNED",
    "PAGE_UNREADABLE",
    "REFRESHED",
    "TOKEN_UNCHANGED",
    "SignatureRefresh",
    "asset_key",
    "canonical_url",
    "expiry_at",
    "is_expired",
    "is_signed",
]

NOT_SIGNED = "not-signed"
NOT_EXPIRED = "not-expired"
NO_PAGE = "no-page"
PAGE_UNREADABLE = "page-unreadable"
BUDGET_EXHAUSTED = "budget-exhausted"
TOKEN_UNCHANGED = "token-unchanged"
NO_FRESH_TOKEN = "no-fresh-token"
REFRESHED = "refreshed"

# Parameters regenerated on every page load: they make one asset look new each
# time, which is why both the asset key and the dedup key drop them.
# Parameters regenerated on every page load: they make one asset look new each
# time, which is why both the asset key and the dedup key drop them.
# M-54 reviewed and held: token/auth/policy/keypairid stay volatile on purpose.
# The pinned contract (test_sig_refresh: a signed URL and its refresh are the
# same asset) treats a rotating token as signature churn, not as an asset
# identifier; two assets that differ only by token on one path are a refresh,
# not siblings. Splitting the vocabulary would need a per-host ruling, which is
# targets.toml's job, not this set's.
VOLATILE_QUERY_PARAMS = frozenset(
    {
        "rnd", "rand", "random", "token", "ts", "time", "timestamp", "_",
        "license_code", "expire", "expires", "expiry", "signature", "sig",
        "auth", "nonce", "sign", "exp", "acl", "auth_key", "authmod",
        "ipoverride", "hmac", "md5", "policy", "hdnts", "keypairid",
        "key_pair_id", "key-pair-id", "x-amz-credential", "x-amz-date",
        "x-amz-expires", "x-amz-security-token", "x-goog-credential",
        "x-goog-date", "x-goog-expires",
    }
)

# Parameters whose presence makes a URL a credential rather than an address.
SIGNATURE_PARAMS = frozenset(
    {"signature", "sig", "x-amz-signature", "x-goog-signature", "hdnts"}
)

# Parameters whose presence means the URL is signed. The CloudFront triple is
# checked as a triple on purpose: a lone "Policy" is a selector, not a signature.
ABSOLUTE_EXPIRY_PARAMS = ("expires", "expiry", "exp", "ep")
MS_THRESHOLD = 100_000_000_000  # a 13-digit value is milliseconds
BASIC_DATE_RE = re.compile(r"^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$")

Lane = Callable[[str, str], Iterable[Finding]]


def _query_pairs(url: str) -> list[tuple[str, str]]:
    return [(key.lower(), value) for key, value in parse_qsl(urlsplit(url).query,
                                                             keep_blank_values=True)]


def is_signed(url: str) -> bool:
    """Whether this URL's query is a credential rather than a set of options."""
    keys = {key for key, _ in _query_pairs(url)}
    if keys & SIGNATURE_PARAMS:
        return True
    # The CloudFront pair. A lone ``Policy`` is a selector — it makes a credential
    # only beside the key id that verifies it or the expiry it is signed for.
    if "policy" in keys and (
        keys & {"key-pair-id", "key_pair_id", "keypairid"}
        or keys & set(ABSOLUTE_EXPIRY_PARAMS)
    ):
        return True
    # Token/auth credentials are significant even without an expiry: dropping
    # one would make two different fetch URLs look like the same asset. A bare
    # `key` remains a selector unless an expiry makes the credential explicit.
    if keys & {"token", "auth", "auth_key"}:
        return True
    return bool(keys & {"key"}) and bool(
        keys & {"expires", "expire", "exp", "t", "timestamp"}
    )


def expiry_at(url: str) -> float | None:
    """When this URL stops working, in epoch seconds, if the URL says so.

    Unknown is not expired: a URL with no visible expiry is left alone rather
    than refreshed on a hunch, because every hunch costs a page read.
    """
    pairs = dict(_query_pairs(url))
    for name in ABSOLUTE_EXPIRY_PARAMS:
        value = pairs.get(name)
        if value and value.strip().isdigit():
            number = int(value)
            return number / 1000.0 if number >= MS_THRESHOLD else float(number)
    # S3-style signing: the date is when it was signed, the expiry a duration.
    stamp = pairs.get("x-amz-date") or pairs.get("x-goog-date")
    seconds = pairs.get("x-amz-expires") or pairs.get("x-goog-expires")
    if stamp and seconds and seconds.strip().isdigit():
        moment = _basic_date(stamp)
        if moment is not None:
            return moment + float(int(seconds))
    return None


def is_expired(url: str, now: float | None = None) -> bool:
    """Whether the URL's own stated expiry has passed."""
    moment = expiry_at(url)
    if moment is None:
        return False
    return moment <= (time.time() if now is None else now)


def asset_key(url: str) -> tuple[str, str, str, tuple[tuple[str, str], ...]]:
    """What the URL points at, ignoring anything that only proves who asked.

    Volatile and signature parameters drop out; a quality or variant selector
    stays, because ``?q=240p`` and ``?q=1080p`` are different assets even when
    they share a path.
    """
    parts = urlsplit(url)
    kept = sorted(
        (key, value)
        for key, value in _query_pairs(url)
        if key not in VOLATILE_QUERY_PARAMS
    )
    return (
        (parts.scheme or "").lower(),
        (parts.netloc or "").lower(),
        parts.path or "/",
        tuple(kept),
    )


def canonical_url(url: str) -> str:
    """The dedup key for a media URL: volatile params off, unless it is signed.

    Signed URLs are kept whole apart from the fragment. Two signed variants of
    one asset are two different fetchable things — one works, the other is a
    403 — and an index that called them one asset would wave away a download it
    can no longer make. Query pairs are sorted so the key depends on the set of
    options, not on the order the page happened to emit them in.
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return url
    # Decided once, and before the pairs: for a signed URL nothing in the query is
    # noise, so the filter below keeps every pair it was given.
    signed = is_signed(url)
    kept = [
        (key, value)
        for key, value in _query_pairs(url)
        if signed or key not in VOLATILE_QUERY_PARAMS
    ]
    query = "&".join(f"{key}={value}" for key, value in sorted(kept))
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}{parts.path or '/'}" + (
        f"?{query}" if query else ""
    )


def _basic_date(text: str) -> float | None:
    """``20261203T211900Z`` as epoch seconds, or None."""
    match = BASIC_DATE_RE.match(text.strip())
    if not match:
        return None
    year, month, day, hour, minute, second = (int(group) for group in match.groups())
    try:
        return datetime(year, month, day, hour, minute, second, tzinfo=UTC).timestamp()
    except ValueError:
        return None


@dataclass(frozen=True)
class RefreshResult:
    """The outcome of one climb back to the page. ``reason`` is always one name."""

    url: str
    reason: str
    stale_url: str = ""
    candidates: int = 0
    page_reads: int = 0
    detail: str | None = None

    @property
    def refreshed(self) -> bool:
        return self.reason == REFRESHED


class SignatureRefresh:
    """Replace a stale signed URL with the fresh one the page now prints."""

    def __init__(
        self,
        targets: dict | None = None,
        fetch: Fetch | None = None,
        governor: Governor | None = None,
        logbook: Logbook | None = None,
        clock: Callable[[], float] = time.time,
        lanes: tuple[Lane, ...] | None = None,
    ) -> None:
        self.targets = targets
        self.fetch = fetch or page_get
        self.governor = governor
        self.logbook = logbook
        self.clock = clock
        self.lanes = lanes or (
            DomDig(targets, logbook).dig,
            ManifestHunter(targets, logbook).hunt,
        )

    def refresh(self, media_url: str, page_url: str | None) -> RefreshResult:
        """Climb the ladder. Every rung that stops names why."""
        guard(media_url, self.targets)
        if not is_signed(media_url):
            return self._stop(media_url, NOT_SIGNED, media_url)
        if not is_expired(media_url, self.clock()):
            return self._stop(media_url, NOT_EXPIRED, media_url)
        if not page_url:
            # Without the page that minted the token there is nowhere to climb
            # to, and guessing a page URL would be a request to somewhere nobody
            # said the asset lives.
            return self._stop(media_url, NO_PAGE, media_url)

        guard(page_url, self.targets)
        if self.governor is not None:
            try:
                self.governor.acquire(_host(page_url), PAGE)
            except BudgetExhausted as error:
                return self._stop(media_url, BUDGET_EXHAUSTED, media_url, detail=str(error))
        response = self.fetch(page_url)
        if response.status != 200:
            return self._stop(media_url, PAGE_UNREADABLE, media_url,
                              detail=f"status={response.status}")
        body = response.body.decode("utf-8", "replace")

        wanted = asset_key(media_url)
        seen = 0
        printed_stale = False
        for lane in self.lanes:
            for finding in lane(body, page_url):
                if asset_key(finding.url) != wanted:
                    continue
                if finding.url == media_url:
                    # The page is still minting the very token we came to replace.
                    printed_stale = True
                    continue
                if not is_signed(finding.url):
                    # The page now serves this asset unsigned: that is a fresher
                    # answer than any token, and it takes no ladder to prove it.
                    return self._accept(media_url, finding.url, REFRESHED, seen + 1)
                seen += 1
                if is_expired(finding.url, self.clock()):
                    continue
                return self._accept(media_url, finding.url, REFRESHED, seen)
        if printed_stale and seen == 0:
            return self._stop(media_url, TOKEN_UNCHANGED, media_url, candidates=seen)
        return self._stop(media_url, NO_FRESH_TOKEN, media_url, candidates=seen)

    def _accept(self, stale: str, fresh: str, reason: str, candidates: int) -> RefreshResult:
        if self.logbook is not None:
            # The URLs are logged through the redactor, so the new token does not
            # land in the log file either: a signed query is the credential.
            self.logbook.event(
                "signature-refreshed", url=stale, technique="sig_refresh", reason=reason,
                fresh_url=fresh, candidates=candidates,
            )
        return RefreshResult(
            url=fresh, reason=reason, stale_url=stale, candidates=candidates, page_reads=1
        )

    def _stop(
        self,
        stale: str,
        reason: str,
        url: str,
        *,
        candidates: int = 0,
        detail: str | None = None,
    ) -> RefreshResult:
        if self.logbook is not None:
            self.logbook.event(
                "signature-refresh-refused", url=stale, technique="sig_refresh",
                reason=reason, candidates=candidates,
            )
        return RefreshResult(
            url=url, reason=reason, stale_url=stale, candidates=candidates, detail=detail
        )


def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()
