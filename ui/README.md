# Bill check page (local testing)

Upload any bill (digital PDF, scanned PDF, photo, screenshot), see the page with a box on every value found next to
the extracted fields, mark each value right or wrong, and save the check. It uses the same `runOcr()` pipeline as EBRM.

```bash
npm run ui          # http://localhost:8095
```

## OCR for scanned PDFs and images (one-time setup)

Digital PDFs are read from their text layer and need nothing else. Scans and photos need an OCR engine. The page
starts the project's own PaddleOCR service (`ocr-service/`) by itself when `ocr-service/.venv` exists:

```bash
cd ocr-service
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt     # Windows (macOS/Linux: .venv/bin/python)
```

The first start downloads the PP-OCRv5 models (about 30 MB) and takes about a minute; the header shows
"OCR: paddleocr ready" when it can read scans. To use a service that is already running instead, set
`OCR_SERVICE_URL=http://host:port` and `OCR_SERVICE_AUTH=none` in `.env`.

## What is saved

- `ui-data/uploads/`: every uploaded file
- `ui-data/verified/`: one JSON per saved check (extracted value, correct value, right/wrong per field).
  The **Accuracy** tab adds these up per supplier and field, worst field first.

`ui-data/` holds real bills: it is git-ignored and must not be shared outside the team.
