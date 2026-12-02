"""Reads an .xlsx file back with openpyxl and prints what it holds as JSON.

Used by the tests of the reports (helpers/xlsx.ts): an independent reader says what a spreadsheet program would see
in the file the server wrote. Run as `python3 -I xlsx_dump.py <file.xlsx>`.

Printed: {"parts": [...], "sheets": [{"name", "frozen", "widths", "merged", "rows"}]} where a cell is null or
{"t": "s" | "n" | "d", "v": "<text>", "b": <bold>}: a text as it is, a number with the decimals of its number format
("1234.50"), a date as YYYY-MM-DD. Every part of the archive is first checked: its CRC, and that it is well-formed XML.
"""

import datetime
import json
import re
import sys
import xml.dom.minidom
import zipfile

import openpyxl


def decimals_of(number_format):
    match = re.search(r"0\.(0+)", number_format)
    return len(match.group(1)) if match else 0


def cell_of(cell):
    value = cell.value
    if value is None:
        return None
    bold = bool(cell.font and cell.font.b)
    if isinstance(value, (datetime.datetime, datetime.date)):
        return {"t": "d", "v": value.strftime("%Y-%m-%d"), "b": bold}
    if isinstance(value, bool):
        raise SystemExit("a boolean cell: %s" % cell.coordinate)
    if isinstance(value, (int, float)):
        return {"t": "n", "v": "%.*f" % (decimals_of(cell.number_format), value), "b": bold}
    if cell.data_type == "f":
        raise SystemExit("a formula cell: %s" % cell.coordinate)
    return {"t": "s", "v": str(value), "b": bold}


def main(path):
    with zipfile.ZipFile(path) as archive:
        broken = archive.testzip()
        if broken is not None:
            raise SystemExit("a part with a bad checksum: %s" % broken)
        parts = archive.namelist()
        for name in parts:
            xml.dom.minidom.parseString(archive.read(name))
    workbook = openpyxl.load_workbook(path)
    sheets = []
    for sheet in workbook.worksheets:
        rows = [[cell_of(cell) for cell in row] for row in sheet.iter_rows(min_row=1, max_row=sheet.max_row, max_col=sheet.max_column)]
        widths = []
        for index in range(1, sheet.max_column + 1):
            letter = openpyxl.utils.get_column_letter(index)
            widths.append(sheet.column_dimensions[letter].width if letter in sheet.column_dimensions else None)
        sheets.append(
            {
                "name": sheet.title,
                "frozen": sheet.freeze_panes,
                "widths": widths,
                "merged": sorted(str(item) for item in sheet.merged_cells.ranges),
                "rows": rows,
            }
        )
    json.dump({"parts": parts, "sheets": sheets}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main(sys.argv[1])
