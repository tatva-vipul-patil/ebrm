import { describe, expect, it } from "vitest";
import { SAMPLE_BILLS } from "@/domain/sample-bills";
import type { BillValues } from "@/domain/types";
import { cleanConsumerName, repairConsumerNo, extractFields, fixRupeeAsDigit, isPlausibleConsumerNo, parseValue, toBillValues } from "./extract";
import { fixtureLines } from "./fixtures";
import { billGrade, gradeFields } from "./grade";
import { TEMPLATES, detectSupplier } from "./templates";
import { fullText, type OcrLine } from "./tsv";

const AMOUNT_KEYS: (keyof BillValues)[] = [
  "energyCharge", "fixedCharge", "wheelingCharge", "fac", "electricityDuty", "taxOnSale", "pfAdjustment", "arrears", "netPayable",
];

function run(id: string) {
  const lines = fixtureLines(id);
  const supplier = detectSupplier(fullText(lines));
  // If detection fails, extract with the spec's template so each test still reports its own assertion
  // (the "detects the supplier" test fails) instead of the whole file crashing at collection time.
  const spec = SAMPLE_BILLS.find((s) => s.id === id)!;
  const fields = extractFields(TEMPLATES[supplier ?? spec.supplier], lines);
  const values = toBillValues(fields);
  const graded = gradeFields(fields, values);
  return { supplier, values, graded, byKey: new Map(graded.map((g) => [g.key, g])) };
}

describe("parseValue", () => {
  it.each([
    ["number", "1,23,456.00", 123456],
    ["number", "12,500.00 CR", -12500],
    ["number", "-1,240.00", -1240],
    ["number", "₹ 9,188.00", 9188],
    ["number", "Rs. 540.00", 540],
    ["number", "4,50,000.00.", 450000],
    ["number", "abc", null],
    // Dots as thousands separators ("134.355.45", OCR of "134,355.45"): only the last dot is the decimal point.
    ["number", "134.355.45", 134355.45],
    ["number", "9.046.679.17", 9046679.17],
    ["number", "1.234", 1.234],
    ["number", "12.30.5", null],
    ["number", "१30.50", 130.5],
    ["number", "0.26KW", 0.26],
    ["number", "16.०0%", null],
    ["date", "02-09-२026", "2026-09-02"],
    ["month", "सप्टेबर-2026", "2026-09"],
    ["month", "सप्टंबर 2025", "2025-09"],
    ["month", "मे-2026", "2026-05"],
    ["month", "जुन-2026", "2026-06"],
    ["month", "ऑक्टोबर-2025..", "2025-10"],
    ["decimal", "0.965", 0.965],
    ["date", "04-09-2026", "2026-09-04"],
    ["date", "04/09/2026", "2026-09-04"],
    ["date", "4 Sep 2026", "2026-09-04"],
    ["date", "31-02-2026", null],
    ["date", "04-Sep-26", "2026-09-04"],
    ["date", "04-09-26", null],
    ["number", ":280.00", 280],
    ["month", "Sep-2026", "2026-09"],
    ["month", "Sep 2026", "2026-09"],
    ["month", "09/2026", "2026-09"],
    ["month", "Foo-2026", null],
    ["id", " TPC/26/09/0081734 ", "TPC/26/09/0081734"],
    ["text", "LT-X(A)  Public Services", "LT-X(A) Public Services"],
  ] as const)("%s %s -> %s", (type, raw, want) => {
    expect(parseValue(type, raw)).toEqual(want);
  });
});

describe.each(SAMPLE_BILLS.map((s) => [s.id, s] as const))("sample %s", (id, spec) => {
  const r = run(id);
  it("detects the supplier", () => expect(r.supplier).toBe(spec.supplier));
  it.each(["consumerNo", "billNo", "billingMonth", "kwh", "netPayable"] as const)("reads %s", (key) => {
    expect(r.values[key]).toEqual(spec.values[key]);
  });
});

describe.each(["S01", "S02", "S03", "S04"])("clean sample %s", (id) => {
  const spec = SAMPLE_BILLS.find((s) => s.id === id)!;
  const r = run(id);
  it("reads every template field exactly with grade A", () => {
    const got = TEMPLATES[spec.supplier].fields.map((f) => [f.key, r.byKey.get(f.key)!.value, r.byKey.get(f.key)!.grade]);
    const want = TEMPLATES[spec.supplier].fields.map((f) => [f.key, spec.values[f.key], "A"]);
    expect(got).toEqual(want);
    expect(billGrade(r.graded)).toBe("A");
  });
  it("marks fields the bill does not carry as not applicable", () => {
    for (const f of TEMPLATES[spec.supplier].fields) {
      expect(r.byKey.get(f.key)!.notApplicable, f.key).toBe(spec.values[f.key] === null);
    }
  });
  it("gives each read field a bounding box", () => {
    for (const g of r.graded.filter((x) => !x.notApplicable)) {
      expect(g.bbox, g.key).not.toBeNull();
      expect(g.page).toBe(1);
    }
  });
});

describe("S05 faint print", () => {
  const r = run("S05");
  it("grades meterNo and arrears B or C, everything else A", () => {
    for (const g of r.graded) {
      if (g.key === "meterNo" || g.key === "arrears") expect(["B", "C"], g.key).toContain(g.grade);
      else expect(g.grade, g.key).toBe("A");
    }
    expect(billGrade(r.graded)).not.toBe("A");
  });
});

describe("S06 arithmetic mismatch", () => {
  const r = run("S06");
  it("reads the printed total as-is and grades every amount field B (R1)", () => {
    const spec = SAMPLE_BILLS.find((s) => s.id === "S06")!;
    expect(r.values.netPayable).toBe(spec.values.netPayable);
    for (const k of AMOUNT_KEYS) expect(r.byKey.get(k)!.grade, k).toBe("B");
    expect(r.byKey.get("consumerNo")!.grade).toBe("A");
    expect(r.byKey.get("kwh")!.grade).toBe("A");
  });
});

/** One OCR line from text: words 100 px apart at row `y` (confidence 95). `xs` overrides word x positions. */
function line(text: string, y = 0, xs?: number[], page = 1): OcrLine {
  const words = text.split(/\s+/).filter(Boolean).map((t, i) => ({
    text: t, conf: 95, page, x: xs?.[i] ?? i * 100, y, w: 90, h: 30, lineKey: `${page}-${y}`,
  }));
  const starts: number[] = [];
  let s = "";
  for (const w of words) { if (s) s += " "; starts.push(s.length); s += w.text; }
  return { key: `${page}-${y}`, page, words, text: s, starts };
}
const msedcl = (...ls: OcrLine[]) => {
  const fields = extractFields(TEMPLATES.MSEDCL, ls);
  return { fields, values: toBillValues(fields), byKey: new Map(fields.map((f) => [f.key, f])) };
};

describe("address block", () => {
  it("reads the lines under 'देयक पाठविण्याचा पत्ता:' down to the PIN code", () => {
    const { values } = msedcl(
      line("देयक पाठविण्याचा पत्ता:", 0),
      line("FLAT 12, SAI KRUPA BLDG,", 40),
      line("LBS MARG, BHANDUP WEST,", 80),
      line("MUMBAI 400078", 120),
      line("Some note after the address", 160),
    );
    expect(values.address).toBe("FLAT 12, SAI KRUPA BLDG, LBS MARG, BHANDUP WEST, MUMBAI 400078");
  });

  it("starts on the label's row and stops at the next field's label", () => {
    const { values } = msedcl(
      line("Address: 5 PARK STREET", 0),
      line("NEAR STATION ROAD", 40),
      line("Meter No.: 07612345", 80),
    );
    expect(values.address).toBe("5 PARK STREET, NEAR STATION ROAD");
  });

  it("is not read from an e-mail address line", () => {
    const { values } = msedcl(line("E-mail Address: help@example.com", 0), line("PUNE 411001", 40));
    expect(values.address ?? null).toBeNull();
  });
});

describe("MSEDCL real-bill layouts", () => {
  // Lines as Tesseract reads the MSEDCL HT/LTIP e-bill (Sangameshwar College, Feb 2024; LTIP/HT samples 2024-2026).
  it("reads the English e-bill labels (Consumer No., BILL DATE, IF PAID UPTO, Meter No., Total Bill (Rounded))", () => {
    const { values } = msedcl(
      line("BILL OF SUPPLY FOR THE MONTH OF Feb 2024", 0),
      line("Consumer No. : 330240062607", 40),
      line("Consumer Name : SANGAMESHWAR COLLEGE BILL DATE 06-02-2024 19,060.00", 80),
      line("Adresss : 165 RAILWAY LINE DUE DATE 26-02-2024", 120),
      line(". IF PAID UPTO (12-02-2024 18,910.00", 160),
      line("Mobile No. : 86******00 Meter No.: 055-X2143999 Seasonal : N", 200),
      line("Assessed P.F. Avg. P.F. 0.980 Energy Charges 7,238.00", 240),
      line("Total Consumption 770.000 2053.000 338.000", 280),
      line("Commercial 770 9.40 7238.00 Tax on Sale @ 19.04 Ps/U 146.61", 320),
      line("P.F. Penal Charges/P.F. Inc. -235.51", 360),
      line("Total Bill (Rounded) Rs. 19,060.00", 400),
    );
    expect(values).toMatchObject({
      billingMonth: "2024-02", consumerNo: "330240062607", billDate: "2024-02-06", dueDate: "2024-02-26",
      ppdDate: "2024-02-12", meterNo: "055-X2143999", pf: 0.98, energyCharge: 7238, kwh: 770, taxOnSale: 146.61,
      pfAdjustment: -235.51, netPayable: 19060,
    });
  });
  it("skips the rate after '@' and before '%' (the amount is the charge)", () => {
    const { values } = msedcl(
      line("Demand Charges @ Rs.650 136,500.00", 0),
      line("Wheeling Charge @ 1.52 15972.16", 40),
      line("FAC @ 25.00 Ps/JU 2627.00", 80),
      line("Industrial 0 0.00 00.00 Electricity Duty ( 21.00 %) 3,297.19", 120),
    );
    expect(values).toMatchObject({ fixedCharge: 136500, wheelingCharge: 15972.16, fac: 2627, electricityDuty: 3297.19 });
  });
  it("reads the Marathi wheeling charge amount, not its rate (spaced or glued '@')", () => {
    expect(msedcl(line("वहन आकार @ 1.60 Rs/U 806.40")).values.wheelingCharge).toBe(806.4);
    expect(msedcl(line("वहन आकार @1.60 Rs/U 806.40")).values.wheelingCharge).toBe(806.4);
  });
  it("does not read a load in HP as kW; a colon glued to the value is not part of it", () => {
    const { values, byKey } = msedcl(
      line("Sanctioned Load : 138.00 HP Connected Load : 138.00 HP Contract Demand (KVA): 129.00", 0),
      line("Contract Demand (KVA) :280.00", 40),
    );
    expect(byKey.get("sanctionedLoadKw")).toMatchObject({ labelFound: true, value: null });
    expect(values.contractDemandKva).toBe(129);
  });
  it("security-deposit and interest arrears are not the bill's arrears", () => {
    const { values } = msedcl(
      line("Bank Guarantee Rs. 0.00 S.D. Arrears Rs. : 00.00", 0),
      line("Principle Arrears 150.53", 40),
      line("Interest Arrears 00.00", 80),
    );
    expect(values.arrears).toBe(150.53);
    expect(msedcl(line("S.D. Arrears Rs. : 00.00"), line("Interest Arrears 0.00")).byKey.get("arrears")!.labelFound).toBe(false);
  });
  it("a prompt payment discount printed as a credit is read as its amount", () => {
    expect(msedcl(line("Prompt Payment Discount -4,933.00 | Load Factor Incentive 0.00")).values.ppdDiscount).toBe(4933);
  });
});

describe("table header rows", () => {
  // MSEDCL LT 2026 readings table: labels in one row, values centred under them in the next.
  const header = line("चालु रिडिंग मागील रिडिंग गुणक अवयव युनिट समा. युनिट एकूण वापर", 600, [40, 120, 220, 300, 400, 480, 580, 670, 750, 860, 940]);
  const valuesRow = line("32828 32324 1.00 504 0 504", 660, [70, 250, 430, 610, 800, 960]);
  it("reads each value from the row below, in its label's column", () => {
    const { values, byKey } = msedcl(header, valuesRow);
    expect(values).toMatchObject({ presentReading: 32828, prevReading: 32324, multiplyingFactor: 1, kwh: 504 });
    expect(byKey.get("presentReading")).toMatchObject({ column: true, page: 1 });
  });
  it("grades column reads A only when the meter-reading check (R2) confirms them", () => {
    const { fields, values } = msedcl(header, valuesRow);
    const g = new Map(gradeFields(fields, values).map((f) => [f.key, f.grade]));
    expect([g.get("presentReading"), g.get("prevReading"), g.get("multiplyingFactor"), g.get("kwh")]).toEqual(["A", "A", "A", "A"]);
    const bad = msedcl(header, line("32828 32300 1.00 504 0 504", 660, [70, 250, 430, 610, 800, 960]));
    const gb = new Map(gradeFields(bad.fields, bad.values).map((f) => [f.key, f.grade]));
    expect(gb.get("prevReading")).toBe("B");
  });
  it("leaves the label unread when nothing sits under it or the next row is far away", () => {
    expect(msedcl(header, line("32828", 660, [430])).byKey.get("presentReading")!.value).toBeNull();
    expect(msedcl(header, line("32828 32324 1.00 504 0 504", 900, [70, 250, 430, 610, 800, 960])).values.presentReading).toBeNull();
  });
  it("a line with one label and other text is not a header row", () => {
    expect(msedcl(line("चालु रिडिंग दिनांक 02-09-2026", 0), line("32828", 40, [40])).values.presentReading).toBeNull();
  });
});

describe("PP-OCR line quirks", () => {
  it("matches a label whose words OCR ran together", () => {
    expect(msedcl(line("ConsumerNo.: 330240062607 BILL DATE 02/09/2026")).values).toMatchObject({ consumerNo: "330240062607", billDate: "2026-09-02" });
  });
  it("a detached dash before an amount leaves it unsigned but graded C (it may be a minus sign)", () => {
    const { fields, values } = msedcl(line("Principal Arrears - 0.38 Interest Arrears 0.00 Current Interest 0.00"));
    expect(values.arrears).toBe(0.38);
    expect(gradeFields(fields, values).find((f) => f.key === "arrears")!.grade).toBe("C");
  });
});

describe("AEML 2023 layout (labels above values)", () => {
  // Rows as PP-OCR reads AEML's "Know your bill" page 1; x positions from the page (1654 px wide).
  const lines = [
    line("R***K***rM**** BILL DATE METER STATUS CYCLE NUMBER TYPE OF SUPPLY", 150, [55, 600, 645, 870, 917, 1080, 1145, 1350, 1393, 1420]),
    line("28-Nov-2023 Active 01 SINGLE PHASE", 182, [600, 870, 1080, 1350, 1430]),
    line("K***W***M**** TARIFF CONNECTION DATE SANCTIONED LOAD (KW) BILL NUMBER", 222, [55, 600, 870, 990, 1080, 1215, 1275, 1350, 1415]),
    line("LTI(B) Prior to Aug-2011 0.24 *********2", 254, [600, 870, 920, 945, 1080]),
    line("CA NO:1*******9 BILL MONTH UNITS CONSUMED CURRENT MONTH BILL PREVIOUS OUTSTANDING", 462, [250, 300, 572, 620, 885, 948, 1133, 1205, 1265, 1383, 1470]),
    line("March 2022 198 ₹54,93,010.00 ₹2,200.00", 494, [572, 650, 885, 1133, 1383]),
    line("Due Date: 09-Dec-2023", 590, [262, 310, 380]),
  ];
  const fields = extractFields(TEMPLATES.AEML, lines);
  const values = toBillValues(fields);
  it("reads the values under their labels", () => {
    expect(values).toMatchObject({ billDate: "2023-11-28", sanctionedLoadKw: 0.24, billingMonth: "2022-03", dueDate: "2023-12-09" });
  });
  it("leaves masked and free-text values unread", () => {
    expect(values.billNo).toBeNull();
    expect(values.kwh).toBeNull();
  });
});

describe("AEML 2025 scanned bill, page 1 summary and page 2 meter box", () => {
  const aeml = (...ls: OcrLine[]) => toBillValues(extractFields(TEMPLATES.AEML, ls));
  it("reads the bill month with a dot for the hyphen, the due date after \"AmC\", and the meter readings (not a TOD slot's)", () => {
    const v = aeml(
      line("IDU CANO: 152217399 Bill Month Units Consumed Current Month Bill Net Other Charge Previous Outstanding", 300),
      line("MAR.26 1349 12400.49 40.72Cr 12.92", 330),
      line("Tne due daterefors to only curent biamoune Round sumpayable after due date 24.04.2026:AmC 12510.00 DPc 2155.01", 400),
      line("Energy Consumptlon Readino Present 12261.00 Fund Code-I", 100, undefined, 2),
      line("Previous 10912.00", 130, undefined, 2),
      line("TOD Energy Consumption Reading Present 2589.00 Functioning Name- C.T.l.& R.C.", 200, undefined, 2),
      line("00:0OHrStOO6.ODHS Prevlous2404.00", 230, undefined, 2),
    );
    expect(v).toMatchObject({ billingMonth: "2026-03", kwh: 1349, dueDate: "2026-04-24", amountAfterDueDate: 12510,
      presentReading: 12261, prevReading: 10912 });
    expect(parseValue("month", "MAR.26")).toBe("2026-03");
  });
});

describe("AEML 2025 charges table on a skewed scan", () => {
  const aeml = (...ls: OcrLine[]) => toBillValues(extractFields(TEMPLATES.AEML, ls));
  /** A heading row at the left margin and, half a row lower, its amount right-aligned at x 950 (as OCR groups them). */
  const heading = (text: string, y: number) => line(text, y, text.split(/\s+/).map((_, i) => 130 + i * 60), 2);
  const amount = (text: string, y: number) => line(text, y, [950 - text.length * 12], 2);
  it("places each amount on its row by the printed sum, not on the next row's heading", () => {
    // Bill 101775148438: OCR read "2. Wneeling Charges 475.00", "3.Green Power Tariff 3217.14", ...
    const v = aeml(
      heading("1. Fixed Cnarge", 178), amount("475.00", 203), heading("2. Wneeling Charges", 214), amount("3217.14", 238),
      heading("3.Green Power Tariff", 250), amount("0.00", 272), heading("4. Energy Charge", 279), amount("6236.64", 304),
      heading("5. PowerPurchase Cost Adjustment (PPCA)", 313), amount("0.00", 338), heading("6. Government electricity duty", 349),
      amount("0.00", 373), heading("7. Maharashtra Govt. tax on sale of electricity", 386), amount("373.76", 410),
      heading("(A) Current month's bll amount (Sum of 1to 7)", 420), amount("10302.54", 442),
      heading("b. Delayed payment charge on previous month's bill", 470), amount("0.00", 477),
    );
    expect(v).toMatchObject({ fixedCharge: 475, wheelingCharge: 3217.14, energyCharge: 6236.64, fac: 0, electricityDuty: 0,
      taxOnSale: 373.76, currentBillAmount: 10302.54 });
  });
  it("sums the time-of-day rows (Cr negative), skips one stray amount, and reads garbled headings by row place", () => {
    const v = aeml(
      line("MO 1.Demanc/Fixed Cnarge", 100, [95, 130, 300], 2), amount("475.00", 110), heading("2.w-eehcCrarges", 140), amount("1000.00", 150),
      heading("3.Green Power Charges", 180), amount("0.00", 190), line("9 4 Energy Crarge", 220, [95, 130, 190], 2), amount("5000.00", 230),
      heading("5 ToD 6 Hrs to 9 Hrs energy charge", 260), amount("200.00Cr", 270),
      heading("6.ToD 9 Hrs to 12 Hrs energy charge", 300), amount("50.00", 310),
      amount("154.46Cr", 330),
      heading("7. Government Electricity Duty", 340), amount("0.00", 350),
      heading("8. Mah Govt Tax on sale of electricity", 380), amount("100.00", 390),
      heading("(A) Current month's oill amount (sum of1-8)", 420), amount("6425.00", 430),
    );
    expect(v).toMatchObject({ fixedCharge: 475, wheelingCharge: 1000, energyCharge: 5000, todCharge: -150, electricityDuty: 0,
      taxOnSale: 100, currentBillAmount: 6425 });
  });
  it("leaves the ToD sum out when a row among the ToD rows was not read, and uses nothing when the sum does not add up", () => {
    const rows = (total: string) => aeml(
      heading("1. Demand/Fixed Charge", 100), amount("475.00", 110), heading("2. Wheeling Charges", 140), amount("1000.00", 150),
      heading("3. Time of the day 00-06 Hrs charge", 180), amount("100.00Cr", 190),
      heading("B. Time of the day 17-22 Hrs charge", 220), amount("40.00", 230),
      heading("(A) Current month's bill amount (Sum of 1 to 4)", 260), amount(total, 270),
    );
    expect(rows("1415.00")).toMatchObject({ fixedCharge: 475, wheelingCharge: 1000, currentBillAmount: 1415 });
    expect(rows("1415.00").todCharge).not.toBe(-100);
    // A heading read as a row that is no bill value (penalty) is not given its place's charge.
    const penalty = aeml(
      heading("1. Demand/Fixed Charge", 100), amount("475.00", 110), heading("2. Wheeling Charges", 140), amount("1000.00", 150),
      heading("3. Green Power Charges", 180), amount("0.00", 190), heading("4. Penalty for exceeding contract demand", 220),
      amount("100.00", 230), heading("(A) Current month's bill amount (Sum of 1 to 4)", 260), amount("1575.00", 270),
    );
    expect(penalty).toMatchObject({ fixedCharge: 475, wheelingCharge: 1000, currentBillAmount: 1575 });
    expect(penalty.energyCharge).not.toBe(100);
  });
  it("reads the amount payable: the A+B+C total rounded down to ten rupees, where the bill prints it", () => {
    const table = (...extra: OcrLine[]) => aeml(
      heading("1. Fixed Charge", 100), amount("475.00", 110), heading("2. Energy Charge", 140), amount("11925.49", 150),
      heading("(A) Current month's bill amount (Sum of 1 to 2)", 180), amount("12400.49", 190),
      heading("c. Digital Payment Discount", 220), amount("40.72Cr", 230),
      heading("(B) Net other charges in current bill (Sum of a to e)", 260), amount("40.72cr", 270),
      heading("Total current month charges (A+B)", 300), amount("12359.77", 310),
      heading("Previous month's bill amount", 340), amount("12842.92", 350),
      heading("Payment received up to (17-03-2026)", 380), amount("12840.00", 390),
      heading("(C) Net previous balance", 420), amount("2.92", 430),
      heading("Total bill amount (A+B+C)", 460), amount("12362.69", 470),
      ...extra,
    );
    // Page 1 beside the CA number; OCR may read the rupee sign as a leading 7 or 2.
    expect(table(line("IDU CANO: 152217399", 50, undefined, 1), line("12360.00", 80, undefined, 1)).netPayable).toBe(12360);
    expect(table(line("710910.00 12360.00", 80, [100, 400], 1)).netPayable).toBe(12360);
    expect(table(line("712360.00", 80, undefined, 1)).netPayable).toBe(12360);
    // Not printed anywhere (or printed otherwise): not taken from the arithmetic alone.
    expect(table(line("12370.00", 80, undefined, 1)).netPayable).toBeNull();
  });
  it("a speck in the margin is not row 1 or row 8", () => {
    // A 5 px dot read as "1" in front of the table header.
    const speck = (l: OcrLine): OcrLine => ({ ...l, words: l.words.map((w, i) => (i === 0 ? { ...w, h: 5 } : w)) });
    const v = aeml(
      speck(line("1 Electrical Energy", 20, [99, 200, 300], 2)),
      line("8 Heads Rate Tariff", 60, [106, 200, 300, 400], 2),
      heading("1. Demand/Fixed Charge", 100), amount("475.00", 96), heading("2. Wheeling Charges", 140), amount("1000.00", 130),
      heading("(A) Current month's bill amount (sum of 1.2)", 180), amount("1475.00", 178),
    );
    expect(v).toMatchObject({ fixedCharge: 475, wheelingCharge: 1000, currentBillAmount: 1475 });
  });
});

describe("AEML 2026 layout (label column beside the consumption history)", () => {
  // Rows of a live "Your Electricity Bill" duplicate copy (digital text layer, bill #3092): the left column prints
  // "ACCOUNT NO." over "153667507" while the 12-month history table runs on the same rows further right.
  const lines = [
    line("Bill No. 100014910396 Cycle No: 01", 414, [551, 581, 612, 848, 895]),
    line("Meter Read on: 14-04-2026 Bill Date: 14-05-2026", 481, [551, 604, 648, 680, 847, 876, 920]),
    line("Total units consumed Current month's bill amount", 548, [587, 633, 677, 813, 878, 945, 974]),
    line("552 Rs 5,289.67", 583, [653, 873, 897]),
    line("New Tariff rates are effective from 01.04.2026,as per", 744, [1046, 1092, 1143, 1192, 1227, 1306, 1353, 1474]),
    line("ACCOUNT NO. SEP-25 506 5,545.32", 791, [339, 439, 622, 806, 907]),
    line("153667507 NOV-25 534 5,825.89", 831, [339, 620, 809, 903]),
    line("BILL MONTH FEB-26 555 5,908.12", 915, [340, 386, 621, 810, 906]),
    line("APR-26", 954, [340]),
    line("DUE DATE* Fixed/Demand Charge 475.00", 1032, [340, 385, 592, 711, 1456]),
    line("04.06.2026 Wheeling Charge 1,449.66", 1071, [340, 591, 670, 1444]),
    line("DUE AMOUNT Others 0.00", 1263, [129, 220, 592, 1473]),
    line("Rs 84,660.00 * Delay Payment Charge", 1308, [144, 200, 415, 592, 640, 714]),
  ];
  const values = toBillValues(extractFields(TEMPLATES.AEML, lines));
  it("reads the value under each left-column label, not the history row beside it", () => {
    expect(values).toMatchObject({ consumerNo: "153667507", billingMonth: "2026-04", dueDate: "2026-06-04", netPayable: 84660 });
  });
  it("reads the header bill number and date, and the units under 'Total units consumed'", () => {
    expect(values).toMatchObject({ billNo: "100014910396", billDate: "2026-05-14", kwh: 552 });
  });
  it("takes no tariff from a tariff-revision notice", () => {
    expect(values.tariffCategory).toBeNull();
  });
  it("never takes a month for an identifier", () => {
    const v = toBillValues(extractFields(TEMPLATES.AEML, [line("Account No SEP-25", 0)]));
    expect(v.consumerNo).toBeNull();
  });
});

describe("value below or to the right of its label, with other columns on the same rows (nearValue)", () => {
  const field = (ls: OcrLine[], key: keyof BillValues) => extractFields(TEMPLATES.MSEDCL, ls).find((f) => f.key === key)!;
  it("reads a date printed under its label although the left column prints words on both rows", () => {
    const f = field([
      line("Pune Urban Circle Bill Date", 100, [0, 100, 200, 600, 700]),
      line("Shivajinagar Division 12-06-2026", 140, [0, 100, 600]),
    ], "billDate");
    expect(f.value).toBe("2026-06-12");
    expect(f.confidence).toBeLessThanOrEqual(70);    // placed by position only: a person checks it
  });
  it("reads a date printed to the right of its label a little lower, with another column on that row", () => {
    const f = field([
      line("Due Date", 200, [0, 100]),
      line("05-07-2026 Kothrud Pune", 215, [400, 900, 1000]),
    ], "dueDate");
    expect(f.value).toBe("2026-07-05");
  });
  it("does not give a label the value of the label stacked under it", () => {
    const v = toBillValues(extractFields(TEMPLATES.MSEDCL, [
      line("Bill Date", 300, [0, 100]),
      line("Due Date 26-06-2026", 340, [0, 100, 200]),
    ]));
    expect(v).toMatchObject({ billDate: null, dueDate: "2026-06-26" });
  });
  it("does not take an amount for a date or a word for an amount", () => {
    expect(field([line("Bill Date", 0, [0, 100]), line("1,234.00", 40, [0])], "billDate").value).toBeNull();
    expect(field([line("Net Bill Amount", 0, [0, 100, 200]), line("Kothrud", 40, [0])], "netPayable").value).toBeNull();
  });
  it("with arrears, takes the amount due by the due date, not this month's bill or the late-payment amount (bill #3129)", () => {
    const v = toBillValues(extractFields(TEMPLATES.AEML, [
      line("Total bill amount (A+B+C) 47650.61", 1222, [742, 815, 862, 892, 1378]),
      line("DUE DATE* Roundsum payable by 05.06.2026 162880", 1257, [340, 742, 830, 893, 920, 1378]),
      line("Total bill amount with DPC 165001.41", 1292, [742, 785, 829, 891, 920, 1378]),
      line("Roundsum payable amount with DPC 164820", 1328, [742, 830, 893, 958, 990, 1378]),
      line("DUE AMOUNT Unpaid Security Deposit 313570.00", 1399, [129, 220, 742, 820, 893, 1378]),
    ]));
    expect(v.netPayable).toBe(162880);
  });
});

describe("misread symbols", () => {
  it("a rupee sign read as '%' before an amount is still the amount", () => {
    expect(parseValue("number", "%980.00")).toBe(980);
  });
  it("an identifier that starts with a symbol ('$202022' for 'S202022') is graded C", () => {
    const fields = extractFields(TEMPLATES.BEST, [line("Meter No - $202022")]);
    const values = toBillValues(fields);
    expect(gradeFields(fields, values).find((f) => f.key === "meterNo")).toMatchObject({ value: "202022", grade: "C" });
  });
  it("BEST: 'Interest on Arrears' is not the arrears; 'Net Arrears' is", () => {
    const values = toBillValues(extractFields(TEMPLATES.BEST, [line("Intrest on Arrears 0.00", 0), line("Net Arrears (C) -124804.34", 40)]));
    expect(values.arrears).toBe(-124804.34);
  });
  it("a text value loses a colon glued to its front", () => {
    expect(parseValue("text", ":LTIVB-T")).toBe("LTIVB-T");
  });
});

describe("benchmark round 2: rates, table rules, cut numbers", () => {
  it("skips a rate with a glued unit after '@' (\"@ 0.81Rs/U 29,785.32\")", () => {
    expect(msedcl(line("Wheeling Charge @ 0.81Rs/U 29,785.32 Load Factor Incentive 0.00")).values.wheelingCharge).toBe(29785.32);
  });
  it("skips the rate when '@' is glued to the label (\"TaxonSale@ 27.90 PsJ/U 2743.97\")", () => {
    expect(msedcl(line("TaxonSale@ 27.90 PsJ/U 2743.97")).values.taxOnSale).toBe(2743.97);
  });
  it("a misread '@' (\"e@\") still marks a rate: no amount is read from a chart legend", () => {
    expect(msedcl(line("@ FAC e@ PPD- -37430")).byKey.get("fac")).toMatchObject({ labelFound: true, value: null });
  });
  it("an e-mail address is not a rate mark", () => {
    expect(msedcl(line("Electricity Duty helpdesk_pg@mahadiscom.in 830.86")).values.electricityDuty).toBe(830.86);
  });
  it("a currency or unit word between rate and amount still doubts the rate (\"650.00 Rs 20,78,050.00\", \"35.94 p/unit 68,849.90\")", () => {
    for (const text of ["Demand Charges 650.00 Rs 20,78,050.00", "Demand Charges 650.00 p/unit 20,78,050.00"]) {
      const f = msedcl(line(text)).byKey.get("fixedCharge")!;
      if (f.value === 650) expect(f.confidence, text).toBeLessThanOrEqual(50);
      else expect(f.value, text).toBe(2078050);
    }
  });

  it("a rate column without '@' grades the amount C (\"Demand Charges 650.00 20,78,050.00\")", () => {
    const { fields, values } = msedcl(line("Demand Charges 650.00 20,78,050.00"), line("Energy Charges 3,10,355.68 Incremental Consum. Rebate 0.00 0.00", 40));
    const g = new Map(gradeFields(fields, values).map((f) => [f.key, f.grade]));
    expect(g.get("fixedCharge")).toBe("C");
    expect(g.get("energyCharge")).not.toBe("C");
  });
  it("table rules glued to a number are dropped; a number cut at a comma is not read", () => {
    expect(msedcl(line("otal Consumption 770.000) 2053.000} 338.000")).values.kwh).toBe(770);
    expect(parseValue("number", "3,44,")).toBeNull();
    expect(parseValue("number", "154.65,")).toBe(154.65);
  });
  it("a power factor is between 0 and 1; another column's number is not taken for it", () => {
    expect(msedcl(line("Assessed P.F. Avg. P.F. 0.980|Energy Charges 7,238.00")).values.pf).toBeNull();
  });
  it("running text after a tariff label is not the tariff", () => {
    const fields = extractFields(TEMPLATES.BEST, [line("sopicable tc the tarif category) in addition to regular tariff approved in Multi Year Tariff order. Applicable", 0)]);
    expect(fields.find((f) => f.key === "tariffCategory")).toMatchObject({ labelFound: true, value: null });
  });
  it("an identifier is the word right after its label, never a date further along", () => {
    const { byKey } = msedcl(line("# Disclaimer: Please use above bank details only for payment against consumer number mentioned in beneficiary account number. 12-May-26] 6884000]"));
    expect(byKey.get("consumerNo")).toMatchObject({ labelFound: true, value: null });
  });
  it("matches a Marathi label with a vowel sign OCR dropped (\"एकण वापर\" for \"एकूण वापर\")", () => {
    const header = line("चालु रिडिंग मागील रिडिंग गुणक अवयव युनिट समा. युनिट एकण वापर", 600, [40, 120, 220, 300, 400, 480, 580, 670, 750, 860, 940]);
    expect(msedcl(header, line("32828 32324 1.00 504 0 504", 660, [70, 250, 430, 610, 800, 960])).values.kwh).toBe(504);
  });
});

describe("split amounts", () => {
  it("joins an Indian-grouped amount OCR split after a comma (\"3,44, 511.75\")", () => {
    expect(msedcl(line("FAC Charges @ 0.25 3,44, 511.75")).values.fac).toBe(344511.75);
  });
});

describe("stray digits inside a label", () => {
  it("a lone digit between label words is a speck, not the value (\"P.F.Penal 1 Charges/P.F.Incentive 0.00\")", () => {
    expect(msedcl(line("124051.47 0.00 0.00 P.F.Penal 1 Charges/P.F.Incentive 0.00")).values.pfAdjustment).toBe(0);
  });
  it("a lone digit followed by a unit is still the value", () => {
    expect(msedcl(line("P.F. Penal 5 Rs 120.00")).values.pfAdjustment).toBe(5);
    expect(msedcl(line("P.F. Penal 7 Charges")).values.pfAdjustment).toBe(7);
  });
  it("running text after the digit is not skipped to reach a later number", () => {
    const fields = extractFields(TEMPLATES.BEST, [line("Fixed Charges Demand CRATBES 4 perer| me Mrament discount of Rs, 14,74")]);
    expect(fields.find((f) => f.key === "fixedCharge")?.value).not.toBe(1474);
  });
});

// Synthetic look-alikes of the 2025-26 digital bills (invented numbers; positions as the PDF text layer gives them).
const digital = (l: OcrLine): OcrLine => ({ ...l, words: l.words.map((w) => ({ ...w, digital: true as const })) });
const at = (text: string, y: number, xs: number[], page = 1) => digital(line(text, y, xs, page));

describe("digital-PDF layouts (text layer)", () => {
  it("AEML: header grid columns, rupee glyph read as r, credits glued as Cr, discount-date sentence", () => {
    const fields = extractFields(TEMPLATES.AEML, [
      at("BILL DATE TARIFF BILL NUMBER", 100, [600, 700, 800, 900, 1000]),
      at("12-Mar-2026 LT IV 202233445566", 130, [600, 790, 820, 900]),
      at("CA NO:123456789 Bill Month Current Month Bill Previous Outstanding", 200, [100, 200, 300, 400, 500, 600, 700, 800, 900]),
      at("Mar-26 r2345.60 r12.30", 230, [300, 520, 820]),
      at("l Round sum payable by discount date 20-Mar-2026: Amt r2300.00 Discount r45.60", 300, [100, 120, 220, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200, 1300]),
      at("c. Digital Payment discount 8.10Cr", 400, [100, 150, 250, 350, 450]),
      at("Prompt/Advance payment discount 64.00", 500, [100, 300, 400, 500]),
    ]);
    const v = toBillValues(fields);
    expect(v).toMatchObject({ billDate: "2026-03-12", tariffCategory: "LT IV", billNo: "202233445566", consumerNo: "123456789",
      billingMonth: "2026-03", currentBillAmount: 2345.6, arrears: 12.3, ppdDate: "2026-03-20", amountByDiscountDate: 2300,
      ppdDiscount: 45.6 });
    expect(fields.find((f) => f.key === "billNo")).toMatchObject({ column: true, digital: true });
    expect(parseValue("number", "8.10Cr")).toBe(-8.1);
  });

  it("AEML: stacked meter-table headings (\"Present\" over \"Reading\")", () => {
    const v = toBillValues(extractFields(TEMPLATES.AEML, [
      at("Meter Present Previous Multiplying Consumption Units(kWh)", 700, [100, 250, 400, 550, 750, 900]),
      at("Number Reading Reading Factor", 725, [100, 250, 400, 550]),
      at("7654321 2600.00 2400.00 1 200", 770, [100, 250, 400, 580, 800]),
    ]));
    expect(v).toMatchObject({ meterNo: "7654321", presentReading: 2600, prevReading: 2400, multiplyingFactor: 1, kwh: 200 });
  });

  it("BEST: label grid, check-digit consumer number, stacked table with an MF heading row, wrapped DPC cell", () => {
    const dpc = line("0.00", 312, [700], 2);
    const lines = [
      at("CustomerCare Ward, B.E.S&T.Undertaking,Gr. Floor", 10, [900, 1000, 1100, 1200, 1300]),
      at("Bill For : Feb-2026 Date of Bill : 05/02/2026 Invoice No. : 600111222333", 100, [500, 560, 580, 650, 760, 790, 810, 900, 1000, 1030, 1050]),
      at("Consumer No. : 111-222-333*4", 130, [900, 1000, 1030, 1050]),
      at("Tariff : LT IV A", 160, [900, 1000, 1030, 1060, 1090]),
      at("Sanctioned Load : 5.000 KW", 190, [500, 600, 700, 730, 800]),
      at("Delayed Payment Charges (@1.25%", 300, [100, 200, 300, 400], 2),
      digital({ ...dpc, words: dpc.words.map((w) => ({ ...w, h: 20 })) }),
      at("monthly bill including Taxes", 326, [100, 200, 300, 400], 2),
      at("Meter No. Previous Current MF Units", 500, [100, 190, 300, 400, 500, 600], 2),
      at("Reading Reading Consumed", 530, [300, 400, 600], 2),
      at("5555666 120 150 1.000 30", 580, [100, 300, 400, 500, 600], 2),
    ];
    const v = toBillValues(extractFields(TEMPLATES.BEST, lines));
    expect(detectSupplier(fullText(lines))).toBe("BEST");
    expect(v).toMatchObject({ billingMonth: "2026-02", billDate: "2026-02-05", billNo: "600111222333", consumerNo: "1112223334",
      tariffCategory: "LT IV A", sanctionedLoadKw: 5, delayedPaymentCharge: 0, meterNo: "5555666", prevReading: 120,
      presentReading: 150, multiplyingFactor: 1, kwh: 30 });
  });

  it("BEST: the current bill amount is \"Current Months Bill Amount (A)\", not the summary box's (A + B)", () => {
    const v = toBillValues(extractFields(TEMPLATES.BEST, [
      at("Current Bill Amount Past Dues", 100, [100, 180, 260, 400, 480]),
      at("1,234.50 300.00", 130, [180, 450]),
      at("Current Months Bill Amount (A) 1,200.00", 400, [100, 180, 260, 320, 400, 450, 700], 2),
      at("Total Current Month charges (A + B) 1,234.50", 600, [100, 180, 260, 320, 400, 450, 480, 520, 700], 2),
    ]));
    expect(v.currentBillAmount).toBe(1200);
  });

  it("BEST: the prompt-payment sentence wrapped over two rows gives the discount and its date", () => {
    const v = toBillValues(extractFields(TEMPLATES.BEST, [
      at("*Prompt payment discount of Rs. 3.20 will be given if payment is made on / before", 100, Array.from({ length: 17 }, (_, i) => 700 + i * 50)),
      at("15/02/2026.", 125, [700]),
    ]));
    expect(v).toMatchObject({ ppdDiscount: 3.2, ppdDate: "2026-02-15" });
  });
});

describe("rates and OCR spellings", () => {
  it("a number followed by a per-unit rate is the rate, not the amount", () => {
    expect(msedcl(line("वीज विक्री कर 31.50 पैसे/युनिट 4.10")).values.taxOnSale).toBe(4.1);
    expect(msedcl(line("Tax on Sale of Electricity by 5.00 paise/unit vide notification")).values.taxOnSale).toBeNull();
  });
  it("restores the spaces OCR dropped from a tariff code (\"LTIVA\")", () => {
    expect(parseValue("text", "LTIVA")).toBe("LT IV A");
    expect(parseValue("text", "LT-X(A) Public Services")).toBe("LT-X(A) Public Services");
  });
  it("an \"o\" read as zero in \"No:\" does not hide the identifier", () => {
    expect(parseValue("id", "N0:123456789")).toBe("123456789");
  });
  it("MSEDCL payment slip: amount if paid by the discount date and after the due date", () => {
    const { values } = msedcl(
      line("या तारखे पर्यत भरल्यास 05-03-2026 Rs. 1,230.00", 0),
      line("या तारखे नंतर भरल्यास 15-03-2026 Rs.1,260.00", 50),
    );
    expect(values).toMatchObject({ ppdDate: "2026-03-05", amountByDiscountDate: 1230, amountAfterDueDate: 1260 });
  });
});

describe("MSEDCL mahadiscom web bill (PaddleOCR)", () => {
  it("reads the month from the title \"वीज पुरवठा देयक माहे: FEB-2026\"", () => {
    expect(msedcl(line("वीज पुरवठा देयक माहे: MAR-2026")).values.billingMonth).toBe("2026-03");
    expect(msedcl(line("वीज पुरवठा देयक : APR-2026")).values.billingMonth).toBe("2026-04");
  });
  it("reads kWh under a readings-table column headed \"एकूण\" alone", () => {
    const header = line("चालु रिडिंग मागील रिडिंग गुणक अवयव युनिट समा. युनिट एकूण", 600, [40, 120, 220, 300, 400, 480, 580, 670, 750, 860]);
    const { values, byKey } = msedcl(header, line("2100 1900 01 200 0 200", 660, [70, 250, 430, 580, 760, 860]));
    expect(values).toMatchObject({ presentReading: 2100, prevReading: 1900, multiplyingFactor: 1, kwh: 200 });
    expect(byKey.get("kwh")).toMatchObject({ column: true });
  });
  it("\"DPC: … After this date\" is the charge if paid late, not a delayed payment charge on this bill", () => {
    const v = msedcl(line("DPC:12.34", 1272, [1201]), line("After this date: 04-MAR-26", 1300, [1125, 1186, 1236, 1300])).values;
    expect(v.delayedPaymentCharge).toBeNull();
    expect(msedcl(line("विलंब आकार 56.78")).values.delayedPaymentCharge).toBe(56.78);
  });
  it("a bare \"एकूण\" outside a table header row is not the units", () => {
    expect(msedcl(line("एकूण 345.00")).values.kwh).toBeNull();
  });
  it("reads a label with the currency glued to it (\"चालू वीज देयक(रु.) 1,234.56\")", () => {
    expect(msedcl(line("चालू वीज देयक(रु.) 1,234.56")).values.currentBillAmount).toBe(1234.56);
  });
  it("payment-slip cells with no currency (\"या तारखे पर्यंत भरल्यास | 18-FEB-26 | 3,080.00\")", () => {
    const { values } = msedcl(
      line("ग्राहक क्रमांक: 000011112222 या तारखे पर्यत भरल्यास 05-MAR-26 1,230.00", 0),
      line("या तारखे नंतर भरल्यास 15-MAR-26 1,260.00", 50),
    );
    expect(values).toMatchObject({ ppdDate: "2026-03-05", amountByDiscountDate: 1230, amountAfterDueDate: 1260 });
  });
  it("the header-box cell without a date (\"या तारखे नंतर भरल्यास: 1,260.00\") is not read as date and amount", () => {
    expect(msedcl(line("या तारखे नंतर भरल्यास: 1,260.00", 0), line("मोबाइल/ इमेल:", 50)).values.amountAfterDueDate).toBeNull();
  });
  it("the English prompt payment discount sentence gives the discount and its date", () => {
    const { values } = msedcl(line("Prompt Payment Discount: Rs. 12.34 , if bill is paid on or before 05-MAR-26"));
    expect(values).toMatchObject({ ppdDiscount: 12.34, ppdDate: "2026-03-05" });
  });
  it("a rate whose digits are missing (\"वहन आकार @ ₹ युनिट 770.28\") does not swallow the amount", () => {
    expect(msedcl(line("वहन आकार @ ₹ युनिट 512.40")).values.wheelingCharge).toBe(512.4);
    expect(msedcl(line("वहन आकार @ ₹ 1.47/ युनिट 512.40")).values.wheelingCharge).toBe(512.4);
    expect(msedcl(line("वहन आकार @ 1.60 Rs/U 512.40")).values.wheelingCharge).toBe(512.4);
  });
});

describe("TPCD HT bill (PaddleOCR)", () => {
  const tpcd = (...ls: OcrLine[]) => toBillValues(extractFields(TEMPLATES.TPCD, ls));
  it("page 1 \"Billed Units\" is kVAh; kWh is page 2's \"Total kWh :\", not the meter-table column under it", () => {
    const v = tpcd(
      line("Bill No. :12345678901 Billed Units :12,345 Due Date :16.05.2025", 100),
      line("SH000111 Total kVAh TOD A(kVAh) Total kWh", 300, [0, 100, 160, 260, 330, 400, 460], 2),
      line("Closing Rdg: 600.10000 100.10000 590.20000", 330, [0, 60, 160, 400], 2),
      line("Total kVah: 12,345 Total kWh : 12,000 RkVAh (Lag): 1,500 RkVAh (Lead) : 0", 500, undefined, 2),
    );
    expect(v).toMatchObject({ kvah: 12345, kwh: 12000, rkvah: 1500 });
  });
  it("reads the HT header row with glued values and skips the Electricity Duty Act note", () => {
    const v = tpcd(
      line("Sanctioned Ioad (kW): 500.00 Contract Demand(kVA):600.00 RMD(kVA): 90.00 Power Factor: 0.991(Lag) Load Factor: 8.100", 100, undefined, 2),
      line("Last Bill amt. Rs.1,000.00 ELECTRICITY DUTY ACT 1958 ED exempted Since 01.12.2017", 200, undefined, 2),
      line("Month Total Metered Total Billed Meter Power Factor", 300, [0, 80, 140, 220, 280, 340, 400, 460], 2),
      line("MAR 2025 11,111 11,111 92 0.993", 330, [0, 40, 140, 280, 460], 2),
      line("12 Electricity Duty 0.00", 400, undefined, 2),
      line("13 Tax on Sale of Electricity @ Rs. 0.3404 /kWh 1,234.56", 430, undefined, 2),
      line("19 Outstanding Amount (Pay immediately) 2,000.00", 460, undefined, 2),
    );
    expect(v).toMatchObject({ sanctionedLoadKw: 500, contractDemandKva: 600, mdKva: 90, pf: 0.991, loadFactorPct: 8.1,
      electricityDuty: 0, taxOnSale: 1234.56, arrears: 2000 });
  });
  it("reads the time-of-day rows as one ToD charge: rebates marked (cr) negative, each slot once", () => {
    const v = tpcd(
      line("FEB 2025 29,160 29,160 78 0.993 2 ToD-A Rebate 22 to 6 hrs @ Rs. 0.75- /Unit (cr) 800.00", 100, undefined, 2),
      line("80 0.992 3 ToD-C 9 to 12 hrs @ Rs. 0.00 /Unit 0.00", 130, undefined, 2),
      line("DEC 2024 30,200 30,200 89 0.994 4 ToD-B2 12 to 18 hrs @ Rs. 0.75- /Unit (cr) 700.00", 160, undefined, 2),
      line("NOV 2024 33,330 33,330 83 0.995 5 ToD-D 18 to 22 hrs @ Rs. 1.00 /Unit 1,000.50", 190, undefined, 2),
      line("2 ToD-A Rebate 22 to 6 hrs @ Rs. 0.75- /Unit (cr) 800.00", 400, undefined, 3),
    );
    expect(v.todCharge).toBe(-499.5);
    // A "Rebate" row is a credit though OCR drops or damages its "(cr)" mark.
    expect(tpcd(line("2 ToD-A Rebate 22 to 6 hrs @ Rs. 0.75- /Unit 800.00", 100, undefined, 2),
      line("4 ToD-B2 12 to 18 hrs @ Rs. 0.75- /Unit (CR 700.00", 130, undefined, 2)).todCharge).toBe(-1500);
    expect(tpcd(line("1 Energy Charges 234,880.80", 100, undefined, 2)).todCharge).toBeNull();
  });
  it("marks a box total as agreed when the payment slip prints the same amount, not when it differs", () => {
    const boxes = (slip: string) => extractFields(TEMPLATES.TPCD, [
      line("Amount By Amount After Due", 100, [400, 470, 600, 670, 720]),
      line("Discount Date Date", 115, [400, 470, 600]),
      line("Rs.472,943.00 Rs. 483,099.00", 140, [400, 600, 640]),
      line(`Discount Date : 08.05.2025 Amt by Disc Dt.: ${slip}`, 900, [0, 80, 120, 140, 260, 320, 360, 420, 480]),
    ]).find((f) => f.key === "amountByDiscountDate")!;
    const same = boxes("Rs.472,943.00");
    expect(same.value).toBe(472943);
    expect(same).toMatchObject({ column: true, agreed: true });
    expect(boxes("Rs.472,934.00").agreed).toBeUndefined();
    // A zero, or a slip read too poorly to trust, confirms nothing.
    expect(boxes("Rs.0.00").agreed).toBeUndefined();
  });
  it("LT bill: OCR-damaged bill month and tariff, credits, PPCA as FAC, numbered ToD slots, billed units as kWh", () => {
    const v = tpcd(
      line("Regular BiI BlII Month: APR-2026 BIII Perlod: 01.04.2026to 30.04.2026", 100),
      line("Tari LT-COMMERCIAL0-20KW CategoryLT I(A)", 130),
      line("Bill No. 93129081113 Billed Units :1.226 Due Date 27.05.2025", 160),
      line("2 ToD-1 Rebate 0 to 6 hrs @Rs.0.8145-/Unit (cr) 29.32", 100, undefined, 2),
      line("4 ToD-4 17to 22 hrs @Rs.1.0860 /Unit 32.5", 130, undefined, 2),
      line("8 Power Purchase Cost Adjustment @ Rs. 0.600 85.80", 160, undefined, 2),
      line("2 Fixed Charges 90.00", 190, undefined, 2),
      line("20 Outstanding Amount (Pay immediately) (cr) 1,660.20", 220, undefined, 2),
    );
    expect(v).toMatchObject({ billingMonth: "2026-04", tariffCategory: "LT I(A)", kwh: 1226, kvah: null, todCharge: 3.18,
      fac: 85.8, fixedCharge: 90, arrears: -1660.2 });
  });
  it("Billed Units stays kVAh when the bill prints Total kVAh or is HT", () => {
    const v = tpcd(line("Bill No. 93129391447 Billed Units :143 Due Date 25.05.2026", 100),
      line("Total kVah: 143 Total kWh : 127", 200, undefined, 2));
    expect(v).toMatchObject({ kvah: 143, kwh: 127 });
    // An unread tariff keeps the billed units as kVAh.
    expect(tpcd(line("Bill No. 93129391447 Billed Units :143 Due Date 25.05.2026", 100))).toMatchObject({ kvah: 143, kwh: null });
  });
  it("joins the CA number printed in groups of four (\"1234 5678 9012\")", () => {
    expect(tpcd(line("Consumer Number (CA no.): 1234 5678 9012", 0, [0, 100, 200, 300, 400, 500, 600])).consumerNo).toBe("123456789012");
    expect(tpcd(line("Consumer No: 1234 5678 9012", 0, [0, 100, 200, 300, 400])).consumerNo).toBe("123456789012");
    expect(parseValue("id", "1234 56789012")).toBe("123456789012");
  });
  it("does not join digit groups that are not a 12-digit number, or far apart", () => {
    // Not joined into "12345678" / "123456789012"; the 4-digit group left over is no consumer number either.
    expect(tpcd(line("Consumer No: 1234 5678", 0, [0, 100, 200, 300])).consumerNo).toBeNull();
    expect(tpcd(line("Consumer No: 1234 5678 9012", 0, [0, 100, 200, 600, 700])).consumerNo).toBeNull();
  });
  it("drops a rupee sign PaddleOCR read as a letter glued to the amount", () => {
    for (const raw of ["?1,234.00", "T1,234.00", "Z1,234.00", "z1234.00", "<1,234.00", "S1,234.00", "₹1,234.00"]) {
      expect(parseValue("number", raw)).toBe(1234);
    }
    // only in front of an amount with paise: plain numbers and ids are untouched
    expect(parseValue("number", "S1234")).toBeNull();
    expect(parseValue("number", "1,234.00")).toBe(1234);
  });
  it("a rupee sign read as a leading 2/7 is dropped when the bill prints the shorter amount elsewhere", () => {
    const f = { key: "netPayable" as const, labelFound: true, raw: "21,234.00", value: 21234, confidence: 95, page: 1,
      bbox: { x: 300, y: 0, w: 90, h: 30 } };
    const lines = [line("Net Payable 21,234.00", 0, [0, 100, 300]), line("Amount payable 1,234.00", 400)];
    expect(fixRupeeAsDigit(f, lines)).toMatchObject({ value: 1234, confidence: 79 });
    // the full amount printed elsewhere too: it is real, nothing changes
    expect(fixRupeeAsDigit(f, [...lines, line("Total 21,234.00", 800)]).value).toBe(21234);
    // nothing to compare with: nothing changes
    expect(fixRupeeAsDigit(f, [lines[0]]).value).toBe(21234);
  });
  it("rejects placeholder consumer numbers (all zeros, too few digits, one digit repeated)", () => {
    expect(isPlausibleConsumerNo("000090479661")).toBe(true);   // real MSEDCL number with leading zeros
    expect(isPlausibleConsumerNo("900000939253")).toBe(true);
    expect(isPlausibleConsumerNo("0000")).toBe(false);
    expect(isPlausibleConsumerNo("000000000000")).toBe(false);
    expect(isPlausibleConsumerNo("000000001234")).toBe(false);
    expect(isPlausibleConsumerNo("1111111111")).toBe(false);
    expect(tpcd(line("Consumer No: 000000000000", 0, [0, 100, 200])).consumerNo).toBeNull();
  });
  it("reads the label grid: bill no, units, tariff category (also \"Tari\"), meter no", () => {
    const v = tpcd(
      line("Bill No. :12345678901 Billed Units :12,345 Due Date :16.05.2025", 0),
      line("Metered Units :12,345 Discount Date: 08.05.2025 ,Tari Category : HT Public Services", 50),
      line("Meter No. :AB001234 Supply Zone : North", 100),
    );
    // The HT bill is billed in kVAh: "Billed Units" is kVAh (kWh is page 2's "Total kWh :").
    expect(v).toMatchObject({ billNo: "12345678901", kvah: 12345, dueDate: "2025-05-16", ppdDate: "2025-05-08",
      tariffCategory: "HT Public Services", meterNo: "AB001234" });
  });
  it("the history table's \"Total Billed / Units\" heading is not this bill's units", () => {
    const v = tpcd(line("Month Total Metered Total Billed Meter", 600, [100, 200, 300, 400, 500, 600]),
      line("Units Units", 640, [270, 420]), line("MAR 2025 11,111 11,111 92", 680, [100, 160, 270, 420, 560]));
    expect(v.kwh).toBeNull();
  });
  it("reads the stacked amount boxes (\"Current BillI / Amount\", \"Total Amount Before / Due Date*\")", () => {
    const v = tpcd(
      line("Current BillI Total Amount Before", 700, [200, 300, 1200, 1300, 1400]),
      line("Amount Due Date*", 740, [220, 1300, 1400]),
      line("Rs. 123,456.00 Rs.130,000.00*", 780, [200, 260, 1250]),
      line("Amount By Amount After Due", 880, [200, 320, 520, 620, 720]),
      line("Discount Date Date", 920, [200, 320, 620]),
      line("Rs.128,700.00 Rs. 131,300.00", 960, [200, 540, 600]),
    );
    expect(v).toMatchObject({ currentBillAmount: 123456, netPayable: 130000, amountByDiscountDate: 128700, amountAfterDueDate: 131300 });
  });
  it("places the scattered LT page 1 boxes by their arithmetic (current + other + past dues = total)", () => {
    // Bill 1224-style scan: captions and amounts spread over lines in no box order; the past dues amount comes first.
    const scattered = tpcd(
      line("Current Bill Net Other Charges Rs.22,041.00 Due Date*", 700, [100, 200, 400, 500, 600, 900, 1300, 1400]),
      line("Amount Rs.141.00 Rs. 29,801.00*", 740, [100, 500, 1250, 1300]),
      line("Rs.7,619.00", 780, [100]),
      line("Amount After Due Security Deposit Security Rs.21,370.00 Deposit Due", 880, [500, 600, 700, 900, 1000, 1200, 1300, 1400, 1500]),
      line("Amount By Available", 900, [100, 200, 900]),
      line("Discount Date Date Rs. 290.00", 920, [100, 200, 500, 900, 950]),
      line("Rs.29,727.00 Rs.29,896.00", 960, [100, 500]),
      line("This bill for power supply cannot be treated or utilised as proof", 1000),
      line("Bill Amount :Rs.29,801.00", 1400),
    );
    expect(scattered).toMatchObject({ currentBillAmount: 7619, arrears: 22041, netPayable: 29801, amountByDiscountDate: 29727,
      amountAfterDueDate: 29896 });
    // Two-line box text with a comma read for the decimal point ("Rs.33,767,00") and stray "+"/"×" between boxes.
    const glued = tpcd(
      line("Current Bill Net Other Charges PastDues Total Amount Before", 700, [100, 200, 500, 600, 700, 900, 1300, 1400, 1500]),
      line("Amount Rs.231.00 + Rs. 22,182.00 Due Date*", 740, [100, 500, 800, 900, 950, 1300, 1400]),
      line("Rs. 11,464.00 Rs.33,877.00*", 780, [100, 150, 1300]),
      line("Rs.33,767,00 Rs. 34,020.00 Rs. 290.00", 960, [100, 500, 550, 900, 950]),
    );
    expect(glued).toMatchObject({ currentBillAmount: 11464, arrears: 22182, netPayable: 33877, amountByDiscountDate: 33767,
      amountAfterDueDate: 34020 });
  });
  it("a past dues credit balances the box equation; amounts that add up two ways are not used", () => {
    const credit = tpcd(
      line("Current Bill Net Other Charges Past Dues Total Amount Before", 700),
      line("Rs. 1,000.00 Rs. 50.00 Rs. 300.00 Rs. 750.00*", 740, [100, 150, 400, 450, 700, 750, 1000, 1050]),
    );
    expect(credit).toMatchObject({ currentBillAmount: 1000, arrears: -300, netPayable: 750 });
    const ambiguous = tpcd(
      line("Current Bill Net Other Charges Past Dues Total Amount Before", 700),
      line("Rs. 100.00 Rs. 100.00 Rs. 100.00 Rs. 300.00 Rs. 100.00", 740, [100, 150, 400, 450, 700, 750, 1000, 1050, 1200, 1250]),
    );
    expect(ambiguous).toMatchObject({ currentBillAmount: null, arrears: null, netPayable: null });
    // The box's whole-rupee past dues takes page 2's paise for the same amount.
    expect(tpcd(line("Current Bill Net Other Charges Past Dues Total Amount Before", 700),
      line("Rs.377.00 Rs.-51.00 Rs.-1,660.00 Rs.-1,334.00*", 740, [100, 400, 700, 1000]),
      line("15 Outstanding Amount (Pay immediately) (cr) 1,660.20", 300, undefined, 2)))
      .toMatchObject({ currentBillAmount: 377, arrears: -1660.2, netPayable: -1334 });
    // A "Current Bill" line without the box captions (page 2) starts no equation.
    expect(tpcd(line("Current Bill", 700, undefined, 2),
      line("Rs. 1,000.00 Rs. 50.00 Rs. 300.00 Rs. 1,350.00", 740, [100, 150, 400, 450, 700, 750, 1000, 1050], 2)).netPayable).toBeNull();
    // An exact sum wins over one off by the rupee tolerance.
    expect(tpcd(line("Current Bill Net Other Charges Past Dues Total Amount Before", 700),
      line("Rs. 1,000.00 Rs. 1.00 Rs. 300.00 Rs. 1,301.00", 740, [100, 150, 400, 450, 700, 750, 1000, 1050])))
      .toMatchObject({ currentBillAmount: 1000, arrears: 300, netPayable: 1301 });
  });
  it("reads the payment slip rows", () => {
    const v = tpcd(
      line("Bill No. :12345678901 Bill Date :01.05.2025 Bill Amount : Rs.130,000.00", 0),
      line("Cheque No. Discount Date : 08.05.2025 Amt by Disc Dt.: Rs.128,700.00", 50),
      line("Cheque Date: Due Date :16.05.2025 Amt After Due Dt. : Rs.131,300.00", 100),
    );
    expect(v).toMatchObject({ netPayable: 130000, amountByDiscountDate: 128700, amountAfterDueDate: 131300, ppdDate: "2025-05-08" });
  });
  it("\"Net Bill Amount\" (after the discount) is not the bill amount", () => {
    expect(tpcd(line("Net Bill Amount : Rs.128,700.00")).netPayable).toBeNull();
  });
  it("reads the discount row of the bill details table", () => {
    expect(tpcd(line("28 Discount (if paid on / before 08.05.2025) (cr) 1,300.00")).ppdDiscount).toBe(1300);
  });
  it("a footnote mark glued to an amount is not part of it", () => {
    expect(parseValue("number", "Rs.130,000.00*")).toBe(130000);
  });
});

describe("BEST: rounded payable and the arrears payment note (live re-read, 2 Dec 2026)", () => {
  const best = (...ls: OcrLine[]) => toBillValues(extractFields(TEMPLATES.BEST, ls));
  it("takes the rounded total where the label landed on the exact (A+B+C) total and the bill prints the rounded one", () => {
    const v = best(
      line("देयकाची एकूण रक्कम(अ + ब + क) 3448.39", 0, undefined, 2),
      line("देयकाची एकृण रक्कम (पू्ण रुपयात) 3440.00", 40, undefined, 2),
    );
    expect(v.netPayable).toBe(3440);
  });
  it("keeps the exact total when the rounded amount is not printed, and a whole-tens total as read", () => {
    expect(best(line("देयकाची एकूण रक्कम(अ + ब + क) 3448.39", 0)).netPayable).toBe(3448.39);
    expect(best(line("देयकाची एकूण रक्कम 2190.00", 0), line("चालू 2195.00", 40)).netPayable).toBe(2190);
  });
  it("does not take a security deposit that equals the rounded total", () => {
    expect(best(line("देयकाची एकूण रक्कम(अ + ब + क) 3448.39", 0), line("अनामत रक्कम जमा: 3440.00 प्रभाग GN", 40)).netPayable).toBe(3448.39);
  });
  it("takes the rounded total from the payment-slip row under its heading", () => {
    expect(best(line("देयकाची एकूण रक्कम(अ + ब + क) 2195.00", 0), line("विभाग/ प्रभाग/ चक्र. ग्राहक क्र. देयकाची रक्कम र", 40),
      line("NORTH/GN/18 908-302-160*6 09/04/2026 2190.00", 80)).netPayable).toBe(2190);
  });
  it("the payment note gives neither the arrears nor a charge row's value; Net Arrears (C) does", () => {
    const v = best(
      line("if you have paid arrears of Rs.1 1680.69 please bring the paid bill and pay Rs. 1354.32 327565", 0),
      line("इंधन समायोजन आकार If you have paid arrs Rs. 667.01 ,please bring the paid bill and pay Rs. 620.00", 40, undefined, 2),
      line("निव्वळ बाकी (क) 1680.69", 80, undefined, 2),
    );
    expect(v.arrears).toBe(1680.69);
    // OCR glues the "(क)" to the word: "निव्वळ बाकी(क) 477.05".
    expect(best(line("निव्वळ बाकी(क) 477.05", 0)).arrears).toBe(477.05);
    expect(v.fac).not.toBe(667.01);
    expect(v.fac).not.toBe(620);
  });
});

describe("consumer name", () => {
  const name = (code: keyof typeof TEMPLATES, ...ls: OcrLine[]) => toBillValues(extractFields(TEMPLATES[code], ls)).consumerName;

  it("reads a row that starts with a name label, without the consumer number printed after it", () => {
    expect(name("MSEDCL", line("Name: Dahisar Water Pumping Station, Mumbai 170045001234"))).toBe("Dahisar Water Pumping Station, Mumbai");
    expect(name("TPCD", line("Consumer: K/West Ward Office, Andheri (W), Mumbai"))).toBe("K/West Ward Office, Andheri (W), Mumbai");
    expect(name("AEML", line("Supply to: Municipal Dispensary, Marol, Mumbai"))).toBe("Municipal Dispensary, Marol, Mumbai");
    expect(name("BEST", line("ग्राहकाचे नाव : महानगरपालिका शाळा"))).toBe("महानगरपालिका शाळा");
    expect(name("AEML", line("Consumer Name : ABC Traders"))).toBe("ABC Traders");
  });

  it("tolerates OCR's 'rn' for 'm' in the label", () => {
    expect(name("MSEDCL", line("Narne: Malad Hill Reservoir"))).toBe("Malad Hill Reservoir");
    expect(name("AEML", line("Consurner Name ABC Traders"))).toBe("ABC Traders");
  });

  it("stops at a column gap: the next cell on the row is another field", () => {
    expect(name("MSEDCL", line("Name: Ward Office Bill Date 24-09-2026", 0, [0, 100, 200, 900, 1000, 1100]))).toBe("Ward Office");
  });

  it("does not take other 'name' rows or values without letters", () => {
    expect(name("MSEDCL", line("Father's Name: Ramesh"))).toBeNull();
    expect(name("MSEDCL", line("Name of Sub-division: Malad"))).toBeNull();
    expect(name("MSEDCL", line("Consumer No: 170045001234"))).toBeNull();
    expect(name("MSEDCL", line("Name: 170045001234"))).toBeNull();
    expect(cleanConsumerName(" : ABC Traders, ")).toBe("ABC Traders");
    expect(cleanConsumerName("12")).toBeNull();
  });
});

describe("consumer number on scans", () => {
  const cn = (code: keyof typeof TEMPLATES, ...ls: OcrLine[]) => {
    const fs = extractFields(TEMPLATES[code], ls);
    return { value: toBillValues(fs).consumerNo, f: fs.find((f) => f.key === "consumerNo")! };
  };

  it("gives back digits OCR read as letters, for review", () => {
    expect(repairConsumerNo("1O200045I231")).toBe("102000451231");
    expect(repairConsumerNo("102000451231")).toBeNull();
    expect(repairConsumerNo("ABCDEF12")).toBeNull();
    const r = cn("AEML", line("Account No: 1O200045I231"));
    expect(r.value).toBe("102000451231");
    expect(r.f.confidence).toBeLessThan(80);
  });

  it("reads the label with 0 for o", () => {
    expect(cn("BEST", line("Consumer N0: 200145678")).value).toBe("200145678");
  });

  it("joins a number printed in digit groups", () => {
    expect(cn("BEST", line("Consumer No: 200 145 678", 0, [0, 100, 200, 300, 395, 490])).value).toBe("200145678");
  });

  it("without a readable label: a number of the right length printed twice, or after an account word, at most grade B", () => {
    const r = cn("MSEDCL", line("Cxnsxmxr 170045001234", 0), line("Pay slip 170045001234", 100));
    expect(r.value).toBe("170045001234");
    expect(r.f.confidence).toBeLessThanOrEqual(60);
    expect(cn("MSEDCL", line("Total units 170045001234", 0)).value).toBeNull();
  });
});
