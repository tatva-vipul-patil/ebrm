// Integration test (image processing on real sample files). Runs only with OCR_IT=1, i.e. inside
// `npm run test:ocr`; the host run skips it.
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SAMPLE_BILLS } from "@/domain/sample-bills";
import { checkQuality } from "./quality";
import { normalizeImage } from "./raster";

const samples = path.resolve(__dirname, "../../../public/samples");
const tmp = mkdtempSync(path.join(os.tmpdir(), "quality-"));
const s01 = path.join(samples, SAMPLE_BILLS[0].file);

describe.skipIf(!process.env.OCR_IT)("checkQuality (integration)", () => {
  beforeAll(async () => {
    await sharp(s01).blur(4).toFile(path.join(tmp, "blurred.png"));
    await sharp(s01).resize({ width: 600 }).toFile(path.join(tmp, "small.png"));
    await sharp({ create: { width: 1654, height: 2339, channels: 3, background: "#f4f1ea" } }).png().toFile(path.join(tmp, "blank.png"));
  });
  afterAll(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(tmp, { recursive: true, force: true });
  });

  it.each(SAMPLE_BILLS.map((s) => [s.id, s.file] as const))("%s passes (normalised as the pipeline does)", async (id, file) => {
    const out = path.join(tmp, `${id}.png`);
    await normalizeImage(path.join(samples, file), out);
    const q = await checkQuality(out);
    expect(q.ok, JSON.stringify(q.metrics)).toBe(true);
  });
  it("Gaussian-blurred (sigma 4) S01 is rejected as blurred", async () => {
    const out = path.join(tmp, "blurred-n.png");
    await normalizeImage(path.join(tmp, "blurred.png"), out);
    expect(await checkQuality(out)).toMatchObject({ ok: false, reason: "blurred", message: "Please scan again: the image is blurred" });
  });
  it("600-px-wide S01 is rejected as low resolution", async () => {
    const out = path.join(tmp, "small-n.png");
    await normalizeImage(path.join(tmp, "small.png"), out);
    expect(await checkQuality(out)).toMatchObject({
      ok: false, reason: "low_resolution", message: "Please scan again: the image resolution is too low (use 200 dpi or more)",
    });
  });
  it("an empty page is rejected as blank", async () => {
    expect(await checkQuality(path.join(tmp, "blank.png"))).toMatchObject({ ok: false, reason: "blank", message: "The page appears blank" });
  });
});
