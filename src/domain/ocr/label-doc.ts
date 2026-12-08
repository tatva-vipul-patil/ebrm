import type { BillValues, SupplierCode } from "@/domain/types";
import { fileLabels } from "./labels";
import { FIELD_TYPES, isBorrowableLabel } from "./templates";

/**
 * docs/label-synonyms.txt, rendered from labels.json. Written by `npm run labels:doc`; label-doc.test.ts fails when
 * the committed file is out of date, so the doc can no longer drift from what the extractor uses.
 */

/** Plain title and the client's field name, per field (the doc's section headings). */
const TITLES: Record<keyof BillValues, [title: string, clientKey: string]> = {
  consumerNo: ["CONSUMER NUMBER", "consumer_no_printed"],
  billNo: ["BILL NUMBER", "supplier_bill_no"],
  billDate: ["BILL DATE", "bill_date"],
  billingMonth: ["BILLING MONTH", "bill_month"],
  dueDate: ["DUE DATE", "due_date"],
  ppdDate: ["PROMPT PAYMENT (DISCOUNT) DATE", "ppd_date"],
  tariffCategory: ["TARIFF CATEGORY", "tariff_category_printed"],
  sanctionedLoadKw: ["SANCTIONED LOAD (kW)", "sanctioned_load_kw"],
  contractDemandKva: ["CONTRACT DEMAND (kVA)", "contract_demand_kva"],
  meterNo: ["METER NUMBER", "meter_no"],
  prevReading: ["PREVIOUS READING", "previous_reading"],
  presentReading: ["PRESENT READING", "present_reading"],
  multiplyingFactor: ["MULTIPLYING FACTOR", "multiplying_factor"],
  kwh: ["UNITS CONSUMED (kWh)", "energy_kwh"],
  kvah: ["UNITS (kVAh)", "energy_kvah"],
  mdKva: ["MAXIMUM DEMAND (kVA)", "recorded_md_kva"],
  pf: ["POWER FACTOR", "recorded_pf"],
  energyCharge: ["ENERGY CHARGE", "energy_charge_amount"],
  fixedCharge: ["FIXED / DEMAND CHARGE", "fixed_charge_amount"],
  wheelingCharge: ["WHEELING CHARGE", "wheeling_charge_amount"],
  fac: ["FUEL ADJUSTMENT CHARGE (FAC)", "fac_amount"],
  electricityDuty: ["ELECTRICITY DUTY", "electricity_duty_amount"],
  taxOnSale: ["TAX ON SALE", "tax_on_sale_amount"],
  pfAdjustment: ["POWER FACTOR PENALTY / INCENTIVE", "pf_adjustment_amount"],
  arrears: ["ARREARS / PREVIOUS BALANCE", "arrears_amount"],
  netPayable: ["NET PAYABLE (TOTAL AMOUNT)", "total_payable_amount"],
  ppdDiscount: ["PROMPT PAYMENT DISCOUNT", "prompt_payment_discount_amount"],
  consumerName: ["CONSUMER NAME", "consumer_name"],
  address: ["CONSUMER ADDRESS", "consumer_address"],
  connectedLoadKw: ["CONNECTED LOAD (kW)", "connected_load_kw"],
  billedDemandKva: ["BILLED DEMAND (kVA)", "billed_demand_kva"],
  rkvah: ["UNITS (RkVAh)", "energy_rkvah"],
  loadFactorPct: ["LOAD FACTOR (%)", "load_factor_pct"],
  todCharge: ["TIME-OF-DAY (TOD) CHARGE", "tod_charge_amount"],
  delayedPaymentCharge: ["DELAYED PAYMENT CHARGE", "delayed_payment_charge_amount"],
  interest: ["INTEREST", "interest_amount"],
  currentBillAmount: ["CURRENT BILL AMOUNT", "current_bill_amount"],
  amountByDiscountDate: ["AMOUNT BY DISCOUNT DATE", "discount_date_payable_amount"],
  amountAfterDueDate: ["AMOUNT AFTER DUE DATE", "after_due_date_payable_amount"],
};

/** Order and names of the suppliers in the doc. */
const SUPPLIERS: [SupplierCode, string][] = [["AEML", "Adani"], ["BEST", "BEST"], ["MSEDCL", "MSEDCL"], ["TPCD", "Tata"]];

/** Extra rules printed under a field (kept here: they describe code in extract.ts, not labels). */
const NOTES: Partial<Record<keyof BillValues, string[]>> = {
  consumerName: [
    "Also read on ANY supplier's bill when the row STARTS with the label and a colon",
    "(rule in src/domain/ocr/extract.ts):",
    "  - Name:             - Consumer Name:      - Customer Name:",
    "  - Name of Consumer: - Consumer:           - Supply to:",
    "  - Premises:         - ग्राहकाचे नाव:      - नाव:",
    "The consumer number printed after the name on the same row is cut off.",
    "Not read: \"Father's Name\", \"Name of Sub-division\", \"Consumer No:\".",
  ],
};

const RULE = "-".repeat(64);
const sameLabel = (l: string) => l.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]/gu, "");
const isMarathi = (l: string) => /[ऀ-ॿ]/.test(l);

interface Row { label: string; suppliers: string[]; headerOnly: boolean }

function rowsFor(key: keyof BillValues): Row[] {
  const rows = new Map<string, Row>();
  for (const [code, name] of SUPPLIERS) {
    const l = fileLabels(code, key);
    if (!l) continue;
    const add = (label: string, headerOnly: boolean) => {
      const row = rows.get(sameLabel(label)) ?? { label, suppliers: [], headerOnly };
      if (!row.suppliers.includes(name)) row.suppliers.push(name);
      rows.set(sameLabel(label), row);
    };
    [l.display, ...l.aliases].forEach((x) => add(x, false));
    l.headerAliases.forEach((x) => add(x, true));
  }
  return [...rows.values()];
}

function line(r: Row): string {
  const flags = [!isBorrowableLabel(r.label) ? "[own supplier only]" : "", r.headerOnly ? "[table header only]" : ""].filter(Boolean);
  return `    - ${r.label}   (${r.suppliers.join(", ")})${flags.length ? "   " + flags.join(" ") : ""}`;
}

export function renderLabelDoc(): string {
  const out = [
    "EBRM OCR - LABEL SYNONYMS (same field, different printed names)",
    "================================================================",
    "GENERATED from src/domain/ocr/labels.json by `npm run labels:doc`. Do not edit by hand:",
    "change labels.json, then run npm run labels:doc and npx vitest run src/domain/ocr.",
    "",
    "How the extractor uses these:",
    "  1. A bill is read first with its own supplier's labels.",
    "  2. A field still empty is read again with the labels of the other suppliers",
    "     (value then at most grade B, marked for checking).",
    "  3. Labels marked [own supplier only] are too short or too common to be used",
    "     on another supplier's bill (they would match the wrong text).",
    "  4. Labels marked [table header only] count only on a table header row.",
    "  Spacing / punctuation / capital letters do not matter ('Consumer No.' = 'consumer no').",
    "  Marathi labels also match with vowel signs dropped (OCR often loses them).",
    "  Spelling slips the OCR makes ('BiI No', 'Blll Date') are kept on purpose.",
    "",
    "Format:  label   (suppliers that print it)",
  ];
  (Object.keys(FIELD_TYPES) as (keyof BillValues)[]).forEach((key, i) => {
    const [title, clientKey] = TITLES[key];
    const rows = rowsFor(key);
    out.push("", RULE, `${i + 1}. ${title}   [${clientKey}]`, RULE);
    const en = rows.filter((r) => !isMarathi(r.label)), mr = rows.filter((r) => isMarathi(r.label));
    if (en.length) out.push("  English:", ...en.map(line));
    if (mr.length) out.push("  Marathi:", ...mr.map(line));
    for (const n of NOTES[key] ?? []) out.push(`  ${n}`);
  });
  out.push("", RULE,
    "Not read as labels on purpose (see each supplier's `ignore` list and `patterns` in templates.ts):",
    "  BEST 'Current Bill Amount' (A+B; the bill amount is 'Current Months Bill Amount (A)'),",
    "  MSEDCL 'DPC' (charged only if paid late), Tata 'Billed Units' (kVAh on HT bills),",
    "  and the Marathi payment-slip sentences ('या तारखे पर्यंत / नंतर भरल्यास'), read by patterns.",
    "");
  return out.join("\n");
}
