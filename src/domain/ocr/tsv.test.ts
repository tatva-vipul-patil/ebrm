import { describe, expect, it } from "vitest";
import { groupLines, parseTsv, splitGluedLabel } from "./tsv";

const HEADER = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const TSV = [
  HEADER,
  "1\t1\t0\t0\t0\t0\t0\t0\t1654\t2339\t-1\t",
  "4\t1\t1\t1\t2\t0\t10\t60\t300\t20\t-1\t",
  "5\t1\t1\t1\t2\t1\t10\t60\t80\t20\t95.5\tDue",
  "5\t1\t1\t1\t2\t2\t100\t61\t60\t20\t91\tDate:",
  "5\t1\t1\t1\t1\t1\t10\t10\t120\t22\t88\tAccount",
  "5\t1\t1\t1\t2\t3\t0\t0\t0\t0\t-1\t ",
  "5\t1\t1\t1\t2\t4\t400\t59\t140\t22\t90.25\t28-10-2026",
  "",
].join("\n");

describe("parseTsv", () => {
  it("keeps only word rows with text and reads boxes and confidence", () => {
    const words = parseTsv(TSV, 2);
    expect(words.map((w) => w.text)).toEqual(["Due", "Date:", "Account", "28-10-2026"]);
    expect(words[0]).toEqual({ text: "Due", conf: 95.5, page: 2, x: 10, y: 60, w: 80, h: 20, lineKey: "2-1-1-2" });
    expect(words[2].lineKey).toBe("2-1-1-1");
  });
  it("parses a 3-word inline TSV string", () => {
    const tsv = `${HEADER}\n5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t90\tHello\n5\t1\t1\t1\t1\t2\t20\t0\t10\t10\t80\tbig\n5\t1\t1\t1\t1\t3\t40\t0\t10\t10\t70\tworld`;
    expect(parseTsv(tsv, 1).map((w) => [w.text, w.conf])).toEqual([["Hello", 90], ["big", 80], ["world", 70]]);
  });
  it("returns [] for empty input", () => {
    expect(parseTsv("", 1)).toEqual([]);
  });
});

describe("groupLines", () => {
  it("groups by line key, sorts by page, y, x and records char offsets", () => {
    const lines = groupLines([...parseTsv(TSV, 2), ...parseTsv(TSV, 1)]);
    expect(lines.map((l) => l.key)).toEqual(["1-1-1-1", "1-1-1-2", "2-1-1-1", "2-1-1-2"]);
    const l = lines[1];
    expect(l.page).toBe(1);
    expect(l.text).toBe("Due Date: 28-10-2026");
    expect(l.starts).toEqual([0, 4, 10]);
    expect(l.words.map((w) => w.x)).toEqual([10, 100, 400]);
  });
});

describe("splitGluedLabel", () => {
  const word = (text: string) => ({ text, conf: 99, page: 1, x: 100, y: 0, w: 150, h: 10, lineKey: "1-1" });
  it("splits a label glued to its value by a colon, sharing the width by characters", () => {
    expect(splitGluedLabel(word("Date:14-05-2026")).map((w) => [w.text, w.x, w.w])).toEqual([["Date:", 100, 50], ["14-05-2026", 150, 100]]);
    expect(splitGluedLabel(word("Supply:LT")).map((w) => w.text)).toEqual(["Supply:", "LT"]);
  });
  it("leaves words without a label-colon-value shape alone", () => {
    for (const t of ["10:30", "https://example.in", "Date:", "Rs.84"]) expect(splitGluedLabel(word(t)).map((w) => w.text)).toEqual([t]);
  });
});
