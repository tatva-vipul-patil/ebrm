import { emptyBillValues, type BillValues, type RuleCode, type SupplierCode, type SupplyType } from "./types";

export interface SampleConnectionSpec {
  consumerNo: string; supplier: SupplierCode; establishmentName: string; establishmentType: string;
  departmentCode: string; wardCode: string; supplyType: SupplyType; tariffCategory: string;
  sanctionedLoadKw: number; contractDemandKva: number | null; meterNo: string; multiplyingFactor: number; budgetHead: string;
}
export interface SampleBillSpec {
  id: string; file: string; supplier: SupplierCode; title: string; scenario: string;
  connection: SampleConnectionSpec | null;     // null => not in register (unmatched)
  values: BillValues;
  historyAvgKwh: number; historyAvgMd: number | null;
  lowContrastFields?: (keyof BillValues)[];
  expect: { rules: RuleCode[]; matched: boolean };
}

/** Net payable per EBRM convention: all components + arrears; PPD discount is shown separately. */
export function sampleNetPayable(v: BillValues): number {
  const parts = [v.energyCharge, v.fixedCharge, v.wheelingCharge, v.fac, v.electricityDuty, v.taxOnSale, v.pfAdjustment, v.arrears];
  return Math.round(parts.reduce<number>((s, x) => s + (x ?? 0), 0) * 100) / 100;
}

type AddedOcrKey = "consumerName" | "address" | "connectedLoadKw" | "billedDemandKva" | "rkvah" | "loadFactorPct" |
  "todCharge" | "delayedPaymentCharge" | "interest" | "currentBillAmount" | "amountByDiscountDate" | "amountAfterDueDate";
type Base = Omit<BillValues, "netPayable" | AddedOcrKey> & Partial<Pick<BillValues, AddedOcrKey>>;
function bill(b: Base, netOverride?: number): BillValues {
  const v = { ...emptyBillValues(), ...b, netPayable: 0 };
  v.netPayable = netOverride ?? sampleNetPayable(v);
  return v;
}
function charges(kwh: number, rate: number, fixed: number, extra: Partial<Base> = {}) {
  const energyCharge = Math.round(kwh * rate);
  const wheelingCharge = Math.round(kwh * 1.35);
  const fac = Math.round(kwh * 0.35);
  const electricityDuty = Math.round((energyCharge + fixed + wheelingCharge + fac) * 0.09);
  const taxOnSale = Math.round(kwh * 0.1804);
  return { energyCharge, fixedCharge: fixed, wheelingCharge, fac, electricityDuty, taxOnSale, pfAdjustment: 0, arrears: 0, ...extra };
}

export const SAMPLE_BILLS: SampleBillSpec[] = [
  {
    id: "S01", file: "S01-aeml-dispensary.png", supplier: "AEML", title: "Adani — Dispensary, Andheri (E)",
    scenario: "Clean bill: every field reads grade A, no exceptions",
    connection: { consumerNo: "102000451231", supplier: "AEML", establishmentName: "Municipal Dispensary, Marol", establishmentType: "DISPENSARY", departmentCode: "WARD", wardCode: "K/E", supplyType: "LT", tariffCategory: "LT-X(A) Public Services - Govt Edu & Hospitals", sanctionedLoadKw: 18, contractDemandKva: null, meterNo: "AE7731209", multiplyingFactor: 1, budgetHead: "2210-02-EL" },
    values: bill({ consumerName: "Municipal Dispensary, Marol, Mumbai", consumerNo: "102000451231", billNo: "AE2609-5512093", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(A) Public Services - Govt Edu & Hospitals", sanctionedLoadKw: 18, contractDemandKva: null, meterNo: "AE7731209", prevReading: 48213, presentReading: 49855, multiplyingFactor: 1, kwh: 1642, kvah: null, mdKva: null, pf: null, ppdDiscount: 190, ...charges(1642, 7.2, 540) }),
    historyAvgKwh: 1580, historyAvgMd: null, expect: { rules: [], matched: true },
  },
  {
    id: "S02", file: "S02-tpcd-wardoffice.png", supplier: "TPCD", title: "Tata Power — Ward Office K/W",
    scenario: "Clean bill from Tata Power layout",
    connection: { consumerNo: "900012345678", supplier: "TPCD", establishmentName: "K/West Ward Office, Andheri (W)", establishmentType: "WARD_OFFICE", departmentCode: "WARD", wardCode: "K/W", supplyType: "LT", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 45, contractDemandKva: null, meterNo: "TP0098812", multiplyingFactor: 1, budgetHead: "2059-01-EL" },
    values: bill({ consumerName: "K/West Ward Office, Andheri (W), Mumbai", consumerNo: "900012345678", billNo: "TPC/26/09/0081734", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: null, connectedLoadKw: 45, contractDemandKva: null, meterNo: "TP0098812", prevReading: 220417, presentReading: 226129, multiplyingFactor: 1, kwh: 5712, kvah: null, mdKva: null, pf: null, ppdDiscount: 640, ...charges(5712, 7.9, 1350) }),
    historyAvgKwh: 5500, historyAvgMd: null, expect: { rules: [], matched: true },
  },
  {
    id: "S03", file: "S03-best-school.png", supplier: "BEST", title: "BEST — Municipal School, Bandra (W)",
    scenario: "Clean bill from BEST layout",
    connection: { consumerNo: "200145678", supplier: "BEST", establishmentName: "Municipal Marathi School, Pali Hill", establishmentType: "SCHOOL", departmentCode: "WARD", wardCode: "H/W", supplyType: "LT", tariffCategory: "LT-X(A) Public Services - Govt Edu & Hospitals", sanctionedLoadKw: 22, contractDemandKva: null, meterNo: "BST4410987", multiplyingFactor: 1, budgetHead: "2202-01-EL" },
    values: bill({ consumerName: "Municipal Marathi School, Pali Hill, Mumbai", consumerNo: "200145678", billNo: "B09260045112", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(A) Public Services - Govt Edu & Hospitals", sanctionedLoadKw: 22, contractDemandKva: null, meterNo: "BST4410987", prevReading: 30551, presentReading: 32013, multiplyingFactor: 1, kwh: 1462, kvah: null, mdKva: null, pf: null, ppdDiscount: 160, ...charges(1462, 7.0, 660) }),
    historyAvgKwh: 1510, historyAvgMd: null, expect: { rules: [], matched: true },
  },
  {
    id: "S04", file: "S04-msedcl-pumping.png", supplier: "MSEDCL", title: "MSEDCL — Water Pumping Station, Dahisar (HT)",
    scenario: "HT bill with MD, PF and kVAh; PF 0.96 raises the amber power factor check (R5)",
    connection: { consumerNo: "170045001234", supplier: "MSEDCL", establishmentName: "Dahisar Water Pumping Station", establishmentType: "WATER_PUMPING", departmentCode: "HE", wardCode: "R/N", supplyType: "HT", tariffCategory: "HT-IV Public Water Works", sanctionedLoadKw: 850, contractDemandKva: 900, meterNo: "MS-HT-22817", multiplyingFactor: 100, budgetHead: "2215-01-EL" },
    values: bill({ consumerName: "Dahisar Water Pumping Station, Mumbai", consumerNo: "170045001234", billNo: "MSE/HT/2609/77120", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "HT-IV Public Water Works", sanctionedLoadKw: 850, contractDemandKva: 900, meterNo: "MS-HT-22817", prevReading: 81234, presentReading: 83210, multiplyingFactor: 100, kwh: 197600, kvah: 204700, mdKva: 802, pf: 0.965, ppdDiscount: 18900, ...charges(197600, 6.4, 900 * 500, { pfAdjustment: -12500 }) }),
    historyAvgKwh: 192000, historyAvgMd: 780, expect: { rules: ["R5"], matched: true },
  },
  {
    id: "S05", file: "S05-aeml-faint.png", supplier: "AEML", title: "Adani — Garden, Goregaon (faint print)",
    scenario: "Faint print on meter number and arrears: check them against the image and correct if needed",
    connection: { consumerNo: "102000451288", supplier: "AEML", establishmentName: "Aarey Road Municipal Garden", establishmentType: "GARDEN", departmentCode: "WARD", wardCode: "P/S", supplyType: "LT", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 10, contractDemandKva: null, meterNo: "AE6620481", multiplyingFactor: 1, budgetHead: "2059-01-EL" },
    values: bill({ consumerNo: "102000451288", billNo: "AE2609-5512377", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 10, contractDemandKva: null, meterNo: "AE6620481", prevReading: 11890, presentReading: 12604, multiplyingFactor: 1, kwh: 714, kvah: null, mdKva: null, pf: null, ppdDiscount: 85, ...charges(714, 7.9, 300, { arrears: 1260 }) }),
    historyAvgKwh: 700, historyAvgMd: null, lowContrastFields: ["meterNo", "arrears"], expect: { rules: [], matched: true },
  },
  {
    id: "S06", file: "S06-best-arithmetic.png", supplier: "BEST", title: "BEST — Fire Station, Borivali (total mismatch)",
    scenario: "R1 Arithmetic (amber): printed total is ₹1,240 more than current bill plus arrears",
    connection: { consumerNo: "200177341", supplier: "BEST", establishmentName: "Borivali Fire Station", establishmentType: "FIRE_STATION", departmentCode: "MFB", wardCode: "R/C", supplyType: "LT", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 30, contractDemandKva: null, meterNo: "BST5520113", multiplyingFactor: 1, budgetHead: "2059-01-EL" },
    values: (() => { const b = bill({ consumerNo: "200177341", billNo: "B09260051870", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 30, contractDemandKva: null, meterNo: "BST5520113", prevReading: 70112, presentReading: 72498, multiplyingFactor: 1, kwh: 2386, kvah: null, mdKva: null, pf: null, ppdDiscount: 270, ...charges(2386, 7.9, 900) }); return { ...b, netPayable: b.netPayable! + 1240 }; })(),
    historyAvgKwh: 2300, historyAvgMd: null, expect: { rules: ["R1"], matched: true },
  },
  {
    id: "S07", file: "S07-tpcd-spike.png", supplier: "TPCD", title: "Tata Power — Sewage Pumping, Andheri (consumption spike)",
    scenario: "R2 Units jump (amber): units far above the previous month",
    connection: { consumerNo: "900012349911", supplier: "TPCD", establishmentName: "Versova Sewage Pumping Station", establishmentType: "SEWAGE_PUMPING", departmentCode: "SO", wardCode: "K/W", supplyType: "LT", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 75, contractDemandKva: null, meterNo: "TP0101177", multiplyingFactor: 1, budgetHead: "2217-03-EL" },
    values: bill({ consumerNo: "900012349911", billNo: "TPC/26/09/0082210", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 75, contractDemandKva: null, meterNo: "TP0101177", prevReading: 512200, presentReading: 530700, multiplyingFactor: 1, kwh: 18500, kvah: null, mdKva: null, pf: null, ppdDiscount: 2050, ...charges(18500, 7.9, 2250) }),
    historyAvgKwh: 10000, historyAvgMd: null, expect: { rules: ["R2"], matched: true },
  },
  {
    id: "S08", file: "S08-best-hospital-tariff.png", supplier: "BEST", title: "BEST — Maternity Home, Bandra (wrong tariff)",
    scenario: "Public hospital billed on LT-II Commercial instead of LT-X(A): a tariff-category saving case",
    connection: { consumerNo: "200163390", supplier: "BEST", establishmentName: "Municipal Maternity Home, Khar", establishmentType: "HOSPITAL", departmentCode: "WARD", wardCode: "H/W", supplyType: "LT", tariffCategory: "LT-II Commercial", sanctionedLoadKw: 60, contractDemandKva: null, meterNo: "BST4471200", multiplyingFactor: 1, budgetHead: "2210-02-EL" },
    values: bill({ consumerNo: "200163390", billNo: "B09260047765", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-II Commercial", sanctionedLoadKw: 60, contractDemandKva: null, meterNo: "BST4471200", prevReading: 148870, presentReading: 157120, multiplyingFactor: 1, kwh: 8250, kvah: null, mdKva: null, pf: null, ppdDiscount: 1150, ...charges(8250, 10.2, 2400) }),
    historyAvgKwh: 8000, historyAvgMd: null, expect: { rules: [], matched: true },
  },
  {
    id: "S09", file: "S09-msedcl-md-over-cd.png", supplier: "MSEDCL", title: "MSEDCL — Water Pumping, Malad (MD above CD)",
    scenario: "R4 Demand above contract (red): MD 612 kVA over contract demand 500 kVA, ₹ penalty → bill held",
    connection: { consumerNo: "170045009876", supplier: "MSEDCL", establishmentName: "Malad Hill Reservoir Pumping Station", establishmentType: "WATER_PUMPING", departmentCode: "HE", wardCode: "P/N", supplyType: "HT", tariffCategory: "HT-IV Public Water Works", sanctionedLoadKw: 480, contractDemandKva: 500, meterNo: "MS-HT-23090", multiplyingFactor: 50, budgetHead: "2215-01-EL" },
    values: bill({ consumerNo: "170045009876", billNo: "MSE/HT/2609/77388", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "HT-IV Public Water Works", sanctionedLoadKw: 480, contractDemandKva: 500, meterNo: "MS-HT-23090", prevReading: 40110, presentReading: 42470, multiplyingFactor: 50, kwh: 118000, kvah: 122400, mdKva: 612, pf: 0.964, ppdDiscount: 11300, ...charges(118000, 6.4, 612 * 500, { pfAdjustment: -7400 }) }),
    historyAvgKwh: 112000, historyAvgMd: 470, expect: { rules: ["R4", "R5"], matched: true },
  },
  {
    id: "S10", file: "S10-aeml-low-pf.png", supplier: "AEML", title: "Adani — Hospital, Jogeshwari (low power factor)",
    scenario: "R5 Power factor 0.82 (severe) and R9 PF penalty on bill (red), with ₹ → bill held",
    connection: { consumerNo: "102000460075", supplier: "AEML", establishmentName: "Trauma Care Hospital, Jogeshwari", establishmentType: "HOSPITAL", departmentCode: "PHH", wardCode: "K/E", supplyType: "HT", tariffCategory: "HT-IX(A) Public Services - Govt Edu & Hospitals", sanctionedLoadKw: 700, contractDemandKva: 750, meterNo: "AE-HT-90217", multiplyingFactor: 100, budgetHead: "2210-02-EL" },
    values: bill({ consumerNo: "102000460075", billNo: "AE2609-HT-40711", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "HT-IX(A) Public Services - Govt Edu & Hospitals", sanctionedLoadKw: 700, contractDemandKva: 750, meterNo: "AE-HT-90217", prevReading: 60220, presentReading: 61705, multiplyingFactor: 100, kwh: 148500, kvah: 181100, mdKva: 640, pf: 0.82, ppdDiscount: 15400, ...charges(148500, 7.4, 750 * 500, { pfAdjustment: 87900 }) }),
    historyAvgKwh: 146000, historyAvgMd: 630, expect: { rules: ["R5", "R9"], matched: true },
  },
  {
    id: "S11", file: "S11-tpcd-ppd-risk.png", supplier: "TPCD", title: "Tata Power — Market, Malad (prompt-payment date close)",
    scenario: "Prompt payment date close to the bill date: the discount is at risk if certification is slow",
    connection: { consumerNo: "900012350420", supplier: "TPCD", establishmentName: "Malad Municipal Market", establishmentType: "MARKET", departmentCode: "WARD", wardCode: "P/N", supplyType: "LT", tariffCategory: "LT-II Commercial", sanctionedLoadKw: 40, contractDemandKva: null, meterNo: "TP0107723", multiplyingFactor: 1, budgetHead: "2059-01-EL" },
    values: bill({ consumerNo: "900012350420", billNo: "TPC/26/09/0079902", billDate: "2026-09-01", billingMonth: "2026-09", dueDate: "2026-10-01", ppdDate: "2026-09-29", tariffCategory: "LT-II Commercial", sanctionedLoadKw: 40, contractDemandKva: null, meterNo: "TP0107723", prevReading: 90220, presentReading: 94610, multiplyingFactor: 1, kwh: 4390, kvah: null, mdKva: null, pf: null, ppdDiscount: 610, ...charges(4390, 10.2, 1200) }),
    historyAvgKwh: 4300, historyAvgMd: null, expect: { rules: [], matched: true },
  },
  {
    id: "S12", file: "S12-msedcl-unknown.png", supplier: "MSEDCL", title: "MSEDCL — consumer not in register",
    scenario: "R3 Not mapped: consumer not in the master → Not mapped list (EBRM cell upload) or added to the clerk's office",
    connection: null,
    values: bill({ consumerNo: "170099999999", billNo: "MSE/LT/2609/91002", billDate: "2026-09-24", billingMonth: "2026-09", dueDate: "2026-10-28", ppdDate: "2026-10-21", tariffCategory: "LT-X(B) Public Services - Others", sanctionedLoadKw: 15, contractDemandKva: null, meterNo: "MS-LT-66102", prevReading: 5520, presentReading: 6331, multiplyingFactor: 1, kwh: 811, kvah: null, mdKva: null, pf: null, ppdDiscount: 95, ...charges(811, 7.9, 450) }),
    historyAvgKwh: 0, historyAvgMd: null, expect: { rules: [], matched: false },
  },
];
