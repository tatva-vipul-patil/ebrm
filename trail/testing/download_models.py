"""Download every model in ocr_models.py once (saved to %USERPROFILE%\\.paddlex\\official_models).

Run:  ..\\..\\ocr-service\\.venv\\Scripts\\python.exe download_models.py
Already-downloaded models are skipped by PaddleOCR.
"""
import os

os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")

from paddleocr import (  # noqa: E402
    DocImgOrientationClassification,
    TableStructureRecognition,
    TextDetection,
    TextImageUnwarping,
    TextLineOrientationClassification,
    TextRecognition,
)

from ocr_models import ADDONS, DET_MODELS, REC_MODELS, TABLE_MODELS  # noqa: E402

JOBS = (
    [(TextDetection, m) for m in DET_MODELS.values()]
    + [(TextRecognition, m) for by_size in REC_MODELS.values() for m in by_size.values()]
    + [(DocImgOrientationClassification, ADDONS["doc_orientation"]["model"]),
       (TextImageUnwarping, ADDONS["unwarping"]["model"]),
       (TextLineOrientationClassification, ADDONS["textline_orientation"]["model"])]
    + [(TableStructureRecognition, m) for m in TABLE_MODELS.values()]
)

failed = []
for cls, name in JOBS:
    print(f"--> {name}")
    try:
        cls(model_name=name, device="cpu")  # creating the model downloads it
    except Exception as e:  # noqa: BLE001 - keep going, report at the end
        failed.append((name, e))
        print(f"    FAILED: {e}")

print("\nDone." if not failed else f"\n{len(failed)} failed: {[n for n, _ in failed]}")
