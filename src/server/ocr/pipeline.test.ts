import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BILL_VALUE_KEYS } from "@/domain/types";
import { parseTsv, type OcrWord } from "@/domain/ocr/tsv";
import type { OcrEngine } from "./engine";
import { OCR_FAILED_MESSAGE, PAGE_TOO_LONG_MESSAGE, isWeakRead, readsBetter, runOcr, type OcrDeps } from "./pipeline";
import { paddleWords } from "./paddle-fixtures";

// Unit tests with stub collaborators: no Tesseract, pdftoppm or image files involved.
const raster = (maxHeight = 2339): OcrDeps["rasterize"] =>
  async () => ({ pages: ["/work/page-1.png"], width: 1654, height: 2339, maxHeight });
const okQuality: OcrDeps["checkQuality"] = async () => ({ ok: true });
const fixtureEngine = (id: string): OcrEngine => ({
  name: "stub", version: async () => "stub",
  recognize: async (_png, page) => parseTsv(readFileSync(path.join(__dirname, "../../domain/ocr/__fixtures__", `${id}.tsv`), "utf8"), page),
});
const throwingEngine: OcrEngine = {
  name: "stub", version: async () => "stub",
  recognize: async () => { throw Object.assign(new Error("spawn tesseract ENOENT"), { code: "ENOENT" }); },
};

describe("runOcr", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads a clean sample bill end to end with stub engine (grade A)", async () => {
    const r = await runOcr("x.png", "image/png", "/work", { rasterize: raster(), checkQuality: okQuality, engine: fixtureEngine("S01") });
    expect(r).toMatchObject({ ok: true, supplier: "AEML", grade: "A" });
    if (r.ok) expect(r.values.consumerNo).toBe("102000451231");
  });

  it("carries a truth verdict for every bill value key", async () => {
    const r = await runOcr("x.png", "image/png", "/work", { rasterize: raster(), checkQuality: okQuality, engine: fixtureEngine("S01") });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.truth.fields.map((f) => f.key).sort()).toEqual([...BILL_VALUE_KEYS].sort());
  });

  it("uses a substantial digital-PDF text layer and does not invoke OCR", async () => {
    const engine = { ...throwingEngine, recognize: vi.fn() };
    const source = await fixtureEngine("S01").recognize("unused", 1);
    const r = await runOcr("x.pdf", "application/pdf", "/work", {
      rasterize: raster(), checkQuality: okQuality, engine,
      extractPdfText: async () => ({ words: source, text: source.map((w) => w.text).join(" ") }),
    });
    expect(r).toMatchObject({ ok: true, supplier: "AEML", grade: "A" });
    if (r.ok) expect(r.truth.fields).toHaveLength(BILL_VALUE_KEYS.length);
    expect(engine.recognize).not.toHaveBeenCalled();
  });

  it("engine failure (missing binary, timeout, maxBuffer) -> ocr_failed, no throw, detail only in the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runOcr("x.png", "image/png", "/work", { rasterize: raster(), checkQuality: okQuality, engine: throwingEngine });
    expect(r).toEqual({ ok: false, reason: "ocr_failed", message: OCR_FAILED_MESSAGE });
    expect(JSON.stringify(r)).not.toContain("ENOENT");
    expect(log).toHaveBeenCalled();
  });

  it("quality check failure (e.g. sharp decode error) -> ocr_failed, no throw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runOcr("x.png", "image/png", "/work", {
      rasterize: raster(), engine: fixtureEngine("S01"), checkQuality: async () => { throw new Error("VipsJpeg: premature end"); },
    });
    expect(r).toEqual({ ok: false, reason: "ocr_failed", message: OCR_FAILED_MESSAGE });
  });

  it("rasterize failure -> unreadable_file", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runOcr("x.pdf", "application/pdf", "/work", {
      rasterize: async () => { throw new Error("pdftoppm: syntax error"); }, checkQuality: okQuality, engine: throwingEngine,
    });
    expect(r).toMatchObject({ ok: false, reason: "unreadable_file" });
  });

  it("a page taller than A4 at 300 dpi is rejected before OCR", async () => {
    const engine = { ...throwingEngine, recognize: vi.fn() };
    const r = await runOcr("x.png", "image/png", "/work", { rasterize: raster(9000), checkQuality: okQuality, engine });
    expect(r).toEqual({ ok: false, reason: "page_too_long", message: PAGE_TOO_LONG_MESSAGE });
    expect(engine.recognize).not.toHaveBeenCalled();
  });

  it("quality rejection is passed through", async () => {
    const r = await runOcr("x.png", "image/png", "/work", {
      rasterize: raster(), engine: throwingEngine,
      checkQuality: async () => ({ ok: false, reason: "blurred", message: "Please scan again: the image is blurred" }),
    });
    expect(r).toEqual({ ok: false, reason: "blurred", message: "Please scan again: the image is blurred" });
  });
});

describe("weak PDF text layer (phone browser 'print to PDF'): the pages are OCR'd as well", () => {
  afterEach(() => vi.restoreAllMocks());
  const s01 = () => fixtureEngine("S01").recognize("unused", 1);
  const layer = (words: OcrWord[]): OcrDeps["extractPdfText"] => async () => ({ words, text: words.map((w) => w.text).join(" ") });
  const wordsEngine = (words: OcrWord[]): OcrEngine => ({ name: "stub", version: async () => "stub", recognize: vi.fn(async () => words) });
  // The supplier's name and the labels are in the text layer, the values are not (as for split/missing words).
  const noDigits = (ws: OcrWord[]) => ws.filter((w) => !/\d/.test(w.text));

  it("text layer reads few core fields -> OCR runs and its better reading is used", async () => {
    const engine = wordsEngine(await s01());
    const r = await runOcr("x.pdf", "application/pdf", "/work", {
      rasterize: raster(), checkQuality: okQuality, engine, extractPdfText: layer(noDigits(await s01())),
    });
    expect(engine.recognize).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: true, supplier: "AEML", grade: "A", values: { consumerNo: "102000451231" } });
  });

  it("OCR reads even less than the weak text layer -> the text layer reading stands", async () => {
    const engine = wordsEngine(noDigits(await s01()));
    const text = (await s01()).filter((w) => !/102000451231|28-10-2026/.test(w.text));
    const r = await runOcr("x.pdf", "application/pdf", "/work", { rasterize: raster(), checkQuality: okQuality, engine, extractPdfText: layer(text) });
    expect(engine.recognize).toHaveBeenCalled();
    expect(r).toMatchObject({ ok: true, supplier: "AEML", values: { consumerNo: null, dueDate: null, billNo: "AE2609-5512093" } });
  });

  it("OCR failing after a weak text layer -> the text layer reading, not ocr_failed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runOcr("x.pdf", "application/pdf", "/work", {
      rasterize: raster(), checkQuality: okQuality, engine: throwingEngine, extractPdfText: layer(noDigits(await s01())),
    });
    expect(r).toMatchObject({ ok: true, supplier: "AEML", grade: "C" });
    expect(log).toHaveBeenCalled();
  });

  it("OCR finds only annexure pages behind a weak text layer -> annexure rejection, not a bill", async () => {
    const r = await runOcr("x.pdf", "application/pdf", "/work", { rasterize: rasterN(1), checkQuality: okQuality,
      engine: pagesEngine(["aeml-annexure-paddle.json", 1]), extractPdfText: layer(noDigits(await s01())) });
    expect(r).toMatchObject({ ok: false, reason: "annexure_page" });
  });

  it("one core field missing is not weak (e.g. a bill without a bill number); two are", async () => {
    const r = await runOcr("x.pdf", "application/pdf", "/work", { rasterize: raster(), checkQuality: okQuality, engine: fixtureEngine("S01") });
    if (!r.ok) throw new Error("S01 should read");
    const without = (...keys: string[]) => r.fields.map((f) => (keys.includes(f.key) ? { ...f, value: null, grade: "C" as const } : f));
    expect(isWeakRead(r.fields)).toBe(false);
    expect(isWeakRead(without("billNo"))).toBe(false);
    expect(isWeakRead(without("billNo", "kwh"))).toBe(true);
  });

  it("a reading with more trusted core fields wins over one with more optional fields", async () => {
    const r = await runOcr("x.pdf", "application/pdf", "/work", { rasterize: raster(), checkQuality: okQuality, engine: fixtureEngine("S01") });
    if (!r.ok) throw new Error("S01 should read");
    const core = ["consumerNo", "billNo", "billingMonth", "dueDate", "kwh", "energyCharge", "netPayable"];
    // Text: every optional field, two core fields missing. Image: every core field, three optional fields missing.
    const text = r.fields.map((f) => (["consumerNo", "dueDate"].includes(f.key) ? { ...f, value: null, grade: "C" as const } : f));
    const optional = r.fields.filter((f) => f.value !== null && !core.includes(f.key)).slice(0, 3).map((f) => f.key);
    const image = r.fields.map((f) => (optional.includes(f.key) ? { ...f, value: null, grade: "C" as const } : f));
    expect(optional).toHaveLength(3);
    expect(readsBetter(image, text)).toBe(true);
    expect(readsBetter(text, image)).toBe(false);
    expect(readsBetter(r.fields, r.fields)).toBe(false);
  });
});

const pagesEngine = (...pages: [file: string, page: number][]): OcrEngine => ({
  name: "stub", version: async () => "stub",
  recognize: async (_png, n) => paddleWords(pages[n - 1][0], pages[n - 1][1], n),
});
const rasterN = (n: number): OcrDeps["rasterize"] =>
  async () => ({ pages: Array.from({ length: n }, (_, i) => `/work/page-${i + 1}.png`), width: 1654, height: 2339, maxHeight: 2339 });

describe("AEML joint invoice and its contract annexure", () => {
  it("rejects an annexure-only file instead of making a bill", async () => {
    const r = await runOcr("x.png", "image/png", "/work", { rasterize: rasterN(1), checkQuality: okQuality,
      engine: pagesEngine(["aeml-annexure-paddle.json", 1]) });
    expect(r).toMatchObject({ ok: false, reason: "annexure_page" });
    expect(!r.ok && r.message).toContain("259999203");
  });

  it("invoice + annexure pages: one bill from the invoice, no meter number from the annexure", async () => {
    const r = await runOcr("x.png", "image/png", "/work", { rasterize: rasterN(2), checkQuality: okQuality,
      engine: pagesEngine(["aeml-joint-invoice-paddle.json", 1], ["aeml-annexure-paddle.json", 1]) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.values).toMatchObject({ billNo: "10009999369", netPayable: 18918780, meterNo: null });
    expect(r.fields.find((f) => f.key === "meterNo")).toMatchObject({ notApplicable: true });
    expect(r.grade).not.toBe("C");
  });
});

describe("fields the truth engine cannot settle go to the VLM", () => {
  const s01 = () => fixtureEngine("S01").recognize("unused", 1);
  const engineOf = (edit: (ws: OcrWord[]) => OcrWord[]): OcrEngine => ({
    name: "stub", version: async () => "stub", recognize: async () => edit(await s01()),
  });
  const without = (text: string) => engineOf((ws) => ws.filter((w) => w.text !== text));
  const replaced = (from: string, to: string) => engineOf((ws) => ws.map((w) => (w.text === from ? { ...w, text: to } : w)));
  const cfg: OcrDeps["vlmConfig"] = { url: "http://vlm.test", model: "test", apiKey: null, timeoutMs: 1000 };
  // What the bill really says; the fake VLM answers each asked key from this unless overridden.
  const truth: Record<string, string | number> = { energyCharge: 11822, fixedCharge: 540, wheelingCharge: 2217, fac: 575,
    electricityDuty: 1364, taxOnSale: 296, pfAdjustment: 0, arrears: 0, netPayable: 16814 };
  const fakeVlm = (over: Record<string, string | number> = {}) => vi.fn<NonNullable<OcrDeps["vlm"]>>(async (_pages, keys) => ({
    ok: true, ms: 7, values: Object.fromEntries(keys.flatMap((k) => (k in over ? [[k, over[k]]] : k in truth ? [[k, truth[k]]] : []))),
  }));
  const run = (engine: OcrEngine, vlm: OcrDeps["vlm"], vlmConfig: OcrDeps["vlmConfig"] = cfg) =>
    runOcr("x.png", "image/png", "/work", { rasterize: raster(), checkQuality: okQuality, engine, vlm, vlmConfig });
  const field = (r: Awaited<ReturnType<typeof runOcr>>, k: string) => (r.ok ? r.fields.find((f) => f.key === k)! : undefined);
  const reasons = (r: Awaited<ReturnType<typeof runOcr>>, k: string) => (r.ok ? r.truth.fields.find((f) => f.key === k)!.reasons : []);

  it("(a) OCR missed the amount payable; the VLM's value closes T-CHARGES -> taken from the VLM, grade A", async () => {
    const vlm = fakeVlm();
    const r = await run(without("16,814.00"), vlm);
    expect(vlm).toHaveBeenCalledTimes(1);
    const [pages, keys, supplier, passedCfg] = vlm.mock.calls[0];
    expect(pages).toEqual(["/work/page-1.png"]);
    expect(keys).toContain("netPayable");
    expect(supplier).toBe("AEML");
    expect(passedCfg).toBe(cfg);
    expect(r).toMatchObject({ ok: true, grade: "A", values: { netPayable: 16814 } });
    expect(field(r, "netPayable")).toMatchObject({ value: 16814, source: "vlm", vlmValue: 16814, confidence: 70, grade: "A" });
    expect(r.ok && r.truth.fields.find((f) => f.key === "netPayable")!.verdict).toBe("confirmed");
    expect(r.ok && r.vlm).toMatchObject({ asked: expect.arrayContaining(["netPayable"]), answered: ["netPayable"] });
    expect(r.ok && r.vlm!.error).toBeUndefined();
  });

  it("(a) a VLM component that closes T-CHARGES stays B: the closure cannot tell components apart", async () => {
    const r = await run(without("11,822.00"), fakeVlm());
    expect(field(r, "energyCharge")).toMatchObject({ value: 11822, source: "vlm", grade: "B" });
    expect(r.ok && r.values.energyCharge).toBe(11822);
  });

  it("(b) a VLM number for a missing key that fails a check is not taken; the other fields keep their grades", async () => {
    const base = await run(without("16,814.00"), null);
    const off = await run(without("16,814.00"), fakeVlm({ netPayable: 18000 }));
    const note = "VLM read 18000; it does not add up with the other values";
    expect(field(off, "netPayable")).toMatchObject({ value: null, grade: "C", vlmValue: 18000, vlmNote: note });
    expect(field(off, "netPayable")!.source).toBeUndefined();
    expect(off.ok && off.values.netPayable).toBeNull();
    expect(reasons(off, "netPayable")).toEqual(["not read", note]);
    if (!off.ok || !base.ok) throw new Error("should read");
    expect(off.fields.map((f) => [f.key, f.grade])).toEqual(base.fields.map((f) => [f.key, f.grade]));
  });

  it("(b) a plausible VLM number that only passes loosely is set at B, never A (Review Focus 2)", async () => {
    // Inside T-CHARGES' 1% tolerance but more than one rupee out: a pass that confirms nothing.
    const near = await run(without("16,814.00"), fakeVlm({ netPayable: 16900 }));
    expect(field(near, "netPayable")).toMatchObject({ value: 16900, source: "vlm", grade: "B" });
    expect(near.ok && near.grade).not.toBe("A");
  });

  it("(c) OCR misread a component (T-CHARGES fails) and the VLM's value closes it -> the VLM wins", async () => {
    const r = await run(replaced("2,217.00", "3,217.00"), fakeVlm());
    const swapNote = "OCR read 3217; VLM value accepted because the bill's sum closes with it";
    expect(field(r, "wheelingCharge")).toMatchObject({ value: 2217, source: "vlm", vlmValue: 2217, ocrValue: 3217, vlmNote: swapNote, grade: "B" });
    expect(reasons(r, "wheelingCharge")).toContain(swapNote);
    expect(r.ok && r.values.wheelingCharge).toBe(2217);
    expect(r.ok && r.truth.checks.find((c) => c.id === "T-CHARGES")!.outcome).toBe("pass");
    // Keys the VLM read the same are confirmed by that agreement, keep their OCR grade and are not marked as VLM values.
    expect(field(r, "fixedCharge")).toMatchObject({ value: 540, vlmAgreed: true, vlmValue: 540, ocrValue: 540, grade: "A" });
    expect(field(r, "fixedCharge")!.source).toBeUndefined();
    expect(field(r, "netPayable")).toMatchObject({ value: 16814, grade: "A" });
  });

  it("(c) the VLM's different value does not close either -> OCR value kept at C, the VLM reading in the reasons", async () => {
    const r = await run(replaced("2,217.00", "3,217.00"), fakeVlm({ wheelingCharge: 2900 }));
    expect(field(r, "wheelingCharge")).toMatchObject({ value: 3217, grade: "C", vlmValue: 2900, vlmNote: "VLM read 2900" });
    expect(field(r, "wheelingCharge")!.source).toBeUndefined();
    expect(reasons(r, "wheelingCharge")).toContain("VLM read 2900");
    expect(r.ok && r.grade).toBe("C");
  });

  it("(c) a different VLM value that closes only within 1% (not to the rupee) does not swap", async () => {
    // 11822 + 540 + 2300 + 575 + 1364 + 296 + 0 + 0 = 16897: inside 1% of 16814, more than Rs 1 out.
    const r = await run(replaced("2,217.00", "3,217.00"), fakeVlm({ wheelingCharge: 2300 }));
    expect(field(r, "wheelingCharge")).toMatchObject({ value: 3217, grade: "C", vlmValue: 2300, ocrValue: 3217, vlmNote: "VLM read 2300" });
    expect(field(r, "wheelingCharge")!.source).toBeUndefined();
    expect(r.ok && r.values.wheelingCharge).toBe(3217);
  });

  it("VLM values that pass alone but conflict together go to C", async () => {
    // With either key unread T-CHARGES skips, so each fill alone breaks nothing; together they do not add up.
    const engine = engineOf((ws) => ws.filter((w) => w.text !== "16,814.00" && w.text !== "11,822.00"));
    const r = await run(engine, fakeVlm({ netPayable: 18000 }));
    expect(r.ok && r.truth.checks.find((c) => c.id === "T-CHARGES")!.outcome).toBe("fail");
    expect(field(r, "netPayable")).toMatchObject({ value: 18000, source: "vlm", grade: "C" });
    expect(field(r, "energyCharge")).toMatchObject({ value: 11822, source: "vlm", grade: "C" });
  });

  it("(d) the VLM is unavailable -> fields and values as without the VLM, with the reason", async () => {
    const engine = replaced("2,217.00", "3,217.00");
    const base = await run(engine, null);
    const vlm = vi.fn<NonNullable<OcrDeps["vlm"]>>(async () => ({ ok: false, reason: "vlm_unavailable", ms: 1000 }));
    const r = await run(engine, vlm);
    expect(vlm).toHaveBeenCalled();
    if (!r.ok || !base.ok) throw new Error("should read");
    expect(r.fields).toEqual(base.fields);
    expect(r.values).toEqual(base.values);
    expect(r.vlm).toMatchObject({ answered: [], ms: 1000, error: "vlm_unavailable" });
    expect(r.vlm!.asked).toContain("wheelingCharge");
  });

  it("(d) a VLM call that throws is treated as unavailable; the pipeline does not throw", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await run(without("16,814.00"), vi.fn(async () => { throw new Error("boom"); }));
    expect(r).toMatchObject({ ok: true, values: { netPayable: null }, vlm: { answered: [], error: "vlm_unavailable" } });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("(e) deps.vlm = null -> vlm is null and nothing changes", async () => {
    const r = await run(without("16,814.00"), null);
    expect(r).toMatchObject({ ok: true, vlm: null, values: { netPayable: null } });
    expect(field(r, "netPayable")!.source).toBeUndefined();
  });

  it("not called when every field is settled, when there is no config, or for an unknown supplier", async () => {
    const vlm = fakeVlm();
    const clean = await run(fixtureEngine("S01"), vlm);
    expect(clean).toMatchObject({ ok: true, grade: "A", vlm: null });
    const noCfg = await run(without("16,814.00"), vlm, null);
    expect(noCfg).toMatchObject({ ok: true, vlm: null });
    // no supplier name and no readable values: no layout can be guessed either
    const unknown = await run(engineOf((ws) => ws.filter((w) => !/adani|aeml|electricity|\d/i.test(w.text))), vlm);
    expect(unknown).toMatchObject({ ok: true, supplier: null, vlm: null });
    expect(vlm).not.toHaveBeenCalled();
  });

  it("a bill whose supplier name is missing (logo only) is read with the layout its labels fit, never above B on its own", async () => {
    const r = await run(engineOf((ws) => ws.filter((w) => !/adani|aeml|electricity/i.test(w.text))), null);
    expect(r).toMatchObject({ ok: true, supplier: "AEML", supplierGuessed: true });
    if (!r.ok) return;
    expect(r.graded.every((f) => f.notApplicable || f.grade !== "A")).toBe(true);
    expect(r.values.consumerNo).not.toBeNull();
  });
});
