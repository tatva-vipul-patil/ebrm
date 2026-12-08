/**
 * Consumer-number accuracy on bills whose file name IS the consumer number ("000090479661.pdf").
 * Reads each bill with the real pipeline (runOcr) and compares the extracted consumer number with the name.
 *
 *   npx tsx scripts/eval-consumer-no.ts [--dir <bills folder>] [--limit 30] [--supplier MSEDCL]
 *
 * Needs the OCR service running (npm run ui starts it on 8090; or set OCR_SERVICE_URL).
 * Writes a CSV of every bill to ui-data/eval/ and prints the failures.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".tif": "image/tiff", ".tiff": "image/tiff",
};

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** Minimal CSV reader for index.csv (quoted fields, no embedded newlines). */
function parseCsv(text: string): Record<string, string>[] {
  const rows = text.trim().split(/\r?\n/).map((l) => [...l.matchAll(/"((?:[^"]|"")*)"|([^,]+)|(?<=,|^)(?=,|$)/g)].map((m) => (m[1] ?? m[2] ?? "").replace(/""/g, '"')));
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

async function main() {
  const dir = path.resolve(arg("dir", path.join(ROOT, "..", "EBRM-scan-bills-2026-12-04")));
  const limit = Number(arg("limit", "30"));
  const supplier = arg("supplier", "");
  process.env.OCR_SERVICE_URL ||= "http://127.0.0.1:8090";

  // Imported after OCR_SERVICE_URL is set: the engine reads it at import.
  const { runOcr } = await import("../src/server/ocr/pipeline");
  const { stripLeadingZeros } = await import("../src/domain/ocr/extract");

  const index = parseCsv(await readFile(path.join(dir, "index.csv"), "utf8"));
  const bills = index
    .map((r) => ({ ...r, expected: path.parse(r.original_name).name }))
    .filter((r) => /^0*\d{8,12}$/.test(r.expected) && (!supplier || r.supplier === supplier) && existsSync(path.join(dir, r.zip_path)))
    .slice(0, limit);
  if (!bills.length) throw new Error(`no bills named by consumer number in ${dir}`);
  console.log(`${bills.length} bills, OCR service ${process.env.OCR_SERVICE_URL}\n`);

  const results: Record<string, unknown>[] = [];
  for (const [i, b] of bills.entries()) {
    const file = path.join(dir, b.zip_path);
    const work = await mkdtemp(path.join(os.tmpdir(), "ebrm-eval-"));
    const t0 = Date.now();
    try {
      const r = await runOcr(file, MIME[path.extname(file).toLowerCase()] ?? "application/pdf", work);
      const expected = stripLeadingZeros(b.expected);
      const f = r.ok ? r.fields.find((x) => x.key === "consumerNo") : undefined;
      const got = f?.value == null ? "" : String(f.value);
      const status = !r.ok ? `not read (${r.reason})` : got === expected ? "ok" : got ? "wrong" : "missing";
      results.push({ file: b.zip_path, supplier: r.ok ? r.supplier : b.supplier, expected, got, status,
        raw: f?.raw ?? "", grade: f?.grade ?? "", confidence: f?.confidence ?? "", labelFound: f?.labelFound ?? "", seconds: (Date.now() - t0) / 1000 });
      console.log(`${String(i + 1).padStart(3)}/${bills.length} ${status.padEnd(8)} ${expected.padEnd(13)} got ${got || "-"}  (${b.zip_path})`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  const count = (s: string) => results.filter((r) => r.status === s).length;
  const ok = count("ok");
  console.log(`\nconsumer number: ${ok}/${results.length} correct (${Math.round((100 * ok) / results.length)}%), ` +
    `${count("wrong")} wrong, ${count("missing")} missing, ${results.filter((r) => String(r.status).startsWith("not read")).length} not read`);

  const outDir = path.join(ROOT, "ui-data", "eval");
  await mkdir(outDir, { recursive: true });
  const out = path.join(outDir, `consumer-no-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
  const cols = Object.keys(results[0]);
  await writeFile(out, [cols.join(","), ...results.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n"), "utf8");
  console.log(`report: ${out}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
