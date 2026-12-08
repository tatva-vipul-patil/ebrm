// npx tsx scripts/eval-required.ts [folder=ui-data/uploads] [--force-ocr]
// Runs every bill in the folder through runOcr and reports which COMPULSORY fields came out empty, per bill and in
// total. OCR words are cached per file in ui-data/ocr-cache/, so a re-run after a label or rule change takes seconds.
// Needs the PaddleOCR service (OCR_SERVICE_URL, or one running on 127.0.0.1:8090) for scanned bills.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const DIR = path.resolve(ROOT, args.find((a) => !a.startsWith("--")) ?? "ui-data/uploads");
const FORCE_OCR = args.includes("--force-ocr");
const CACHE = path.join(ROOT, "ui-data", "ocr-cache");
const MIME: Record<string, string> = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".tif": "image/tiff", ".tiff": "image/tiff" };

/** The fields every bill must give (owner, 8 Dec 2026). */
export const COMPULSORY = ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "kwh", "currentBillAmount", "netPayable"] as const;

async function main() {
  process.env.OCR_SERVICE_URL ??= "http://127.0.0.1:8090";
  process.env.OCR_SERVICE_AUTH ??= "none";
  const { runOcr } = await import("../src/server/ocr/pipeline");
  const { configuredEngine } = await import("../src/server/ocr/engine");
  const { extractPdfText } = await import("../src/server/ocr/pdf-text");
  type Word = import("../src/domain/ocr/tsv").OcrWord;
  const engine = configuredEngine();
  await mkdir(CACHE, { recursive: true });

  // One bill per distinct original name (uploads are saved as "<timestamp>_<name>").
  const files = new Map<string, string>();
  for (const f of (await readdir(DIR)).sort()) {
    if (!MIME[path.extname(f).toLowerCase()]) continue;
    files.set(f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z_/, ""), f);
  }
  const missingCount: Record<string, number> = Object.fromEntries(COMPULSORY.map((k) => [k, 0]));
  const rows: string[] = [];
  let n = 0, allOk = 0;
  for (const [name, f] of files) {
    const cacheFile = path.join(CACHE, `${name}${FORCE_OCR ? ".ocr" : ""}.json`);
    const cache: Record<string, Word[]> = existsSync(cacheFile) ? JSON.parse(await readFile(cacheFile, "utf8")) : {};
    const caching = {
      name: engine.name, version: () => engine.version(),
      async recognize(png: string, page: number, file?: Parameters<typeof engine.recognize>[2]) {
        if (cache[page]) { if (file && page === 1) file.lang = cache[page].some((w) => /[ऀ-ॿ]/.test(w.text)) ? "mixed" : "en"; return cache[page]; }
        const w = await engine.recognize(png, page, file);
        cache[page] = w;
        return w;
      },
    };
    const work = await mkdtemp(path.join(os.tmpdir(), "ebrm-eval-"));
    try {
      const r = await runOcr(path.join(DIR, f), MIME[path.extname(f).toLowerCase()], work, {
        engine: caching, vlm: null, vlmConfig: null,
        extractPdfText: FORCE_OCR ? async () => null : extractPdfText,
      });
      await writeFile(cacheFile, JSON.stringify(cache));
      n++;
      if (!r.ok) { rows.push(`FAIL  ${name}: ${r.reason}`); COMPULSORY.forEach((k) => missingCount[k]++); continue; }
      const missing = COMPULSORY.filter((k) => r.fields.find((x) => x.key === k)?.value == null);
      missing.forEach((k) => missingCount[k]++);
      if (!missing.length) allOk++;
      rows.push(`${missing.length ? "MISS" : "ok  "}  ${(r.supplier ?? "?").padEnd(6)} ${name}${missing.length ? "  ->  " + missing.join(", ") : ""}`);
    } catch (e) {
      rows.push(`ERR   ${name}: ${(e as Error).message}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    console.log(rows.at(-1));
  }
  console.log(`\n${allOk} of ${n} bills have every compulsory field.\nEmpty per field:`);
  for (const k of COMPULSORY) console.log(`  ${k.padEnd(18)} ${missingCount[k]} / ${n}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
