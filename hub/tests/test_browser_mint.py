from types import SimpleNamespace

from hub import browser_mint
from hub.app import _network_fresh_url


def test_headless_chrome_uses_isolated_profile_and_tor():
    seen = {}

    def runner(args, **kwargs):
        seen["args"] = args
        seen["kwargs"] = kwargs
        return SimpleNamespace(returncode=0, stdout="<video src='https://cdn.test/fresh.mp4'>")

    body = browser_mint.render("https://site.test/watch/1", {
        "executable": "chrome.exe", "profile": "E:/isolated", "proxy": "socks5://127.0.0.1:19050"}, runner=runner)
    assert "fresh.mp4" in body
    assert seen["args"][0] == "chrome.exe"
    assert "--headless=new" in seen["args"]
    assert "--user-data-dir=E:/isolated" in seen["args"]
    assert "--proxy-server=socks5://127.0.0.1:19050" in seen["args"]
    assert seen["kwargs"]["creationflags"]


def test_browser_dom_can_supply_the_fresh_url():
    class NoFresh:
        def _attach_fresh_url(self, item, url, proxies, verdict):
            return {}

    fresh = _network_fresh_url({
        "url": "https://cdn.test/dead.mp4",
        "pageUrl": "https://site.test/watch/1",
        "metadata": {"delegatePreviousStatus": "expired"},
    }, NoFresh(), browser=lambda page: "<video src='https://cdn.test/fresh.mp4'>")
    assert fresh == "https://cdn.test/fresh.mp4"


def test_ad_candidates_are_rejected_in_favour_of_the_main_video():
    html = """
      <script src="https://rawforfans.com/ad.mp4"></script>
      <div id="ad-banner"><video src="https://cdn.test/ad.mp4"></video></div>
      <video id="main-player" class="content">
        <source src="https://cdn.test/main.mp4" type="video/mp4">
      </video>
    """
    assert browser_mint.extract_primary_video_url(html, "https://site.test/watch/1") \
        == "https://cdn.test/main.mp4"
