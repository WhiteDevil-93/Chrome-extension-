"""RT-EXPIREDIALECT: an absent bucket is not a measured zero.

`hub status` earns the sentence "a wider pool would not have saved them" when
nothing died while queued. RT-DEADTOLL added the third condition — nothing dark
either — but it read that third condition out of `expiry["unwitnessed"]`, and a
hub that has never heard of the bucket sends no key at all. `int(None or 0)` then
answers zero, which is a measurement of nothing, so the old build in front of the
operator (measured live on 2026-12-16: `expiry` = `expired`/`afterStart`/
`whileQueued`, nothing else) prints a categorical exoneration about a population
it never counted. Presence of the key, not the value, has to be the gate: a hub
that sends `unwitnessed: 0` measured it and earns the sentence.
"""

from __future__ import annotations

from hub import cli

DARK = "a wider pool would not have saved them"
NOT_CLEARED = "a wider pool is not cleared"


def _enqueue(tmp_hub, item_id):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id,
                   "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text


def _base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _status(tmp_hub):
    out = []
    code = cli.run(["status"], base=_base(tmp_hub),
                   token=tmp_hub.config["token"], out=out.append)
    assert code == cli.EXIT_OK, out
    return out


def _expiry_line(out):
    lines = [line for line in out if line.startswith("expiry ")]
    assert len(lines) == 1, out
    return lines[0]


def _stub_expiry(tmp_hub, monkeypatch, expiry):
    """Keep the hub's real summary; replace only the expiry dialect."""
    real_get = cli.get

    def patched(base, token, path, *args, **kwargs):
        status, body = real_get(base, token, path, *args, **kwargs)
        if isinstance(body, dict) and "expiry" in body:
            body = dict(body)
            body["expiry"] = dict(expiry)
        return status, body

    monkeypatch.setattr(cli, "get", patched)


def test_control_the_hub_that_counts_dark_rows_earns_the_sentence(tmp_hub):
    """Control first: a witnessed death on the full dialect clears the pool."""
    _enqueue(tmp_hub, "ed-witnessed")
    tmp_hub.db.update_item("ed-witnessed", status="expired",
                           startedAt="2026-12-16T02:00:00Z", durationMs=100,
                           errorClass="expired-url", errorCode="http-410")
    expiry = tmp_hub.db.expiry_where()
    assert expiry["unwitnessed"] == 0, expiry
    assert DARK in _expiry_line(_status(tmp_hub))


def test_a_measured_zero_still_clears_the_pool(tmp_hub, monkeypatch):
    """`unwitnessed: 0` present is a measurement, so the sentence stays."""
    _stub_expiry(tmp_hub, monkeypatch, {"expired": 9, "afterStart": 9,
                                        "whileQueued": 0, "dead": 9,
                                        "filedElsewhere": 0, "unwitnessed": 0})
    line = _expiry_line(_status(tmp_hub))
    assert DARK in line, line
    assert NOT_CLEARED not in line, line


def test_the_missing_bucket_withdraws_the_exoneration(tmp_hub, monkeypatch):
    """The defect: three keys, 0 while queued, and a claim about dark rows."""
    _stub_expiry(tmp_hub, monkeypatch, {"expired": 251, "afterStart": 251,
                                        "whileQueued": 0})
    line = _expiry_line(_status(tmp_hub))
    assert DARK not in line, line


def test_the_missing_bucket_says_which_tally_is_absent(tmp_hub, monkeypatch):
    """The replacement names the gap instead of silently filling it with zero."""
    _stub_expiry(tmp_hub, monkeypatch, {"expired": 251, "afterStart": 251,
                                        "whileQueued": 0})
    line = _expiry_line(_status(tmp_hub))
    assert NOT_CLEARED in line, line
    assert "dark rows uncounted" in line, line


def test_the_numbers_are_the_same_whatever_the_dialect(tmp_hub, monkeypatch):
    """Only the verdict clause moves; the toll itself is untouched."""
    thin = {"expired": 251, "afterStart": 251, "whileQueued": 0}
    fat = dict(thin, dead=251, filedElsewhere=0, unwitnessed=0)
    _stub_expiry(tmp_hub, monkeypatch, thin)
    old = _expiry_line(_status(tmp_hub)).split(" - ")[0]
    _stub_expiry(tmp_hub, monkeypatch, fat)
    new = _expiry_line(_status(tmp_hub)).split(" - ")[0]
    assert old == new, (old, new)
    assert old == ("expiry   251 dead link(s): 251 died after the pull started, "
                   "0 while still queued"), old


def test_a_queued_death_still_blames_the_pool_under_the_old_dialect(tmp_hub,
                                                                    monkeypatch):
    """No-change arm: whileQueued is in the old dialect, so it still convicts."""
    _stub_expiry(tmp_hub, monkeypatch, {"expired": 12, "afterStart": 11,
                                        "whileQueued": 1})
    line = _expiry_line(_status(tmp_hub))
    assert "1 while still queued" in line, line
    assert NOT_CLEARED not in line and DARK not in line, line


def test_an_unwitnessed_row_keeps_its_own_sentence(tmp_hub, monkeypatch):
    """No-change arm: the counted dark bucket keeps its counted wording."""
    _stub_expiry(tmp_hub, monkeypatch, {"expired": 6, "afterStart": 5,
                                        "whileQueued": 0, "dead": 6,
                                        "filedElsewhere": 1, "unwitnessed": 1})
    line = _expiry_line(_status(tmp_hub))
    assert "a wider pool is not cleared for the 1 with no run stamp" in line, line
    assert DARK not in line, line
