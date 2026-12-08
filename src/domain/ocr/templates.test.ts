import { describe, expect, it } from "vitest";
import { SAMPLE_BILLS } from "@/domain/sample-bills";
import { BILL_VALUE_KEYS, type SupplierCode } from "@/domain/types";
import { fixtureLines } from "./fixtures";
import { TEMPLATES, detectSupplier, fieldLabels } from "./templates";
import { fullText } from "./tsv";

const norm = (s: string) => s.split(/\s+/).map((w) => w.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]/gu, "")).filter(Boolean);

describe("detectSupplier", () => {
  it.each(SAMPLE_BILLS.map((s) => [s.id, s.supplier] as const))("%s fixture -> %s", (id, supplier) => {
    expect(detectSupplier(fullText(fixtureLines(id)))).toBe(supplier);
  });
  it("returns null for unknown text", () => {
    expect(detectSupplier("Hello world")).toBeNull();
  });
  it("recognises each supplier's plain name", () => {
    expect(detectSupplier("ADANI ELECTRICITY MUMBAI")).toBe("AEML");
    expect(detectSupplier("The Tata  Power Company")).toBe("TPCD");
    expect(detectSupplier("BEST Undertaking")).toBe("BEST");
    expect(detectSupplier("Mahavitaran")).toBe("MSEDCL");
  });
  it("recognises names whose spaces a scan lost (live uploads)", () => {
    expect(detectSupplier("DUPLICATE AS OF PRINTOATE REGISTERED OFFICE AOORESS PUBLIC AOANIELECTRICITY MUMBAILTO")).toBe("AEML");
    expect(detectSupplier("Your Electrcity Bll REOISTEREO OFFICE ADANIELECTRICITY")).toBe("AEML");
    expect(detectSupplier("THEBRIHANMUMBAIELECTRICSUPPLY&TRANSPORTUNDERTAKING STREET LIGHTING BILL")).toBe("BEST");
    expect(detectSupplier("14 Page The B.E.S. & T UNDERTAKING Group Blng Summary")).toBe("BEST");
  });
  it("an Adani bill with \"Tata Power Road\" in its address and a garbled Adani name is AEML", () => {
    expect(detectSupplier("udani C PUBLIC SERVICE\nAdanl Electrlcity, Opp Magathane Depot, Tata Power Road. Borivali East.\nAoani Eiectricity"))
      .toBe("AEML");
    expect(detectSupplier("Bill Desk, Tata Power Road\nwww.odanielectricity.com")).toBe("AEML");
    expect(detectSupplier("Tata Power Road, Borivali")).toBeNull();
    expect(detectSupplier("Opp Magathane Depot, Tata Power Rd. Borivali\nAdanl Electrlcity")).toBe("AEML");
  });
  it("recognises AEML by its printed website when the logo is not read as text", () => {
    expect(detectSupplier("adani C BILL OF SUPPLY\nHelp centre www.adanielectricity.com")).toBe("AEML");
  });
  it("recognises the Marathi bills (as read by PP-OCRv5 Devanagari)", () => {
    expect(detectSupplier("वीज पुरवठा देयक\nमहावितरण\nBILL OF SUPPLY FOR THE MONTH OF - सप्टेबर-2026")).toBe("MSEDCL");
    expect(detectSupplier("बृहनमुंबई विदुत पुरवठा आण परिविहन उपक्रम\nबेस्ट भवन, बेस्ट मार्ग, कुलावा")).toBe("BEST");
  });
});

describe("TEMPLATES", () => {
  it.each(Object.keys(TEMPLATES) as SupplierCode[])("%s covers every bill value key once", (code) => {
    expect(TEMPLATES[code].fields.map((f) => f.key).sort()).toEqual([...BILL_VALUE_KEYS].sort());
  });
  it.each(Object.keys(TEMPLATES) as SupplierCode[])("%s: no label is a word-sequence inside another field's label", (code) => {
    // Inside a label of the same field is fine ("Arrears" / "Principal Arrears"): the longer one wins, same key.
    const labels = TEMPLATES[code].fields.flatMap((f) => fieldLabels(f).map((l) => ({ key: f.key, l: norm(l).join(" ") })));
    expect(new Set(labels.map((x) => x.l)).size, "duplicate label").toBe(labels.length);
    // Printed table headings that unavoidably contain another field's label. The longer label wins where both match,
    // and on these layouts the shorter field's own label comes earlier in reading order ("Past Dues", "Due Date").
    const NESTED_OK = new Set([
      // One common label list for every bill (templates.ts commonLabelsFor): other suppliers' headings nest too; the longer wins.
      "due date|total amount before due date","due date|bill amount before due date","due date|bilamount before due date","due date|round sum payable after due date","due date|after due date","due date|amount after due date","due date|bill amount after due date","due date|amount payable after due date","payable by discount date|round sum payable by discount date","by discount date|round sum payable by discount date","by discount date|amount by discount date","discount date|round sum payable by discount date","discount date|amount by discount date","tariff|tod tariff ec","tariff|tod tariff charges","tariff|total current bill as per tariff","meter|meter multiplier","billed units|billed units kwh","power factor|power factor pf penaltyincentive","power factor|power factor surchargeincentive","power factor|power factor penalty","power factor|power factor penalty incentive","power factor|power factor adjustment","शक्ती गुणांक|शक्ती गुणांक दंड","शक्ती गुणांक|शक्ती गुणांक प्रोत्साहन","arrears|interest on arrears","arrears|interest charged on arrears","arrears|intrest on arrears","payable amount|late payable amount","round sum payable|round sum payable by discount date","round sum payable|round sum payable after due date","amount payable|amount payable after due date","देयक रक्कम|चालू देयक रक्कम","देयकाची रक्कम|चालू देयकाची रक्कम","देयकाची रक्कम|चाल देयकाची रक्कम","या तारखे नंतर|या तारखे नंतर भरल्यास","bill amount|current months bill amount","bill amount|current months bill amount a","bill amount|bill amount after due date",
      "arrears|interest on arrears", "due date|bill amount before due date",
      "due date|bill amount after due date", "power factor|power factor penalty",
      // TPCD HT bill: stacked amount boxes ("Total Amount Before / Due Date*", "Amount By / Discount Date").
      "due date|total amount before due date", "due date|amount after due date", "discount date|amount by discount date",
      // Labels collected from real bills (docs/merged_labels.txt, scripts/merge-labels.ts). Each longer one is a printed
      // heading of its own field; where both match, the longer wins.
      "due date|round sum payable after due date", "due date|after due date", "due date|bilamount before due date",
      "due date|amount payable after due date",
      "payable by discount date|round sum payable by discount date", "by discount date|round sum payable by discount date",
      "discount date|round sum payable by discount date",
      "round sum payable|round sum payable by discount date", "round sum payable|round sum payable after due date",
      "power factor|power factor pf penaltyincentive", "power factor|power factor surchargeincentive",
      "power factor|power factor penalty incentive", "शक्ती गुणांक|शक्ती गुणांक दंड", "शक्ती गुणांक|शक्ती गुणांक प्रोत्साहन",
      "arrears|interest charged on arrears", "arrears|intrest on arrears",
      "amount payable|amount payable after due date",
      "देयक रक्कम|चालू देयक रक्कम", "देयकाची रक्कम|चालू देयकाची रक्कम", "देयकाची रक्कम|चाल देयकाची रक्कम",
      "bill amount|current months bill amount", "bill amount|current months bill amount a", "bill amount|bill amount after due date",
      "tariff|tod tariff ec", "tariff|tod tariff charges", "tariff|total current bill as per tariff",
      "या तारखे नंतर|या तारखे नंतर भरल्यास"]);
    for (const a of labels) for (const b of labels) {
      if (a.key !== b.key && !NESTED_OK.has(`${a.l}|${b.l}`)) expect(` ${b.l} `.includes(` ${a.l} `), `${a.l} inside ${b.l}`).toBe(false);
    }
  });
  it.each(Object.keys(TEMPLATES) as SupplierCode[])("%s: ignored labels are not field labels", (code) => {
    const labels = new Set(TEMPLATES[code].fields.flatMap((f) => fieldLabels(f).map((l) => norm(l).join(" "))));
    for (const l of TEMPLATES[code].ignore ?? []) expect(labels.has(norm(l).join(" ")), l).toBe(false);
  });
  it("uses supplier-specific labels", () => {
    const label = (c: SupplierCode, k: string) => TEMPLATES[c].fields.find((f) => f.key === k)!.display;
    expect([label("AEML", "consumerNo"), label("TPCD", "consumerNo"), label("BEST", "consumerNo"), label("MSEDCL", "consumerNo")])
      .toEqual(["Account No", "CA Number", "Consumer No", "Consumer Number"]);
    expect([label("AEML", "netPayable"), label("TPCD", "netPayable"), label("BEST", "netPayable"), label("MSEDCL", "netPayable")])
      .toEqual(["Total Amount Payable", "Net Amount Payable", "Amount Payable", "Net Bill Amount"]);
  });
});
