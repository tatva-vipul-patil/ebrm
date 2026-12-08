import type { BillValues, SupplierCode } from "@/domain/types";
import { fileLabels } from "./labels";

export type FieldType = "id" | "text" | "number" | "date" | "month" | "decimal";

export interface TemplateField {
  key: keyof BillValues;
  /** Label printed on the bill. The extractor matches it word by word, ignoring case and punctuation. */
  display: string;
  /** Other printed forms of the label (e.g. on the supplier's Marathi bill), matched the same way. */
  aliases?: string[];
  /**
   * Column headings too generic to be labels anywhere else ("एकूण", total): matched only on a table header row, where
   * the value is read from the row below.
   */
  headerAliases?: string[];
  type: FieldType;
}

/** Every label the extractor looks for: the display label first, then its aliases. */
export function fieldLabels(f: TemplateField): string[] {
  return [f.display, ...(f.aliases ?? [])];
}

export interface SupplierTemplate {
  supplier: SupplierCode;
  name: string;
  detect: RegExp[];
  fields: TemplateField[];
  /**
   * Printed labels that contain a field label but are a different quantity ("S.D. Arrears" is not the bill's
   * arrears). Matched like field labels, so they win over the shorter label inside them, and yield no value.
   */
  ignore?: string[];
  /**
   * Printed sentences that carry several values with no label of their own ("payable by discount date 12-Mar-2026:
   * Amt 2300.00 Discount 45.60"). Each capture group is the value of the key at the same position (null = skip).
   * Matched on a row joined with the next one. Must not use the global flag. `credit`: the amounts are credits
   * (printed "(cr)"), so they are read as negative.
   */
  patterns?: { re: RegExp; keys: (keyof BillValues | null)[]; credit?: true }[];
  /** Canonical consumer number: a printed form matching `re` is rewritten to `to` ("111-222-333*4" -> "111222333"). */
  consumerNoFormat?: { re: RegExp; to: string };
  /** Fields required for grading (missing = C). Default: the supplier's list in grade.ts (SUPPLIER_REQUIRED). */
  required?: (keyof BillValues)[];
}

/** Value type per BillValues key; identical for every supplier. */
export const FIELD_TYPES: Record<keyof BillValues, FieldType> = {
  consumerNo: "id", billNo: "id", billDate: "date", billingMonth: "month", dueDate: "date", ppdDate: "date",
  tariffCategory: "text", sanctionedLoadKw: "number", contractDemandKva: "number", meterNo: "id",
  prevReading: "number", presentReading: "number", multiplyingFactor: "number", kwh: "number", kvah: "number",
  mdKva: "number", pf: "decimal", energyCharge: "number", fixedCharge: "number", wheelingCharge: "number",
  fac: "number", electricityDuty: "number", taxOnSale: "number", pfAdjustment: "number", arrears: "number",
  netPayable: "number", ppdDiscount: "number",
  consumerName: "text", address: "text", connectedLoadKw: "number", billedDemandKva: "number",
  rkvah: "number", loadFactorPct: "number", todCharge: "number", delayedPaymentCharge: "number",
  interest: "number", currentBillAmount: "number", amountByDiscountDate: "number", amountAfterDueDate: "number",
};

/** Stable merge contract for OCR field keys and their persisted JSON names. */
export const OCR_FIELD_MAP = Object.freeze(
  Object.fromEntries(Object.keys(FIELD_TYPES).map((key) => [key, key])) as Record<keyof BillValues, keyof BillValues>,
);

/**
 * A supplier's fields with their printed labels, all from src/domain/ocr/labels.json (checked in labels.ts).
 * Every field must be listed there for every supplier: a missing one stops the app at startup.
 */
function fieldsFromFile(supplier: SupplierCode): TemplateField[] {
  return (Object.keys(FIELD_TYPES) as (keyof BillValues)[]).map((key) => {
    const l = fileLabels(supplier, key);
    if (!l) throw new Error(`src/domain/ocr/labels.json: no labels for ${supplier}.${key}`);
    return {
      key, display: l.display,
      ...(l.aliases.length ? { aliases: l.aliases } : {}),
      ...(l.headerAliases.length ? { headerAliases: l.headerAliases } : {}),
      type: FIELD_TYPES[key],
    };
  });
}

export const TEMPLATES: Record<SupplierCode, SupplierTemplate> = {
  AEML: {
    supplier: "AEML",
    name: "Adani Electricity Mumbai Limited",
    // Scans run the words together and misread letters ("ADANIELECTRICITY", "AOANIELECTRICITY", "Adanl Electrlcity",
    // "Aoani Eiectricity", "www.odanielectricity.com").
    detect: [/a[do]an[il1]\s*e[il1]ectr[il1]city/i, /[ao]danielectricity\.com/i],
    fields: fieldsFromFile("AEML"),
    // The other headings of that layout's label rows, so those rows are recognised as table headers. "Prompt/Advance
    // payment discount" is last month's discount inside the previous-balance working, not this bill's.
    ignore: [
      "Meter Status", "Cycle Number", "Type of Supply", "Connection Date", "Billing Status", "Present Reading Date",
      "Previous Reading Date", "Units Consumed", "Prompt/Advance payment discount", "Green Power Tariff",
      "YOUR TARIFF STRUCTURE", "Previous month's bill amount",
      // 2026 layout: the late-payment amounts, not what is due now (that is "DUE AMOUNT").
      "Roundsum payable amount with DPC", "Total bill amount with DPC",
    ],
    // "Round sum payable by discount date 12-Mar-2026: Amt 2300.00 Discount 45.60" and
    // "Round sum payable after due date 26-Mar-2026 : Amt 2360.00 DPC 30.50" (DPC here is only if paid late).
    patterns: [
      { re: /payable by discount date\s+(\S+?)\s*:?\s+Amt\s+(\S+)\s+Discount\s+(\S+)/i, keys: ["ppdDate", "amountByDiscountDate", "ppdDiscount"] },
      // OCR may glue the colon to "Amt" and misread its t ("after due date 24.04.2026:AmC 12510.00").
      { re: /payable after\s+due date\s+(\S+?)\s*:?\s*Am[tC]\.?\s+(\S+)/i, keys: ["dueDate", "amountAfterDueDate"] },
      // 2025 scanned bill, page 2 meter box: "Energy Consumption Reading Present 12261.00 ..." over "Previous 10912.00"
      // (the TOD slot rows below repeat it per slot; they are not the meter's readings).
      { re: /(?<!TOD\s*)Energy\s*Consumpt\w*\s*Read\w*\s*Present\s+(\d+(?:\.\d+)?)\b.*?\bPrev\w*\s*(\d+(?:\.\d+)?)\b/i,
        keys: ["presentReading", "prevReading"] },
      // "Roundsum payable by 05.06.2026   162880" / "Round sum payable by 25-04-2026   203620.00": the amount due,
      // arrears included ("Total bill amount" is this month's bill alone on a bill with arrears).
      { re: /Round\s*sum payable by\s+\d{2}[.-]\d{2}[.-]\d{4}\s*:?\s+(\d[\d,]*(?:\.\d+)?)/i, keys: ["netPayable"] },
      // 2025 scanned "Bill of Supply", page 2: "(A) Current month's bill amount (Sum of 1 to 7) 10310.50" (the "1" of
      // "Sum of 1 to 7" is not the amount) and "1.Fixed Charge Payee Account No. EPAEML153394613 / 475.00" (the
      // RTGS box shares the row; the amount wraps to the next).
      { re: /Current\s*month'?s\s*bill\s*amount\s*\(\s*Sum\s*of\s*\d+\s*to\s*\d+\s*\)\s*(\d[\d,]*\.\d{2})(?![\d,])/i, keys: ["currentBillAmount"] },
      // Its summary row: "Bill Month Units Consumed Current Month Bill Net Other Charges Previous Outstanding" over
      // "Apr·25 1094 ₹10310.50 ..." (the 2023 layout's "Units Consumed" heading alone is ignored).
      { re: /Bill\s*Month\s+Units\s*Consumed\s+Current\s*Month\b.*?\b([A-Z][a-z]{2}[-·.]\d{2})\s+(\d[\d,]*)\s/i, keys: ["billingMonth", "kwh"] },
      { re: /\b1\.\s*Fixed\s*Charges?\b(?:\s+Payee\s+Account\s+No\.?\s+\S+)?\s+(\d[\d,]*\.\d{2})(?![\d,])/i, keys: ["fixedCharge"] },
    ],
  },
  TPCD: {
    supplier: "TPCD",
    name: "The Tata Power Company Limited",
    // Not "Tata Power Road" / "Tata Power Rd." (Borivali East), an address on Adani bills.
    detect: [/tata\s+power(?![\s,.]*r(?:[o0]a)?d\b)/i],
    fields: fieldsFromFile("TPCD"),
    // The HT bill's twelve-month history table heads "Total Metered / Units" and "Total Billed / Units": past months,
    // not this bill's units.
    // "ELECTRICITY DUTY ACT 1958 ED exempted Since 01.12.2017" is a note, not the duty (printed "Electricity Duty 0.00").
    ignore: ["Total Billed", "Total Metered", "Electricity Duty Act", "RkVAh (Lead)", "Power Factor Surcharge"],
    patterns: [
      // Payment slip: "Bill Amount : Rs.477,385.00" (the amount before the due date). Not "Current/Net/Last Bill Amount".
      { re: /(?<!(?:Current|Net|Last)\s*)\bBill\s+Amount\s*:\s*(?:Rs\.?\s*)?(\d[\d,]*\.\d{2})/i, keys: ["netPayable"] },
      // HT page 2 header row, values glued to their labels by OCR: "Contract Demand(kVA):630.00", "Power Factor: 0.992(Lag)".
      { re: /Contract\s*Demand\s*\(?kVA\)?\s*:\s*(\d[\d,]*(?:\.\d+)?)/i, keys: ["contractDemandKva"] },
      { re: /Power\s*Factor\s*:\s*(0?\.\d+|1(?:\.0+)?)(?![\d])/i, keys: ["pf"] },
      // OCR misreads the label grid's "Bill Month" ("BlII Month: APR-2026", "BIII Month") and "Tariff Category" ("Tarl
      // Category : LT II(C):", "Tari LT-COMMERCIAL0-20KW CategoryLT I(A)": the category's words wrap around its value).
      { re: /\bB[iIl1|]{2,3}\s*Month\s*:?\s*([A-Z]{3}-\d{4})\b/i, keys: ["billingMonth"] },
      { re: /Category\s*:?\s*((?:LT|HT)[\s-]*[IVXl1|]{1,3}\s*\(\s*[A-Z]\s*\))/i, keys: ["tariffCategory"] },
      // "20 Outstanding Amount (Pay immediately) (cr) 1,660.20": a credit balance.
      { re: /Outstanding\s*Amount\s*\(Pay\s*immediately\)\s*\(cr\)\s*(\d[\d,]*\.\d{2})(?![\d,])/i, keys: ["arrears"], credit: true },
    ],
  },
  BEST: {
    supplier: "BEST",
    name: "B.E.S.T. Undertaking",
    // "B.E.S&T.Undertaking" in the 2026 digital bill's ward-office box; its www.bestundertaking.com/.net links.
    // "B.E.S. & T UNDERTAKING" and the full name with its spaces lost ("THEBRIHANMUMBAIELECTRICSUPPLY&TRANSPORT...").
    detect: [/B\.?\s*E\.?\s*S\.?\s*&?\s*T\.?\s*undertaking/i, /brihan\s*mumbai\s*electric\s*supply/i, /बेस्ट/, /bestundertaking\.(com|net)/i],
    fields: fieldsFromFile("BEST"),
    // "Load Factor Incentive 0.00" is not the load factor. "KVA" ends the meter table's stacked headings, so the
    // "MF | KVA | KVA" heading row is recognised as a table header.
    ignore: ["Load Factor Incentive", "Penalty for Exceeding Contract", "Fuse Control/Off Supply", "Tariff/Duty",
      "Your Tariff Structure", "Previous Month Bill amount", "KVA",
      // The summary box's "Current Bill Amount" is (A + B): it includes delayed payment charges, interest, digital
      // payment and other adjustments. The bill amount EBRM records is "Current Months Bill Amount (A)", as in the
      // client's bill template (owner, 1 Dec 2026).
      "Current Bill Amount",
      // "if you have paid arrears of Rs. 667.01 please bring the paid bill and pay Rs. 629.11": the payment note, which
      // OCR may merge into a charge row ("इंधन समायोजन आकार If you have paid arrs Rs. 667.01 ..."); its amounts are
      // not that row's charge, and its "arrears" is not the arrears label (live re-read 2 Dec 2026: FAC 667.01,
      // arrears 1 from "Rs.1 1680.69"). The arrears are read from "निव्वळ बाकी (क)" / "Net Arrears (C)".
      "if you have paid arrears of", "if you have paid arrs", "if you have paid", "please bring the paid bill and pay"],
    // "*Prompt payment discount of Rs. 3.20 will be given if payment is made on / before 15/02/2026."
    patterns: [
      // OCR may merge the next table row into the wrap ("before Wheeling Charges 0.00 *Billed 15/02/2026.").
      { re: /prompt payment discount of Rs\.?\s*(\S+?)\s+will be given if payment is made on\s*\/\s*before\s+(?:\S+\s+){0,6}?(\d{1,2}[/.-]\d{1,2}[/.-]\d{4})/i, keys: ["ppdDiscount", "ppdDate"] },
    ],
    // Printed "111-222-333*4": the 9-digit consumer number and a check digit (the payment slip prints "111222333*4").
    // The check digit is kept, as the client's register holds it ("1112223334"); matching accepts either form.
    consumerNoFormat: { re: /^(\d{3})-?(\d{3})-?(\d{3})(?:\*(\d))?$/, to: "$1$2$3$4" },
  },
  MSEDCL: {
    supplier: "MSEDCL",
    name: "Maharashtra State Electricity Distribution Co. Ltd.",
    detect: [/maharashtra\s+state\s+electricity|mahavitaran|msedcl/i, /महावितरण/],
    fields: fieldsFromFile("MSEDCL"),
    // The Marathi bill's reading dates ("मागील रिडिंग दिनांक : 01-02-2026") are not the readings.
    // "DPC: 32.76 / After this date: 02-FEB-26 Pay Rs. 2,650.00" is the charge that applies only if the bill is paid
    // late, not one levied on this bill (a levied one is printed "विलंब आकार" or "Delayed Payment Charges"); read as
    // a levied charge it put every MSEDCL web bill on an R8 hold and into the penalty totals.
    ignore: ["S.D. Arrears", "Interest Arrears", "मागील रिडिंग दिनांक", "चालु रिडिंग दिनांक", "DPC"],
    // Marathi payment slip: "या तारखे पर्यत भरल्यास 05-03-2026 Rs. 1,230.00" (pay by this date: prompt-payment date and
    // discounted amount) and "या तारखे नंतर भरल्यास 15-03-2026 Rs. 1,260.00" (after this date: the late amount). The
    // mahadiscom web bill prints them as table cells with no currency ("या तारखे पर्यंत भरल्यास | 18-FEB-26 | 3,080.00").
    patterns: [
      { re: /या तारखे पर\S*त भरल्यास\s*:?\s+(\d{1,2}[-/.]\S+)\s+(?:(?:Rs\.?|रु\.?|रू\.?)\s*)?(\d[\d,]*(?:\.\d{2})?)(?![\d,])/, keys: ["ppdDate", "amountByDiscountDate"] },
      { re: /या तारखे नंतर भरल्यास\s*:?\s+(\d{1,2}[-/.]\S+)\s+(?:(?:Rs\.?|रु\.?|रू\.?)\s*)?(\d[\d,]*(?:\.\d{2})?)(?![\d,])/, keys: [null, "amountAfterDueDate"] },
      // "Prompt Payment Discount: Rs. 30.86 , if bill is paid on or before 18-FEB-26" (the text layer may interleave
      // the wrapped words: "Prompt Payment on or Discount: before 18-FEB-26 30.86").
      { re: /Prompt Payment Discount\s*:?\s*(?:Rs\.?\s*)?(\d[\d,]*\.\d{2})\s*,?\s*if bill is paid on or before\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i, keys: ["ppdDiscount", "ppdDate"] },
    ],
  },
};

/**
 * One common label list per field, used on EVERY bill (owner, 8 Dec 2026): every printed name any supplier uses for
 * a field ("Account No", "CA No", "CA Number", "Consumer No", "ग्राहक क्रमांक" ...) is that field's label on every
 * supplier's bill, at full confidence. labels.json still records which supplier prints which label (the doc shows
 * it), but the extractor no longer cares. No printed name belongs to two different fields across the four suppliers
 * (checked by templates.test.ts), so this cannot send a value to the wrong field.
 *
 * Kept per supplier: its main label (`display`, shown in the UI and the VLM prompt), its table-header-only words
 * (`headerAliases`: "एकूण" is a label only in one layout's header row) and its `ignore` list, which wins over a
 * common label: AEML's "Units Consumed" is a history-table heading, BEST's "Current Bill Amount" is A+B, MSEDCL's
 * "DPC" is charged only if paid late.
 */
/**
 * Printed names that stay on the layout they come from: the same words name a different amount on another
 * supplier's bill (found by the tests built from real bills). Everything else is shared.
 */
const NOT_SHARED: Record<string, string> = {
  // BEST: the amount payable. AEML prints "Total bill amount (A+B+C)" (the exact total, not the rounded amount
  // payable) and Tata "Net Bill Amount" (after the discount): "Bill Amount" would match inside both.
  "Bill Amount": "BEST",
  // MSEDCL: the amount payable. On Tata's bill "Net Bill Amount" is the amount after the prompt-payment discount.
  "Net Bill Amount": "MSEDCL",
  // MSEDCL: the current bill. Tata prints the caption over two rows ("Current BillI" / "Amount") in its page 1 boxes,
  // read by tpcdBoxes; "Current Bill" alone would take the first row as a finished label.
  "Current Bill": "MSEDCL",
};

/** Same words allowing one OCR slip ("Current BilI Amount" for "Current Bill Amount"): a label that close to a
 *  supplier's ignored text would read that text, so it is not shared onto that supplier. */
function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 8) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export function commonLabelsFor(t: SupplierTemplate): TemplateField[] {
  // Local copies: labelKey and DETECT_ORDER are defined further down, after this runs at load time.
  const key = (l: string) => l.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]/gu, "");
  const ignoredKeys = (t.ignore ?? []).map(key);
  const ignored = { has: (k: string) => ignoredKeys.some((i) => nearlySame(i, k)) };
  const notShared = new Map(Object.entries(NOT_SHARED).map(([l, owner]) => [key(l), owner]));
  return t.fields.map((f) => {
    const have = new Set([...fieldLabels(f), ...(f.headerAliases ?? [])].map(key));
    const extra: string[] = [];
    for (const code of ["AEML", "TPCD", "BEST", "MSEDCL"] as SupplierCode[]) {
      if (code === t.supplier) continue;
      const l = fileLabels(code, f.key);
      for (const label of l ? [l.display, ...l.aliases] : []) {
        const k = key(label);
        if (!k || have.has(k) || ignored.has(k) || notShared.has(k)) continue;
        have.add(k);
        extra.push(label);
      }
    }
    return extra.length ? { ...f, aliases: [...(f.aliases ?? []), ...extra] } : f;
  });
}
for (const t of Object.values(TEMPLATES)) t.fields = commonLabelsFor(t);


/** AEML "Your Joint Invoice": one bill for many connections (street lights: 227), detailed in a contract annexure. */
export function isAemlJointInvoice(fullText: string): boolean {
  // Both the title and the contracts summary: either phrase alone can appear in an ordinary bill's notes.
  return /Your\s*Joint\s*[lI1]nvoice/i.test(fullText) && /Total\s*Contracts/i.test(fullText);
}

/** A joint invoice has no meter, readings or tariff of its own: those are per connection, in the annexure. */
const ALWAYS_REQUIRED_JOINT: (keyof BillValues)[] = ["consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "kwh", "energyCharge", "netPayable"];

const AEML_FIELDS_JOINT = TEMPLATES.AEML.fields.map((f): TemplateField => {
  switch (f.key) {
    // Per-connection values live in the annexure, not on the invoice: labels that never print here keep them
    // "not applicable" instead of picking up stray words ("MERC tariff order.").
    case "meterNo": case "prevReading": case "presentReading": case "multiplyingFactor": case "tariffCategory":
      return { ...f, display: `${f.display} (per connection)`, aliases: [] };
    // "Interest charged on arrears" must not be read as the arrears; the previous balance comes from the summary row.
    case "arrears": return { ...f, display: "Net previous balance", aliases: [] };
    case "interest": return { ...f, aliases: ["Interest charged on arrears", "Interest charqed on arrears"] };
    case "fixedCharge": return { ...f, aliases: [...(f.aliases ?? []), "Fixed/Demand Charge"] };
    default: return f;
  }
});

export const TEMPLATES_JOINT: SupplierTemplate = {
  ...TEMPLATES.AEML,
  name: "Adani Electricity Mumbai Limited (joint invoice)",
  fields: AEML_FIELDS_JOINT,
  required: ALWAYS_REQUIRED_JOINT,
  ignore: [...(TEMPLATES.AEML.ignore ?? []), "Government Electricity Duty excl", "Delayed payment charges payable after due date"],
  patterns: [
    ...(TEMPLATES.AEML.patterns ?? []),
    // Handwriting and stamps glue values to labels: "BiI No.:10008140369", "BilMonth :APR-26", "BillDate:16.05.2026".
    { re: /Bi[lI1]{1,2}\s*No\.?\s*:?\s*(\d{8,})/i, keys: ["billNo"] },
    { re: /Bi[lI1]{1,2}\s*Month\s*:?\s*([A-Z]{3}-\d{2})/i, keys: ["billingMonth"] },
    { re: /Bi[lI1]{1,2}\s*Date\s*:?\s*(\d{2}\.\d{2}\.\d{4})/i, keys: ["billDate"] },
    // Summary row under "Total Contracts | Total units consumed | Current month bill amt | Net other charges | Net
    // previous balance": five numbers in that order, or nothing.
    { re: /Total\s*Contracts\b.*?\(Rs\.?\)\s+(\d+)\s+([\d,]+)\.?\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})/i,
      keys: [null, "kwh", "currentBillAmount", null, "arrears"] },
    { re: /Round\s*sum\s+payable\s+with\s+this\s+bill\s+by\s+(\d{2}\.\d{2}\.\d{4})\s+([\d,]+\.\d{2})/i, keys: ["dueDate", "netPayable"] },
    // OCR variants of the app's raster: "Fuel AdiustmentCharge (FAC) 0.00", "Mah. Govt. fax on Sale of Electricity 35.94
    // p/unit 68,849.90" (rate, then amount), "Delayed Payment Charge on previous month's bill 134.355.45".
    { re: /Fuel\s*Ad[ij]ustment\s*Charges?\s*\(FAC\)\s*([\d,.]+\d)/i, keys: ["fac"] },
    { re: /[tf]ax\s+on\s+Sale\s+of\s+Electricity\s+[\d.]+\s*p\/unit\s+([\d,.]+\d)/i, keys: ["taxOnSale"] },
    { re: /Delayed\s+Payment\s+Charge\s+on\s+previous\s+month'?s\s+bill\s+([\d,.]+\d)/i, keys: ["delayedPaymentCharge"] },
    // "Government Electricity Duty (excl. 0 exempted units) 0.00": the 0 inside the brackets is a unit count.
    { re: /Electricity\s+Duty\s*\(excl\.?\s*\d+\s*exempted\s*units\)\s*([\d,]+\.\d{2})/i, keys: ["electricityDuty"] },
  ],
};

/**
 * "Annexure for Contract Details of Account : 250000203 -PAGE 2/108-": a page of a joint invoice's connection list.
 * Returns the account number ("" when the heading is read but the number is not), or null for any other page.
 */
export function aemlAnnexureAccount(pageText: string): string | null {
  // The heading alone could appear in another supplier's bill; the page must also carry the Adani name.
  if (!/Annexure\s*for\s*Contract\s*Details/i.test(pageText) || !/adani/i.test(pageText)) return null;
  return /of\s*Account\s*:?\s*(\d{6,})/i.exec(pageText)?.[1] ?? "";
}

/** The template for this page: the joint-invoice layout for an AEML joint invoice, otherwise the supplier's own. */
export function templateFor(supplier: SupplierCode, fullText: string): SupplierTemplate {
  return supplier === "AEML" && isAemlJointInvoice(fullText) ? TEMPLATES_JOINT : TEMPLATES[supplier];
}

/**
 * The same quantity is printed under different names by different suppliers ("Bill Amount", "Amount Payable",
 * "Net Bill Amount"). A copy of `t` where each field in `keys` carries, after its own labels, every label the other
 * suppliers print for it. Used only for the fields the supplier's own labels did not find (pipeline), so a supplier's
 * own reading always wins. All other fields keep their labels, so a longer label of another field ("Bill Amount After
 * Due Date") still blocks the shorter one inside it, and the supplier's `ignore` list is kept.
 *
 * Only labels specific enough to mean the same thing on any bill are borrowed (see isBorrowableLabel): "CA", "MF",
 * "Meter", "Name", "Tariff", "FAC", "Bill For" are safe only on the layout they come from. The other suppliers'
 * `ignore` lists come along, so their known look-alikes ("Previous Month Bill amount") block the borrowed labels too.
 */
export function withAllSupplierLabels(t: SupplierTemplate, keys: (keyof BillValues)[]): SupplierTemplate {
  const want = new Set(keys);
  const others = Object.values(TEMPLATES).filter((o) => o.supplier !== t.supplier);
  const fields = t.fields.map((f) => {
    if (!want.has(f.key)) return f;
    const own = new Set(fieldLabels(f).map(labelKey));
    const extra: string[] = [];
    for (const other of others) {
      for (const of of other.fields) {
        if (of.key !== f.key) continue;
        for (const l of fieldLabels(of)) {
          if (isBorrowableLabel(l) && !own.has(labelKey(l))) { own.add(labelKey(l)); extra.push(l); }
        }
      }
    }
    return { ...f, aliases: [...(f.aliases ?? []), ...extra] };
  });
  const ignore = [...new Set([...(t.ignore ?? []), ...others.flatMap((o) => o.ignore ?? [])])];
  return { ...t, fields, ignore };
}

/** Lower-case letters, marks and digits: "Bill No.(GGN)" and "bill no ggn" are the same label. */
const labelKey = (l: string) => l.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]/gu, "");

/** Two-word labels that still mean different things on different layouts. */
const NOT_BORROWED = new Set(["Bill For", "Due Amount", "Billed Units", "Payable Amount"].map(labelKey));

/**
 * A label another supplier's bill may be read with: two or more words, or one word of 5+ letters ("Arrears",
 * "RkVAh", "पत्ता"), and not a known ambiguous one. Short codes ("CA", "MF", "FAC", "DPC", "TOSE") and common words
 * ("Meter", "Name", "Tariff", "Interest") match too much text on a layout they were not written for.
 */
export function isBorrowableLabel(label: string): boolean {
  const k = labelKey(label);
  if (NOT_BORROWED.has(k)) return false;
  const words = label.split(/\s+/).filter((w) => labelKey(w));
  if (words.length >= 2) return true;
  return k.length >= 5 && !["tariff", "interest", "meter"].includes(k);
}

const DETECT_ORDER: SupplierCode[] = ["AEML", "TPCD", "BEST", "MSEDCL"];

/** Identify the supplier from the whole OCR text. Returns null for an unknown layout. */
export function detectSupplier(fullText: string): SupplierCode | null {
  let best: { code: SupplierCode; at: number } | null = null;
  for (const code of DETECT_ORDER) {
    for (const re of TEMPLATES[code].detect) {
      const m = re.exec(fullText);
      if (m && (best === null || m.index < best.at)) best = { code, at: m.index };
    }
  }
  return best?.code ?? null;
}
