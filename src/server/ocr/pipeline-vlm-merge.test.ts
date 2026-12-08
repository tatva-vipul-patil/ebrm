import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseTsv } from "@/domain/ocr/tsv";
import type { OcrDeps } from "./pipeline";

// judge works normally until the VLM has answered, then throws: a failure inside the merge, regrade or re-judge.
const state = vi.hoisted(() => ({ boom: false }));
vi.mock("@/domain/truth/engine", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/domain/truth/engine")>();
  return { ...real, judge: (...a: Parameters<typeof real.judge>) => {
    if (state.boom) throw new Error("judge exploded");
    return real.judge(...a);
  } };
});
const { runOcr } = await import("./pipeline");

describe("a failure while merging the VLM's answer", () => {
  it("returns the reading from before the VLM, with vlm.error = vlm_merge_failed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const words = () => parseTsv(readFileSync(path.join(__dirname, "../../domain/ocr/__fixtures__/S01.tsv"), "utf8"), 1)
      .filter((w) => w.text !== "16,814.00");
    const deps = (vlm: OcrDeps["vlm"]): Partial<OcrDeps> => ({
      rasterize: async () => ({ pages: ["/work/page-1.png"], width: 1654, height: 2339, maxHeight: 2339 }),
      checkQuality: async () => ({ ok: true }),
      engine: { name: "stub", version: async () => "stub", recognize: async () => words() },
      vlm, vlmConfig: { url: "http://vlm.test", model: "test", apiKey: null, timeoutMs: 1000 },
    });
    const base = await runOcr("x.png", "image/png", "/work", deps(null));
    const r = await runOcr("x.png", "image/png", "/work", deps(async () => {
      state.boom = true;
      return { ok: true, ms: 3, values: { netPayable: 16814 } };
    }));
    state.boom = false;
    if (!r.ok || !base.ok) throw new Error("should read");
    expect(r.vlm).toEqual({ asked: base.truth.needsVlm, answered: ["netPayable"], ms: 3, error: "vlm_merge_failed" });
    expect(r.fields).toEqual(base.fields);
    // F9: the result carries the pre-truth fields the queue re-judges from, and fields = applyTruth(graded).
    const { applyTruth } = await import("@/domain/truth/engine");
    expect(r.graded).toEqual(base.graded);
    expect(base.fields).toEqual(applyTruth(base.graded, base.truth));
    expect(r.values).toEqual(base.values);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
