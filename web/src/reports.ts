import type { ExportRequest, ExpensesFilter, ReportMoney, ReportName, ReportPeriod, TripRow } from "./api";
import type { Lang, TextKey } from "./i18n";

/**
 * What the screens of the reports work out, kept apart from them so it can be tested: the period a person picks, the
 * request for a file and the way the file reaches the device, and the reading of a signed amount.
 *
 * Nothing here adds money up: every figure of a report is counted by the server from the journal, and the screens
 * show what it sent. An amount is a decimal string of minor units, never a JavaScript number.
 */

/** The periods the picker offers: this month, the one before, this quarter, this year, or two days picked by hand. */
export const PERIOD_PRESETS = ["month", "lastMonth", "quarter", "year", "custom"] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

/** The longest period the server takes: five years, with their leap days. */
export const PERIOD_MAX_DAYS = 1827;

/**
 * What a person has the reports set to: the tab, the period (a ready span, or two days picked by hand), what the
 * expenses are narrowed to, and the trip whose lines are open.
 */
export type ReportsView = { tab: ReportName; preset: PeriodPreset; custom: ReportPeriod | null; filter: ExpensesFilter; openedTrip: number | null };

/** Where the reports open: the summary, this month, every expense. */
export const FIRST_VIEW: ReportsView = { tab: "summary", preset: "month", custom: null, filter: {}, openedTrip: null };

/**
 * The view the reports were left with, for as long as the page lives. A row of a report leads to the page of a trip,
 * of a driver or of a client, in another section; the person who comes back finds the tab and the period he left, not
 * the summary of this month. It is kept for one person in one company (`owner`: both ids): whoever signs in next in
 * the same window starts from the first view, and is never shown a filter by a truck of another company.
 */
let kept: { owner: string; view: ReportsView } | null = null;

export const reportsViewOf = (owner: string): ReportsView => (kept !== null && kept.owner === owner ? kept.view : FIRST_VIEW);

export function keepReportsView(owner: string, view: ReportsView): void {
  kept = { owner, view };
}

/**
 * Another span is picked. The days by hand start from the period that was on the screen (`shown`). The lines of a
 * trip are those of a period: with another one they are closed.
 */
export const withPreset = (view: ReportsView, preset: PeriodPreset, shown: ReportPeriod): ReportsView => ({
  ...view,
  preset,
  custom: preset === "custom" ? shown : view.custom,
  openedTrip: null,
});

/** Two good days are picked by hand. */
export const withCustom = (view: ReportsView, custom: ReportPeriod): ReportsView => ({ ...view, custom, openedTrip: null });

/** A truck of the report of the trucks opens the expenses of that truck, for the same period. */
export const withExpensesOf = (view: ReportsView, truckId: number): ReportsView => ({ ...view, tab: "expenses", filter: { truckId } });

/** The period of a view on a day: the ready span counted from that day, or the days picked by hand. */
export const periodOfView = (view: ReportsView, today: string): ReportPeriod =>
  view.preset === "custom" ? (view.custom ?? presetPeriod("month", today)) : presetPeriod(view.preset, today);

const pad = (value: number): string => String(value).padStart(2, "0");
const dayOf = (year: number, month: number, date: number): string => {
  // Month 0 is January; a month out of range and the date 0 roll over, as the calendar does.
  const at = new Date(Date.UTC(year, month, date));
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
};

/** A real day of the calendar written YYYY-MM-DD, from 1990 on (what the server takes). */
export function isDay(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return year >= 1990 && dayOf(year, month - 1, date) === text;
}

/**
 * The days of a preset, counted from the server's "today" (the business day of the company, not the clock of the
 * device): whole calendar spans, so "this month" on the 26th of November is the 1st to the 30th.
 */
export function presetPeriod(preset: Exclude<PeriodPreset, "custom">, today: string): ReportPeriod {
  const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1];
  if (preset === "month") return { from: dayOf(year, month, 1), to: dayOf(year, month + 1, 0) };
  if (preset === "lastMonth") return { from: dayOf(year, month - 1, 1), to: dayOf(year, month, 0) };
  if (preset === "quarter") {
    const first = month - (month % 3);
    return { from: dayOf(year, first, 1), to: dayOf(year, first + 3, 0) };
  }
  return { from: dayOf(year, 0, 1), to: dayOf(year, 11, 31) };
}

/** How many days a period holds, both ends inside. */
export function daysIn(period: ReportPeriod): number {
  const at = (day: string) => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
  return Math.round((at(period.to) - at(period.from)) / 86_400_000) + 1;
}

/**
 * What is wrong with two days picked by hand, as the text to show, or null when they make a period the server takes:
 * both real days, the first not after the last, no longer than five years.
 */
export function periodProblem(from: string, to: string): TextKey | null {
  if (!isDay(from) || !isDay(to)) return "reports.period.incomplete";
  if (from > to) return "error.bad_period";
  return daysIn({ from, to }) > PERIOD_MAX_DAYS ? "error.period_too_long" : null;
}

/** The reports that are of a period; the summary and the debts are of today. */
export const hasPeriod = (report: ReportName): boolean => report === "trucks" || report === "trips" || report === "expenses";

/**
 * The request for the file of a report: its period where it has one, the filters where it takes them, and the
 * language the person reads the app in. What a report does not take is left out: the server refuses it otherwise.
 */
export function exportRequest(report: ReportName, lang: Lang, period: ReportPeriod | null, filter: ExpensesFilter = {}): ExportRequest {
  const request: ExportRequest = { report, lang };
  if (hasPeriod(report) && period !== null) Object.assign(request, { from: period.from, to: period.to });
  if (report === "expenses") {
    if (filter.truckId !== undefined) request.truckId = filter.truckId;
    if (filter.driverId !== undefined) request.driverId = filter.driverId;
  }
  return request;
}

/**
 * How a file reaches the device.
 *
 *   telegramDownload   Telegram's own downloader (WebApp.downloadFile, Bot API 8.0): it asks the person and saves the
 *                      file where the phone keeps downloads. The web view of a Mini App saves nothing by itself.
 *   telegramLink       an older Telegram: the link is opened in the phone's browser (WebApp.openLink), which
 *                      downloads it. The browser has no session of the app, which is why the link carries a ticket.
 *   browser            an ordinary browser: it follows the link and saves the file.
 */
export type DownloadWay = "telegramDownload" | "telegramLink" | "browser";

export function downloadWay(device: { inTelegram: boolean; canDownloadFile: boolean; canOpenLink: boolean }): DownloadWay {
  if (!device.inTelegram) return "browser";
  if (device.canDownloadFile) return "telegramDownload";
  return device.canOpenLink ? "telegramLink" : "browser";
}

/** The link of the server (a path) as a whole address: Telegram's downloader and the phone's browser need one. */
export const absoluteUrl = (path: string, origin: string): string => new URL(path, origin).toString();

/** Whether a figure is below zero, is nothing, or is above: for the color and the word beside it. */
export function signOf(minor: string): -1 | 0 | 1 {
  if (/^-?0*$/.test(minor)) return 0;
  return minor.startsWith("-") ? -1 : 1;
}

/** What a figure of expense takes off a profit, as a signed figure to show: an expense of 500 reads as minus 500. */
export function negated(minor: string): string {
  if (signOf(minor) === 0) return "0";
  return minor.startsWith("-") ? minor.slice(1) : `-${minor}`;
}

/** The one currency a sum is in, or null when it is in several (or in none): only then is its own amount shown. */
export const singleCurrency = (amounts: readonly ReportMoney[]): ReportMoney | null => (amounts.length === 1 ? amounts[0]! : null);

/** The key of the word for a line under a trip. */
export const tripRowKey = (kind: TripRow["kind"]): TextKey => `reports.row.${kind}`;
