/** One recognised word from `tesseract ... tsv` output. Coordinates are page pixels. */
export interface OcrWord {
  text: string;
  conf: number;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** `${page}-${block}-${par}-${line}` as numbered by Tesseract. */
  lineKey: string;
  /** Read from a digital PDF's text layer (exact text and position), not recognised from pixels. */
  digital?: true;
}

export interface OcrLine {
  key: string;
  page: number;
  words: OcrWord[];
  /** Words joined by one space. */
  text: string;
  /** Char offset of each word in `text`. */
  starts: number[];
}

/** Parses Tesseract TSV (level 5 = word rows). Rows without text are dropped. */
export function parseTsv(tsv: string, page: number): OcrWord[] {
  const out: OcrWord[] = [];
  for (const row of tsv.split(/\r?\n/)) {
    const c = row.split("\t");
    if (c.length < 12 || c[0] !== "5") continue;
    const text = c.slice(11).join("\t").trim();
    if (!text) continue;
    const conf = Number(c[10]);
    out.push({
      text,
      conf: Number.isFinite(conf) ? Math.max(0, conf) : 0,
      page,
      x: Number(c[6]), y: Number(c[7]), w: Number(c[8]), h: Number(c[9]),
      lineKey: `${page}-${c[2]}-${c[3]}-${c[4]}`,
    });
  }
  return out;
}

/**
 * "Date:14-05-2026", "Supply:LT", "No:101": a label glued to its value by a colon (digital PDF text, or OCR dropping
 * the space) is split into the label ("Date:") and the value, so the label matches and the value parses on its own.
 * The width is shared by character count. A colon followed by anything but a letter or digit ("https://") stays.
 */
export function splitGluedLabel(w: OcrWord): OcrWord[] {
  const m = /^(\p{L}[\p{L}.'’]*:)([\p{L}\p{N}].*)$/u.exec(w.text);
  if (!m) return [w];
  const lw = Math.round((w.w * m[1].length) / w.text.length);
  return [{ ...w, text: m[1], w: lw }, { ...w, text: m[2], x: w.x + lw, w: w.w - lw }];
}

/** Groups words into lines (by Tesseract line key), sorted by page, then y, then x. */
export function groupLines(words: OcrWord[]): OcrLine[] {
  const byKey = new Map<string, OcrWord[]>();
  for (const w of words.flatMap(splitGluedLabel)) {
    const list = byKey.get(w.lineKey);
    if (list) list.push(w);
    else byKey.set(w.lineKey, [w]);
  }
  const lines: (OcrLine & { top: number; left: number })[] = [];
  for (const [key, ws] of byKey) {
    ws.sort((a, b) => a.x - b.x);
    const starts: number[] = [];
    let text = "";
    for (const w of ws) {
      if (text) text += " ";
      starts.push(text.length);
      text += w.text;
    }
    lines.push({ key, page: ws[0].page, words: ws, text, starts, top: Math.min(...ws.map((w) => w.y)), left: ws[0].x });
  }
  lines.sort((a, b) => a.page - b.page || a.top - b.top || a.left - b.left);
  return lines.map(({ key, page, words: ws, text, starts }) => ({ key, page, words: ws, text, starts }));
}

/** Whole text of the document, one line per OCR line. */
export function fullText(lines: OcrLine[]): string {
  return lines.map((l) => l.text).join("\n");
}
