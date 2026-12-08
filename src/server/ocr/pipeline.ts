import { extractFields, toBillValues, type ExtractedField } from "@/domain/ocr/extract";
import { ALWAYS_REQUIRED, billGrade, gradeFields, type GradedField } from "@/domain/ocr/grade";
import {
  aemlAnnexureAccount, detectSupplier, templateFor, TEMPLATES, withAllSupplierLabels, type SupplierTemplate,
} from "@/domain/ocr/templates";
import { fullText, groupLines, type OcrLine, type OcrWord } from "@/domain/ocr/tsv";
import { BILL_VALUE_KEYS, emptyBillValues, type BillValues, type Grade, type SupplierCode } from "@/domain/types";
import { applyTruth, judge } from "@/domain/truth/engine";
import type { Key, TruthContext, TruthResult } from "@/domain/truth/types";
import { configuredEngine, type OcrEngine, type OcrFileContext } from "./engine";
import { checkQuality } from "./quality";
import { MAX_PAGE_HEIGHT, rasterize } from "./raster";
import { extractPdfText, isUsablePdfText } from "./pdf-text";
import { vlmConfig, vlmRead, type VlmConfig } from "./vlm";

/** What the VLM step did for one bill: null when it was not asked (off, nothing to settle, or unknown supplier). */
export interface VlmOutcome { asked: Key[]; answered: Key[]; ms: number; error?: string }

export type OcrResult =
  | {
      ok: true;
      supplier: SupplierCode | null;
      /** The supplier name was not found in the text; the layout was chosen by which labels read the most fields. */
      supplierGuessed?: boolean;
      /** The fields before the truth engine (after the VLM merge and its caps, regraded): the queue re-judges from these. */
      graded: GradedField[];
      /** `applyTruth(graded)`: the grades the pipeline itself settled on. */
      fields: GradedField[];
      values: BillValues;
      truth: TruthResult;
      vlm: VlmOutcome | null;
      grade: Grade;
      pages: string[];
      width: number;
      height: number;
      durationMs: number;
    }
  | { ok: false; reason: string; message: string };

/** Collaborators, injectable for tests. */
export interface OcrDeps {
  engine: OcrEngine;
  rasterize: typeof rasterize;
  checkQuality: typeof checkQuality;
  extractPdfText: typeof extractPdfText;
  /** The vision model asked for the fields the truth engine cannot settle; null = off. */
  vlm: typeof vlmRead | null;
  /** Its service settings; null = off. Both must be set for the VLM to be asked. */
  vlmConfig: VlmConfig | null;
}
/** OCR_SERVICE_URL set: PaddleOCR service, Tesseract per page when it fails. Unset: Tesseract only. VLM only with VLM_SERVICE_URL. */
const VLM_CONFIG = vlmConfig();
const DEFAULT_DEPS: OcrDeps = {
  engine: configuredEngine(), rasterize, checkQuality, extractPdfText, vlm: VLM_CONFIG ? vlmRead : null, vlmConfig: VLM_CONFIG,
};

export const OCR_FAILED_MESSAGE = "We could not read this file. Please try again or upload a clearer scan.";
export const PAGE_TOO_LONG_MESSAGE = "Please upload one bill page per image: this page is too long to read";
export const ANNEXURE_REASON = "annexure_page";

export function annexureMessage(account: string): string {
  return `This is the contract annexure of an Adani joint invoice${account ? ` (account ${account})` : ""}, not a bill. ` +
    "Only the invoice page is needed; it was not added as a bill.";
}

/** Unknown layout: nothing can be trusted, every field is C and goes to a person. */
function unknownSupplierFields(): GradedField[] {
  return BILL_VALUE_KEYS.map((key) => ({
    key, labelFound: false, raw: null, value: null, confidence: 0, page: null, bbox: null, grade: "C" as Grade, notApplicable: false,
  }));
}

function logFailure(stage: string, filePath: string, e: unknown) {
  // Technical detail stays in the server log; the user only sees OCR_FAILED_MESSAGE.
  console.error(`[ocr] ${stage} failed for ${filePath}:`, e);
}

/**
 * `graded` are the fields before the truth engine adjusted their grades, and `required` the template's required keys:
 * the VLM merge starts from them and grades the merged reading again.
 */
type BillRead =
  | { ok: true; supplier: SupplierCode | null; supplierGuessed?: boolean; graded: GradedField[]; required?: Key[]; fields: GradedField[];
      values: BillValues; truth: TruthResult }
  | { ok: false; reason: string; message: string };

/** Annexure filter -> supplier detection -> template extraction -> grading, for one file's words. */
function readBill(words: OcrWord[]): BillRead {
  // AEML joint invoices come with a contract annexure (street lights: 107 pages). Those pages are not bills and
  // their "Meter No." column is not the invoice's meter: leave them out, and reject a file that is only annexure.
  const pageNos = [...new Set(words.map((w) => w.page))];
  const annexure = new Map(pageNos.flatMap((p) => {
    const acct = aemlAnnexureAccount(fullText(groupLines(words.filter((w) => w.page === p))));
    return acct === null ? [] : [[p, acct] as const];
  }));
  if (pageNos.length > 0 && annexure.size === pageNos.length) {
    return { ok: false, reason: ANNEXURE_REASON, message: annexureMessage([...annexure.values()].find(Boolean) ?? "") };
  }
  const lines = groupLines(annexure.size ? words.filter((w) => !annexure.has(w.page)) : words);
  let supplier = detectSupplier(fullText(lines));
  let supplierGuessed = false;
  if (supplier === null) {
    // The name may be only in the logo (an image) or the page an unlabelled scan: try every layout.
    supplier = guessSupplierByLabels(lines);
    supplierGuessed = supplier !== null;
  }
  if (supplier === null) {
    const fields = unknownSupplierFields();
    const values = emptyBillValues();
    return { ok: true, supplier, graded: fields, fields, values, truth: judge(fields, values, { supplier: null }) };
  }
  const t = templateFor(supplier, fullText(lines));
  let extracted = withLabelFallback(t, lines, extractFields(t, lines));
  // A guessed layout is never trusted on its own: every value is at most B until a check or a person confirms it.
  if (supplierGuessed) extracted = extracted.map((f) => ({ ...f, confidence: Math.min(f.confidence, FALLBACK_CONFIDENCE) }));
  const values = toBillValues(extracted);
  const graded = gradeFields(extracted, values, supplier, t.required);
  const truth = judge(graded, values, { supplier });
  return { ok: true, supplier, supplierGuessed, graded, required: t.required, fields: applyTruth(graded, truth), values, truth };
}

/** Confidence cap for a value read with another supplier's label or on a guessed layout: below A (80). */
export const FALLBACK_CONFIDENCE = 70;

/**
 * Fields the supplier's own labels did not find are read again with every label the other suppliers print for the
 * same field ("Bill Amount" / "Amount Payable" / "Net Bill Amount"). Only empty fields are filled, at most grade B.
 */
export function withLabelFallback(t: SupplierTemplate, lines: OcrLine[], extracted: ExtractedField[]): ExtractedField[] {
  const missing = extracted.filter((f) => f.value === null).map((f) => f.key);
  if (missing.length === 0) return extracted;
  const again = new Map(extractFields(withAllSupplierLabels(t, missing), lines).map((f) => [f.key, f]));
  return extracted.map((f) => {
    const g = f.value === null ? again.get(f.key) : undefined;
    return g && g.value !== null ? { ...g, confidence: Math.min(g.confidence, FALLBACK_CONFIDENCE), labelFallback: true } : f;
  });
}

/**
 * Supplier for a bill whose name was not found in the text: the layout whose labels read the most core fields
 * (consumer number, bill month, due date, units, energy charge, net payable ...). Needs at least 3 of them.
 */
export function guessSupplierByLabels(lines: OcrLine[]): SupplierCode | null {
  let best: { code: SupplierCode; core: number; all: number } | null = null;
  for (const code of Object.keys(TEMPLATES) as SupplierCode[]) {
    const ex = extractFields(TEMPLATES[code], lines);
    const core = ex.filter((f) => f.value !== null && (ALWAYS_REQUIRED as string[]).includes(f.key)).length;
    const all = ex.filter((f) => f.value !== null).length;
    if (!best || core > best.core || (core === best.core && all > best.all)) best = { code, core, all };
  }
  return best && best.core >= 3 ? best.code : null;
}

/** Confidence given to a value taken from the VLM: below the 80 an OCR value needs to be lifted, so only a closure decides. */
export const VLM_CONFIDENCE = 70;

function sameValue(a: string | number, b: string | number): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 0.005;
  return String(a).replace(/\s+/g, "").toLowerCase() === String(b).replace(/\s+/g, "").toLowerCase();
}

/**
 * Merges the VLM's readings into the graded fields (before truth grading). For each key the VLM answered:
 * - OCR read nothing: the VLM value is taken (source "vlm", confidence 70, grade B) only when no check blaming the key
 *   fails with it. Otherwise the key stays unread, with `vlmNote` "VLM read <x>; it does not add up with the other values".
 * - Same value: the OCR field stays, marked `vlmAgreed`.
 * - Different value: the VLM value is taken (grade B) only on a tight closure: OCR's value failed a check blaming the
 *   key, and with the VLM's value every check that failed passes with non-empty `lifts` (a closure within one rupee) and
 *   no check blaming the key fails. A swap notes "OCR read <x>; ...". Otherwise OCR's value stays at grade C with
 *   `vlmNote` "VLM read <x>".
 * Every field the VLM answered for keeps its reading in `vlmValue`, and OCR's in `ocrValue`. Grades A come only from
 * `applyTruth` afterwards.
 */
export function mergeVlm(
  fields: GradedField[], values: BillValues, vlmValues: Partial<Record<Key, string | number>>, ctx: TruthContext,
): { fields: GradedField[]; values: BillValues } {
  const out = { ...values };
  const blamed = (r: TruthResult, key: Key) => r.checks.filter((c) => c.keys.includes(key) && c.outcome !== "skip");
  const ocrRun = judge(fields, values, ctx);
  const withVlm = (key: Key, vlm: string | number) =>
    judge(fields.map((x) => (x.key === key ? { ...x, value: vlm } : x)), { ...values, [key]: vlm } as BillValues, ctx);
  const merged = fields.map((f): GradedField => {
    const vlm = vlmValues[f.key];
    if (vlm === undefined || vlm === null || f.notApplicable) return f;
    const take = (note?: string): GradedField => {
      (out as Record<Key, unknown>)[f.key] = vlm;
      return { key: f.key, labelFound: f.labelFound, raw: String(vlm), value: vlm, confidence: VLM_CONFIDENCE, page: null,
        bbox: null, grade: "B", notApplicable: false, source: "vlm", vlmValue: vlm, ocrValue: f.value,
        ...(note ? { vlmNote: note } : {}) };
    };
    const vlmChecks = () => blamed(withVlm(f.key, vlm), f.key);
    if (f.value === null) {
      if (vlmChecks().every((c) => c.outcome !== "fail")) return take();
      return { ...f, vlmValue: vlm, vlmNote: `VLM read ${vlm}; it does not add up with the other values` };
    }
    if (sameValue(f.value, vlm)) return { ...f, vlmAgreed: true, vlmValue: vlm, ocrValue: f.value };
    const failedIds = new Set(blamed(ocrRun, f.key).filter((c) => c.outcome === "fail").map((c) => c.id));
    const after = vlmChecks();
    const closes = failedIds.size > 0 && after.every((c) => c.outcome !== "fail")
      && [...failedIds].every((id) => after.some((c) => c.id === id && c.outcome === "pass" && c.lifts.length > 0));
    if (closes) return take(`OCR read ${f.value}; VLM value accepted because the bill's sum closes with it`);
    return { ...f, grade: "C", vlmNote: `VLM read ${vlm}`, vlmValue: vlm, ocrValue: f.value };
  });
  return { fields: merged, values: out };
}

/** Asks the VLM for the keys the truth engine could not settle and re-judges with its answers. Never throws. */
async function settleWithVlm(d: OcrDeps, read: Extract<BillRead, { ok: true }>, pages: string[], filePath: string)
  : Promise<{ read: Extract<BillRead, { ok: true }>; vlm: VlmOutcome | null }> {
  const asked = read.truth.needsVlm;
  if (!d.vlm || !d.vlmConfig || !read.supplier || asked.length === 0) return { read, vlm: null };
  const t0 = Date.now();
  let answer: Awaited<ReturnType<typeof vlmRead>>;
  try {
    answer = await d.vlm(pages, asked, read.supplier, d.vlmConfig);
  } catch (e) {
    logFailure("vlm", filePath, e);
    answer = { ok: false, reason: "vlm_unavailable", ms: Date.now() - t0 };
  }
  if (!answer.ok) return { read, vlm: { asked, answered: [], ms: answer.ms, error: answer.reason } };
  const given = Object.fromEntries(asked.flatMap((k) => (answer.values[k] == null ? [] : [[k, answer.values[k]!]]))) as
    Partial<Record<Key, string | number>>;
  const answered = Object.keys(given) as Key[];
  try {
    const ctx: TruthContext = { supplier: read.supplier };
    const merged = mergeVlm(read.graded, read.values, given, ctx);
    // Grade the merged reading again (the OCR grades were set against the values the VLM corrected), keeping the
    // merge's caps: a VLM value is at most B before the truth engine, and a kept OCR value the VLM disagreed with is C.
    const fields = gradeFields(merged.fields, merged.values, read.supplier, read.required).map((f) =>
      f.source === "vlm" ? (f.grade === "A" ? { ...f, grade: "B" as Grade } : f) : f.vlmNote ? { ...f, grade: "C" as Grade } : f);
    const truth = judge(fields, merged.values, ctx);
    // applyTruth also sends a VLM value that still conflicts with the bill to a person (grade C).
    return {
      read: { ...read, graded: fields, fields: applyTruth(fields, truth), values: merged.values, truth },
      vlm: { asked, answered, ms: answer.ms },
    };
  } catch (e) {
    logFailure("vlm merge", filePath, e);
    return { read, vlm: { asked, answered, ms: answer.ms, error: "vlm_merge_failed" } };
  }
}

const trusted = (f: GradedField) => f.value !== null && (f.grade === "A" || f.grade === "B");

/** Fields read with a value graded A or B: how much of a reading can be trusted. */
export function trustedFieldCount(fields: GradedField[]): number {
  return fields.filter(trusted).length;
}

/** Core fields a text layer read may miss before the pages are OCR'd too (some bills print no bill number). */
const WEAK_CORE_SLACK = 1;

/**
 * A text layer read is weak when more than one core field (one every bill carries) is not read with grade A/B. Genuine digital
 * bills read all of them from their text layer; a page "printed to PDF" from a phone browser (Skia/PDF, Type 3
 * fonts) has a text layer with split Marathi words and mixed columns that misses most of them.
 */
export function isWeakRead(fields: GradedField[]): boolean {
  const core = fields.filter((f) => (ALWAYS_REQUIRED as string[]).includes(f.key) && !f.notApplicable);
  return core.filter(trusted).length < core.length - WEAK_CORE_SLACK;
}

/** Core fields (ones every bill carries) read with grade A/B. */
function trustedCoreCount(fields: GradedField[]): number {
  return fields.filter((f) => (ALWAYS_REQUIRED as string[]).includes(f.key) && !f.notApplicable && trusted(f)).length;
}

/**
 * Whether reading `b` beats reading `a`: more trusted core fields first (consumer number, bill month, due date, units,
 * energy charge, net payable decide whether the bill can be processed at all), then more trusted fields overall.
 */
export function readsBetter(b: GradedField[], a: GradedField[]): boolean {
  const core = trustedCoreCount(b) - trustedCoreCount(a);
  return core !== 0 ? core > 0 : trustedFieldCount(b) > trustedFieldCount(a);
}

async function recognizePages(d: OcrDeps, pages: string[]): Promise<OcrWord[]> {
  const words: OcrWord[] = [];
  const file: OcrFileContext = {};
  for (const [i, png] of pages.entries()) words.push(...(await d.engine.recognize(png, i + 1, file)));
  return words;
}

/**
 * raster -> page-length guard -> quality gate (page 1) -> text layer or OCR of each page -> supplier detection ->
 * template extraction -> grading -> truth engine -> VLM for the fields it cannot settle (when configured), re-judged.
 * A digital PDF is read from its text layer; when that read is weak the pages are OCR'd as well and the reading with
 * more trusted fields wins (ties keep the text layer). Never throws: unreadable input, rejected scans and engine
 * failures (missing binary, timeout, oversized output, image decode errors) all come back as { ok: false, reason,
 * message }; a VLM failure leaves the reading as it was, with `vlm.error`.
 */
export async function runOcr(filePath: string, mime: string, workDir: string, deps: Partial<OcrDeps> = {}): Promise<OcrResult> {
  const d = { ...DEFAULT_DEPS, ...deps };
  const t0 = Date.now();
  let textWords: OcrWord[] | null = null;
  if (mime === "application/pdf") {
    const layer = await d.extractPdfText(filePath);
    if (layer && isUsablePdfText(layer)) {
      const candidate = detectSupplier(fullText(groupLines(layer.words)));
      if (candidate) textWords = layer.words;
    }
  }
  let raster: Awaited<ReturnType<typeof rasterize>>;
  try {
    raster = await d.rasterize(filePath, mime, workDir);
  } catch (e) {
    logFailure("rasterize", filePath, e);
    return { ok: false, reason: "unreadable_file", message: "The file could not be read as an image or PDF" };
  }
  if (raster.maxHeight > MAX_PAGE_HEIGHT) return { ok: false, reason: "page_too_long", message: PAGE_TOO_LONG_MESSAGE };

  try {
    const q = await d.checkQuality(raster.pages[0]);
    if (!q.ok) return { ok: false, reason: q.reason!, message: q.message! };

    let read: BillRead;
    if (!textWords) {
      read = readBill(await recognizePages(d, raster.pages));
    } else {
      read = readBill(textWords);
      if (read.ok && isWeakRead(read.fields)) {
        try {
          const image = readBill(await recognizePages(d, raster.pages));
          // OCR finding only annexure pages wins: the weak text layer may have missed the annexure marker.
          if (!image.ok || readsBetter(image.fields, read.fields)) read = image;
        } catch (e) {
          // The text layer reading stands; the OCR failure is only logged.
          logFailure("ocr after weak text layer", filePath, e);
        }
      }
    }
    if (!read.ok) return read;
    const settled = await settleWithVlm(d, read, raster.pages, filePath);
    read = settled.read;
    return {
      ok: true, supplier: read.supplier, ...(read.supplierGuessed ? { supplierGuessed: true } : {}), graded: read.graded, fields: read.fields, values: read.values, truth: read.truth, vlm: settled.vlm,
      grade: billGrade(read.fields),
      pages: raster.pages, width: raster.width, height: raster.height, durationMs: Date.now() - t0,
    };
  } catch (e) {
    logFailure("quality/ocr", filePath, e);
    return { ok: false, reason: "ocr_failed", message: OCR_FAILED_MESSAGE };
  }
}
