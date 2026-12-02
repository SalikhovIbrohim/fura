import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { crc32, inflateRawSync } from "node:zlib";

/**
 * Readers of .xlsx files for the tests, each apart from the writer (src/xlsx.ts):
 *
 *   readXlsx(buffer)       this file's own: the archive is taken apart by its central directory (every checksum
 *                          counted again), every part is parsed by a strict little XML parser, the cells are read;
 *   openpyxlRead(buffer)   the same answer from openpyxl, a library people open such files with (helpers/xlsx_dump.py);
 *   libreOfficeCsv(files)  LibreOffice opens each file and writes its first sheet as CSV.
 *
 * The two that need a program of the machine say whether it is there (`hasOpenpyxl`, `hasLibreOffice`), so a test
 * that needs one is skipped where it is not installed.
 */

/** A cell as a reader saw it: a text, a number as its digits ("1234.50"), or a day (YYYY-MM-DD); `b`: drawn bold. */
export type ReadCell = { t: "s" | "n" | "d"; v: string; b: boolean } | null;
export type ReadSheet = { name: string; frozen: string | null; widths: Array<number | null>; merged: string[]; rows: ReadCell[][] };
export type ReadBook = { parts: string[]; sheets: ReadSheet[] };

// ---------------------------------------------------------------------------------------------------------------
// The archive

/** The parts of a ZIP archive by name, read by its central directory; a part whose checksum or size is off is an error. */
export function unzip(buffer: Buffer): Map<string, Buffer> {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 !== buffer.length) throw new Error("no end of the central directory at the end of the file");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  if (at + buffer.readUInt32LE(end + 12) !== end) throw new Error("the central directory does not end where the archive says");
  const parts = new Map<string, Buffer>();
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error("not an entry of the central directory");
    const method = buffer.readUInt16LE(at + 10);
    const checksum = buffer.readUInt32LE(at + 16);
    const packedSize = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`${name}: no local header`);
    if (buffer.readUInt32LE(local + 14) !== checksum || buffer.readUInt32LE(local + 18) !== packedSize || buffer.readUInt32LE(local + 22) !== size) throw new Error(`${name}: the two headers disagree`);
    const dataAt = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const packed = buffer.subarray(dataAt, dataAt + packedSize);
    const data = method === 8 ? inflateRawSync(packed) : method === 0 ? Buffer.from(packed) : null;
    if (data === null) throw new Error(`${name}: compression method ${method}`);
    if (data.length !== size || crc32(data) !== checksum) throw new Error(`${name}: the size or the checksum is off`);
    if (parts.has(name)) throw new Error(`${name}: twice in the archive`);
    parts.set(name, data);
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return parts;
}

// ---------------------------------------------------------------------------------------------------------------
// XML

export type XmlNode = { name: string; attributes: Record<string, string>; children: XmlNode[]; text: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescape(text: string): string {
  return text.replace(/&([^;]*);/g, (_whole, name: string) => {
    if (name in ENTITIES) return ENTITIES[name]!;
    const code = /^#x([0-9a-fA-F]+)$/.exec(name) ?? /^#([0-9]+)$/.exec(name);
    if (!code) throw new Error(`an entity XML does not know: &${name};`);
    return String.fromCodePoint(Number.parseInt(code[1]!, name.startsWith("#x") ? 16 : 10));
  });
}

/** A strict parser of the XML these files are made of: elements, attributes and text. Anything not well-formed is an error. */
export function parseXml(source: string): XmlNode {
  // The characters XML 1.0 forbids must not be in a part at all.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/.test(source)) throw new Error("a character XML forbids");
  let at = 0;
  const declaration = /^<\?xml [^?]*\?>\s*/.exec(source);
  if (declaration) at = declaration[0].length;
  const root: XmlNode = { name: "", attributes: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  while (at < source.length) {
    const top = stack[stack.length - 1]!;
    if (source[at] !== "<") {
      const next = source.indexOf("<", at);
      const text = source.slice(at, next < 0 ? source.length : next);
      if (text.includes(">") && /]]>/.test(text)) throw new Error("]]> in text");
      if (stack.length === 1 && text.trim() !== "") throw new Error("text outside the root element");
      if (/&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/.test(text)) throw new Error("a bare ampersand");
      top.text += unescape(text);
      at = next < 0 ? source.length : next;
      continue;
    }
    const close = /^<\/([A-Za-z_][\w:.-]*)\s*>/.exec(source.slice(at, at + 200));
    if (close) {
      if (stack.length === 1 || top.name !== close[1]) throw new Error(`</${close[1]}> closes <${top.name}>`);
      stack.pop();
      at += close[0].length;
      continue;
    }
    const open = /^<([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*="[^"<]*")*)\s*(\/?)>/.exec(source.slice(at));
    if (!open) throw new Error(`not a tag at ${at}: ${source.slice(at, at + 40)}`);
    const node: XmlNode = { name: open[1]!, attributes: {}, children: [], text: "" };
    for (const attribute of open[2]!.matchAll(/([A-Za-z_][\w:.-]*)="([^"<]*)"/g)) {
      if (attribute[1]! in node.attributes) throw new Error(`the attribute ${attribute[1]} twice`);
      if (/&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/.test(attribute[2]!)) throw new Error("a bare ampersand");
      node.attributes[attribute[1]!] = unescape(attribute[2]!);
    }
    if (stack.length === 1 && root.children.length > 0) throw new Error("a second root element");
    top.children.push(node);
    if (open[3] !== "/") stack.push(node);
    at += open[0].length;
  }
  if (stack.length !== 1 || root.children.length !== 1) throw new Error("an element is left open, or there is no root");
  return root.children[0]!;
}

const child = (node: XmlNode, name: string): XmlNode | undefined => node.children.find((item) => item.name === name);
const children = (node: XmlNode | undefined, name: string): XmlNode[] => (node?.children ?? []).filter((item) => item.name === name);

// ---------------------------------------------------------------------------------------------------------------
// The workbook

/** "A" is 0, "Z" 25, "AA" 26. */
const columnIndex = (letters: string): number => [...letters].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;

/** Excel writes a character by its code as `_xHHHH_`: read back what was meant. */
const unescapeExcel = (text: string): string => text.replace(/_x([0-9A-Fa-f]{4})_/g, (_whole, code: string) => String.fromCharCode(Number.parseInt(code, 16)));

/** See the top of this file. */
export function readXlsx(buffer: Buffer): ReadBook {
  const parts = unzip(buffer);
  const xml = new Map<string, XmlNode>();
  for (const [name, data] of parts) xml.set(name, parseXml(data.toString("utf8")));
  const part = (name: string): XmlNode => {
    const found = xml.get(name);
    if (!found) throw new Error(`no part ${name}`);
    return found;
  };
  const types = part("[Content_Types].xml");
  const declared = new Set(children(types, "Override").map((item) => item.attributes.PartName));
  const rootTarget = children(part("_rels/.rels"), "Relationship").find((item) => item.attributes.Type?.endsWith("/officeDocument"))?.attributes.Target;
  if (rootTarget !== "xl/workbook.xml") throw new Error("the package does not point at xl/workbook.xml");

  const styles = part("xl/styles.xml");
  const formats = new Map(children(child(styles, "numFmts"), "numFmt").map((item) => [item.attributes.numFmtId!, item.attributes.formatCode!]));
  const fonts = children(child(styles, "fonts"), "font").map((font) => child(font, "b") !== undefined);
  const xfs = children(child(styles, "cellXfs"), "xf").map((xf) => {
    const id = xf.attributes.numFmtId ?? "0";
    const code = formats.get(id) ?? (id === "49" ? "@" : id === "1" ? "0" : id === "0" ? "General" : `builtin ${id}`);
    return { code, bold: fonts[Number(xf.attributes.fontId ?? "0")] === true };
  });

  const relations = new Map(children(part("xl/_rels/workbook.xml.rels"), "Relationship").map((item) => [item.attributes.Id!, item.attributes.Target!]));
  const sheets: ReadSheet[] = [];
  for (const entry of children(child(part("xl/workbook.xml"), "sheets"), "sheet")) {
    const target = `xl/${relations.get(entry.attributes["r:id"]!)}`;
    if (!declared.has(`/${target}`)) throw new Error(`${target} has no content type`);
    const sheet = part(target);
    const rows: ReadCell[][] = [];
    let width = 0;
    let expectedRow = 1;
    for (const row of children(child(sheet, "sheetData"), "row")) {
      if (Number(row.attributes.r) !== expectedRow) throw new Error(`${target}: row ${row.attributes.r} where ${expectedRow} is due`);
      expectedRow += 1;
      const cells: ReadCell[] = [];
      for (const cell of children(row, "c")) {
        const reference = /^([A-Z]+)([0-9]+)$/.exec(cell.attributes.r ?? "");
        if (!reference || Number(reference[2]) !== rows.length + 1) throw new Error(`${target}: a cell out of its row: ${cell.attributes.r}`);
        const index = columnIndex(reference[1]!);
        if (index < cells.length) throw new Error(`${target}: the cells of a row are out of order at ${cell.attributes.r}`);
        while (cells.length < index) cells.push(null);
        const style = xfs[Number(cell.attributes.s ?? "0")];
        if (!style) throw new Error(`${target}: ${cell.attributes.r} has a style the workbook does not define`);
        if (child(cell, "f")) throw new Error(`${target}: ${cell.attributes.r} is a formula`);
        if (cell.attributes.t === "inlineStr") {
          cells.push({ t: "s", v: unescapeExcel(child(child(cell, "is")!, "t")!.text), b: style.bold });
        } else if (cell.attributes.t === undefined) {
          const raw = child(cell, "v")!.text;
          if (!/^-?[0-9]+(\.[0-9]+)?$/.test(raw)) throw new Error(`${target}: ${cell.attributes.r} is no number: ${raw}`);
          if (/[dy]/.test(style.code)) cells.push({ t: "d", v: new Date((Number(raw) - 25_569) * 86_400_000).toISOString().slice(0, 10), b: style.bold });
          else cells.push({ t: "n", v: raw, b: style.bold });
        } else {
          throw new Error(`${target}: ${cell.attributes.r} is of type ${cell.attributes.t}`);
        }
      }
      width = Math.max(width, cells.length);
      rows.push(cells);
    }
    for (const cells of rows) while (cells.length < width) cells.push(null);
    const pane = child(child(child(sheet, "sheetViews")!, "sheetView")!, "pane");
    const widths: Array<number | null> = Array.from({ length: width }, () => null);
    for (const column of children(child(sheet, "cols"), "col")) {
      for (let index = Number(column.attributes.min); index <= Number(column.attributes.max); index += 1) if (index <= width) widths[index - 1] = Number(column.attributes.width);
    }
    sheets.push({
      name: entry.attributes.name!,
      frozen: pane?.attributes.state === "frozen" ? (pane.attributes.topLeftCell ?? null) : null,
      widths,
      merged: children(child(sheet, "mergeCells"), "mergeCell").map((item) => item.attributes.ref!).sort(),
      rows,
    });
  }
  return { parts: [...parts.keys()], sheets };
}

// ---------------------------------------------------------------------------------------------------------------
// The programs of the machine

const run = promisify(execFile);
const DUMP = fileURLToPath(new URL("./xlsx_dump.py", import.meta.url));

const works = (command: string, args: string[]): boolean => {
  try {
    execFileSync(command, args, { stdio: "ignore", timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
};

/** Whether python3 with openpyxl is on this machine. */
export const hasOpenpyxl = works("python3", ["-I", "-c", "import openpyxl"]);
/** Whether LibreOffice is. */
export const hasLibreOffice = works("soffice", ["--version"]);

/** A folder of its own for the files of one check, removed afterwards. */
async function inFolder<Result>(work: (folder: string) => Promise<Result>): Promise<Result> {
  const folder = mkdtempSync(join(tmpdir(), "safar-xlsx-"));
  try {
    return await work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What openpyxl reads in the file. */
export function openpyxlRead(buffer: Buffer): Promise<ReadBook> {
  return inFolder(async (folder) => {
    const file = join(folder, "book.xlsx");
    writeFileSync(file, buffer);
    const { stdout } = await run("python3", ["-I", DUMP, file], { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout) as ReadBook;
  });
}

/**
 * LibreOffice opens every file and writes its first sheet as CSV: the texts, by the name given. One start of the
 * program for all of them (it is slow to start), with a profile of its own so that two test files do not share one.
 */
export function libreOfficeCsv(files: Record<string, Buffer>): Promise<Record<string, string>> {
  return inFolder(async (folder) => {
    const names = Object.keys(files);
    for (const name of names) writeFileSync(join(folder, `${name}.xlsx`), files[name]!);
    const out = join(folder, "out");
    await run(
      "soffice",
      [`-env:UserInstallation=${pathToFileURL(join(folder, "profile")).href}`, "--headless", "--norestore", "--convert-to", "csv:Text - txt - csv (StarCalc):44,34,76,1", "--outdir", out, ...names.map((name) => join(folder, `${name}.xlsx`))],
      { timeout: 240_000 },
    );
    const written = new Set(readdirSync(out));
    return Object.fromEntries(
      names.map((name) => {
        if (!written.has(`${name}.csv`)) throw new Error(`LibreOffice did not open ${name}.xlsx`);
        return [name, readFileSync(join(out, `${name}.csv`), "utf8")];
      }),
    );
  });
}
