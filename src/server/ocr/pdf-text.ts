import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { OcrWord } from "@/domain/ocr/tsv";
import { ocrChildEnv } from "./engine";
import { MAX_PDF_PAGES } from "./raster";
import { groupRows, isUsablePdfText, type PdfTextLayer } from "@/domain/ocr/text-layer";

export { groupRows, isUsablePdfText, type PdfTextLayer };

const run = promisify(execFile);
const SCALE = 200 / 72;

function entity(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (all, code: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (named[code]) return named[code];
    const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : all;
  });
}

interface WordBox { text: string; page: number; line: number; x0: number; y0: number; x1: number; y1: number }

const tall = (b: WordBox) => b.text.length >= 3 && b.y1 - b.y0 > b.x1 - b.x0;

/** Poppler line whose words stack downwards or upwards instead of running left to right: printed sideways. */
function isVerticalLine(ws: WordBox[]): boolean {
  if (ws.length < 2) return false;
  const a = ws[0], b = ws[ws.length - 1];
  return Math.abs((b.y0 + b.y1) - (a.y0 + a.y1)) > Math.abs((b.x0 + b.x1) - (a.x0 + a.x1));
}

/** Vertical edges within this share of the word's height count as the same printed row box. */
const SAME_ROW_EDGE = 0.1;

/**
 * Text printed sideways (margin disclaimers, rotated chart labels, barcode digits) is never a field value and would
 * otherwise be read as running text across every row it spans. Poppler's XHTML has no rotation, so it is judged by
 * geometry:
 * - a word taller than wide in a line of several words is sideways when the line's words stack vertically;
 * - a lone word of 3+ characters taller than wide is sideways, unless another word that is not sideways sits in
 *   exactly the same row box. Browsers printing to PDF (Chrome/Skia, Type 3 fonts) give every word the full line
 *   height, so a short horizontal number ("524": 14.2 x 20.9 pt) is taller than wide, but shares its row box with
 *   the row's other cells ("01", or a wide label); a rotated label's box is as tall as its text is long and lines
 *   up with no other word.
 * Height/width ratios alone cannot tell them apart: a rotated "the" (1.4) is squatter than a Chrome "bill" (2.2).
 */
function dropSideways(boxes: WordBox[]): WordBox[] {
  const lines = new Map<string, WordBox[]>();
  for (const b of boxes) {
    const key = `${b.page}-${b.line}`;
    const ws = lines.get(key);
    if (ws) ws.push(b); else lines.set(key, [b]);
  }
  const vertical = new Set([...lines].filter(([, ws]) => isVerticalLine(ws)).map(([key]) => key));
  const lineOf = (b: WordBox) => lines.get(`${b.page}-${b.line}`)!;
  // Row anchors: any word not judged sideways (in a line running left to right, wider than tall, or 1-2 characters).
  // Lone tall words do not anchor each other: rotated chart labels of equal length stand on a common baseline.
  const anchors = boxes.filter((b) => !vertical.has(`${b.page}-${b.line}`) && (lineOf(b).length > 1 || !tall(b)));
  return boxes.filter((b) => {
    if (vertical.has(`${b.page}-${b.line}`)) return b.y1 - b.y0 <= b.x1 - b.x0;
    if (!tall(b) || lineOf(b).length > 1) return true;
    const tol = SAME_ROW_EDGE * (b.y1 - b.y0);
    return anchors.some((a) => a !== b && a.page === b.page && Math.abs(a.y0 - b.y0) <= tol && Math.abs(a.y1 - b.y1) <= tol);
  });
}

/** Convert Poppler's XHTML bbox output into the same word model used by OCR templates. */
export function parsePdfBbox(xml: string): PdfTextLayer | null {
  const boxes: WordBox[] = [];
  let page = 0, line = 0;
  const tokens = xml.match(/<page\b[^>]*>|<line\b[^>]*>|<word\b[^>]*>[\s\S]*?<\/word>/gi) ?? [];
  for (const token of tokens) {
    if (/^<page\b/i.test(token)) { page++; line = 0; continue; }
    if (/^<line\b/i.test(token)) { line++; continue; }
    const attr = (name: string) => Number(new RegExp(`${name}="([^"]+)"`, "i").exec(token)?.[1]);
    const body = />([\s\S]*?)<\/word>/i.exec(token)?.[1] ?? "";
    const text = entity(body.replace(/<[^>]+>/g, "")).trim();
    const x0 = attr("xMin"), y0 = attr("yMin"), x1 = attr("xMax"), y1 = attr("yMax");
    if (!text || ![x0, y0, x1, y1].every(Number.isFinite)) continue;
    boxes.push({ text, page, line, x0, y0, x1, y1 });
  }
  const words: OcrWord[] = dropSideways(boxes).map(({ text, page, line, x0, y0, x1, y1 }) => ({
    text, conf: 99, page, x: Math.round(x0 * SCALE), y: Math.round(y0 * SCALE),
    w: Math.max(1, Math.round((x1 - x0) * SCALE)), h: Math.max(1, Math.round((y1 - y0) * SCALE)),
    lineKey: `${page}-text-${line}`, digital: true,
  }));
  const text = words.map((w) => w.text).join(" ");
  return words.length >= 15 && text.replace(/\s/g, "").length >= 80 ? { words: groupRows(words), text } : null;
}

/** Portable fallback for older pdftotext builds that expose -layout but not -bbox-layout. */
export function parsePdfLayout(text: string): PdfTextLayer | null {
  const words: OcrWord[] = [];
  let page = 1, row = 0;
  for (const raw of text.split(/\r?\n/)) {
    const chunks = raw.split("\f");
    for (const [part, line] of chunks.entries()) {
      if (part) { page++; row = 0; }
      row++;
      for (const m of line.matchAll(/\S+/g)) {
        const x = (m.index ?? 0) * 10;
        words.push({ text: m[0], conf: 99, page, x, y: row * 20, w: m[0].length * 10, h: 16,
          lineKey: `${page}-layout-${row}`, digital: true });
      }
    }
  }
  const joined = words.map((w) => w.text).join(" ");
  return words.length >= 15 && joined.replace(/\s/g, "").length >= 80 ? { words, text: joined } : null;
}

/**
 * `pdffonts` output of a scan carrying an invisible OCR text layer: OCR tools write it in "GlyphLessFont". Such a layer
 * holds another engine's reading (dropped decimal points, merged columns), not the issuer's text, so it must not be
 * read as exact digital text; the page is OCR'd instead.
 */
export function isOcrTextLayerFonts(pdffonts: string): boolean {
  return /\bGlyphLessFont\b/i.test(pdffonts);
}

/**
 * `pdffonts` output with a Type 3 font: glyphs drawn as procedures, as Chrome's "Save as PDF" (Skia) writes them for a
 * supplier's web bill page. Their text layer splits Marathi words ("दर संके त"), drops words and gives every word the
 * full line height, so labels and amounts land on the wrong rows and wrong values read cleanly (30 Nov 2026 UAT:
 * fixed charge 3.26 from a rate table, graded A). The rendered page reads correctly, so the page is OCR'd instead.
 * No supplier's own PDF bill in the corpus or among the 4,223 uploads uses Type 3.
 */
export function isUntrustedTextLayerFonts(pdffonts: string): boolean {
  return pdffonts.split(/\r?\n/).some((row) => /\sType 3\s/.test(row));
}

/**
 * `pdfimages -list` output of a scanned page: an image at scanning resolution (>= 150 ppi) at least 1500 px both ways,
 * i.e. most of a page. Digital bills carry only logos, banners and low-resolution backgrounds.
 */
export function isScannedPageImages(list: string): boolean {
  return list.split(/\r?\n/).some((row) => {
    const c = row.trim().split(/\s+/);
    if (c[2] !== "image") return false;
    const [w, h, ppi] = [Number(c[3]), Number(c[4]), Number(c[12])];
    return w >= 1500 && h >= 1500 && ppi >= 150;
  });
}

async function hasOcrTextLayer(filePath: string): Promise<boolean> {
  const opts = { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: ocrChildEnv() };
  try {
    const { stdout } = await run(process.env.PDFFONTS_CMD || "pdffonts", ["-l", String(MAX_PDF_PAGES), filePath], opts);
    if (isOcrTextLayerFonts(stdout) || isUntrustedTextLayerFonts(stdout)) return true;
  } catch { /* pdffonts missing or the PDF is damaged: judge by the other signals */ }
  try {
    const { stdout } = await run(process.env.PDFIMAGES_CMD || "pdfimages", ["-list", "-l", String(MAX_PDF_PAGES), filePath], opts);
    return isScannedPageImages(stdout);
  } catch {
    return false;
  }
}

/** Returns null for scans (incl. scans with an OCR text layer), sparse/noisy layers, encrypted PDFs, or a missing Poppler binary. */
export async function extractPdfText(filePath: string): Promise<PdfTextLayer | null> {
  if (await hasOcrTextLayer(filePath)) return null;
  try {
    const { stdout } = await run(process.env.PDFTOTEXT_CMD || "pdftotext", ["-bbox-layout", "-f", "1", "-l", String(MAX_PDF_PAGES), filePath, "-"],
      { timeout: 30_000, maxBuffer: 20 * 1024 * 1024, env: ocrChildEnv() });
    return parsePdfBbox(stdout);
  } catch {
    try {
      const { stdout } = await run(process.env.PDFTOTEXT_CMD || "pdftotext", ["-layout", "-f", "1", "-l", String(MAX_PDF_PAGES), filePath, "-"],
        { timeout: 30_000, maxBuffer: 20 * 1024 * 1024, env: ocrChildEnv() });
      return parsePdfLayout(stdout);
    } catch (e) {
      console.warn(`[ocr] PDF text layer unavailable for ${filePath}:`, e);
      return null;
    }
  }
}
