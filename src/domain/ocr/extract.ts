import { emptyBillValues, type BillValues } from "@/domain/types";
import { fieldLabels, type FieldType, type SupplierTemplate, type TemplateField } from "./templates";
import type { OcrLine, OcrWord } from "./tsv";

export interface ExtractedField {
  key: keyof BillValues;
  /** false = the bill does not carry this field's label ("not applicable"), distinct from "unreadable". */
  labelFound: boolean;
  raw: string | null;
  value: string | number | null;
  /** Mean Tesseract confidence (0-100) of the words that make up the value; 0 when unreadable. */
  confidence: number;
  page: number | null;
  bbox: { x: number; y: number; w: number; h: number } | null;
  /** Read from the row below a table header label rather than beside the label (graded at most B, see grade.ts). */
  column?: true;
  /** Every word of the value came from a digital PDF text layer (exact text and position). */
  digital?: true;
  /** A column value that a separate label-beside read elsewhere on the bill (payment slip, summary row) also gave. */
  agreed?: true;
  /** Where the value came from: absent means OCR (or the PDF text layer); "vlm" means the vision model's reading won. */
  source?: "ocr" | "vlm";
  /** The VLM read the same value as OCR. Confirms the verdict but never lifts the grade (see truth/engine.ts). */
  vlmAgreed?: true;
  /** The VLM read something else and OCR's value was kept: "VLM read <value>". Carried into the truth reasons. */
  vlmNote?: string;
  /** The VLM's own reading whenever it answered for this key, whichever value won. */
  vlmValue?: string | number;
  /** OCR's own reading when the VLM answered: the replaced value on a swap (null when OCR read nothing), the same value when they agreed. */
  ocrValue?: string | number | null;
  /** Found only with another supplier's label for this field (see withAllSupplierLabels): a person confirms it. */
  labelFallback?: true;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Devanagari digits (०-९, printed on Marathi bills and sometimes mixed into ASCII numbers) -> ASCII. */
export function asciiDigits(s: string): string {
  return s.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));
}

/**
 * Lower-case letters, combining marks and digits only: "No:" -> "no", "(kWh):" -> "kwh", ":" -> "",
 * "क्र." -> "क्र". Marks must stay: Devanagari vowel signs and the virama are part of the word.
 */
export function norm(s: string): string {
  return asciiDigits(s).toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]/gu, "");
}

function editDistanceAtMost1(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

const stripMarks = (s: string) => s.replace(/\p{M}/gu, "");

/**
 * Label word match: exact after normalisation; words of 5+ letters tolerate one OCR slip; Devanagari words of 3+
 * letters also match with vowel signs dropped (PP-OCR reads "एकूण" as "एकण").
 */
function wordMatches(lineWord: string, labelWord: string): boolean {
  if (lineWord === labelWord || (labelWord.length >= 5 && editDistanceAtMost1(lineWord, labelWord))) return true;
  // OCR reads "m" as "rn" ("Narne", "Consurner"): the same word once folded.
  if (lineWord.includes("rn") && lineWord.replace(/rn/g, "m") === labelWord.replace(/rn/g, "m")) return true;
  // "N0" / "Consurner N0." / "Accoun1": a label word with letters, read with 0 for "o" and 1 for "l".
  if (/\p{L}/u.test(lineWord) && /[01]/.test(lineWord) && !/[01]/.test(labelWord)) {
    const folded = lineWord.replace(/0/g, "o").replace(/1/g, "l");
    if (folded === labelWord || (labelWord.length >= 5 && editDistanceAtMost1(folded, labelWord))) return true;
  }
  // A stroke or rule read as one more "I"/"l" at the end of a short word ("BillI" for "Bill").
  if (labelWord.length >= 4 && lineWord.length === labelWord.length + 1 && lineWord.startsWith(labelWord) && /[il1]$/.test(lineWord)) return true;
  const base = stripMarks(labelWord);
  return /[ऀ-ॿ]/.test(labelWord) && base.length >= 3 && stripMarks(lineWord) === base;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
function isoDate(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
// Marathi month names as printed on MSEDCL bills, tolerant of the anusvara and vowel-sign slips OCR makes
// ("सप्टेबर", "सप्टंबर", "जुन", "ए्रील").
const MR_MONTHS: [RegExp, number][] = [
  [/^जाने/, 1], [/^फेब्रु/, 2], [/^मार्च$/, 3], [/^(एप्रि|एप्री|ए्री)/, 4], [/^मे$/, 5], [/^ज[ुू]न$/, 6],
  [/^जुलै$/, 7], [/^ऑगस्ट$/, 8], [/^सप्ट/, 9], [/^ऑक्टो/, 10], [/^नोव्हे/, 11], [/^डिसें/, 12],
];

function monthIndex(s: string): number {
  const mr = MR_MONTHS.find(([re]) => re.test(s));
  if (mr) return mr[1];
  return MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
}

function parseNumber(raw: string): number | null {
  let s = asciiDigits(raw).trim().replace(/\s+/g, " ");
  // A unit glued to the value ("0.26KW") is not part of the number, nor is a separator glued to the front
  // (":280.00" when the label's colon touches the value).
  s = s.replace(/\s*k(w|va)h?$/i, "").replace(/^[:;=]+\s*/, "");
  // Table rules glued to the end ("770.000)", "2053.000}", "0.00|") are not part of the number.
  // A footnote mark ("Rs.477,385.00*") is not part of it either.
  s = s.replace(/[)\]}|*]+$/, "");
  // "3,44," is a number cut short at a column edge, not 344.
  if (/^[-−]?\d{1,3}(,\d{2,3})*,$/.test(s)) return null;
  let neg = false;
  // "12.30 Cr", "8.10Cr" (credit glued to the amount in digital PDF text).
  if (/(\b|(?<=\d))CR\.?$/i.test(s)) { neg = true; s = s.replace(/\s*CR\.?$/i, ""); }
  // Tesseract reads "₹" as "%" or "¥" ("%980.00"); a percent sign never comes before a number. Digital PDFs whose
  // rupee glyph has no Unicode mapping extract it as "r" glued to the amount ("r1234.50").
  s = s.replace(/^(₹|rs\.?|inr|%|¥|r(?=\d)|τ(?=\d))\s*/i, "");
  // PaddleOCR reads a "₹" glued to the amount as "?", "T", "Z", "z", "<" or "S" ("?1,234.00", "S1,234.00"). Only
  // in front of a well-formed amount with paise, so a plain number or id is never cut.
  s = s.replace(/^[?T<Zz₹Ss](?=\d{1,3}(,\d{2,3})*\.\d{2}$|\d+\.\d{2}$)/, "");
  if (/^[-−]/.test(s)) { neg = !neg; s = s.slice(1); }
  s = s.replace(/^(₹|rs\.?)\s*/i, "").replace(/[,\s]/g, "").replace(/[.:;]+$/, "");
  // Dots read for thousands separators ("134.355.45" for "134,355.45"): groups of three, then a two-digit decimal.
  if (/^\d{1,3}(\.\d{3})+\.\d{2}$/.test(s)) s = s.replace(/\.(?=\d{3}\.)/g, "").replace(/\.(?=\d{3}(\.|$))/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return neg ? -n : n;
}

/**
 * A consumer number has at least 6 digits that are not leading zeros ("000090479661" is a real MSEDCL number) and is
 * not one digit repeated. "0000", "000000000000", "00000012" and "1111111111" are placeholders or misreads.
 */
export function isPlausibleConsumerNo(v: string): boolean {
  const digits = v.replace(/\D/g, "");
  if (digits.length < 6 || digits.replace(/^0+/, "").length < 6) return false;
  return !/^(\d)\1+$/.test(digits);
}

/** "000092090825" -> "92090825". A value of only zeros is left as it is (it fails isPlausibleConsumerNo anyway). */
export function stripLeadingZeros(v: string): string {
  return v.replace(/^0+(?=\d)/, "");
}

/** Letters OCR reads in place of digits inside a printed number. */
const DIGIT_LOOKALIKE: Record<string, string> = { O: "0", o: "0", D: "0", Q: "0", I: "1", l: "1", i: "1", "|": "1", S: "5", s: "5", B: "8", Z: "2", z: "2", G: "6", g: "9" };

/**
 * "1O2OOO45I231" read for "102000451231": a consumer number with a few digit look-alike letters (at most a third of
 * it, at least 6 real digits) is given back as digits. Returns null when it is not such a number.
 */
export function repairConsumerNo(v: string): string | null {
  if (/^\d+$/.test(v)) return null;
  const real = (v.match(/\d/g) ?? []).length;
  if (real < 6 || v.length - real > v.length / 3 || ![...v].every((c) => /\d/.test(c) || c in DIGIT_LOOKALIKE)) return null;
  return [...v].map((c) => DIGIT_LOOKALIKE[c] ?? c).join("");
}

/** Digits a supplier's consumer number has (kept in step with grade.ts CONSUMER_NO_SHAPE). */
const CONSUMER_NO_DIGITS: Record<string, [number, number]> = { AEML: [9, 12], BEST: [9, 10], TPCD: [12, 12], MSEDCL: [9, 12] };
// Not bare "CA": on a bill other than Adani's it is not a consumer number label (see label-fallback.test.ts).
const CONSUMER_WORD = /^(consumer|consurner|account|a\/c|customer|ग्राहक)/i;

/**
 * No consumer number by label (label blurred, cut off or worded differently): a number of the supplier's consumer
 * number length that the bill prints twice (bill and payment slip), or once right after a consumer/account word.
 * Not a bill number, meter number or toll-free number already read. Confidence 60: grade B, a person checks it.
 */
function consumerNoWithoutLabel(supplier: string, lines: OcrLine[], others: Set<string>): ExtractedField | null {
  const [lo, hi] = CONSUMER_NO_DIGITS[supplier] ?? [9, 12];
  const seen = new Map<string, { w: OcrWord; n: number; byWord: boolean }>();
  for (const line of lines) {
    line.words.forEach((w, i) => {
      const raw = w.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      const v = /^\d+$/.test(raw) ? raw : repairConsumerNo(raw);
      if (!v || v.length < lo || v.length > hi || !isPlausibleConsumerNo(v) || others.has(v) || /^(1800|1860)/.test(v)) return;
      const byWord = line.words.slice(Math.max(0, i - 3), i).some((q) => CONSUMER_WORD.test(q.text));
      const e = seen.get(v) ?? { w, n: 0, byWord: false };
      e.n++;
      e.byWord ||= byWord;
      seen.set(v, e);
    });
  }
  const best = [...seen.entries()].filter(([, e]) => e.n >= 2 || e.byWord)
    .sort((a, b) => Number(b[1].byWord) - Number(a[1].byWord) || b[1].n - a[1].n);
  // Two different numbers equally likely: which one is the consumer number is unknown.
  if (!best.length || (best.length > 1 && best[0][1].byWord === best[1][1].byWord && best[0][1].n === best[1][1].n)) return null;
  const [value, { w }] = best[0];
  return { key: "consumerNo", labelFound: false, raw: w.text, value, confidence: Math.min(meanConf([w]), 60), page: w.page, bbox: bboxOf([w]),
    ...(w.digital ? { digital: true as const } : {}) };
}

/**
 * "₹" read as a leading "2" or "7" ("21,234.00" for "₹1,234.00") makes an amount 10-100x too big. When the amount
 * without that digit is printed elsewhere on the bill and the read amount is not, the shorter one is the value.
 */
export function fixRupeeAsDigit(f: ExtractedField, lines: OcrLine[]): ExtractedField {
  if (!MONEY_KEYS.has(f.key) || typeof f.value !== "number" || !f.raw) return f;
  const raw = asciiDigits(f.raw).trim();
  const m = /^([27])(\d{1,3}(?:,\d{2,3})*\.\d{2}|\d+\.\d{2})$/.exec(raw);
  if (!m) return f;
  const alt = parseNumber(m[2]);
  if (alt === null || alt === 0) return f;
  let altSeen = false, fullSeen = false;
  for (const l of lines) {
    for (const w of l.words) {
      if (w.text === f.raw && l.page === f.page && f.bbox && Math.abs(w.x - f.bbox.x) < 5 && Math.abs(w.y - f.bbox.y) < 5) continue;
      const n = parseNumber(w.text);
      if (n === null) continue;
      if (Math.abs(n - alt) < 0.005) altSeen = true;
      if (Math.abs(n - f.value) < 0.005) fullSeen = true;
    }
  }
  return altSeen && !fullSeen
    ? { ...f, value: alt, confidence: Math.min(f.confidence, 79) }  // below A: a person or a check confirms it
    : f;
}

/**
 * A row that starts with a name label and a colon: "Name: Dahisar Water Pumping Station, Mumbai 170045001234",
 * "Consumer Name : ...", "Supply to: ...", "ग्राहकाचे नाव : ...". Only at the start of a row and only with the colon, so
 * "Father's Name", "Name of Sub-division" and "Consumer No:" never match. OCR's "rn" for "m" is tolerated.
 */
const NAME_ROW = /^\s*(?:consu(?:m|rn)er'?s?\s*na(?:m|rn)e|customer\s*na(?:m|rn)e|na(?:m|rn)e\s+of\s+(?:the\s+)?consu(?:m|rn)er|billing\s*na(?:m|rn)e|consu(?:m|rn)er|na(?:m|rn)e|supply\s*to|premises|ग्राहकाचे\s*नाव|नाव)\s*[:：]\s*/iu;

/**
 * A consumer name as printed: cut at the consumer number or any long digit run printed after it on the same row, and
 * at trailing separators. Null when fewer than 3 letters are left (a stray mark, a number, an empty cell).
 */
export function cleanConsumerName(v: string): string | null {
  const s = v.replace(/\s*\d{6,}.*$/u, "").replace(/[\s,;:|\-–]+$/u, "").replace(/^[\s:;,\-–]+/u, "").trim();
  return (s.match(/\p{L}/gu)?.length ?? 0) >= 3 ? s : null;
}

/** Consumer names read from rows that start with a name label (see NAME_ROW). */
function nameRows(lines: OcrLine[]): ExtractedField[] {
  const out: ExtractedField[] = [];
  for (const line of lines) {
    const m = NAME_ROW.exec(line.text);
    if (!m) continue;
    const at = m[0].length;
    let ws = line.words.filter((_, i) => line.starts[i] >= at && !isNoise(line.words[i]));
    // A column gap (more than three letter heights) ends the name: the next cell on the row is another field.
    for (let k = 1; k < ws.length; k++) {
      if (ws[k].x - (ws[k - 1].x + ws[k - 1].w) > 3 * Math.max(ws[k].h, ws[k - 1].h)) { ws = ws.slice(0, k); break; }
    }
    const cut = ws.findIndex((w) => /\d{6,}/.test(w.text));
    if (cut >= 0) ws = ws.slice(0, cut);
    if (!ws.length || ws.length > 12) continue;
    const value = cleanConsumerName(ws.map((w) => w.text).join(" "));
    if (!value) continue;
    out.push({ key: "consumerName", labelFound: true, raw: ws.map((w) => w.text).join(" "), value, confidence: meanConf(ws),
      page: line.page, bbox: bboxOf(ws), ...(ws.every((w) => w.digital) ? { digital: true as const } : {}) });
  }
  return out;
}

/** A PIN code ends an Indian address ("MUMBAI 400078", "Pune-411001"). */
const PIN_CODE = /(^|\D)[1-9]\d{5}(\D|$)/;
const MAX_ADDRESS_ROWS = 6;
const wordsText = (ws: OcrWord[]) => ws.map((w) => w.text).join(" ");

/** Words up to the first column gap (more than three letter heights): the next cell on the row is another field. */
function upToColumnGap(ws: OcrWord[], h: number): OcrWord[] {
  for (let k = 1; k < ws.length; k++) if (ws[k].x - (ws[k - 1].x + ws[k - 1].w) > 3 * h) return ws.slice(0, k);
  return ws;
}

/** An address as printed: separators trimmed at both ends; null when fewer than 5 letters are left. */
export function cleanAddress(v: string): string | null {
  const s = v.replace(/^[\s:;,\-–|]+/u, "").replace(/[\s,;:|\-–]+$/u, "").replace(/\s*,\s*(,\s*)+/gu, ", ").trim();
  return (s.match(/\p{L}/gu)?.length ?? 0) >= 5 ? s : null;
}

/**
 * Addresses read as a block. An address runs over several rows ("देयक पाठविण्याचा पत्ता:" then 2-5 lines ending with
 * the PIN code), which the one-row value reader cannot take: it gets the first line or nothing. From the label, the
 * block takes the rest of the label's row, then the rows below in the label's column, until the PIN code, a row that
 * carries another field's label, a vertical gap, or MAX_ADDRESS_ROWS. Confidence is capped below A: a block's end is
 * judged from layout, so a person checks it.
 */
function addressBlocks(t: SupplierTemplate, lines: OcrLine[]): ExtractedField[] {
  const out: ExtractedField[] = [];
  lines.forEach((line, li) => {
    const hits = findLabels(t, line);
    const hi = hits.findIndex((x) => x.field?.key === "address");
    if (hi < 0) return;  // ("E-mail Address" is an ignore label: IGNORE_ON_EVERY_BILL)
    const label = line.words.slice(hits[hi].start, hits[hi].end);
    const h = Math.max(...label.map((w) => w.h));
    const rowEnd = hi + 1 < hits.length ? hits[hi + 1].start : line.words.length;
    const sameRow = upToColumnGap(line.words.slice(hits[hi].end, rowEnd).filter((w) => !isNoise(w)), h);
    const left = label[0].x - 2 * h;
    const firstX = sameRow[0]?.x ?? label[0].x;
    const rows: OcrWord[][] = sameRow.length ? [sameRow] : [];
    let bottom = Math.max(...[...label, ...sameRow].map((w) => w.y + w.h));
    if (!(sameRow.length && PIN_CODE.test(wordsText(sameRow)))) {
      for (let j = li + 1; j < lines.length && rows.length < MAX_ADDRESS_ROWS; j++) {
        const l = lines[j];
        if (l.page !== line.page || top(l) - bottom > 2 * h) break;
        if (findLabels(t, l).some((x) => x.field && x.field.key !== "address")) break;  // the next field starts here
        const ws = upToColumnGap(l.words.filter((w) => !isNoise(w) && w.x + w.w > left).sort((a, b) => a.x - b.x), h);
        if (!ws.length) continue;
        if (ws[0].x > Math.max(firstX, label[0].x) + 8 * h) break;  // starts far to the right: another column
        rows.push(ws);
        bottom = Math.max(...ws.map((w) => w.y + w.h));
        if (PIN_CODE.test(wordsText(ws))) break;
      }
    }
    const value = cleanAddress(rows.map(wordsText).join(", "));
    if (!value) return;
    const all = rows.flat();
    out.push({ key: "address", labelFound: true, raw: rows.map(wordsText).join(" / "), value,
      confidence: Math.min(meanConf(all), 79), page: line.page, bbox: bboxOf(all),
      ...(all.every((w) => w.digital) ? { digital: true as const } : {}) });
  });
  return out;
}

/** Parses a raw OCR value by field type. Returns null when it does not fit the type. */
export function parseValue(type: FieldType, raw: string): string | number | null {
  let s = asciiDigits(raw).trim().replace(/\s+/g, " ");
  // Stray marks glued to either end ("21-10-2026.", "Sep-2026-") are not part of a date or month.
  if (type === "date" || type === "month") s = s.replace(/^[^\p{L}\p{M}0-9]+|[^\p{L}\p{M}0-9]+$/gu, "");
  // A scan may read the hyphen as a middle dot ("31·May-2025", "Apr·25").
  if (type === "date" || type === "month") s = s.replace(/[·•]/g, "-");
  if (!s) return null;
  switch (type) {
    case "number":
    case "decimal":
      return parseNumber(s);
    case "date": {
      let m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
      if (m) return isoDate(+m[3], +m[2], +m[1]);
      m = /^(\d{1,2})[ -]([A-Za-z]{3,9})[ -](\d{4})$/.exec(s);
      if (m && monthIndex(m[2]) > 0) return isoDate(+m[3], monthIndex(m[2]), +m[1]);
      // Two-digit year only with a month name ("04-Sep-26", MSEDCL open-access bills): 20yy.
      m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/.exec(s);
      if (m && monthIndex(m[2]) > 0) return isoDate(2000 + +m[3], monthIndex(m[2]), +m[1]);
      return null;
    }
    case "month": {
      let m = /^([A-Za-z]{3,9}|[ऀ-ॿ]{2,12})[- ](\d{4})$/.exec(s);
      if (m && monthIndex(m[1]) > 0) return `${m[2]}-${String(monthIndex(m[1])).padStart(2, "0")}`;
      m = /^(\d{1,2})[/-](\d{4})$/.exec(s);
      if (m && +m[1] >= 1 && +m[1] <= 12) return `${m[2]}-${m[1].padStart(2, "0")}`;
      // "MAR.26": a scan reads the hyphen as a dot.
      m = /^([A-Za-z]{3})[-.](\d{2})$/.exec(s);
      if (m && monthIndex(m[1]) > 0) return `20${m[2]}-${String(monthIndex(m[1])).padStart(2, "0")}`;
      return null;
    }
    case "id": {
      // Digital PDF text commonly glues a label terminator to the value ("NO:123456789").
      // OCR reads the "o" of "No:" as a zero ("N0:123456789").
      if (/^([A-Za-z]{1,8}|N0)\.?:/.test(s)) s = s.slice(s.indexOf(":") + 1);
      let id = s.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
      // "9000 0014 9145": a number printed in digit groups (see pickValueWords) is one identifier.
      if (/^\d+( \d+)+$/.test(id)) id = id.replace(/ /g, "");
      return id || null;
    }
    case "text":
      // OCR drops the spaces of a tariff code ("LTIVA" for "LT IV A"); restore them so it reads as printed.
      return s.replace(/^[:;]+\s*/, "").replace(/^([LH]T)([IVX]+)([A-E])?(?=$|[\s/(])/, (_, a: string, r: string, l?: string) => `${a} ${r}${l ? ` ${l}` : ""}`) || null;
  }
}

/**
 * `field` null = an ignored label (template `ignore`): it blocks shorter labels inside it and ends spans.
 * `headerOnly`: a column heading (template `headerAliases`), kept only when its row is a table header row.
 */
interface LabelHit { field: TemplateField | null; start: number; end: number; headerOnly?: true } // word indices [start, end)

function labelWords(label: string): string[] {
  return label.split(/\s+/).map(norm).filter(Boolean);
}

/** Printed text that contains a field label but is never that field, on any supplier's bill (like a template's `ignore`). */
const IGNORE_ON_EVERY_BILL = ["E-mail Address", "Email Address", "Website Address", "Web Address"];

/** All non-overlapping label occurrences on one line (longer labels win), in x order. */
function findLabels(t: SupplierTemplate, line: OcrLine): LabelHit[] {
  // A currency unit glued to the last label word ("चालू वीज देयक(रु.)", "Amount(Rs.)") is not part of the label.
  const words = line.words.map((w) => norm(w.text.replace(/\((?:रु|रू|rs)\.?\)[:.]?$/i, "")));
  const cands: LabelHit[] = [];
  const sources: [TemplateField | null, string[], boolean][] = [
    ...t.fields.map((f) => [f, fieldLabels(f), false] as [TemplateField, string[], boolean]),
    ...t.fields.filter((f) => f.headerAliases?.length).map((f) => [f, f.headerAliases!, true] as [TemplateField, string[], boolean]),
    [null, [...(t.ignore ?? []), ...IGNORE_ON_EVERY_BILL], false],
  ];
  for (const [field, labels, headerOnly] of sources) {
    const flag = headerOnly ? { headerOnly: true as const } : {};
    for (const label of labels) {
      const lw = labelWords(label);
      for (let i = 0; i + lw.length <= words.length; i++) {
        if (lw.every((w, j) => wordMatches(words[i + j], w))) cands.push({ field, start: i, end: i + lw.length, ...flag });
      }
      // PP-OCR often drops the space inside a label ("ConsumerNo.:", "DateofConnection:"): one word may match the
      // label's words run together.
      if (lw.length > 1) {
        const glued = lw.join("");
        words.forEach((w, i) => { if (wordMatches(w, glued)) cands.push({ field, start: i, end: i + 1, ...flag }); });
      }
    }
  }
  cands.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const taken = new Array<boolean>(words.length).fill(false);
  const hits: LabelHit[] = [];
  for (const c of cands) {
    let free = true;
    for (let i = c.start; i < c.end; i++) if (taken[i]) free = false;
    if (!free) continue;
    for (let i = c.start; i < c.end; i++) taken[i] = true;
    hits.push(c);
  }
  return hits.sort((a, b) => a.start - b.start);
}

const isNoise = (w: OcrWord) => norm(w.text) === "";

/** Amounts in rupees: the fields a rate column can be mistaken for. */
const MONEY_KEYS = new Set<keyof BillValues>([
  "energyCharge", "fixedCharge", "wheelingCharge", "fac", "electricityDuty", "taxOnSale", "pfAdjustment", "netPayable",
  "todCharge", "delayedPaymentCharge", "interest", "currentBillAmount", "amountByDiscountDate", "amountAfterDueDate",
]);

/** Chooses the words that form the value inside the span after a label. */
/** "@", "@1.60", "e@" (a misread "@"): marks a rate. An e-mail address ("helpdesk_pg@...") does not. */
const isRateMark = (t: string) => /^[^@\s]{0,2}@[^@]*$/.test(t) && !/@[\w-]+\.[a-z]/i.test(t);

/** `rateFirst`: the label itself ended in "@" ("TaxonSale@ 27.90 Ps/U 2743.97"), so the first number is a rate. */
function pickValueWords(type: FieldType, span: OcrWord[], rateFirst = false): OcrWord[] | null {
  // A detached "-" is not trusted as a sign: specks and rules are often read as dashes. "@" and "%" are kept
  // because they mark rates.
  const ws = span.filter((w) => !isNoise(w) || /[@%]/.test(w.text));
  let rateNext = rateFirst;
  for (let i = 0; i < ws.length; i++) {
    const t = ws[i].text;
    // "Wheeling Charge @ 1.52 15972.16", "Demand Charges @ Rs.650 1,36,500.00", "@ 0.81Rs/U 29,785.32": the first
    // token with a digit after "@" is the rate, not the amount. "@1.60" glued is itself the rate.
    if (isRateMark(t)) { rateNext = !/\d/.test(t); continue; }
    if (rateNext && /\d/.test(t)) { rateNext = false; continue; }
    // "वहन आकार @ ₹ / युनिट 770.28": the rate's unit with no rate before it (a digital PDF whose rate digits have no
    // text) ends the rate, so the next number is the amount.
    if (rateNext && /^((पैसे|paise|ps|p|rs|₹)?\/(युनिट|unit|u|kwh)|\/?(युनिट|unit))$/i.test(t)) { rateNext = false; continue; }
    switch (type) {
      case "number":
      case "decimal": {
        // "3,44, 511.75": OCR split an Indian-grouped amount after a comma; the two words are one number.
        if (/^\d{1,3}(,\d{2,3})*,$/.test(t) && /^\d{2,3}(,\d{2,3})*(\.\d+)?$/.test(ws[i + 1]?.text ?? "") && !rateNext) {
          return ws.slice(i, i + 2);
        }
        if (parseNumber(t) === null) break;
        // "P.F.Penal 1 Charges/P.F.Incentive 0.00": a lone digit right after the label, then one more label word and
        // a number, is a speck inside the label, not its value. A unit after the digit ("5 Rs") keeps it; running
        // text ("4 perer| me ... Rs, 14,74") does not qualify, so its number is never read instead.
        if (i === 0 && /^\d$/.test(t) && /^\p{L}/u.test(ws[1]?.text ?? "") && !/^(rs|ps|kwh|kvah|kva|kw|hp|units?|cr)\b/i.test(ws[1].text)
          && ws[2] !== undefined && parseNumber(ws[2].text) !== null) continue;
        // The only decimal field is the power factor: 0 < pf <= 1. Anything else is another column's number.
        if (type === "decimal" && !(parseNumber(t)! > 0 && parseNumber(t)! <= 1)) break;
        // "Electricity Duty ( 21.00 %) 3,297.19": a percentage is a rate too, as is a number followed by a per-unit
        // rate ("वीज विक्री कर 31.50 पैसे/युनिट 4.10", "by 5.00 paise/unit", "0.00 p/unit").
        if (ws[i + 1]?.text.startsWith("%")) break;
        if (type === "number" && /^(पैसे|paise|ps|p|rs)?\/(युनिट|unit|u|kwh)(?![a-z])/i.test(ws[i + 1]?.text ?? "")) break;
        if (type === "number" && /^(पैसे|paise)$/i.test(ws[i + 1]?.text ?? "") && /^\/?(युनिट|unit)/i.test(ws[i + 2]?.text ?? "")) break;
        // "Sanctioned Load : 138.00 HP": horsepower is not the kW/kVA the field holds; unreadable, not wrong.
        if (/^hp\b/i.test(ws[i + 1]?.text ?? "")) return null;
        const used = [ws[i]];
        if (i + 1 < ws.length && /^CR\.?$/i.test(ws[i + 1].text)) used.push(ws[i + 1]);
        return used;
      }
      case "id": {
        // "9000 0014 9145" (Tata Power's 12-digit CA number in groups of four; "9000 00149145" on its payment slip):
        // adjacent digit groups that add up to twelve digits are one identifier.
        if (/^\d{4}$/.test(t)) {
          let j = i + 1, digits = t;
          while (j < ws.length && digits.length < 12 && /^\d{4}(\d{4})?$/.test(ws[j].text)
            // One printed number's groups sit a space apart; a wider gap is another cell's number.
            && ws[j].x - (ws[j - 1].x + ws[j - 1].w) < Math.max(ws[j].h, ws[j - 1].h)) { digits += ws[j].text; j++; }
          if (j > i + 1 && digits.length === 12) return ws.slice(i, j);
        }
        // "200 145 678", "1020 0045 1231": 3-4 digit groups a space apart that make 9-12 digits are one number.
        if (/^\d{3,4}$/.test(t)) {
          let j = i + 1, digits = t;
          while (j < ws.length && /^\d{3,4}$/.test(ws[j].text) && digits.length + ws[j].text.length <= 12
            && ws[j].x - (ws[j - 1].x + ws[j - 1].w) < Math.max(ws[j].h, ws[j - 1].h)) { digits += ws[j].text; j++; }
          if (j > i + 1 && digits.length >= 9) return ws.slice(i, j);
        }
        // An identifier follows its label directly ("Consumer No. : 330240062607"). Further along the span is running
        // text ("consumer number mentioned in ... 12-May-26"), so only the first word is considered, and a date is
        // never an identifier.
        const id = parseValue("id", t);
        // "*" joins a check digit ("111-222-333*4"); the template's consumerNoFormat may normalise it away.
        // Nor is a month ("SEP-25" from a consumption-history table beside the label).
        if (typeof id === "string" && id.length >= 3 && /\d/.test(id) && /^[A-Za-z0-9/*-]+$/.test(id) && parseValue("date", t) === null
          && parseValue("month", t) === null) return [ws[i]];
        return null;
      }
      case "date":
        if (parseValue("date", t) !== null) return [ws[i]];
        if (i + 2 < ws.length && parseValue("date", `${t} ${ws[i + 1].text} ${ws[i + 2].text}`) !== null) return ws.slice(i, i + 3);
        break;
      case "month":
        if (parseValue("month", t) !== null) return [ws[i]];
        if (i + 1 < ws.length && parseValue("month", `${t} ${ws[i + 1].text}`) !== null) return ws.slice(i, i + 2);
        break;
      case "text": {
        // Whole span minus noise at either end: stray marks read as punctuation or as 1-2 letter fragments.
        // Real but poorly read words are kept (their confidence lowers the grade instead).
        const weak = (w: OcrWord) => isNoise(w) || (w.conf < 40 && norm(w.text).length <= 2);
        let a = 0, b = span.length;
        // A column gap (more than three letter heights) ends the value: "Tariff :LT IV" then the history table's
        // "APR-26 75 1,325.54" further along the same row.
        for (let k = 1; k < b; k++) {
          if (span[k].x - (span[k - 1].x + span[k - 1].w) > 3 * Math.max(span[k].h, span[k - 1].h)) { b = k; break; }
        }
        while (a < b && weak(span[a])) a++;
        while (b > a && weak(span[b - 1])) b--;
        // A tariff or category is a few words ("LT-X(A) Public Services - Govt Edu & Hospitals"); a longer run
        // after the label is a sentence, not the value.
        return a < b && span.slice(a, b).filter((w) => !isNoise(w)).length <= 8 ? span.slice(a, b) : null;
      }
    }
  }
  return null;
}

function overlaps(a: ExtractedField["bbox"], b: ExtractedField["bbox"]): boolean {
  if (!a || !b) return false;
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function bboxOf(ws: OcrWord[]) {
  const x = Math.min(...ws.map((w) => w.x)), y = Math.min(...ws.map((w) => w.y));
  const x2 = Math.max(...ws.map((w) => w.x + w.w)), y2 = Math.max(...ws.map((w) => w.y + w.h));
  return { x, y, w: x2 - x, h: y2 - y };
}
const meanConf = (ws: OcrWord[]) => Math.round((ws.reduce((s, w) => s + w.conf, 0) / ws.length) * 10) / 10;

/**
 * A table header row: two or more labels (ignored labels count), at least one a field label, no field label with a
 * value after it, and between the first and last label no more other words than field labels
 * ("चालु रिडिंग | मागील रिडिंग | गुणक अवयव | युनिट | समा. युनिट | एकूण वापर" above "32828 | 32324 | 1.00 | ...").
 * Words before the first label (another column of the page on the same row) do not count.
 */
function isHeaderRow(line: OcrLine, hits: LabelHit[], spans: OcrWord[][], typeOf: (h: LabelHit) => FieldType | null): boolean {
  const fieldHits = hits.filter((h) => h.field);
  if (hits.length < 2 || fieldHits.length < 1) return false;
  if (hits.some((h, i) => h.field && pickValueWords(typeOf(h)!, spans[i]) !== null)) return false;
  const inLabel = new Set(hits.flatMap((h) => Array.from({ length: h.end - h.start }, (_, k) => h.start + k)));
  const from = hits[0].start, to = hits[hits.length - 1].end;
  return line.words.filter((w, i) => i >= from && i < to && !inLabel.has(i) && !isNoise(w)).length <= fieldHits.length;
}

/**
 * The value under a header label: the words of the next row whose centre lies within the label's horizontal extent
 * (values are centred or left-aligned under their label).
 */
function columnValue(type: FieldType, label: OcrWord[], header: OcrLine, nextRows: OcrLine[]): OcrWord[] | null {
  const top = Math.min(...header.words.map((w) => w.y)), bottom = Math.max(...header.words.map((w) => w.y + w.h));
  const box = bboxOf(label);
  for (const next of nextRows) {
    if (next.page !== header.page) break;
    const nextTop = Math.min(...next.words.map((w) => w.y));
    if (nextTop < bottom - (bottom - top) / 2 || nextTop - bottom > 5 * (bottom - top)) continue;
    const under = next.words.filter((w) => w.x + w.w / 2 >= box.x && w.x + w.w / 2 <= box.x + box.w);
    const picked = under.length ? pickValueWords(type, under) : null;
    if (picked) return picked;
  }
  return null;
}

/**
 * Template extraction: for each field, find its label in reading order and read the value from the
 * words after it on the same line (up to the next label). On a table header row (see isHeaderRow) the value
 * is read from the row below, in the label's column (`column: true`). The first occurrence whose value parses
 * wins; otherwise the first occurrence is reported as unreadable.
 */
const top = (l: OcrLine) => Math.min(...l.words.map((w) => w.y));
const bottom = (l: OcrLine) => Math.max(...l.words.map((w) => w.y + w.h));

/**
 * A label without a value on its own row whose value sits alone on the adjacent row, to its right: a table cell
 * whose label wraps onto two rows ("Delayed Payment Charges (@1.25%" / "monthly bill ...") with the amount
 * centred between them, or a value set slightly lower than its label ("Meter No -" ... "7654321").
 */
function adjacentValue(type: FieldType, label: OcrWord[], lines: OcrLine[], li: number): OcrWord[] | null {
  const box = bboxOf(label);
  for (const j of [li + 1, li - 1]) {
    const l = lines[j];
    if (!l || l.page !== lines[li].page) continue;
    const ws = l.words.filter((w) => !isNoise(w));
    if (ws.length !== 1 || ws[0].x < box.x + box.w) continue;
    const cy = ws[0].y + ws[0].h / 2;
    if (Math.abs(cy - (box.y + box.h / 2)) > 1.5 * box.h) continue;
    const picked = pickValueWords(type, ws);
    if (picked) return picked;
  }
  return null;
}

/**
 * A label printed above its value in a narrow column ("ACCOUNT NO." over "153667507" in AEML's 2026 bill, with the
 * consumption-history table on the same row further right): the value on the next row, starting under the label.
 */
function belowValue(type: FieldType, label: OcrWord[], lines: OcrLine[], li: number): OcrWord[] | null {
  const box = bboxOf(label);
  const h = Math.max(...label.map((w) => w.h));
  // Such a column starts its rows: a label with words before it ("Commercial 770 ... Tax on Sale @ ...") sits inside a
  // table row, and so does a value with words before it on the row below.
  if (lines[li].words.some((w) => w.x + w.w < box.x - h && !isNoise(w))) return null;
  for (let j = li + 1; j < lines.length && j <= li + 3; j++) {
    const l = lines[j];
    if (l.page !== lines[li].page || top(l) - (box.y + box.h) > 2.5 * h) break;
    if (top(l) < box.y + box.h - h / 2) continue;
    if (l.words.some((w) => w.x < box.x - 1.5 * h && !isNoise(w))) continue;
    const under = l.words.filter((w) => w.x >= box.x - 1.5 * h && w.x <= box.x + box.w && !isNoise(w));
    const picked = under.length ? pickValueWords(type, under) : null;
    // Only the value (and a currency mark) under the label: a row of the same label column ("PF Adjustment -235.51"
    // under "Tax on Sale") is the next label, not this one's value.
    if (picked && under.every((w) => picked.includes(w) || /^(rs\.?|₹|inr)$/i.test(w.text))) return picked;
    if (under.length) return null;
  }
  return null;
}

/** Confidence cap for a value placed only by position (nearValue): grade B at most, a person checks it. */
export const NEAR_VALUE_CONFIDENCE = 70;

/**
 * Last try for a label that found no value on its row, under it or on the adjacent row: the nearest value printed
 * below the label or to its right a little lower, wherever the page's other columns are. belowValue and
 * adjacentValue give up when another column shares the row (a word left of the label, a second word on the row), so
 * whether a bill date printed under its label was read depended on what the left column printed on that row.
 *
 * Only words near the label count: below = top within 3 letter heights under the label, starting between 1.5 heights
 * left of it and 3 heights past its end; right = starting after the label within 12 heights, centre between the
 * label's middle and 1.5 heights under it. On each row those words are split into cells at gaps over 2 heights, and
 * cells are tried nearest first. A cell that holds another label's words, or sits right after one, is that label's
 * value and is skipped (stacked "Bill Date / Due Date 26-06-2026" must not give the bill date the due date).
 */
function nearValue(type: FieldType, label: OcrWord[], lines: OcrLine[], li: number, labelWords: Set<OcrWord>): OcrWord[] | null {
  if (type === "text") return null;    // names and addresses run over many words: placed by their own rules
  const box = bboxOf(label), h = Math.max(...label.map((w) => w.h));
  const right = box.x + box.w, bottomY = box.y + box.h, midY = box.y + box.h / 2;
  const cands: { dist: number; words: OcrWord[] }[] = [];
  for (let j = li; j < lines.length && j <= li + 6; j++) {
    const l = lines[j];
    if (l.page !== lines[li].page) break;
    if (top(l) - bottomY > 3 * h) break;
    const ws = l.words.filter((w) => !isNoise(w) && !label.includes(w));
    const below = (w: OcrWord) => w.y >= bottomY - h / 2 && w.y - bottomY <= 3 * h && w.x >= box.x - 1.5 * h && w.x <= right + 3 * h;
    const toRight = (w: OcrWord) => { const cy = w.y + w.h / 2; return w.x >= right - h / 2 && w.x - right <= 12 * h && cy >= midY && cy - bottomY <= 1.5 * h; };
    const near = ws.filter((w) => below(w) || toRight(w)).sort((a, b) => a.x - b.x);
    // Cells: words of the row joined while the gap stays under 2 letter heights.
    const cells: OcrWord[][] = [];
    for (const w of near) {
      const c = cells.at(-1), last = c?.at(-1);
      if (c && last && w.x - (last.x + last.w) <= 2 * h) c.push(w); else cells.push([w]);
    }
    for (const c of cells) {
      if (c.some((w) => labelWords.has(w))) continue;
      // The word just before the cell on its row (within 3 heights) is another label: the cell is that label's value.
      const before = ws.filter((w) => w.x + w.w <= c[0].x && c[0].x - (w.x + w.w) <= 3 * h).at(-1);
      if (before && labelWords.has(before)) continue;
      const dx = Math.max(0, c[0].x - right), dy = Math.max(0, c[0].y - bottomY);
      cands.push({ dist: Math.hypot(dx, dy), words: c });
    }
  }
  for (const { words } of cands.sort((a, b) => a.dist - b.dist)) {
    const picked = pickValueWords(type, words);
    if (picked) return picked;
  }
  return null;
}

/**
 * Multi-word labels printed as a stacked table header ("Previous" over "Reading", "Demand in" over "KVA"): each next
 * label word is either the next word on the same row or a word on one of the next rows directly beneath the label so
 * far. Returns the label words found, starting on line `li`, for labels not already matched on a single row.
 */
function findStackedLabels(t: SupplierTemplate, lines: OcrLine[], li: number, taken: Set<OcrWord>): { field: TemplateField; words: OcrWord[] }[] {
  const out: { field: TemplateField; words: OcrWord[] }[] = [];
  const line = lines[li];
  for (const field of t.fields) {
    for (const label of fieldLabels(field)) {
      const lw = labelWords(label);
      if (lw.length < 2) continue;
      for (let i = 0; i < line.words.length; i++) {
        if (taken.has(line.words[i]) || !wordMatches(norm(line.words[i].text), lw[0])) continue;
        const got: OcrWord[] = [line.words[i]];
        let at = { li, wi: i }, stacked = false;
        for (let k = 1; k < lw.length; k++) {
          const cur = lines[at.li];
          const same = cur.words[at.wi + 1];
          if (same && wordMatches(norm(same.text), lw[k])) { got.push(same); at = { li: at.li, wi: at.wi + 1 }; continue; }
          const box = bboxOf(got);
          const h = Math.max(...got.map((w) => w.h));
          let next: { li: number; wi: number } | null = null;
          for (let j = at.li + 1; j <= at.li + 3 && j < lines.length && !next; j++) {
            const l = lines[j];
            if (l.page !== line.page || top(l) - (box.y + box.h) > 1.2 * h) break;
            const wi = l.words.findIndex((w) => {
              const cx = w.x + w.w / 2;
              return cx >= box.x - h && cx <= box.x + box.w + h && wordMatches(norm(w.text), lw[k]);
            });
            if (wi >= 0) next = { li: j, wi };
          }
          if (!next) { got.length = 0; break; }
          got.push(lines[next.li].words[next.wi]);
          at = next;
          stacked = true;
        }
        if (got.length === lw.length && stacked) out.push({ field, words: got });
      }
    }
  }
  return out;
}

/** The value under a stacked header label: the first lower row with a parsable value inside the label's columns. */
function stackedValue(type: FieldType, label: OcrWord[], lines: OcrLine[], li: number): { used: OcrWord[]; line: OcrLine } | null {
  const box = bboxOf(label);
  const h = Math.max(...label.map((w) => w.h));
  for (let j = li + 1; j < lines.length && j <= li + 8; j++) {
    const l = lines[j];
    if (l.page !== lines[li].page || top(l) - (box.y + box.h) > 5 * h) break;
    if (top(l) < box.y + box.h - h / 2) continue;
    const under = l.words.filter((w) => w.x + w.w / 2 >= box.x && w.x + w.w / 2 <= box.x + box.w);
    const used = under.length ? pickValueWords(type, under) : null;
    if (used) return { used, line: l };
  }
  return null;
}

/** A currency or rate-unit word that may sit between a rate and its amount. */
const RATE_UNIT = /^(Rs\.?|₹|INR|p\/unit|paise\/unit|Rs\/unit|\/kWh|\/unit)$/i;

/**
 * Row patterns (template `patterns`): one printed sentence carrying several fields ("payable by discount date
 * 12-Mar-2026: Amt 2300.00 Discount 45.60"). Matched on a row joined with the next row on the same page, so a
 * sentence wrapped once is still read. Each capture group is a field value, located back to its words.
 */
function patternFields(t: SupplierTemplate, lines: OcrLine[], li: number): ExtractedField[] {
  if (!t.patterns?.length) return [];
  const line = lines[li];
  // The wrapped remainder is usually the next row, but a row of another column can sort between them.
  const windows = [lines[li + 1], lines[li + 2]].filter((n) => n?.page === line.page).map((next) => ({
    text: `${line.text} ${next.text}`, words: [...line.words, ...next.words],
    starts: [...line.starts, ...next.starts.map((s) => s + line.text.length + 1)],
  }));
  if (!windows.length) windows.push({ text: line.text, words: line.words, starts: line.starts });
  const out: ExtractedField[] = [];
  for (const p of t.patterns) {
    let m: RegExpExecArray | null = null, win = windows[0];
    for (const w of windows) {
      m = p.re.exec(w.text);
      // The sentence must begin on this row; one wrapped from the previous row was read there.
      if (m && m.index < line.text.length) { win = w; break; }
      m = null;
    }
    if (!m) continue;
    const { text, words, starts } = win;
    let from = m.index;
    p.keys.forEach((key, g) => {
      const cap = m[g + 1];
      if (cap === undefined) return;
      const a = text.indexOf(cap, from);
      from = a + cap.length;
      const field = key && t.fields.find((f) => f.key === key);
      if (!field) return;
      const used = words.filter((w, i) => starts[i] < a + cap.length && starts[i] + w.text.length > a);
      let value = parseValue(field.type, cap);
      if (value === null || !used.length) return;
      if (key === "ppdDiscount" && typeof value === "number") value = Math.abs(value);
      if (p.credit && typeof value === "number") value = -Math.abs(value);
      out.push({ key: field.key, labelFound: true, raw: cap, value, confidence: meanConf(used), page: line.page, bbox: bboxOf(used),
        ...(used.every((w) => w.digital) ? { digital: true as const } : {}) });
    });
  }
  return out;
}

/** Totals a bill prints twice (amount boxes and payment slip), so a column read can be confirmed by the other print. */
const AGREE_KEYS: (keyof BillValues)[] = ["netPayable", "amountByDiscountDate", "amountAfterDueDate", "currentBillAmount"];

const TPCD_SUMMARY_KEYS: (keyof BillValues)[] = ["kwh", "kvah", "rkvah", "pf", "mdKva", "contractDemandKva"];

/** One time-of-day row of the TPCD HT charges table: slot, optional "(cr)", amount. */
// HT slots are lettered (ToD-A, ToD-B2), LT commercial slots numbered (ToD-1 ... ToD-5). OCR may drop the last decimal
// ("@Rs.1.0860 /Unit 32.5").
const TPCD_TOD_ROW = /\bToD-?\s?([A-D1-5]\d?)\b[^@]*@\s*Rs\.?\s*[\d.]+-?\s*\/\s*Unit\s*(\(?\s*cr\b\.?\s*\)?)?\s*(\d[\d,]*\.\d{1,2})(?![\d,])/i;

/**
 * TPCD HT bills print time-of-day charges as one row per slot ("2 ToD-A Rebate 22 to 6 hrs @ Rs. 0.75- /Unit (cr)
 * 8,017.50", "5 ToD-D 18 to 22 hrs @ Rs. 1.00 /Unit 6,030.00"), and "16 Total (1 to 15)" includes them. Their net
 * (rebates marked "(cr)" negative) is the bill's ToD charge, which R1 needs to add the charges up to the current bill.
 */
function tpcdTodCharge(lines: OcrLine[]): ExtractedField | null {
  const slots = new Map<string, { amount: number; words: OcrWord[] }>();
  let page: number | null = null;
  for (const line of lines) {
    const m = TPCD_TOD_ROW.exec(line.text);
    // One charges table: rows on another page (a repeated or earlier bill) are not added in.
    if (!m || slots.has(m[1].toUpperCase()) || (page !== null && line.page !== page)) continue;
    const amount = parseNumber(m[3]);
    if (amount === null) continue;
    const at = m.index + m[0].length - m[3].length;
    const words = line.words.filter((w, i) => line.starts[i] < at + m[3].length && line.starts[i] + w.text.length > at);
    if (!words.length) continue;
    // A rebate is a credit even when OCR drops its "(cr)" mark.
    const credit = Boolean(m[2]) || /\bRebate\b/i.test(m[0]);
    slots.set(m[1].toUpperCase(), { amount: credit ? -amount : amount, words });
    page = line.page;
  }
  if (!slots.size) return null;
  const rows = [...slots.values()];
  const words = rows.flatMap((r) => r.words);
  const value = Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
  return { key: "todCharge", labelFound: true, raw: rows.map((r) => r.amount.toFixed(2)).join(" + "), value,
    confidence: Math.min(...rows.map((r) => meanConf(r.words))), page: words[0].page, bbox: bboxOf(words),
    ...(words.every((w) => w.digital) ? { digital: true as const } : {}) };
}

/** A rupee amount in the TPCD page 1 boxes: "Rs. 11,534.00", "Rs.33,386.00*", "Rs.33,767,00" (comma read for the dot). */
const TPCD_BOX_AMOUNT = /Rs\.?\s*(-?\d[\d,.]*[.,]\d{2})(?![\d,])\*?/gi;

/**
 * TPCD page 1 prints the bill as an equation of boxes: "Current Bill Amount + Net Other Charges + Past Dues = Total
 * Amount Before Due Date", and below them "Amount By Discount Date", "Amount After Due Date" and the security deposit
 * boxes. A scan scatters the two-line box captions and their amounts over several OCR lines in no fixed order, so the
 * labels cannot place them; the arithmetic can. The three amounts left to right that add up to a fourth to their right
 * are current bill, other charges and past dues; the fourth is the total. The discount-date amount is the total less
 * the prompt payment discount, the after-due amount the total plus the delayed payment charge, both a few percent of
 * the current bill. Only an unambiguous solution is used.
 */
function tpcdBoxes(lines: OcrLine[]): ExtractedField[] {
  for (let i = 0; i < lines.length; i++) {
    if (!/Current\s*Bil/i.test(lines[i].text)) continue;
    const page = lines[i].page;
    const region: OcrLine[] = [];
    for (const l of lines.slice(i, i + 12)) {
      // The boxes end at the disclaimer under them ("This bill for power supply cannot be treated ... as proof") or the
      // payment slip ("Bill Amount :Rs.33,386.00").
      if (l.page !== page || (region.length && /proof|issuance|Bill\s*Amount\s*:/i.test(l.text))) break;
      region.push(l);
    }
    // The box captions must be there too: a "Current Bill" line elsewhere (page 2 charges) starts no box equation.
    if (!region.some((l) => /Past\s*Dues|Other\s*Charges|Discount\s*Date|Security\s*Deposit/i.test(l.text))) continue;
    const amounts: { value: number; words: OcrWord[] }[] = [];
    for (const l of region) {
      for (const m of l.text.matchAll(TPCD_BOX_AMOUNT)) {
        // Only after a full thousands group ("33,767,00"): "1,23,45" is not an amount.
        const raw = m[1].replace(/(\d{3}),(\d{2})$/, "$1.$2");
        const value = parseNumber(raw);
        const at = m.index! + m[0].indexOf(m[1]);
        const words = l.words.filter((w, k) => l.starts[k] < at + m[1].length && l.starts[k] + w.text.length > at);
        if (value !== null && words.length) amounts.push({ value, words });
      }
    }
    const x = (a: { words: OcrWord[] }) => a.words[0].x;
    type Sol = { cur: (typeof amounts)[number]; other: number; past: number; pastAt: (typeof amounts)[number]; total: (typeof amounts)[number] };
    const sols: Sol[] = [];
    for (const d of amounts) for (const a of amounts) for (const b of amounts) for (const c of amounts) {
      if (!(x(a) < x(b) && x(b) < x(c) && x(c) < x(d))) continue;
      // Other charges and past dues may be credits; OCR keeps no reliable "(cr)" mark in the boxes.
      for (const sb of [1, -1]) for (const sc of [1, -1]) {
        if (Math.abs(a.value + sb * b.value + sc * c.value - d.value) <= 1) sols.push({ cur: a, other: sb * b.value, past: sc * c.value, pastAt: c, total: d });
      }
    }
    // An exact sum beats one within the rupee of rounding ("+1" and "-1" other charges both pass the tolerance).
    const exact = sols.filter((s) => Math.abs(s.cur.value + s.other + s.past - s.total.value) < 0.005);
    const best = exact.length ? exact : sols;
    const distinct = new Set(best.map((s) => `${s.cur.value}|${s.other}|${s.past}|${s.total.value}`));
    if (distinct.size !== 1) continue;
    const s = best[0];
    const used = new Set([s.cur, s.pastAt, s.total]);
    const fee = Math.max(1, Math.abs(s.cur.value) * 0.05);
    const near = (ok: (v: number) => boolean) => {
      const hits = amounts.filter((a) => !used.has(a) && ok(a.value));
      return new Set(hits.map((h) => h.value)).size === 1 ? hits[0] : null;
    };
    const total = s.total.value;
    const byDisc = near((v) => v < total && total - v <= fee);
    const afterDue = near((v) => v > total && v - total <= 2 * fee);
    const field = (key: keyof BillValues, a: (typeof amounts)[number], value = a.value): ExtractedField => ({
      key, labelFound: true, raw: a.words.map((w) => w.text).join(" "), value, confidence: meanConf(a.words), page, bbox: bboxOf(a.words),
      ...(a.words.every((w) => w.digital) ? { digital: true as const } : {}),
    });
    const out = [field("currentBillAmount", s.cur), field("arrears", s.pastAt, s.past), field("netPayable", s.total)];
    if (byDisc) out.push(field("amountByDiscountDate", byDisc));
    if (afterDue) out.push(field("amountAfterDueDate", afterDue));
    return out;
  }
  return [];
}

/**
 * Which charge an AEML "How your bill was calculated" row is, by its OCR-damaged heading ("2. Wneeling Charges",
 * "5. PowerPurchase Cost Adjustment (PPCA)"). null: a row that is no bill value (green power tariff, contract demand
 * penalty). First match wins: time-of-day rows say "energy charge" too, the PF row says "penalty".
 */
const AEML_ROW_KEYS: [RegExp, keyof BillValues | null][] = [
  [/Hrs/i, "todCharge"], [/power\s*factor|\(PF\)/i, "pfAdjustment"], [/penal|contract\s*demand/i, null],
  [/f[il1|]xed|demand\s*charge/i, "fixedCharge"], [/\bw\S?e{1,2}[l1I]/i, "wheelingCharge"], [/gre{1,2}n/i, null],
  [/PPCA|purchase|fuel/i, "fac"], [/duty/i, "electricityDuty"], [/tax|sale\s*o/i, "taxOnSale"], [/en\S{0,2}rgy/i, "energyCharge"],
];

const AEML_ROW_ORDER: Record<number, keyof BillValues | null> = { 1: "fixedCharge", 2: "wheelingCharge", 3: null, 4: "energyCharge" };

/**
 * AEML page 2 lists the charges as numbered rows ("1. Fixed Charge" ... "7. Maharashtra Govt. tax on sale of
 * electricity") with the amounts right-aligned in one column, then "(A) Current month's bill amount (Sum of 1 to 7)".
 * On a slightly skewed scan the amount column sits half a row lower than the headings, so OCR joins each amount to the
 * next row's heading (Fixed 475.00 read as Wheeling). The bill's own sum places them: in the amount column, the run of
 * N amounts (N from "Sum of 1 to N") followed by their total is rows 1 to N in order. Only a unique run is used.
 */
function aemlChargeRows(lines: OcrLine[]): ExtractedField[] {
  // "(A) Current month's bill amount (Sum of 1 to 7)"; OCR may drop the "(A)" or read "sum of1.14".
  const ai = lines.findIndex((l) => /\(A\)|current\s*mon/i.test(l.text) && /sum\s*of\s*1\s*(?:to|[.\-])?\s*\d{1,2}\b/i.test(l.text));
  if (ai < 0) return [];
  const aLine = lines[ai];
  const n = Number(/sum\s*of\s*1\s*(?:to|[.\-])?\s*(\d{1,2})\b/i.exec(aLine.text)![1]);
  if (n < 2 || n > 20) return [];
  const page = aLine.page;
  const onPage = lines.filter((l) => l.page === page);
  const h = Math.max(...aLine.words.map((w) => w.h));
  // Row headings: a line starting "4." / "4 " / "4.Energy" (number glued to the heading) above the (A) row, in the
  // table's left margin with the (A) row: the help text beside the table numbers its own lines ("1. Missed Call on").
  const rows = new Map<number, OcrLine>();
  // OCR may put specks of the page edge before the number ("J0 12.Mah Govt Tax", "9 4 Energy Crarge"): the number is
  // the word that starts in line with "(A)".
  // A speck is not a row number: it must be at least half a letter tall. Of several lines numbered alike (a speck "8"
  // before "Heads"), the one whose number lines up best with "(A)" is the row.
  const ax = aLine.words[0].x;
  const off = new Map<number, number>();
  for (const l of [...onPage].sort((a, b) => a.words[0].y - b.words[0].y)) {
    let k = -1;
    l.words.forEach((w, j) => {
      if (/^\d/.test(w.text) && w.h >= h / 2 && Math.abs(w.x - ax) <= 4 * h && (k < 0 || Math.abs(w.x - ax) < Math.abs(l.words[k].x - ax))) k = j;
    });
    if (k < 0 || l.words[k].y >= aLine.words[0].y) continue;
    const m = /^(\d{1,2})(?:[.,]\s*|\s+)(?=\S*\p{L})/u.exec(l.text.slice(l.starts[k]));
    const i = m ? Number(m[1]) : 0, d = Math.abs(l.words[k].x - ax);
    if (i >= 1 && i <= n && (!rows.has(i) || d < off.get(i)!)) { rows.set(i, { ...l, words: l.words.slice(k) }); off.set(i, d); }
  }
  const first = rows.get(1);
  if (!first) return [];
  const top = first.words[0].y - 2 * h, bottom = aLine.words[0].y + 4 * h;
  const right = (w: OcrWord) => w.x + w.w;
  const nums = onPage.flatMap((l) => l.words).filter((w) => w.y >= top && w.y <= bottom
    && /^-?\d[\d,]*\.\d{2}(?:cr)?$/i.test(w.text) && parseNumber(w.text) !== null);
  const runs = new Map<string, OcrWord[]>();
  for (const anchor of nums) {
    // One right-aligned column: right edges within two letter heights of each other, top to bottom.
    const col = nums.filter((w) => Math.abs(right(w) - right(anchor)) <= 2 * h).sort((a, b) => a.y - b.y);
    // The run may have one stray amount in it: a line of the next table read into the column ("c. Digital Payment
    // Discount 154.46Cr" between rows 12 and 13). Runs that differ only in which equal amount was dropped are one run.
    for (let s = 0; s + n < col.length; s++) {
      for (const extra of [0, 1]) {
        const end = s + n + extra;
        if (end >= col.length) continue;
        for (let drop = extra ? s : -1; drop < (extra ? end : 0); drop++) {
          const run = col.slice(s, end).filter((_, j) => s + j !== drop);
          const sum = run.reduce((t, w) => t + parseNumber(w.text)!, 0);
          if (Math.abs(sum - parseNumber(col[end].text)!) <= 0.05) runs.set([...run, col[end]].map((w) => w.text).join("|"), [...run, col[end]]);
        }
      }
    }
  }
  // The run must also sit where the table is: its first amount beside row 1, its total beside the (A) row (each within
  // the half-row skew, two rows at most).
  const near = (w: OcrWord, l: OcrLine) => Math.abs(w.y - l.words[0].y) <= 2 * h;
  const placed = [...runs.values()].filter((r) => near(r[0], first) && near(r[n], aLine));
  if (placed.length !== 1) return [];
  const run = placed[0];
  const total = run[n];
  const field = (key: keyof BillValues, ws: OcrWord[], value: number): ExtractedField => ({
    key, labelFound: true, raw: ws.map((w) => w.text).join(" + "), value: Math.round(value * 100) / 100, confidence: meanConf(ws), page,
    bbox: bboxOf(ws), ...(ws.every((w) => w.digital) ? { digital: true as const } : {}),
  });
  const byKey = new Map<keyof BillValues, { rows: number[]; words: OcrWord[] }>();
  const unknown: number[] = [];
  for (let i = 1; i <= n; i++) {
    const row = rows.get(i);
    // The heading only: words left of the amount column (the right half of the page holds payee and help text).
    const heading = row?.words.filter((w) => right(w) < total.x).map((w) => w.text).join(" ") ?? "";
    // A heading OCR garbled beyond reading ("1.De-ena/xec cnarge", "2.w-eehcCrarges") takes the row's fixed place in this
    // layout: 1 demand/fixed, 2 wheeling, 3 green power, 4 energy, ..., duty, tax on sale (the last two).
    const named = AEML_ROW_KEYS.find(([re]) => re.test(heading));
    const key = named ? named[1]
      : row ? (i in AEML_ROW_ORDER ? AEML_ROW_ORDER[i] : i === n - 1 ? "electricityDuty" : i === n ? "taxOnSale" : undefined) : undefined;
    if (key === undefined) { unknown.push(i); continue; }
    if (key === null) continue;
    const e = byKey.get(key) ?? { rows: [], words: [] };
    byKey.set(key, { rows: [...e.rows, i], words: [...e.words, run[i - 1]] });
  }
  // The time-of-day rows add up to one charge: a row next to or among them whose heading was not read may be one of
  // them ("B. Time of the day" for "8."), so their sum would be short.
  const tod = byKey.get("todCharge");
  if (tod && unknown.some((i) => i >= Math.min(...tod.rows) - 1 && i <= Math.max(...tod.rows) + 1)) byKey.delete("todCharge");
  const out = [...byKey].map(([key, { words: ws }]) => field(key, ws, ws.reduce((t, w) => t + parseNumber(w.text)!, 0)));
  out.push(field("currentBillAmount", [total], parseNumber(total.text)!));
  const payable = aemlRoundSum(lines, onPage, total, h);
  if (payable) out.push(payable);
  return out;
}

/**
 * Below the (A) row the same column carries "(B) Net other charges", "Total current month charges (A+B)", the previous
 * bill and payment, "(C) Net previous balance" and "Total bill amount (A+B+C)". The bill total T is the amount
 * that some B above it and the C right before it bring A up to (the last such amount: "(A+B)" fits too). The amount payable is T rounded down to ten rupees
 * ("Round Sum Payable with this bill", repeated on page 1 beside the CA number: 12,362.69 -> 12,360.00). It is taken
 * only where the bill prints that rounded amount, which OCR may lead with a misread rupee sign ("710910.00").
 */
function aemlRoundSum(lines: OcrLine[], onPage: OcrLine[], total: OcrWord, h: number): ExtractedField | null {
  const right = (w: OcrWord) => w.x + w.w;
  const val = (w: OcrWord) => parseNumber(w.text)!;
  const a = val(total);
  const below = onPage.flatMap((l) => l.words).filter((w) => w.y > total.y && w.y <= total.y + 30 * h
    && Math.abs(right(w) - right(total)) <= 2 * h && /^-?\d[\d,]*\.\d{2}(?:cr)?$/i.test(w.text) && parseNumber(w.text) !== null)
    .sort((p, q) => p.y - q.y);
  // "(A+B)" also fits (B before it, zero as the "B"); the bill total is the last amount that fits.
  let at = -1;
  for (let j = 2; j < below.length; j++) {
    const c = val(below[j - 1]), t = val(below[j]);
    if (below.slice(0, j - 1).some((b) => Math.abs(a + val(b) + c - t) <= 0.02)) at = j;
  }
  if (at < 0 || val(below[at]) <= 0) return null;
  const target = Math.floor(val(below[at]) / 10) * 10;
  const printed = (w: OcrWord) => (/^\d[\d,]*\.\d{2}$/.test(w.text) && parseNumber(w.text) === target)
    || (/^[27₹T?C%¥]\d[\d,]*\.\d{2}$/.test(w.text) && parseNumber(w.text.slice(1)) === target);
  const next = below[at + 1];
  const word = next && printed(next) ? next : lines.flatMap((l) => l.words).find(printed);
  if (!word) return null;
  return { key: "netPayable", labelFound: true, raw: word.text, value: target, confidence: meanConf([word]), page: word.page,
    bbox: bboxOf([word]), ...(word.digital ? { digital: true as const } : {}) };
}

/**
 * BEST prints the bill total twice: exact ("देयकाची एकूण रक्कम (अ + ब + क) 3448.39", "Total Bill Amount (A+B+C)") and
 * rounded down to ten rupees ("देयकाची एकूण रक्कम (पूर्ण रुपयात) 3440.00", "Total Bill Amount (Rounded)"), which is
 * the amount payable (also "Bill Amount Before Due Date" and the payment slip). Both lines carry the same label words
 * and OCR garbles the "(पूर्ण रुपयात)" part, so the label alone may land on the exact total (live re-read, 2 Dec
 * 2026: 3448.39 for 3440.00). When the label read is not whole tens, the rounded amount is taken, only where the bill
 * prints it ("3440.00").
 */
function bestRoundedPayable(lines: OcrLine[], reads: ExtractedField[]): ExtractedField | null {
  const read = reads.find((f) => typeof f.value === "number");
  if (!read || typeof read.value !== "number" || read.value <= 0) return null;
  const v = Math.round(read.value * 100);
  if (v % 1000 === 0) return null;
  const target = Math.floor(v / 1000) * 10;
  if (target <= 0) return null;
  // Only where a total is printed: the rounded-total row itself, or the value row under the summary box or payment slip
  // headings ("देय दिनांका पूर्वी रक्कम", "Bill Amount Before Due Date", "देयकाची रक्कम"). Another amount that happens
  // to equal it (a security deposit) is not the payable.
  const ROW = /रुपयात|rounded/i, HEAD = /पूर्वी\s*रक्कम|before\s*due\s*date|देयकाची\s*रक्कम|bill\s*amount/i;
  const word = lines.flatMap((l, i) => {
    const prev = lines[i - 1];
    return ROW.test(l.text) || (prev?.page === l.page && HEAD.test(prev.text)) ? l.words : [];
  }).find((w) => /^\d[\d,]*\.00$/.test(w.text) && parseNumber(w.text) === target);
  if (!word) return null;
  return { key: "netPayable", labelFound: true, raw: word.text, value: target, confidence: meanConf([word]), page: word.page,
    bbox: bboxOf([word]), ...(word.digital ? { digital: true as const } : {}) };
}

export function extractFields(t: SupplierTemplate, lines: OcrLine[]): ExtractedField[] {
  const found = new Map<keyof BillValues, ExtractedField[]>();
  const add = (f: ExtractedField) => {
    const list = found.get(f.key) ?? [];
    list.push(f);
    found.set(f.key, list);
  };
  // Every word that is part of a label (ignored labels too), so nearValue never takes another label's value.
  const allLabelWords = new Set(lines.flatMap((line) => findLabels(t, line).flatMap((h) => line.words.slice(h.start, h.end))));
  lines.forEach((line, li) => {
    patternFields(t, lines, li).forEach(add);
    let allHits = findLabels(t, line);
    const spansOf = (hits: LabelHit[]) => hits.map((h, i) => line.words.slice(h.end, i + 1 < hits.length ? hits[i + 1].start : line.words.length));
    let allSpans = spansOf(allHits);
    let header = isHeaderRow(line, allHits, allSpans, (h) => h.field?.type ?? null);
    // A column heading ("एकूण", total) is that field's label only in a table header row.
    if (!header && allHits.some((h) => h.headerOnly)) {
      allHits = allHits.filter((h) => !h.headerOnly);
      allSpans = spansOf(allHits);
      header = isHeaderRow(line, allHits, allSpans, (h) => h.field?.type ?? null);
    }
    const taken = new Set(allHits.flatMap((h) => line.words.slice(h.start, h.end)));
    const stackedHits = findStackedLabels(t, lines, li, taken);
    for (const s of stackedHits) {
      // The same heading repeated across one row ("CURRENT / READING" per time-of-day slot, per import/export meter) is
      // a grid of several readings: which column is the bill's own is unknown, so none is taken.
      // Two labels of the same field over the same words ("Amount After Due / Date" and "After due date") are one
      // heading, not a repeat: only a same-field heading on other words counts.
      const repeated = stackedHits.some((o) => o !== s && o.field.key === s.field.key && !o.words.some((w) => s.words.includes(w)));
      // Of two overlapping same-field headings only the longer is read.
      if (stackedHits.some((o) => o !== s && o.field.key === s.field.key && o.words.length > s.words.length && o.words.some((w) => s.words.includes(w)))) continue;
      const v = repeated ? null : stackedValue(s.field.type, s.words, lines, li);
      if (!v) { add({ key: s.field.key, labelFound: true, raw: null, value: null, confidence: 0, page: line.page, bbox: bboxOf(s.words) }); continue; }
      add({ key: s.field.key, labelFound: true, raw: v.used.map((w) => w.text).join(" "), value: parseValue(s.field.type, v.used.map((w) => w.text).join(" ")),
        confidence: meanConf(v.used), page: line.page, bbox: bboxOf(v.used), column: true,
        ...(v.used.every((w) => w.digital) ? { digital: true as const } : {}) });
    }
    allHits.forEach((h, i) => {
      if (!h.field) return; // ignored label
      const span = allSpans[i];
      let used = header ? null : pickValueWords(h.field.type, span, line.words[h.end - 1].text.includes("@"));
      // A same-row value across a column gap (more than three letter heights away) may belong to another column, and a
      // label may have no usable value on its row at all; a value printed directly under the label is the label's own.
      const labelWords = line.words.slice(h.start, h.end), lastLabel = labelWords.at(-1)!;
      let below: OcrWord[] | null = null;
      if (!header && (!used || used[0].x - (lastLabel.x + lastLabel.w) > 3 * Math.max(...labelWords.map((w) => w.h)))) {
        below = belowValue(h.field.type, labelWords, lines, li);
        if (below) used = below;
      }
      let column = below ?? ((header || (used === null && allHits.length >= 2))
        ? columnValue(h.field.type, labelWords, line, lines.slice(li + 1, li + 4)) : null);
      if (!used && !column && !header) column = adjacentValue(h.field.type, line.words.slice(h.start, h.end), lines, li);
      // Nothing on the row, under the label or on the adjacent row: the nearest value below or to the right, ignoring
      // the page's other columns. Placed by position only, so at most grade B. Only when nothing is printed right after
      // the label on its row (within 6 letter heights): words there that gave no value were rejected on purpose (a rate
      // "5 p/unit", a dash, a table cell), and the value is not elsewhere.
      let nearOnly = false;
      const lh = Math.max(...labelWords.map((w) => w.h));
      const besideLabel = span.some((w) => !isNoise(w) && w.x - (lastLabel.x + lastLabel.w) <= 6 * lh);
      if (!used && !column && !header && !besideLabel) {
        column = nearValue(h.field.type, line.words.slice(h.start, h.end), lines, li, allLabelWords);
        nearOnly = column !== null;
      }
      if (column) used = column;
      let f: ExtractedField;
      if (used) {
        const raw = used.map((w) => w.text).join(" ");
        let value = parseValue(h.field.type, raw);
        // A tariff names its supply class ("LT IV A", "HT-IX(A) ...", "52/LT II Comm"); words after a bare "Tariff" in
        // running text ("regular tariff approved in Multi Year", "rates are effective from 01.04.2026") are not one.
        if (h.field.key === "tariffCategory" && typeof value === "string" && !/(^|[^A-Za-z])[LH]T/.test(value)) value = null;
        // A discount is a magnitude; MSEDCL prints it as a credit ("Prompt Payment Discount - 4,933.00").
        if (h.field.key === "ppdDiscount" && typeof value === "number") value = Math.abs(value);
        // "Principal Arrears - 0.38": a detached dash is not taken as a sign (it may be a speck), but it may be one,
        // so the unsigned value must not pass unreviewed.
        const before = span[span.indexOf(used[0]) - 1];
        const signDoubt = typeof value === "number" && h.field.key !== "ppdDiscount" && before !== undefined && /^[-−–]$/.test(before.text);
        // "$202022" read for "S202022": an identifier that began with a symbol lost a character; review it.
        const idDoubt = h.field.type === "id" && /^[^\p{L}\p{N}.:;,()[\]'"|#*-]/u.test(raw);
        // "Demand Charges 650.00 20,78,050.00" (rate and amount columns, no "@"): a larger amount right after the value
        // means the number read may be the rate. Only the numbers that directly follow count: "0.00 *If you have paid
        // ... pay Rs.670.00" is a side note sharing the row, not an amount column. A currency or unit word between the two
        // ("650.00 Rs 20,78,050.00", "35.94 p/unit 68,849.90") does not end the run.
        const after = span.slice(span.indexOf(used.at(-1)!) + 1).filter((w) => !RATE_UNIT.test(w.text));
        const firstText = after.findIndex((w) => parseNumber(w.text) === null);
        const later = (firstText < 0 ? after : after.slice(0, firstText)).map((w) => parseNumber(w.text)!);
        const rateDoubt = typeof value === "number" && MONEY_KEYS.has(h.field.key) && later.some((n) => Math.abs(n) > Math.abs(value as number));
        const doubt = signDoubt || idDoubt || rateDoubt;
        f = {
          key: h.field.key, labelFound: true, raw, value,
          confidence: doubt ? Math.min(meanConf(used), 50) : nearOnly ? Math.min(meanConf(used), NEAR_VALUE_CONFIDENCE) : meanConf(used),
          page: line.page, bbox: bboxOf(used),
          ...(column ? { column: true } : {}),
          ...(used.every((w) => w.digital) ? { digital: true as const } : {}),
        };
      } else {
        const rest = span.filter((w) => !isNoise(w));
        f = {
          key: h.field.key, labelFound: true, raw: rest.length ? rest.map((w) => w.text).join(" ") : null, value: null,
          confidence: 0, page: line.page, bbox: rest.length ? bboxOf(rest) : bboxOf(line.words.slice(h.start, h.end)),
        };
      }
      add(f);
    });
  });
  const fmt = t.consumerNoFormat;
  if (fmt) {
    for (const f of found.get("consumerNo") ?? []) {
      if (typeof f.value === "string" && fmt.re.test(f.value)) f.value = f.value.replace(fmt.re, fmt.to);
    }
  }
  // Consumer name: label reads are cleaned (no consumer number glued on); rows starting "Name:" / "Supply to:" etc.
  // come after them, for bills whose label is not in the template.
  for (const f of found.get("consumerName") ?? []) {
    if (typeof f.value === "string") f.value = cleanConsumerName(f.value);
  }
  const named = nameRows(lines);
  if (named.length) found.set("consumerName", [...(found.get("consumerName") ?? []).filter((f) => f.value !== null), ...named]);
  // Address: the block read (all its rows) comes before the one-row read, which holds the first line at most.
  const addresses = addressBlocks(t, lines);
  if (addresses.length) found.set("address", [...addresses, ...(found.get("address") ?? []).filter((f) => f.value !== null)]);
  // "0000", "000000000000", "1111111111": not a consumer number. The next reading (or none) is used instead.
  for (const f of found.get("consumerNo") ?? []) {
    const fixed = typeof f.value === "string" ? repairConsumerNo(f.value) : null;
    if (fixed) { f.value = fixed; f.confidence = Math.min(f.confidence, 79); }   // letters read as digits: review
    if (f.value !== null && !isPlausibleConsumerNo(String(f.value))) f.value = null;
  }
  if (!(found.get("consumerNo") ?? []).some((f) => f.value !== null)) {
    const others = new Set((["billNo", "meterNo"] as const).flatMap((k) => (found.get(k) ?? []).map((f) => String(f.value ?? ""))));
    const guess = consumerNoWithoutLabel(t.supplier, lines, others);
    if (guess) found.set("consumerNo", [...(found.get("consumerNo") ?? []), guess]);
  }
  // Leading zeros are padding, not part of the number: "000092090825" is stored as "92090825" (owner, 7 Dec 2026).
  // Done after the checks above, which judge the number as printed.
  for (const f of found.get("consumerNo") ?? []) {
    if (typeof f.value === "string") f.value = stripLeadingZeros(f.value);
  }
  if (t.supplier === "BEST") {
    const rounded = bestRoundedPayable(lines, found.get("netPayable") ?? []);
    if (rounded) found.set("netPayable", [rounded, ...(found.get("netPayable") ?? [])]);
  }
  // The charge rows placed by their printed sum come before label reads, which a skewed scan pairs with the wrong row.
  if (t.supplier === "AEML") for (const f of aemlChargeRows(lines)) found.set(f.key, [f, ...(found.get(f.key) ?? [])]);
  if (t.supplier === "TPCD") {
    const tod = tpcdTodCharge(lines);
    if (tod) found.set("todCharge", [tod, ...(found.get("todCharge") ?? [])]);
    // The page 1 boxes placed by their arithmetic come before label reads, which a scattered box caption misleads.
    // The boxes print whole rupees; page 2's "Outstanding Amount ... (cr)1,660.20" keeps the paise of the same amount.
    for (const f of tpcdBoxes(lines)) {
      const rest = found.get(f.key) ?? [];
      const exact = rest.find((o) => typeof o.value === "number" && typeof f.value === "number" && !Number.isInteger(o.value)
        && Math.abs(o.value - f.value) < 1);
      found.set(f.key, [exact ? { ...f, value: exact.value } : f, ...rest]);
    }
    // "Billed Units" is kVAh on bills billed in kVAh (HT, LT above 20 kW, which also print "Total kVAh"); on small LT
    // bills (no kVAh anywhere) the billed units are kWh. TPCD bills units in whole numbers.
    // Only on positive evidence of an LT tariff: an unread tariff keeps kVAh as read.
    const lt = found.get("tariffCategory")?.some((f) => typeof f.value === "string" && /^LT/i.test(f.value));
    if (lt && !found.get("kwh")?.some((f) => f.value !== null) && !lines.some((l) => /Total\s*kVA\s*h/i.test(l.text))) {
      const billed = found.get("kvah");
      // Units are whole numbers: "1.226" is "1,226" with the comma read as a dot.
      const units = (f: ExtractedField): ExtractedField => typeof f.value === "number" && /^\d{1,3}\.\d{3}$/.test(String(f.raw ?? "").replace(/^\D+/, ""))
        ? { ...f, key: "kwh", value: Math.round(f.value * 1000) } : { ...f, key: "kwh" };
      if (billed) { found.set("kwh", billed.map(units)); found.delete("kvah"); }
    }
  }
  // A value read from a table column is estimated from pixels; the same value read beside its label somewhere else on
  // the bill (TPCD prints the totals in page 1 boxes and again on the payment slip: "Amt by Disc Dt.: Rs.472,943.00")
  // confirms it.
  const withAgreement = (chosen: ExtractedField, list: ExtractedField[]): ExtractedField => {
    // Only the bill totals, and only a non-zero amount: a stray zero, date or id matches too easily to confirm anything.
    if (!chosen.column || !AGREE_KEYS.includes(chosen.key) || typeof chosen.value !== "number" || chosen.value === 0) return chosen;
    const elsewhere = list.some((o) => o !== chosen && !o.column && o.value === chosen.value && o.confidence >= 80
      && (o.page !== chosen.page || !overlaps(o.bbox, chosen.bbox)));
    return elsewhere ? { ...chosen, agreed: true } : chosen;
  };
  const result = t.fields.map((field) => {
    const list = found.get(field.key);
    return fixRupeeAsDigit(list ? withAgreement(pick(field, list), list) : pick(field, list), lines);
  });
  function pick(field: TemplateField, list: ExtractedField[] | undefined): ExtractedField {
    if (!list) return { key: field.key, labelFound: false, raw: null, value: null, confidence: 0, page: null, bbox: null };
    const valid = list.filter((f) => f.value !== null);
    // AEML RTGS payee IDs (EPAEML...) are not consumer numbers. MSEDCL explanatory rate notices often precede
    // the actual Tax on Sale charge, so the final anchored value is the bill-table amount.
    if (t.supplier === "AEML" && field.key === "consumerNo") {
      return valid.find((f) => !/^EPAEML/i.test(String(f.value))) ?? list[0];
    }
    if (t.supplier === "MSEDCL" && field.key === "taxOnSale") return valid.at(-1) ?? list[0];
    // TPCD HT page 2 heads its meter table "Total kVAh … Total kWh" and its history table "… Power Factor", so a
    // column read under those headings is a reading or a past month; the summary row ("Total kWh : 37,840",
    // "Power Factor: 0.992(Lag)") is this bill's value.
    if (t.supplier === "TPCD" && TPCD_SUMMARY_KEYS.includes(field.key)) return valid.find((f) => !f.column) ?? valid[0] ?? list[0];
    return valid[0] ?? list[0];
  }
  // AEML's digital bill splits "Meter / Number" over two header rows. Recover the five ordered values from the
  // first numeric row beneath "Present / Previous / Multiplying" when ordinary label extraction could not.
  if (t.supplier === "AEML" && result.some((f) => ["meterNo", "prevReading", "presentReading", "multiplyingFactor", "kwh"].includes(f.key) && f.value === null)) {
    const hi = lines.findIndex((l) => /present/i.test(l.text) && /previous/i.test(l.text) && /multiplying/i.test(l.text));
    const row = hi >= 0 ? lines.slice(hi + 1, hi + 5).find((l) => l.words.filter((w) => parseNumber(w.text) !== null).length >= 5) : undefined;
    if (row) {
      const nums = row.words.filter((w) => parseNumber(w.text) !== null).slice(0, 5);
      const keys: (keyof BillValues)[] = ["meterNo", "presentReading", "prevReading", "multiplyingFactor", "kwh"];
      keys.forEach((key, i) => {
        const at = result.findIndex((f) => f.key === key);
        if (at < 0 || result[at].value !== null || !nums[i]) return;
        result[at] = { key, labelFound: true, raw: nums[i].text,
          value: key === "meterNo" ? parseValue("id", nums[i].text) : parseValue("number", nums[i].text),
          confidence: nums[i].conf, page: row.page, bbox: bboxOf([nums[i]]), column: true,
          ...(nums[i].digital ? { digital: true as const } : {}) };
      });
    }
  }
  return result;
}

export function toBillValues(fields: ExtractedField[]): BillValues {
  const v = emptyBillValues() as unknown as Record<keyof BillValues, string | number | null>;
  for (const f of fields) v[f.key] = f.value;
  return v as unknown as BillValues;
}
