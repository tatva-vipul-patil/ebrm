"""Model registry and request options: the ONE place to add or change a model.

To add a model: add it to the right dict below. The UI reads this registry from /api/models,
so no frontend change is needed.
"""
from __future__ import annotations

import os
from dataclasses import asdict, dataclass

# Text detection: finds the text boxes.
DET_MODELS: dict[str, str] = {
    "mobile": "PP-OCRv5_mobile_det",   # ~5 MB, fast
    "server": "PP-OCRv5_server_det",   # ~100 MB, more accurate, wants a GPU
}

# Text recognition: turns each box into text. Per language; not every language has a server model.
REC_MODELS: dict[str, dict[str, str]] = {
    "en": {
        "mobile": "PP-OCRv5_mobile_rec",
        "server": "PP-OCRv5_server_rec",
    },
    "devanagari": {
        "mobile": "devanagari_PP-OCRv5_mobile_rec",
    },
}

# Optional sub-models that run inside the OCR pipeline (before/after the main det + rec).
ADDONS: dict[str, dict[str, str]] = {
    "doc_orientation": {
        "label": "Page rotation fix",
        "model": "PP-LCNet_x1_0_doc_ori",
        "help": "Turns a page scanned at 90/180/270 degrees upright before reading.",
    },
    "unwarping": {
        "label": "Bent page fix (UVDoc)",
        "model": "UVDoc",
        "help": "Flattens curved/folded/photographed pages. Can slightly distort clean scans.",
    },
    "textline_orientation": {
        "label": "Upside-down line fix",
        "model": "PP-LCNet_x0_25_textline_ori",
        "help": "Flips single text lines that are upside down.",
    },
}

# Table structure: rows/columns/cells. Runs as a separate model on the (pre-processed) page.
TABLE_MODELS: dict[str, str] = {
    "SLANet": "SLANet",
    "SLANet_plus": "SLANet_plus",
}

DEVICES = ("cpu", "gpu")


def _int_env(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, default)))
    except ValueError:
        return default


class Settings:
    """Server settings from environment variables (all optional)."""
    cpu_threads: int = _int_env("OCR_CPU_THREADS", min(8, os.cpu_count() or 4))
    # oneDNN crashes Paddle on some Windows CPUs: off on Windows unless OCR_MKLDNN=1.
    mkldnn: bool = os.environ.get("OCR_MKLDNN", "0" if os.name == "nt" else "1") == "1"
    # How many different model setups stay loaded. Keep low on a 4 GB GPU.
    max_cached_pipelines: int = _int_env("OCR_MAX_CACHED", 2)
    max_pages: int = _int_env("OCR_MAX_PAGES", 10)
    max_upload_mb: int = _int_env("OCR_MAX_UPLOAD_MB", 25)
    pdf_dpi: int = _int_env("OCR_PDF_DPI", 200)
    port: int = _int_env("PORT", 8000)


SETTINGS = Settings()


@dataclass(frozen=True)
class OcrOptions:
    """Everything that decides how a document is read. Frozen -> usable as a cache key."""
    lang: str = "en"
    device: str = "cpu"
    det: str = "mobile"
    rec: str = "mobile"
    doc_orientation: bool = False
    unwarping: bool = False
    textline_orientation: bool = False
    table: str = ""  # "" = off, else a TABLE_MODELS key

    def validate(self) -> None:
        if self.lang not in REC_MODELS:
            raise ValueError(f"lang must be one of {list(REC_MODELS)}")
        if self.device not in DEVICES:
            raise ValueError(f"device must be one of {list(DEVICES)}")
        if self.det not in DET_MODELS:
            raise ValueError(f"det must be one of {list(DET_MODELS)}")
        if self.rec not in REC_MODELS[self.lang]:
            raise ValueError(f"rec for lang '{self.lang}' must be one of {list(REC_MODELS[self.lang])}")
        if self.table and self.table not in TABLE_MODELS:
            raise ValueError(f"table must be empty or one of {list(TABLE_MODELS)}")

    @property
    def det_model(self) -> str:
        return DET_MODELS[self.det]

    @property
    def rec_model(self) -> str:
        return REC_MODELS[self.lang][self.rec]

    @property
    def paddle_device(self) -> str:
        return "gpu:0" if self.device == "gpu" else "cpu"

    def pipeline_key(self) -> tuple:
        """Options that change the loaded OCR pipeline (table and lang-independent bits excluded)."""
        return (self.det_model, self.rec_model, self.paddle_device,
                self.doc_orientation, self.unwarping, self.textline_orientation)

    def describe(self) -> dict:
        d = asdict(self)
        d["models"] = {
            "detection": self.det_model,
            "recognition": self.rec_model,
            **{k: ADDONS[k]["model"] for k in ADDONS if getattr(self, k)},
            **({"table": TABLE_MODELS[self.table]} if self.table else {}),
        }
        return d


def registry() -> dict:
    """What the UI needs to build its model pickers."""
    return {
        "det": DET_MODELS,
        "rec": REC_MODELS,
        "addons": ADDONS,
        "table": TABLE_MODELS,
        "defaults": asdict(OcrOptions()),
    }
