/**
 * Business days. A day of the accounts is a calendar date, written "YYYY-MM-DD", in the time zone of the
 * installation (TIME_ZONE, "Asia/Tashkent" unless set): what "today" is does not depend on where the server runs.
 */

export const DEFAULT_TIME_ZONE = "Asia/Tashkent";

/** How a day looks in a request: the pattern for the JSON schemas. `isDay` says whether it is a date at all. */
export const DAY_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Throws a RangeError when `timeZone` is not a time zone the system knows ("Asia/Tashkent", "UTC"). */
function formatterOf(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit" });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Whether the system knows the time zone by this name. */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatterOf(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The business day a moment falls on: the calendar date of that moment in the time zone. */
export function businessDay(at: Date, timeZone: string = DEFAULT_TIME_ZONE): string {
  const parts = formatterOf(timeZone).formatToParts(at);
  const part = (type: "year" | "month" | "day") => parts.find((item) => item.type === type)!.value;
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
}

/**
 * Whether the text is a day: "YYYY-MM-DD", a date the calendar has (no 30th of February), of this century or the
 * last years of the one before. Nothing the app keeps is older, and PostgreSQL knows no year 0000.
 */
export function isDay(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1990) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The day `days` days before a day ("2026-03-01" and 1 give "2026-02-28"). */
export function daysBefore(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! - days)).toISOString().slice(0, 10);
}
