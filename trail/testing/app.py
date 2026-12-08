"""
Small PaddleOCR playground: upload a scanned document (image or PDF) and see
EXACTLY what PaddleOCR reads from it, as JSON.

How PaddleOCR reads a page (2 main steps):
  1. DETECTION   -> a model (PP-OCRv5_mobile_det) scans the whole image and finds
                    every region that looks like a line of text. Output: polygons
                    (4 corner points each). It does NOT know what the text says yet.
  2. RECOGNITION -> each polygon is cut out, straightened, and passed to a second
                    model (PP-OCRv5_mobile_rec) that turns the pixels into characters.
                    Output: text + confidence score (0..1) for each line.

  PaddleOCR gives you a flat list of lines. It does NOT understand tables,
  "fields" or key/value pairs. The "rows" and "key_values" in the JSON below are
  built by THIS file from the box positions (simple heuristics) so you can see
  how you would go from raw OCR to structured data.

Run:
  pip install -r requirements.txt
  python app.py
  open http://localhost:8000
"""
import json
import os
import platform
import statistics
import tempfile
import time
from datetime import datetime
from pathlib import Path

import numpy as np
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image

HERE = Path(__file__).parent
OUTPUT_DIR = HERE / "output"
OUTPUT_DIR.mkdir(exist_ok=True)

DET_MODEL = "PP-OCRv5_mobile_det"
REC_MODELS = {
    "en": "PP-OCRv5_mobile_rec",                     # English / Latin
    "devanagari": "devanagari_PP-OCRv5_mobile_rec",  # Marathi / Hindi
}

app = FastAPI(title="PaddleOCR trial")
_pipelines: dict = {}


def get_pipeline(lang: str):
    """Load the PaddleOCR pipeline once per language (first load takes a while)."""
    if lang not in _pipelines:
        from paddleocr import PaddleOCR

        extra = {}
        # oneDNN (mkldnn) crashes Paddle on some Windows CPUs -> off by default on Windows.
        mkldnn = os.environ.get("OCR_MKLDNN", "0" if platform.system() == "Windows" else "1")
        if mkldnn == "0":
            extra["enable_mkldnn"] = False
        # OCR_DEVICE=gpu:0 -> run on the NVIDIA GPU (needs the paddlepaddle-gpu package). Unset = CPU.
        if os.environ.get("OCR_DEVICE"):
            extra["device"] = os.environ["OCR_DEVICE"]
        print(f"[ocr] loading {lang} pipeline on {extra.get('device', 'cpu')}")
        _pipelines[lang] = PaddleOCR(
            use_doc_orientation_classify=False,  # skip: page rotation classifier
            use_doc_unwarping=False,             # skip: curved-page flattening
            use_textline_orientation=False,      # skip: upside-down line classifier
            text_detection_model_name=DET_MODEL,
            text_recognition_model_name=REC_MODELS[lang],
            **extra,
        )
    return _pipelines[lang]


# ---------- helpers ----------

def to_py(v):
    """numpy -> plain python so it can go into JSON."""
    if isinstance(v, np.ndarray):
        return v.tolist()
    if isinstance(v, (np.floating, np.integer)):
        return v.item()
    if isinstance(v, (list, tuple)):
        return [to_py(x) for x in v]
    return v


def poly_to_box(poly) -> list[int]:
    """4-point polygon -> [x, y, width, height]."""
    xs = [p[0] for p in poly]
    ys = [p[1] for p in poly]
    x, y = int(min(xs)), int(min(ys))
    return [x, y, int(max(xs)) - x, int(max(ys)) - y]


def group_into_rows(lines: list[dict]) -> list[dict]:
    """Lines whose vertical centres are close are on the same visual row; sort each row left->right."""
    if not lines:
        return []
    tol = statistics.median(l["box"][3] for l in lines) * 0.5
    rows: list[list[dict]] = []
    for line in sorted(lines, key=lambda l: l["box"][1] + l["box"][3] / 2):
        cy = line["box"][1] + line["box"][3] / 2
        if rows:
            last = rows[-1]
            last_cy = statistics.mean(l["box"][1] + l["box"][3] / 2 for l in last)
            if abs(cy - last_cy) <= tol:
                last.append(line)
                continue
        rows.append([line])
    out = []
    for i, row in enumerate(rows, 1):
        row.sort(key=lambda l: l["box"][0])
        out.append({"row": i, "line_ids": [l["id"] for l in row], "text": "   ".join(l["text"] for l in row)})
    return out


def guess_key_values(lines: list[dict], rows: list[dict]) -> list[dict]:
    """Very simple: 'Key : Value' inside a line, or 'Key:' line followed by the next line on the same row."""
    by_id = {l["id"]: l for l in lines}
    kv = []
    for row in rows:
        row_lines = [by_id[i] for i in row["line_ids"]]
        for j, l in enumerate(row_lines):
            t = l["text"]
            if ":" in t:
                key, _, val = t.partition(":")
                val = val.strip()
                if not val and j + 1 < len(row_lines):
                    val = row_lines[j + 1]["text"]
                if key.strip():
                    kv.append({"key": key.strip(), "value": val, "row": row["row"]})
    return kv


def load_pages(data: bytes, filename: str) -> list[Image.Image]:
    """Image -> 1 page. PDF -> each page rendered at ~200 DPI."""
    if filename.lower().endswith(".pdf"):
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(data)
        return [pdf[i].render(scale=200 / 72).to_pil().convert("RGB") for i in range(len(pdf))]
    with tempfile.NamedTemporaryFile(delete=False, suffix=Path(filename).suffix) as f:
        f.write(data)
    img = Image.open(f.name).convert("RGB")
    img.load()
    os.unlink(f.name)
    return [img]


def read_page(pipeline, img: Image.Image, page_no: int) -> dict:
    t0 = time.perf_counter()
    with tempfile.TemporaryDirectory() as d:
        p = str(Path(d) / "page.png")
        img.save(p)
        res = pipeline.predict(p)[0]   # <-- THE actual PaddleOCR call

    texts = res["rec_texts"]
    scores = res["rec_scores"]
    polys = res["rec_polys"]
    det_polys = res["dt_polys"]

    lines = []
    for i, (text, score, poly) in enumerate(zip(texts, scores, polys), 1):
        poly = to_py(poly)
        lines.append({
            "id": i,
            "text": text,
            "confidence": round(float(score), 4),
            "box": poly_to_box(poly),        # [x, y, w, h] in page pixels
            "polygon": poly,                 # the 4 corners the detector found
        })

    rows = group_into_rows(lines)
    return {
        "page": page_no,
        "width": img.width,
        "height": img.height,
        "seconds": round(time.perf_counter() - t0, 2),
        "how_it_read": {
            "step1_detection": f"{len(det_polys)} text regions found by {DET_MODEL}",
            "step2_recognition": f"{len(texts)} regions turned into text by the recogniser",
            "low_confidence_lines(<0.80)": [l["id"] for l in lines if l["confidence"] < 0.80],
            "raw_result_keys": [k for k in res.keys() if k != "input_img" and not k.endswith("_img")],
        },
        "lines": lines,                       # raw PaddleOCR output, in PaddleOCR's order
        "rows": rows,                         # built here: lines grouped by vertical position
        "key_values": guess_key_values(lines, rows),  # built here: 'Key: Value' guesses
        "full_text": "\n".join(r["text"] for r in rows),
    }


# ---------- routes ----------

@app.get("/")
def index():
    return FileResponse(HERE / "index.html")


@app.post("/ocr")
async def ocr(request: Request, filename: str = "upload.png", lang: str = "en"):
    """The browser sends the file bytes as the request body: POST /ocr?filename=bill.jpg&lang=en"""
    if lang not in REC_MODELS:
        return JSONResponse({"error": f"lang must be one of {list(REC_MODELS)}"}, status_code=400)
    data = await request.body()
    try:
        pages = load_pages(data, filename)
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": f"could not open file: {e}"}, status_code=400)

    pipeline = get_pipeline(lang)
    result = {
        "file": filename,
        "lang": lang,
        "models": {"detection": DET_MODEL, "recognition": REC_MODELS[lang]},
        "page_count": len(pages),
        "pages": [read_page(pipeline, img, n) for n, img in enumerate(pages, 1)],
    }

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    out = OUTPUT_DIR / f"{stamp}_{Path(filename).stem}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    result["saved_to"] = str(out)
    print(f"[ocr] {filename}:{sum(len(p['lines']) for p in result['pages'])} lines -> {out}")
    return result


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=8000)
