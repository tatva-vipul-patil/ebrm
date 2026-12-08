"""Model registry and per-request model options: the one place to add or change a model.

The UI builds its pickers from GET /models, so adding a model here needs no frontend change.
A request that names no option gets ModelOptions() = the production setup (mobile det + rec, no extras).
"""
from __future__ import annotations

import os
from dataclasses import asdict, dataclass, fields
from functools import lru_cache
from typing import Mapping

# Text detection (finds the text boxes).
DET_MODELS: dict[str, str] = {
    "mobile": "PP-OCRv5_mobile_det",   # ~5 MB, fast (production)
    "server": "PP-OCRv5_server_det",   # ~100 MB, more accurate, best on a GPU
}

# Text recognition (box -> text). The Devanagari reader has only a mobile model; `rec` picks the English one.
DEVA_REC_MODEL = "devanagari_PP-OCRv5_mobile_rec"
EN_REC_MODELS: dict[str, str] = {
    "mobile": "PP-OCRv5_mobile_rec",
    "server": "PP-OCRv5_server_rec",
}

# Optional sub-models inside the OCR pipeline. Key = ModelOptions field name.
ADDONS: dict[str, dict[str, str]] = {
    "doc_orientation": {
        "label": "Page rotation fix",
        "model": "PP-LCNet_x1_0_doc_ori",
        "help": "Turns a page scanned at 90/180/270 degrees upright before reading.",
    },
    "unwarping": {
        "label": "Bent page fix (UVDoc)",
        "model": "UVDoc",
        "help": "Flattens curved or photographed pages. Boxes are then in the flattened page's pixels.",
    },
    "textline_orientation": {
        "label": "Upside-down line fix",
        "model": "PP-LCNet_x0_25_textline_ori",
        "help": "Flips single text lines that are upside down.",
    },
}

# Table structure (rows / columns / cells), run on the page after OCR.
TABLE_MODELS: dict[str, str] = {
    "SLANet": "SLANet",
    "SLANet_plus": "SLANet_plus",
}

DEVICES = ("cpu", "gpu")


def _default_device() -> str:
    """OCR_DEVICE=gpu:0 (or gpu) makes the GPU the default, as engine.load_pipelines always did."""
    return "gpu" if os.environ.get("OCR_DEVICE", "").lower().startswith("gpu") else "cpu"


def _flag(v: str) -> bool:
    return v.strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class ModelOptions:
    det: str = "mobile"
    rec: str = "mobile"
    # On by default: scans arrive turned 90/180/270 degrees, and the classifier is small (~7 MB, milliseconds a page).
    doc_orientation: bool = True
    unwarping: bool = False
    textline_orientation: bool = False
    table: str = ""                     # "" = no table model
    device: str = ""                    # "" = server default (OCR_DEVICE)

    def __post_init__(self) -> None:
        if not self.device:
            object.__setattr__(self, "device", _default_device())
        if self.det not in DET_MODELS:
            raise ValueError(f"det must be one of {list(DET_MODELS)}")
        if self.rec not in EN_REC_MODELS:
            raise ValueError(f"rec must be one of {list(EN_REC_MODELS)}")
        if self.table and self.table not in TABLE_MODELS:
            raise ValueError(f"table must be empty or one of {list(TABLE_MODELS)}")
        if self.device not in DEVICES:
            raise ValueError(f"device must be one of {list(DEVICES)}")

    @classmethod
    def from_query(cls, q: Mapping[str, str]) -> "ModelOptions":
        """Query string -> options. Unknown keys are ignored; bad values raise ValueError."""
        kw: dict = {}
        for f in fields(cls):
            if f.name in q:
                kw[f.name] = _flag(q[f.name]) if f.type in ("bool", bool) else q[f.name].strip()
        return cls(**kw)

    @property
    def paddle_device(self) -> str:
        return "gpu:0" if self.device == "gpu" else "cpu"

    @property
    def det_model(self) -> str:
        return DET_MODELS[self.det]

    @property
    def rec_models(self) -> dict[str, str]:
        """Engine name -> recognition model (engine names as in engine.py)."""
        return {"pp_mobile_deva": DEVA_REC_MODEL, "pp_mobile": EN_REC_MODELS[self.rec]}

    def pipeline_key(self) -> tuple:
        """Everything that changes the loaded OCR pipelines (the table model is loaded separately)."""
        return (self.det, self.rec, self.doc_orientation, self.unwarping, self.textline_orientation, self.device)

    def is_production(self) -> bool:
        return self.pipeline_key() == ModelOptions().pipeline_key()

    def describe(self) -> dict:
        return {
            **asdict(self),
            "detection_model": self.det_model,
            "recognition_models": list(self.rec_models.values()),
            "addon_models": [a["model"] for k, a in ADDONS.items() if getattr(self, k)],
            "table_model": TABLE_MODELS.get(self.table),
        }


@lru_cache(maxsize=1)
def gpu_info() -> dict:
    """Whether Paddle can use a CUDA GPU here, and its name. Cached: the answer does not change while running."""
    try:
        import paddle

        if paddle.device.is_compiled_with_cuda() and paddle.device.cuda.device_count() > 0:
            return {"available": True, "name": paddle.device.cuda.get_device_name(0)}
        return {"available": False, "reason": "Paddle is the CPU build or no CUDA GPU was found"}
    except Exception as e:  # noqa: BLE001 - report, never crash /models
        return {"available": False, "reason": str(e)}


def registry() -> dict:
    gpu = gpu_info()
    return {
        "det": DET_MODELS,
        "rec": EN_REC_MODELS,
        "deva_rec": DEVA_REC_MODEL,
        "addons": ADDONS,
        "table": TABLE_MODELS,
        "devices": [d for d in DEVICES if d == "cpu" or gpu["available"]],
        "gpu": gpu,
        "defaults": asdict(ModelOptions()),
    }
