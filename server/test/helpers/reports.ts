import { expect } from "vitest";
import type { Lang } from "../../src/accounts.js";
import { dayText, reportTexts } from "../../src/report-texts.js";
import type { DebtsReport, ExpenseSums, ExpensesReport, PeriodProfit, SummaryReport, TripRow, TripRowsReport, TripsReport, TrucksReport } from "../../src/reports.js";
import { get, postJson } from "./http.js";
import type { TestApp } from "./test-app.js";
import { hasOpenpyxl, openpyxlRead, readXlsx, type ReadBook, type ReadCell } from "./xlsx.js";

/**
 * What the tests of the reports share: the calls of the API, the download of a file, and what the file of a report
 * must hold given the JSON of that report. The second is written here apart from the server's own layout
 * (src/report-sheets.ts): which figure of the answer stands in which cell, said once more, so that a figure that
 * lands in the wrong column, or is changed on its way into the file, is found.
 */

export type Reports = { summary: SummaryReport; trucks: TrucksReport; trips: TripsReport; expenses: ExpensesReport; debts: DebtsReport };
export type ReportName = keyof Reports;
export type Download = { status: number; contentType: string | null; disposition: string | null; allowOrigin: string | null; body: Buffer };
export type Link = { url: string; fileName: string; expiresAt: string };

/** Minor units as a spreadsheet shows them, by an arithmetic of the tests' own: 123456 with two decimals is "1234.56". */
export function fixed(minor: string, decimals = 2): string {
  const value = BigInt(minor);
  const scale = 10n ** BigInt(decimals);
  const magnitude = value < 0n ? -value : value;
  const fraction = decimals === 0 ? "" : `.${(magnitude % scale).toString().padStart(decimals, "0")}`;
  return `${value < 0n ? "-" : ""}${magnitude / scale}${fraction}`;
}

const s = (v: string, b = false): ReadCell => ({ t: "s", v, b });
const n = (minor: string, b = false): ReadCell => ({ t: "n", v: fixed(minor), b });
const whole = (value: number, b = false): ReadCell => ({ t: "n", v: String(value), b });
const d = (day: string, b = false): ReadCell => ({ t: "d", v: day, b });
const none = (count: number): ReadCell[] => Array.from({ length: count }, () => null);
const minus = (minor: string): string => (-BigInt(minor)).toString();

/** A sheet as it must be: its name, its headers, and every row under them (the totals last). */
export type ExpectedSheet = { name: string; headers: string[]; rows: ReadCell[][] };

export function expectedSummary(report: SummaryReport, lang: Lang): ExpectedSheet[] {
  const t = reportTexts(lang);
  const rows: ReadCell[][] = [];
  const profit = (figures: PeriodProfit): void => {
    const section = t("summary.profit", { from: dayText(figures.from), to: dayText(figures.to) });
    rows.push([s(section), s(t("summary.income")), null, null, n(figures.incomeUsdMinor)]);
    rows.push([s(section), s(t("summary.truckExpenses")), null, null, n(figures.truckExpensesUsdMinor)]);
    rows.push([s(section), s(t("summary.companyExpenses")), null, null, n(figures.companyExpensesUsdMinor)]);
    rows.push([s(section), s(t("summary.tripFx")), null, null, n(minus(figures.tripFxUsdMinor))]);
    rows.push([s(section), s(t("summary.companyFx")), null, null, n(minus(figures.companyFxUsdMinor))]);
    rows.push([s(section, true), s(t("summary.profitLine"), true), null, null, n(figures.profitUsdMinor, true)]);
  };
  profit(report.profit.month);
  profit(report.profit.previous);
  rows.push([s(t("summary.period")), s(report.period.closedThrough === null ? t("summary.closedNone") : t("summary.closedThrough", { day: dayText(report.period.closedThrough) })), null, null, null]);
  for (const balance of report.cash.balances) rows.push([s(t("summary.cash")), null, s(balance.currency), n(balance.amountMinor), n(balance.usdMinor)]);
  rows.push([s(t("summary.cash"), true), s(t("summary.cashTotal"), true), null, null, n(report.cash.usdMinor, true)]);
  for (const row of report.drivers.rows) for (const balance of row.balances) rows.push([s(t("summary.drivers")), s(row.driver.name), s(balance.currency), n(balance.amountMinor), n(balance.usdMinor)]);
  rows.push([s(t("summary.drivers"), true), s(t("summary.driversTotal"), true), null, null, n(report.drivers.usdMinor, true)]);
  for (const row of report.drivers.rows) for (const balance of row.pending) rows.push([s(t("summary.pending")), s(row.driver.name), s(balance.currency), n(balance.amountMinor), n(balance.usdMinor)]);
  rows.push([s(t("summary.pending"), true), s(t("summary.pendingTotal"), true), null, null, n(report.drivers.pendingUsdMinor, true)]);
  for (const row of report.debts.rows) for (const balance of row.balances) rows.push([s(t("summary.debts")), s(row.client.name), s(balance.currency), n(balance.amountMinor), n(balance.usdMinor)]);
  rows.push([s(t("summary.debts"), true), s(t("summary.debtsTotal"), true), null, null, n(report.debts.usdMinor, true)]);
  rows.push([s(t("summary.total"), true), null, null, null, n(report.totalUsdMinor, true)]);
  return [{ name: t("report.summary"), headers: [t("summary.section"), t("summary.item"), t("column.currency"), t("column.amount"), t("column.usd")], rows }];
}

export function expectedTrucks(report: TrucksReport, lang: Lang): ExpectedSheet[] {
  const t = reportTexts(lang);
  const figures = (row: TrucksReport["totals"], b = false): ReadCell[] => [n(row.incomeUsdMinor, b), n(row.tripExpensesUsdMinor, b), n(row.salaryUsdMinor, b), n(minus(row.fxUsdMinor), b), n(row.truckExpensesUsdMinor, b), n(row.profitUsdMinor, b)];
  const rows: ReadCell[][] = report.trucks.map((row) => [s(row.truck.isActive ? row.truck.plate : t("trucks.inactive", { plate: row.truck.plate })), ...figures(row)]);
  rows.push([s(t("trucks.total"), true), ...figures(report.totals, true)]);
  rows.push([s(t("trucks.companyExpenses")), ...none(5), n(minus(report.company.expensesUsdMinor))]);
  rows.push([s(t("trucks.companyFx")), ...none(5), n(minus(report.company.fxUsdMinor))]);
  rows.push([s(t("trucks.profit"), true), ...none(5), n(report.profitUsdMinor, true)]);
  return [{ name: t("report.trucks"), headers: [t("column.truck"), t("column.income"), t("column.tripExpenses"), t("column.salary"), t("column.fx"), t("column.truckExpenses"), t("column.profit")], rows }];
}

export function expectedTrips(report: TripsReport, lines: TripRow[], lang: Lang): ExpectedSheet[] {
  const t = reportTexts(lang);
  const figures = (row: TripsReport["totals"], b = false): ReadCell[] => [n(row.incomeUsdMinor, b), n(row.expensesUsdMinor, b), n(row.salaryUsdMinor, b), n(minus(row.fxUsdMinor), b), n(row.profitUsdMinor, b)];
  const trips: ReadCell[][] = report.trips.map((row) => [whole(row.trip.number), s(row.truck.plate), s(row.driver.name), row.trip.startedOn === null ? null : d(row.trip.startedOn), ...figures(row)]);
  trips.push([s(t("total"), true), ...none(3), ...figures(report.totals, true)]);
  let [income, expense] = [0n, 0n];
  const details: ReadCell[][] = lines.map((row) => {
    income += BigInt(row.incomeUsdMinor);
    expense += BigInt(row.expenseUsdMinor);
    // The words of a line are the server's to choose; that there are some, and whose figures stand beside them, is checked.
    return [whole(row.tripNumber), d(row.date), s(expect.any(String) as unknown as string), s(expect.any(String) as unknown as string), s(row.currency), n(row.amountMinor), row.kind === "load" ? n(row.incomeUsdMinor) : null, row.kind === "load" ? null : n(row.expenseUsdMinor)];
  });
  details.push([s(t("total"), true), ...none(5), n(income.toString(), true), n(expense.toString(), true)]);
  return [
    { name: t("report.trips"), headers: [t("column.trip"), t("column.truck"), t("column.driver"), t("column.started"), t("column.income"), t("column.expenses"), t("column.salary"), t("column.fx"), t("column.profit")], rows: trips },
    { name: t("sheet.tripRows"), headers: [t("column.trip"), t("column.date"), t("column.kind"), t("column.description"), t("column.currency"), t("column.amount"), t("column.incomeUsd"), t("column.expenseUsd")], rows: details },
  ];
}

export function expectedExpenses(report: ExpensesReport, lang: Lang): ExpectedSheet[] {
  const t = reportTexts(lang);
  const name = (names: { nameRu: string; nameUz: string }): string => (lang === "uz" ? names.nameUz : names.nameRu);
  const figures = (sums: ExpenseSums, b = false): ReadCell[] => (sums.amounts.length === 1 ? [s(sums.amounts[0]!.currency, b), n(sums.amounts[0]!.amountMinor, b), n(sums.usdMinor, b)] : [null, null, n(sums.usdMinor, b)]);
  const rows: ReadCell[][] = [];
  for (const group of report.categories) {
    const bold = group.subcategories.length > 0;
    rows.push([s(name(group.category), bold), null, ...figures(group, bold)]);
    for (const sub of group.subcategories) rows.push([s(name(group.category)), s(sub.category === null ? t("expenses.none") : name(sub.category)), ...figures(sub)]);
  }
  rows.push([s(t("total"), true), null, ...figures(report.totals, true)]);
  return [{ name: t("report.expenses"), headers: [t("column.category"), t("column.subcategory"), t("column.currency"), t("column.amount"), t("column.usd")], rows }];
}

export function expectedDebts(report: DebtsReport, lang: Lang): ExpectedSheet[] {
  const t = reportTexts(lang);
  const rows: ReadCell[][] = [];
  for (const client of report.clients) {
    for (const row of client.rows) {
      rows.push([
        s(client.client.name),
        s(row.currency),
        n(row.accruedMinor),
        n(row.paidMinor),
        n(row.balanceMinor),
        n(row.unpaidMinor),
        n(row.prepaidMinor),
        n(row.aging.upTo30Minor),
        n(row.aging.upTo60Minor),
        n(row.aging.upTo90Minor),
        n(row.aging.olderMinor),
        n(row.overdueMinor),
        row.oldestUnpaidDate === null ? null : d(row.oldestUnpaidDate),
        row.oldestDays === null ? null : whole(row.oldestDays),
        n(row.usdMinor),
      ]);
    }
    if (client.rows.length > 1) rows.push([s(t("debts.clientTotal", { client: client.client.name }), true), ...none(13), n(client.usdMinor, true)]);
  }
  rows.push([s(t("total"), true), ...none(13), n(report.totals.usdMinor, true)]);
  const headers = ["client", "currency", "accrued", "paid", "balance", "unpaid", "prepaid", "age0", "age31", "age61", "age91", "overdue", "oldest", "days", "balanceUsd"] as const;
  return [{ name: t("report.debts"), headers: headers.map((key) => t(`column.${key}`)), rows }];
}

/** Whether a book holds exactly the sheets it must: the names, the headers (bold), the rows, the frozen top, the widths. */
export function expectBook(book: ReadBook, expected: ExpectedSheet[], title: { company: string }, what: string): void {
  expect(book.sheets.map((sheet) => sheet.name), what).toEqual(expected.map((sheet) => sheet.name));
  for (const [index, sheet] of book.sheets.entries()) {
    const wanted = expected[index]!;
    const width = wanted.headers.length;
    const pad = (row: ReadCell[]): ReadCell[] => [...row, ...none(width - row.length)];
    // The first row: the title, alone and bold, across the columns; it names the company.
    expect(sheet.rows[0]!.slice(1), `${what}: the title of ${sheet.name}`).toEqual(none(width - 1));
    expect(sheet.rows[0]![0], `${what}: the title of ${sheet.name}`).toMatchObject({ t: "s", b: true, v: expect.stringContaining(title.company) });
    expect(sheet.rows[0]![0]!.v.startsWith(`${title.company} · `), `${what}: the title of ${sheet.name}`).toBe(true);
    expect(sheet.rows[1], `${what}: the headers of ${sheet.name}`).toEqual(wanted.headers.map((header) => s(header, true)));
    expect(sheet.rows.slice(2), `${what}: the rows of ${sheet.name}`).toEqual(wanted.rows.map(pad));
    expect(sheet.frozen, `${what}: the frozen rows of ${sheet.name}`).toBe("A3");
    expect(sheet.merged, `${what}: the merged title of ${sheet.name}`).toEqual([`A1:${String.fromCharCode(64 + width)}1`]);
    expect(sheet.widths.every((columnWidth) => typeof columnWidth === "number" && columnWidth >= 4), `${what}: the widths of ${sheet.name}`).toBe(true);
    expect(sheet.widths, `${what}: the widths of ${sheet.name}`).toHaveLength(width);
  }
}

export function reportsKit(app: TestApp) {
  const ok = async <Body>(response: Response): Promise<Body> => {
    const body = await response.json();
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(response.status).toBe(200);
    return body as Body;
  };
  const days = (period: { from: string; to: string }): string => `from=${period.from}&to=${period.to}`;

  const summary = async (cookie: string): Promise<SummaryReport> => ok(await get(app, "/api/reports/summary", cookie));
  const trucks = async (cookie: string, period: { from: string; to: string }): Promise<TrucksReport> => ok(await get(app, `/api/reports/trucks?${days(period)}`, cookie));
  const trips = async (cookie: string, period: { from: string; to: string }): Promise<TripsReport> => ok(await get(app, `/api/reports/trips?${days(period)}`, cookie));
  const trip = async (cookie: string, id: number, period: { from: string; to: string }): Promise<TripRowsReport> => ok(await get(app, `/api/reports/trips/${id}?${days(period)}`, cookie));
  const expenses = async (cookie: string, period: { from: string; to: string }, filter: { truckId?: number; driverId?: number } = {}): Promise<ExpensesReport> =>
    ok(await get(app, `/api/reports/expenses?${days(period)}${filter.truckId === undefined ? "" : `&truckId=${filter.truckId}`}${filter.driverId === undefined ? "" : `&driverId=${filter.driverId}`}`, cookie));
  const debts = async (cookie: string): Promise<DebtsReport> => ok(await get(app, "/api/reports/debts", cookie));

  /** The file of a report as a request for it is answered: by the cookie, or (without one) by the ticket in the address. */
  const fetchFile = async (path: string, cookie?: string): Promise<Download> => {
    const response = await get(app, path, cookie);
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      disposition: response.headers.get("content-disposition"),
      allowOrigin: response.headers.get("access-control-allow-origin"),
      body: Buffer.from(await response.arrayBuffer()),
    };
  };
  const download = async (cookie: string, report: ReportName, query = ""): Promise<Buffer> => {
    const file = await fetchFile(`/api/reports/export/${report}${query === "" ? "" : `?${query}`}`, cookie);
    expect(file.status, file.body.toString("utf8").slice(0, 200)).toBe(200);
    expect(file.contentType).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    return file.body;
  };
  const link = (cookie: string | undefined, body: object, headers?: Record<string, string>) => postJson(app, "/api/reports/export-links", body, cookie, headers);

  /**
   * A file against the sheets it must hold, read by the reader of the tests and, where openpyxl is installed, by
   * openpyxl too: both must see the same cells.
   */
  const expectFile = async (file: Buffer, expected: ExpectedSheet[], company: string, what: string): Promise<void> => {
    expectBook(readXlsx(file), expected, { company }, what);
    if (hasOpenpyxl) expectBook(await openpyxlRead(file), expected, { company }, `${what}, by openpyxl`);
  };

  return { ok, summary, trucks, trips, trip, expenses, debts, fetchFile, download, link, expectFile };
}
