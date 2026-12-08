# EBRM OCR

Reads Indian electricity bills (Adani AEML, Tata Power TPCD, BEST, MSEDCL) and returns every bill field
(consumer number, bill date, units, charges, net payable, ...) with a confidence grade:

- **A**: read cleanly and passes the cross-checks
- **B**: read, but a person should glance at it
- **C**: missing or unreliable; a person must enter or confirm it

This is the OCR part of EBRM, taken out of the main app so it can be reviewed, tested and improved on its own.
It was copied from the EBRM repo at commit `fb87d820` (main, 2026-12-04). The folder paths match EBRM
(`src/domain/ocr`, `src/server/ocr`, ...), so a change made here can be copied back file for file.

## How a bill is read

```
PDF / image
  │
  ├─ PDF with a real text layer? ──yes──► words straight from the PDF (no OCR)          src/server/ocr/pdf-text.ts
  │                                no
  ▼
rasterise to greyscale PNG pages (pdftoppm, sharp)                                      src/server/ocr/raster.ts
  ▼
quality gate: blank, blurred, too small, page too long                                  src/server/ocr/quality.ts
  ▼
OCR each page → words with positions and confidence                                     src/server/ocr/engine.ts
  • PaddleOCR service (ocr-service/, Python) when OCR_SERVICE_URL is set,
    Tesseract for any page where the service fails
  • Tesseract only, when OCR_SERVICE_URL is not set
  ▼
detect the supplier, then read each field with that supplier's template                 src/domain/ocr/templates.ts, extract.ts
  ▼
grade each field (A/B/C)                                                                src/domain/ocr/grade.ts
  ▼
optional: ask a vision model (VLM) for fields still unsettled (VLM_SERVICE_URL)         src/server/ocr/vlm.ts
  ▼
truth engine: arithmetic and consistency checks lift or lower grades                    src/domain/truth/
```

Entry point: `runOcr(filePath, mime, workDir)` in [src/server/ocr/pipeline.ts](src/server/ocr/pipeline.ts).

## What is where

| Folder | What it is |
|---|---|
| `ocr-service/` | The PaddleOCR service (Python, FastAPI, PP-OCRv5). Reads one page image, returns text lines. Picks Marathi or English per page. Has its own [README](ocr-service/README.md). |
| `src/server/ocr/` | The page pipeline: PDF text layer, rasterising, quality gate, OCR engines (Paddle client, Tesseract), VLM client. |
| `src/domain/ocr/` | Supplier templates, field extraction and grading. Pure TypeScript, no I/O. Most accuracy work happens here. |
| `src/domain/truth/` | Cross-checks between fields (for example, charges add up to the net payable) that confirm or downgrade grades. |
| `src/domain/types.ts` | `BillValues`: the list of bill fields. Shared with the EBRM app. |
| `src/domain/sample-bills.ts`, `public/samples/` | 12 synthetic sample bills (made-up consumers) with their expected values. |
| `src/domain/ocr/__fixtures__/` | Saved OCR output used by the unit tests: Tesseract TSV for the samples, PaddleOCR JSON for real bill layouts (identifiers masked). |
| `scripts/` | `extract.ts` (read any bill from the command line), Docker test runners, fixture regeneration. |

## Setup

Needs Node 22 or newer. For OCR of scanned pages you also need **Tesseract** and **poppler-utils** on your PATH
(Ubuntu/Debian: `sudo apt install tesseract-ocr poppler-utils`; macOS: `brew install tesseract poppler`).
PDFs that already contain text work without Tesseract.

```bash
npm install
npm test            # unit tests (about 400, a few seconds, no Tesseract needed)
npm run typecheck
```

## Read a bill

```bash
npm run extract -- public/samples/S04-msedcl-pumping.pdf
npm run extract -- path/to/bill.pdf --json      # full result, including the truth-engine verdicts
```

Prints the supplier, the overall grade and every field with its grade and confidence.

To use PaddleOCR instead of Tesseract, start the service (see [ocr-service/README.md](ocr-service/README.md)) and:

```bash
OCR_SERVICE_URL=http://localhost:8090 OCR_SERVICE_AUTH=none npm run extract -- bill.pdf
```

## Tests

| Command | What it runs |
|---|---|
| `npm test` | Unit tests. Integration tests are skipped unless `OCR_IT=1`. |
| `npm run test:ocr` | Builds `Dockerfile.test` (Node + Tesseract + poppler) and runs every test plus `scripts/ocr-it.mjs`, which pushes all sample bills through the real pipeline. Needs Docker. |
| `python -m pytest ocr-service/tests` | PaddleOCR service language-routing tests (pure Python). |
| `npm run ocr:docker` | Regenerates the Tesseract TSV fixtures from `public/samples` (only after changing the samples or the Tesseract call). |

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `OCR_SERVICE_URL` | unset | PaddleOCR service base URL. Unset = Tesseract only. |
| `OCR_SERVICE_AUTH` | Google ID token | `none` for a local service. |
| `OCR_SERVICE_TIMEOUT_MS` | 120000 | Per page. |
| `OCR_SERVICE_PARALLEL` | 1 | Pages sent to the service at once (max 8). Match the service's `OCR_WORKERS`. |
| `VLM_SERVICE_URL`, `VLM_MODEL`, `VLM_API_KEY`, `VLM_TIMEOUT_MS` | unset | Optional vision model (OpenAI-compatible API) for fields OCR could not settle. Off when unset. |
| `TESSERACT_CMD`, `PDFTOPPM_CMD`, `PDFTOTEXT_CMD`, ... | on PATH | Override the tool paths. |

## Improving accuracy

1. Reproduce with `npm run extract -- <bill>` and note which fields come out wrong or C.
2. Most fixes go in the supplier's template (`src/domain/ocr/templates.ts`: labels, value types) or the
   extractor (`extract.ts`). Grading rules are in `grade.ts`, cross-checks in `src/domain/truth/checks.ts`.
3. Save the OCR output of the problem page as a fixture (identifiers masked with X) and add a unit test, the way
   `marathi.test.ts` and `paddle-fixtures.test.ts` do.
4. `npm test` must stay green.

## Real bills and personal data

Real bills carry consumer names, addresses, account and meter numbers. **Never commit real bills or unmasked OCR
output.** Keep them outside the repo (`bills/` is git-ignored for local use). Fixtures must have identifiers
masked with X before they are committed. Real test bills are shared separately on request.

## What stayed in EBRM

The job queue that stores results in the EBRM database, the re-read and correction tooling (`queue.ts`,
`reread.ts`, `corrections.ts`), the review screens, and the Cloud Run deploy script for the service. This
repo has no database and no deploy credentials.
