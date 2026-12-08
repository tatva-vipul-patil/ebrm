// npm run extract -- <bill.pdf|png|jpg> [more files...] [--json]
// Runs one or more bills through the same pipeline EBRM uses (runOcr) and prints the supplier, the overall grade
// and every field with its grade. Engine: Tesseract on this machine, or the PaddleOCR service when
// OCR_SERVICE_URL is set (OCR_SERVICE_AUTH=none for a local service). Needs `tesseract` and `pdftoppm` on PATH.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runOcr } from "../src/server/ocr/pipeline";

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".tif": "image/tiff", ".tiff": "image/tiff",
};

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const files = args.filter((a) => a !== "--json");
  if (files.length === 0) {
    console.error("usage: npm run extract -- <bill.pdf|png|jpg> [more files...] [--json]");
    process.exit(2);
  }
  let failed = 0;
  for (const file of files) {
    const mime = MIME[path.extname(file).toLowerCase()];
    if (!mime) { console.error(`${file}: unsupported file type`); failed++; continue; }
    const work = await mkdtemp(path.join(os.tmpdir(), "ebrm-ocr-"));
    try {
      const r = await runOcr(path.resolve(file), mime, work);
      if (asJson) {
        const { pages: _pages, ...rest } = r as Record<string, unknown>;
        console.log(JSON.stringify({ file, ...rest }, null, 2));
        continue;
      }
      console.log(`\n=== ${file}`);
      if (!r.ok) { console.log(`FAILED: ${r.reason} - ${r.message}`); failed++; continue; }
      console.log(`supplier: ${r.supplier ?? "unknown"}   grade: ${r.grade}   ${r.durationMs} ms`);
      for (const f of r.fields) {
        if (f.notApplicable) continue;
        const v = f.value === null ? "-" : String(f.value);
        console.log(`  ${f.grade}  ${f.key.padEnd(22)} ${v.padEnd(28)} conf ${Math.round(f.confidence)}`);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
