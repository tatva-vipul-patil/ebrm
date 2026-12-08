import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractFields, norm, toBillValues } from "@/domain/ocr/extract";
import { TEMPLATES, detectSupplier } from "@/domain/ocr/templates";
import { fullText, groupLines } from "@/domain/ocr/tsv";
import { serviceLinesToWords, type ServiceLine } from "./paddle";

// Real OCR service output (PP-OCRv5 Devanagari, routed "mr") for MSEDCL's official LT bill format 2026, trimmed to
// the header block of page 1 and the charges table of page 2. The sample's identifiers are masked with X.
const fixture = JSON.parse(readFileSync(path.join(__dirname, "../../domain/ocr/__fixtures__/msedcl-mr-paddle.json"), "utf8")) as {
  page1: ServiceLine[];
  page2: ServiceLine[];
};

describe("norm", () => {
  it("keeps Devanagari letters, vowel signs and virama; drops punctuation; Devanagari digits -> ASCII", () => {
    expect(norm("क्र.")).toBe("क्र");
    expect(norm("दिनांक:")).toBe("दिनांक");
    expect(norm("थकबाकी/जमा")).toBe("थकबाकीजमा");
    expect(norm("१30")).toBe("130");
    expect(norm("(kWh):")).toBe("kwh");
  });
});

describe("Marathi MSEDCL bill through the PaddleOCR service lines", () => {
  const lines = groupLines([...serviceLinesToWords(fixture.page1, 1), ...serviceLinesToWords(fixture.page2, 2)]);
  const fields = extractFields(TEMPLATES.MSEDCL, lines);
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const values = toBillValues(fields);

  it("detects MSEDCL from the Marathi name", () => {
    expect(detectSupplier(fullText(lines))).toBe("MSEDCL");
  });

  it("reads the header fields by their Marathi labels", () => {
    expect(values).toMatchObject({
      consumerNo: "X8XXX108XX78X", billNo: "XXOXXX4XXXXXX", billDate: "2026-09-06", billingMonth: "2026-09",
      dueDate: "2026-09-28", tariffCategory: "90/LTI Res 1-Phase", sanctionedLoadKw: 0.26, meterNo: "XXXXXX6XXX",
      netPayable: 6150,
    });
  });

  it("reads the charges table (label and amount are separate boxes on one row)", () => {
    expect(values).toMatchObject({
      fixedCharge: 260, energyCharge: 4006.8, fac: 119.7, electricityDuty: 830.86, taxOnSale: 0, arrears: 10674.73,
    });
    expect(byKey.get("energyCharge")).toMatchObject({ page: 2, bbox: { x: 1416, y: 135, w: 89, h: 31 } });
  });

  it("the reading dates (\"चालु रिडिंग दिनांक\") are not taken for the readings (the trimmed fixture has no table)", () => {
    expect(byKey.get("presentReading")).toMatchObject({ value: null });
    expect(byKey.get("prevReading")).toMatchObject({ value: null });
  });
});
