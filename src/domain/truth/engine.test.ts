import { describe, expect, it } from "vitest";
import { emptyBillValues, type BillValues } from "@/domain/types";
import type { GradedField } from "@/domain/ocr/grade";
import { judge, applyTruth } from "./engine";

const bill = (p: Partial<BillValues>): BillValues => ({ ...emptyBillValues(), ...p });
const graded = (v: BillValues, grade: "A" | "B" | "C" = "B", extra: Partial<GradedField> = {}): GradedField[] =>
  (Object.keys(v) as (keyof BillValues)[]).map((key) => ({ key, labelFound: true, raw: v[key] == null ? null : String(v[key]),
    value: v[key] as never, confidence: v[key] == null ? 0 : 90, page: 1, bbox: null, grade: v[key] == null ? "C" : grade,
    notApplicable: false, ...extra }));
const verdict = (r: ReturnType<typeof judge>, k: keyof BillValues) => r.fields.find((f) => f.key === k)!.verdict;
const gradeOf = (f: GradedField[], k: keyof BillValues) => f.find((x) => x.key === k)!.grade;
const outcome = (r: ReturnType<typeof judge>, id: string) => r.checks.find((c) => c.id === id)!.outcome;

describe("judge", () => {
  const v = bill({ fixedCharge: 475, wheelingCharge: 3217.14, energyCharge: 6236.64, fac: 0, electricityDuty: 0, taxOnSale: 373.76,
    currentBillAmount: 10302.54, arrears: -37.89, netPayable: 10260, prevReading: 3857, presentReading: 4955, multiplyingFactor: 1,
    kwh: 1098, billDate: "2025-05-06", dueDate: "2025-05-27", billingMonth: "2025-04" });
  it("confirms only what a closure proves; components and dates stay consistent", () => {
    const r = judge(graded(v), v, { supplier: "AEML" });
    for (const k of ["currentBillAmount", "netPayable", "kwh", "prevReading", "presentReading"] as const)
      expect(verdict(r, k), k).toBe("confirmed");
    for (const k of ["energyCharge", "wheelingCharge", "dueDate"] as const) expect(verdict(r, k), k).toBe("consistent");
    expect(r.needsVlm).not.toContain("energyCharge");
  });
  it("blames every component of a failing sum and sends them to the VLM", () => {
    const bad = { ...v, wheelingCharge: 6236.64, energyCharge: 3217.14 }; // swapped rows: the sum still closes
    const r = judge(graded(bad), bad, { supplier: "AEML" });
    expect(verdict(r, "wheelingCharge")).toBe("consistent");
    const off = { ...v, wheelingCharge: 475 };
    const r2 = judge(graded(off), off, { supplier: "AEML" });
    expect(verdict(r2, "wheelingCharge")).toBe("conflict");
    expect(r2.needsVlm).toEqual(expect.arrayContaining(["wheelingCharge", "energyCharge", "currentBillAmount"]));
  });
  it("skips a closure whose terms are all zero (no coincidental confirmation)", () => {
    const z = bill({ energyCharge: 0, fixedCharge: 0, wheelingCharge: 0, fac: 0, electricityDuty: 0, taxOnSale: 0, currentBillAmount: 0 });
    const r = judge(graded(z), z, { supplier: "TPCD" });
    expect(outcome(r, "T-CHARGES")).toBe("skip");
    expect(verdict(r, "energyCharge")).toBe("consistent");
  });
  it("skips the charge sum when a required component was not read, unless it is not applicable", () => {
    const part = { ...v, wheelingCharge: null };
    expect(outcome(judge(graded(part), part, { supplier: "AEML" }), "T-CHARGES")).toBe("skip");
    const f = graded(part).map((x) => (x.key === "wheelingCharge" ? { ...x, notApplicable: true } : x));
    const r = judge(f, part, { supplier: "AEML" });
    expect(outcome(r, "T-CHARGES")).toBe("fail"); // 475+6236.64+373.76 != 10302.54
    expect(verdict(r, "wheelingCharge")).toBe("notApplicable");
  });
  it("A9: without a current bill, charges plus arrears are compared with the amount payable", () => {
    const base = { ...v, currentBillAmount: null, arrears: 0, netPayable: 10302.54 };
    const ok = judge(graded(base), base, { supplier: "AEML" });
    expect(outcome(ok, "T-CHARGES")).toBe("pass");
    expect(verdict(ok, "netPayable")).toBe("confirmed");
    expect(verdict(ok, "energyCharge")).toBe("consistent");
    const bad = { ...base, netPayable: 9000 };
    const r = judge(graded(bad), bad, { supplier: "AEML" });
    expect(outcome(r, "T-CHARGES")).toBe("fail");
    expect(verdict(r, "netPayable")).toBe("conflict");
    const noArr = { ...base, arrears: null };
    expect(outcome(judge(graded(noArr), noArr, { supplier: "AEML" }), "T-CHARGES")).toBe("skip");
  });
  it("a wide-tolerance total passes but confirms nothing", () => {
    const w = bill({ currentBillAmount: 10000, arrears: 50, netPayable: 10100 }); // 10050 vs 10100: inside 1%, outside Rs 1
    const r = judge(graded(w), w, { supplier: null });
    expect(outcome(r, "T-TOTAL")).toBe("pass");
    expect(verdict(r, "arrears")).toBe("consistent");
    const f = graded(w, "B");
    expect(gradeOf(applyTruth(f, r), "arrears")).toBe("B");
    expect(gradeOf(applyTruth(f, r), "netPayable")).toBe("B");
    // F1: a tight total without the charges proving the current bill confirms the current bill and payable, not the arrears.
    const tight = { ...w, netPayable: 10050 };
    const rt = judge(graded(tight), tight, { supplier: null });
    expect(verdict(rt, "arrears")).toBe("consistent");
    expect(verdict(rt, "netPayable")).toBe("confirmed");
  });
  it("A9 wide-tolerance pass confirms nothing", () => {
    const base = { ...v, currentBillAmount: null, arrears: 0, netPayable: 10310 }; // 7.46 off, inside 1%
    const r = judge(graded(base), base, { supplier: "AEML" });
    expect(outcome(r, "T-CHARGES")).toBe("pass");
    expect(verdict(r, "netPayable")).toBe("consistent");
  });
  it("round sum needs a non-zero payable and at least Rs 10", () => {
    const z = bill({ currentBillAmount: 5, arrears: 0, netPayable: 0 });
    expect(outcome(judge(graded(z), z, { supplier: null }), "T-TOTAL")).toBe("fail");
  });
  it("unknown supplier: a partial bill skips the charge sum without blame", () => {
    const p = { ...v, energyCharge: null };
    const r = judge(graded(p), p, { supplier: null });
    expect(outcome(r, "T-CHARGES")).toBe("skip");
    expect(verdict(r, "wheelingCharge")).toBe("consistent");
  });
  it("T-MONTH skips on malformed months; X-PREV-READING skips on a meter change", () => {
    const m = bill({ billingMonth: "Apr-2025", billDate: "2025-05-06" });
    expect(outcome(judge(graded(m), m, { supplier: null }), "T-MONTH")).toBe("skip");
    const mc = { ...v, meterNo: "M1" };
    const r = judge(graded(mc), mc, { supplier: "AEML", previous: { billingMonth: "2025-03", presentReading: 3800, meterNo: "m 2" } });
    expect(outcome(r, "X-PREV-READING")).toBe("skip");
    expect(verdict(r, "prevReading")).not.toBe("conflict");
  });
  it("missing values are missing and go to the VLM; not-applicable ones do not", () => {
    const m = bill({ consumerNo: "152217399" });
    const f = graded(m).map((x) => (x.key === "mdKva" ? { ...x, notApplicable: true } : x));
    const r = judge(f, m, { supplier: "AEML" });
    expect(verdict(r, "billingMonth")).toBe("missing");
    expect(r.needsVlm).toContain("billingMonth");
    expect(r.needsVlm).not.toContain("mdKva");
    expect(r.needsVlm).not.toContain("address");
  });
  it("cross-bill: previous present reading must equal this previous reading in the next month", () => {
    const ok = judge(graded(v), v, { supplier: "AEML", previous: { billingMonth: "2025-03", presentReading: 3857, meterNo: null } });
    expect(outcome(ok, "X-PREV-READING")).toBe("pass");
    const bad = judge(graded(v), v, { supplier: "AEML", previous: { billingMonth: "2025-03", presentReading: 3800, meterNo: null } });
    expect(verdict(bad, "prevReading")).toBe("conflict");
    const gap = judge(graded(v), v, { supplier: "AEML", previous: { billingMonth: "2025-01", presentReading: 3800, meterNo: null } });
    expect(outcome(gap, "X-PREV-READING")).toBe("skip");
  });
  it("T-DATES: ppdDate is optional and checked only when present", () => {
    const base = bill({ billDate: "2025-05-06", dueDate: "2025-05-27" });
    expect(outcome(judge(graded(base), base, { supplier: null }), "T-DATES")).toBe("pass");
    const okPpd = { ...base, ppdDate: "2025-05-15" };
    expect(outcome(judge(graded(okPpd), okPpd, { supplier: null }), "T-DATES")).toBe("pass");
    const badPpd = { ...base, ppdDate: "2025-06-15" };
    const r = judge(graded(badPpd), badPpd, { supplier: null });
    expect(outcome(r, "T-DATES")).toBe("fail");
    expect(verdict(r, "ppdDate")).toBe("conflict");
    const noDue = bill({ billDate: "2025-05-06", ppdDate: "2025-05-15" });
    expect(outcome(judge(graded(noDue), noDue, { supplier: null }), "T-DATES")).toBe("skip");
  });
  it("X-MF, X-METER and X-LOAD compare with the connection", () => {
    const m = bill({ multiplyingFactor: 2, meterNo: "AB 12", sanctionedLoadKw: 10 });
    const r = judge(graded(m), m, { supplier: null, connection: { meterNo: "ab12", sanctionedLoadKw: 10, contractDemandKva: null, multiplyingFactor: 1 } });
    expect(outcome(r, "X-MF")).toBe("fail");
    expect(outcome(r, "X-METER")).toBe("pass");
    expect(outcome(r, "X-LOAD-SL")).toBe("pass");
    expect(outcome(r, "X-LOAD-CD")).toBe("skip");
    expect(verdict(r, "multiplyingFactor")).toBe("conflict");
  });
});

describe("applyTruth", () => {
  const v = bill({ fixedCharge: 475, energyCharge: 9525, electricityDuty: 0, currentBillAmount: 10000, arrears: 0, netPayable: 10000 });
  const ctx = { supplier: "TPCD" as const };
  it("lifts B to A only through a passing closure, lowers A to B on conflict, never touches C", () => {
    const f = graded(v, "B");
    const out = applyTruth(f, judge(f, v, ctx));
    expect(gradeOf(out, "currentBillAmount")).toBe("A");
    expect(gradeOf(out, "energyCharge")).toBe("B");
    const bad = { ...v, energyCharge: 9000 };
    const fa = graded(bad, "A");
    const out2 = applyTruth(fa, judge(fa, bad, ctx));
    expect(gradeOf(out2, "energyCharge")).toBe("B");
    expect(gradeOf(out2, "billNo")).toBe("C");
  });
  it("does not mutate its input", () => {
    const f = graded(v, "B");
    applyTruth(f, judge(f, v, ctx));
    expect(gradeOf(f, "currentBillAmount")).toBe("B");
  });
  it("agreement alone does not lift B to A", () => {
    const one = bill({ billNo: "123" });
    const f = graded(one, "B", { agreed: true });
    expect(gradeOf(applyTruth(f, judge(f, one, ctx)), "billNo")).toBe("B");
  });
  it("guard: a column read is lifted by T-TOTAL but not by T-CHARGES alone", () => {
    const noTotal = { ...v, arrears: null, netPayable: null };
    const f1 = graded(noTotal, "B", { column: true });
    const r1 = judge(f1, noTotal, ctx);
    expect(outcome(r1, "T-CHARGES")).toBe("pass");
    expect(gradeOf(applyTruth(f1, r1), "currentBillAmount")).toBe("B");
    // T-TOTAL needs two non-zero terms (F3), so this bill carries arrears.
    const withArrears = { ...v, arrears: 500, netPayable: 10500 };
    const f2 = graded(withArrears, "B", { column: true });
    expect(gradeOf(applyTruth(f2, judge(f2, withArrears, ctx)), "currentBillAmount")).toBe("A");
  });
  it("guard: a zero value never lifts", () => {
    const m = bill({ prevReading: 0, presentReading: 100, multiplyingFactor: 1, kwh: 100 });
    const f = graded(m, "B");
    const out = applyTruth(f, judge(f, m, ctx));
    expect(gradeOf(out, "presentReading")).toBe("A");
    expect(gradeOf(out, "prevReading")).toBe("B");
  });
  it("guard: low confidence never lifts", () => {
    const f = graded(v, "B").map((x) => (x.key === "currentBillAmount" ? { ...x, confidence: 70 } : x));
    expect(gradeOf(applyTruth(f, judge(f, v, ctx)), "currentBillAmount")).toBe("B");
  });
  it("guard: a field confirmed only by T-DATES is not lifted", () => {
    const d = bill({ billDate: "2025-05-06", dueDate: "2025-05-27" });
    const f = graded(d, "B");
    const r = judge(f, d, ctx);
    expect(outcome(r, "T-DATES")).toBe("pass");
    expect(verdict(r, "dueDate")).toBe("consistent");
    expect(gradeOf(applyTruth(f, r), "dueDate")).toBe("B");
  });
});

describe("VLM metadata (A6)", () => {
  const v = bill({ fixedCharge: 475, energyCharge: 9525, electricityDuty: 0, currentBillAmount: 10000, arrears: 0, netPayable: 10000 });
  const ctx = { supplier: "TPCD" as const };
  it("vlmAgreed confirms like agreed, with its own reason, but never lifts", () => {
    const one = bill({ billNo: "123" });
    const f = graded(one, "B", { vlmAgreed: true });
    const r = judge(f, one, ctx);
    expect(verdict(r, "billNo")).toBe("confirmed");
    expect(r.fields.find((x) => x.key === "billNo")!.reasons).toEqual(["OCR and VLM read the same"]);
    expect(gradeOf(applyTruth(f, r), "billNo")).toBe("B");
  });
  it("vlmNote is appended to the reasons, so the disagreement survives re-judging", () => {
    const bad = { ...v, energyCharge: 9000 };
    const f = graded(bad, "C").map((x) => (x.key === "energyCharge" ? { ...x, vlmNote: "VLM read 9100" } : x));
    const reasons = judge(f, bad, ctx).fields.find((x) => x.key === "energyCharge")!.reasons;
    expect(reasons.at(-1)).toBe("VLM read 9100");
    expect(reasons.length).toBeGreaterThan(1);
  });
  it("a VLM value (confidence 70) lifts only through a closure that lifts its key", () => {
    const f = graded(v, "B").map((x) => (["currentBillAmount", "energyCharge"].includes(x.key) ? { ...x, confidence: 70, source: "vlm" as const } : x));
    const out = applyTruth(f, judge(f, v, ctx));
    expect(gradeOf(out, "currentBillAmount")).toBe("A");
    expect(gradeOf(out, "energyCharge")).toBe("B");
    const off = { ...v, currentBillAmount: 10500, netPayable: 10500 }; // T-TOTAL closes, T-CHARGES fails
    const f2 = graded(off, "B").map((x) => (x.key === "currentBillAmount" ? { ...x, confidence: 70, source: "vlm" as const } : x));
    expect(gradeOf(applyTruth(f2, judge(f2, off, ctx)), "currentBillAmount")).toBe("C"); // F8: a VLM value in conflict is C
  });
});

describe("final review fixes", () => {
  const vlmF = (f: GradedField[], keys: (keyof BillValues)[]) =>
    f.map((x) => (keys.includes(x.key) ? { ...x, confidence: 70, source: "vlm" as const } : x));

  it("F1: a pass confirms nothing when a failing check blames one of its keys; arrears need the charges", () => {
    const m = bill({ energyCharge: 4000, fixedCharge: 500, currentBillAmount: 500, arrears: 4500, netPayable: 5000 });
    const f = graded(m, "B", { column: true });
    const r = judge(f, m, { supplier: null });
    expect(outcome(r, "T-CHARGES")).toBe("fail");
    expect(outcome(r, "T-TOTAL")).toBe("pass");
    expect(r.checks.find((c) => c.id === "T-TOTAL")!.lifts).not.toContain("arrears");
    expect(verdict(r, "arrears")).toBe("consistent");
    expect(verdict(r, "currentBillAmount")).toBe("conflict");
    const out = applyTruth(f, r);
    for (const k of ["arrears", "currentBillAmount", "netPayable"] as const) expect(gradeOf(out, k), k).toBe("B");
  });
  it("F1: the total lifts the arrears when the charges confirm the current bill, and nothing when current equals arrears", () => {
    const ok = bill({ energyCharge: 4000, fixedCharge: 500, currentBillAmount: 4500, arrears: 500, netPayable: 5000 });
    const r = judge(graded(ok), ok, { supplier: null });
    expect(r.checks.find((c) => c.id === "T-TOTAL")!.lifts).toEqual(["currentBillAmount", "arrears", "netPayable"]);
    expect(verdict(r, "arrears")).toBe("confirmed");
    const same = bill({ currentBillAmount: 2500, arrears: 2500, netPayable: 5000 });
    const rs = judge(graded(same), same, { supplier: null });
    expect(outcome(rs, "T-TOTAL")).toBe("pass");
    expect(rs.checks.find((c) => c.id === "T-TOTAL")!.lifts).toEqual([]);
  });
  it("an unconfirmed current bill is not proven by the total alone (AEML, charges skipped)", () => {
    const m = bill({ energyCharge: 4000, fixedCharge: 500, currentBillAmount: 500, arrears: 4500, netPayable: 5000 });
    const f = graded(m, "B");
    const r = judge(f, m, { supplier: "AEML" });
    expect(outcome(r, "T-CHARGES")).toBe("skip");
    expect(outcome(r, "T-TOTAL")).toBe("pass");
    expect(r.checks.find((c) => c.id === "T-TOTAL")!.lifts).toEqual(["netPayable"]);
    const out = applyTruth(f, r);
    expect(gradeOf(out, "currentBillAmount")).toBe("B");
    expect(gradeOf(out, "arrears")).toBe("B");
  });
  it("F2: equal readings or zero units lift nothing", () => {
    const flat = bill({ prevReading: 1200, presentReading: 1200, multiplyingFactor: 5, kwh: 0 });
    const r = judge(graded(flat), flat, { supplier: null });
    expect(outcome(r, "T-READINGS")).toBe("pass");
    expect(r.checks.find((c) => c.id === "T-READINGS")!.lifts).toEqual([]);
    expect(verdict(r, "presentReading")).toBe("consistent");
  });
  it("F3: a sum with fewer than two different non-zero terms lifts nothing", () => {
    const t = bill({ currentBillAmount: 5000, arrears: 0, netPayable: 5000 });
    const rt = judge(graded(t), t, { supplier: null });
    expect(outcome(rt, "T-TOTAL")).toBe("pass");
    expect(rt.checks.find((c) => c.id === "T-TOTAL")!.lifts).toEqual([]);
    const c = bill({ energyCharge: 5000, fixedCharge: 0, electricityDuty: 0, currentBillAmount: 5000 });
    const rc = judge(graded(c), c, { supplier: "TPCD" });
    expect(outcome(rc, "T-CHARGES")).toBe("pass");
    expect(rc.checks.find((x) => x.id === "T-CHARGES")!.lifts).toEqual([]);
    expect(verdict(rc, "currentBillAmount")).toBe("consistent");
    const alt = bill({ energyCharge: 5000, fixedCharge: 0, electricityDuty: 0, arrears: 0, netPayable: 5000 });
    expect(judge(graded(alt), alt, { supplier: "TPCD" }).checks.find((x) => x.id === "T-CHARGES")!.lifts).toEqual([]);
  });
  it("F4: the round-sum rule is AEML only", () => {
    const t = bill({ currentBillAmount: 109, arrears: 0, netPayable: 100 });
    expect(outcome(judge(graded(t), t, { supplier: "TPCD" }), "T-TOTAL")).toBe("fail");
    const a = bill({ currentBillAmount: 109, arrears: 3, netPayable: 110 });
    expect(outcome(judge(graded(a), a, { supplier: "AEML" }), "T-TOTAL")).toBe("pass");
  });
  it("F5: sanctioned load and contract demand are judged separately", () => {
    const m = bill({ sanctionedLoadKw: 10, contractDemandKva: 99 });
    const r = judge(graded(m), m, { supplier: null, connection: { meterNo: null, sanctionedLoadKw: 10, contractDemandKva: 50, multiplyingFactor: null } });
    expect(outcome(r, "X-LOAD-SL")).toBe("pass");
    expect(outcome(r, "X-LOAD-CD")).toBe("fail");
    expect(verdict(r, "sanctionedLoadKw")).toBe("confirmed");
    expect(verdict(r, "contractDemandKva")).toBe("conflict");
  });
  it("F6: a matching previous bill confirms nothing", () => {
    const m = bill({ prevReading: 3857, billingMonth: "2025-04" });
    const r = judge(graded(m), m, { supplier: null, previous: { billingMonth: "2025-03", presentReading: 3857, meterNo: null } });
    expect(outcome(r, "X-PREV-READING")).toBe("pass");
    expect(r.checks.find((c) => c.id === "X-PREV-READING")!.lifts).toEqual([]);
    expect(verdict(r, "prevReading")).toBe("consistent");
  });
  it("F7: VLM values cannot prove each other", () => {
    const m = bill({ prevReading: 100, presentReading: 300, multiplyingFactor: 2, kwh: 400 });
    const f = vlmF(graded(m, "B"), ["prevReading", "presentReading", "multiplyingFactor", "kwh"]);
    const r = judge(f, m, { supplier: null });
    expect(verdict(r, "kwh")).toBe("confirmed");
    const out = applyTruth(f, r);
    for (const k of ["prevReading", "presentReading", "multiplyingFactor", "kwh"] as const) expect(gradeOf(out, k), k).toBe("B");
    // One OCR value in the closure is enough to lift the VLM ones.
    const mixed = vlmF(graded(m, "B"), ["presentReading"]);
    expect(gradeOf(applyTruth(mixed, judge(mixed, m, { supplier: null })), "presentReading")).toBe("A");
  });
  it("F8: applyTruth caps a VLM value in conflict and an OCR value the VLM disagreed with at C", () => {
    const m = bill({ energyCharge: 4000, fixedCharge: 500, currentBillAmount: 9000 });
    const f = vlmF(graded(m, "A"), ["currentBillAmount"]).map((x) => (x.key === "energyCharge" ? { ...x, vlmNote: "VLM read 4100" } : x));
    const out = applyTruth(f, judge(f, m, { supplier: null }));
    expect(gradeOf(out, "currentBillAmount")).toBe("C");
    expect(gradeOf(out, "energyCharge")).toBe("C");
    expect(gradeOf(out, "fixedCharge")).toBe("B");
  });
});
