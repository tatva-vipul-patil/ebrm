import type { BillValues, Grade, SupplierCode } from "@/domain/types";
import type { ExtractedField } from "./extract";
import { FIELD_TYPES } from "./templates";

/** Sum of the printed charge components plus arrears (OCR cross-check; independent of the v14 R1 rule, which uses the
 *  printed current bill amount). Null when any component is unreadable. */
function componentSum(v: BillValues): number | null {
  const parts = [v.energyCharge, v.fixedCharge, v.wheelingCharge, v.fac, v.electricityDuty, v.taxOnSale, v.pfAdjustment, v.arrears];
  if (parts.some((p) => p == null)) return null;
  return Math.round((parts as number[]).reduce((s, x) => s + x, 0) * 100) / 100;
}

export type GradedField = ExtractedField & { grade: Grade; notApplicable: boolean };

/** Fields every bill carries: a missing label is "unreadable" (C), never "not applicable". */
export const ALWAYS_REQUIRED: (keyof BillValues)[] = ["consumerNo", "billNo", "billingMonth", "dueDate", "kwh", "energyCharge", "netPayable"];

/** Labels known to be printed on each supplier's standard bill; absence means unreadable, not N/A. The current bill
 *  amount is not listed: older and synthetic layouts print only the components and the net payable, and R1 then checks
 *  the components against the net payable. */
export const SUPPLIER_REQUIRED: Record<SupplierCode, (keyof BillValues)[]> = {
  AEML: ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "meterNo", "prevReading", "presentReading",
    "multiplyingFactor", "kwh", "fixedCharge", "energyCharge", "wheelingCharge", "fac", "electricityDuty",
    "taxOnSale", "arrears", "netPayable"],
  TPCD: ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "meterNo", "kwh", "fixedCharge",
    "energyCharge", "electricityDuty", "arrears", "netPayable"],
  BEST: ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "meterNo", "kwh", "fixedCharge",
    "energyCharge", "fac", "electricityDuty", "arrears", "netPayable"],
  MSEDCL: ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "meterNo", "prevReading", "presentReading",
    "multiplyingFactor", "kwh", "fixedCharge", "energyCharge", "wheelingCharge", "fac", "electricityDuty",
    "taxOnSale", "arrears", "netPayable"],
};

/** Printed consumer-number shape per supplier (client's connection register): anything else needs a person's check. */
const CONSUMER_NO_SHAPE: Record<SupplierCode, RegExp> = {
  AEML: /^\d{9,12}$/, BEST: /^\d{9,10}$/, TPCD: /^\d{12}$/, MSEDCL: /^\d{9,12}$/,
};

/** Months from `b` to `a` ("2026-05-14" or "2026-05" vs "2026-04" -> 1). */
function monthsBetween(a: string, b: string): number {
  return (Number(a.slice(0, 4)) - Number(b.slice(0, 4))) * 12 + Number(a.slice(5, 7)) - Number(b.slice(5, 7));
}

/**
 * Plausibility beyond format: a value can be read cleanly and still be the wrong one (a history-table month beside the
 * account-number label). The bill month is the month before the bill date or the same month (up to two before for
 * bi-monthly bills), and one to three months before the due date; the due date is not before the bill date.
 */
function implausible(key: keyof BillValues, v: BillValues, supplier?: SupplierCode): boolean {
  // The extractor drops leading zeros ("000092090825" -> "92090825"): the shape holds if putting some back fits it.
  if (key === "consumerNo" && supplier && typeof v.consumerNo === "string") {
    const no = v.consumerNo, shape = CONSUMER_NO_SHAPE[supplier];
    return !Array.from({ length: 13 }, (_, n) => no.padStart(n, "0")).some((p) => shape.test(p));
  }
  if (key === "billingMonth" && v.billingMonth) {
    if (v.billDate) { const d = monthsBetween(v.billDate, v.billingMonth); return d < 0 || d > 2; }
    if (v.dueDate) { const d = monthsBetween(v.dueDate, v.billingMonth); return d < 0 || d > 3; }
  }
  if ((key === "dueDate" || key === "billDate") && v.billDate && v.dueDate) return v.dueDate < v.billDate;
  // The amounts payable by the discount date and after the due date differ from the total by a discount or a late
  // charge, never by a fifth of it: "Amt 210190.00" for ₹10,190 on a ₹10,290 bill is the rupee sign read as "2".
  // Measured against the larger of the total and the current bill, so a credit that shrinks the total does not count.
  if ((key === "amountByDiscountDate" || key === "amountAfterDueDate") && v[key] != null && v.netPayable != null && v.netPayable > 0) {
    const ref = Math.max(v.netPayable, Math.abs(v.currentBillAmount ?? 0));
    return Math.abs(v[key]! - v.netPayable) > 0.2 * ref;
  }
  return false;
}

const COMPONENT_KEYS: (keyof BillValues)[] = [
  "energyCharge", "fixedCharge", "wheelingCharge", "fac", "electricityDuty", "taxOnSale", "pfAdjustment", "arrears",
];
const AMOUNT_KEYS: (keyof BillValues)[] = [...COMPONENT_KEYS, "netPayable"];
const READING_KEYS: (keyof BillValues)[] = ["prevReading", "presentReading", "multiplyingFactor", "kwh"];
const NON_NEGATIVE: (keyof BillValues)[] = [
  "sanctionedLoadKw", "contractDemandKva", "prevReading", "presentReading", "multiplyingFactor", "kwh", "kvah", "mdKva",
  "energyCharge", "fixedCharge", "wheelingCharge", "electricityDuty", "taxOnSale", "ppdDiscount",
];

/** HT bills always carry these; on an HT tariff a missing label is unreadable (C), never "not applicable". */
export const HT_REQUIRED: (keyof BillValues)[] = ["mdKva", "pf", "kvah", "contractDemandKva"];

/** Demand/PF fields an LT bill may print as empty columns. */
const LT_BLANK_OK: string[] = ["contractDemandKva", "billedDemandKva", "mdKva", "recordedMdKva", "pf", "kvah", "rkvah", "loadFactorPct"];

function isHtTariff(fields: ExtractedField[]): boolean {
  const t = fields.find((f) => f.key === "tariffCategory")?.value;
  return typeof t === "string" && /^HT/i.test(t.trim());
}

function formatValid(f: ExtractedField): boolean {
  const v = f.value;
  if (v === null) return false;
  switch (FIELD_TYPES[f.key]) {
    case "id": return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9/-]{2,}$/.test(v);
    case "text": return typeof v === "string" && v.length >= 2;
    case "date": return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
    case "month": return typeof v === "string" && /^\d{4}-\d{2}$/.test(v);
    case "decimal": return typeof v === "number" && Number.isFinite(v) && (f.key !== "pf" || (v > 0 && v <= 1));
    case "number": return typeof v === "number" && Number.isFinite(v) && (!NON_NEGATIVE.includes(f.key) || v >= 0);
  }
}

/**
 * Per-field grade. A: value present, confidence >= 80, format valid, and the bill's arithmetic (R1) and
 * meter reading (R2) checks pass for that field. B: value present with confidence >= 55, or A-level but a
 * check fails, or read from a table column (`column`) without R2 confirming it, or a reading/kWh whose counterparts
 * were not read (R2 cannot confirm it), or a required charge read as 0 while R1 cannot be checked. C: otherwise, and
 * both readings when the present reading is below the previous one. A field whose label is absent is "not applicable" unless it is always required, or HT-required on an HT tariff (then C).
 */
export function gradeFields(fields: ExtractedField[], v: BillValues, supplier?: SupplierCode, requiredOverride?: (keyof BillValues)[]): GradedField[] {
  const base = requiredOverride ?? (supplier ? SUPPLIER_REQUIRED[supplier] : ALWAYS_REQUIRED);
  const required = isHtTariff(fields) ? [...base, ...HT_REQUIRED] : base;
  // On an LT tariff, demand/PF columns are often printed as blank headers (BEST page 2): blank there means not applicable.
  const ht = isHtTariff(fields);
  const notApplicable = new Set(fields.filter((f) =>
    (!f.labelFound && !required.includes(f.key)) || (!ht && f.value === null && LT_BLANK_OK.includes(f.key)),
  ).map((f) => f.key));

  // R1: components not printed on the bill count as zero; an unreadable component skips the check.
  const withZeros = { ...v };
  for (const k of COMPONENT_KEYS) if (notApplicable.has(k)) (withZeros[k] as number | null) = 0;
  const sum = componentSum(withZeros);
  // Bills round the payable (AEML "Round Sum Payable" and BEST "Rounded" to ten rupees) and add credits (digital-
  // payment, prompt-payment discounts) between the charges and the total, so charges + arrears rarely equal it. R1
  // therefore also passes when the charges add up to the printed current bill amount, before or after the prompt
  // payment discount (BEST deducts it inside the current bill).
  const charges = sum !== null && withZeros.arrears !== null ? sum - withZeros.arrears : null;
  // TPCD HT also adds its time-of-day rows (net of "(cr)" rebates) into "Total (1 to 15)". The ToD charge is not a
  // component on bills that fold it into the energy charge, so it counts only as this extra way to match.
  const matchesCurrent = (c: number) => v.currentBillAmount != null
    && (Math.abs(c - v.currentBillAmount) <= 1 || (v.ppdDiscount != null && Math.abs(c - v.ppdDiscount - v.currentBillAmount) <= 1));
  const r1MatchesCurrent = charges !== null
    && (matchesCurrent(charges) || (v.todCharge != null && v.todCharge !== 0 && matchesCurrent(charges + v.todCharge)));
  const r1Fails = sum !== null && v.netPayable !== null && Math.abs(sum - v.netPayable) > 1 && !r1MatchesCurrent;

  // R2: (present - previous) x MF must equal kWh within one unit.
  const { prevReading: p0, presentReading: p1, multiplyingFactor: mf, kwh } = v;
  const r2Checked = p0 !== null && p1 !== null && mf !== null && kwh !== null;
  const r2Fails = r2Checked && Math.abs((p1 - p0) * mf - kwh) > 1;
  // Supplier totals commonly express total = current bill + arrears. Allow one percent for printed rounding.
  const totalChecked = v.currentBillAmount != null && v.arrears != null && v.netPayable != null;
  // As R1: the total matches current + arrears, or current + arrears + the DPC and interest printed on the bill.
  const tol = totalChecked ? Math.max(1, Math.abs(v.netPayable!) * 0.01) : 0;
  const totalFails = totalChecked && Math.abs(v.currentBillAmount! + v.arrears! - v.netPayable!) > tol
    && Math.abs(v.currentBillAmount! + v.arrears! + (v.delayedPaymentCharge ?? 0) + (v.interest ?? 0) - v.netPayable!) > tol;

  // R2 partial: a reading or kWh that its counterparts cannot confirm is at most B. A field counts as a counterpart
  // when the bill should carry it (it is not "not applicable") but it was not read. This stops a stray number read
  // from the wrong row (a "Bill Period: 1.03 Month(s)" under the readings header) from being graded A on its own.
  const unreadCounterpart = (k: keyof BillValues) => v[k] === null && !notApplicable.has(k);
  const meterKeys: (keyof BillValues)[] = ["prevReading", "presentReading", "kwh"];
  // An unread multiplying factor also leaves R2 unable to run, so it counts as a missing counterpart too.
  const r2Unconfirmed = !r2Checked && [...meterKeys, "multiplyingFactor" as const].some(unreadCounterpart);
  // Readings run forward: a present reading below the previous one is wrong for one of them (meter replacement or
  // rollover bills need a person anyway).
  const readingsBackwards = p0 !== null && p1 !== null && p1 < p0;
  // R1 did not confirm the charges (a component unreadable, or no net payable or current bill to compare with) and a
  // required charge read as 0: a zero is what a stray rate-table or empty column yields, and nothing on the bill
  // confirms it, so it is at most B.
  const r1Confirms = sum !== null && (r1MatchesCurrent || (v.netPayable !== null && !r1Fails));
  const zeroUnconfirmed = (k: keyof BillValues) => !r1Confirms && COMPONENT_KEYS.includes(k) && v[k] === 0 && required.includes(k);

  return fields.map((f) => {
    if (notApplicable.has(f.key)) return { ...f, value: null, grade: "A", notApplicable: true };
    let grade: Grade;
    if (f.value === null) grade = "C";
    else if (f.confidence >= 80 && formatValid(f)) grade = "A";
    else if (f.confidence >= 55) grade = "B";
    else grade = "C";
    if (grade === "A" && ((r1Fails && AMOUNT_KEYS.includes(f.key)) || (r2Fails && READING_KEYS.includes(f.key)))) grade = "B";
    if (grade === "A" && totalFails && ["currentBillAmount", "arrears", "netPayable"].includes(f.key)) grade = "B";
    if (grade === "A" && implausible(f.key, v, supplier)) grade = "B";
    if (grade === "A" && r2Unconfirmed && meterKeys.includes(f.key) && f.value !== null) grade = "B";
    if (grade === "A" && zeroUnconfirmed(f.key)) grade = "B";
    if (readingsBackwards && (f.key === "prevReading" || f.key === "presentReading")) grade = "C";
    // A value read from a table column (row below its header) is A only when R2 confirms it, or when it comes from a
    // digital PDF text layer, where the column position is exact rather than estimated from pixels.
    // The current bill amount is also confirmed when the charges add up to it exactly (R1, above).
    // So is a value that a separate label-beside read elsewhere on the bill gave too (`agreed`).
    const confirmed = (READING_KEYS.includes(f.key) && r2Checked && !r2Fails) || (f.key === "currentBillAmount" && r1MatchesCurrent)
      || f.agreed === true;
    if (grade === "A" && f.column && !f.digital && !confirmed) grade = "B";
    return { ...f, grade, notApplicable: false };
  });
}

const RANK: Record<Grade, number> = { A: 0, B: 1, C: 2 };

/** Worst field grade. */
export function billGrade(fields: { grade: Grade }[]): Grade {
  return fields.reduce<Grade>((worst, f) => (RANK[f.grade] > RANK[worst] ? f.grade : worst), "A");
}
