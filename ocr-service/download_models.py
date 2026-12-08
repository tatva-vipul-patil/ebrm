"""Download every selectable model in models.py once (to %USERPROFILE%\\.paddlex\\official_models).

Run from ocr-service:  .venv\\Scripts\\python.exe download_models.py
Models already on disk are skipped by PaddleOCR.
"""
from paddleocr import (
    DocImgOrientationClassification,
    TableStructureRecognition,
    TextDetection,
    TextImageUnwarping,
    TextLineOrientationClassification,
    TextRecognition,
)

from models import ADDONS, DET_MODELS, DEVA_REC_MODEL, EN_REC_MODELS, TABLE_MODELS

JOBS = (
    [(TextDetection, m) for m in DET_MODELS.values()]
    + [(TextRecognition, m) for m in [DEVA_REC_MODEL, *EN_REC_MODELS.values()]]
    + [(DocImgOrientationClassification, ADDONS["doc_orientation"]["model"]),
       (TextImageUnwarping, ADDONS["unwarping"]["model"]),
       (TextLineOrientationClassification, ADDONS["textline_orientation"]["model"])]
    + [(TableStructureRecognition, m) for m in TABLE_MODELS.values()]
)

if __name__ == "__main__":
    failed = []
    for cls, name in JOBS:
        print(f"--> {name}")
        try:
            cls(model_name=name, device="cpu")  # creating the model downloads its weights
        except Exception as e:  # noqa: BLE001 - keep going, report at the end
            failed.append(name)
            print(f"    FAILED: {e}")
    print("\nAll models ready." if not failed else f"\n{len(failed)} failed: {failed}")
