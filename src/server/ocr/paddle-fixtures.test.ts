import { describe, expect, it } from "vitest";
import { extractFields, toBillValues } from "@/domain/ocr/extract";
import { gradeFields } from "@/domain/ocr/grade";
import { fixtureLines } from "@/domain/ocr/fixtures";
import { TEMPLATES, TEMPLATES_JOINT, aemlAnnexureAccount, detectSupplier, templateFor } from "@/domain/ocr/templates";
import { fullText } from "@/domain/ocr/tsv";
import { SAMPLE_BILLS } from "@/domain/sample-bills";
import { paddleLines } from "./paddle-fixtures";

describe("BEST charges table with a side note on the same row", () => {
  const lines = paddleLines("best-charges-sidenote-paddle.json", 2);
  const fields = extractFields(TEMPLATES.BEST, lines);
  const fac = fields.find((f) => f.key === "fac")!;

  it("reads FAC 0.00 without doubt: the 670.00 in the note is not a rate column", () => {
    expect(fac.value).toBe(0);
    expect(fac.confidence).toBeGreaterThanOrEqual(80);
    expect(gradeFields(fields, toBillValues(fields), "BEST").find((f) => f.key === "fac")!.grade).not.toBe("C");
  });
});

describe.each([
  ["planning raster", "aeml-joint-invoice-paddle.json"],
  // The app's own raster (raster.ts): "Fuel AdiustmentCharge", "fax on Sale", "134.355.45".
  ["app pipeline raster", "aeml-joint-invoice-pipeline-paddle.json"],
])("AEML street-light joint invoice (PP-OCRv5, handwriting and stamps over the header) — %s", (_name, fixture) => {
  const lines = paddleLines(fixture);
  const text = fullText(lines);
  const t = templateFor(detectSupplier(text)!, text);
  const fields = extractFields(t, lines);
  const values = toBillValues(fields);
  const graded = new Map(gradeFields(fields, values, "AEML", t.required).map((g) => [g.key, g]));

  it("chooses the joint-invoice layout", () => {
    expect(detectSupplier(text)).toBe("AEML");
    expect(t).toBe(TEMPLATES_JOINT);
  });

  it("reads the header and summary values glued to their labels", () => {
    expect(values).toMatchObject({
      consumerNo: "259999203", billNo: "10009999369", billingMonth: "2026-04", billDate: "2026-05-16", dueDate: "2026-06-06",
      kwh: 191569, currentBillAmount: 1691893.06, arrears: 8180211.66, netPayable: 18918780,
    });
  });

  it("reads the charges table", () => {
    expect(values).toMatchObject({
      fixedCharge: 107714.17, energyCharge: 1078534.77, wheelingCharge: 436794.22, fac: 0, electricityDuty: 0,
      taxOnSale: 68849.9, delayedPaymentCharge: 134355.45, interest: 224671.11, ppdDiscount: 0,
    });
  });

  it("per-connection fields are not applicable on a joint invoice (227 connections, see annexure)", () => {
    for (const k of ["meterNo", "prevReading", "presentReading", "multiplyingFactor", "tariffCategory"] as const) {
      expect(graded.get(k), k).toMatchObject({ notApplicable: true, value: null });
    }
  });

  it("no field is C, so the bill is not grade C", () => {
    const c = [...graded.values()].filter((g) => g.grade === "C").map((g) => `${g.key}=${JSON.stringify(g.raw)}`);
    expect(c).toEqual([]);
  });
});

describe("templateFor leaves ordinary bills alone", () => {
  it.each(SAMPLE_BILLS.map((s) => [s.id, s.supplier] as const))("%s keeps its supplier template", (id, supplier) => {
    const text = fullText(fixtureLines(id));
    expect(templateFor(supplier, text)).toBe(TEMPLATES[supplier]);
  });
});

describe("review findings: detection must not be fooled by a phrase alone", () => {
  it("an ordinary AEML bill that only mentions one joint-invoice phrase keeps the plain template", () => {
    expect(templateFor("AEML", "Adani Electricity ... For a Joint Invoice, contact us ... Meter No 123")).toBe(TEMPLATES.AEML);
    expect(templateFor("AEML", "Adani Electricity ... Total Contracts 3")).toBe(TEMPLATES.AEML);
  });

  it("an annexure heading without the Adani name is not an Adani annexure", () => {
    expect(aemlAnnexureAccount("MSEDCL Annexure for Contract Details of Account : 123456789")).toBeNull();
    expect(aemlAnnexureAccount("adani l electricity Annexure for Contract Details of Account : 123456789")).toBe("123456789");
  });
});
