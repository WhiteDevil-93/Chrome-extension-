"""Bypass-ladder tests for native-host/bypass.py.

Every lane is exercised against a loopback mock origin (the pattern hub/tests/
test_lane2.py uses) or a monkeypatched fetcher; nothing here touches the live
internet. The archive lanes hard-code archive.ph / archive.org URLs, so they
are tested by intercepting _browser_get and asserting both the request they
build and the payload they parse.
"""

import importlib.util
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import quote, urlsplit

import pytest

_SPEC = importlib.util.spec_from_file_location(
    "bypass_under_test", Path(__file__).with_name("bypass.py"))
bypass = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(bypass)

LONG = "The article body continues with several paragraphs of text. " * 30
ARTICLE_PAGE = ("<html><body><article>" + LONG * 2 + "</article>"
                + "padding " * 300 + "</body></html>")
MAIN_PAGE = "<html><body><main>" + LONG + "</main></body></html>"
RSS_BODY = "Feed body paragraph. " * 100


def page(html, status=200):
    """Route handler serving one fixed HTML page."""
    def route(path, headers):
        return (status, {"Content-Type": "text/html; charset=utf-8"},
                html.encode("utf-8"))
    return route


def header_of(headers, name):
    return next((v for k, v in headers.items() if k.lower() == name.lower()), None)


def _route_table(routes):
    class Origin(BaseHTTPRequestHandler):
        seen = []

        def do_GET(self):
            parts = urlsplit(self.path)
            type(self).seen.append((self.path, dict(self.headers)))
            handler = routes.get(parts.path)
            if handler is None:
                status, headers, body = 404, {}, b""
            else:
                status, headers, body = handler(self.path, dict(self.headers))
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    return Origin


@pytest.fixture
def origins():
    """Start loopback origins; start(routes) returns (base_url, handler_class)."""
    started = []

    def start(routes):
        handler = _route_table(routes)
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        started.append(server)
        return f"http://127.0.0.1:{server.server_address[1]}", handler

    yield start

    for server in started:
        server.shutdown()
        server.server_close()


@pytest.fixture(autouse=True)
def _clear_tactic_memory(tmp_path, monkeypatch):
    """The ladder memory is on disk and shared across runs, so a test that
    records a host would otherwise write into the operator's real store.
    Point it at a temp file and reset the cached copy."""
    monkeypatch.setattr(bypass, "MEMORY_DIR", str(tmp_path))
    monkeypatch.setattr(bypass, "MEMORY_PATH", str(tmp_path / "lane-memory.json"))
    bypass._LAST.update({"status": None, "bytes": 0, "blocked": False,
                         "entitlement": False, "shell": False})
    bypass._MEMORY = {}
    yield
    bypass._MEMORY = None


def test_amp_lane_returns_article_text(origins):
    base, _ = origins({"/article": page(ARTICLE_PAGE)})
    payload = json.loads(bypass.try_amp(base + "/article"))
    assert payload["source"] == "amp"
    assert "The article body continues" in payload["text"]


def test_rss_lane_returns_feed_body(origins):
    feed = ('<?xml version="1.0" encoding="UTF-8"?><rss><channel>'
            '<item><title>Slug page</title><link>http://site.test/slug-page</link>'
            f"<content:encoded>{RSS_BODY}</content:encoded></item>"
            "</channel></rss>")
    base, _ = origins({"/feed": page(feed)})
    payload = json.loads(bypass.try_rss(base + "/slug-page"))
    assert payload["source"] == "rss"
    assert "Feed body paragraph" in payload["text"]


def test_incognito_lane_returns_server_rendered_text(origins):
    base, _ = origins({"/article": page(MAIN_PAGE)})
    payload = json.loads(bypass.try_incognito(base + "/article"))
    assert payload["source"] == "direct"


def test_embedded_json_lane_reads_script_payload(origins):
    payload_json = json.dumps(
        {"article": {"body": "<p>" + "Embedded body sentence. " * 100 + "</p>"}})
    html = ('<html><head><script src="https://cdn.test/article-embed.js">'
            + payload_json + "</script></head><body><main>stub</main></body></html>")
    base, _ = origins({"/article": page(html)})
    payload = json.loads(bypass.try_embedded_json(base + "/article"))
    assert payload["source"] == "api"
    assert "Embedded body sentence" in payload["text"]


def test_embedded_json_lane_reads_inline_script_without_src(origins):
    payload_json = json.dumps(
        {"article": {"body": "<p>" + "Inline embedded sentence. " * 100 + "</p>"}})
    html = ('<html><head><script type="application/json">'
            + payload_json + "</script></head><body><main>stub</main></body></html>")
    base, _ = origins({"/article": page(html)})
    payload = json.loads(bypass.try_embedded_json(base + "/article"))
    assert payload["source"] == "api"
    assert "Inline embedded sentence" in payload["text"]


def test_bot_lane_returns_full_text_only_for_googlebot(origins):
    stub = "<html><body><main>stub</main></body></html>"

    def route(path, headers):
        body = ARTICLE_PAGE if "Googlebot" in (headers.get("User-Agent") or "") else stub
        return (200, {"Content-Type": "text/html; charset=utf-8"}, body.encode())

    base, _ = origins({"/article": route})
    payload = json.loads(bypass.try_bot_ua(base + "/article"))
    assert payload["source"] == "bot"


def test_media_extraction_pulls_players_streams_and_images(origins):
    html = (
        '<html><head><meta property="og:image" content="http://cdn.test/og.jpg">'
        "</head><body>\n"
        '<video src="http://cdn.test/player.mp4">'
        '<source src="http://cdn.test/player-src.mp4"></video>\n'
        '<img src="http://cdn.test/thumb.jpg">\n'
        '"https:\\/\\/cdn.test\\/plyr\\/clip.mp4?token=abc"\n'
        "https://cdn.test/live/master.m3u8?token=h\n"
        'background: url("http://cdn.test/bg.gif");\n'
        "</body></html>")
    base, _ = origins({"/post": page(html)})
    payload = json.loads(bypass.extract_media_urls(base + "/post"))

    assert "http://cdn.test/player.mp4" in payload["video_sources"]
    assert "http://cdn.test/player-src.mp4" in payload["video_sources"]
    assert "https://cdn.test/live/master.m3u8?token=h" in payload["hls_streams"]
    # The escaped-slash Plyr form is queued unescaped, and its escaped twin is
    # deduped away rather than queued as a second task.
    assert "https://cdn.test/plyr/clip.mp4?token=abc" in payload["hls_streams"]
    assert not [u for u in payload["hls_streams"] if "\\/" in u]
    for image in ("http://cdn.test/thumb.jpg", "http://cdn.test/og.jpg",
                  "http://cdn.test/bg.gif"):
        assert image in payload["images"]


def test_credential_rides_only_on_the_original_origin(origins):
    holder = {}

    def redirect_cross_origin(path, headers):
        return (302, {"Location": holder["leak"] + "/leak"}, b"")

    def redirect_same_origin(path, headers):
        return (302, {"Location": "/after"}, b"")

    cross_base, cross_handler = origins({
        "/start": redirect_cross_origin,
        "/same": redirect_same_origin,
        "/after": page("landed same origin"),
    })
    leak_base, leak_handler = origins({"/leak": page("leak origin")})
    holder["leak"] = leak_base

    headers = {"Cookie": "session=secret", "Authorization": "Bearer t"}
    bypass._fetch_with_credentials(cross_base + "/start", headers, 10)
    bypass._fetch_with_credentials(cross_base + "/same", headers, 10)

    def seen_of(handler, path):
        return next(h for p, h in handler.seen if p == path)

    # M-33: the credential rides while the origin holds — including across a
    # same-origin redirect — and is stripped the moment a hop leaves it.
    assert header_of(seen_of(cross_handler, "/start"), "cookie") == "session=secret"
    assert header_of(seen_of(cross_handler, "/same"), "cookie") == "session=secret"
    assert header_of(seen_of(cross_handler, "/after"), "cookie") == "session=secret"
    assert header_of(seen_of(leak_handler, "/leak"), "cookie") is None
    assert header_of(seen_of(leak_handler, "/leak"), "authorization") is None


def test_tactic_order_rotates_remembered_lanes_to_the_front():
    bypass._note_tactic("site.test", "try_rss", True)
    bypass._note_tactic("site.test", "try_amp", True)
    order = bypass._tactic_order("site.test")
    assert [fn.__name__ for fn in order[:2]] == ["try_amp", "try_rss"]
    assert {fn for fn in order} == set(bypass._LANE_LADDER)
    assert bypass._tactic_order("fresh.test") == bypass._LANE_LADDER


def test_bypass_paywall_runs_the_ladder_and_remembers_the_lane(origins):
    base, _ = origins({"/article": page(ARTICLE_PAGE)})
    url = base + "/article"
    payload = json.loads(bypass.bypass_paywall(url))
    assert payload["source"] == "amp"
    assert payload["status"] == bypass.STATUS_OK
    stored = bypass._memory_load()[bypass.host_of(url)]["try_amp"]
    assert stored["ok"] >= 1


def test_bypass_paywall_classifies_the_miss_when_every_lane_fails(monkeypatch):
    class Dead:
        status_code = 404
        text = ""
        headers = {}

        def json(self):
            return {}

    monkeypatch.setattr(bypass, "_browser_get",
                        lambda url, headers=None, timeout=20, allow_redirects=True: Dead())
    payload = json.loads(bypass.bypass_paywall("https://news.example/article"))
    assert payload["status"] in (bypass.STATUS_NO_MEDIA, bypass.STATUS_BLOCKED,
                                 bypass.STATUS_NO_EXTRACTOR)


def test_archive_today_lane_quotes_the_target_and_parses_the_reader(monkeypatch):
    asked = []

    class Resp:
        status_code = 200
        headers = {}
        text = ('<html><body><div class="reader-container">' + LONG
                + "</div></body></html>")

    def fake_get(url, headers=None, timeout=20, allow_redirects=True):
        asked.append(url)
        return Resp()

    monkeypatch.setattr(bypass, "_browser_get", fake_get)
    target = "https://news.example/a b?x=1&y=2"
    payload = json.loads(bypass.try_archive_today(target))
    assert payload["source"] == "archive.ph"
    # M-33: the target is quoted so a crafted URL cannot inject query
    # parameters into the archive service.
    assert asked == ["https://archive.ph/last/" + quote(target, safe="")]


def test_wayback_lane_quotes_the_target_and_fetches_the_closest_snapshot(monkeypatch):
    asked = []

    class Availability:
        status_code = 200
        headers = {}
        text = ""

        def json(self):
            return {"archived_snapshots": {"closest": {"url": snapshot_url}}}

    snapshot_url = "http://web.archive.org/web/20240101000000/https://news.example/x"

    class Snapshot:
        status_code = 200
        headers = {}
        text = "<html><body><article>" + LONG + "</article></body></html>"

    def fake_get(url, headers=None, timeout=20, allow_redirects=True):
        asked.append(url)
        return Availability() if "wayback/available" in url else Snapshot()

    monkeypatch.setattr(bypass, "_browser_get", fake_get)
    target = "https://news.example/x?q=1"
    payload = json.loads(bypass.try_wayback(target))
    assert payload["source"] == "web.archive.org"
    assert asked[0] == ("https://archive.org/wayback/available?url="
                        + quote(target, safe=""))
    assert asked[1] == snapshot_url


def test_wayback_media_queues_original_assets_from_id_snapshots(monkeypatch):
    class Cdx:
        def json(self):
            return [["20240101000000", "https://site.test/post"]]

    def fake_cdx_get(url, params=None, timeout=None):
        return Cdx()

    # The lane builds {ts}id_ snapshot URLs, which serve the capture's
    # original HTML: the site's real CDN asset URLs, no archive prefix.
    snapshot_html = (
        '<html><body>'
        '<img src="https://cdn.test/real.jpg">'
        '<img src="https://cdn.test/photo.png">'
        '<img src="https://theme.test/favicon.ico">'
        "</body></html>")

    class Snapshot:
        status_code = 200
        headers = {}
        text = snapshot_html

    def fake_browser_get(url, headers=None, timeout=20, allow_redirects=True):
        return Snapshot()

    monkeypatch.setattr(bypass.requests, "get", fake_cdx_get)
    monkeypatch.setattr(bypass, "_browser_get", fake_browser_get)
    payload = json.loads(bypass.try_wayback_media("https://site.test/post"))
    # Theme/chrome assets are dropped; the site's real media is queued.
    assert payload["images"] == ["https://cdn.test/photo.png",
                                 "https://cdn.test/real.jpg"]


def test_wayback_media_strips_archive_proxy_prefixes(monkeypatch):
    class Cdx:
        def json(self):
            return [["20240101000000", "https://site.test/post"]]

    def fake_cdx_get(url, params=None, timeout=None):
        return Cdx()

    snapshot_html = (
        '<html><body>'
        '<img src="https://web.archive.org/web/20240101im_/https://cdn.test/real.jpg">'
        '<img src="https://web.archive.org/web/20240101im_/https://cdn.test/photo.png">'
        "</body></html>")

    class Snapshot:
        status_code = 200
        headers = {}
        text = snapshot_html

    def fake_browser_get(url, headers=None, timeout=20, allow_redirects=True):
        return Snapshot()

    monkeypatch.setattr(bypass.requests, "get", fake_cdx_get)
    monkeypatch.setattr(bypass, "_browser_get", fake_browser_get)
    payload = json.loads(bypass.try_wayback_media("https://site.test/post"))
    assert payload["images"] == ["https://cdn.test/photo.png",
                                 "https://cdn.test/real.jpg"]


def test_site_specific_extracts_plyr_style_player_sources(origins):
    html = ('<html><body><script>var playerCfg = { sources: [ { "src": '
            '"https:\\/\\/cdn.tube.test\\/v\\/clip.mp4?token=abc", "size": 720 } ] };</script>'
            "</body></html>")
    base, _ = origins({"/clip": page(html)})
    payload = json.loads(bypass.site_specific(base + "/clip"))
    assert payload["url"] == "https://cdn.tube.test/v/clip.mp4?token=abc"
    assert payload["source"].startswith("127.0.0.1:")

def test_site_match_is_a_hostname_suffix_not_a_substring(monkeypatch):
    """RT-012: `civitai.com` in host matched `civitai.com.evil.com`, which burnt
    an API call on a stranger's page. Only the bare domain and dotted
    subdomains may dispatch."""
    calls = []
    monkeypatch.setattr(bypass, "_civitai",
                        lambda url, ck=None: calls.append(url) or '{"source":"civitai"}')
    monkeypatch.setattr(bypass, "_hypnotube",
                        lambda url, ck=None: calls.append(url) or '{"source":"hypnotube"}')
    # The fall-through still fetches the page; keep it off the network.
    class _Resp:
        text = "<html></html>"
    monkeypatch.setattr(bypass, "_fetch_with_credentials",
                        lambda *a, **k: _Resp())

    bypass.site_specific("https://evil.test/civitai.com.evil.com")  # not dispatched
    assert calls == []
    bypass.site_specific("https://civitai.com/x")
    bypass.site_specific("https://www.civitai.com/x")
    bypass.site_specific("https://edge.civitai.com/x")
    assert len(calls) == 3


# --------------------------------------------------------------------------
# Round 4: classification, the generic extractor, and the host normalizer.
# Fixtures live in fixtures/extractors so a branch is testable without the
# live site -- the harness already loopback-mocks the hub lanes; the extractors
# had no equivalent.
# --------------------------------------------------------------------------

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "extractors"


def fixture(name):
    return (FIXTURES / name).read_text(encoding="utf-8")


def test_a_spa_shell_is_reported_as_no_extractor_not_as_free(origins):
    base, _ = origins({"/clip": page(fixture("shell.html"))})
    payload = json.loads(bypass.bypass_paywall(base + "/clip"))
    assert payload["status"] == bypass.STATUS_NO_EXTRACTOR


def test_a_challenge_page_is_reported_as_blocked(origins):
    base, _ = origins({"/clip": page(fixture("blocked.html"))})
    payload = json.loads(bypass.bypass_paywall(base + "/clip"))
    assert payload["status"] == bypass.STATUS_BLOCKED


def test_a_subscribe_page_is_reported_as_entitlement(origins):
    base, _ = origins({"/clip": page(fixture("entitlement.html"))})
    payload = json.loads(bypass.bypass_paywall(base + "/clip"))
    assert payload["status"] == bypass.STATUS_ENTITLEMENT


def test_the_generic_extractor_takes_src_and_a_signed_token(origins):
    """The tube shape the barrier survey found dominant. `_stream_keys` demands
    a clean .m3u8/.mp4 suffix and only reads `url`; this body carries both a
    `src` with a token and no suffix, and a `url` with a signature."""
    base, _ = origins({"/clip": page(fixture("media-definitions.html"))})
    payload = json.loads(bypass.extract_media_urls(base + "/clip"))
    found = json.dumps(payload)
    assert "cdn.tube.test" in found
    assert "token=abc" in found or "sig=zzz" in found


def test_the_plyr_fixture_still_extracts(origins):
    base, _ = origins({"/clip": page(fixture("plyr.html"))})
    payload = json.loads(bypass.site_specific(base + "/clip"))
    assert payload["url"] == "https://cdn.tube.test/v/clip.mp4?token=abc"


def test_adulttime_generic_ladder_shape_is_a_stable_fixture(origins):
    """Recorded failure class: no site branch, generic mediaDefinitions wins."""
    base, _ = origins({"/scene": page(fixture("adulttime.html"))})
    payload = json.loads(bypass.site_specific(base + "/scene"))
    assert payload["url"].startswith(
        "https://cdn.adulttime.test/videos/scene/")
    assert "token=fixture" in payload["url"]


def test_a_trailing_dot_host_still_matches():
    """RT-020: an FQDN with a trailing dot is the same site, and the old
    comparison made the extractor silent on it."""
    assert bypass._host_is("adulttime.com.", "adulttime.com") is True
    assert bypass._host_is("ADULTTIME.COM.", "adulttime.com") is True
    assert bypass._host_is("adulttime.com:443", "adulttime.com") is True
    assert bypass._host_is("adulttime.com.evil.com", "adulttime.com") is False


def test_best_media_prefers_resolution_over_url_length_and_signing():
    found = {
        "low": {
            "url": "https://cdn.test/a-much-longer-720p-url.mp4?token=abc",
            "label": "720",
        },
        "high": {"url": "https://cdn.test/high.mp4", "label": "1080"},
    }
    assert bypass._best_media(found)["label"] == "1080"

    url_only = {
        "low": {"url": "https://cdn.test/720p/clip.mp4"},
        "high": {"url": "https://cdn.test/1080p/clip.mp4"},
    }
    assert bypass._best_media(url_only)["url"].endswith("1080p/clip.mp4")


def test_the_app_api_lane_uses_the_best_quality_rendition(monkeypatch):
    class Resp:
        status_code = 200
        text = "{}"

        def json(self):
            return {"posts": [{"mediaDefinitions": [
                {"url": "https://cdn.of.test/v/clip-720.mp4?sig=long-token",
                 "quality": "720"},
                {"url": "https://cdn.of.test/v/clip-1080.mp4", "quality": "1080"},
            ]}]}

    monkeypatch.setattr(bypass, "_browser_get", lambda *a, **k: Resp())
    payload = json.loads(bypass._try_app_api("https://onlyfans.com/someuser/12345"))
    assert payload["url"] == "https://cdn.of.test/v/clip-1080.mp4"


def test_the_app_api_lane_is_tried_for_a_known_spa(monkeypatch):
    class Resp:
        status_code = 200
        text = "{}"

        def json(self):
            return {"posts": [{"mediaDefinitions": [
                {"url": "https://cdn.of.test/v/clip.m3u8?sig=1", "quality": "1080"}]}]}

    seen = []

    def fake_get(url, headers=None, timeout=20, allow_redirects=True):
        seen.append(url)
        return Resp()

    monkeypatch.setattr(bypass, "_browser_get", fake_get)
    payload = json.loads(bypass._try_app_api("https://onlyfans.com/someuser/12345"))
    assert payload["via"] == "app-api"
    assert payload["url"] == "https://cdn.of.test/v/clip.m3u8?sig=1"
    assert any("api2" in url for url in seen)


def test_the_app_api_lane_is_silent_for_an_unknown_host(monkeypatch):
    monkeypatch.setattr(bypass, "_browser_get",
                        lambda *a, **k: (_ for _ in ()).throw(AssertionError("should not fetch")))
    assert bypass._try_app_api("https://news.example/article") is None


# Parity pin with tests/bypass-advisor.test.js: the extension-side mirror
# (lib/bypass-advisor.js) must normalise and classify exactly like this module,
# or a trailing dot matches in one lane and misses in another. Keep the corpus
# and the marker lists identical on both sides.
# normalize_host takes a netloc/host string, not a full URL: host_of() splits
# the URL before calling it. Keep this corpus identical to the JS one in
# tests/bypass-advisor.test.js.
NORMALIZE_CORPUS = json.loads((Path(__file__).parent.parent
                               / "fixtures" / "host-normalizer-corpus.json").read_text("utf-8"))


@pytest.mark.parametrize("raw,expected", NORMALIZE_CORPUS)
def test_normalize_host_matches_the_extension_corpus(raw, expected):
    assert bypass.normalize_host(raw) == expected


def test_normalize_host_puncodes_idn_like_the_js_url_parser():
    # host_of() splits the URL first; normalize_host takes the netloc form.
    assert bypass.host_of("https://café.example/x") == "xn--caf-dma.example"


def test_blocked_and_entitlement_markers_are_pinned():
    assert bypass._BLOCKED_MARKERS == (
        "just a moment", "cf-chl", "enable javascript and cookies",
        "captcha", "unusual traffic", "access denied")
    assert bypass._ENTITLEMENT_MARKERS == (
        "hit subscribe", "subscribe to unlock", "pay-per-view",
        "members-only", "member only", "start free trial",
        "this video is for subscribers")


def test_classify_reports_the_miss_reason_in_priority_order():
    last = dict(bypass._LAST)
    try:
        bypass._LAST.update({"entitlement": True, "blocked": True, "shell": True})
        assert bypass.classify(False) == bypass.STATUS_ENTITLEMENT
        bypass._LAST.update({"entitlement": False, "blocked": True, "shell": True})
        assert bypass.classify(False) == bypass.STATUS_BLOCKED
        bypass._LAST.update({"entitlement": False, "blocked": False, "shell": True})
        assert bypass.classify(False) == bypass.STATUS_NO_EXTRACTOR
        bypass._LAST.update({"entitlement": False, "blocked": False, "shell": False})
        assert bypass.classify(False) == bypass.STATUS_NO_MEDIA
        assert bypass.classify(True) == bypass.STATUS_OK
    finally:
        bypass._LAST.clear()
        bypass._LAST.update(last)


# --------------------------------------------------------------------------
# F8 / F4 — a media candidate's origin comes from page-controlled markup, so a
# hostile page must not be able to steer the download to an origin crafted to
# impersonate the page's own host. Honest third-party CDNs (a page on one host,
# its stream on another) are left alone; only the confusion shapes are refused.
# --------------------------------------------------------------------------

PAGE = "https://rt4.themyscira.app/page/x"


def test_candidate_guard_allows_the_page_host_and_honest_cdns():
    # Same host, including the case- and trailing-dot forms that normalize to it:
    # the same destination, so not a confusion at all.
    assert bypass._candidate_is_safe(PAGE, "https://rt4.themyscira.app/media/clip.mp4")
    assert bypass._candidate_is_safe(PAGE, "https://RT4.THEMYSCIRA.APP/media/clip.mp4")
    assert bypass._candidate_is_safe(PAGE, "https://rt4.themyscira.app./media/clip.mp4")
    # A genuine subdomain of the page host is a pure suffix — allowed.
    assert bypass._candidate_is_safe(PAGE, "https://media.rt4.themyscira.app/c.mp4")
    # An honest cross-host CDN that does not dress up as the page — allowed,
    # because media legitimately lives off-host in this tool.
    assert bypass._candidate_is_safe(PAGE, "https://cdn.tube.test/v/clip.mp4?t=1")


def test_candidate_guard_refuses_origins_dressed_as_the_page_host():
    # userinfo @-trick: the real host is evil.*, the page host is only decoration.
    assert not bypass._candidate_is_safe(
        PAGE, "https://rt4.themyscira.app@evil.rt4.themyscira.app/media/clip.mp4")
    # punycode / IDN homograph lookalike.
    assert not bypass._candidate_is_safe(
        PAGE, "https://rt4.xn--themyscra-19h.app/media/clip.mp4")
    # the trusted name used as a leading label with a foreign registrable tail.
    assert not bypass._candidate_is_safe(
        PAGE, "https://rt4.themyscira.app.evil.example/media/clip.mp4")
    # hygiene: no scheme games, no empty host.
    assert not bypass._candidate_is_safe(PAGE, "javascript:alert(1)//clip.mp4")
    assert not bypass._candidate_is_safe(PAGE, "data:video/mp4;base64,AAAA")


def test_media_extraction_drops_an_impersonating_src_but_keeps_the_real_one(origins):
    # One page, two <video> srcs: a same-host clip and a userinfo decoy pointing
    # at a foreign host dressed as this one. Only the real clip is queued.
    def route(path, headers):
        host = header_of(headers, "host") or "127.0.0.1"
        html = (
            "<html><body>"
            f'<video src="http://{host}/media/real.mp4"></video>'
            f'<video src="http://{host}@evil.test/media/steal.mp4"></video>'
            "</body></html>").encode()
        return (200, {"Content-Type": "text/html; charset=utf-8"}, html)

    base, _ = origins({"/post": route})
    payload = json.loads(bypass.extract_media_urls(base + "/post"))
    queued = payload["video_sources"]
    assert any("/media/real.mp4" in u for u in queued)
    assert not any("evil.test" in u for u in queued)


def test_site_specific_refuses_a_player_src_on_an_impersonating_host(origins):
    # The page's own player config names a punycode lookalike of its host as the
    # stream source; site_specific must not emit it as the download target.
    def route(path, headers):
        host = header_of(headers, "host") or "127.0.0.1"
        html = (
            "<html><body><script>var cfg = { sources: [ "
            f'{{ "src": "https://{host}/v/clip.mp4?token=ok", "size": 480 }}, '
            '{ "src": "https://xn--e1afmkfd.test/v/clip.mp4?token=evil", "size": 1080 } '
            "] };</script></body></html>").encode()
        return (200, {"Content-Type": "text/html; charset=utf-8"}, html)

    base, _ = origins({"/clip": route})
    raw = bypass.site_specific(base + "/clip")
    assert raw is not None
    payload = json.loads(raw)
    assert "xn--e1afmkfd.test" not in payload["url"]
    assert payload["url"].endswith("/v/clip.mp4?token=ok")
