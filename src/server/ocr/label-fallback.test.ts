import { describe, expect, it } from "vitest";
import { extractFields } from "@/domain/ocr/extract";
import { fieldLabels, TEMPLATES } from "@/domain/ocr/templates";
import { groupLines, type OcrWord } from "@/domain/ocr/tsv";
import { withLabelFallback } from "./pipeline";

/** One bill row per string, words 100 px apart, rows 60 px apart. */
function bill(...rows: string[]) {
  const words: OcrWord[] = rows.flatMap((row, r) => row.split(/\s+/).filter(Boolean).map((text, i) => ({
    text, conf: 95, page: 1, x: i * 100, y: r * 60, w: 90, h: 30, lineKey: `1-${r}`,
  })));
  return groupLines(words);
}

const read = (code: keyof typeof TEMPLATES, ...rows: string[]) => {
  const lines = bill(...rows);
  return withLabelFallback(TEMPLATES[code], lines, extractFields(TEMPLATES[code], lines));
};
const field = (fs: ReturnType<typeof read>, key: string) => fs.find((f) => f.key === key)!;
const labelsOf = (code: keyof typeof TEMPLATES, key: string) => fieldLabels(TEMPLATES[code].fields.find((f) => f.key === key)!);

// One common label list per field (templates.ts commonLabelsFor): every name any supplier prints for a field is that
// field's label on every bill, at full confidence. Exceptions: a supplier's ignore list, and NOT_SHARED.
describe("one common label list for every bill (same field, different printed names)", () => {
  it("reads a field printed with another supplier's label, at full confidence", () => {
    // "Bill Amount Before Due Date" is BEST's net payable label; Tata Power's own labels are "Net/Total Amount Payable".
    const f = field(read("TPCD", "Bill Amount Before Due Date 1,234.00"), "netPayable");
    expect(f).toMatchObject({ value: 1234, confidence: 95 });
    expect(f.labelFallback).toBeUndefined();
  });

  it("reads Marathi labels of BEST/MSEDCL on the other Marathi layout", () => {
    // "एकूण थकबाकी/जमा" is MSEDCL's arrears label; BEST prints "निव्वळ बाकी".
    expect(field(read("BEST", "एकूण थकबाकी/जमा 560.00"), "arrears").value).toBe(560);
  });

  it("the first printed occurrence wins, whichever supplier's label it is", () => {
    expect(field(read("TPCD", "Net Amount Payable 500.00", "Bill Amount Before Due Date 1,234.00"), "netPayable").value).toBe(500);
  });

  it("shares short labels too (owner's decision): 'CA' reads the consumer number on any bill", () => {
    expect(field(read("BEST", "CA 123456789"), "consumerNo").value).toBe("123456789");
  });

  it("every field carries every supplier's labels", () => {
    expect(labelsOf("TPCD", "consumerNo")).toEqual(expect.arrayContaining(["CA Number", "ग्राहक क्रमांक", "Account No", "CA"]));
    expect(labelsOf("AEML", "kwh")).toEqual(expect.arrayContaining(["Units Consumed (kWh)", "Billed Units kWh", "एकूण वापर"]));
  });

  it("never shares a label onto a supplier that ignores that text, even with one OCR slip", () => {
    // BEST's "Current Bill Amount" box is A+B, not this month's bill; Tata's OCR spellings of it must not reach BEST.
    for (const l of ["Current Bill Amount", "Current BillI Amount", "Current BilI Amount", "Current B ill Amount"]) {
      expect(labelsOf("BEST", "currentBillAmount")).not.toContain(l);
    }
    expect(labelsOf("AEML", "kwh")).not.toContain("Units Consumed");   // AEML: a history-table heading
    expect(labelsOf("MSEDCL", "delayedPaymentCharge")).not.toContain("DPC");   // MSEDCL: only if paid late
  });

  it("keeps the names that mean another amount elsewhere on their own layout (NOT_SHARED)", () => {
    expect(labelsOf("AEML", "netPayable")).not.toContain("Bill Amount");      // AEML "Total bill amount (A+B+C)"
    expect(labelsOf("TPCD", "netPayable")).not.toContain("Net Bill Amount");  // Tata: after the discount
    expect(labelsOf("TPCD", "currentBillAmount")).not.toContain("Current Bill");
    expect(labelsOf("BEST", "netPayable")).toContain("Bill Amount");
    expect(labelsOf("MSEDCL", "netPayable")).toContain("Net Bill Amount");
  });
});
