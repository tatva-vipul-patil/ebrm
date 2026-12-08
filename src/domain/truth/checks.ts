import { ALWAYS_REQUIRED, SUPPLIER_REQUIRED } from "@/domain/ocr/grade";
import type { BillValues } from "@/domain/types";
import type { Key, TruthCheck, TruthContext } from "./types";

const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
const r2 = (x: number) => Math.round(x * 100) / 100;
const check = (id: string, title: string, keys: Key[], lifts: Key[], outcome: TruthCheck["outcome"], detail: string): TruthCheck =>
  ({ id, title, keys, lifts, outcome, detail });
const monthOf = (iso: string) => iso.slice(0, 7);
const monthIndex = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));
const prevMonth = (ym: string) => { const [y, m] = ym.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; };
const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
/** A sum proves something only when at least two different non-zero amounts take part (5000 + 0 = 5000 proves nothing). */
const closesOnTwo = (terms: number[]) => new Set(terms.filter((t) => t !== 0)).size >= 2;

/** The same component set as grade.ts componentSum (arrears excluded). */
const COMPONENTS: Key[] = ["energyCharge", "fixedCharge", "wheelingCharge", "fac", "electricityDuty", "taxOnSale", "pfAdjustment"];

export function charges(v: BillValues, ctx: TruthContext, na: Set<Key>): TruthCheck {
  const id = "T-CHARGES", title = "Charges add up to the current bill";
  const cur = n(v.currentBillAmount);
  const present = COMPONENTS.filter((k) => n(v[k]) !== null);
  const keys: Key[] = [...present, ...(n(v.todCharge) !== null ? ["todCharge" as Key] : []), "currentBillAmount"];
  const lifts: Key[] = ["currentBillAmount"];
  const required = (ctx.supplier ? SUPPLIER_REQUIRED[ctx.supplier] : ALWAYS_REQUIRED).filter((k) => COMPONENTS.includes(k));
  if (required.some((k) => n(v[k]) === null && !na.has(k))) return check(id, title, keys, lifts, "skip", "a required charge was not read");
  if (cur === null) {
    // No printed current bill: compare the charges plus arrears with the amount payable instead.
    const arr = n(v.arrears), net = n(v.netPayable);
    const dpc = n(v.delayedPaymentCharge), intr = n(v.interest), tod = n(v.todCharge);
    const altKeys: Key[] = [...present, ...(tod !== null ? ["todCharge" as Key] : []), "arrears",
      ...(dpc !== null ? ["delayedPaymentCharge" as Key] : []), ...(intr !== null ? ["interest" as Key] : []), "netPayable"];
    if (arr === null || net === null || present.length < 2) return check(id, title, altKeys, ["netPayable"], "skip", "not enough charges read");
    const parts = present.map((k) => n(v[k])!).concat(tod ?? [], arr, dpc ?? [], intr ?? []);
    if (parts.every((t) => t === 0) && net === 0) return check(id, title, altKeys, ["netPayable"], "skip", "all zero");
    const sum = r2(parts.reduce((s, t) => s + t, 0));
    const ok = near(sum, net, Math.max(1, Math.abs(net) * 0.01));
    // A wide-tolerance pass is a pass but confirms nothing; only a closure within one rupee lifts.
    const tight = near(sum, net, 1) && closesOnTwo(parts);
    return check(id, title, altKeys, ok && tight ? ["netPayable"] : [], ok ? "pass" : "fail",
      `${parts.join(" + ")} = ${sum}${ok ? " = " : " is not "}amount payable ${net}`);
  }
  if (present.length < 2) return check(id, title, keys, lifts, "skip", "not enough charges read");
  const terms = present.map((k) => n(v[k])!).concat(n(v.todCharge) ?? []);
  if (terms.every((t) => t === 0) && cur === 0) return check(id, title, keys, lifts, "skip", "all zero");
  const sum = r2(terms.reduce((s, t) => s + t, 0));
  const ppd = n(v.ppdDiscount);
  const ok = near(sum, cur, 1) || (ppd !== null && near(sum - ppd, cur, 1));
  return check(id, title, keys, ok && closesOnTwo(terms) ? lifts : [], ok ? "pass" : "fail",
    `${terms.join(" + ")} = ${sum}${ok ? " = " : " is not "}current bill ${cur}`);
}

/**
 * `currentConfirmed`: T-CHARGES closed tightly on the current bill in the same judgement. Only then can the total
 * prove the arrears too; otherwise a shifted pair (current printed as arrears and back) still adds up, so the arrears
 * are not lifted, and nothing is when the current bill and the arrears are the same amount.
 */
export function total(v: BillValues, ctx: TruthContext, currentConfirmed: boolean): TruthCheck {
  const id = "T-TOTAL", title = "Current bill and arrears add up to the amount payable";
  const keys: Key[] = ["currentBillAmount", "arrears", "netPayable"];
  const cur = n(v.currentBillAmount), arr = n(v.arrears), net = n(v.netPayable);
  if (cur === null || arr === null || net === null) return check(id, title, keys, keys, "skip", "a total was not read");
  if (cur === 0 && arr === 0 && net === 0) return check(id, title, keys, keys, "skip", "all zero");
  const tol = Math.max(1, Math.abs(net) * 0.01);
  const extra = (n(v.delayedPaymentCharge) ?? 0) + (n(v.interest) ?? 0);
  const rounded = Math.floor((cur + arr) / 10) * 10;
  // AEML rounds the amount payable down to the ten rupees; no other supplier does.
  const roundSum = ctx.supplier === "AEML" && net !== 0 && cur + arr >= 10 && near(rounded, net, 0.005);
  const ok = near(cur + arr, net, tol) || near(cur + arr + extra, net, tol) || roundSum;
  // Only a tight closure confirms: within one rupee, or the exact AEML round sum.
  const plain = near(cur + arr, net, 1) || roundSum;
  const withExtra = !plain && near(cur + arr + extra, net, 1);
  const terms = withExtra ? [cur, arr, n(v.delayedPaymentCharge) ?? 0, n(v.interest) ?? 0] : [cur, arr];
  const tight = (plain || withExtra) && closesOnTwo(terms);
  const lifts: Key[] = !tight ? [] : currentConfirmed ? keys : cur !== arr ? ["netPayable"] : [];
  return check(id, title, keys, ok ? lifts : [], ok ? "pass" : "fail",
    `${cur} + ${arr}${extra ? ` + ${r2(extra)}` : ""} = ${r2(cur + arr + extra)}${ok ? " matches" : " does not match"} amount payable ${net}`);
}

export function readings(v: BillValues): TruthCheck {
  const id = "T-READINGS", title = "Readings multiplied by the factor give the units";
  const keys: Key[] = ["prevReading", "presentReading", "multiplyingFactor", "kwh"];
  const p0 = n(v.prevReading), p1 = n(v.presentReading), mf = n(v.multiplyingFactor), kwh = n(v.kwh);
  if (p0 === null || p1 === null || mf === null || kwh === null) return check(id, title, keys, keys, "skip", "a reading was not read");
  if (p0 === 0 && p1 === 0 && kwh === 0) return check(id, title, keys, keys, "skip", "all zero");
  const calc = r2((p1 - p0) * mf);
  const ok = near(calc, kwh, 1);
  // No consumption proves nothing: equal readings and zero units agree whatever the factor.
  const lifts = ok && p1 !== p0 && kwh !== 0 ? keys : [];
  return check(id, title, keys, lifts, ok ? "pass" : "fail", `(${p1} - ${p0}) x ${mf} = ${calc}${ok ? " = " : " is not "}${kwh} units`);
}

export function readOrder(v: BillValues): TruthCheck {
  const id = "T-READ-ORDER", title = "Present reading is not below the previous reading";
  const keys: Key[] = ["prevReading", "presentReading"];
  const p0 = n(v.prevReading), p1 = n(v.presentReading);
  if (p0 === null || p1 === null) return check(id, title, keys, [], "skip", "a reading was not read");
  return check(id, title, keys, [], p1 >= p0 ? "pass" : "fail", `present ${p1} is ${p1 >= p0 ? "not below" : "below"} previous ${p0}`);
}

export function dates(v: BillValues): TruthCheck {
  const id = "T-DATES", title = "Bill date, prompt-payment date and due date are in order";
  const keys: Key[] = ["billDate", "dueDate", "ppdDate"];
  if (!v.billDate || !v.dueDate) return check(id, title, keys, [], "skip", "bill or due date not read");
  let ok = v.billDate <= v.dueDate;
  let detail = `bill ${v.billDate} is ${ok ? "not after" : "after"} due ${v.dueDate}`;
  if (v.ppdDate) {
    const ppdOk = v.billDate <= v.ppdDate && v.ppdDate <= v.dueDate;
    ok = ok && ppdOk;
    detail += `; prompt-payment ${v.ppdDate} is ${ppdOk ? "between them" : "outside them"}`;
  }
  return check(id, title, keys, [], ok ? "pass" : "fail", detail);
}

export function month(v: BillValues): TruthCheck {
  const id = "T-MONTH", title = "Billing month is at or just before the bill date";
  const keys: Key[] = ["billingMonth", "billDate"];
  if (!v.billingMonth || !v.billDate || !/^\d{4}-\d{2}$/.test(v.billingMonth) || !/^\d{4}-\d{2}-\d{2}/.test(v.billDate))
    return check(id, title, keys, [], "skip", "month or bill date not read in a usable form");
  const d = monthIndex(monthOf(v.billDate)) - monthIndex(v.billingMonth);
  const ok = d >= 0 && d <= 2;
  return check(id, title, keys, [], ok ? "pass" : "fail", `billing month ${v.billingMonth} is ${d} month(s) before bill date ${v.billDate}`);
}

export function payOrder(v: BillValues): TruthCheck {
  const id = "T-PAY-ORDER", title = "Discount, payable and late amounts are in order";
  const keys: Key[] = ["amountByDiscountDate", "netPayable", "amountAfterDueDate"];
  const net = n(v.netPayable), disc = n(v.amountByDiscountDate), late = n(v.amountAfterDueDate);
  if (net === null || (disc === null && late === null)) return check(id, title, keys, [], "skip", "amounts not read");
  const ref = Math.abs(net);
  const eps = 0.01;
  const discOk = disc === null || (disc <= net + eps && near(disc, net, 0.2 * ref));
  const lateOk = late === null || (late >= net - eps && near(late, net, 0.2 * ref));
  const ok = discOk && lateOk;
  return check(id, title, keys, [], ok ? "pass" : "fail",
    `${disc ?? "-"} <= ${net} <= ${late ?? "-"}${ok ? " and each is within 20% of the amount payable" : " does not hold"}`);
}

export function rate(v: BillValues): TruthCheck {
  const id = "T-RATE", title = "Energy rate per unit is plausible";
  const keys: Key[] = ["energyCharge", "kwh"];
  const e = n(v.energyCharge), kwh = n(v.kwh);
  if (e === null || kwh === null || kwh <= 0) return check(id, title, keys, [], "skip", "energy charge or units not usable");
  const r = r2(e / kwh);
  const ok = r >= 1 && r <= 30;
  return check(id, title, keys, [], ok ? "pass" : "fail", `${e} / ${kwh} = ${r} per unit${ok ? " is within" : " is outside"} 1 to 30`);
}

export function pf(v: BillValues): TruthCheck {
  const id = "T-PF", title = "Power factor is between 0 and 1";
  const p = n(v.pf);
  if (p === null) return check(id, title, ["pf"], [], "skip", "power factor not read");
  const ok = p > 0 && p <= 1;
  return check(id, title, ["pf"], [], ok ? "pass" : "fail", `power factor ${p} is ${ok ? "within" : "outside"} 0 to 1`);
}

export function prevReading(v: BillValues, ctx: TruthContext): TruthCheck {
  const id = "X-PREV-READING", title = "Previous reading equals last bill's present reading";
  const keys: Key[] = ["prevReading"];
  const p = ctx.previous, pr = n(v.prevReading);
  if (!p || n(p.presentReading) === null || pr === null || !v.billingMonth || p.billingMonth !== prevMonth(v.billingMonth))
    return check(id, title, keys, [], "skip", "no consecutive earlier bill to compare with");
  if (v.meterNo && p.meterNo && norm(v.meterNo) !== norm(p.meterNo))
    return check(id, title, keys, [], "skip", "meter changed since the last bill");
  const ok = near(p.presentReading!, pr, 0.5);
  // The previous bill is not verified evidence: a mismatch blames the reading, a match confirms nothing.
  return check(id, title, keys, [], ok ? "pass" : "fail",
    `last bill's present reading ${p.presentReading} ${ok ? "equals" : "differs from"} this previous reading ${pr}`);
}

export function meter(v: BillValues, ctx: TruthContext): TruthCheck {
  const id = "X-METER", title = "Meter number matches the connection";
  const known = [ctx.connection?.meterNo, ctx.previous?.meterNo].filter((x): x is string => !!x).map(norm);
  if (!v.meterNo || !known.length) return check(id, title, ["meterNo"], ["meterNo"], "skip", "no known meter to compare with");
  const ok = known.includes(norm(v.meterNo));
  return check(id, title, ["meterNo"], ["meterNo"], ok ? "pass" : "fail", `meter ${v.meterNo} ${ok ? "matches" : "does not match"} the known meter`);
}

function loadCheck(id: string, title: string, key: Key, master: number | null | undefined, v: BillValues): TruthCheck {
  const a = n(v[key]), b = n(master);
  if (a === null || b === null) return check(id, title, [key], [key], "skip", "no connection figure to compare with");
  const ok = near(a, b, 0.01);
  return check(id, title, [key], [key], ok ? "pass" : "fail", `${key} ${a} ${ok ? "equals" : "differs from"} connection ${b}`);
}

export function sanctionedLoad(v: BillValues, ctx: TruthContext): TruthCheck {
  return loadCheck("X-LOAD-SL", "Sanctioned load matches the connection", "sanctionedLoadKw", ctx.connection?.sanctionedLoadKw, v);
}

export function contractDemand(v: BillValues, ctx: TruthContext): TruthCheck {
  return loadCheck("X-LOAD-CD", "Contract demand matches the connection", "contractDemandKva", ctx.connection?.contractDemandKva, v);
}

export function factor(v: BillValues, ctx: TruthContext): TruthCheck {
  const id = "X-MF", title = "Multiplying factor matches the connection";
  const a = n(v.multiplyingFactor), b = n(ctx.connection?.multiplyingFactor);
  if (a === null || b === null) return check(id, title, ["multiplyingFactor"], ["multiplyingFactor"], "skip", "no connection factor to compare with");
  const ok = near(a, b, 0.001);
  return check(id, title, ["multiplyingFactor"], ["multiplyingFactor"], ok ? "pass" : "fail", `factor ${a} ${ok ? "equals" : "differs from"} connection factor ${b}`);
}

/** Keys blamed by a failing check: a passing check that touches any of them confirms nothing. */
export function blamedKeys(checks: TruthCheck[]): Set<Key> {
  return new Set(checks.filter((c) => c.outcome === "fail").flatMap((c) => c.keys));
}

/** Passing checks that may confirm their `lifts`: none of their keys is blamed by a failing check. */
export function confirmingChecks(checks: TruthCheck[]): TruthCheck[] {
  const blamed = blamedKeys(checks);
  return checks.filter((c) => c.outcome === "pass" && c.lifts.length > 0 && c.keys.every((k) => !blamed.has(k)));
}

export function allChecks(v: BillValues, ctx: TruthContext, na: Set<Key>): TruthCheck[] {
  const chargeCheck = charges(v, ctx, na);
  const rest = [readings(v), readOrder(v), dates(v), month(v), payOrder(v), rate(v), pf(v),
    prevReading(v, ctx), meter(v, ctx), sanctionedLoad(v, ctx), contractDemand(v, ctx), factor(v, ctx)];
  // The total may lift the arrears only when the charges confirm the current bill in this same judgement. The total
  // itself cannot blame anything when it passes, so the charges are judged against every other check first.
  const blamedElsewhere = blamedKeys([chargeCheck, ...rest, total(v, ctx, false)]);
  const currentConfirmed = chargeCheck.outcome === "pass" && chargeCheck.lifts.includes("currentBillAmount")
    && chargeCheck.keys.every((k) => !blamedElsewhere.has(k));
  return [chargeCheck, total(v, ctx, currentConfirmed), ...rest];
}
