"""Language routing: which recogniser's reading is kept, per page (route) and per line (merge_lines).

Bills mix Marathi and English on one page (Marathi labels beside English ones, an English bill with a Marathi
header), so a page is read by both recognisers and each line keeps the reading of the recogniser that suits its
script. Pure functions only, so the rules are unit-tested without PaddleOCR (tests/test_routing.py).
"""
from typing import Iterable, Literal

# "mixed": mainly English, with some Marathi lines (both recognisers are needed on the file's other pages too).
Lang = Literal["mr", "en", "mixed"]

# A line keeps the Devanagari recogniser's reading when at least this share of its letters are Devanagari.
LINE_DEVA_SHARE = 0.5
# Two readings are the same detected line when their boxes overlap this much (intersection over union). Both
# recognisers run behind the same detector on the same page, so matching boxes are normally identical.
MIN_BOX_IOU = 0.5

# Share of Devanagari letters among all letters in the Devanagari pipeline's text at or above which a page is
# Marathi. Tuned on the 44 benchmark pages (ocr-testdata/bench, pp_mobile_deva output): Marathi pages score
# 0.56-0.95, English pages 0.00-0.15 (Marathi logo/footer lines on English bills). 0.30 sits in the gap.
MR_THRESHOLD = 0.30

# Devanagari block, minus danda/double danda (U+0964-U+0965) and digits (U+0966-U+096F): those are not letters.
_DEVA_LO, _DEVA_HI = 0x0900, 0x097F
_DEVA_NON_LETTER_LO, _DEVA_NON_LETTER_HI = 0x0964, 0x096F


def _is_devanagari_letter(c: str) -> bool:
    cp = ord(c)
    return _DEVA_LO <= cp <= _DEVA_HI and not (_DEVA_NON_LETTER_LO <= cp <= _DEVA_NON_LETTER_HI)


def devanagari_share(texts: Iterable[str]) -> float:
    """Devanagari letters (vowel signs and other combining marks included) / all letters. 0.0 when there are none."""
    deva = other = 0
    for text in texts:
        for c in text:
            if _is_devanagari_letter(c):
                deva += 1
            elif c.isalpha():
                other += 1
    total = deva + other
    return deva / total if total else 0.0


def route(texts: Iterable[str], threshold: float = MR_THRESHOLD) -> Lang:
    """"mr" when the page reads as Marathi, else "en" (also for pages with no letters at all)."""
    return "mr" if devanagari_share(texts) >= threshold else "en"


def _iou(a: list[int], b: list[int]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    iw = max(0, min(ax + aw, bx + bw) - max(ax, bx))
    ih = max(0, min(ay + ah, by + bh) - max(ay, by))
    inter = iw * ih
    union = aw * ah + bw * bh - inter
    return inter / union if union > 0 else 0.0


def merge_lines(deva_lines: list[dict], en_lines: list[dict]) -> list[dict]:
    """One reading per detected line from the two recognisers' readings of the same page.

    A line whose Devanagari reading is mainly Devanagari letters keeps it (the English recogniser cannot read
    Devanagari: it gives Latin junk or nothing); every other line keeps the English reading (better on Latin
    letters, digits and punctuation). A line only one recogniser returned is kept as that recogniser read it.
    Lines come back top to bottom, left to right.
    """
    used: set[int] = set()
    out: list[dict] = []
    for d in deva_lines:
        best, best_iou = -1, 0.0
        for i, e in enumerate(en_lines):
            if i in used:
                continue
            v = _iou(d["box"], e["box"])
            if v > best_iou:
                best, best_iou = i, v
        match = en_lines[best] if best >= 0 and best_iou >= MIN_BOX_IOU else None
        if match is not None:
            used.add(best)
        out.append(d if match is None or devanagari_share([d["text"]]) >= LINE_DEVA_SHARE else match)
    out += [e for i, e in enumerate(en_lines) if i not in used]
    out.sort(key=lambda ln: (ln["box"][1], ln["box"][0]))
    return out


def page_lang(lines: list[dict], threshold: float = MR_THRESHOLD) -> Lang:
    """Language of a merged page: "mr" (mainly Marathi), "mixed" (English with Marathi lines) or "en" (no Marathi)."""
    texts = [ln["text"] for ln in lines]
    if route(texts, threshold) == "mr":
        return "mr"
    return "mixed" if devanagari_share(texts) > 0 else "en"
