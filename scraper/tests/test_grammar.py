"""Grammar: segment-aligned slot inference, and the shapes that admit nothing.

The discrimination test for this module is the ``/media/100.mp4`` case. Aligning
exemplars on their longest common *character* prefix — what the shelved JS oracle
did — cuts it at ``/media/10`` and infers a one-digit slot, so every neighbour is
a mangled stem and the extension is inside the slot. Segment alignment keeps
``100`` whole and ``.mp4`` literal.
"""

from __future__ import annotations

from scraper.enumeration.grammar import DATE, HASH, NUMERIC, SLUG, infer_grammar


def _only(exemplars: list[str]):
    found = infer_grammar(exemplars)
    assert len(found) == 1
    return found[0]


def test_a_numeric_slot_is_the_whole_number_with_its_extension_kept():
    grammar = _only(
        [
            "http://127.0.0.1:8000/media/100.mp4",
            "http://127.0.0.1:8000/media/101.mp4",
        ]
    )
    assert grammar.host == "127.0.0.1:8000"
    assert grammar.slot_indexes == (2,)
    assert grammar.segments[1].text == "media"
    assert grammar.segments[1].is_slot is False
    slot = grammar.slot_at(2)
    assert slot is not None
    assert (slot.kind, slot.prefix, slot.suffix, slot.value, slot.width) == (
        NUMERIC,
        "",
        ".mp4",
        "100",
        3,
    )
    assert grammar.original() == "http://127.0.0.1:8000/media/100.mp4"
    assert grammar.render({2: "099"}) == "http://127.0.0.1:8000/media/099.mp4"


def test_a_literal_prefix_and_zero_padding_survive_inference():
    grammar = _only(
        [
            "http://127.0.0.1:8000/clips/video_0042.mp4",
            "http://127.0.0.1:8000/clips/video_0043.mp4",
        ]
    )
    assert grammar.slot_indexes == (2,)
    slot = grammar.slot_at(2)
    assert slot is not None
    assert (slot.kind, slot.prefix, slot.value, slot.width) == (NUMERIC, "video_", "0042", 4)


def test_a_date_is_one_slot_rather_than_three_numbers():
    grammar = _only(
        [
            "http://127.0.0.1:8000/daily/2024-05-12.mp4",
            "http://127.0.0.1:8000/daily/2024-05-13.mp4",
        ]
    )
    slot = grammar.slot_at(2)
    assert slot is not None
    assert (slot.kind, slot.value, slot.width) == (DATE, "2024-05-12", 10)


def test_a_bare_date_segment_with_no_directory_prefix_is_still_one_slot():
    grammar = _only(
        [
            "http://127.0.0.1:8000/2024-05-12.mp4",
            "http://127.0.0.1:8000/2024-05-13.mp4",
        ]
    )
    assert grammar.slot_indexes == (1,)
    slot = grammar.slot_at(1)
    assert slot is not None
    assert (slot.kind, slot.prefix, slot.value) == (DATE, "", "2024-05-12")


def test_hash_and_slug_slots_are_classified_for_what_they_are():
    hashed = _only(
        [
            "http://127.0.0.1:8000/k/a1b2c3d4e5.mp4",
            "http://127.0.0.1:8000/k/0f1e2d3c4b.mp4",
        ]
    )
    hash_slot = hashed.slot_at(2)
    assert hash_slot is not None
    assert (hash_slot.kind, hash_slot.width) == (HASH, 10)

    slugged = _only(
        [
            "http://127.0.0.1:8000/slug/fun-clip.mp4",
            "http://127.0.0.1:8000/slug/raw-clip.mp4",
        ]
    )
    slug_slot = slugged.slot_at(2)
    assert slug_slot is not None
    assert (slug_slot.kind, slug_slot.width) == (SLUG, 8)


def test_one_exemplar_confesses_no_shape_at_all():
    assert infer_grammar(["http://127.0.0.1:8000/media/100.mp4"]) == ()


def test_exemplars_that_disagree_on_depth_yield_no_grammar():
    assert (
        infer_grammar(
            [
                "http://127.0.0.1:8000/media/100.mp4",
                "http://127.0.0.1:8000/media/deep/100.mp4",
            ]
        )
        == ()
    )


def test_a_segment_that_cannot_be_shaped_drops_that_host():
    # Two slots of unknown type would be a guess, and a guessed address space is
    # what spends a host's whole budget to prove nothing.
    assert (
        infer_grammar(
            [
                "http://127.0.0.1:8000/x/x!.mp4",
                "http://127.0.0.1:8000/x/y!.mp4",
            ]
        )
        == ()
    )


def test_urls_that_do_not_vary_in_their_path_infer_nothing():
    assert (
        infer_grammar(
            [
                "http://127.0.0.1:8000/media/100.mp4",
                "http://127.0.0.1:8000/media/100.mp4?token=two",
            ]
        )
        == ()
    )


def test_two_origins_get_two_grammars_with_ports_kept():
    found = infer_grammar(
        [
            "http://127.0.0.1:8000/media/100.mp4",
            "http://127.0.0.1:8000/media/101.mp4",
            "http://localhost:9000/media/100.mp4",
            "http://localhost:9000/media/101.mp4",
        ]
    )
    assert sorted(grammar.host for grammar in found) == ["127.0.0.1:8000", "localhost:9000"]


def test_only_http_and_https_urls_are_candidates_for_a_grammar():
    assert infer_grammar(["file:///media/100.mp4", "ftp://127.0.0.1/media/101.mp4"]) == ()
