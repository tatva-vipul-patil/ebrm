import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from routing import MR_THRESHOLD, devanagari_share, merge_lines, page_lang, route  # noqa: E402


def _ln(text, box, conf=0.9):
    return {"text": text, "conf": conf, "box": box}


def test_merge_keeps_marathi_lines_from_devanagari_and_english_lines_from_english():
    # Same page, same detector boxes: the Devanagari recogniser reads English poorly, the English one cannot read Marathi.
    deva = [_ln("ग्राहक क्रमांक", [10, 10, 120, 20]), _ln("Consumer N0", [200, 10, 100, 20]), _ln("1700123456", [320, 10, 90, 20])]
    en = [_ln("rIzI kmAk", [10, 10, 120, 20]), _ln("Consumer No", [200, 10, 100, 20]), _ln("1700123456", [320, 10, 90, 20])]
    assert [ln["text"] for ln in merge_lines(deva, en)] == ["ग्राहक क्रमांक", "Consumer No", "1700123456"]


def test_merge_keeps_lines_only_one_recogniser_returned_in_page_order():
    deva = [_ln("देयक दिनांक", [10, 50, 100, 20])]
    en = [_ln("Bill Date", [10, 10, 100, 20]), _ln("21-10-2026", [10, 80, 100, 20])]
    assert [ln["text"] for ln in merge_lines(deva, en)] == ["Bill Date", "देयक दिनांक", "21-10-2026"]


def test_merge_matches_slightly_different_boxes_but_not_far_ones():
    deva = [_ln("एकूण", [12, 10, 60, 20]), _ln("Total", [500, 10, 60, 20])]
    en = [_ln("ekUN", [10, 10, 62, 21]), _ln("Total", [10, 300, 60, 20])]
    out = merge_lines(deva, en)
    assert [ln["text"] for ln in out] == ["एकूण", "Total", "Total"]  # far "Total" boxes are two lines


def test_page_lang():
    assert page_lang([_ln("ग्राहक क्रमांक", [0, 0, 1, 1])]) == "mr"
    assert page_lang([_ln("महावितरण", [0, 0, 1, 1]), _ln("Maharashtra State Electricity Distribution Co. Ltd.", [0, 2, 1, 1])]) == "mixed"
    assert page_lang([_ln("Bill Date 21-10-2026", [0, 0, 1, 1])]) == "en"
    assert page_lang([]) == "en"


def test_pure_marathi_and_pure_english():
    assert devanagari_share(["देयक दिनांक", "ग्राहक क्रमांक"]) == 1.0
    assert devanagari_share(["Bill Date", "Consumer No"]) == 0.0
    assert route(["देयक दिनांक"]) == "mr"
    assert route(["Bill Date 21-10-2026"]) == "en"


def test_vowel_signs_count_digits_and_danda_do_not():
    # "चालु" = च ा ल ु: two consonants + two vowel signs, all letters.
    assert devanagari_share(["चालु abcd"]) == 0.5
    # Devanagari digits and danda are not letters; neither are ASCII digits and punctuation.
    assert devanagari_share(["०१२३४५ । abc 123 -/:"]) == 0.0


def test_no_letters_is_english():
    assert devanagari_share([]) == 0.0
    assert route(["12,345.00", "--"]) == "en"


def test_threshold_boundary():
    # 3 of 10 letters Devanagari = 0.30 exactly, the threshold: inclusive.
    assert MR_THRESHOLD == 0.30
    assert route(["कमल abcdefg"]) == "mr"
    assert route(["कम abcdefgh"]) == "en"  # 0.2
    assert route(["x"], threshold=0.0) == "mr"


def test_english_bill_with_marathi_logo_stays_english():
    # An English bill: the supplier name printed once in Marathi in the header.
    lines = ["महावितरण", "Maharashtra State Electricity Distribution Co. Ltd.", "Consumer No 170012345678",
             "Bill Date 21-10-2026", "Due Date 05-11-2026", "Net Bill Amount 12,340.00"]
    assert route(lines) == "en"


# Benchmark pages (ocr-testdata/bench, untracked): every page must route as labelled below.
BENCH = Path(__file__).resolve().parents[2] / "ocr-testdata/bench/out-gcp/out/results/pp_mobile_deva"
MARATHI_PAGES = ("msedcl_official_lt_format_2026", "best_official_lt_bill_format_blank_mr")


@pytest.mark.skipif(not BENCH.is_dir(), reason="benchmark OCR output not present")
def test_benchmark_pages_route_as_labelled():
    pages = sorted(BENCH.glob("*.json"))
    assert len(pages) == 44
    for p in pages:
        texts = [line["text"] for line in json.loads(p.read_text(encoding="utf-8"))["lines"]]
        want = "mr" if any(m in p.stem for m in MARATHI_PAGES) else "en"
        assert route(texts) == want, f"{p.stem}: share {devanagari_share(texts):.3f}"
