import type { OcrWord } from "./tsv";

export interface PdfTextLayer { words: OcrWord[]; text: string }

/** Reject obvious mojibake/noisy embedded OCR while allowing ASCII and native Devanagari text. */
export function isUsablePdfText(layer: PdfTextLayer): boolean {
  const chars = layer.text.replace(/\s/g, "");
  if (chars.length < 80 || layer.words.length < 15) return false;
  const suspicious = (chars.match(/[\u0080-ɏ]/g) ?? []).length;
  return suspicious / chars.length <= 0.02;
}

/** Two words share a printed row when their vertical centres are within this share of the smaller word height. */
const ROW_TOLERANCE = 0.5;

/**
 * Re-key words into printed rows. Poppler's own lines follow its text blocks, so a form label ("Bill Month") and
 * its value ("May-25") printed side by side, or a table row's label and amount, often land in different lines.
 * The templates read a value from the label's row, as for OCR, so words are grouped by vertical position instead.
 */
export function groupRows(words: OcrWord[]): OcrWord[] {
  const out: OcrWord[] = [];
  const pages = [...new Set(words.map((w) => w.page))];
  for (const page of pages) {
    const ws = words.filter((w) => w.page === page).map((w) => ({ w, cy: w.y + w.h / 2 })).sort((a, b) => a.cy - b.cy);
    const rows: { cy: number; h: number }[] = [];
    for (const { w, cy } of ws) {
      // Nearest open row within tolerance (rows close quickly: words arrive in centre order).
      let at = -1;
      for (let i = rows.length - 1; i >= 0 && i >= rows.length - 3; i--) {
        if (Math.abs(cy - rows[i].cy) <= ROW_TOLERANCE * Math.min(w.h, rows[i].h)) { at = i; break; }
      }
      if (at < 0) { rows.push({ cy, h: w.h }); at = rows.length - 1; }
      out.push({ ...w, lineKey: `${page}-row-${at}` });
    }
  }
  return out;
}
