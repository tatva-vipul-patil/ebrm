// Test-only helper: an OCR result as if Tesseract had read a sample bill perfectly. Not used at runtime.
import type { GradedField } from "@/domain/ocr/grade";
import { SAMPLE_BILLS } from "@/domain/sample-bills";
import { judge } from "@/domain/truth/engine";
import { BILL_VALUE_KEYS, type Grade } from "@/domain/types";
import type { OcrResult } from "./pipeline";

export function stubOcrResult(sampleId: string, opts: { cFields?: string[]; pages?: string[] } = {}): OcrResult {
  const s = SAMPLE_BILLS.find((b) => b.id === sampleId);
  if (!s) throw new Error(`unknown sample ${sampleId}`);
  const values = { ...s.values };
  const fields: GradedField[] = BILL_VALUE_KEYS.map((key, i) => {
    const v = values[key] ?? null;
    const isC = opts.cFields?.includes(key) ?? false;
    return {
      key,
      labelFound: v !== null || isC,
      raw: v === null ? null : String(v),
      value: v,
      confidence: isC ? 30 : 95,
      page: 1,
      bbox: { x: 100, y: 100 + i * 40, w: 300, h: 30 },
      grade: (isC ? "C" : "A") as Grade,
      notApplicable: v === null && !isC,
    };
  });
  return {
    ok: true,
    supplier: s.supplier,
    graded: fields,
    fields,
    values,
    truth: judge(fields, values, { supplier: s.supplier }),
    vlm: null,
    grade: opts.cFields?.length ? "C" : "A",
    pages: opts.pages ?? [],
    width: 1654,
    height: 2339,
    durationMs: 5,
  };
}
