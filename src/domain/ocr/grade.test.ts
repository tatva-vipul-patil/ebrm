import { describe, expect, it } from "vitest";
import { SAMPLE_BILLS } from "@/domain/sample-bills";
import { BILL_VALUE_KEYS, type BillValues } from "@/domain/types";
import type { ExtractedField } from "./extract";
import { billGrade, gradeFields } from "./grade";

const S01 = SAMPLE_BILLS[0].values;

function fieldsFrom(v: BillValues, over: Partial<Record<keyof BillValues, Partial<ExtractedField>>> = {}): ExtractedField[] {
  return BILL_VALUE_KEYS.map((key) => ({
    key,
    labelFound: v[key] !== null,
    raw: v[key] === null ? null : String(v[key]),
    value: v[key] ?? null,
    confidence: v[key] === null ? 0 : 95,
    page: 1,
    bbox: { x: 0, y: 0, w: 10, h: 10 },
    ...over[key],
  }));
}
const grades = (fs: ReturnType<typeof gradeFields>) => Object.fromEntries(fs.map((f) => [f.key, f.grade]));

describe("gradeFields", () => {
  it("clean bill: all A; fields not on the bill are A and not applicable with null value", () => {
    const g = gradeFields(fieldsFrom(S01), S01);
    expect(g.every((f) => f.grade === "A")).toBe(true);
    const md = g.find((f) => f.key === "mdKva")!;
    expect(md).toMatchObject({ notApplicable: true, value: null, grade: "A" });
    expect(billGrade(g)).toBe("A");
  });
  it("a required field with no label is C, not 'not applicable'", () => {
    const g = gradeFields(fieldsFrom(S01, { dueDate: { labelFound: false, value: null, raw: null, confidence: 0 } }), { ...S01, dueDate: null });
    expect(g.find((f) => f.key === "dueDate")).toMatchObject({ grade: "C", notApplicable: false });
  });
  it("a supplier-standard printed field missing from OCR is C", () => {
    const g = gradeFields(fieldsFrom(S01, { meterNo: { labelFound: false, value: null, raw: null, confidence: 0 } }),
      { ...S01, meterNo: null }, "AEML");
    expect(g.find((f) => f.key === "meterNo")).toMatchObject({ grade: "C", notApplicable: false });
  });
  it("a bill that does not print a current bill amount (bundled samples) is not C for it", () => {
    for (const s of SAMPLE_BILLS) {
      const g = gradeFields(fieldsFrom(s.values), s.values, s.supplier);
      expect(g.find((f) => f.key === "currentBillAmount"), s.id).toMatchObject({ grade: "A", notApplicable: true });
    }
  });
  it("downgrades current amount, arrears and total when their one-percent cross-check fails", () => {
    const v = { ...S01, currentBillAmount: 1000, arrears: 100, netPayable: 1500 };
    const g = grades(gradeFields(fieldsFrom(v), v));
    expect([g.currentBillAmount, g.arrears, g.netPayable]).toEqual(["B", "B", "B"]);
  });
  it("confidence bands: >=80 A, 55-80 B, <55 C; unreadable value C", () => {
    const g = grades(gradeFields(fieldsFrom(S01, {
      meterNo: { confidence: 79.9 }, billNo: { confidence: 54 }, arrears: { value: null, raw: null, confidence: 0 },
    }), { ...S01, arrears: null }));
    expect([g.meterNo, g.billNo, g.arrears, g.consumerNo]).toEqual(["B", "C", "C", "A"]);
  });
  it("invalid format with high confidence is B", () => {
    const g = grades(gradeFields(fieldsFrom(S01, { pf: { labelFound: true, value: 1.7, raw: "1.7", confidence: 95 } }), { ...S01, pf: 1.7 }));
    expect(g.pf).toBe("B");
  });
  it("R1 failure downgrades A amount fields to B", () => {
    const v = { ...S01, netPayable: S01.netPayable! + 1240 };
    const g = grades(gradeFields(fieldsFrom(v), v));
    expect([g.energyCharge, g.arrears, g.netPayable, g.consumerNo, g.kwh, g.ppdDiscount]).toEqual(["B", "B", "B", "A", "A", "A"]);
  });
  it("R1 within one rupee passes", () => {
    const v = { ...S01, netPayable: S01.netPayable! + 0.5 };
    expect(grades(gradeFields(fieldsFrom(v), v)).netPayable).toBe("A");
  });
  it("R2 reading mismatch downgrades reading and kWh fields to B", () => {
    const v = { ...S01, kwh: S01.kwh! + 50 };
    const g = grades(gradeFields(fieldsFrom(v), v));
    expect([g.prevReading, g.presentReading, g.kwh, g.multiplyingFactor, g.meterNo]).toEqual(["B", "B", "B", "B", "A"]);
  });
  it("HT tariff: missing MD / PF / kVAh / CD labels are C, not 'not applicable'", () => {
    const S04 = SAMPLE_BILLS.find((s) => s.id === "S04")!.values;
    const missing = { labelFound: false, value: null, raw: null, confidence: 0, page: null, bbox: null };
    const fs = fieldsFrom(S04, { mdKva: missing, pf: missing, kvah: missing, contractDemandKva: missing });
    const v = { ...S04, mdKva: null, pf: null, kvah: null, contractDemandKva: null };
    const g = gradeFields(fs, v);
    for (const k of ["mdKva", "pf", "kvah", "contractDemandKva"] as const) {
      expect(g.find((f) => f.key === k), k).toMatchObject({ grade: "C", notApplicable: false });
    }
    expect(billGrade(g)).toBe("C");
  });
  it("LT tariff: the same missing labels stay not applicable", () => {
    const g = gradeFields(fieldsFrom(S01), S01);
    for (const k of ["mdKva", "pf", "kvah", "contractDemandKva"] as const) {
      expect(g.find((f) => f.key === k), k).toMatchObject({ grade: "A", notApplicable: true });
    }
  });
  it("R1 passes when the charges equal the printed current bill amount, though credits and rounding move the payable", () => {
    // Synthetic: charges 1,000.00 = current bill; with 2.50 arrears the payable is rounded down to 1,000.
    const v: BillValues = { ...S01, energyCharge: 600, fixedCharge: 200, wheelingCharge: 150, fac: 0, electricityDuty: 30,
      taxOnSale: 20, pfAdjustment: null, arrears: 2.5, currentBillAmount: 1000, netPayable: 1000, ppdDiscount: null };
    const g = grades(gradeFields(fieldsFrom(v), v));
    expect([g.energyCharge, g.netPayable, g.arrears]).toEqual(["A", "A", "A"]);
    const off = { ...v, energyCharge: 640 };
    expect(grades(gradeFields(fieldsFrom(off), off)).energyCharge).toBe("B");
    // A prompt-payment discount already deducted inside the current bill (BEST) also reconciles.
    const best = { ...v, currentBillAmount: 995, ppdDiscount: 5, netPayable: 990 };
    expect(grades(gradeFields(fieldsFrom(best), best)).energyCharge).toBe("A");
  });
  it("R1 also matches the current bill when the TPCD time-of-day rows (net of rebates) are added to the charges", () => {
    // Synthetic: charges 1,000 + ToD −80 = current 920; payable 920 + arrears 2.50 + DPC 10 = 932.50.
    const v: BillValues = { ...S01, energyCharge: 600, fixedCharge: 200, wheelingCharge: 150, fac: 0, electricityDuty: 30,
      taxOnSale: 20, pfAdjustment: null, arrears: 2.5, todCharge: -80, delayedPaymentCharge: 10, currentBillAmount: 920,
      netPayable: 932.5, ppdDiscount: null };
    expect(grades(gradeFields(fieldsFrom(v), v)).energyCharge).toBe("A");
    // Without the ToD rows the charges do not add up, so the amounts stay B.
    const noTod = { ...v, todCharge: null };
    expect(grades(gradeFields(fieldsFrom(noTod), noTod)).energyCharge).toBe("B");
  });
  it("a table-column value read from pixels is A when a label-beside read elsewhere on the bill agrees", () => {
    expect(grades(gradeFields(fieldsFrom(S01, { billNo: { column: true, agreed: true } }), S01)).billNo).toBe("A");
  });
  it("a table-column value from a digital PDF text layer can be A; the same value read from pixels is B", () => {
    const fs = (digital: boolean) => fieldsFrom(S01, { billNo: { column: true, ...(digital ? { digital: true } : {}) } });
    expect(grades(gradeFields(fs(true), S01)).billNo).toBe("A");
    expect(grades(gradeFields(fs(false), S01)).billNo).toBe("B");
  });
  it("an amount by discount date far from the total payable is not A (rupee sign read as a digit)", () => {
    const v = { ...S01, netPayable: 10290, amountByDiscountDate: 210190, amountAfterDueDate: 10410 };
    const g = grades(gradeFields(fieldsFrom(v), v));
    expect([g.amountByDiscountDate, g.amountAfterDueDate]).toEqual(["B", "A"]);
    // A credit that leaves a small total: the discount is small against the current bill, so still A.
    const credit = { ...S01, currentBillAmount: 1000, netPayable: 100, amountByDiscountDate: 50 };
    expect(grades(gradeFields(fieldsFrom(credit), credit)).amountByDiscountDate).toBe("A");
  });
  it("a cleanly read but implausible value is not A: consumer number shape, bill month against the bill and due dates", () => {
    expect(grades(gradeFields(fieldsFrom(S01), S01, "AEML")).consumerNo).toBe("A");
    const month = { ...S01, consumerNo: "SEP-25" };
    expect(grades(gradeFields(fieldsFrom(month), month, "AEML")).consumerNo).toBe("B");
    const history = { ...S01, billDate: "2026-05-14", dueDate: "2026-06-04", billingMonth: "2026-02" };
    expect(grades(gradeFields(fieldsFrom(history), history, "AEML")).billingMonth).toBe("B");
    const own = { ...history, billingMonth: "2026-04" };
    expect(grades(gradeFields(fieldsFrom(own), own, "AEML")).billingMonth).toBe("A");
    const dueFirst = { ...own, dueDate: "2026-05-01" };
    expect(grades(gradeFields(fieldsFrom(dueFirst), dueFirst, "AEML")).dueDate).toBe("B");
  });
  it("a reading its counterparts cannot confirm is at most B, even from a digital text layer", () => {
    // Synthetic: only the present reading was read (a stray "1.03" from the row under the readings header).
    const v: BillValues = { ...S01, prevReading: null, presentReading: 1.03, multiplyingFactor: 1, kwh: null };
    const g = grades(gradeFields(fieldsFrom(v, { presentReading: { digital: true, column: true } }), v, "MSEDCL"));
    expect([g.presentReading, g.prevReading, g.kwh, g.multiplyingFactor]).toEqual(["B", "C", "C", "A"]);
    // kWh alone, with the readings printed but unread, is not A either.
    const k = { ...S01, prevReading: null, presentReading: null };
    expect(grades(gradeFields(fieldsFrom(k), k, "MSEDCL")).kwh).toBe("B");
    // A supplier that does not print readings (labels absent) keeps kWh A.
    const t = { ...S01, prevReading: null, presentReading: null, multiplyingFactor: null };
    expect(grades(gradeFields(fieldsFrom(t), t, "TPCD")).kwh).toBe("A");
  });
  it("readings and kWh are at most B when the multiplying factor is unread, since R2 cannot run", () => {
    const v: BillValues = { ...S01, prevReading: 1000, presentReading: 1200, multiplyingFactor: null, kwh: 200 };
    const g = grades(gradeFields(fieldsFrom(v), v, "MSEDCL"));
    expect([g.prevReading, g.presentReading, g.kwh, g.multiplyingFactor]).toEqual(["B", "B", "B", "C"]);
  });
  it("a required 0 charge is B when no total is read to confirm the component sum", () => {
    const v: BillValues = { ...S01, energyCharge: 600, fixedCharge: 0, wheelingCharge: 150, fac: 0, electricityDuty: 30,
      taxOnSale: 20, pfAdjustment: null, arrears: 0, currentBillAmount: null, netPayable: null, ppdDiscount: null };
    expect(grades(gradeFields(fieldsFrom(v), v, "MSEDCL")).fixedCharge).toBe("B");
  });
  it("a present reading below the previous one grades both readings C", () => {
    const v = { ...S01, prevReading: 2000, presentReading: 1500, kwh: 500, multiplyingFactor: 1 };
    const g = grades(gradeFields(fieldsFrom(v), v));
    expect([g.prevReading, g.presentReading, g.kwh]).toEqual(["C", "C", "B"]);
  });
  it("a required charge read as 0 is B when the component sum cannot be checked", () => {
    // Synthetic: energy charge unread, so R1 cannot run; a 0 fixed charge (from a rate table) is unconfirmed.
    const v: BillValues = { ...S01, energyCharge: null, fixedCharge: 0, wheelingCharge: 150, fac: 40 };
    const g = grades(gradeFields(fieldsFrom(v), v, "MSEDCL"));
    expect([g.fixedCharge, g.fac, g.wheelingCharge, g.energyCharge]).toEqual(["B", "A", "A", "C"]);
    // With every component read and the sum matching, a 0 charge stays A.
    const ok: BillValues = { ...S01, energyCharge: 600, fixedCharge: 0, wheelingCharge: 150, fac: 0, electricityDuty: 30,
      taxOnSale: 20, pfAdjustment: null, arrears: 0, currentBillAmount: 800, netPayable: 800, ppdDiscount: null };
    expect(grades(gradeFields(fieldsFrom(ok), ok, "MSEDCL")).fixedCharge).toBe("A");
  });
  it("billGrade is the worst grade", () => {
    const g = gradeFields(fieldsFrom(S01, { billNo: { confidence: 60 } }), S01);
    expect(billGrade(g)).toBe("B");
    expect(billGrade(gradeFields(fieldsFrom(S01, { billNo: { confidence: 10 } }), S01))).toBe("C");
  });
});
