"""PP-OCRv5 pipelines (PaddleOCR 3.x) and the per-page read with language routing.

Both pipelines share one detector and differ only in the recogniser. Which models are loaded comes from
models.ModelOptions; ModelOptions() is the production setup (mobile det + rec, no extras), whose weights are baked
into the image at build time (Dockerfile runs load_pipelines() once), so a cold start never downloads anything.
"""
import base64
import html
import math
import os
import tempfile
import time
from pathlib import Path
from typing import Any

# Grow GPU memory as needed instead of reserving most of the card up front (matters on a 4 GB GPU).
os.environ.setdefault("FLAGS_allocator_strategy", "auto_growth")

from models import ADDONS, TABLE_MODELS, ModelOptions  # noqa: E402
from routing import merge_lines, page_lang, route  # noqa: E402

DEVA = "pp_mobile_deva"
EN = "pp_mobile"
# Production model names (kept for callers and the Dockerfile).
DET_MODEL = ModelOptions().det_model
REC_MODELS = ModelOptions().rec_models


def load_pipelines(opts: ModelOptions | None = None) -> dict[str, Any]:
    """One PaddleOCR pipeline per recogniser (DEVA, EN) for the given model setup."""
    from paddleocr import PaddleOCR

    opts = opts or ModelOptions()
    extra: dict[str, Any] = {"device": opts.paddle_device}
    if opts.device == "cpu":
        extra["cpu_threads"] = int(os.environ.get("OCR_CPU_THREADS", "4"))
        # OCR_MKLDNN=0 turns oneDNN off: it crashes PaddlePaddle on some Windows CPUs (local dev).
        if os.environ.get("OCR_MKLDNN") == "0":
            extra["enable_mkldnn"] = False
    if opts.doc_orientation:
        extra["doc_orientation_classify_model_name"] = ADDONS["doc_orientation"]["model"]
    if opts.unwarping:
        extra["doc_unwarping_model_name"] = ADDONS["unwarping"]["model"]
    if opts.textline_orientation:
        extra["textline_orientation_model_name"] = ADDONS["textline_orientation"]["model"]
    return {
        name: PaddleOCR(
            use_doc_orientation_classify=opts.doc_orientation,
            use_doc_unwarping=opts.unwarping,
            use_textline_orientation=opts.textline_orientation,
            text_detection_model_name=opts.det_model,
            text_recognition_model_name=rec,
            **extra,
        )
        for name, rec in opts.rec_models.items()
    }


def load_table_model(opts: ModelOptions) -> Any:
    from paddleocr import TableStructureRecognition

    return TableStructureRecognition(model_name=TABLE_MODELS[opts.table], device=opts.paddle_device)


def _box(poly) -> list[int]:
    """Axis-aligned [x, y, w, h] around a polygon (4 points, or 8 flat numbers), in input-image pixels."""
    pts = [float(v) for v in (poly.reshape(-1) if hasattr(poly, "reshape") else _flatten(poly))]
    xs, ys = pts[0::2], pts[1::2]
    x, y = math.floor(min(xs)), math.floor(min(ys))
    return [max(0, x), max(0, y), math.ceil(max(xs)) - x, math.ceil(max(ys)) - y]


def _flatten(v) -> list:
    return [c for p in v for c in (p if isinstance(p, (list, tuple)) else [p])]


def _predict(pipeline: Any, png_path: str) -> tuple[list[dict], Any]:
    """The page's text lines, and the raw result (for the page fix, see page_fix)."""
    res = pipeline.predict(png_path)[0]
    lines = [
        {"text": text, "conf": round(float(score), 4), "box": _box(poly)}
        for text, score, poly in zip(res["rec_texts"], res["rec_scores"], res["rec_polys"])
        if text.strip()
    ]
    return lines, res


def read_lines(pipeline: Any, png_path: str) -> list[dict]:
    return _predict(pipeline, png_path)[0]


def page_fix(res: Any) -> tuple[int, bytes | None]:
    """(rotation in degrees, corrected page PNG) when a page fix ran (rotation / unwarping), else (0, None).

    The OCR boxes are in the corrected page's pixels, so the caller must show/keep that image, not the original.
    The PNG is returned only when the page changed (turned, or flattened by UVDoc).
    """
    pre = res.get("doc_preprocessor_res") if hasattr(res, "get") else None
    if not pre:
        return 0, None
    angle = max(0, int(pre.get("angle", 0) or 0))  # -1 = rotation classifier off
    unwarped = bool(pre.get("model_settings", {}).get("use_doc_unwarping"))
    img = pre.get("output_img")
    if img is None or (angle == 0 and not unwarped):
        return angle, None
    import cv2  # installed with paddlex; Paddle images are BGR, as cv2 expects

    ok, buf = cv2.imencode(".png", img)
    return angle, (buf.tobytes() if ok else None)


def read_table(table_model: Any, png_path: str, lines: list[dict]) -> dict:
    """Table structure for the page, each cell filled with the OCR lines whose centre falls inside it.

    The model expects a cropped table; on a whole bill page it finds the page's main grid. Cell boxes are in the
    same pixels as the OCR boxes only when no page fix (rotation / unwarping) moved the page.
    """
    t0 = time.perf_counter()
    res = table_model.predict(png_path)[0]
    tokens = list(res.get("structure") or [])
    cells = [_box(b) for b in (res.get("bbox") or [])]
    texts = [_cell_text(c, lines) for c in cells]
    filled, i = [], 0
    for tok in tokens:
        if tok in ("<html>", "</html>", "<body>", "</body>"):
            continue
        if tok == "<td></td>" or tok == "</td>":
            text = html.escape(texts[i]) if i < len(texts) else ""
            filled.append(f"<td>{text}</td>" if tok == "<td></td>" else f"{text}</td>")
            i += 1
        else:
            filled.append(tok)
    score = res.get("structure_score")
    return {
        "html": "".join(filled),
        "cells": len(cells),
        "score": round(float(score), 4) if score is not None else None,
        "seconds": round(time.perf_counter() - t0, 3),
    }


def _cell_text(cell: list[int], lines: list[dict]) -> str:
    x, y, w, h = cell
    inside = [
        ln for ln in lines
        if x <= ln["box"][0] + ln["box"][2] / 2 <= x + w and y <= ln["box"][1] + ln["box"][3] / 2 <= y + h
    ]
    return " ".join(ln["text"] for ln in sorted(inside, key=lambda ln: (ln["box"][1], ln["box"][0])))


def recognize(pipelines: dict[str, Any], png: bytes, hint: str | None = None, table_model: Any = None) -> dict:
    """The page read by both recognisers and merged line by line (routing.merge_lines): bills mix Marathi and
    English on one page, and each recogniser reads only its own script well.

    hint="en" (the caller already knows the file has no Marathi, from its first page) skips the Devanagari read.
    OCR_MIXED=0 restores the old per-page choice: Devanagari read kept only on a mainly Marathi page.
    """
    t0 = time.perf_counter()
    with tempfile.TemporaryDirectory() as d:
        path = str(Path(d) / "page.png")
        Path(path).write_bytes(png)
        if hint == "en":
            lang, engine = "en", EN
            lines, res = _predict(pipelines[EN], path)
        elif os.environ.get("OCR_MIXED", "1") == "0":
            engine = DEVA
            lines, res = _predict(pipelines[DEVA], path)
            lang = route(line["text"] for line in lines)
            if lang == "en":
                engine = EN
                lines, res = _predict(pipelines[EN], path)
        else:
            deva_lines, _ = _predict(pipelines[DEVA], path)
            en_lines, res = _predict(pipelines[EN], path)
            lines = merge_lines(deva_lines, en_lines)
            lang = page_lang(lines)
            engine = f"{DEVA}+{EN}"
        ocr_s = time.perf_counter() - t0
        rotation, fixed_png = page_fix(res)
        if fixed_png is not None:  # the table model must see the same (corrected) page as the OCR boxes
            Path(path).write_bytes(fixed_png)
        table = read_table(table_model, path, lines) if table_model is not None else None
    out = {"lang": lang, "engine": engine, "seconds": round(time.perf_counter() - t0, 2), "lines": lines,
           "ocr_seconds": round(ocr_s, 3), "rotation": rotation}
    if fixed_png is not None:
        out["page_image"] = base64.b64encode(fixed_png).decode("ascii")
    if table is not None:
        out["table"] = table
    return out
