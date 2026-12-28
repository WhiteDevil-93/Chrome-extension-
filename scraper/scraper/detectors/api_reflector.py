"""Replay the page's own API calls, GET-only, wearing the page's own session.

A SPA got its playlist from ``/api/v1/media?id=9`` — a URL no HTML mentions.
The browser recorded that fetch; replaying it (same session, same scope) is
not a guess, it is the site's own traffic pattern. The lanes' hard edges:

* **GET only.** A recorded POST/PUT/DELETE is a state change; replaying one
  could buy something, rate a like, or delete a clip. Recorded writes are
  named and skipped, never sent.
* **Policy first.** ``api_reflector`` is a SESSION technique: an origin that
  has not earned session traffic gets a classified stop before a socket opens.
* **Metered.** Every replay takes a page grant from the governor; a refusal
  costs zero requests.
* **Redaction.** Log lines go through the shared Logbook — the recorded
  request's Cookie header never reaches a log, and neither does a signed URL's
  query.
"""

from __future__ import annotations

import re
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field

from ..core.budget import PAGE, Governor
from ..core.logbook import Logbook
from ..core.targets import guard
from ..session.rider import SessionRider
from .base import Finding, absolutize, media_kind, require
from .manifest_hunter import ManifestHunter

TECHNIQUE = "api_reflector"


@dataclass(frozen=True)
class RecordedRequest:
    """One request the browser made, as the CDP recorder saw it."""

    url: str
    method: str = "GET"
    referer: str | None = None


@dataclass(frozen=True)
class ReflectResponse:
    status: int
    content_type: str = ""
    body: bytes = b""


Transport = Callable[[str, tuple[tuple[str, str], ...]], ReflectResponse]


@dataclass
class ApiReflector:
    """Replay recorded GETs through the session, harvest what came back."""

    targets: dict | None = None
    rider: SessionRider | None = None
    governor: Governor | None = None
    transport: Transport | None = None
    logbook: Logbook | None = None
    hunter: ManifestHunter = field(default_factory=ManifestHunter)

    def reflect(self, records: Iterable[RecordedRequest], page_url: str) -> list[Finding]:
        require(page_url, TECHNIQUE, self.targets, self.logbook)
        findings: list[Finding] = []
        seen: set[str] = set()
        for record in records:
            # M-34: the technique register is per record, not per page. guard()
            # already runs per record; require() used to run once for page_url,
            # so a record the allowlist waved through never entered the book.
            require(record.url, TECHNIQUE, self.targets, self.logbook)
            guard(record.url, self.targets)
            if record.method.upper() != "GET":
                if self.logbook is not None:
                    self.logbook.event(
                        "replay-skipped", url=record.url,
                        reason=f"not-get:{record.method.lower()}",
                    )
                continue
            host = self._host(record.url)
            if self.governor is not None:
                self.governor.acquire(host, PAGE)
            response = self._send(record, page_url)
            for finding in self._harvest(record, response):
                if finding.url in seen:
                    continue
                seen.add(finding.url)
                findings.append(finding)
        return findings

    def _send(self, record: RecordedRequest, page_url: str | None = None) -> ReflectResponse:
        sender = self.transport or _urllib_transport
        headers: list[tuple[str, str]] = []
        if self.rider is not None:
            cookie = self.rider.cookie_header(record.url)
            if cookie:
                headers.append(("Cookie", cookie))
        referer = record.referer or page_url
        if referer:
            # Referer policy belongs to the replay, not to whether a cookie
            # rider happens to be configured.
            headers.append(("Referer", referer))
        return sender(record.url, tuple(headers))

    def _harvest(self, record: RecordedRequest, response: ReflectResponse) -> list[Finding]:
        out: list[Finding] = []
        kind = media_kind(record.url)
        content_kind = _kind_from_content_type(response.content_type)
        payload_kind = _payload_kind(kind, content_kind, response)
        if response.status == 200 and payload_kind:
            out.append(Finding(url=record.url, technique=TECHNIQUE, kind=payload_kind,
                                meta={"attribute": "replay"}))
            return out
        if response.status != 200:
            if self.logbook is not None:
                self.logbook.event("replay-refused", url=record.url,
                                   reason=f"http-{response.status}")
            return out
        text = response.body.decode("utf-8", "replace")
        for candidate in self.hunter._candidates(text):
            absolute = absolutize(record.url, candidate)
            if absolute is None:
                continue
            candidate_kind = media_kind(absolute)
            if candidate_kind is None:
                continue
            out.append(Finding(url=absolute, technique=TECHNIQUE, kind=candidate_kind,
                                meta={"attribute": "replay-body"}))
        if not out and self.logbook is not None:
            self.logbook.event("replay-empty", url=record.url, reason="no-media-in-body")
        return out

    @staticmethod
    def _host(url: str) -> str:
        from urllib.parse import urlsplit

        return (urlsplit(url).hostname or "").lower()


def _kind_from_content_type(content_type: str) -> str | None:
    flat = (content_type or "").split(";", 1)[0].strip().lower()
    if flat.startswith("video/"):
        return "video"
    if flat.startswith("audio/"):
        return "audio"
    if flat.startswith("image/"):
        return "image"
    if flat in ("application/vnd.apple.mpegurl", "application/x-mpegurl", "application/dash+xml"):
        return "playlist"
    return None


def _payload_kind(url_kind: str | None, content_kind: str | None,
                  response: ReflectResponse) -> str | None:
    """Validate the body before a URL suffix or MIME claim becomes a finding."""
    if response.status != 200 or not response.body:
        return None
    declared = (response.content_type or "").split(";", 1)[0].strip().lower()
    head = response.body[:512].lstrip().lower()
    if url_kind == "playlist" or content_kind == "playlist":
        if b"#extm3u" in head or re.search(br"<(?:[a-z_][\w.-]*:)?mpd(?:\s|>)", head):
            return "playlist"
        return None
    if head.startswith(b"<") or declared in {
        "text/html", "application/xhtml+xml", "text/xml", "application/xml"
    }:
        return None
    if declared and declared not in ("application/octet-stream", "binary/octet-stream") \
            and content_kind is None:
        return None
    if url_kind and content_kind and url_kind != content_kind:
        return None
    return content_kind or url_kind


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """M-34: bare urlopen follows redirects carrying the Cookie/Referer the
    rider attached, so a 302 to any host received the session. Returning None
    from redirect_request stops the chain and hands the 3xx back as final."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _origin_of(url: str) -> str:
    split = urllib.parse.urlsplit(url)
    return f"{split.scheme}://{split.netloc}"


def _urllib_transport(url: str, headers: tuple[tuple[str, str], ...]) -> ReflectResponse:
    opener = urllib.request.build_opener(_NoRedirect())
    original = _origin_of(url)
    current = url
    for _ in range(6):
        # The credential rides only while the origin holds; a cross-origin hop
        # travels anonymous, the same contract the page lane keeps.
        hop_headers = dict(headers)
        if _origin_of(current) != original:
            hop_headers.pop("Cookie", None)
            hop_headers.pop("Referer", None)
        request = urllib.request.Request(current, headers=hop_headers)
        try:
            with opener.open(request, timeout=15) as response:
                return ReflectResponse(
                    status=int(response.status),
                    content_type=str(response.headers.get("Content-Type") or ""),
                    body=response.read(512 * 1024),
                )
        except urllib.error.HTTPError as error:
            code = int(error.code)
            if code in (301, 302, 303, 307, 308) and error.headers:
                location = error.headers.get("Location")
                if location:
                    current = urllib.parse.urljoin(current, location)
                    continue
            return ReflectResponse(status=code)
        except (urllib.error.URLError, OSError, TimeoutError):
            return ReflectResponse(status=0)
    return ReflectResponse(status=0)
