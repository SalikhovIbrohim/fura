import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";

/**
 * A small writer of .xlsx files, on Node's own modules and nothing else: the reports are plain tables, and a table
 * needs a few hundred lines, not a library. What it writes is what Excel, LibreOffice, Google Sheets and openpyxl
 * read without a repair:
 *
 *   * one sheet per table: a title in the first row (merged across the columns), the headers in the second, the rows,
 *     and a row of totals when the table has one; the two top rows are frozen and every column has a width;
 *   * money is a number, never a text and never a float of JavaScript: the digits of the decimal string go into the
 *     file as they are ("123456" with two decimals is 1234.56), with a number format of that many decimals. A number
 *     of more than 15 significant digits is beyond what a spreadsheet keeps exactly, and is written as text;
 *   * a day is a date of the spreadsheet (a serial number with a date format), not a text;
 *   * text is an inline string, so it is text whatever it begins with: a name like "=1+1", "+7 ...", "-x" or "@x" is
 *     never a formula. Characters XML cannot carry are dropped, and the escape of Excel itself (`_x000D_`) is defused.
 *
 *   xlsx(sheets, at) -> Promise<Buffer>   the file; `at` is the moment the parts of the archive are dated with
 *
 * The file is a ZIP archive (deflate, CRC-32) of a handful of XML parts: see ECMA-376, part 1.
 *
 * The server does other things while a file is made: the rows of a sheet are written a batch at a time (ROWS_PER_TURN),
 * with a turn of the event loop between two batches, and the packing is done by zlib off the main thread. A sheet of
 * a hundred thousand rows, written in one go, held every other request of the server for most of a second.
 */

/** A cell: nothing, a text, an amount of money (minor units as a decimal string, with the decimals of its currency), a whole number, or a day (YYYY-MM-DD). */
export type Cell = null | { text: string } | { amount: string; decimals: number } | { integer: number } | { day: string };

export type Row = { cells: readonly Cell[]; /** A row that sums others: drawn bold. */ bold?: boolean };

export type Sheet = {
  /** The name on the tab: cut to what a spreadsheet takes (31 characters, none of `[]:*?/\`). */
  name: string;
  /** The first row: what the table is, of whom, for which days, and when it was made. */
  title: string;
  columns: ReadonlyArray<{ header: string; /** In characters of the default font. */ width: number }>;
  rows: readonly Row[];
  /** The last row, bold; null when the table has none. */
  totals: readonly Cell[] | null;
};

/** How many rows of a sheet are written before the event loop gets a turn. */
export const ROWS_PER_TURN = 1_000;
/** The most rows a sheet of a spreadsheet holds. */
export const SHEET_ROWS_MAX = 1_048_576;

/** The longest text a cell holds. */
const TEXT_MAX = 32_767;
/** The most significant digits a spreadsheet keeps of a number. */
const DIGITS_MAX = 15;
/** The most decimals of a currency (the table `currencies` allows none beyond four). */
const DECIMALS_MAX = 4;

// The styles, by their place in `cellXfs` of styles.xml. An amount of N decimals is AMOUNT + 2 * N, bold one more.
const STYLE = { plain: 0, bold: 1, text: 2, textBold: 3, day: 4, dayBold: 5, integer: 6, integerBold: 7, amount: 8 } as const;
const DAY_FORMAT_ID = 164;
const AMOUNT_FORMAT_ID = 165;

const amountFormat = (decimals: number): string => (decimals === 0 ? "#,##0" : `#,##0.${"0".repeat(decimals)}`);

/**
 * A text as XML carries it: without the characters XML 1.0 forbids (the control characters other than the tab and
 * the line feed, lone surrogates, U+FFFE and U+FFFF; a carriage return goes too, a line ends with a line feed), cut
 * to the length a cell takes, the markup escaped. `_xHHHH_` is how Excel writes a character by its code, so a text
 * that holds those very characters gets its underscore escaped and stays what it was.
 */
export function xmlText(value: string): string {
  let clean = "";
  for (const character of value.replace(/\r\n?/g, "\n")) {
    const code = character.codePointAt(0)!;
    const allowed = code === 0x9 || code === 0xa || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || code >= 0x10000;
    if (allowed) clean += character;
  }
  if (clean.length > TEXT_MAX) {
    clean = clean.slice(0, TEXT_MAX);
    // Not half of a pair.
    if (/[\ud800-\udbff]$/.test(clean)) clean = clean.slice(0, -1);
  }
  return clean
    .replace(/_(?=x[0-9a-fA-F]{4}_)/g, "_x005F_")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const xmlAttribute = (value: string): string => xmlText(value).replace(/"/g, "&quot;").replace(/\t/g, " ").replace(/\n/g, " ");

/** The name of a sheet as a spreadsheet takes it. */
export function sheetName(name: string, taken: ReadonlySet<string> = new Set()): string {
  const clean = name
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/[[\]:*?/\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "");
  const base = [...(clean === "" ? "Sheet" : clean)].slice(0, 31).join("");
  let candidate = base;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) {
    const suffix = ` ${n}`;
    candidate = [...base].slice(0, 31 - suffix.length).join("") + suffix;
  }
  return candidate;
}

/** "A", "B", ... "Z", "AA": the letters of a column, counted from zero. */
export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/**
 * Minor units as the number a spreadsheet reads: "123456" with two decimals is "1234.56", "-5" is "-0.05". The digits
 * are moved, nothing is computed. Null when the text is no whole number.
 */
export function decimalOf(minor: string, decimals: number): string | null {
  const match = /^(-?)0*([0-9]+)$/.exec(minor);
  if (!match || !Number.isInteger(decimals) || decimals < 0 || decimals > DECIMALS_MAX) return null;
  const digits = match[2]!.padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals === 0 ? "" : `.${digits.slice(digits.length - decimals)}`;
  const zero = /^0*$/.test(digits);
  return `${match[1] === "-" && !zero ? "-" : ""}${whole}${fraction}`;
}

/** How many significant digits a decimal number has: what decides whether a spreadsheet keeps it exactly. */
const significantDigits = (decimal: string): number => decimal.replace(/^-/, "").replace(".", "").replace(/^0+/, "").length;

/** The serial number of a day: the days since the 30th of December 1899, as spreadsheets count them. Null when it is no day. */
export function daySerial(day: string): number | null {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(day);
  if (!match) return null;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const at = new Date(Date.UTC(year, month - 1, date));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== date || year < 1900) return null;
  return Math.round(at.getTime() / 86_400_000) + 25_569;
}

const textCell = (ref: string, text: string, style: number): string => `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlText(text)}</t></is></c>`;

function cellXml(cell: Cell, ref: string, bold: boolean): string {
  if (cell === null) return "";
  if ("text" in cell) return textCell(ref, cell.text, bold ? STYLE.textBold : STYLE.text);
  if ("integer" in cell) {
    return Number.isSafeInteger(cell.integer) ? `<c r="${ref}" s="${bold ? STYLE.integerBold : STYLE.integer}"><v>${cell.integer}</v></c>` : textCell(ref, String(cell.integer), bold ? STYLE.textBold : STYLE.text);
  }
  if ("day" in cell) {
    const serial = daySerial(cell.day);
    // What is no day stays the text it came as: nothing is guessed.
    return serial === null ? textCell(ref, cell.day, bold ? STYLE.textBold : STYLE.text) : `<c r="${ref}" s="${bold ? STYLE.dayBold : STYLE.day}"><v>${serial}</v></c>`;
  }
  const decimal = decimalOf(cell.amount, cell.decimals);
  if (decimal === null) return textCell(ref, cell.amount, bold ? STYLE.textBold : STYLE.text);
  // Beyond 15 digits a spreadsheet would round it: the exact digits go in as text.
  if (significantDigits(decimal) > DIGITS_MAX) return textCell(ref, decimal, bold ? STYLE.textBold : STYLE.text);
  return `<c r="${ref}" s="${STYLE.amount + 2 * cell.decimals + (bold ? 1 : 0)}"><v>${decimal}</v></c>`;
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";

/** A turn of the event loop: what waits there (other requests) runs before the next batch of rows. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A sheet as its XML part, in UTF-8. Written a batch of rows at a time: see the top of this file. */
async function sheetXml(sheet: Sheet, first: boolean, pause: () => Promise<void>): Promise<Buffer> {
  const width = Math.max(sheet.columns.length, 1);
  const lastColumn = columnName(width - 1);
  const lines: ReadonlyArray<{ cells: readonly Cell[]; bold: boolean }> = [...sheet.rows.map((line) => ({ cells: line.cells, bold: line.bold === true })), ...(sheet.totals === null ? [] : [{ cells: sheet.totals, bold: true }])];
  // The title and the headers are the first two rows.
  const height = lines.length + 2;
  if (height > SHEET_ROWS_MAX) throw new RangeError(`a sheet holds ${SHEET_ROWS_MAX} rows at most, not ${height}`);
  const columns = sheet.columns.map((column, index) => `<col min="${index + 1}" max="${index + 1}" width="${Math.min(Math.max(Math.round(column.width), 4), 80)}" customWidth="1"/>`).join("");
  const chunks: Buffer[] = [
    Buffer.from(
      `${XML}<worksheet xmlns="${MAIN}">` +
        `<dimension ref="A1:${lastColumn}${height}"/>` +
        `<sheetViews><sheetView workbookViewId="0"${first ? ' tabSelected="1"' : ""}><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A3" sqref="A3"/></sheetView></sheetViews>` +
        `<sheetFormatPr defaultRowHeight="15"/>` +
        (columns === "" ? "" : `<cols>${columns}</cols>`) +
        `<sheetData>` +
        `<row r="1"><c r="A1" s="${STYLE.bold}" t="inlineStr"><is><t xml:space="preserve">${xmlText(sheet.title)}</t></is></c></row>` +
        `<row r="2">${sheet.columns.map((column, index) => `<c r="${columnName(index)}2" s="${STYLE.bold}" t="inlineStr"><is><t xml:space="preserve">${xmlText(column.header)}</t></is></c>`).join("")}</row>`,
      "utf8",
    ),
  ];
  const letters = Array.from({ length: width }, (_unused, index) => columnName(index));
  for (let start = 0; start < lines.length; start += ROWS_PER_TURN) {
    if (start > 0) await pause();
    let batch = "";
    const end = Math.min(start + ROWS_PER_TURN, lines.length);
    for (let index = start; index < end; index += 1) {
      const line = lines[index]!;
      const number = index + 3;
      let cells = "";
      for (let column = 0; column < width && column < line.cells.length; column += 1) cells += cellXml(line.cells[column]!, `${letters[column]!}${number}`, line.bold);
      batch += `<row r="${number}">${cells}</row>`;
    }
    chunks.push(Buffer.from(batch, "utf8"));
  }
  chunks.push(Buffer.from(`</sheetData>` + (width > 1 ? `<mergeCells count="1"><mergeCell ref="A1:${lastColumn}1"/></mergeCells>` : "") + `</worksheet>`, "utf8"));
  return Buffer.concat(chunks);
}

function stylesXml(): string {
  const formats = [`<numFmt numFmtId="${DAY_FORMAT_ID}" formatCode="dd.mm.yyyy"/>`];
  for (let decimals = 0; decimals <= DECIMALS_MAX; decimals += 1) formats.push(`<numFmt numFmtId="${AMOUNT_FORMAT_ID + decimals}" formatCode="${amountFormat(decimals)}"/>`);
  const xf = (format: number, bold: boolean, alignment = ""): string =>
    `<xf numFmtId="${format}" fontId="${bold ? 1 : 0}" fillId="0" borderId="0" xfId="0"${format === 0 ? "" : ' applyNumberFormat="1"'}${bold ? ' applyFont="1"' : ""}${alignment === "" ? "/>" : ` applyAlignment="1">${alignment}</xf>`}`;
  // The order is that of STYLE. 49 is the built-in format "@": a cell of text stays text when a person retypes it.
  const xfs = [xf(0, false), xf(0, true), xf(49, false), xf(49, true), xf(DAY_FORMAT_ID, false), xf(DAY_FORMAT_ID, true), xf(1, false), xf(1, true)];
  for (let decimals = 0; decimals <= DECIMALS_MAX; decimals += 1) xfs.push(xf(AMOUNT_FORMAT_ID + decimals, false), xf(AMOUNT_FORMAT_ID + decimals, true));
  return (
    `${XML}<styleSheet xmlns="${MAIN}">` +
    `<numFmts count="${formats.length}">${formats.join("")}</numFmts>` +
    `<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The archive

type Part = { name: string; data: Buffer };

/** The date and the time of a file as ZIP writes them (the format of MS-DOS: two seconds apart, from 1980 on), by the clock of the world. */
function dosTime(at: Date): { time: number; date: number } {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

const deflate = promisify(deflateRaw);

/** A ZIP archive of the parts, each deflated: the local headers with the data, the central directory, and its end. */
export async function zip(parts: readonly Part[], at: Date): Promise<Buffer> {
  const { time, date } = dosTime(at);
  const chunks: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name, "utf8");
    // The level zlib has by default: on a sheet of 85 000 rows the tightest level (9) takes three times as long for a
    // file a tenth smaller. Packed by zlib's own threads: the server answers other requests meanwhile.
    const packed = await deflate(part.data, { level: 6 });
    const checksum = crc32(part.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // the version needed: 2.0, deflate
    local.writeUInt16LE(0x0800, 6); // the names are UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(part.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by
    central.writeUInt16LE(20, 6); // needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(part.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    chunks.push(local, name, packed);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directorySize = directory.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...directory, end]);
}

/** See the top of this file. `pause` is what is waited for between two batches of rows: a turn of the event loop. */
export async function xlsx(sheets: readonly Sheet[], at: Date, pause: () => Promise<void> = turn): Promise<Buffer> {
  if (sheets.length === 0) throw new Error("a workbook has at least one sheet");
  const names = new Set<string>();
  const tabs = sheets.map((sheet) => {
    const name = sheetName(sheet.name, names);
    names.add(name.toLowerCase());
    return name;
  });
  const part = (name: string, text: string): Part => ({ name, data: Buffer.from(text, "utf8") });
  const written: Part[] = [];
  for (const [index, sheet] of sheets.entries()) written.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: await sheetXml(sheet, index === 0, pause) });
  const parts: Part[] = [
    part(
      "[Content_Types].xml",
      `${XML}<Types xmlns="${PACKAGE}/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        sheets.map((_sheet, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
        `</Types>`,
    ),
    part("_rels/.rels", `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELATIONSHIPS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    part(
      "xl/workbook.xml",
      `${XML}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}"><bookViews><workbookView/></bookViews><sheets>` +
        tabs.map((name, index) => `<sheet name="${xmlAttribute(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("") +
        `</sheets></workbook>`,
    ),
    part(
      "xl/_rels/workbook.xml.rels",
      `${XML}<Relationships xmlns="${PACKAGE}/relationships">` +
        sheets.map((_sheet, index) => `<Relationship Id="rId${index + 1}" Type="${RELATIONSHIPS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("") +
        `<Relationship Id="rId${sheets.length + 1}" Type="${RELATIONSHIPS}/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    ),
    part("xl/styles.xml", stylesXml()),
    ...written,
  ];
  return zip(parts, at);
}
