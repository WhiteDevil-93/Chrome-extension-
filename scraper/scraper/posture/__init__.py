"""Posture: how a request is made, and what the machine does with what it proved.

Discovery is usually won or lost on manners rather than cleverness. The same URL
answers 206 to a browser-shaped ranged request and 403 to a bare one; the same
asset is invisible to a parser and obvious to a browser that ran the page; the
same signed link is alive for an hour and then is a different fact. This package
holds those rules — hotlink headers, range discipline, the witness lane, the
signed-URL ladder, and the index that stops us asking twice.

Nothing here opens a page on its own initiative: each piece is handed a fetch,
a witness, or a verdict and reports what follows.
"""

from __future__ import annotations

from .range_discipline import Pacer, RangeDiscipline, RangeVerdict, retry_after_seconds
from .referer_posture import hotlink_headers, merge_headers, origin_of, page_referer, with_posture
from .sig_refresh import (
    SignatureRefresh,
    asset_key,
    canonical_url,
    expiry_at,
    is_expired,
    is_signed,
)
from .viewer_emulation import NO_BROWSER, NoBrowser, Observed, ViewerEmulation, browser_witness

__all__ = [
    "NO_BROWSER",
    "NoBrowser",
    "Observed",
    "Pacer",
    "RangeDiscipline",
    "RangeVerdict",
    "SignatureRefresh",
    "ViewerEmulation",
    "asset_key",
    "browser_witness",
    "canonical_url",
    "expiry_at",
    "hotlink_headers",
    "is_expired",
    "is_signed",
    "merge_headers",
    "origin_of",
    "page_referer",
    "retry_after_seconds",
    "with_posture",
]
