import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { groupLines } from "@/domain/ocr/tsv";
import { configuredEngine, tesseractEngine, withFallback, type OcrEngine } from "./engine";
import { limiter, paddleConfig, paddleEngine, serviceLinesToWords, type ServiceLine } from "./paddle";

const line = (text: string, x: number, y: number, w: number, h = 30, conf = 0.97): ServiceLine => ({ text, conf, box: [x, y, w, h] });

describe("serviceLinesToWords", () => {
  it("splits a box into words with x/w proportional to their character span, conf 0-1 -> 0-100", () => {
    const words = serviceLinesToWords([line("Bill Date", 100, 50, 180, 30, 0.987)], 2);
    expect(words).toEqual([
      { text: "Bill", conf: 98.7, page: 2, x: 100, y: 50, w: 80, h: 30, lineKey: "2-p-0" },
      { text: "Date", conf: 98.7, page: 2, x: 200, y: 50, w: 80, h: 30, lineKey: "2-p-0" },
    ]);
  });

  it("merges label and value boxes on the same row into one line, in x order", () => {
    // Service order is detection order, not reading order: value box first, slightly lower and shorter.
    const lines = groupLines(serviceLinesToWords([
      line("28-09-2026", 400, 104, 140, 24),
      line("देय दिनांक", 60, 100, 150, 32),
      line("देयक दिनांक", 60, 40, 160, 32),
      line("06-09-2026", 400, 43, 140, 26),
    ], 1));
    expect(lines.map((l) => l.text)).toEqual(["देयक दिनांक 06-09-2026", "देय दिनांक 28-09-2026"]);
  });

  it("keeps rows apart and orders them top to bottom, left to right, page by page", () => {
    const words = [
      ...serviceLinesToWords([line("third", 10, 200, 100), line("first", 10, 10, 100), line("second", 300, 12, 100)], 2),
      ...serviceLinesToWords([line("page one", 10, 500, 100)], 1),
    ];
    expect(groupLines(words).map((l) => [l.key, l.text])).toEqual([
      ["1-p-0", "page one"], ["2-p-0", "first second"], ["2-p-1", "third"],
    ]);
  });

  it("drops empty boxes and clamps confidence", () => {
    const words = serviceLinesToWords([line("  ", 0, 0, 10), line("x", 0, 50, 10, 30, 1.2)], 1);
    expect(words.map((w) => [w.text, w.conf])).toEqual([["x", 100]]);
  });
});

describe("paddleConfig", () => {
  it("is off without OCR_SERVICE_URL", () => {
    expect(paddleConfig({})).toBeNull();
    expect(configuredEngine({})).toBe(tesseractEngine);
  });
  it("reads URL and timeout with defaults", () => {
    expect(paddleConfig({ OCR_SERVICE_URL: "https://ocr.example/" })).toEqual({ url: "https://ocr.example", timeoutMs: 120_000, parallel: 1 });
    expect(paddleConfig({ OCR_SERVICE_URL: "http://localhost:8090", OCR_SERVICE_TIMEOUT_MS: "5000" }))
      .toEqual({ url: "http://localhost:8090", timeoutMs: 5000, parallel: 1 });
    expect(configuredEngine({ OCR_SERVICE_URL: "http://localhost:8090" }).name).toBe("paddleocr+tesseract");
  });
  it("reads OCR_SERVICE_PARALLEL as a whole number from 1 to 8, else 1", () => {
    const par = (v: string) => paddleConfig({ OCR_SERVICE_URL: "http://x", OCR_SERVICE_PARALLEL: v })!.parallel;
    expect(par("2")).toBe(2);
    expect(par("20")).toBe(8);
    for (const bad of ["0", "-1", "1.5", "two", ""]) expect(par(bad)).toBe(1);
  });
});

describe("limiter", () => {
  it("runs at most `limit` calls at once, the rest in arrival order, and frees the slot when a call fails", async () => {
    const run = limiter(2);
    let active = 0, peak = 0;
    const order: number[] = [];
    const task = (n: number, fail = false) => run(async () => {
      active++; peak = Math.max(peak, active); order.push(n);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (fail) throw new Error(`task ${n}`);
      return n;
    });
    const results = await Promise.allSettled([task(1), task(2, true), task(3), task(4), task(5)]);
    expect(peak).toBe(2);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
    await expect(run(async () => "after")).resolves.toBe("after");
  });
});

describe("paddleEngine", () => {
  let dir: string, png: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "paddle-test-"));
    png = path.join(dir, "page-1.png");
    await writeFile(png, Buffer.from("not really a png"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));
  afterEach(() => vi.restoreAllMocks());

  const ok = (lines: ServiceLine[]) => new Response(JSON.stringify({ lang: "mr", engine: "pp_mobile_deva", seconds: 1.2, lines }), { status: 200 });

  it("posts the PNG and converts the lines", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok([line("Bill Date", 0, 0, 90)]));
    const words = await paddleEngine({ url: "http://localhost:8090", timeoutMs: 1000, parallel: 1 }).recognize(png, 1);
    expect(words.map((w) => w.text)).toEqual(["Bill", "Date"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8090/ocr");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "Content-Type": "image/png" });
  });

  it("sends X-OCR-Lang: en for pages 2+ once page 1 of the file read as English, never after a Marathi page 1", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reply = (lang: "mr" | "en" | "mixed") => new Response(JSON.stringify({ lang, engine: "x", seconds: 1, lines: [] }), { status: 200 });
    const engine = paddleEngine({ url: "http://localhost:8090", timeoutMs: 1000, parallel: 1 });
    const hintOf = (m: ReturnType<typeof vi.spyOn>, i: number) => (m.mock.calls[i][1]?.headers as Record<string, string>)["X-OCR-Lang"];

    const en = vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("en"));
    const enFile = {};
    for (const p of [1, 2, 3]) await engine.recognize(png, p, enFile);
    expect([0, 1, 2].map((i) => hintOf(en, i))).toEqual([undefined, "en", "en"]);
    expect(enFile).toEqual({ lang: "en" });
    en.mockRestore();

    const mr = vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("mr"));
    const mrFile = {};
    for (const p of [1, 2]) await engine.recognize(png, p, mrFile);
    expect([0, 1].map((i) => hintOf(mr, i))).toEqual([undefined, undefined]);
    mr.mockRestore();

    // An English page 1 with some Marathi lines: the next pages are read by both recognisers too.
    const mixed = vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("mixed"));
    const mixedFile = {};
    for (const p of [1, 2]) await engine.recognize(png, p, mixedFile);
    expect([0, 1].map((i) => hintOf(mixed, i))).toEqual([undefined, undefined]);
    mixed.mockRestore();

    // Without a file context (other callers) nothing is remembered between pages.
    const none = vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("en"));
    await engine.recognize(png, 1);
    await engine.recognize(png, 2);
    expect([0, 1].map((i) => hintOf(none, i))).toEqual([undefined, undefined]);
  });

  it("rejects on HTTP errors and malformed responses", async () => {
    const engine = paddleEngine({ url: "http://localhost:8090", timeoutMs: 1000, parallel: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // a 5xx is retried once; a second 5xx rejects (the page then falls back to Tesseract)
    const twice = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    await expect(engine.recognize(png, 1)).rejects.toThrow("HTTP 500");
    expect(twice).toHaveBeenCalledTimes(2);
    twice.mockRestore();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ lines: "nope" })));
    await expect(engine.recognize(png, 1)).rejects.toThrow("unexpected response");
    warn.mockRestore();
  });

  it("retries a 5xx once and uses the second answer", async () => {
    const engine = paddleEngine({ url: "http://localhost:8090", timeoutMs: 1000, parallel: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("boom", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ lang: "en", engine: "pp_mobile", seconds: 1,
        lines: [{ text: "Bill No", conf: 0.99, box: [0, 0, 50, 10] }] })));
    const words = await engine.recognize(png, 1);
    expect(words.map((w) => w.text)).toEqual(["Bill", "No"]);
    warn.mockRestore();
  });
});

describe("withFallback", () => {
  afterEach(() => vi.restoreAllMocks());
  const stub = (name: string, recognize: OcrEngine["recognize"], version = async () => `${name} 1.0`): OcrEngine => ({ name, version, recognize });
  const word = (text: string) => ({ text, conf: 90, page: 1, x: 0, y: 0, w: 10, h: 10, lineKey: "1-1-1-1" });

  it("uses the primary engine when it works", async () => {
    const fallback = vi.fn(async () => [word("tess")]);
    const e = withFallback(stub("paddleocr", async () => [word("paddle")]), stub("tesseract", fallback));
    expect((await e.recognize("p.png", 1)).map((w) => w.text)).toEqual(["paddle"]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back for the failing page and logs no page content", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const e = withFallback(
      stub("paddleocr", async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }),
      stub("tesseract", async () => [word("tess")]),
    );
    expect((await e.recognize("p.png", 3)).map((w) => w.text)).toEqual(["tess"]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[ocr\] paddleocr failed on page 3 \(TimeoutError: .*\); using tesseract/));
  });

  it("reports both engines' versions, tolerating a missing one", async () => {
    const e = withFallback(stub("paddleocr", async () => []), stub("tesseract", async () => [], async () => { throw new Error("ENOENT"); }));
    expect(await e.version()).toBe("paddleocr 1.0; fallback tesseract unavailable");
  });
});
