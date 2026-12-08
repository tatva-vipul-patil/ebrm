import { describe, expect, it } from "vitest";
import type { OcrWord } from "./tsv";
import { groupRows, isUsablePdfText } from "./text-layer";

const w = (text: string, x: number, y: number, page = 1): OcrWord => ({ text, conf: 99, page, x, y, w: 40, h: 20, lineKey: "k", digital: true });

describe("text-layer helpers (browser-safe)", () => {
  it("puts a label and its value printed side by side on one row", () => {
    const rows = groupRows([w("Consumer", 10, 100), w("No:", 60, 102), w("200145678", 300, 101), w("Due", 10, 200)]);
    const key = (t: string) => rows.find((r) => r.text === t)!.lineKey;
    expect(key("Consumer")).toBe(key("200145678"));
    expect(key("Due")).not.toBe(key("Consumer"));
  });

  it("rejects a page with too little text", () => {
    expect(isUsablePdfText({ words: [w("Page", 0, 0)], text: "Page" })).toBe(false);
  });
});
