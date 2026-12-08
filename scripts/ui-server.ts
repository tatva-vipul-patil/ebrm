// npm run ui            -> http://localhost:8095
// Local test page: upload any bill, see the page with the boxes of every field next to the extracted values,
// mark each value right/wrong and save the check. Uses the same runOcr() pipeline as EBRM.
//
// Engine: the PaddleOCR service when OCR_SERVICE_URL is set (OCR_SERVICE_AUTH=none for a local service),
// otherwise Tesseract. Settings can also be put in a .env file next to package.json.
// Checked bills are saved to ui-data/verified/*.json; uploads to ui-data/uploads/.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const UI = path.join(ROOT, "ui", "index.html");
const DATA = path.join(ROOT, "ui-data");
const UPLOADS = path.join(DATA, "uploads");
const VERIFIED = path.join(DATA, "verified");
const PORT = Number(process.env.UI_PORT || 8095);
const MAX_UPLOAD = 25 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".tif": "image/tiff", ".tiff": "image/tiff",
};

/** KEY=VALUE lines from .env (only keys not already set), before the pipeline reads process.env. */
function loadDotEnv() {
  const f = path.join(ROOT, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json") {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(data);
}

async function readBody(req: http.IncomingMessage, limit = MAX_UPLOAD): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw Object.assign(new Error(`file larger than ${limit / 1024 / 1024} MB`), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

const safeName = (s: string) => path.basename(s).replace(/[^\w.\-]+/g, "_").slice(0, 120) || "upload";

const OCR_DIR = path.join(ROOT, "ocr-service");
const OCR_PY = path.join(OCR_DIR, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const OCR_PORT = Number(process.env.UI_OCR_PORT || 8090);
const ocrState = { status: "off" as "off" | "starting" | "ready" | "failed", detail: "" };

/**
 * No OCR_SERVICE_URL configured but the service's venv exists (ocr-service/.venv): start the PaddleOCR service here,
 * so scanned PDFs and photos are read without any other setup. Resolves when its models are loaded.
 */
async function healthy(url: string): Promise<boolean> {
  try { return (await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
}

/**
 * OCR for scans, in this order: OCR_SERVICE_URL from the environment / .env; a PaddleOCR service already running on
 * port 8090 (e.g. `docker run -p 8090:8080 ebrm-ocr:local`); else start ocr-service/ from its .venv.
 */
async function startLocalOcrService(): Promise<Promise<void> | null> {
  if (process.env.OCR_SERVICE_URL) return null;
  const url = `http://127.0.0.1:${OCR_PORT}`;
  if (await healthy(url)) {
    process.env.OCR_SERVICE_URL = url;
    process.env.OCR_SERVICE_AUTH ??= "none";
    ocrState.status = "ready";
    ocrState.detail = `using the PaddleOCR service already running on port ${OCR_PORT}`;
    console.log(`[ui] ${ocrState.detail}`);
    return null;
  }
  if (!existsSync(OCR_PY) || !existsSync(path.join(OCR_DIR, ".venv", process.platform === "win32" ? "Lib/site-packages/uvicorn" : ""))) {
    return null;
  }
  process.env.OCR_SERVICE_URL = url;
  process.env.OCR_SERVICE_AUTH ??= "none";
  ocrState.status = "starting";
  ocrState.detail = "loading PaddleOCR models (first start downloads them, about 1 minute)";
  const child = spawn(OCR_PY, ["-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", String(OCR_PORT)], {
    cwd: OCR_DIR,
    env: { ...process.env, PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: "True", OCR_WORKERS: "1",
      ...(process.platform === "win32" ? { OCR_MKLDNN: process.env.OCR_MKLDNN ?? "0" } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = (b: Buffer) => process.stdout.write(b.toString().replace(/^/gm, "[ocr-service] "));
  child.stdout.on("data", log);
  child.stderr.on("data", log);
  child.on("exit", (code) => {
    if (ocrState.status !== "ready") { ocrState.status = "failed"; ocrState.detail = `OCR service exited (code ${code}); see the log above`; }
    else { ocrState.status = "failed"; ocrState.detail = `OCR service stopped (code ${code})`; }
  });
  process.on("exit", () => child.kill());
  process.on("SIGINT", () => { child.kill(); process.exit(0); });
  return (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 10 * 60_000 && ocrState.status === "starting") {
      try {
        const r = await fetch(`${process.env.OCR_SERVICE_URL}/healthz`);
        if (r.ok) { ocrState.status = "ready"; ocrState.detail = "PaddleOCR service ready"; console.log("[ui] PaddleOCR service ready"); return; }
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (ocrState.status === "starting") { ocrState.status = "failed"; ocrState.detail = "OCR service did not start within 10 minutes"; }
  })();
}

async function main() {
  loadDotEnv();
  const ocrReady = await startLocalOcrService();
  // imported after .env is loaded: the pipeline reads OCR_SERVICE_URL etc. when it is imported
  const { runOcr } = await import("../src/server/ocr/pipeline");
  const { configuredEngine } = await import("../src/server/ocr/engine");
  const { extractPdfText } = await import("../src/server/ocr/pdf-text");
  type Word = import("../src/domain/ocr/tsv").OcrWord;
  type ModelOptions = import("../src/server/ocr/engine").OcrModelOptions;
  type PageStats = import("../src/server/ocr/engine").OcrPageStats;
  const engine = configuredEngine();

  /** Model setup from /api/extract's query (?det=server&unwarping=1&device=gpu ...). None set = production setup.
   *  Values are only shape-checked here; the OCR service validates them and answers 400 when one is unknown. */
  function modelOptionsFrom(q: URLSearchParams): ModelOptions | undefined {
    const pick = <T extends string>(k: string, allowed: readonly T[]) => {
      const v = q.get(k);
      return v && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
    };
    const flag = (k: string) => (q.get(k) === "1" ? true : q.get(k) === "0" ? false : undefined);
    const table = q.get("table")?.trim();
    const m: ModelOptions = {
      det: pick("det", ["mobile", "server"] as const),
      rec: pick("rec", ["mobile", "server"] as const),
      device: pick("device", ["cpu", "gpu"] as const),
      doc_orientation: flag("doc_orientation"),
      unwarping: flag("unwarping"),
      textline_orientation: flag("textline_orientation"),
      table: table && /^[\w-]{1,40}$/.test(table) ? table : undefined,
    };
    const set = Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as ModelOptions;
    return Object.keys(set).length ? set : undefined;
  }
  await mkdir(UPLOADS, { recursive: true });
  await mkdir(VERIFIED, { recursive: true });

  // Bills read at the same time: the page reads the next queued bill while you check the current one. Match it to
  // the OCR service's OCR_WORKERS (default 2 here); more only queues inside the service.
  const { limiter } = await import("../src/server/ocr/paddle");
  const inTurn = limiter(Math.max(1, Number(process.env.UI_PARALLEL || 2)));

  /** `forceOcr`: ignore a PDF's text layer and OCR every page. Many digital bills draw their Marathi as shapes with no
   *  text behind them (the text layer holds only the English), so only OCR reads the Marathi. */
  async function extract(name: string, body: Buffer, lang: string | null, models?: ModelOptions, forceOcr = false) {
    const ext = path.extname(name).toLowerCase();
    const mime = MIME[ext];
    if (!mime) throw Object.assign(new Error(`unsupported file type '${ext}' (PDF, PNG, JPG, TIFF)`), { status: 400 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const saved = path.join(UPLOADS, `${stamp}_${safeName(name)}`);
    await writeFile(saved, body);

    // record every word the pipeline saw, so the page can show what was read
    const ocrWords: Word[] = [];
    let textWords: Word[] = [];
    // Per-page timings and CPU/RAM/GPU figures from the OCR service, for the Benchmark tab.
    const pageStats: PageStats[] = [];
    const recording = {
      name: engine.name,
      version: () => engine.version(),
      async recognize(png: string, page: number, file?: Parameters<typeof engine.recognize>[2]) {
        // "English" chosen on the page: every page skips the Marathi read (about half of page 1's time).
        if (lang === "en" && file) file.hint = "en";
        if (file) {
          if (models) file.models = models;
          file.stats = pageStats;
        }
        const w = await engine.recognize(png, page, file);
        ocrWords.push(...w);
        return w;
      },
    };
    const work = await mkdtemp(path.join(os.tmpdir(), "ebrm-ui-"));
    try {
      const t0 = Date.now();
      const r = await runOcr(saved, mime, work, {
        engine: recording,
        extractPdfText: async (f: string) => {
          if (forceOcr) return null;
          const layer = await extractPdfText(f);
          textWords = layer?.words ?? [];
          return layer;
        },
      });
      const base = { file: name, saved: path.basename(saved), engine: engine.name, ms: Date.now() - t0,
        benchmark: { models: models ?? null, pages: pageStats } };
      if (!r.ok) {
        // The pipeline hides engine errors from users; on this test page say plainly when no OCR engine can run.
        const engineDown = r.reason === "ocr_failed" && await engine.version().then(() => false, () => true);
        const local = ocrState.status === "failed" ? ` Local OCR service: ${ocrState.detail}.` : "";
        const hint = engineDown
          ? `No OCR engine available.${local} Set up the PaddleOCR service once (see ui/README.md), or install Tesseract. ` +
            "Only PDFs with a text layer can be read until then."
          : undefined;
        return { ...base, ok: false, reason: r.reason, message: r.message, ...(hint ? { hint } : {}) };
      }
      const pageImages = await Promise.all(r.pages.map(async (p) => `data:image/png;base64,${(await readFile(p)).toString("base64")}`));
      const slim = (ws: Word[]) => ws.map((w) => ({ text: w.text, conf: w.conf, page: w.page, x: w.x, y: w.y, w: w.w, h: w.h, line: w.lineKey }));
      // A digital PDF is read from its text layer; when that read is weak the pages are OCR'd too and the better
      // reading wins. Both word sets are returned so the page can show what each one saw.
      const source = textWords.length && ocrWords.length ? "text layer, then OCR (weak text layer)"
        : textWords.length ? "PDF text layer (no OCR)" : "OCR";
      // Which engine read each OCR'd page: PaddleOCR line keys are "<page>-p-<n>"; anything else is the Tesseract fallback.
      const pageEngines = [...new Set(ocrWords.map((w) => w.page))].sort((a, b) => a - b).map((p) => {
        const paddle = ocrWords.some((w) => w.page === p && /^\d+-p-\d+$/.test(w.lineKey));
        return { page: p, engine: paddle ? "paddleocr" : "tesseract" };
      });
      const { pages: _p, ...rest } = r;
      return { ...base, ...rest, source, pageEngines, pageImages, words: { text: slim(textWords), ocr: slim(ocrWords) } };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------- model comparison (mobile vs server models)
  const COMPULSORY = ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "kwh", "currentBillAmount", "netPayable"];
  /** Words compared with the PDF text: lower-case letters and digits only, and only words with a Latin letter or a
   *  digit (the text layer of these bills carries no Marathi, so Marathi OCR words have nothing to match). */
  const tokens = (ws: { text: string }[]) => ws.map((w) => w.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")).filter((t) => /[a-z0-9]/.test(t));
  const counts = (ts: string[]) => { const m = new Map<string, number>(); for (const t of ts) m.set(t, (m.get(t) ?? 0) + 1); return m; };
  const sameValue = (a: unknown, b: unknown) => typeof a === "number" && typeof b === "number"
    ? Math.abs(a - b) < 0.005 : String(a).replace(/\s+/g, "").toLowerCase() === String(b).replace(/\s+/g, "").toLowerCase();

  /**
   * Reads one bill with each model setup (OCR only, the PDF text ignored) and scores them. A digital PDF's own text
   * is exact, so there it is the answer key: words read correctly (share of the PDF's words the OCR also read) and
   * fields correct (fields read from the PDF text at grade A/B that the OCR read the same). A scan has no answer key:
   * fields found, compulsory fields found, grade A, mean confidence, time.
   */
  async function compare(name: string, body: Buffer, device: "cpu" | "gpu") {
    const ext = path.extname(name).toLowerCase();
    const mime = MIME[ext];
    if (!mime) throw Object.assign(new Error(`unsupported file type '${ext}' (PDF, PNG, JPG, TIFF)`), { status: 400 });
    const work = await mkdtemp(path.join(os.tmpdir(), "ebrm-cmp-"));
    const saved = path.join(work, `bill${ext}`);
    await writeFile(saved, body);
    try {
      // Answer key: the bill read from its PDF text alone (no OCR). Only when the text layer is usable.
      let ref: { words: Word[]; fields: { key: string; value: unknown; grade: string }[] } | null = null;
      if (mime === "application/pdf") {
        const layer = await extractPdfText(saved);
        if (layer && layer.words.length > 50) {
          const noOcr = { name: "none", version: async () => "none", recognize: async (): Promise<Word[]> => { throw new Error("text layer only"); } };
          const r = await runOcr(saved, mime, path.join(work, "ref"), { engine: noOcr, vlm: null, vlmConfig: null, extractPdfText: async () => layer });
          if (r.ok) ref = { words: layer.words, fields: r.fields.filter((f) => f.value !== null && (f.grade === "A" || f.grade === "B")) };
        }
      }
      const refCounts = ref ? counts(tokens(ref.words)) : null;
      const refTotal = ref ? tokens(ref.words).length : 0;
      const setups = [
        { id: "mobile", label: "Mobile (PP-OCRv5 mobile det + rec)", models: { det: "mobile", rec: "mobile", device } },
        { id: "server", label: "Server (PP-OCRv5 server det + rec)", models: { det: "server", rec: "server", device } },
      ] as const;
      const results = [];
      for (const s of setups) {
        const words: Word[] = [];
        const rec = {
          name: engine.name, version: () => engine.version(),
          async recognize(png: string, page: number, file?: Parameters<typeof engine.recognize>[2]) {
            if (file) file.models = s.models as ModelOptions;
            const w = await engine.recognize(png, page, file);
            words.push(...w);
            return w;
          },
        };
        const t0 = Date.now();
        const r = await runOcr(saved, mime, path.join(work, s.id), { engine: rec, vlm: null, vlmConfig: null, extractPdfText: async () => null });
        const seconds = (Date.now() - t0) / 1000;
        if (!r.ok) { results.push({ id: s.id, label: s.label, ok: false, error: r.message, seconds }); continue; }
        const found = r.fields.filter((f) => f.value !== null && !f.notApplicable);
        const fieldVal = (k: string) => r.fields.find((f) => f.key === k)?.value;
        let wordAccuracy: number | null = null, fieldsCorrect: number | null = null, fieldsChecked = 0;
        const wrongFields: { key: string; expected: unknown; read: unknown }[] = [];
        if (ref && refCounts) {
          const got = counts(tokens(words));
          let matched = 0;
          for (const [t, n] of refCounts) matched += Math.min(n, got.get(t) ?? 0);
          wordAccuracy = refTotal ? matched / refTotal : null;
          let ok = 0;
          for (const f of ref.fields) {
            fieldsChecked++;
            if (sameValue(f.value, fieldVal(f.key))) ok++; else wrongFields.push({ key: f.key, expected: f.value, read: fieldVal(f.key) ?? null });
          }
          fieldsCorrect = fieldsChecked ? ok / fieldsChecked : null;
        }
        results.push({
          id: s.id, label: s.label, ok: true, seconds,
          words: words.length,
          marathiWords: words.filter((w) => /[ऀ-ॿ]/.test(w.text)).length,
          meanConf: words.length ? words.reduce((a, w) => a + w.conf, 0) / words.length : 0,
          fieldsFound: found.length, gradeA: found.filter((f) => f.grade === "A").length,
          compulsoryFound: COMPULSORY.filter((k) => fieldVal(k) != null).length,
          compulsoryMissing: COMPULSORY.filter((k) => fieldVal(k) == null),
          wordAccuracy, fieldsCorrect, fieldsChecked, wrongFields,
          values: Object.fromEntries(r.fields.map((f) => [f.key, f.value])),
        });
      }
      // Agreement between the two setups on the fields both read (useful on scans, where there is no answer key).
      const [a, b] = results as { ok: boolean; values?: Record<string, unknown> }[];
      let agreement: number | null = null;
      if (a?.ok && b?.ok && a.values && b.values) {
        const both = Object.keys(a.values).filter((k) => a.values![k] != null && b.values![k] != null);
        agreement = both.length ? both.filter((k) => sameValue(a.values![k], b.values![k])).length / both.length : null;
      }
      return { file: name, device, answerKey: ref ? "PDF text layer" : null, refWords: refTotal, refFields: ref?.fields.length ?? 0, results, agreement };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async function stats() {
    const files = (await readdir(VERIFIED)).filter((f) => f.endsWith(".json"));
    const perField: Record<string, Record<string, { ok: number; bad: number }>> = {};
    const bills: { file: string; supplier: string; ok: number; bad: number; at: string }[] = [];
    for (const f of files) {
      try {
        const v = JSON.parse(await readFile(path.join(VERIFIED, f), "utf8"));
        const sup = v.supplier || "unknown";
        let ok = 0, bad = 0;
        for (const [k, x] of Object.entries<{ verdict?: string }>(v.fields || {})) {
          if (x.verdict !== "ok" && x.verdict !== "bad") continue;
          const s = ((perField[sup] ??= {})[k] ??= { ok: 0, bad: 0 });
          if (x.verdict === "ok") { s.ok++; ok++; } else { s.bad++; bad++; }
        }
        bills.push({ file: v.file, supplier: sup, ok, bad, at: v.savedAt });
      } catch { /* skip broken file */ }
    }
    return { bills, perField };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return send(res, 200, await readFile(UI), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/api/info") {
        return send(res, 200, { engine: engine.name, version: await engine.version().catch((e) => `unavailable: ${e.message}`),
          ocrService: process.env.OCR_SERVICE_URL || null, local: ocrState });
      }
      if (req.method === "POST" && url.pathname === "/api/extract") {
        const name = url.searchParams.get("name") || "upload.pdf";
        const body = await readBody(req);
        if (!body.length) return send(res, 400, { error: "empty file" });
        if (ocrReady && ocrState.status === "starting") await ocrReady;     // models still loading: wait, then read
        const lang = url.searchParams.get("lang") === "en" ? "en" : null;
        const forceOcr = url.searchParams.get("ocr") === "1";
        return send(res, 200, await inTurn(() => extract(name, body, lang, modelOptionsFrom(url.searchParams), forceOcr)));
      }
      if (req.method === "POST" && url.pathname === "/api/compare") {
        const name = url.searchParams.get("name") || "upload.pdf";
        const body = await readBody(req);
        if (!body.length) return send(res, 400, { error: "empty file" });
        if (ocrReady && ocrState.status === "starting") await ocrReady;
        const device = url.searchParams.get("device") === "cpu" ? "cpu" : "gpu";
        return send(res, 200, await inTurn(() => compare(name, body, device)));
      }
      if (req.method === "GET" && url.pathname === "/api/models") {
        // The OCR service's model registry (pickers on the page). 503 when no service is configured or reachable.
        const svc = process.env.OCR_SERVICE_URL?.trim().replace(/\/+$/, "");
        if (!svc) return send(res, 503, { error: "OCR_SERVICE_URL is not set" });
        try {
          const r = await fetch(`${svc}/models`, { signal: AbortSignal.timeout(10_000) });
          return send(res, r.ok ? 200 : 502, r.ok ? await r.json() : { error: `OCR service HTTP ${r.status}` });
        } catch (e) {
          return send(res, 503, { error: `OCR service not reachable: ${(e as Error).message}` });
        }
      }
      if (req.method === "POST" && url.pathname === "/api/verify") {
        const v = JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString("utf8"));
        v.savedAt = new Date().toISOString();
        const out = path.join(VERIFIED, `${v.savedAt.replace(/[:.]/g, "-")}_${safeName(v.file || "bill")}.json`);
        await writeFile(out, JSON.stringify(v, null, 2));
        return send(res, 200, { saved: path.relative(ROOT, out) });
      }
      if (req.method === "GET" && url.pathname === "/api/stats") return send(res, 200, await stats());
      send(res, 404, { error: "not found" });
    } catch (e) {
      const err = e as Error & { status?: number };
      console.error("[ui]", err);
      send(res, err.status || 500, { error: err.message });
    }
  });
  server.on("error", async (e: NodeJS.ErrnoException) => {
    if (e.code !== "EADDRINUSE") throw e;
    // Port taken: the page is probably already running (another terminal). Say so instead of a stack trace.
    const ours = await fetch(`http://127.0.0.1:${PORT}/api/info`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
    console.error(ours
      ? `\nThe bill check page is already running: open http://localhost:${PORT}\n` +
        "(To restart it, stop the other one first: Ctrl+C in its terminal.)"
      : `\nPort ${PORT} is used by another program. Start on another port:  $env:UI_PORT=8096; npm run ui   (PowerShell)`);
    process.exit(ours ? 0 : 1);
  });
  server.listen(PORT, () => {
    console.log(`EBRM OCR test page: http://localhost:${PORT}`);
    console.log(`engine: ${engine.name}${process.env.OCR_SERVICE_URL ? ` (${process.env.OCR_SERVICE_URL})` : ""}` +
      (ocrState.status === "starting" ? " - starting the local PaddleOCR service ..." : ""));
    if (!process.env.OCR_SERVICE_URL) console.log("No OCR engine for scans: see ui/README.md to set up the PaddleOCR service.");
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
