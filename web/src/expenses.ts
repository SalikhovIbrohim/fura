import type { CashOperation, Exchange, ExchangeRate, Expense, ExpenseScope, MyTrip, OptionCategory, OptionGroup, Role } from "./api";
import type { TextKey } from "./i18n";
import { isZero, rateHint, type Side } from "./payments";
import { formatRate } from "./rates";

/**
 * What the screens of expenses and exchanges work out, kept apart from the screens so it can be tested: litres
 * between the text a person types and the thousandths the server keeps, what the driver's form offers and where the
 * server will put what he picks, the days he may date an entry, and the rate an exchange was made at beside the
 * reference rate of the day.
 *
 * Nothing here is a JavaScript number with a fraction: litres, amounts and rates are taken apart by their digits.
 */

/** The most litres the server takes: 999 999.999. */
const LITERS_WHOLE_DIGITS = 6;
const LITERS_FRACTION_DIGITS = 3;

/**
 * Litres as a person typed them, in thousandths of a litre as the server takes them: "45", "45,5", "412.125",
 * "1 200". Blanks between the digits are dropped, and a comma is a decimal point as well as a dot. Null when it is
 * not litres to record: empty, zero, negative, letters, two points, more than three digits after the point (a pump
 * shows no more), or more than the server takes.
 */
export function parseLiters(text: string): string | null {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(text.replace(/\s+/g, ""));
  if (!match) return null;
  const whole = match[1]!.replace(/^0+(?=\d)/, "");
  const fraction = match[2] ?? "";
  if (whole.length > LITERS_WHOLE_DIGITS || fraction.length > LITERS_FRACTION_DIGITS) return null;
  const milli = (whole + fraction.padEnd(LITERS_FRACTION_DIGITS, "0")).replace(/^0+(?=\d)/, "");
  return milli === "0" ? null : milli;
}

/** The whole litres and the digits after the point of thousandths of the server, the zeros that say nothing dropped; null when the text is not such. */
function litersParts(milli: string): { whole: string; fraction: string } | null {
  if (!/^\d+$/.test(milli)) return null;
  const digits = milli.replace(/^0+(?=\d)/, "").padStart(LITERS_FRACTION_DIGITS + 1, "0");
  return { whole: digits.slice(0, -LITERS_FRACTION_DIGITS), fraction: digits.slice(-LITERS_FRACTION_DIGITS).replace(/0+$/, "") };
}

/** Thousandths of a litre of the server as litres to read: "45.5", "412.125", "1 200" (thousands apart by a space that does not break the line). Empty when the text is not such. */
export function formatLiters(milli: string): string {
  const liters = litersParts(milli);
  if (liters === null) return "";
  const grouped = liters.whole.replace(/\B(?=(\d{3})+(?!\d))/g, "\u{A0}");
  return liters.fraction === "" ? grouped : `${grouped}.${liters.fraction}`;
}

/** Thousandths of a litre of the server for the field a person edits: the digits not grouped ("1200", "45.5"). */
export function litersToInput(milli: string): string {
  const liters = litersParts(milli);
  if (liters === null) return "";
  return liters.fraction === "" ? liters.whole : `${liters.whole}.${liters.fraction}`;
}

/**
 * The category an expense goes to, as the two lists of the driver's form have it: the line picked in the first, and,
 * when that line is a heading, the subcategory picked under it. Null while the choice is not made to its end.
 */
export function leafOf(groups: readonly OptionGroup[], categoryId: string, subcategoryId: string): OptionCategory | null {
  const group = groups.find((item) => String(item.id) === categoryId);
  if (!group) return null;
  if (group.subcategories.length === 0) return "scope" in group ? group : null;
  return group.subcategories.find((sub) => String(sub.id) === subcategoryId) ?? null;
}

/** Where a category sits in the two lists of the form: its line, and itself under that line when it is a subcategory. Null when the lists do not have it. */
export function placeInLists(groups: readonly OptionGroup[], leafId: number): { categoryId: string; subcategoryId: string } | null {
  for (const group of groups) {
    if (group.subcategories.length === 0 && group.id === leafId) return { categoryId: String(leafId), subcategoryId: "" };
    if (group.subcategories.some((sub) => sub.id === leafId)) return { categoryId: String(group.id), subcategoryId: String(leafId) };
  }
  return null;
}

/**
 * The lists of the form with one more line: the category an expense being corrected has, when the lists no longer
 * offer it (it was switched off, or is not the driver's to pick any more). The server lets an expense keep its
 * category, so the form shows what the expense says.
 */
export function withKept(groups: readonly OptionGroup[], kept: OptionCategory | null): OptionGroup[] {
  if (kept === null || placeInLists(groups, kept.id) !== null) return [...groups];
  return [...groups, { ...kept, subcategories: [] }];
}

/**
 * Where an expense of a category will go, said under the form before it is saved: the trip by its number and truck,
 * the truck alone, or the company. The server decides this (by the settings of the category and by whether the
 * driver is on the road); the form only repeats what the server said of each category.
 */
export function destinationOf(scope: ExpenseScope, trip: Pick<MyTrip, "number" | "truckPlate"> | null): { key: TextKey; params?: Record<string, string | number> } {
  if (scope === "trip" && trip) return { key: "expense.goes.trip", params: { number: trip.number, plate: trip.truckPlate } };
  if (scope === "truck" && trip) return { key: "expense.goes.truck", params: { plate: trip.truckPlate } };
  return { key: "expense.goes.company" };
}

/**
 * Where an expense that is recorded already stands, said on its card: the same three places, in words of what is and
 * not of what will be ("the expense will go to the trip" is for the form that has not saved it yet).
 */
export function placeOfRecorded(scope: ExpenseScope, trip: Pick<MyTrip, "number" | "truckPlate"> | null): { key: TextKey; params?: Record<string, string | number> } {
  if (scope === "trip" && trip) return { key: "expense.in.trip", params: { number: trip.number, plate: trip.truckPlate } };
  if (scope === "truck" && trip) return { key: "expense.in.truck", params: { plate: trip.truckPlate } };
  return { key: "expense.in.company" };
}

/** The day `days` days before a day of the server ("2026-03-01" and 1 give "2026-02-28"). */
function daysBefore(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! - days)).toISOString().slice(0, 10);
}

/** How many days the list of days of a form holds at most: a trip can be long, and the list is for today and the days just gone. */
export const DAY_CHOICES_MAX = 14;

/**
 * The days a driver may date an entry, newest first: today, yesterday and back to the earliest day the server
 * allows, fourteen at most. `keep` is the day an entry being corrected has: it is in the list whatever the bounds say
 * now, in its place by date.
 */
export function dayChoices(earliest: string, today: string, keep: string | null = null): string[] {
  const days: string[] = [];
  for (let back = 0; back < DAY_CHOICES_MAX; back++) {
    const day = daysBefore(today, back);
    if (day < earliest) break;
    days.push(day);
  }
  if (days.length === 0) days.push(today);
  if (keep !== null && !days.includes(keep)) days.push(keep);
  return days.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

/** What a day is called in the list: "today", "yesterday", or nothing special. */
export function dayName(day: string, today: string): "today" | "yesterday" | null {
  if (day === today) return "today";
  return day === daysBefore(today, 1) ? "yesterday" : null;
}

/** A rate as a line to read: "1 USD = 93 RUB", "1 RUB = 5.2526 KZT". */
export const rateLine = (base: string, quote: string, rate: string): string => `1\u{A0}${base} = ${formatRate(rate)}\u{A0}${quote}`;

/** A decimal text ("93.0000") as a whole number of its last digit, to compare two of the same number of digits after the point. */
const digitsOf = (decimal: string): bigint => BigInt(decimal.replace(".", ""));

/**
 * How the rate of an exchange compares with the reference rate, for the one who gave `given`: "worse" (he got less
 * than the reference rate gives), "better", or "same". When he gave the base currency, more of the other per unit is
 * better; when he gave the other one, less of it per unit is.
 */
export function rateTone(rate: Pick<ExchangeRate, "base" | "actual" | "reference">, given: string): "worse" | "better" | "same" {
  const [actual, reference] = [digitsOf(rate.actual), digitsOf(rate.reference)];
  if (actual === reference) return "same";
  return actual > reference === (rate.base === given) ? "better" : "worse";
}

/**
 * What the form of an exchange says under its fields: the rate the two amounts make and the reference rate of the
 * day, each as a line to read, and how the first compares with the second. Null while there is nothing to say: one
 * currency, or an amount that is not typed yet. `reference` and `tone` are null when the day has no reference rate
 * for one of the two currencies.
 */
export function exchangeHint(given: Side, got: Side, unitsPerUsd: (currency: string) => string | null): { implied: string; reference: string | null; tone: "worse" | "better" | "same" | null } | null {
  const hint = rateHint(given, got, unitsPerUsd);
  if (hint === null) return null;
  return {
    implied: rateLine(hint.base, hint.quote, hint.implied),
    reference: hint.reference === null ? null : rateLine(hint.base, hint.quote, hint.reference),
    tone: hint.reference === null ? null : rateTone({ base: hint.base, actual: hint.implied, reference: hint.reference }, given.currency),
  };
}

/**
 * Who, on the screens of the owner and the admin, corrects and cancels what a driver entered (an expense from his
 * wallet, an exchange): the admin alone. The driver corrects his own entries while his trip is on the road, and after
 * that only the admin does; the owner reads them (the server answers him 403).
 */
export const mayChangeDriverEntry = (role: Role): boolean => role === "admin";

/**
 * The line under the expenses of a trip: who corrects them, for the one who reads the page. The admin corrects every
 * one of them from the page; the owner those of the cash desk, while the trip is open (`open`; true unless said), and
 * nothing once its driver has closed it.
 */
export const tripExpensesHint = (role: Role, open = true): TextKey => (mayChangeDriverEntry(role) ? "trips.expenses.hint" : open ? "trips.expenses.hint.owner" : "trips.expenses.hint.closed");

/** What an exchange lost against the reference rate, in a word: a loss (above zero), a gain (below), or nothing. */
export function fxTone(fxUsdMinor: string): "loss" | "gain" | "none" {
  if (isZero(fxUsdMinor)) return "none";
  return fxUsdMinor.startsWith("-") ? "gain" : "loss";
}

/**
 * An expense a driver paid, in the shape the form of the cash desk corrects: its current document as an operation.
 * The amount is what it did to the wallet (below zero), the truck is said only when the expense is tied to a truck
 * and not to a trip, as the form expects.
 */
export function operationOfExpense(expense: Expense): CashOperation {
  return {
    id: expense.documentId,
    seq: "0",
    kind: expense.paidFrom === "wallet" ? "driver_expense" : "cash_expense",
    docDate: expense.docDate,
    currency: expense.currency,
    amountMinor: `-${expense.amountMinor}`,
    usdMinor: `-${expense.usdMinor}`,
    expenseId: expense.id,
    scope: expense.scope,
    category: expense.category,
    truck: expense.truck,
    trip: expense.trip,
    loadId: expense.loadId,
    paymentId: null,
    client: null,
    advanceId: null,
    driver: expense.driver,
    createdBy: expense.createdBy,
    createdAt: expense.createdAt,
    hiddenAt: expense.hiddenAt,
    hiddenBy: null,
    replacedBy: null,
    reverses: null,
  };
}

/** Whether an exchange names the currencies and the amounts a form shows: a correction that changes nothing is not sent. */
export function exchangeChanged(exchange: Pick<Exchange, "docDate" | "fromCurrency" | "fromAmountMinor" | "toCurrency" | "toAmountMinor">, input: { docDate: string; fromCurrency: string; fromAmountMinor: string; toCurrency: string; toAmountMinor: string }): boolean {
  return (
    input.docDate !== exchange.docDate || input.fromCurrency !== exchange.fromCurrency || input.fromAmountMinor !== exchange.fromAmountMinor || input.toCurrency !== exchange.toCurrency || input.toAmountMinor !== exchange.toAmountMinor
  );
}

const LAST_CURRENCY_KEY = "safar.driver.currency";

/**
 * The currency the driver used last on this device, when it is one of those he may pick now; otherwise the first of
 * them. A phone that keeps nothing (a private window, a full store) simply starts with the first.
 */
export function lastCurrency(codes: readonly string[], storage: Pick<Storage, "getItem"> | null = safeStorage()): string {
  let stored: string | null = null;
  try {
    stored = storage?.getItem(LAST_CURRENCY_KEY) ?? null;
  } catch {
    stored = null;
  }
  return stored !== null && codes.includes(stored) ? stored : (codes[0] ?? "");
}

/** Remembers the currency the driver has just used, for the next form on this device. */
export function rememberCurrency(code: string, storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try {
    storage?.setItem(LAST_CURRENCY_KEY, code);
  } catch {
    // Nothing is lost: the next form starts with the first currency.
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
