import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderLabelDoc } from "./label-doc";

describe("docs/label-synonyms.txt", () => {
  it("matches labels.json (run `npm run labels:doc` after changing labels.json)", () => {
    const doc = readFileSync(path.resolve(__dirname, "../../../docs/label-synonyms.txt"), "utf8").replace(/\r\n/g, "\n");
    expect(doc).toBe(renderLabelDoc());
  });

  it("lists the labels added from the v3/v4 docs", () => {
    const doc = renderLabelDoc();
    for (const l of ["Opening Rdg", "BMD(kVA)", "अंतिम तारीख", "Demand/Fixed Charge"]) expect(doc).toContain(l);
  });
});
