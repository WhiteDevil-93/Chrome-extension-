"""Hotlink posture: what a CDN needs to see before it calls a request its own.

A media URL that plays in the player returns 403 — or an HTML error page — to a
background fetch that sends no ``Referer``, because the host compares the
referrer's origin against its own allow list. This is the Python port of the
extension's ``hotlinkHeadersFor`` (``lib/header-engine.js``), with the same two
forms, because hosts check both and the stricter check is the page-scoped one:

* ``Referer: <origin>/`` — the shape a site checks when it only wants to know
  which site the request came from;
* ``Referer: <origin><pathname>`` — when the guard compares the full path, which
  is the common way a site lets its own player through and blocks everything
  else. The page-scoped form satisfies both, so it wins whenever the page has a
  path at all.

``Origin`` rides only when the media lives on a different origin than the page:
sending it same-origin is noise, and several hosts check it as well as
``Referer``, so it is added exactly where the comparison happens.

No page URL means no posture, not a guessed one: a fabricated referrer is a
claim about a page nobody visited. An unparsable URL sends nothing rather than
sending a malformed header, which is the same rule the extension follows — a
bad header can cost the whole request.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import replace
from typing import TypeVar
from urllib.parse import urlsplit

__all__ = ["hotlink_headers", "merge_headers", "origin_of", "page_referer", "with_posture"]


def origin_of(url: str) -> str | None:
    """``scheme://host[:port]`` for a URL we could actually fetch, else None."""
    try:
        parts = urlsplit(str(url))
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return None
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}"


def page_referer(page_url: str) -> str | None:
    """The Referer value to send for a page: page-scoped when it has a path.

    The bare origin ends in a slash (``https://site/``) because that is what the
    extension sends, and a guard that string-compares the referer does not forgive
    a missing one.
    """
    origin = origin_of(page_url)
    if origin is None:
        return None
    return origin + (urlsplit(str(page_url)).path or "/")


def hotlink_headers(
    page_url: str | None, media_url: str | None, *, enabled: bool = True
) -> tuple[tuple[str, str], ...]:
    """The hotlink headers for one media request, in the order to send them.

    ``enabled`` is the port of the extension's "send referrer headers" setting:
    both of these identify the page you came from, so a user who turned that
    privacy switch off meant both of them.
    """
    referer = page_referer(page_url) if (page_url and enabled) else None
    if referer is None:
        return ()
    headers: list[tuple[str, str]] = [("Referer", referer)]
    page_origin = origin_of(page_url or "")
    media_origin = origin_of(media_url or "")
    if page_origin is not None and media_origin is not None and page_origin != media_origin:
        headers.append(("Origin", page_origin))
    return tuple(headers)


def merge_headers(
    base: Iterable[tuple[str, str]], override: Iterable[tuple[str, str]]
) -> tuple[tuple[str, str], ...]:
    """Two header sets as one, first occurrence of a name winning.

    The caller's own headers are the specific ones and they came first, so a
    posture default never overwrites a Referer or Cookie the session already
    chose. Header names are case-insensitive on the wire, so the comparison is
    too; the spelling that survives is the first one seen.
    """
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    for name, value in list(base) + list(override):
        key = str(name).strip().lower()
        if key in seen:
            continue
        seen.add(key)
        out.append((str(name), str(value)))
    return tuple(out)


ItemT = TypeVar("ItemT")


def with_posture(item: ItemT, page_url: str | None = None, *, enabled: bool = True) -> ItemT:
    """The item with hotlink posture filled in around what it already carries.

    ``page_url`` defaults to the item's own recorded referer, which is the page
    the finding came from — so a manifest written by a run carries posture
    without the caller having to remember to ask for it.
    """
    source = page_url if page_url is not None else item.referer
    posture = hotlink_headers(source, item.url, enabled=enabled)
    if not posture:
        return item
    # ``replace`` rather than a constructor call: this module describes a shape,
    # it does not own one, and a caller's subclass keeps its fields this way.
    return replace(
        item,
        headers=merge_headers(item.headers, posture),
        referer=item.referer or (page_referer(source) if source else None),
    )
