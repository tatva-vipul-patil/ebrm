import type { BillValues, SupplierCode } from "@/domain/types";

export type Key = keyof BillValues;
export type Verdict = "confirmed" | "consistent" | "conflict" | "implausible" | "missing" | "notApplicable";
export type Outcome = "pass" | "fail" | "skip";
/** `keys` are the fields a failure blames; `lifts` are the fields a pass may confirm (closures only, see checks.ts). */
export interface TruthCheck { id: string; title: string; keys: Key[]; lifts: Key[]; outcome: Outcome; detail: string }
export interface FieldTruth { key: Key; verdict: Verdict; reasons: string[] }
export interface PreviousBill { billingMonth: string; presentReading: number | null; meterNo: string | null }
export interface ConnectionFacts {
  meterNo: string | null; sanctionedLoadKw: number | null; contractDemandKva: number | null; multiplyingFactor: number | null;
}
export interface TruthContext { supplier: SupplierCode | null; previous?: PreviousBill | null; connection?: ConnectionFacts | null }
export interface TruthResult { checks: TruthCheck[]; fields: FieldTruth[]; needsVlm: Key[] }
