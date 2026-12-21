"""The witness lane: what the page asked for, from the page's own mouth.

Every other FIND lane reads a document and guesses at the media it mentions.
This one watches a browser load the page and records the requests the page
itself made — the calls a signed CDN issued from JavaScript, the API whose
pagination is built at runtime, the segment list assembled by a player. Those
never appear in the HTML, so a lane that only parses text cannot find them, and
nothing here has to guess what the URL means: the page asked for it.

The browser stays operator-side, exactly as it does for
:mod:`scraper.digging.scroll_driver`. This module never imports playwright,
Selenium or CDP: it takes a *witness* — a callable that loads a page and returns
what that page fetched — so the lane is testable against a recorded transcript
and an operator can bring whatever browser they already trust. The absence of a
browser is a named stop (`no-browser`), not an empty result: an empty list from
a lane that never ran is indistinguishable from a page with no media, and that
confusion is exactly what makes a discovery run lie.

Policy makes this the most expensive lane to grant. Watching a page means
running it, and running a page means its JavaScript may talk to the origin on
our behalf — so the grant table refuses ``viewer_emulation`` for everything
except a loopback fixture, even for the operator's own subscribed hosts
(:func:`scraper.core.policy.decide`, pinned by ``tests/test_policy.py``).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass

from ..core.logbook import Logbook
from ..core.targets import visible
from ..detectors.base import (
    KIND_AUDIO,
    KIND_IMAGE,
    KIND_MANIFEST,
    KIND_VIDEO,
    Finding,
    absolutize,
    is_ad_url,
    media_kind,
    require,
)

__all__ = ["NO_BROWSER", "TECHNIQUE", "Observed", "ViewerEmulation", "browser_witness"]

TECHNIQUE = "viewer_emulation"

# The lane's own stop codes. A policy refusal carries its own reason already.
NO_BROWSER = "no-browser"

# What a witness does: load a page, report the requests it made.
Witness = Callable[[str], "Iterable[Observed]"]

# Content types that make a response media even when the path says nothing. The
# path is still the primary signal; this is for extensionless CDN endpoints.
KIND_BY_PREFIX: tuple[tuple[str, str], ...] = (
    ("video/", KIND_VIDEO),
    ("audio/", KIND_AUDIO),
    ("image/", KIND_IMAGE),
)

MANIFEST_TYPES = frozenset(
    {
        "application/vnd.apple.mpegurl",
        "application/x-mpegurl",
        "application/x-mpegurl-playlist",
        "application/dash+xml",
    }
)

# ``application/octet-stream`` is deliberately absent: it is what a lazy server
# calls everything, so it proves a response has bytes, not that they are video.


class NoBrowser(RuntimeError):
    """No witness was supplied, so this lane would report "nothing" for "unrun"."""


@dataclass(frozen=True)
class Observed:
    """One request the page made, as the browser saw it."""

    url: str
    content_type: str = ""
    status: int = 200


class ViewerEmulation:
    """Turn a browser's own requests into findings, allowlist-pruned."""

    def __init__(
        self,
        targets: dict | None = None,
        witness: Witness | None = None,
        logbook: Logbook | None = None,
    ) -> None:
        self.targets = targets
        self.witness = witness
        self.logbook = logbook

    def observe(self, page_url: str) -> list[Finding]:
        """Findings for the media this page fetched. Refused, or it ran."""
        # The gate runs before the browser is touched: a refusal must cost zero
        # page loads, which the test proves with a witness that counts calls.
        require(page_url, TECHNIQUE, self.targets, self.logbook)
        if self.witness is None:
            if self.logbook is not None:
                self.logbook.event("lane-refused", url=page_url, technique=TECHNIQUE,
                                   reason=NO_BROWSER)
            raise NoBrowser(f"{TECHNIQUE} needs a browser witness for {page_url}")
        findings: list[Finding] = []
        for observed in self.witness(page_url) or ():
            finding = self._admit(page_url, observed)
            if finding is not None:
                findings.append(finding)
        if self.logbook is not None:
            self.logbook.event(
                "lane-result", url=page_url, technique=TECHNIQUE, findings=len(findings)
            )
        return findings

    def _admit(self, page_url: str, observed: Observed) -> Finding | None:
        """One observed request, or None with the reason logged."""
        url = absolutize(page_url, str(observed.url))
        if url is None or is_ad_url(url, page_url):
            return None
        if not visible(url, self.targets):
            # The page fetched a host the operator never listed. It is the site's
            # mess, not a licence to leave scope, and not a reason to lose the run.
            if self.logbook is not None:
                self.logbook.event(
                    "media-refused", url=url, technique=TECHNIQUE, reason="not-in-allowlist"
                )
            return None
        kind = media_kind(url) or self._kind_by_type(observed.content_type)
        if kind is None:
            if self.logbook is not None:
                self.logbook.event(
                    "media-refused", url=url, technique=TECHNIQUE, reason="not-media-shaped"
                )
            return None
        if int(observed.status or 0) >= 400:
            # A 403 the player retried is not a finding; a witness reports its
            # failures too, and only a 2xx/3xx is evidence the asset is there.
            if self.logbook is not None:
                self.logbook.event(
                    "media-refused", url=url, technique=TECHNIQUE, reason="observed-error"
                )
            return None
        return Finding(url=url, technique=TECHNIQUE, kind=kind, title=None)

    @staticmethod
    def _kind_by_type(content_type: str) -> str | None:
        """Classify by declared type when the path said nothing. Empty says nothing."""
        kind = (content_type or "").split(";", 1)[0].strip().lower()
        if not kind:
            return None
        for prefix, media in KIND_BY_PREFIX:
            if kind.startswith(prefix):
                return media
        if kind in MANIFEST_TYPES:
            return KIND_MANIFEST
        return None


def browser_witness(page_loader: Callable[[str], object]) -> Witness:
    """Adapt an operator's page loader into a witness.

    ``page_loader`` gets a fresh page-object-ish thing and returns objects with
    ``url``/``content_type``/``status`` — an adapter over
    ``page.on("response")`` is a dozen lines in the operator's own code, and it
    keeps the playwright import out of this package entirely.
    """

    def witness(page_url: str) -> Iterable[Observed]:
        for entry in page_loader(page_url) or ():
            if isinstance(entry, Observed):
                yield entry
            elif isinstance(entry, dict):
                yield Observed(
                    url=str(entry.get("url", "")),
                    content_type=str(entry.get("content_type", entry.get("contentType", ""))),
                    status=int(entry.get("status", 200) or 0),
                )
            else:
                yield Observed(url=str(getattr(entry, "url", entry)))

    return witness
