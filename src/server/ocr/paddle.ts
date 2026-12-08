import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { OcrWord } from "@/domain/ocr/tsv";
import type { OcrEngine, OcrModelOptions } from "./engine";

/**
 * Client for the PaddleOCR service (ocr-service/, the "ocr" container next to the app): POST one page PNG, get
 * PP-OCRv5 text lines back. The service picks Marathi or English recognition per page. Configured by env:
 *   OCR_SERVICE_URL         service base URL; unset = this engine is not used (Tesseract only)
 *   OCR_SERVICE_TIMEOUT_MS  per page, default 120000
 *   OCR_SERVICE_PARALLEL    pages in flight at once, default 1; set it to the service's OCR_WORKERS
 * Pages 2+ of a file whose page 1 read as English are sent with X-OCR-Lang: en, so the service skips its
 * Devanagari read. A Marathi page 1 changes nothing: Marathi pages are already read once.
 */

const serviceLine = z.object({
  text: z.string(),
  conf: z.number(),
  box: z.tuple([z.number(), z.number(), z.number(), z.number()]),
});
export type ServiceLine = z.infer<typeof serviceLine>;
const serviceResponse = z.object({
  // "mixed": mainly English with Marathi lines (the service merges both recognisers' readings line by line).
  lang: z.enum(["mr", "en", "mixed"]),
  engine: z.string(),
  seconds: z.number(),
  lines: z.array(serviceLine),
  // Benchmark extras (newer service versions); absent from older ones.
  models: z.record(z.string(), z.unknown()).optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
  table: z.object({ html: z.string(), cells: z.number(), score: z.number().nullable(), seconds: z.number() }).optional(),
  // Page fix: degrees the page was turned (0/90/180/270), and the corrected page (base64 PNG) when it changed.
  rotation: z.number().optional(),
  page_image: z.string().optional(),
});

const MODEL_OPTION_KEYS = ["det", "rec", "doc_orientation", "unwarping", "textline_orientation", "table", "device"] as const;

/** Query string for the service's /ocr ("" for the production setup), e.g. "?det=server&unwarping=1". */
export function modelQuery(m: OcrModelOptions | undefined): string {
  if (!m) return "";
  const q = new URLSearchParams();
  for (const k of MODEL_OPTION_KEYS) {
    const v = m[k];
    if (v === undefined || v === "") continue;
    q.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));  // "0" turns off a sub-model that is on by default
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Two boxes share a row when their vertical centres are within this share of the smaller box height. */
const ROW_TOLERANCE = 0.5;

/**
 * Service lines -> words in Tesseract's shape. PP-OCR detects each text run as its own box, so a label and its
 * value ("देयक दिनांक" | "06-09-2026") arrive as separate lines. The extractor reads values from the same line
 * as the label, so boxes on the same row are first merged into one line (like Tesseract --psm 6 reads a row).
 * Each box is then split into words on whitespace; a word's x/w is proportional to its character span inside
 * the box, y/h are the box's. Confidence is scaled 0-1 -> 0-100 to match Tesseract's.
 */
export function serviceLinesToWords(lines: ServiceLine[], page: number): OcrWord[] {
  const boxes = lines
    .filter((l) => l.text.trim())
    // PP-OCR emits full-width punctuation ("：5.000", "：111-222-333*4"); the templates expect ASCII.
    .map((l) => ({ ...l, text: l.text.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) }))
    .map((l) => ({ ...l, cy: l.box[1] + l.box[3] / 2 }))
    .sort((a, b) => a.cy - b.cy);
  const rows: { cy: number; h: number; members: typeof boxes }[] = [];
  for (const b of boxes) {
    const row = rows.at(-1);
    if (row && Math.abs(b.cy - row.cy) <= ROW_TOLERANCE * Math.min(b.box[3], row.h)) {
      row.members.push(b);
      // Running means, so a long row does not drift with each box it takes in.
      row.cy += (b.cy - row.cy) / row.members.length;
      row.h += (b.box[3] - row.h) / row.members.length;
    } else {
      rows.push({ cy: b.cy, h: b.box[3], members: [b] });
    }
  }

  const words: OcrWord[] = [];
  rows.forEach((row, i) => {
    const lineKey = `${page}-p-${i}`;
    for (const { text, conf, box: [x, y, w, h] } of row.members) {
      const len = text.length;
      for (const m of text.matchAll(/\S+/g)) {
        const start = m.index;
        words.push({
          text: m[0],
          conf: Math.round(Math.min(1, Math.max(0, conf)) * 1000) / 10,
          page,
          x: Math.round(x + (w * start) / len),
          y,
          w: Math.max(1, Math.round((w * m[0].length) / len)),
          h,
          lineKey,
        });
      }
    }
  });
  return words;
}

interface PaddleConfig {
  url: string;
  timeoutMs: number;
  parallel: number;
}

/** Upper bound for OCR_SERVICE_PARALLEL: each service worker holds ~2 GB of models. */
const MAX_PARALLEL = 8;

export function paddleConfig(env: Record<string, string | undefined> = process.env): PaddleConfig | null {
  const url = env.OCR_SERVICE_URL?.trim().replace(/\/+$/, "");
  if (!url) return null;
  const timeoutMs = Number(env.OCR_SERVICE_TIMEOUT_MS);
  const parallel = Number(env.OCR_SERVICE_PARALLEL);
  return {
    url,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120_000,
    parallel: Number.isInteger(parallel) && parallel >= 1 ? Math.min(parallel, MAX_PARALLEL) : 1,
  };
}

/**
 * At most `limit` calls of the returned runner in flight, the rest wait in FIFO order. The service reads one page
 * per worker, so pages queue here rather than be refused there.
 */
export function limiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      // Hand the slot straight to the next waiter (active stays the same), or free it.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function paddleEngine(cfg: PaddleConfig): OcrEngine {
  const inTurn = limiter(cfg.parallel);
  return {
    name: "paddleocr",
    async version() {
      return "PaddleOCR PP-OCRv5 mobile (OCR service, Marathi/English per line)";
    },
    async recognize(pngPath, page, file) {
      const png = await readFile(pngPath);
      return inTurn(async () => {
        const t0 = Date.now();
        const headers: Record<string, string> = { "Content-Type": "image/png" };
        if (file?.hint === "en" || (page > 1 && file?.lang === "en")) headers["X-OCR-Lang"] = "en";
        const post = () => fetch(`${cfg.url}/ocr${modelQuery(file?.models)}`, {
          method: "POST",
          headers,
          body: new Uint8Array(png),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        // A dropped connection (TypeError "fetch failed", seen on a freshly started service's first page) is retried
        // once before the page falls back to Tesseract; a timeout or an HTTP error is not.
        let res = await post().catch(async (e: unknown) => {
          if (!(e instanceof TypeError)) throw e;
          await new Promise((r) => setTimeout(r, 1_000));
          return post();
        });
        // A 5xx (inference failed, worker restarting) is retried once too: falling back to Tesseract for one page
        // gives much weaker words, so the same bill read well on one upload and badly on the next.
        if (res.status >= 500) {
          console.warn(`[ocr] OCR service returned HTTP ${res.status} on page ${page}; retrying once`);
          await new Promise((r) => setTimeout(r, 1_000));
          res = await post();
        }
        // Status only: the body may echo request details, and logs never carry bill content.
        if (!res.ok) throw new Error(`OCR service returned HTTP ${res.status}`);
        const parsed = serviceResponse.safeParse(await res.json());
        if (!parsed.success) throw new Error("OCR service returned an unexpected response shape");
        const r = parsed.data;
        // The service turned or flattened the page: its boxes are in the corrected page's pixels, so the corrected
        // page replaces the raster page. Everything after OCR (the UI's page view, the VLM) then sees it upright.
        if (r.page_image) await writeFile(pngPath, Buffer.from(r.page_image, "base64"));
        if (file && page === 1) file.lang = r.lang;
        file?.stats?.push({
          page, lang: r.lang, engine: r.engine, serviceSeconds: r.seconds, roundTripMs: Date.now() - t0,
          ...(r.models ? { models: r.models } : {}), ...(r.stats ? { resources: r.stats } : {}), ...(r.table ? { table: r.table } : {}),
        });
        console.info(`[ocr] page ${page}: ${r.lang} via ${r.engine},${r.rotation ? ` turned ${r.rotation}°,` : ""} ${r.lines.length} lines, ${r.seconds}s in service, ${Date.now() - t0} ms total`);
        return serviceLinesToWords(r.lines, page);
      });
    },
  };
}
