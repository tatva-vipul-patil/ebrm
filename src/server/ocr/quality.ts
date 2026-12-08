import sharp from "sharp";
import { TARGET_WIDTH } from "./raster";

export type QualityReason = "low_resolution" | "blurred" | "blank";
export interface QualityResult { ok: boolean; reason?: QualityReason; message?: string; metrics?: QualityMetrics }
export interface QualityMetrics { width: number; stdev: number; laplacianVariance: number }

/** Below ~120 dpi for an A4 page. */
export const MIN_WIDTH = 1000;
/** Greyscale standard deviation below this = nothing printed on the page. */
export const BLANK_STDEV = 8;
/**
 * Variance of the Laplacian below this = blurred. Calibrated on the normalised pages: the 12 sample scans
 * measure ~730-1100; S01 blurred with sigma 1 / 1.5 / 2 / 4 measures ~158 / 56 / 23 / 3.5. 30 rejects
 * sigma >= 2 (where Tesseract starts to misread) and keeps mildly soft scans; see quality.test.ts.
 */
export const BLUR_MIN_LAPLACIAN_VARIANCE = 30;

export const QUALITY_MESSAGES: Record<QualityReason, string> = {
  low_resolution: "Please scan again: the image resolution is too low (use 200 dpi or more)",
  blurred: "Please scan again: the image is blurred",
  blank: "The page appears blank",
};

function variance(data: Buffer, channels: number, map: (v: number) => number = (v) => v): number {
  let sum = 0, sumSq = 0, n = 0;
  for (let i = 0; i < data.length; i += channels) {
    const v = map(data[i]);
    sum += v; sumSq += v * v; n++;
  }
  const mean = sum / n;
  return Math.max(0, sumSq / n - mean * mean);
}

export async function measureQuality(pngPath: string): Promise<QualityMetrics> {
  // Measured at the width the thresholds were calibrated at (A4 at 200 dpi): pages are now read at up to 300 dpi,
  // and a sharper, larger page must not score differently from the same page at 1654 px.
  const page = await sharp(pngPath).resize({ width: TARGET_WIDTH, withoutEnlargement: true }).png().toBuffer();
  const grey = await sharp(page).greyscale().raw().toBuffer({ resolveWithObject: true });
  const stdev = Math.sqrt(variance(grey.data, grey.info.channels));
  // Laplacian kernel scaled by 1/4 and offset by 128 so the response fits in 8 bits; undone below.
  // NOTE: BLUR_MIN_LAPLACIAN_VARIANCE is calibrated against exactly this implementation (1/4 scale, +128
  // offset, 8-bit clipping of strong edges, greyscale of the normalised page). Changing the kernel, scale,
  // offset or pixel depth changes the measured variance: recalibrate with quality.test.ts (OCR_IT=1).
  const lap = await sharp(page)
    .greyscale()
    .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], scale: 4, offset: 128 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const laplacianVariance = variance(lap.data, lap.info.channels, (v) => (v - 128) * 4);
  return { width: grey.info.width, stdev, laplacianVariance };
}

/** Quality gate run on page 1 before OCR. */
export async function checkQuality(pngPath: string): Promise<QualityResult> {
  const metrics = await measureQuality(pngPath);
  const fail = (reason: QualityReason): QualityResult => ({ ok: false, reason, message: QUALITY_MESSAGES[reason], metrics });
  if (metrics.width < MIN_WIDTH) return fail("low_resolution");
  if (metrics.stdev < BLANK_STDEV) return fail("blank");
  if (metrics.laplacianVariance < BLUR_MIN_LAPLACIAN_VARIANCE) return fail("blurred");
  return { ok: true, metrics };
}
