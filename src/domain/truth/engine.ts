import type { GradedField } from "@/domain/ocr/grade";
import { BILL_VALUE_KEYS, type BillValues } from "@/domain/types";
import { allChecks, confirmingChecks } from "./checks";
import type { FieldTruth, Key, TruthContext, TruthResult } from "./types";

export const VLM_KEYS: Key[] = BILL_VALUE_KEYS.filter((k) => k !== "consumerName" && k !== "address");

export function judge(fields: GradedField[], v: BillValues, ctx: TruthContext): TruthResult {
  const na = new Set<Key>(fields.filter((f) => f.notApplicable).map((f) => f.key));
  const checks = allChecks(v, ctx, na);
  // A pass confirms nothing when a failing check blames any of its keys (the closure may be a coincidence of wrong values).
  const confirming = confirmingChecks(checks);
  const one = (f: GradedField): FieldTruth => {
    if (f.notApplicable) return { key: f.key, verdict: "notApplicable", reasons: [] };
    if (f.value === null) return { key: f.key, verdict: "missing", reasons: ["not read"] };
    const failed = checks.filter((c) => c.outcome === "fail" && c.keys.includes(f.key));
    if (failed.length) return { key: f.key, verdict: "conflict", reasons: failed.map((c) => c.detail) };
    const passed = confirming.filter((c) => c.lifts.includes(f.key));
    if (passed.length || f.agreed || f.vlmAgreed) {
      const why = passed.length ? passed.map((c) => c.detail) : [f.agreed ? "printed twice and both match" : "OCR and VLM read the same"];
      return { key: f.key, verdict: "confirmed", reasons: why };
    }
    if (f.grade === "C") return { key: f.key, verdict: "implausible", reasons: ["read poorly or in a wrong format"] };
    return { key: f.key, verdict: "consistent", reasons: [] };
  };
  // A kept OCR value the VLM disagreed with carries the VLM's reading in its reasons, on every re-judge.
  const out: FieldTruth[] = fields.map((f) => {
    const t = one(f);
    return f.vlmNote && t.verdict !== "notApplicable" ? { ...t, reasons: [...t.reasons, f.vlmNote] } : t;
  });
  const needsVlm = out
    .filter((t) => VLM_KEYS.includes(t.key) && (t.verdict === "missing" || t.verdict === "conflict" || t.verdict === "implausible"))
    .map((t) => t.key);
  return { checks, fields: out, needsVlm };
}

/** Checks whose confirmation is trusted even for a value read from a table column. */
const COLUMN_SAFE = (id: string) => id === "T-TOTAL" || id === "T-READINGS" || id.startsWith("X-");

/**
 * Grade adjustment from the verdicts. B lifts to A only through a passing closure that lifts the key and none of whose
 * keys is blamed elsewhere; A drops to B on conflict. A VLM value has no OCR confidence (it is set to 70), so only the
 * closure decides for it, and only a closure that also holds an OCR-read value (VLM values cannot prove each other);
 * agreement (printed twice, or OCR and VLM reading the same) never lifts.
 * Caps shared by the pipeline and the queue: a VLM value in conflict, and an OCR value the VLM disagreed with (it carries
 * `vlmNote`), are grade C.
 */
export function applyTruth(fields: GradedField[], t: TruthResult): GradedField[] {
  const verdicts = new Map(t.fields.map((x) => [x.key, x.verdict]));
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const checks = confirmingChecks(t.checks);
  const ocrWitness = (c: (typeof checks)[number], self: Key) =>
    c.keys.some((k) => k !== self && byKey.get(k)?.source !== "vlm" && byKey.get(k)?.value != null);
  return fields.map((f) => {
    const verdict = verdicts.get(f.key);
    if (f.notApplicable) return { ...f };
    if (f.source === "vlm" ? verdict === "conflict" : !!f.vlmNote) return { ...f, grade: "C" };
    if (f.value === null) return { ...f };
    if (verdict === "conflict" && f.grade === "A") return { ...f, grade: "B" };
    if (verdict === "confirmed" && f.grade === "B" && (f.confidence >= 80 || f.source === "vlm") && f.value !== 0) {
      let confirming = checks.filter((c) => c.lifts.includes(f.key));
      if (f.source === "vlm") confirming = confirming.filter((c) => ocrWitness(c, f.key));
      const usable = f.column ? confirming.some((c) => COLUMN_SAFE(c.id)) : confirming.length > 0;
      if (usable) return { ...f, grade: "A" };
    }
    return { ...f };
  });
}
