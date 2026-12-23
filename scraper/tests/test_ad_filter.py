from __future__ import annotations

from scraper.detectors.base import KIND_VIDEO, is_ad_url, media_kind
from scraper.output import AcquisitionItem, render_hls
from scraper.run import DiscoveryRun
from scraper.testing import DEV_OPTIN, make_targets


HOST = "pedohub3cpqjaav3a5mmje3uweoavma3k4ye5rl4ar72yyz6z3ozrvqd.onion"
PAGE = f"http://{HOST}/"
STREAM = f"{PAGE}stream/x3mamnfjrwrz/80p"
BANNER = f"{PAGE}ads/p6n6mu4n228s/banner"


def test_ad_urls_are_not_media_and_stream_is_video():
    assert is_ad_url(BANNER)
    assert media_kind(BANNER) is None
    assert media_kind(STREAM) == KIND_VIDEO
    assert media_kind(f"{PAGE}watch/9") is None


def test_interstitial_page_context_excludes_cdn_creative():
    page = "https://creative.sexchatters.com/LPOmega?trafficType=interstitial&usePreroll=1"
    media = "https://video.sacdnssedge.com/video/5d7cf007e0dfc5f0984d830039d6ba89.mp4"
    assert is_ad_url(media, page)
    assert not is_ad_url(media, "https://site.test/video/1")
    manifest = render_hls([AcquisitionItem(url=media, referer=page)])
    assert media not in manifest


def test_exdynsrv_iframe_is_ad_not_media():
    page = "https://a.exdynsrv.com/iframe.php?idzone=6126148&size=300x100"
    media = "https://z6v2p9a8.bkcdn.net/library/940460/clip.mp4"
    assert is_ad_url(page)
    assert is_ad_url(media, page)
    assert not is_ad_url(media, "https://familyporner.com/140151-real-stepmother/")


def test_discovery_and_manifest_exclude_ad_but_keep_real_stream(monkeypatch):
    monkeypatch.setenv(DEV_OPTIN, "1")
    targets = make_targets(dev_hosts=(HOST,))
    html = f'''<html><head><meta property="og:image" content="/ads/p6n6mu4n228s/banner"></head>
    <body><video poster="/ads/p6n6mu4n228s/banner"><source src="/stream/x3mamnfjrwrz/80p"></video></body></html>'''
    run = DiscoveryRun(targets=targets, use_oracles=False, max_links=0, max_pagination=0)
    result = run.discover(PAGE, seed_html=html)
    assert [item.url for item in result.items] == [STREAM]
    manifest = render_hls(result.items, targets)
    assert BANNER not in manifest
    assert STREAM in manifest
