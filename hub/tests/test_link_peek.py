"""GET /link-peek: read-only target preview, same auth as every route."""

ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"


def test_link_peek_requires_the_token(tmp_hub):
    r = tmp_hub.client.get("/link-peek", params={"url": "https://ops.example/m.mpd"},
                           headers={"authorization": "Bearer wrong"})
    assert r.status_code == 403
    assert r.json()["code"] == "bad-token"


def test_link_peek_names_the_matching_configured_target(tmp_hub):
    tmp_hub.config["targets"] = {"Ops staging": {"host": "ops.example"},
                                 "Loop": {"host": "127.0.0.1"}}
    r = tmp_hub.client.get("/link-peek", params={"url": "https://ops.example/m.mpd"})
    assert r.status_code == 200
    assert r.json()["targets"] == [{"name": "Ops staging", "host": "ops.example"}]


def test_link_peek_is_empty_for_an_unlisted_host(tmp_hub):
    tmp_hub.config["targets"] = {"Ops staging": {"host": "ops.example"}}
    r = tmp_hub.client.get("/link-peek", params={"url": "https://other.example/m.mpd"})
    assert r.status_code == 200
    assert r.json()["targets"] == []


def test_link_peek_is_idempotent_and_creates_no_job(tmp_hub):
    """Double invocation: identical answers, and the job table never grows."""
    tmp_hub.config["targets"] = {"Ops staging": {"host": "ops.example"}}
    before = len(tmp_hub.db.list_jobs())
    first = tmp_hub.client.get("/link-peek", params={"url": "https://ops.example/m.mpd"})
    second = tmp_hub.client.get("/link-peek", params={"url": "https://ops.example/m.mpd"})
    assert first.status_code == 200
    assert first.json() == second.json()
    assert len(tmp_hub.db.list_jobs()) == before
