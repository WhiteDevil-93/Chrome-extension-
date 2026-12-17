from types import SimpleNamespace

from hub.app import _network_fresh_url

from hub import browser_mint


def test_headless_chrome_uses_isolated_profile_and_tor():
    seen = {}

    def runner(args, **kwargs):
        seen["args"] = args
        seen["kwargs"] = kwargs
        return SimpleNamespace(returncode=0, stdout="<script type='application/ld+json'>{\"@type\":\"VideoObject\",\"contentUrl\":\"https://cdn.test/fresh.mp4\"}</script>")

    body = browser_mint.render("https://site.test/watch/1", {
        "executable": "chrome.exe", "profile": "E:/isolated", "proxy": "socks5://127.0.0.1:19050"}, runner=runner)
    assert "fresh.mp4" in body
    assert seen["args"][0] == "chrome.exe"
    assert "--headless=new" in seen["args"]
    assert "--user-data-dir=E:/isolated" in seen["args"]
    assert "--proxy-server=socks5://127.0.0.1:19050" in seen["args"]
    assert seen["kwargs"]["creationflags"]
    assert seen["kwargs"]["encoding"] == "utf-8"
    assert seen["kwargs"]["errors"] == "replace"
    assert "text" not in seen["kwargs"]


def test_browser_dom_can_supply_the_fresh_url():
    class NoFresh:
        def _attach_fresh_url(self, item, url, proxies, verdict):
            return {}

    fresh = _network_fresh_url({
        "url": "https://cdn.test/dead.mp4",
        "pageUrl": "https://site.test/watch/1",
        "metadata": {"delegatePreviousStatus": "expired"},
    }, NoFresh(), browser=lambda page: "<script type='application/ld+json'>{\"@type\":\"VideoObject\",\"contentUrl\":\"https://cdn.test/fresh.mp4\"}</script>")
    assert fresh == "https://cdn.test/fresh.mp4"


def test_schema_main_video_is_used_instead_of_an_ad_player():
    html = """
      <script type="application/ld+json">
        {"@type":"VideoObject","duration":"PT18M51S",
         "contentUrl":"https://site.test/play/main/manifest"}
      </script>
      <div id="ad-banner"><video src="https://cdn.test/banner.mp4"></video></div>
    """
    assert browser_mint.extract_primary_video_url(html, "https://site.test/watch/1") \
        == "https://site.test/play/main/manifest"


def test_unlabelled_players_are_not_guessed_to_be_the_main_video():
    html = """
      <a rel="sponsored" aria-label="Free creator videos">
        <video autoplay loop muted src="https://cdn.test/banner.mp4"></video>
      </a>
    """
    assert browser_mint.extract_primary_video_url(html, "https://site.test/watch/1") is None
