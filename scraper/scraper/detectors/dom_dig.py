"""The page's own markup: ``<video>``, lazy-load attributes, srcsets, meta tags.

The failure mode this exists for is the lazy player: the real file lives in
``data-src`` (or ``data-video-src``, ``data-hlsurl``…), and ``src`` is a
placeholder or absent, so a sweep that reads only ``src`` and ``<a href>``
confesses nothing while the browser knows exactly what it will load. This lane
accepts *any* attribute whose value resolves to a media kind, plus the social
meta tags a page publishes about its own player, and keeps the attribute name
on the finding so a human can see where each URL came from.
"""

from __future__ import annotations

from ..core.logbook import Logbook
from .base import Finding, absolutize, media_kind, require

TECHNIQUE = "dom_dig"

# Meta tags that declare the page's media regardless of file extension.
META_KEYS = {
    "og:video": "video",
    "og:video:url": "video",
    "og:video:secure_url": "video",
    "og:audio": "audio",
    "twitter:player:stream": "video",
    "twitter:image": "image",
    "og:image": "image",
}


class DomDig:
    """Sweep one document for media its own tags admit to."""

    def __init__(self, targets: dict | None = None, logbook: Logbook | None = None) -> None:
        self.targets = targets
        self.logbook = logbook

    def dig(self, html: str, page_url: str) -> list[Finding]:
        require(page_url, TECHNIQUE, self.targets, self.logbook)
        parser = _MediaParser(page_url)
        parser.feed(html)
        return parser.findings()


class _MediaParser:
    """Minimal, forgiving, order-preserving. A broken tag costs an attribute, not a page."""

    def __init__(self, page_url: str) -> None:
        self.page_url = page_url
        self._seen: set[tuple[str, str]] = set()
        self._out: list[Finding] = []

    def feed(self, html: str) -> None:
        from html.parser import HTMLParser

        outer = self

        class Handler(HTMLParser):
            def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
                outer._element(tag, attrs)

            def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
                outer._element(tag, attrs)

        Handler(convert_charrefs=True).feed(html)

    def findings(self) -> list[Finding]:
        return list(self._out)

    def _emit(self, raw: str, attribute: str, kind_hint: str | None = None) -> None:
        absolute = absolutize(self.page_url, raw)
        if absolute is None:
            return
        kind = media_kind(absolute) or kind_hint
        if kind is None:
            return
        key = (absolute, attribute)
        if key in self._seen:
            return
        self._seen.add(key)
        self._out.append(
            Finding(url=absolute, technique=TECHNIQUE, kind=kind, meta={"attribute": attribute})
        )

    def _element(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values: dict[str, str] = {}
        for name, value in attrs:
            if name and value:
                values[name.lower()] = value.strip()
        if tag == "meta":
            key = (values.get("property") or values.get("name") or "").lower()
            hint = META_KEYS.get(key)
            if hint and values.get("content"):
                self._emit(values["content"], key, hint)
            return
        if tag == "img":
            candidates = _srcset(values) if _looks_srcset(values) else []
            # A placeholder src must not hide a valid lazy attribute. Emit
            # both candidates; _emit's URL/attribute dedup keeps the result
            # stable when they name the same asset.
            candidates.append(values.get("data-src") or "")
            candidates.append(values.get("src") or "")
            for candidate in candidates:
                for token in candidate.split(","):
                    url = token.strip().split(" ")[0]
                    if url:
                        self._emit(url, "img")
            return
        for name, value in values.items():
            if name in ("src", "href", "poster", "srcset", "data-src", "data-hq-video",
                        "data-video", "data-video-src", "data-hls", "data-hlsurl",
                        "data-mp4", "data-original", "data-playback-url-html5"):
                for token in value.split(",") if "srcset" in name else (value,):
                    url = token.strip().split(" ")[0]
                    if url:
                        self._emit(url, name)
            elif name.startswith("data-"):
                # Any remaining data-* attribute that resolves to media: lazy players
                # invent their own attribute names every sprint.
                for token in value.split(","):
                    url = token.strip().split(" ")[0]
                    if url and media_kind(absolutize(self.page_url, url) or ""):
                        self._emit(url, name)


def _looks_srcset(values: dict[str, str]) -> bool:
    return any("srcset" in name for name in values)


def _srcset(values: dict[str, str]) -> list[str]:
    return [value for name, value in values.items() if "srcset" in name]
