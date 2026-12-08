import { describe, expect, it } from "vitest";
import { isOcrTextLayerFonts, isScannedPageImages, isUntrustedTextLayerFonts, isUsablePdfText, parsePdfBbox, parsePdfLayout } from "./pdf-text";

describe("PDF text layer", () => {
  it("turns bbox-layout XHTML into high-confidence positioned words", () => {
    const words = Array.from({ length: 16 }, (_, i) => `<word xMin="${10 + i}" yMin="20" xMax="${20 + i}" yMax="30">${i ? `value${i}` : "Adani &amp; Electricity"}</word>`).join("");
    const parsed = parsePdfBbox(`<page width="600" height="800"><flow><block><line>${words}</line></block></flow></page>`);
    expect(parsed?.words).toHaveLength(16);
    expect(parsed?.words[0]).toMatchObject({ text: "Adani & Electricity", conf: 99, page: 1, lineKey: "1-row-0", digital: true });
  });

  it("groups words into printed rows across Poppler blocks and drops sideways text", () => {
    const word = (x: number, y: number, text: string, h = 10) => `<word xMin="${x}" yMin="${y}" xMax="${x + (h > 20 ? 7 : 40)}" yMax="${y + h}">${text}</word>`;
    const filler = Array.from({ length: 14 }, (_, i) => word(10, 200 + i * 20, `note${i}`)).join("");
    // Label and value in different blocks on the same printed row; a slightly taller value word; a vertical margin note.
    const xml = `<page><flow><block><line>${word(10, 50, "Bill")}${word(55, 50, "Month")}</line></block>`
      + `<block><line>${word(300, 49, "May-25", 12)}</line></block>`
      + `<block><line>${word(2, 40, "sideways", 60)}</line></block>`
      + `<block><line>${word(10, 80, "Due")}</line>${filler}</block></flow></page>`;
    const parsed = parsePdfBbox(xml)!;
    const key = (t: string) => parsed.words.find((w) => w.text === t)?.lineKey;
    expect(key("Bill")).toBe(key("May-25"));
    expect(key("Due")).not.toBe(key("Bill"));
    expect(key("sideways")).toBeUndefined();
  });

  // Chrome on Android "print to PDF" (Skia/PDF, Type 3 fonts): every word box is the full 20.9 pt line height, so short
  // horizontal words are taller than wide. Dimensions below are from such a bill's meter readings table.
  const box = (x: number, y: number, w: number, h: number, text: string) =>
    `<word xMin="${x}" yMin="${y}" xMax="${x + w}" yMax="${y + h}">${text}</word>`;
  const filler = Array.from({ length: 16 }, (_, i) => `<line>${box(10, 400 + i * 25, 60, 20.9, `filler${i}`)}</line>`).join("");
  const page = (body: string) => parsePdfBbox(`<page><flow><block>${body}${filler}</block></flow></page>`)!;
  const texts = (body: string) => page(body).words.map((w) => w.text);

  it("keeps short horizontal numbers in full-line-height boxes (Chrome/Skia PDFs) that share a row box", () => {
    // The meter readings row as printed: each cell is its own Poppler line, all 20.9 pt tall. Before the fix every
    // 3-4 digit reading was dropped as sideways; "01" and "0" (under 3 characters) were kept and anchor the row.
    const cell = (x: number, w: number, text: string) => `<line>${box(x, 328.97, w, 20.94, text)}</line>`;
    const row = cell(67.8, 18.6, "6232") + cell(126.6, 18.9, "5708") + cell(190.8, 8.2, "01") + cell(240, 14.2, "524")
      + cell(300, 5.1, "0") + cell(340, 14.2, "524");
    expect(texts(row)).toEqual(expect.arrayContaining(["6232", "5708", "01", "524", "0", "524"]));
    // A wide word on the same row anchors it as well.
    const dated = `<line>${box(40, 300, 47.5, 20.9, "01-12-2025")}</line><line>${box(120, 300, 18.9, 20.9, "5708")}</line>`;
    expect(texts(dated)).toContain("5708");
  });

  it("keeps tall words in a line running left to right", () => {
    const line = `<line>${box(40, 300, 9.6, 20.9, "bill")}${box(52, 300, 11.5, 20.9, "will")}${box(66, 300, 18.6, 20.9, "6232")}</line>`;
    expect(texts(line)).toEqual(expect.arrayContaining(["bill", "will", "6232"]));
  });

  it("drops a sideways line (words stacked vertically) even when its short words are squat", () => {
    // A rotated margin note: "for"/"the" are only ~1.2-1.4x taller than wide, like many horizontal Chrome words.
    const note = `<line>${box(5, 300, 7.3, 8.6, "for")}${box(5, 311, 7.3, 9.8, "the")}${box(5, 323, 7.3, 26.6, "premises")}</line>`;
    expect(texts(note).some((t) => ["for", "the", "premises"].includes(t))).toBe(false);
  });

  it("drops lone rotated chart labels, even several standing on one baseline", () => {
    // Known limit: a printed row made only of 3+ character cells, with no short or wide word, is dropped the same way.
    const same = `<line>${box(400, 190, 7.1, 15.5, "1,101")}</line><line>${box(420, 190, 7.1, 15.5, "1,221")}</line>`;
    expect(texts(same)).not.toContain("1,101");
  });

  it("drops a lone rotated chart label that lines up with no horizontal word", () => {
    const labels = `<line>${box(300, 200, 7.1, 10.7, "937")}</line><line>${box(320, 190, 7.1, 15.5, "1,294")}</line>`
      + `<line>${box(40, 300, 47.5, 20.9, "01-12-2025")}</line>`;
    expect(texts(labels)).not.toContain("937");
    expect(texts(labels)).not.toContain("1,294");
  });

  it("rejects sparse text layers so scanned PDFs fall back to OCR", () => {
    expect(parsePdfBbox('<page><line><word xMin="1" yMin="1" xMax="2" yMax="2">scan</word></line></page>')).toBeNull();
  });

  it("parses the portable -layout fallback and preserves rows", () => {
    const parsed = parsePdfLayout(`Adani Electricity Consumer No 123456789\n${"field value ".repeat(12)}`);
    expect(parsed?.words[0]).toMatchObject({ text: "Adani", conf: 99, page: 1, lineKey: "1-layout-1" });
    expect(parsed?.words.at(-1)?.lineKey).toBe("1-layout-2");
  });

  it("recognises a scan's invisible OCR layer by its GlyphLessFont", () => {
    const head = "name type encoding emb sub uni object ID\n------ ---- ---\n";
    expect(isOcrTextLayerFonts(`${head}GlyphLessFont CID TrueType Identity-H yes no yes 5 0`)).toBe(true);
    expect(isOcrTextLayerFonts(`${head}AAAAAA+ArialMT CID TrueType Identity-H yes yes yes 4 0`)).toBe(false);
  });

  it("distrusts a Chrome-printed web page's Type 3 text layer, but not ordinary embedded fonts", () => {
    const head = "name type encoding emb sub uni object ID\n------ ---- ---\n";
    expect(isUntrustedTextLayerFonts(`${head}CAAAAA+OPPO_Sans_4.0_EN Type 3 Custom yes yes yes 10 0\n`
      + "DAAAAA+NotoSansDevanagari-Regular Type 3 Custom yes yes yes 15 0")).toBe(true);
    expect(isUntrustedTextLayerFonts(`${head}AAAAAA+ArialMT CID TrueType Identity-H yes yes yes 4 0\n`
      + "BBBBBB+Mangal TrueType WinAnsi yes yes yes 7 0")).toBe(false);
    expect(isUntrustedTextLayerFonts(`${head}Type3Lookalike TrueType WinAnsi yes yes yes 7 0`)).toBe(false);
  });

  it("recognises a scanned page image, but not a low-resolution page background or a banner", () => {
    const head = "page num type width height color comp bpc enc interp object ID x-ppi y-ppi size ratio\n---\n";
    expect(isScannedPageImages(`${head}   1     0 image    3400  2400  rgb     3   8  jpeg   no         6  0   300   300  700K 2.8%`)).toBe(true);
    expect(isScannedPageImages(`${head}   1     0 image     595   842  rgb     3   8  jpeg   no        29  0    76    77 24.9K 1.7%\n`
      + "   1     1 image    2200   270  icc     3   8  image  no         5  0   330   330 49.7K 2.7%")).toBe(false);
  });

  it("rejects mojibake-heavy embedded OCR layers", () => {
    const words = Array.from({ length: 20 }, (_, i) => ({ text: `îõÆ${i}`, conf: 99, page: 1, x: i, y: 1, w: 5, h: 5, lineKey: "1-1" }));
    expect(isUsablePdfText({ words, text: words.map((w) => w.text).join(" ") })).toBe(false);
  });
});
