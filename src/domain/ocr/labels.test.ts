import { describe, expect, it } from "vitest";
import { fileLabels } from "./labels";
import { TEMPLATES, TEMPLATES_JOINT, fieldLabels } from "./templates";

const labelsOf = (t: { fields: { key: string; display: string; aliases?: string[] }[] }, key: string) =>
  fieldLabels(t.fields.find((f) => f.key === key)! as Parameters<typeof fieldLabels>[0]);

describe("labels.json", () => {
  it("loads and lists the consumer number for every supplier", () => {
    for (const s of ["AEML", "TPCD", "BEST", "MSEDCL"] as const) expect(fileLabels(s, "consumerNo")).toBeDefined();
  });

  it("keeps the consumer-number labels the templates had built in (more may be added from docs/merged_labels.txt)", () => {
    // The main label stays first; the built-in aliases are all still there.
    const keeps = (got: string[], built: string[]) => { expect(got[0]).toBe(built[0]); expect(got).toEqual(expect.arrayContaining(built)); };
    keeps(labelsOf(TEMPLATES.AEML, "consumerNo"), ["Account No", "Consumer No", "Consumer Number", "CA No", "CA"]);
    keeps(labelsOf(TEMPLATES.TPCD, "consumerNo"), ["CA Number", "Consumer Number", "CA No", "Consumer Number (CA no.)", "Consumer No"]);
    keeps(labelsOf(TEMPLATES.BEST, "consumerNo"), ["Consumer No", "ग्राहक क्र."]);
    keeps(labelsOf(TEMPLATES.MSEDCL, "consumerNo"), ["Consumer Number", "ग्राहक क्रमांक", "Consumer No."]);
  });

  it("reaches the AEML joint-invoice template too", () => {
    expect(labelsOf(TEMPLATES_JOINT, "consumerNo")).toEqual(labelsOf(TEMPLATES.AEML, "consumerNo"));
  });

  it("lists every field of every supplier template", () => {
    const missing = Object.values(TEMPLATES).flatMap((t) =>
      t.fields.filter((f) => !fileLabels(t.supplier, f.key)).map((f) => `${t.supplier}.${f.key}`));
    expect(missing).toEqual([]);
  });

  it("is what the templates use: the supplier's own labels first, then the other suppliers' labels for the same field", () => {
    const SUPS = ["AEML", "TPCD", "BEST", "MSEDCL"] as const;
    for (const t of Object.values(TEMPLATES)) {
      for (const f of t.fields) {
        const l = fileLabels(t.supplier, f.key)!;
        const own = [l.display, ...l.aliases];
        expect(fieldLabels(f).slice(0, own.length), `${t.supplier}.${f.key}`).toEqual(own);
        const anyFile = new Set(SUPS.flatMap((s) => { const o = fileLabels(s, f.key); return o ? [o.display, ...o.aliases] : []; }));
        for (const extra of fieldLabels(f).slice(own.length)) expect(anyFile.has(extra), `${t.supplier}.${f.key}: ${extra}`).toBe(true);
      }
    }
  });
});
