import type { Lang } from "./accounts.js";
import { dayText, momentText, reportTexts, type ReportTextKey } from "./report-texts.js";
import type { DebtsReport, ExpenseSums, ExpensesReport, PeriodProfit, SummaryReport, TripRow, TripsReport, TrucksReport } from "./reports.js";
import { decimalOf, type Cell, type Row, type Sheet } from "./xlsx.js";

/**
 * The five reports as sheets of an Excel file: the same figures the screens show, taken from the same answers of the
 * API (reports.ts) and laid out as tables. Nothing is computed here but a sign turned for a line that is subtracted.
 * Every amount goes into its cell as the decimal string the journal gave; see xlsx.ts for what becomes of it.
 *
 * An exchange difference is written with the sign the screen shows it with: a gain above zero, a loss below. (The
 * journal, and so the API, has it the other way round, as a cost.) Income and expenses are written as they are named:
 * both above zero. So in a row: profit = income - expenses - salary + exchange difference - expenses outside trips.
 * Only among the lines of a trip (the second sheet of the trips) is a difference in the column of what was spent,
 * like every other line there that takes money away.
 *
 *   reportSheets(report, context) -> Sheet[]   one sheet per report; the trips have a second one, with their lines
 *   exportFileNames(report, lang, span)        the name of the file: plain ASCII, and in the language of the reader
 */

export const REPORTS = ["summary", "trucks", "trips", "expenses", "debts"] as const;
export type ReportName = (typeof REPORTS)[number];

export type ReportData =
  | { report: "summary"; data: SummaryReport }
  | { report: "trucks"; data: TrucksReport }
  | { report: "trips"; data: TripsReport; rows: TripRow[] }
  | { report: "expenses"; data: ExpensesReport }
  | { report: "debts"; data: DebtsReport };

export type SheetContext = {
  lang: Lang;
  companyName: string;
  /** When the file is made, and the time zone of the company it is told in. */
  generatedAt: Date;
  timeZone: string;
  /** How many digits a currency has after the point; two for one the table does not know. */
  decimals: (currency: string) => number;
};

type Texts = ReturnType<typeof reportTexts>;

const text = (value: string): Cell => ({ text: value });
const usd = (minor: string): Cell => ({ amount: minor, decimals: 2 });
const negated = (minor: string): string => (-BigInt(minor)).toString();
const blank = (count: number): Cell[] => Array.from({ length: count }, () => null);

const REPORT_TEXT: Record<ReportName, ReportTextKey> = { summary: "report.summary", trucks: "report.trucks", trips: "report.trips", expenses: "report.expenses", debts: "report.debts" };
const ASCII_NAME: Record<ReportName, string> = { summary: "summary", trucks: "trucks-profit", trips: "trips", expenses: "expenses", debts: "client-debts" };

/** The span of days a file is about: a period, or the one day its figures stand on. */
export type Span = { from: string; to: string } | { day: string };

/** See the top of this file. The localized name has no character a file system refuses. */
export function exportFileNames(report: ReportName, lang: Lang, span: Span): { ascii: string; localized: string } {
  const t = reportTexts(lang);
  const days = "day" in span ? [span.day] : [span.from, span.to];
  return { ascii: `${ASCII_NAME[report]}-${days.join("_")}.xlsx`, localized: `${t(REPORT_TEXT[report])} ${days.map(dayText).join("-")}.xlsx` };
}

/** The first row of a sheet: whose it is, what it is, of which days, what it is narrowed to, and when it was made. */
function titleOf(context: SheetContext, t: Texts, name: string, span: Span, more: string[] = []): string {
  const days = "day" in span ? t("title.asOf", { day: dayText(span.day) }) : t("title.period", { from: dayText(span.from), to: dayText(span.to) });
  return [context.companyName, name, days, ...more, t("title.generated", { at: momentText(context.generatedAt, context.timeZone) })].join(" · ");
}

// ---------------------------------------------------------------------------------------------------------------

function summarySheet(report: SummaryReport, context: SheetContext, t: Texts): Sheet {
  const money = (currency: string, minor: string): Cell => ({ amount: minor, decimals: context.decimals(currency) });
  const rows: Row[] = [];
  const profit = (figures: PeriodProfit): void => {
    const section = text(t("summary.profit", { from: dayText(figures.from), to: dayText(figures.to) }));
    const line = (key: ReportTextKey, minor: string, bold = false): void => {
      rows.push({ cells: [section, text(t(key)), null, null, usd(minor)], bold });
    };
    line("summary.income", figures.incomeUsdMinor);
    line("summary.truckExpenses", figures.truckExpensesUsdMinor);
    line("summary.companyExpenses", figures.companyExpensesUsdMinor);
    line("summary.tripFx", negated(figures.tripFxUsdMinor));
    line("summary.companyFx", negated(figures.companyFxUsdMinor));
    line("summary.profitLine", figures.profitUsdMinor, true);
  };
  profit(report.profit.month);
  profit(report.profit.previous);
  rows.push({ cells: [text(t("summary.period")), text(report.period.closedThrough === null ? t("summary.closedNone") : t("summary.closedThrough", { day: dayText(report.period.closedThrough) })), null, null, null] });

  const cash = text(t("summary.cash"));
  for (const balance of report.cash.balances) rows.push({ cells: [cash, null, text(balance.currency), money(balance.currency, balance.amountMinor), usd(balance.usdMinor)] });
  rows.push({ cells: [cash, text(t("summary.cashTotal")), null, null, usd(report.cash.usdMinor)], bold: true });

  const drivers = text(t("summary.drivers"));
  for (const row of report.drivers.rows) for (const balance of row.balances) rows.push({ cells: [drivers, text(row.driver.name), text(balance.currency), money(balance.currency, balance.amountMinor), usd(balance.usdMinor)] });
  rows.push({ cells: [drivers, text(t("summary.driversTotal")), null, null, usd(report.drivers.usdMinor)], bold: true });

  const pending = text(t("summary.pending"));
  for (const row of report.drivers.rows) for (const balance of row.pending) rows.push({ cells: [pending, text(row.driver.name), text(balance.currency), money(balance.currency, balance.amountMinor), usd(balance.usdMinor)] });
  rows.push({ cells: [pending, text(t("summary.pendingTotal")), null, null, usd(report.drivers.pendingUsdMinor)], bold: true });

  const debts = text(t("summary.debts"));
  for (const row of report.debts.rows) for (const balance of row.balances) rows.push({ cells: [debts, text(row.client.name), text(balance.currency), money(balance.currency, balance.amountMinor), usd(balance.usdMinor)] });
  rows.push({ cells: [debts, text(t("summary.debtsTotal")), null, null, usd(report.debts.usdMinor)], bold: true });

  return {
    name: t("report.summary"),
    title: titleOf(context, t, t("report.summary"), { day: report.today }),
    columns: [
      { header: t("summary.section"), width: 34 },
      { header: t("summary.item"), width: 34 },
      { header: t("column.currency"), width: 9 },
      { header: t("column.amount"), width: 18 },
      { header: t("column.usd"), width: 16 },
    ],
    rows,
    totals: [text(t("summary.total")), null, null, null, usd(report.totalUsdMinor)],
  };
}

function trucksSheet(report: TrucksReport, context: SheetContext, t: Texts): Sheet {
  const figures = (row: TrucksReport["totals"]): Cell[] => [usd(row.incomeUsdMinor), usd(row.tripExpensesUsdMinor), usd(row.salaryUsdMinor), usd(negated(row.fxUsdMinor)), usd(row.truckExpensesUsdMinor), usd(row.profitUsdMinor)];
  const rows: Row[] = report.trucks.map((row) => ({ cells: [text(row.truck.isActive ? row.truck.plate : t("trucks.inactive", { plate: row.truck.plate })), ...figures(row)] }));
  rows.push({ cells: [text(t("trucks.total")), ...figures(report.totals)], bold: true });
  // The block of the company is taken off the profit: its two lines stand in the last column, below zero.
  rows.push({ cells: [text(t("trucks.companyExpenses")), ...blank(5), usd(negated(report.company.expensesUsdMinor))] });
  rows.push({ cells: [text(t("trucks.companyFx")), ...blank(5), usd(negated(report.company.fxUsdMinor))] });
  return {
    name: t("report.trucks"),
    title: titleOf(context, t, t("report.trucks"), report),
    columns: [
      { header: t("column.truck"), width: 30 },
      { header: t("column.income"), width: 15 },
      { header: t("column.tripExpenses"), width: 19 },
      { header: t("column.salary"), width: 14 },
      { header: t("column.fx"), width: 21 },
      { header: t("column.truckExpenses"), width: 24 },
      { header: t("column.profit"), width: 15 },
    ],
    rows,
    totals: [text(t("trucks.profit")), ...blank(5), usd(report.profitUsdMinor)],
  };
}

/** An amount of a currency as people read it in a sentence: "9000.00 RUB". */
const amountText = (context: SheetContext, currency: string, minor: string): string => `${decimalOf(minor, context.decimals(currency)) ?? minor} ${currency}`;

/** What a line under a trip is, in words. */
export function tripRowText(row: TripRow, context: SheetContext, t: Texts): { kind: string; description: string } {
  const name = (names: { nameRu: string; nameUz: string }): string => (context.lang === "uz" ? names.nameUz : names.nameRu);
  const kindText = t(`rows.${row.kind}`);
  const kind = row.correctionOf === null ? kindText : t("rows.storno", { kind: kindText, day: dayText(row.correctionOf) });
  let description = "";
  if (row.load !== null) {
    description = row.load.fromCity !== null && row.load.toCity !== null ? t("rows.route", { client: row.load.client, from: name(row.load.fromCity), to: name(row.load.toCity) }) : row.load.client;
  } else if (row.category !== null) {
    const category = row.category.parent === null ? name(row.category) : `${name(row.category.parent)} / ${name(row.category)}`;
    description = row.paidBy === null ? category : t("rows.fromWallet", { category, driver: row.paidBy.name });
  } else if (row.exchange !== null) {
    description = t("rows.exchangeText", { from: amountText(context, row.exchange.fromCurrency, row.exchange.fromAmountMinor), to: amountText(context, row.exchange.toCurrency, row.exchange.toAmountMinor) });
  }
  return { kind, description };
}

function tripsSheets(report: TripsReport, lines: TripRow[], context: SheetContext, t: Texts): Sheet[] {
  const figures = (row: TripsReport["totals"]): Cell[] => [usd(row.incomeUsdMinor), usd(row.expensesUsdMinor), usd(row.salaryUsdMinor), usd(negated(row.fxUsdMinor)), usd(row.profitUsdMinor)];
  const trips: Sheet = {
    name: t("report.trips"),
    title: titleOf(context, t, t("report.trips"), report),
    columns: [
      { header: t("column.trip"), width: 9 },
      { header: t("column.truck"), width: 18 },
      { header: t("column.driver"), width: 26 },
      { header: t("column.started"), width: 12 },
      { header: t("column.income"), width: 15 },
      { header: t("column.expenses"), width: 15 },
      { header: t("column.salary"), width: 14 },
      { header: t("column.fx"), width: 21 },
      { header: t("column.profit"), width: 15 },
    ],
    rows: report.trips.map((row) => ({ cells: [{ integer: row.trip.number }, text(row.truck.plate), text(row.driver.name), row.trip.startedOn === null ? null : { day: row.trip.startedOn }, ...figures(row)] })),
    totals: [text(t("total")), ...blank(3), ...figures(report.totals)],
  };
  let [income, expense] = [0n, 0n];
  const rows: Row[] = lines.map((row) => {
    const words = tripRowText(row, context, t);
    income += BigInt(row.incomeUsdMinor);
    expense += BigInt(row.expenseUsdMinor);
    return {
      cells: [
        { integer: row.tripNumber },
        { day: row.date },
        text(words.kind),
        text(words.description),
        text(row.currency),
        { amount: row.amountMinor, decimals: context.decimals(row.currency) },
        row.kind === "load" ? usd(row.incomeUsdMinor) : null,
        row.kind === "load" ? null : usd(row.expenseUsdMinor),
      ],
    };
  });
  const details: Sheet = {
    name: t("sheet.tripRows"),
    title: titleOf(context, t, t("sheet.tripRows"), report),
    columns: [
      { header: t("column.trip"), width: 9 },
      { header: t("column.date"), width: 12 },
      { header: t("column.kind"), width: 30 },
      { header: t("column.description"), width: 48 },
      { header: t("column.currency"), width: 9 },
      { header: t("column.amount"), width: 18 },
      { header: t("column.incomeUsd"), width: 14 },
      { header: t("column.expenseUsd"), width: 14 },
    ],
    rows,
    totals: [text(t("total")), ...blank(5), usd(income.toString()), usd(expense.toString())],
  };
  return [trips, details];
}

function expensesSheet(report: ExpensesReport, context: SheetContext, t: Texts): Sheet {
  const name = (names: { nameRu: string; nameUz: string }): string => (context.lang === "uz" ? names.nameUz : names.nameRu);
  /** The currency and the amount of a row of one currency; of several, the dollars alone say it. */
  const figures = (sums: ExpenseSums): Cell[] => {
    const only = sums.amounts.length === 1 ? sums.amounts[0]! : null;
    return [only === null ? null : text(only.currency), only === null ? null : { amount: only.amountMinor, decimals: context.decimals(only.currency) }, usd(sums.usdMinor)];
  };
  const rows: Row[] = [];
  for (const group of report.categories) {
    rows.push({ cells: [text(name(group.category)), null, ...figures(group)], bold: group.subcategories.length > 0 });
    for (const sub of group.subcategories) rows.push({ cells: [text(name(group.category)), text(sub.category === null ? t("expenses.none") : name(sub.category)), ...figures(sub)] });
  }
  const more = [...(report.truck === null ? [] : [t("title.truck", { plate: report.truck.plate })]), ...(report.driver === null ? [] : [t("title.driver", { name: report.driver.name })])];
  return {
    name: t("report.expenses"),
    title: titleOf(context, t, t("report.expenses"), report, more),
    columns: [
      { header: t("column.category"), width: 32 },
      { header: t("column.subcategory"), width: 32 },
      { header: t("column.currency"), width: 9 },
      { header: t("column.amount"), width: 18 },
      { header: t("column.usd"), width: 16 },
    ],
    rows,
    totals: [text(t("total")), null, ...figures(report.totals)],
  };
}

function debtsSheet(report: DebtsReport, context: SheetContext, t: Texts): Sheet {
  const rows: Row[] = [];
  for (const client of report.clients) {
    for (const row of client.rows) {
      const money = (minor: string): Cell => ({ amount: minor, decimals: context.decimals(row.currency) });
      rows.push({
        cells: [
          text(client.client.name),
          text(row.currency),
          money(row.accruedMinor),
          money(row.paidMinor),
          money(row.balanceMinor),
          money(row.unpaidMinor),
          money(row.prepaidMinor),
          money(row.aging.upTo30Minor),
          money(row.aging.upTo60Minor),
          money(row.aging.upTo90Minor),
          money(row.aging.olderMinor),
          money(row.overdueMinor),
          row.oldestUnpaidDate === null ? null : { day: row.oldestUnpaidDate },
          row.oldestDays === null ? null : { integer: row.oldestDays },
          usd(row.usdMinor),
        ],
      });
    }
    // A client who owes in several currencies has a line that sums them, in dollars.
    if (client.rows.length > 1) rows.push({ cells: [text(t("debts.clientTotal", { client: client.client.name })), ...blank(13), usd(client.usdMinor)], bold: true });
  }
  return {
    name: t("report.debts"),
    title: titleOf(context, t, t("report.debts"), { day: report.today }),
    columns: [
      { header: t("column.client"), width: 30 },
      { header: t("column.currency"), width: 9 },
      { header: t("column.accrued"), width: 17 },
      { header: t("column.paid"), width: 17 },
      { header: t("column.balance"), width: 17 },
      { header: t("column.unpaid"), width: 22 },
      { header: t("column.prepaid"), width: 17 },
      { header: t("column.age0"), width: 15 },
      { header: t("column.age31"), width: 15 },
      { header: t("column.age61"), width: 15 },
      { header: t("column.age91"), width: 17 },
      { header: t("column.overdue"), width: 15 },
      { header: t("column.oldest"), width: 28 },
      { header: t("column.days"), width: 8 },
      { header: t("column.balanceUsd"), width: 15 },
    ],
    rows,
    totals: [text(t("total")), ...blank(13), usd(report.totals.usdMinor)],
  };
}

/** See the top of this file. */
export function reportSheets(report: ReportData, context: SheetContext): Sheet[] {
  const t = reportTexts(context.lang);
  switch (report.report) {
    case "summary":
      return [summarySheet(report.data, context, t)];
    case "trucks":
      return [trucksSheet(report.data, context, t)];
    case "trips":
      return tripsSheets(report.data, report.rows, context, t);
    case "expenses":
      return [expensesSheet(report.data, context, t)];
    case "debts":
      return [debtsSheet(report.data, context, t)];
  }
}

/** The span of days the file of a report is about. */
export function spanOf(report: ReportData): Span {
  return report.report === "summary" || report.report === "debts" ? { day: report.data.today } : { from: report.data.from, to: report.data.to };
}
