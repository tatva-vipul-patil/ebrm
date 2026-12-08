"""EBRM OCR service: POST one bill page PNG, get PP-OCRv5 text lines back (see README.md for the contract).

Runs as the ocr container on the E2E server internal network, without app-level auth. Logs carry timings and
counts only, never recognised text.
"""
import asyncio
import io
import logging
import os
from contextlib import ExitStack, asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from PIL import Image
from starlette.concurrency import run_in_threadpool

import engine
from models import ModelOptions, gpu_info, registry
from monitor import ResourceMonitor
from pipeline_cache import ModelCache

MAX_BYTES = int(os.environ.get("OCR_MAX_BYTES", str(15 * 1024 * 1024)))
# App pages are at most 1654 x 3508 (raster.ts); leave room for direct callers without inviting decompression bombs.
MAX_PIXELS = 25_000_000
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

log = logging.getLogger("ocr")
logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")

state: dict = {}
# OCR_WORKERS readers, each its own set of pipelines (~2 GB) reading one page at a time with OCR_CPU_THREADS.
# A request takes a free set from the pool and waits only when every set is busy. (Several uvicorn processes were
# tried first: a process that is already reading still accepts the next request and queues it behind its own
# page while the other process idles.)
WORKERS = max(1, int(os.environ.get("OCR_WORKERS", "1")))
# Model setups other than production (chosen on the test page): loaded on first use, at most this many at once.
# Keep it low on a small GPU: each setup holds its own copy of the models.
CACHE = ModelCache(max_loaded=int(os.environ.get("OCR_MAX_CACHED", "2")))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # uvicorn opens the port only after this returns, so the container health check waits for the models.
    pool: asyncio.Queue = asyncio.Queue()
    for _ in range(WORKERS):
        pool.put_nowait(await run_in_threadpool(engine.load_pipelines))
    state["pool"], state["engines"] = pool, list(engine.REC_MODELS)
    log.info("pipelines loaded: %s x %d", ", ".join(state["engines"]), WORKERS)
    yield
    state.clear()


app = FastAPI(title="EBRM OCR", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/healthz")
async def healthz():
    if "pool" not in state:
        raise HTTPException(503, "models not loaded")
    return {"ok": True, "engines": state["engines"]}


async def read_body(request: Request) -> bytes:
    if int(request.headers.get("content-length") or 0) > MAX_BYTES:
        raise HTTPException(413, f"page larger than {MAX_BYTES} bytes")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BYTES:
            raise HTTPException(413, f"page larger than {MAX_BYTES} bytes")
    return bytes(body)


def check_png(png: bytes) -> None:
    if not png.startswith(PNG_MAGIC):
        raise HTTPException(400, "body is not a PNG")
    try:
        with Image.open(io.BytesIO(png)) as im:
            w, h = im.size
    except Exception:
        raise HTTPException(400, "unreadable PNG")
    if w * h > MAX_PIXELS:
        raise HTTPException(413, f"page larger than {MAX_PIXELS} pixels")


@app.get("/models")
async def models():
    """Model pickers for the test page: every selectable model, the devices usable here, the defaults."""
    return await run_in_threadpool(registry)


def parse_options(request: Request) -> ModelOptions:
    """Model setup from the query string (?det=server&rec=server&unwarping=1&table=SLANet_plus&device=gpu).
    No query = production setup."""
    try:
        opts = ModelOptions.from_query(request.query_params)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if opts.device == "gpu" and not gpu_info()["available"]:
        raise HTTPException(400, f"device=gpu but no GPU is usable: {gpu_info().get('reason')}")
    return opts


def read_with(opts: ModelOptions, pipelines, png: bytes, hint: str | None) -> dict:
    """One page read (blocking: run in a worker thread) with resource figures and model load time."""
    with ResourceMonitor() as mon, ExitStack() as held:
        load_s = 0.0
        if pipelines is None:  # not the preloaded production set: take (or load) this setup from the cache
            pipelines, s = held.enter_context(CACHE.use(("ocr",) + opts.pipeline_key(), lambda: engine.load_pipelines(opts)))
            load_s += s
        table_model = None
        if opts.table:
            table_model, s = held.enter_context(
                CACHE.use(("table", opts.table, opts.device), lambda: engine.load_table_model(opts)))
            load_s += s
        result = engine.recognize(pipelines, png, hint, table_model)
    result["models"] = opts.describe()
    result["stats"] = {**mon.summary(), "model_load_seconds": round(load_s, 3)}
    return result


@app.post("/ocr")
async def ocr(request: Request):
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "image/png":
        raise HTTPException(415, "send the page as a raw image/png body")
    # Optional: "en" when the caller knows the page is English (skips the Devanagari read). Anything else is ignored.
    hint = "en" if request.headers.get("x-ocr-lang", "").strip().lower() == "en" else None
    opts = parse_options(request)
    png = await read_body(request)
    check_png(png)
    pool: asyncio.Queue = state["pool"]
    # Production setup: a preloaded set from the pool. Any other setup: the model cache (no pool slot held).
    pipelines = await pool.get() if opts.is_production() else None
    try:
        result = await run_in_threadpool(read_with, opts, pipelines, png, hint)
    except Exception:
        log.exception("inference failed (%d bytes)", len(png))
        raise HTTPException(500, "OCR failed")
    finally:
        if pipelines is not None:
            pool.put_nowait(pipelines)
    s = result["stats"]
    log.info("ocr lang=%s engine=%s det=%s rec=%s device=%s lines=%d seconds=%.2f load=%.2f",
             result["lang"], result["engine"], opts.det, opts.rec, opts.device, len(result["lines"]),
             result["seconds"], s["model_load_seconds"])
    return result
