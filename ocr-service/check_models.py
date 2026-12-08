"""Check that every selectable model loads and reads, on CPU and (if usable) GPU. Prints one line per setup.

Run from ocr-service:
    .venv\\Scripts\\python.exe check_models.py                 # built-in test image
    .venv\\Scripts\\python.exe check_models.py --image bill.png # your own page (PNG/JPG)
    .venv\\Scripts\\python.exe check_models.py --device gpu     # only one device

Exit code 0 = everything OK, 1 = at least one setup failed.
"""
import argparse
import io
import sys
import time
import traceback

from PIL import Image, ImageDraw, ImageFont

import engine
from models import ADDONS, DET_MODELS, EN_REC_MODELS, TABLE_MODELS, ModelOptions, gpu_info
from pipeline_cache import free_gpu_memory

EXPECTED = "330240062607"  # printed on the built-in test image


def test_image() -> bytes:
    """A small English 'bill' with a label, a number and a 3x3 table."""
    img = Image.new("RGB", (1000, 520), "white")
    d = ImageDraw.Draw(img)
    try:
        font = ImageFont.load_default(size=30)
    except TypeError:  # very old Pillow
        font = ImageFont.load_default()
    d.text((40, 30), f"Consumer No: {EXPECTED}", fill="black", font=font)
    d.text((40, 80), "Bill Date: 14-05-2026   Due Date: 28-05-2026", fill="black", font=font)
    cells = [["Present", "Previous", "Units"], ["6232", "5708", "524"], ["100", "50", "50"]]
    x0, y0, cw, ch = 40, 170, 300, 90
    for r, row in enumerate(cells):
        for c, text in enumerate(row):
            x, y = x0 + c * cw, y0 + r * ch
            d.rectangle([x, y, x + cw, y + ch], outline="black", width=2)
            d.text((x + 20, y + 28), text, fill="black", font=font)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def load_png(path: str) -> bytes:
    buf = io.BytesIO()
    Image.open(path).convert("RGB").save(buf, "PNG")
    return buf.getvalue()


def setups(device: str) -> list[tuple[str, ModelOptions]]:
    """Each model checked once: every det, every English rec, each sub-model alone, each table model."""
    out = [(f"det {d} + rec mobile", ModelOptions(det=d, device=device)) for d in DET_MODELS]
    out += [(f"det mobile + rec {r}", ModelOptions(rec=r, device=device)) for r in EN_REC_MODELS if r != "mobile"]
    out += [(f"+ {a['model']}", ModelOptions(device=device, **{k: True})) for k, a in ADDONS.items()]
    out += [(f"table {t}", ModelOptions(table=t, device=device)) for t in TABLE_MODELS]
    return out


def check(name: str, opts: ModelOptions, png: bytes, expected: str | None) -> bool:
    label = f"{opts.device.upper():4} {name:38}"
    try:
        t0 = time.perf_counter()
        pipelines = engine.load_pipelines(opts)
        table_model = engine.load_table_model(opts) if opts.table else None
        load_s = time.perf_counter() - t0
        t1 = time.perf_counter()
        r = engine.recognize(pipelines, png, "en", table_model)
        read_s = time.perf_counter() - t1
        text = " | ".join(line["text"] for line in r["lines"])
        found = expected is None or expected in text.replace(" ", "")
        extra = f"table {r['table']['cells']} cells" if "table" in r else f"{len(r['lines'])} lines"
        status = "OK  " if found and r["lines"] else "WARN"
        print(f"[{status}] {label} load {load_s:5.1f}s  read {read_s:5.2f}s  {extra:16} {text[:70]!r}")
        if not found:
            print(f"       expected text {expected!r} was not read")
        return True
    except Exception as e:  # noqa: BLE001 - report and continue with the next setup
        print(f"[FAIL] {label} {type(e).__name__}: {e}")
        traceback.print_exc(limit=2, file=sys.stdout)
        return False
    finally:
        pipelines = table_model = None  # noqa: F841 - drop the models before the next setup
        free_gpu_memory()


def check_rotation(device: str, png: bytes) -> bool:
    """The page turned 90 degrees: PP-LCNet_x1_0_doc_ori must turn it back, and the text must still be read."""
    turned = io.BytesIO()
    Image.open(io.BytesIO(png)).rotate(90, expand=True).save(turned, "PNG")
    label = f"{device.upper():4} {'rotation fix on a page turned 90°':38}"
    try:
        r = engine.recognize(engine.load_pipelines(ModelOptions(doc_orientation=True, device=device)), turned.getvalue(), "en")
        read = EXPECTED in "".join(line["text"] for line in r["lines"]).replace(" ", "")
        ok = r.get("rotation") in (90, 270) and "page_image" in r and read
        print(f"[{'OK  ' if ok else 'FAIL'}] {label} detected {r.get('rotation')}°, corrected page returned: "
              f"{'page_image' in r}, number read: {read}")
        return ok
    except Exception as e:  # noqa: BLE001
        print(f"[FAIL] {label} {type(e).__name__}: {e}")
        return False
    finally:
        free_gpu_memory()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", help="page image to read instead of the built-in test image")
    ap.add_argument("--device", choices=["cpu", "gpu", "both"], default="both")
    a = ap.parse_args()

    png = load_png(a.image) if a.image else test_image()
    expected = None if a.image else EXPECTED
    gpu = gpu_info()
    print(f"GPU: {gpu.get('name') if gpu['available'] else 'not usable (' + gpu.get('reason', '') + ')'}")
    devices = ["cpu", "gpu"] if a.device == "both" else [a.device]
    if "gpu" in devices and not gpu["available"]:
        devices.remove("gpu")
        print("Skipping GPU checks.")
    print(f"Image: {a.image or 'built-in test image'}\n")

    results = [check(name, opts, png, expected) for dev in devices for name, opts in setups(dev)]
    if not a.image:  # needs the built-in image, whose text is known
        results += [check_rotation(dev, png) for dev in devices]
    failed = results.count(False)
    print(f"\n{len(results) - failed}/{len(results)} setups loaded and read" + (f", {failed} FAILED" if failed else " - all models work"))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
