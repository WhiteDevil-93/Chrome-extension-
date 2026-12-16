"""RT-PUMPCAP: the pump's priority order has to survive the hand-over.

RT-WIDENESS established why width matters at all — a minted link dies on http-410
while it WAITS, not while it downloads, so rank/width decides how long the last
item in a scrape lives. M-40 then bounded the pump's submission, but it bounded the
**pass** (`MAX_SUBMITS_PER_PASS = MAX_WORKERS * 2`, app.py:1490) and not the
**pool**: with width 4 and a queue of a hundred, one pass claimed eight ids and up
to four of them waited inside the ThreadPoolExecutor's own FIFO. That FIFO is
ordered by submission time, so neither `reprioritize` nor the pump's own re-sort
each pass can reach an item once it is handed over — the sort the hub advertises
stops being the authority at the hand-over, which is exactly where a 178-URL scrape
spends its queue.

Measured against the running build's constants (width 4, cap 8, 12 queued, 4
already in flight): the old predicate claims 8, the pool starts 4, and the pump
loses control of 4. `_dispatch_ids` claims what the pool can start.
"""

from __future__ import annotations

import concurrent.futures

from hub import app


def _queue(count=12, prefix="id"):
    """Rows shaped like the pump's lean read, already in priority order."""
    return [{"itemId": f"{prefix}{n}", "priority": 100 - n,
             "created_at": f"2026-12-16T00:00:{n:02d}Z"} for n in range(count)]


def _running(*item_ids):
    return {item_id: concurrent.futures.Future() for item_id in item_ids}


def _finished(*item_ids):
    futures = {}
    for item_id in item_ids:
        future = concurrent.futures.Future()
        future.set_result(None)
        futures[item_id] = future
    return futures


def _legacy(queued, futures, per_pass_cap):
    """The dispatch predicate the pump ran before this change, verbatim."""
    chosen = []
    submitted = 0
    for item in queued:
        if item["itemId"] in futures or submitted >= per_pass_cap:
            continue
        chosen.append(item)
        submitted += 1
    return chosen


def test_control_the_old_bound_claimed_twice_the_width():
    """Control line first: M-40's predicate, measured on the live constants."""
    queued, futures = _queue(12), _running("a", "b", "c", "d")
    chosen = _legacy(queued, futures, 8)
    assert len(chosen) == 8, len(chosen)


def test_a_cold_pool_fills_exactly_to_width():
    assert len(app._dispatch_ids(_queue(12), {}, 4, 8)) == 4


def test_a_full_pool_claims_nothing():
    """The defect: four running, twelve queued — the old pass submitted eight."""
    queued = _queue(12)
    futures = _running("id0", "id1", "id2", "id3")
    assert app._dispatch_ids(queued, futures, 4, 8) == []
    assert len(_legacy(queued, futures, 8)) == 8


def test_a_finished_future_is_not_counted_as_in_flight():
    """The map still holds completed futures until the pump reaps them."""
    futures = _running("id0", "id1")
    futures.update(_finished("id8", "id9"))
    chosen = app._dispatch_ids(_queue(12), futures, 4, 8)
    assert [item["itemId"] for item in chosen] == ["id2", "id3"], chosen


def test_an_id_already_held_is_not_claimed_twice():
    queued = _queue(12)
    chosen = app._dispatch_ids(queued, _running("id0"), 4, 8)
    assert [item["itemId"] for item in chosen] == ["id1", "id2", "id3"], chosen


def test_priority_order_survives_the_bound():
    """The whole point: the head of the queue is who the pump says it is."""
    queued = [{"itemId": "high", "priority": 90, "created_at": "2026-12-16T00:00:09Z"},
              {"itemId": "mid", "priority": 50, "created_at": "2026-12-16T00:00:05Z"},
              {"itemId": "low", "priority": 10, "created_at": "2026-12-16T00:00:01Z"}]
    chosen = app._dispatch_ids(queued, _running("a", "b"), 4, 8)
    assert [item["itemId"] for item in chosen] == ["high", "mid"], chosen


def test_the_per_pass_backstop_still_binds_when_width_is_bigger():
    """M-40 is not removed: a cap smaller than the width still caps the pass."""
    assert len(app._dispatch_ids(_queue(12), {}, 8, 2)) == 2


def test_a_short_queue_claims_everything_it_has():
    """No phantom waiting: three queued, width four, claims three."""
    assert len(app._dispatch_ids(_queue(3), {}, 4, 8)) == 3
