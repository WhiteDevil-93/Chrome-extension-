"""RT-REPLAYWHY: the replay card may state an absence, not invent its cause.

Three lines of `hub replay <itemId>` explained a missing stamp with a schema
change: `not stamped (row predates RT-ROUTE)`, `not timed (row predates
RT-DURATION)`, `no request recorded (row predates RT-STAMP)`. The CLI cannot
observe when the running hub grew a column, and on the live table (707 rows,
2026-12-16) the claim is measurably false: the first route-stamped row is
2026-12-14T05:52:58Z, yet **132 rows that moved bytes carry no route stamp and
were created after that instant** (newest 21:42:19 the same day), and **135 rows
postdate the first timed row with no `durationMs`**. Those cards told a history
that is not theirs.

The fix keeps the fact and drops the story: each absence prints the row's own
creation date, which is always true and is the one datum an operator can compare
with what the hub does now.
"""

from __future__ import annotations

import re

import pytest

from hub import cli
from hub.cli import _absent_hint

STAMP_RE = re.compile(r"\(row (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\)")


@pytest.fixture
def hub_base(tmp_hub):
    return f"http://127.0.0.1:{tmp_hub.port}"


def _enqueue(tmp_hub, item_id, **fields):
    response = tmp_hub.client.post("/enqueue", json={
        "jobId": f"job-{item_id}",
        "items": [{"itemId": item_id, "url": f"https://cdn.test/{item_id}.mp4"}]})
    assert response.status_code == 200, response.text
    if fields:
        tmp_hub.db.update_item(item_id, **fields)
    return item_id


def _replay(tmp_hub, hub_base, item_id):
    out = []
    code = cli.run(["replay", item_id], base=hub_base,
                   token=tmp_hub.config["token"], out=out.append)
    return code, "\n".join(str(line) for line in out)


def test_a_fully_stamped_row_carries_no_absence_at_all(tmp_hub, hub_base):
    """Positive control: the hints must not leak onto a row that has everything,
    or "not stamped" stops meaning anything."""
    _enqueue(tmp_hub, "why-full", status="complete")
    tmp_hub.db.update_item("why-full", route="socks5h://127.0.0.1:9055",
                           durationMs=4200)
    tmp_hub.db.stamp_request("why-full", {"Referer": "https://cdn.test/"})
    code, text = _replay(tmp_hub, hub_base, "why-full")
    assert code == cli.EXIT_OK, text
    assert "not stamped" not in text and "not timed" not in text, text
    assert "no request recorded" not in text, text
    assert "tor:9055" in text, text
    assert "(row " not in text, text


def test_an_absence_prints_the_row_s_own_date_not_a_schema_name(tmp_hub, hub_base):
    _enqueue(tmp_hub, "why-bare")
    code, text = _replay(tmp_hub, hub_base, "why-bare")
    assert code == cli.EXIT_OK, text
    assert "not stamped (row " in text, text
    assert "no request recorded (row " in text, text
    assert "predates RT-" not in text, text
    # The three absences must not tell three different stories about one row.
    assert STAMP_RE.search(text), text
    assert len(set(STAMP_RE.findall(text))) <= 1, text


def test_a_stamped_row_without_a_run_clock_still_gets_the_date(tmp_hub, hub_base):
    """Mixed case: the hop is a fact, the duration is an absence, and only the
    absence is annotated."""
    _enqueue(tmp_hub, "why-hop", status="complete")
    tmp_hub.db.update_item("why-hop", route="direct")
    tmp_hub.db.stamp_request("why-hop", {"Referer": "https://cdn.test/"})
    code, text = _replay(tmp_hub, hub_base, "why-hop")
    assert code == cli.EXIT_OK, text
    assert "not stamped" not in text, text
    assert "not timed (row " in text, text
    # The absence must carry an actual date, not a word dressed as one.
    assert STAMP_RE.search(text), text


def test_a_row_with_no_date_says_that_instead_of_printing_an_empty_pair(tmp_hub,
                                                                        monkeypatch):
    def fake_get(base, token, path, **kwargs):
        return 200, {"itemId": "item-undated", "status": "complete", "lane": None}

    monkeypatch.setattr(cli, "get", fake_get)
    out = []
    assert cli.run(["replay", "item-undated"], base="http://127.0.0.1:1",
                   token="t", out=out.append) == cli.EXIT_OK
    text = "\n".join(str(line) for line in out)
    assert "not stamped (no date on the row)" in text, text
    assert "not timed (no date on the row)" in text, text
    assert "no request recorded (no date on the row)" in text, text


def test_the_hint_helper_never_invents_a_cause():
    assert _absent_hint({"createdAt": "2026-12-14T21:42:19Z"}) == "(row 2026-12-14 21:42:19)"
    assert _absent_hint({"createdAt": "2026-12-14T21:42:19.481000Z"}) == "(row 2026-12-14 21:42:19)"
    assert _absent_hint({}) == "(no date on the row)"
    assert _absent_hint({"createdAt": "   "}) == "(no date on the row)"
    assert _absent_hint({"createdAt": None}) == "(no date on the row)"
    # A date is printed, never a cause: no build tag can appear in the hint.
    assert "RT-" not in _absent_hint({"createdAt": "2026-12-14T21:42:19Z"})
