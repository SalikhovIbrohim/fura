import { beforeAll, describe, expect, it } from "vitest";
import { ROWS_PER_TURN, columnName, daySerial, decimalOf, sheetName, xlsx, xmlText, type Sheet } from "../src/xlsx.js";
import { hasLibreOffice, hasOpenpyxl, libreOfficeCsv, openpyxlRead, parseXml, readXlsx, unzip, type ReadCell } from "./helpers/xlsx.js";

/**
 * The writer of .xlsx files (src/xlsx.ts), read back three ways: by the reader of the tests (always), by openpyxl and
 * by LibreOffice (where they are installed). What matters most here is what a spreadsheet must never do with the
 * data of the books: read a name as a formula, round an amount, or refuse to open the file.
 */

const AT = new Date("2026-11-26T07:00:00Z");
const s = (v: string, b = false): ReadCell => ({ t: "s", v, b });
const n = (v: string, b = false): ReadCell => ({ t: "n", v, b });
const d = (v: string, b = false): ReadCell => ({ t: "d", v, b });

/** Names a person might type, and a spreadsheet might take for something else. */
const TRICKY = ["=1+1", "+79001234567", "-5", "@SUM(A1)", "=cmd|' /C calc'!A0", "\t=2*2", "a < b & c > d \"e\" 'f'", "Ўзбекистон oʻzbek 🚚", "line one\nline two", "tab\there"];

const tricky: Sheet = {
  name: "Tricky: [names] */?\\",
  title: "ООО «Сафар» · =title · <b>&amp;",
  columns: [
    { header: "=header", width: 30 },
    { header: "Сумма", width: 18 },
    { header: "Дата", width: 12 },
    { header: "N", width: 6 },
  ],
  rows: [
    ...TRICKY.map((text, index) => ({ cells: [{ text }, { amount: String(index * 1234567 - 5), decimals: 2 }, { day: `2026-11-${String(index + 1).padStart(2, "0")}` }, { integer: index }] })),
    // Control characters are dropped, a carriage return too; Excel's own escape stays the text it was typed as.
    { cells: [{ text: "a\u0000b\u0001c\u001fd\u000be\r\nf\rg" }, { amount: "0", decimals: 2 }, { day: "2024-02-29" }, { integer: -7 }] },
    { cells: [{ text: "literal _x000D_ and _x0041_ stay" }, { amount: "-0", decimals: 2 }, { day: "1999-12-31" }, null] },
    { cells: [{ text: "lone \ud800 surrogate, ￾ and ￿" }, null, null, null] },
    // The decimals of a currency: none, three, four.
    { cells: [{ text: "decimals" }, { amount: "1234567", decimals: 0 }, null, null] },
    { cells: [{ text: "decimals" }, { amount: "1234567", decimals: 3 }, null, null] },
    { cells: [{ text: "decimals" }, { amount: "-1234567", decimals: 4 }, null, null] },
    // Fifteen significant digits are a number; sixteen would be rounded by a spreadsheet, so they are text.
    { cells: [{ text: "15 digits" }, { amount: "999999999999999", decimals: 2 }, null, null] },
    { cells: [{ text: "16 digits" }, { amount: "1000000000000001", decimals: 2 }, null, null] },
    { cells: [{ text: "18 digits" }, { amount: "-123456789012345678", decimals: 2 }, null, null] },
    // What is no amount, no day and no safe integer is written as the text it came as, never guessed.
    { cells: [{ text: "not what it says" }, { amount: "12.5", decimals: 2 }, { day: "2026-02-30" }, { integer: 2 ** 60 }] },
    { cells: [{ text: "x".repeat(40_000) }, null, null, null], bold: true },
  ],
  totals: [{ text: "Итого" }, { amount: "12345", decimals: 2 }, null, null],
};

const second: Sheet = { name: "tricky: [names] */?\\", title: "Second", columns: [{ header: "Only", width: 500 }], rows: [], totals: null };

const EXPECTED: ReadCell[][] = [
  [s("ООО «Сафар» · =title · <b>&amp;", true), null, null, null],
  [s("=header", true), s("Сумма", true), s("Дата", true), s("N", true)],
  [s("=1+1"), n("-0.05"), d("2026-11-01"), n("0")],
  [s("+79001234567"), n("12345.62"), d("2026-11-02"), n("1")],
  [s("-5"), n("24691.29"), d("2026-11-03"), n("2")],
  [s("@SUM(A1)"), n("37036.96"), d("2026-11-04"), n("3")],
  [s("=cmd|' /C calc'!A0"), n("49382.63"), d("2026-11-05"), n("4")],
  [s("\t=2*2"), n("61728.30"), d("2026-11-06"), n("5")],
  [s("a < b & c > d \"e\" 'f'"), n("74073.97"), d("2026-11-07"), n("6")],
  [s("Ўзбекистон oʻzbek 🚚"), n("86419.64"), d("2026-11-08"), n("7")],
  [s("line one\nline two"), n("98765.31"), d("2026-11-09"), n("8")],
  [s("tab\there"), n("111110.98"), d("2026-11-10"), n("9")],
  [s("abcde\nf\ng"), n("0.00"), d("2024-02-29"), n("-7")],
  [s("literal _x000D_ and _x0041_ stay"), n("0.00"), d("1999-12-31"), null],
  [s("lone  surrogate,  and "), null, null, null],
  [s("decimals"), n("1234567"), null, null],
  [s("decimals"), n("1234.567"), null, null],
  [s("decimals"), n("-123.4567"), null, null],
  [s("15 digits"), n("9999999999999.99"), null, null],
  [s("16 digits"), s("10000000000000.01"), null, null],
  [s("18 digits"), s("-1234567890123456.78"), null, null],
  [s("not what it says"), s("12.5"), s("2026-02-30"), s(String(2 ** 60))],
  [s("x".repeat(32_767), true), null, null, null],
  [s("Итого", true), n("123.45", true), null, null],
];

describe("the writer of .xlsx files", () => {
  let file: Buffer;

  beforeAll(async () => {
    file = await xlsx([tricky, second], AT);
  });

  it("moves the digits of an amount and computes nothing", () => {
    expect(decimalOf("123456", 2)).toBe("1234.56");
    expect(decimalOf("-5", 2)).toBe("-0.05");
    expect(decimalOf("5", 0)).toBe("5");
    expect(decimalOf("-0", 2)).toBe("0.00");
    expect(decimalOf("000123", 2)).toBe("1.23");
    expect(decimalOf("9007199254740993", 2)).toBe("90071992547409.93");
    expect(decimalOf("-123456789012345678901234567890", 4)).toBe("-12345678901234567890123456.7890");
    for (const bad of ["", "1.5", "1e3", "abc", "--1", " 1"]) expect(decimalOf(bad, 2), bad).toBeNull();
    expect(decimalOf("1", 5)).toBeNull();
    expect(decimalOf("1", -1)).toBeNull();
  });

  it("counts days the way spreadsheets do, and knows what is no day", () => {
    expect(daySerial("1900-03-01")).toBe(61);
    expect(daySerial("2026-11-26")).toBe(46352);
    expect(daySerial("2024-02-29")).toBe(45351);
    for (const bad of ["2026-02-30", "2026-13-01", "26.11.2026", "1899-12-31", ""]) expect(daySerial(bad), bad).toBeNull();
  });

  it("names columns and sheets as a spreadsheet takes them", () => {
    expect([0, 25, 26, 27, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AB", "ZZ", "AAA"]);
    expect(sheetName("Прибыль по фурам")).toBe("Прибыль по фурам");
    expect(sheetName("a[b]c:d*e?f/g\\h")).toBe("a b c d e f g h");
    expect(sheetName("'quoted'")).toBe("quoted");
    expect(sheetName("")).toBe("Sheet");
    expect(sheetName("x".repeat(40))).toBe("x".repeat(31));
    expect(sheetName("Report", new Set(["report"]))).toBe("Report 2");
    expect(sheetName("y".repeat(31), new Set(["y".repeat(31)]))).toBe(`${"y".repeat(29)} 2`);
  });

  it("escapes what XML reads as markup and drops what XML cannot carry", () => {
    expect(xmlText("a<b>&\"'")).toBe("a&lt;b&gt;&amp;\"'");
    expect(xmlText("a\u0000\u0008\u000b\u000c\u000e\u001f￾￿b")).toBe("ab");
    expect(xmlText("a\r\nb\rc\td")).toBe("a\nb\nc\td");
    expect(xmlText("_x000D_")).toBe("_x005F_x000D_");
    expect(xmlText("🚚 \ud800 \udc00")).toBe("🚚  ");
    // Cut to what a cell holds, never through the middle of a pair.
    expect(xmlText(`${"x".repeat(32_766)}🚚`)).toBe("x".repeat(32_766));
  });

  it("is an archive of well-formed parts with good checksums", async () => {
    const parts = unzip(file);
    expect([...parts.keys()]).toEqual(["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
    for (const [name, data] of parts) expect(() => parseXml(data.toString("utf8")), name).not.toThrow();
    // A byte off anywhere in a part is found by its checksum.
    const broken = Buffer.from(file);
    broken[60] = broken[60]! ^ 0xff;
    expect(() => unzip(broken)).toThrow();
    await expect(xlsx([], AT)).rejects.toThrow();
  });

  it("lets the server do other things while a long sheet is written, and writes it whole", async () => {
    // Twenty batches of rows and one more row: the loop turns between every two batches, so what waits in it (the
    // requests of everybody else) is served while the file is made. Written in one go, a sheet of a hundred thousand
    // rows held the server for most of a second.
    const count = ROWS_PER_TURN * 20 + 1;
    const long: Sheet = {
      name: "Long",
      title: "A long sheet",
      columns: [{ header: "N", width: 8 }, { header: "Name", width: 20 }, { header: "Amount", width: 14 }, { header: "Day", width: 12 }],
      rows: Array.from({ length: count }, (_unused, index) => ({ cells: [{ integer: index + 1 }, { text: `=row ${index + 1}` }, { amount: String(index * 7 + 1), decimals: 2 }, { day: "2026-11-26" }] })),
      totals: [{ text: "Total" }, null, { amount: "12345", decimals: 2 }, null],
    };
    let pauses = 0;
    let between = 0;
    const made = await xlsx([long], AT, async () => {
      pauses += 1;
      // A real turn of the loop: a timer that was due runs here, before the next batch is written.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      between += 1;
    });
    // 20 001 rows and the totals are twenty-one batches: a pause between every two, each waited for to its end.
    expect([pauses, between]).toEqual([20, 20]);
    // A sheet that fits one batch is written without a pause.
    let short = 0;
    await xlsx([tricky, second], AT, async () => {
      short += 1;
    });
    expect(short).toBe(0);

    const sheet = readXlsx(made).sheets[0]!;
    expect(sheet.rows).toHaveLength(count + 3);
    expect(sheet.rows[2]).toEqual([n("1"), s("=row 1"), n("0.01"), d("2026-11-26")]);
    // The rows on both sides of the seam between two batches, and the last one.
    for (const index of [ROWS_PER_TURN - 1, ROWS_PER_TURN, ROWS_PER_TURN * 20]) {
      expect(sheet.rows[index + 2], `row ${index + 1}`).toEqual([n(String(index + 1)), s(`=row ${index + 1}`), n(decimalOf(String(index * 7 + 1), 2)!), d("2026-11-26")]);
    }
    expect(sheet.rows[count + 2]).toEqual([s("Total", true), null, n("123.45", true), null]);
  });

  it("holds exactly what was written: texts as texts, amounts as numbers, days as dates", () => {
    const book = readXlsx(file);
    expect(book.sheets.map((sheet) => sheet.name)).toEqual(["Tricky names", "tricky names 2"]);
    const [first, other] = book.sheets as [(typeof book.sheets)[number], (typeof book.sheets)[number]];
    expect(first.rows).toEqual(EXPECTED);
    // The two top rows stay in sight, every column has its width, the title runs across the columns.
    expect(first.frozen).toBe("A3");
    expect(first.widths).toEqual([30, 18, 12, 6]);
    expect(first.merged).toEqual(["A1:D1"]);
    expect(other.rows).toEqual([[s("Second", true)], [s("Only", true)]]);
    expect(other.widths).toEqual([80]);
    expect(other.merged).toEqual([]);
  });

  it.skipIf(!hasOpenpyxl)("is read by openpyxl cell for cell", async () => {
    const book = await openpyxlRead(file);
    expect(book.sheets.map((sheet) => sheet.name)).toEqual(["Tricky names", "tricky names 2"]);
    // Excel and LibreOffice read `_x005F_` as the underscore it stands for; openpyxl hands the escape over as it is
    // written. So the one cell that holds Excel's own escape is, to openpyxl, the escaped text.
    const literal = (cell: ReadCell): ReadCell => (cell !== null && cell.t === "s" ? { ...cell, v: cell.v.replace(/_(?=x[0-9a-fA-F]{4}_)/g, "_x005F_") } : cell);
    expect(book.sheets[0]!.rows).toEqual(EXPECTED.map((row) => row.map(literal)));
    expect(book.sheets[0]!.frozen).toBe("A3");
    expect(book.sheets[0]!.widths).toEqual([30, 18, 12, 6]);
    expect(book.sheets[0]!.merged).toEqual(["A1:D1"]);
    expect(book.sheets[1]!.rows).toEqual([[s("Second", true)], [s("Only", true)]]);
  });

  it.skipIf(!hasLibreOffice)("is opened by LibreOffice, which reads a name that looks like a formula as the name it is", { timeout: 300_000 }, async () => {
    const { tricky: csv } = await libreOfficeCsv({ tricky: file });
    const lines = csv!.split("\n");
    // A text is written in quotes, a number bare (in quotes when its format puts a comma in it), a date as a date.
    expect(lines[1]).toBe('"=header","Сумма","Дата","N"');
    expect(lines[2]).toBe('"=1+1",-0.05,01.11.2026,0');
    expect(lines[3]).toBe('"+79001234567","12,345.62",02.11.2026,1');
    expect(lines[4]).toBe('"-5","24,691.29",03.11.2026,2');
    expect(lines[5]).toBe('"@SUM(A1)","37,036.96",04.11.2026,3');
    expect(lines[6]).toBe('"=cmd|\' /C calc\'!A0","49,382.63",05.11.2026,4');
    // (LibreOffice shows a number of fifteen digits rounded to fourteen; what the file holds is what openpyxl read above.)
    expect(csv).toContain('"decimals","1,234.567"');
    expect(csv).toContain('"16 digits","10000000000000.01"');
    expect(csv).toContain('"literal _x000D_ and _x0041_ stay",0.00,31.12.1999');
    expect(csv).toContain('"Итого",123.45');
  });
});
