export type SupplierCode = "AEML" | "TPCD" | "BEST" | "MSEDCL";
export type SupplyType = "LT" | "HT";
export type BillState = "S0" | "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "HELD" | "DISPUTED" | "CANCELLED";
export type RoleCode = "CLERK" | "HEAD_CLERK" | "JE" | "AE" | "EE" | "ACCOUNTS" | "CHIEF" | "ANALYST" | "ADMIN" | "DMC" | "AMC";
export type Grade = "A" | "B" | "C";
export type Severity = "critical" | "major" | "advisory";
export type RuleCode = "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8" | "R9" | "R10" | "R11" | "R12";
/**
 * Data scope of a signed-in user (v14): corporation (EBRM admin) sees all; "department" = a Head of
 * Department or department AO (value = department code); "office" = office roles and ward AOs
 * (value = office code). "zone" is legacy (pre-v14 personas) and is never issued any more.
 */
export type ScopeType = "corporation" | "department" | "office" | "zone";
export interface Scope { type: ScopeType; value: string | null }

/** Values read from (or entered for) one bill. null = not present / unreadable. */
export interface BillValues {
  consumerNo: string | null;
  billNo: string | null;
  billDate: string | null;        // ISO yyyy-mm-dd
  billingMonth: string | null;    // yyyy-mm
  dueDate: string | null;         // ISO
  ppdDate: string | null;         // ISO, prompt payment discount last date
  tariffCategory: string | null;
  consumerName?: string | null;
  address?: string | null;
  sanctionedLoadKw: number | null;
  connectedLoadKw?: number | null;
  contractDemandKva: number | null;
  billedDemandKva?: number | null;
  meterNo: string | null;
  prevReading: number | null;
  presentReading: number | null;
  multiplyingFactor: number | null;
  kwh: number | null;
  kvah: number | null;
  rkvah?: number | null;
  mdKva: number | null;
  pf: number | null;
  loadFactorPct?: number | null;
  energyCharge: number | null;
  fixedCharge: number | null;
  wheelingCharge: number | null;
  fac: number | null;
  electricityDuty: number | null;
  taxOnSale: number | null;
  pfAdjustment: number | null;    // + penalty, − incentive
  todCharge?: number | null;
  delayedPaymentCharge?: number | null;
  interest?: number | null;
  arrears: number | null;
  currentBillAmount?: number | null;
  netPayable: number | null;
  ppdDiscount: number | null;     // discount available if paid by ppdDate (not included in netPayable)
  amountByDiscountDate?: number | null;
  amountAfterDueDate?: number | null;
}

export const BILL_VALUE_KEYS = [
  "consumerNo","billNo","billDate","billingMonth","dueDate","ppdDate","tariffCategory","consumerName","address",
  "sanctionedLoadKw","connectedLoadKw","contractDemandKva","billedDemandKva","meterNo","prevReading","presentReading",
  "multiplyingFactor","kwh","kvah","rkvah","mdKva","pf","loadFactorPct",
  "energyCharge","fixedCharge","wheelingCharge","fac","electricityDuty","taxOnSale","pfAdjustment","arrears",
  "todCharge","delayedPaymentCharge","interest","currentBillAmount","netPayable","ppdDiscount",
  "amountByDiscountDate","amountAfterDueDate",
] as const satisfies readonly (keyof BillValues)[];

export function emptyBillValues(): BillValues {
  return Object.fromEntries(BILL_VALUE_KEYS.map((k) => [k, null])) as unknown as BillValues;
}
