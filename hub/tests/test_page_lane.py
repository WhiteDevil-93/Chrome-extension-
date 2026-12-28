from hub.app import choose_lane


class _Lane:
    def __init__(self, available=True):
        self._available = available

    def available(self):
        return self._available


def test_page_urls_use_yt_dlp_but_direct_media_stays_direct():
    lane2 = _Lane()
    advanced = _Lane()
    widepipe = _Lane()
    page_url = "https://justthegays.tv/playlists/4011-122/watch/example"
    page = {"url": page_url, "pageUrl": page_url, "lane": "server-safe"}
    assert choose_lane(page, lane2=lane2, lane3_advanced=advanced,
                       lane3_widepipe=widepipe) is advanced

    media = {
        "url": "https://cdn.gff.network/p/token.mp4",
        "pageUrl": "https://site.test/watch/example",
        "lane": "server-safe",
    }
    assert choose_lane(media, lane2=lane2, lane3_advanced=advanced,
                       lane3_widepipe=widepipe) is lane2

    extensionless_media = {
        "url": "https://cdn.gff.network/p/token",
        "pageUrl": "https://site.test/watch/example",
        "lane": "server-safe",
    }
    assert choose_lane(extensionless_media, lane2=lane2,
                       lane3_advanced=advanced,
                       lane3_widepipe=widepipe) is lane2

    playlist = {
        "url": "https://justthegays.tv/playlists",
        "pageUrl": "https://justthegays.tv/playlists",
        "lane": "server-safe",
    }
    assert choose_lane(playlist, lane2=lane2, lane3_advanced=advanced,
                       lane3_widepipe=widepipe) is advanced


def test_page_url_without_source_page_still_uses_yt_dlp():
    lane2 = _Lane()
    advanced = _Lane()
    widepipe = _Lane()
    page = {"url": "https://justthegays.tv/playlists", "lane": "server-safe"}
    assert choose_lane(page, lane2=lane2, lane3_advanced=advanced,
                       lane3_widepipe=widepipe) is advanced
