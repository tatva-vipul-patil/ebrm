// OCR integration run against the real, self-hosted Tesseract. Runs inside the test image
// (npm run test:ocr): every sample PNG and PDF through runOcr, plus the Review Focus 1 edge cases
// (unknown layout, blurred scan, low resolution, blank page). Exits 1 on any failure.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import { register as registerCjs } from "tsx/cjs/api";

// The app's .ts files load as CommonJS (no "type": "module"); both hooks are needed for the "@/..." paths.
register();
registerCjs();
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { runOcr } = await import(path.join(appDir, "src/server/ocr/pipeline.ts"));
const { tesseractEngine } = await import(path.join(appDir, "src/server/ocr/engine.ts"));
const { SAMPLE_BILLS } = await import(path.join(appDir, "src/domain/sample-bills.ts"));
const sharp = (await import("sharp")).default;

const MAX_MS = 20_000;
const tmp = await mkdtemp(path.join(os.tmpdir(), "ocr-it-"));
const rows = [];
let failures = 0;

async function check(label, file, mime, expect) {
  const work = await mkdtemp(path.join(tmp, "job-"));
  const t0 = Date.now();
  let r, err = null;
  try {
    r = await runOcr(file, mime, work);
  } catch (e) {
    err = e;
  }
  const ms = Date.now() - t0;
  const problems = err ? [`threw: ${err.message}`] : expect(r, ms);
  if (problems.length) failures++;
  const counts = r?.ok ? ["A", "B", "C"].map((g) => r.fields.filter((f) => f.grade === g && !f.notApplicable).length).join("/") : "-";
  rows.push({
    case: label,
    ok: problems.length ? "FAIL" : "pass",
    supplier: r?.ok ? String(r.supplier) : "-",
    consumerNo: r?.ok ? String(r.values.consumerNo) : (r ? `${r.reason}` : "-"),
    grade: r?.ok ? r.grade : "-",
    "A/B/C": counts,
    ms,
    note: problems.join("; "),
  });
}

const billExpect = (spec) => (r, ms) => {
  const p = [];
  if (!r.ok) return [`not ok: ${r.reason}`];
  if (r.supplier !== spec.supplier) p.push(`supplier ${r.supplier} != ${spec.supplier}`);
  if (r.values.consumerNo !== spec.values.consumerNo) p.push(`consumerNo ${r.values.consumerNo} != ${spec.values.consumerNo}`);
  if (ms >= MAX_MS) p.push(`took ${ms} ms`);
  return p;
};
const failExpect = (reason) => (r) => (r.ok ? [`expected ${reason}, got ok`] : r.reason === reason ? [] : [`expected ${reason}, got ${r.reason}`]);

console.log(`engine: ${await tesseractEngine.version()}`);
const samples = path.join(appDir, "public/samples");
for (const spec of SAMPLE_BILLS) {
  await check(`${spec.id} png`, path.join(samples, spec.file), "image/png", billExpect(spec));
  await check(`${spec.id} pdf`, path.join(samples, spec.file.replace(/\.png$/, ".pdf")), "application/pdf", billExpect(spec));
}

// Unknown layout: a 200-dpi page that just says "Hello world".
const hello = path.join(tmp, "hello.png");
await sharp({ create: { width: 1654, height: 2339, channels: 3, background: "#ffffff" } })
  .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1654" height="2339">
      <text x="160" y="400" font-family="DejaVu Sans, sans-serif" font-size="120">Hello world</text>
      <text x="160" y="620" font-family="DejaVu Sans, sans-serif" font-size="60">This page is not an electricity bill.</text>
    </svg>`), top: 0, left: 0 }])
  .png().toFile(hello);
await check("unknown layout", hello, "image/png", (r) => (r.ok && r.supplier === null ? [] : [`expected ok + supplier null, got ${JSON.stringify(r.ok ? r.supplier : r)}`]));

const s01 = path.join(samples, SAMPLE_BILLS[0].file);
const blurred = path.join(tmp, "s01-blurred.png");
await sharp(s01).blur(4).toFile(blurred);
await check("S01 blurred (sigma 4)", blurred, "image/png", failExpect("blurred"));
const small = path.join(tmp, "s01-600.png");
await sharp(s01).resize({ width: 600 }).toFile(small);
await check("S01 600 px wide", small, "image/png", failExpect("low_resolution"));
const blank = path.join(tmp, "blank.png");
await sharp({ create: { width: 1654, height: 2339, channels: 3, background: "#f4f1ea" } }).png().toFile(blank);
await check("blank page", blank, "image/png", failExpect("blank"));
const junk = path.join(tmp, "junk.pdf");
await (await import("node:fs/promises")).writeFile(junk, "not really a pdf");
await check("corrupt PDF", junk, "application/pdf", failExpect("unreadable_file"));

console.table(rows);
const bills = rows.filter((r) => /^S\d\d (png|pdf)$/.test(r.case));
console.log(`bills: ${bills.length}, max ${Math.max(...bills.map((r) => r.ms))} ms, mean ${Math.round(bills.reduce((s, r) => s + r.ms, 0) / bills.length)} ms`);
await rm(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`${failures} OCR integration case(s) failed`);
  process.exit(1);
}
console.log("OCR integration: all cases passed");
