import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { ocrChildEnv } from "./engine";

const run = promisify(execFile);

/**
 * A4 width at 200 dpi: the width the quality gate and the page-length guard were calibrated at. Pages are measured
 * at this width (quality.ts) whatever width they are read at.
 */
export const TARGET_WIDTH = 1654;
/** A4 height at 300 dpi, at TARGET_WIDTH. Taller pages (long screenshots, strip scans) are rejected before OCR (see pipeline). */
export const MAX_PAGE_HEIGHT = 3508;
export const MAX_PDF_PAGES = 5;

/**
 * Widest page sent to OCR, default A4 at 300 dpi (2480 px). At 200 dpi (1654 px) small print is only a few pixels
 * high: Marathi vowel signs and table digits were lost. OCR_MAX_WIDTH=1654 restores the old size (faster).
 */
export function ocrMaxWidth(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.OCR_MAX_WIDTH);
  return Number.isFinite(v) && v >= TARGET_WIDTH && v <= 5000 ? Math.round(v) : 2480;
}

/** Resolution a PDF page is rendered at, default 300 dpi (OCR_DPI, 100-600). */
export function pdfDpi(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.OCR_DPI);
  return Number.isFinite(v) && v >= 100 && v <= 600 ? Math.round(v) : 300;
}

/** PNG writes in the page preparation: light compression (zlib level 1) is several times faster than the default 6
 *  and the files only travel to the local OCR service. */
const FAST_PNG = { compressionLevel: 1 } as const;

export type ContrastMode = "off" | "stretch" | "auto" | "clahe";
/** OCR_CONTRAST: off | stretch (levels only) | auto (default: levels, plus local contrast on faint or unevenly lit pages) | clahe (always both). */
export function contrastMode(env: Record<string, string | undefined> = process.env): ContrastMode {
  const v = env.OCR_CONTRAST?.trim().toLowerCase();
  return v === "off" || v === "stretch" || v === "clahe" ? v : "auto";
}

/** Print less than this much darker than the paper is faint (ink 2nd percentile vs paper median, 0-255). */
const FAINT_INK_CONTRAST = 110;
/** Paper (median grey) darker than this is a phone photo or a grey scan (shadow, coloured paper), not white paper. */
const DARK_PAPER = 170;

/**
 * Ink and paper grey of a page, from a 600 px copy: ink = 2nd percentile (the darkest text strokes, not one speck),
 * paper = median (most of a page is paper). A clean scan: ink ~20, paper ~250; a pale scan: ink ~140, paper ~220.
 */
async function inkAndPaper(page: Buffer): Promise<{ ink: number; paper: number }> {
  const { data } = await sharp(page).greyscale().resize({ width: 600, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  const hist = new Array<number>(256).fill(0);
  for (const v of data) hist[v]++;
  const at = (q: number) => { let n = 0; for (let v = 0; v < 256; v++) { n += hist[v]; if (n >= q * data.length) return v; } return 255; };
  return { ink: at(0.02), paper: at(0.5) };
}

/**
 * Contrast boost before OCR. Levels: the darkest 1% of pixels become black and the lightest 1% white, so faint grey
 * print turns dark on white paper (a clean scan is already full range and barely changes). Local contrast (CLAHE,
 * tiles of about 1/8 of the page, slope capped at 3 so paper texture is not turned into noise): for faint print and
 * uneven light (a shadow across a phone photo), where one global stretch cannot fix both halves of the page.
 * Returns the page and the steps applied.
 */
export async function boostContrast(page: Buffer, mode: ContrastMode = contrastMode()): Promise<{ page: Buffer; applied: string[] }> {
  if (mode === "off") return { page, applied: [] };
  const { ink, paper } = await inkAndPaper(page);
  if (paper - ink < 10) return { page, applied: [] };   // blank (or one flat colour): nothing to boost
  const meta = await sharp(page).metadata();
  let img = sharp(page).normalise({ lower: 1, upper: 99 });
  const applied = ["levels"];
  if (mode === "clahe" || (mode === "auto" && (paper - ink < FAINT_INK_CONTRAST || paper < DARK_PAPER))) {
    const tile = Math.max(16, Math.round(Math.min(meta.width ?? 800, meta.height ?? 800) / 8));
    img = img.clahe({ width: tile, height: tile, maxSlope: 3 });
    applied.push("local");
  }
  return { page: await img.png(FAST_PNG).toBuffer(), applied };
}

/**
 * OCR input normalisation: EXIF auto-rotate, greyscale, deskew, contrast boost, width capped at ocrMaxWidth().
 * Returns the output size, and `guardHeight`: the page's height at TARGET_WIDTH, for the page-length guard.
 * (A 3x3 median denoise was tried and lowered Tesseract accuracy on the samples: it thins strokes.)
 */
export async function normalizeImage(input: string | Buffer, outPath: string)
  : Promise<{ width: number; height: number; guardHeight: number; skewDeg: number; contrast: string[] }> {
  const upright = await sharp(input, { failOn: "error" }).rotate().greyscale().png(FAST_PNG).toBuffer();
  const skewDeg = process.env.OCR_DESKEW === "0" ? 0 : await estimateSkewDeg(upright);
  let page = upright;
  // A tilted scan puts one table row's label and value at different heights, so values are read from the row
  // above or below. Straighten the page first (white corners where the rotation uncovers them).
  if (skewDeg !== 0) page = await sharp(page).rotate(-skewDeg, { background: "#ffffff" }).png(FAST_PNG).toBuffer();
  const boosted = await boostContrast(page);
  const info = await sharp(boosted.page).resize({ width: ocrMaxWidth(), withoutEnlargement: true }).png(FAST_PNG).toFile(outPath);
  const guardHeight = info.width > TARGET_WIDTH ? Math.round((info.height * TARGET_WIDTH) / info.width) : info.height;
  return { width: info.width, height: info.height, guardHeight, skewDeg, contrast: boosted.applied };
}

/** Skews below this are left alone (rows still group); above MAX_SKEW it is not a tilted scan (sideways page, art). */
const MIN_SKEW = 0.3;
const MAX_SKEW = 8;

/**
 * Tilt of the text lines in degrees (positive = lines run down to the right), 0 when the page is straight or the
 * angle is unclear. Projection profile: shear the dark pixels by each candidate angle and keep the angle whose row
 * histogram is sharpest (text lines fall into the fewest rows). Coarse 0.5 degree steps, then 0.1 around the best.
 */
export async function estimateSkewDeg(input: Buffer): Promise<number> {
  const { data, info } = await sharp(input).greyscale().resize({ width: 1000, withoutEnlargement: true })
    .raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const xs: number[] = [], ys: number[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) if (data[y * W + x] < 128) { xs.push(x); ys.push(y); }
  }
  // blank page, or a dark photo where everything is "ink": nothing to measure
  if (xs.length < 500 || xs.length > 0.5 * W * H) return 0;
  const step = Math.max(1, Math.floor(xs.length / 150_000));
  const off = W * Math.tan((MAX_SKEW * Math.PI) / 180) + 2;
  const hist = new Float64Array(Math.ceil(H + 2 * off) + 2);
  const score = (deg: number) => {
    hist.fill(0);
    const t = Math.tan((deg * Math.PI) / 180);
    for (let i = 0; i < xs.length; i += step) hist[Math.round(ys[i] - xs[i] * t + off)]++;
    let s = 0;
    for (const h of hist) s += h * h;
    return s;
  };
  let best = 0, bestScore = score(0);
  const flat = bestScore;
  for (let d = -MAX_SKEW; d <= MAX_SKEW + 1e-9; d += 0.5) {
    const s = score(d);
    if (s > bestScore) { best = d; bestScore = s; }
  }
  for (let d = best - 0.5; d <= best + 0.5 + 1e-9; d += 0.1) {
    const s = score(d);
    if (s > bestScore) { best = d; bestScore = s; }
  }
  best = Math.round(best * 10) / 10;
  // only a clear tilt: a straight page scores within a few percent at small angles
  if (Math.abs(best) < MIN_SKEW || Math.abs(best) > MAX_SKEW || bestScore < 1.05 * flat) return 0;
  return best;
}

export interface RasterResult {
  pages: string[];
  /** Size of page 1. */
  width: number;
  height: number;
  /** Tallest page measured at TARGET_WIDTH, for the page-length guard (MAX_PAGE_HEIGHT). */
  maxHeight: number;
}

/**
 * Turns an uploaded file into normalised greyscale PNG pages in a fresh, uniquely named directory under
 * `outDir` (so pages from an earlier run can never be picked up). PDF: `pdftoppm -r <pdfDpi()> -gray -tiff` (first
 * 5 pages). Images (PNG/JPG/TIFF): first frame via sharp.
 */
export async function rasterize(filePath: string, mime: string, outDir: string): Promise<RasterResult> {
  await mkdir(outDir, { recursive: true });
  const dir = await mkdtemp(path.join(path.resolve(outDir), "raster-"));
  const input = path.resolve(filePath);
  const pages: string[] = [];
  const sizes: { width: number; height: number; guardHeight: number }[] = [];
  if (mime === "application/pdf") {
    await run(process.env.PDFTOPPM_CMD || "pdftoppm", ["-r", String(pdfDpi()), "-gray", "-tiff", "-f", "1", "-l", String(MAX_PDF_PAGES), input, path.join(dir, "pdf")], { timeout: 120_000, env: ocrChildEnv() });
    // Grey TIFF, not PNG: pdftoppm's PNG encoding took 13 s for a 2-page scan at 300 dpi, TIFF 0.6 s (same pixels;
    // the page is turned grey right after anyway).
    const raw = (await readdir(dir)).filter((f) => /^pdf-\d+\.tif$/.test(f)).sort((a, b) => pageNo(a) - pageNo(b));
    if (raw.length === 0) throw new Error("PDF has no pages");
    for (const [i, f] of raw.entries()) {
      const out = path.join(dir, `page-${i + 1}.png`);
      sizes.push(await normalizeImage(path.join(dir, f), out));
      pages.push(out);
    }
  } else {
    const out = path.join(dir, "page-1.png");
    sizes.push(await normalizeImage(input, out));
    pages.push(out);
  }
  return { pages, width: sizes[0].width, height: sizes[0].height, maxHeight: Math.max(...sizes.map((s) => s.guardHeight)) };
}

function pageNo(f: string): number {
  return Number(/-(\d+)\.tif$/.exec(f)![1]);
}
