import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { boostContrast, contrastMode, estimateSkewDeg, normalizeImage, ocrMaxWidth, pdfDpi, TARGET_WIDTH } from "./raster";

/** A white page with dark text-like bars (rows of words), optionally tilted by `deg`. */
async function page(deg: number): Promise<Buffer> {
  const rows = Array.from({ length: 30 }, (_, i) => {
    const y = 80 + i * 40;
    // words of varying width on each row, like a bill line
    return [60, 260, 520, 760].map((x, j) => `<rect x="${x}" y="${y}" width="${120 + ((i + j) % 3) * 30}" height="14" fill="#111"/>`).join("");
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1400">` +
    `<rect width="1000" height="1400" fill="#fff"/><g transform="rotate(${deg} 500 700)">${rows}</g></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe("estimateSkewDeg", () => {
  it("finds the tilt of a skewed scan (positive = lines run down to the right)", async () => {
    expect(await estimateSkewDeg(await page(2))).toBeCloseTo(2, 0);
    expect(await estimateSkewDeg(await page(-3.5))).toBeCloseTo(-3.5, 0);
  });
  it("leaves a straight page alone", async () => {
    expect(await estimateSkewDeg(await page(0))).toBe(0);
    expect(await estimateSkewDeg(await page(0.1))).toBe(0);
  });
  it("returns 0 for a blank page", async () => {
    const blank = await sharp({ create: { width: 800, height: 1100, channels: 3, background: "#fff" } }).png().toBuffer();
    expect(await estimateSkewDeg(blank)).toBe(0);
  });
});

describe("page resolution and contrast settings", () => {
  it("reads at 300 dpi by default; env overrides within bounds", () => {
    expect(ocrMaxWidth({})).toBe(2480);
    expect(ocrMaxWidth({ OCR_MAX_WIDTH: "1654" })).toBe(1654);
    expect(ocrMaxWidth({ OCR_MAX_WIDTH: "800" })).toBe(2480);      // below the calibration width: ignored
    expect(pdfDpi({})).toBe(300);
    expect(pdfDpi({ OCR_DPI: "200" })).toBe(200);
    expect(pdfDpi({ OCR_DPI: "5000" })).toBe(300);
    expect(contrastMode({})).toBe("auto");
    expect(contrastMode({ OCR_CONTRAST: "off" })).toBe("off");
  });

  /** A grey page (paper 200) with faint grey print (150): what a pale scan looks like. */
  const faintPage = () => {
    const W = 400, H = 200, px = Buffer.alloc(W * H, 200);
    for (let y = 80; y < 120; y++) for (let x = 40; x < 360; x++) if ((x >> 3) % 2 === 0) px[y * W + x] = 150;
    return sharp(px, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
  };

  it("turns faint grey print dark on white paper, and adds local contrast on a faint page", async () => {
    const { page, applied } = await boostContrast(await faintPage(), "auto");
    expect(applied).toEqual(["levels", "local"]);
    const { channels: [c] } = await sharp(page).stats();
    expect(c.min).toBeLessThan(40);      // print now near black
    expect(c.max).toBeGreaterThan(215);  // paper now near white
  });

  it("leaves the page alone when switched off", async () => {
    const before = await faintPage();
    expect((await boostContrast(before, "off")).page).toBe(before);
  });

  it("gives a clean page (black print on white) levels only, no local contrast", async () => {
    const W = 400, H = 200, px = Buffer.alloc(W * H, 250);
    for (let y = 80; y < 120; y++) for (let x = 40; x < 360; x++) if ((x >> 3) % 2 === 0) px[y * W + x] = 15;
    const clean = await sharp(px, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
    expect((await boostContrast(clean, "auto")).applied).toEqual(["levels"]);
  });

  it("keeps a wide page at up to 2480 px and measures the length guard at 1654 px", async () => {
    const tmp = await import("node:os").then((os) => os.tmpdir());
    const out = `${tmp}/raster-test-${process.pid}.png`;
    const wide = await sharp({ create: { width: 3000, height: 4242, channels: 3, background: "#ffffff" } }).png().toBuffer();
    const r = await normalizeImage(wide, out);
    expect(r.width).toBe(2480);
    expect(r.guardHeight).toBe(Math.round((r.height * TARGET_WIDTH) / 2480));
  });
});
