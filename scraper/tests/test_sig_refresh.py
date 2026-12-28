"""Signed URLs that went stale: climb back to the page, never fake a token.

The alternative — bump the expiry number, which is what ``lib/sig-surgery.js``
tried, and the reason that file is not loaded — is what several of these tests
exist to rule out. Reading an expiry as a number to be increased fights the
signature next to it, because the signature is computed over the expiry.

So the assertions are about *where the new token came from*: the fresh URL's
``Expires`` is the page's own value, not the stale value plus an hour, and the
signature is the page's new one. Plus the two shapes that make the ladder
trustworthy rather than merely busy — it asks for exactly one page read, it asks
for nothing when the budget says no, and a token it cannot believe (still
expired, or the same one the page keeps printing) is reported instead of used.
"""

from __future__ import annotations

from scraper.core.budget import Governor, Policy
from scraper.core.logbook import Logbook
from scraper.digging._fetch import PageResponse
from scraper.posture.sig_refresh import (
    BUDGET_EXHAUSTED,
    NO_FRESH_TOKEN,
    NO_PAGE,
    NOT_EXPIRED,
    NOT_SIGNED,
    PAGE_UNREADABLE,
    REFRESHED,
    TOKEN_UNCHANGED,
    SignatureRefresh,
    asset_key,
    canonical_url,
    expiry_at,
    is_expired,
    is_signed,
)
from scraper.testing import DEV_OPTIN  # noqa: F401 - re-exported for the fixture

PAGE = "https://media.test/watch/1"
STALE = (
    "https://media.test/hls/one.m3u8?Policy=oldpolicy&Signature=oldtoken"
    "&Key-Pair-Id=APKSTALE&Expires=1000"
)
FRESH = (
    "https://media.test/hls/one.m3u8?Policy=newpolicy&Signature=newtoken"
    "&Key-Pair-Id=APKFRESH&Expires=9999"
)
OTHER_ASSET = (
    "https://media.test/hls/two.m3u8?Policy=newpolicy&Signature=newtoken"
    "&Key-Pair-Id=APKFRESH&Expires=9999"
)
ALSO_EXPIRED = (
    "https://media.test/hls/one.m3u8?Policy=midpolicy&Signature=midtoken"
    "&Key-Pair-Id=APKMID&Expires=1500"
)
UNSIGNED = "https://media.test/hls/one.m3u8"


class Fetcher:
    """A page reader that counts what it was asked for."""

    def __init__(self, *responses: PageResponse) -> None:
        self.responses = list(responses)
        self.urls: list[str] = []

    def __call__(self, url: str) -> PageResponse:
        self.urls.append(url)
        return self.responses[min(len(self.urls) - 1, len(self.responses) - 1)]


def page_with(*urls: str) -> PageResponse:
    body = "".join(f'<video src="{url}"></video>' for url in urls)
    return PageResponse(200, f"<html><body>{body}</body></html>".encode())


# -- the ladder -------------------------------------------------------------


def test_a_stale_signed_url_is_replaced_by_the_one_the_page_prints_now(subscribed_cfg):
    """The fresh token is the page's, in the page's own words.

    The arithmetic alternative is visible here: the stale expiry was 1000, so a
    bumped URL would read ``Expires=4600`` and carry the *old* signature.
    """
    fetch = Fetcher(page_with(FRESH))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, PAGE)

    assert result.refreshed is True and result.reason == REFRESHED
    assert result.url == FRESH
    assert "Expires=4600" not in result.url, "the expiry was massaged, not re-minted"
    assert "Signature=newtoken" in result.url
    assert result.page_reads == 1 and fetch.urls == [PAGE]


def test_an_unexpired_signed_url_is_left_alone(subscribed_cfg):
    """An expiry that has not passed is not a problem to solve."""
    fetch = Fetcher(page_with(FRESH))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 100.0).refresh(STALE, PAGE)

    assert result.reason == NOT_EXPIRED and result.url == STALE
    assert fetch.urls == [], "a refresh that was not needed must not read the page"


def test_a_plain_url_needs_no_ladder(subscribed_cfg):
    fetch = Fetcher(page_with(UNSIGNED))
    result = SignatureRefresh(subscribed_cfg, fetch).refresh(UNSIGNED, PAGE)
    assert result.reason == NOT_SIGNED and result.url == UNSIGNED and fetch.urls == []


def test_a_page_that_still_prints_the_same_token_is_reported_not_retried(subscribed_cfg):
    """The host has not minted anything new; saying so is the useful answer.

    Retrying that page in a loop is how a discovery run turns one stale token
    into forty requests.
    """
    fetch = Fetcher(page_with(STALE))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, PAGE)

    assert result.refreshed is False and result.reason == TOKEN_UNCHANGED
    assert result.url == STALE
    assert fetch.urls == [PAGE], "the ladder climbed once, not repeatedly"


def test_a_fresh_token_that_is_itself_expired_is_not_believed(subscribed_cfg):
    """A new-looking token that is already past is not evidence of anything."""
    fetch = Fetcher(page_with(ALSO_EXPIRED))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, PAGE)
    assert result.refreshed is False and result.reason == NO_FRESH_TOKEN


def test_the_same_token_on_another_asset_is_not_a_refresh(subscribed_cfg):
    """Matching is on the asset, not on "any signed URL on the page"."""
    fetch = Fetcher(page_with(OTHER_ASSET))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, PAGE)
    assert result.reason == NO_FRESH_TOKEN and result.url == STALE


def test_a_page_now_serving_the_asset_unsigned_beats_any_token(subscribed_cfg):
    """The strongest rung: the host stopped signing, so nothing expires."""
    fetch = Fetcher(page_with(UNSIGNED))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, PAGE)
    assert result.refreshed is True and result.url == UNSIGNED


# -- what it costs ----------------------------------------------------------


def test_one_page_read_per_stale_url_and_zero_when_the_budget_refuses(subscribed_cfg):
    """The read is metered before the send, like every other request."""
    fetch = Fetcher(page_with(FRESH))
    governor = Governor(policy=Policy(pages_per_min=1))
    ladder = SignatureRefresh(subscribed_cfg, fetch, governor, clock=lambda: 2000.0)

    first = ladder.refresh(STALE, PAGE)
    second = ladder.refresh(STALE, PAGE)

    assert first.reason == REFRESHED
    assert second.reason == BUDGET_EXHAUSTED and second.refreshed is False
    assert fetch.urls == [PAGE]


def test_an_unreadable_page_stops_with_its_own_name(subscribed_cfg):
    fetch = Fetcher(PageResponse(403, b"no"))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, PAGE)
    assert result.reason == PAGE_UNREADABLE and not result.refreshed


def test_no_known_page_means_no_climb(subscribed_cfg):
    """Guessing a page URL would be a request to somewhere nobody said this lives."""
    fetch = Fetcher(page_with(FRESH))
    result = SignatureRefresh(subscribed_cfg, fetch, clock=lambda: 2000.0).refresh(STALE, None)
    assert result.reason == NO_PAGE and fetch.urls == []


def test_a_refusal_is_logged_with_a_reason(subscribed_cfg):
    logbook = Logbook()
    SignatureRefresh(subscribed_cfg, Fetcher(page_with(STALE)), logbook=logbook,
                     clock=lambda: 2000.0).refresh(STALE, PAGE)
    refusals = [line for line in logbook.lines() if line["kind"] == "signature-refresh-refused"]
    assert [line["reason"] for line in refusals] == [TOKEN_UNCHANGED]


# -- the URL vocabulary the index shares ------------------------------------


def test_a_signed_url_and_its_refresh_are_the_same_asset(subscribed_cfg):
    assert asset_key(STALE) == asset_key(FRESH)
    assert is_signed(STALE) and is_expired(STALE, 2000.0) and not is_expired(STALE, 100.0)
    assert expiry_at(STALE) == 1000.0


def test_a_lone_policy_is_a_selector_not_a_credential(subscribed_cfg):
    """``?policy=abc`` picks a variant; beside the key id that verifies it, it signs.

    Calling every ``policy`` parameter a signature would make ordinary URLs look
    signed — and then the canonical key keeps a parameter the page mints afresh,
    which is the noise this vocabulary exists to drop.
    """
    assert not is_signed("https://media.test/a.mp4?Policy=abc")
    assert not is_signed("https://media.test/a.mp4?policy=abc&t=1760000000")
    assert is_signed("https://media.test/a.mp4?Policy=abc&Key-Pair-Id=APK1")
    assert canonical_url("https://media.test/a.mp4?Policy=abc") == "https://media.test/a.mp4"


def test_a_different_quality_variant_is_a_different_asset(subscribed_cfg):
    """A selector is not a token: 240p and 1080p are two files, signed or not."""
    low = "https://media.test/hls/one.m3u8?q=240p&Signature=a&Policy=a&Key-Pair-Id=a&Expires=1"
    high = "https://media.test/hls/one.m3u8?q=1080p&Signature=a&Policy=a&Key-Pair-Id=a&Expires=1"
    assert asset_key(low) != asset_key(high)


def test_millisecond_expiries_are_read_as_milliseconds(subscribed_cfg):
    assert expiry_at("https://media.test/a.mp4?Signature=x&Expires=1760000000000") == 1_760_000_000.0


def test_an_s3_style_signature_reports_its_own_window(subscribed_cfg):
    """The signing date plus the duration is when it stops working.

    2026-12-03T00:00:00Z is 1796256000; a 3600-second window ends at
    1796259600, which is what an absolute ``Expires`` of the same value says.
    """
    url = (
        "https://media.test/a.mp4?X-Amz-Signature=abc"
        "&X-Amz-Date=20261203T000000Z&X-Amz-Expires=3600"
    )
    assert is_signed(url)
    assert expiry_at(url) == 1_796_259_600.0
    assert expiry_at(url) == expiry_at("https://media.test/a.mp4?Expires=1796259600")


def test_an_unsigned_url_canonically_drops_what_a_signed_one_keeps(subscribed_cfg):
    """The rule the dedup index inherits, stated once.

    Stripping ``Signature`` beside ``Policy`` and ``Key-Pair-Id`` leaves a URL
    that answers 403, so those two are not interchangeable and the index must
    not call them one asset. An *unsigned* URL's ``&rnd=`` is different: it is
    noise, and dropping it is what stops one file looking new every time.
    """
    noisy_unsigned = "https://media.test/a.mp4?rnd=77&q=240p"
    calm_unsigned = "https://media.test/a.mp4?q=240p"
    assert canonical_url(noisy_unsigned) == canonical_url(calm_unsigned)

    signed = "https://media.test/a.mp4?Signature=abc&Policy=p&Key-Pair-Id=k&rnd=77"
    stripped = "https://media.test/a.mp4?Policy=p&Key-Pair-Id=k&rnd=77"
    assert canonical_url(signed) != canonical_url(stripped)



def test_token_only_credential_is_not_canonicalized_away(subscribed_cfg):
    token_only = "https://media.test/a.mp4?token=abc"
    assert is_signed(token_only)
    assert canonical_url(token_only) == token_only
    # Refresh comparison still ignores the rotating credential itself.
    assert asset_key(token_only) == asset_key("https://media.test/a.mp4?token=def")
