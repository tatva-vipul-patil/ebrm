// npx tsx scripts/merge-labels.ts [--dry]
// Adds every label from docs/merged_labels.txt (collected by hand from real bills) to src/domain/ocr/labels.json as
// an alias of its field, for its supplier. Never removes or reorders a label already in labels.json.
// Skipped: labels already present (spacing / punctuation / capitals ignored), labels on the supplier's `ignore` list
// (printed text that is never the field), and the few listed in SKIP with the reason.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TEMPLATES } from "../src/domain/ocr/templates";
import type { BillValues, SupplierCode } from "../src/domain/types";

const ROOT = path.resolve(__dirname, "..");
const TXT = path.join(ROOT, "docs", "merged_labels.txt");
const JSON_FILE = path.join(ROOT, "src", "domain", "ocr", "labels.json");

/** Field number in merged_labels.txt -> labels.json key (same 39 fields, same order). */
const KEYS: (keyof BillValues)[] = [
  "consumerNo", "billNo", "billDate", "billingMonth", "dueDate", "ppdDate", "tariffCategory", "sanctionedLoadKw",
  "contractDemandKva", "meterNo", "prevReading", "presentReading", "multiplyingFactor", "kwh", "kvah", "mdKva", "pf",
  "energyCharge", "fixedCharge", "wheelingCharge", "fac", "electricityDuty", "taxOnSale", "pfAdjustment", "arrears",
  "netPayable", "ppdDiscount", "consumerName", "address", "connectedLoadKw", "billedDemandKva", "rkvah",
  "loadFactorPct", "todCharge", "delayedPaymentCharge", "interest", "currentBillAmount", "amountByDiscountDate",
  "amountAfterDueDate",
];

const SECTIONS: [RegExp, SupplierCode][] = [[/^AEML/, "AEML"], [/^BEST/, "BEST"], [/^MSEDCL/, "MSEDCL"], [/^TATA/, "TPCD"]];

/** Labels from the text file that are not added, with the reason. Key: "SUPPLIER|label". */
const SKIP: Record<string, string> = {
  // Read on every bill by the "Name:" row rule (extract.ts nameRows); as a plain label it would also take
  // "Name of Sub-division" or "Father's Name".
  "TPCD|Name": "covered by the Name: row rule",
  // One time-of-day slot's amount, not the bill's TOD charge (the first slot read would be taken as the total).
  // TPCD's slots are added up by extract.ts tpcdTodCharge.
  "AEML|TOD 09 to 12 Hrs Energy Charge": "one TOD slot, not the total",
  "AEML|TOD 18 to 22 Hrs Energy Charge": "one TOD slot, not the total",
  "AEML|TOD 22 to 06 Hrs Energy Charge": "one TOD slot, not the total",
  "AEML|Time of the day": "heading of each TOD slot row ('Time of the day 00-06 Hrs charge'), not the total",
  // Matches inside "Net Bill Amount" (the amount after the discount); the payment slip's "Bill Amount :" is already
  // read by the TPCD row pattern.
  "TPCD|Bill Amount": "inside 'Net Bill Amount' (after discount); slip row read by pattern",
  "TPCD|ToD-1 Rebate": "one TOD slot, not the total (slots summed by tpcdTodCharge)",
  "TPCD|ToD-2": "one TOD slot, not the total (slots summed by tpcdTodCharge)",
  "TPCD|ToD-3": "one TOD slot, not the total (slots summed by tpcdTodCharge)",
  "TPCD|ToD-4": "one TOD slot, not the total (slots summed by tpcdTodCharge)",
  "TPCD|ToD-5": "one TOD slot, not the total (slots summed by tpcdTodCharge)",
};

const key = (l: string) => l.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]/gu, "");

function parse(): { supplier: SupplierCode; field: keyof BillValues; labels: string[] }[] {
  const out: { supplier: SupplierCode; field: keyof BillValues; labels: string[] }[] = [];
  let supplier: SupplierCode | null = null;
  for (const line of readFileSync(TXT, "utf8").split(/\r?\n/)) {
    const sec = SECTIONS.find(([re]) => re.test(line.trim()));
    if (sec) { supplier = sec[1]; continue; }
    if (/^(ANY SUPPLIER|NOT READ)/.test(line.trim())) { supplier = null; continue; }
    const m = /^\s*(\d+)\.\s+[^:]+?\s+:\s+(.+)$/.exec(line);
    if (!m || !supplier) continue;
    const field = KEYS[Number(m[1]) - 1];
    if (!field) throw new Error(`unknown field number ${m[1]} in: ${line}`);
    // " / " separates labels; a "/" without spaces is part of a label ("Demand/Fixed Charge").
    out.push({ supplier, field, labels: m[2].split(" / ").map((s) => s.trim()).filter(Boolean) });
  }
  return out;
}

const dry = process.argv.includes("--dry");
const file = JSON.parse(readFileSync(JSON_FILE, "utf8"));
let added = 0;
const report: string[] = [];
for (const { supplier, field, labels } of parse()) {
  const entry = file.fields[field]?.[supplier];
  if (!entry) throw new Error(`labels.json has no ${field}.${supplier}`);
  const have = new Set([entry.display, ...(entry.aliases ?? []), ...(entry.headerAliases ?? [])].map(key));
  const ignore = new Set((TEMPLATES[supplier].ignore ?? []).map(key));
  for (const l of labels) {
    const k = key(l);
    if (!k || have.has(k)) continue;
    if (ignore.has(k)) { report.push(`skip ${supplier} ${field} "${l}": on the supplier's ignore list`); continue; }
    if (SKIP[`${supplier}|${l}`]) { report.push(`skip ${supplier} ${field} "${l}": ${SKIP[`${supplier}|${l}`]}`); continue; }
    (entry.aliases ??= []).push(l);
    have.add(k);
    added++;
    report.push(`add  ${supplier} ${field} "${l}"`);
  }
}
console.log(report.join("\n"));
console.log(`\n${added} label(s) ${dry ? "would be " : ""}added`);
if (!dry && added) writeFileSync(JSON_FILE, JSON.stringify(file, null, 2) + "\n");
