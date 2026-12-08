import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { parseTsv, type OcrWord } from "@/domain/ocr/tsv";
import { paddleConfig, paddleEngine } from "./paddle";

const run = promisify(execFile);

/**
 * Shared by the pages of one file, in page order. An engine may record what page 1 taught it (the PaddleOCR
 * service records the page's language) and use it for the next pages.
 */
export interface OcrFileContext {
  /** Page 1's language. Only "en" (no Marathi at all) lets the next pages skip the Marathi read. */
  lang?: "mr" | "en" | "mixed";
  /** The caller already knows the file is English (e.g. chosen on the test page): page 1 skips the Marathi read too. */
  hint?: "en";
  /** Model setup chosen on the test page (ui/). Unset = the OCR service's production setup. */
  models?: OcrModelOptions;
  /** When set, the PaddleOCR engine appends each page's timings and resource use here (benchmark view). */
  stats?: OcrPageStats[];
}

/** Mirrors ocr-service/models.py ModelOptions. Every key optional: unset = production value. */
export interface OcrModelOptions {
  det?: "mobile" | "server";
  rec?: "mobile" | "server";
  doc_orientation?: boolean;
  unwarping?: boolean;
  textline_orientation?: boolean;
  /** "" or unset = no table model. */
  table?: string;
  device?: "cpu" | "gpu";
}

export interface OcrPageStats {
  page: number;
  lang: "mr" | "en" | "mixed";
  engine: string;
  /** Time inside the service for this page (OCR + table). */
  serviceSeconds: number;
  /** Wall time seen by the app, network and queueing included. */
  roundTripMs: number;
  /** As reported by the service: models used, CPU/RAM/GPU figures, model load time, table. */
  models?: Record<string, unknown>;
  resources?: Record<string, unknown>;
  table?: { html: string; cells: number; score: number | null; seconds: number };
}

export interface OcrEngine {
  name: string;
  version(): Promise<string>;
  recognize(pngPath: string, page: number, file?: OcrFileContext): Promise<OcrWord[]>;
}

const cmd = () => process.env.TESSERACT_CMD || "tesseract";

/**
 * Environment for OCR child processes (tesseract, pdftoppm): only what they need — never the app's
 * secrets (SESSION_SECRET, DEMO_PASSWORD, ...). Tesseract's OpenMP threads oversubscribe small
 * (2 vCPU) hosts and jobs run two at a time anyway, so default to one thread per process.
 */
export function ocrChildEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT ?? "1",
    LANG: process.env.LANG ?? "C.UTF-8",
  };
  if (process.env.TESSDATA_PREFIX) env.TESSDATA_PREFIX = process.env.TESSDATA_PREFIX;
  // Windows executables need SystemRoot to start (dev hosts only).
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env as NodeJS.ProcessEnv; // NODE_ENV deliberately not passed
}

/** Self-hosted Tesseract (tesseract-ocr in the app image). No network calls. */
export const tesseractEngine: OcrEngine = {
  name: "tesseract",
  async version() {
    const { stdout, stderr } = await run(cmd(), ["--version"], { timeout: 10_000, env: ocrChildEnv() });
    return (stdout || stderr).split(/\r?\n/)[0].trim();
  },
  async recognize(pngPath, page) {
    const { stdout } = await run(cmd(), [path.resolve(pngPath), "stdout", "--psm", "6", "-l", "eng", "tsv"], {
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
      env: ocrChildEnv(),
    });
    return parseTsv(stdout, page);
  },
};

/**
 * `primary` per page, `fallback` for any page where it fails (service down, timeout, bad response). The log
 * line names the error class and message only; engine errors never carry bill content.
 */
export function withFallback(primary: OcrEngine, fallback: OcrEngine): OcrEngine {
  return {
    name: `${primary.name}+${fallback.name}`,
    async version() {
      const [p, f] = await Promise.allSettled([primary.version(), fallback.version()]);
      const v = (r: PromiseSettledResult<string>, e: OcrEngine) => (r.status === "fulfilled" ? r.value : `${e.name} unavailable`);
      return `${v(p, primary)}; fallback ${v(f, fallback)}`;
    },
    async recognize(pngPath, page, file) {
      try {
        return await primary.recognize(pngPath, page, file);
      } catch (e) {
        const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        console.warn(`[ocr] ${primary.name} failed on page ${page} (${why}); using ${fallback.name} for this page`);
        return fallback.recognize(pngPath, page);
      }
    },
  };
}

/** PaddleOCR service with Tesseract fallback when OCR_SERVICE_URL is set; Tesseract alone otherwise. */
export function configuredEngine(env: Record<string, string | undefined> = process.env): OcrEngine {
  const cfg = paddleConfig(env);
  return cfg ? withFallback(paddleEngine(cfg), tesseractEngine) : tesseractEngine;
}
