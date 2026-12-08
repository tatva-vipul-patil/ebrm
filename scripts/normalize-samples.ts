// Writes the pipeline-normalised copy of every public/samples PNG to .ocr-work/ (same function the app's
// OCR pipeline applies before Tesseract), so the committed TSV fixtures match what the app really OCRs.
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { normalizeImage } from "../src/server/ocr/raster";

async function main() {
  const app = path.resolve(__dirname, "..");
  const src = path.join(app, "public/samples"), out = path.join(app, ".ocr-work");
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const f of (await readdir(src)).filter((x) => x.endsWith(".png")).sort()) {
    await normalizeImage(path.join(src, f), path.join(out, f));
  }
  console.log(`normalised samples -> ${out}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
