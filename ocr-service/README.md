# EBRM OCR service

PP-OCRv5 mobile (PaddleOCR 3.7, PaddlePaddle 3.2.2, CPU) behind FastAPI. The TypeScript pipeline (`src/server/ocr/paddle.ts`)
sends it one rasterised bill page at a time when `OCR_SERVICE_URL` is set, and falls back to its own Tesseract for
any page where the service fails or times out. Deployed as the `ocr` container on the E2E Cloud server provided by Altimate
(`deploy/e2e/docker-compose.yml`). The app reaches it at `http://ocr:8080` on the internal network without auth.

Why these models: on the 44-page benchmark (`ocr-testdata/bench`), `pp_mobile` read 63/64 English value fields
(Tesseract: 51/64) and `pp_mobile_deva` was the only engine to read the Marathi labels (6/6).

## Build and run locally

```
docker build -t ebrm-ocr:local ocr-service
docker run --rm -p 8090:8080 --cpus=4 --memory=4g ebrm-ocr:local
curl localhost:8090/healthz
curl -s -H "Content-Type: image/png" --data-binary @page-1.png localhost:8090/ocr
```

The build downloads about 1 GB of wheels, then instantiates both pipelines once so the model weights (about 30 MB)
are baked into `/opt/paddlex` (`PADDLE_PDX_CACHE_HOME`, the same directory the runtime reads; owned by the non-root
`ocr` user). Startup never downloads anything and skips the model-host connectivity check.

Point the app at it with `OCR_SERVICE_URL=http://localhost:8090` (no auth).

Routing tests (pure Python, no Paddle needed): `python -m pytest ocr-service/tests`. They also check the routing of
every benchmark page when `ocr-testdata/bench/out-gcp` is present.

## API

`POST /ocr` with the page as a **raw `image/png` body** (not multipart). Limits: 15 MB (`OCR_MAX_BYTES`) and
25 megapixels. App pages are greyscale, at most 1654 x 3508.

```json
{
  "lang": "mr",
  "engine": "pp_mobile_deva",
  "seconds": 4.87,
  "lines": [{ "text": "देयक दिनांक", "conf": 0.9512, "box": [212, 431, 141, 29] }]
}
```

- `lang`: `"mr"` or `"en"`; `engine`: `"pp_mobile_deva"` (Marathi) or `"pp_mobile"` (English).
- `lines`: one entry per detected text box, in detection order. `conf` is 0-1. `box` is `[x, y, w, h]`, the
  axis-aligned bounds of the detected polygon in input-image pixels.
- Errors: 400 not a PNG, 413 too large, 415 wrong content type, 500 inference failed. Logs carry timings and line
  counts only, never recognised text.

`GET /healthz`: 200 `{"ok": true, "engines": [...]}`. uvicorn opens the port only after both pipelines are loaded,
so the container health check waits for the models.

Header `X-OCR-Lang: en` (optional): the caller already knows the page is English (the app sends it for pages 2+
of a file whose page 1 came back `"en"`). The Devanagari read is skipped and the page is read once, in English. Any
other value, or none, routes as below.

`OCR_WORKERS` (default 1) sets of pipelines are loaded (about 2 GB each) in one uvicorn process; each request
takes a free set and waits only when all are busy, and each set reads one page at a time with `OCR_CPU_THREADS`
(default 4). Separate uvicorn processes do not work for this: a process already reading a page still accepts the
next request and queues it while the other process idles. On the E2E server
(`deploy/e2e`) two workers with one thread each read 1.36x the pages of one worker with three threads, on the
same three CPUs (measured 2026-10-31 on real bills); the app then sends two pages at a time
(`OCR_SERVICE_PARALLEL=2`).

`PORT` (default 8080) sets the HTTP listening port.

## Language routing

Every page is read with the Devanagari recogniser first (`routing.py`). If Devanagari letters (U+0900-U+097F,
vowel signs included; digits and danda excluded) make up at least `MR_THRESHOLD` = **0.30** of all letters, the page
is Marathi and that read is returned. Otherwise the page is read again with the English recogniser and returned as
`"en"`. The Devanagari model also reads Latin text, so English pages score near zero.

Tuning (Devanagari share on the benchmark's `pp_mobile_deva` output):

| Pages | Share |
|---|---|
| MSEDCL LT 2026 (Marathi) p-1 / p-2 | 0.56 / 0.94 |
| BEST LT blank (Marathi) p-1 / p-2 | 0.95 / 0.92 |
| Highest English pages: Sangameshwar p-2, MSEDCL LTIP 2024-04 p-2, BEST scan p-3/p-6 | 0.149 / 0.148 / 0.107 / 0.102 |
| Other English pages (AEML, TPCD-style, MSEDCL HT, BEST HT) | 0.00-0.05 |

0.15 (the starting point) would have sat right on the two highest English pages, which carry Marathi notes. 0.30
leaves a margin on both sides. If a new English layout routes to `mr`, check its share in the service log's line
counts and the test's printout before moving the threshold; mixed pages (MSEDCL p-1 at 0.56) must stay above it.

## Cost and tuning notes

- English pages are read twice (Devanagari, then English). Measured locally on all 44 benchmark pages, 4 vCPU
  (Docker Desktop, `--cpus=4`): Marathi pages 11.3 s mean (max 14.6), English pages 21.5 s mean (max 37.5, plus a
  46.6 s first request). Detection is only about 0.6 s of that; recognition dominates, so reusing the detection
  would not help. If English latency matters, route on the Devanagari read of a sample of lines (say the 40 largest
  boxes) instead of the whole page, then recognise the full page once.
- The first inference after start is several times slower than later ones (one-time Paddle/oneDNN setup).
- `pp_mobile_deva` misses some dd-mm-yyyy dates that `pp_mobile` reads; Marathi pages accept that for the labels.
