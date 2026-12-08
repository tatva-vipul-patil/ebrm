# PaddleOCR trial: how it reads a document

You upload a scan in the browser, PaddleOCR reads it, and you see everything it read as JSON.

## Run (reuses the PaddleOCR already installed in ocr-service\.venv, so nothing is downloaded again)
```
cd D:\TATVA_TECHNOLOGUY\ebrm-ocr-sir_code\ebrm-ocr-main\trail\testing
..\..\ocr-service\.venv\Scripts\python.exe app.py
```
Open http://localhost:8000, choose an image or PDF, and click **Read document**.
Each result is also saved to `output\<time>_<name>.json`.

## How PaddleOCR reads a page
1. **Detection** (`PP-OCRv5_mobile_det`) finds every text region on the page as a 4-corner polygon. At this step it does not know what the text says.
2. **Recognition** (`PP-OCRv5_mobile_rec`) crops each region and turns it into text plus a confidence score from 0 to 1.

PaddleOCR returns only a flat list of lines (`rec_texts`, `rec_scores`, `rec_polys`).
`app.py` builds `rows` (lines grouped left to right by position) and `key_values` (`Key: Value` guesses) on top of that.

## JSON shape
```
{ file, lang, models, page_count, saved_to,
  pages: [{ page, width, height, seconds,
            how_it_read: {...},
            lines: [{ id, text, confidence, box:[x,y,w,h], polygon:[[x,y]x4] }],
            rows: [{ row, line_ids, text }],
            key_values: [{ key, value, row }],
            full_text }] }
```
