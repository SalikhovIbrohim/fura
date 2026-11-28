/**
 * Exchange rates on the screen and on the wire. The server keeps a rate as a decimal string with eight digits after
 * the point ("12650.00000000": units of a currency per US dollar); a person reads "12 650" and types "12650,5".
 * The text is taken apart by its digits and never made a number: a rate has up to twenty significant digits, and a
 * JavaScript number keeps sixteen.
 */

/** Digits before and after the point that the server takes. */
const WHOLE_DIGITS = 12;
const FRACTION_DIGITS = 8;

const PLAIN = new RegExp(`^(\\d{1,${WHOLE_DIGITS}})(?:\\.(\\d{1,${FRACTION_DIGITS}}))?$`);

/** A decimal text without the zeros that say nothing: "012650.50" is "12650.5", "7.000" is "7", "0.50" is "0.5". */
function trimZeros(whole: string, fraction: string): string {
  const head = whole.replace(/^0+(?=\d)/, "");
  const tail = fraction.replace(/0+$/, "");
  return tail === "" ? head : `${head}.${tail}`;
}

/**
 * A rate as a person typed it, as the server takes it: "12650", "12 650,5", "86.99539234". Blanks between the
 * digits are dropped, and a comma is a decimal point as well as a dot. Null when it is not a rate: empty, zero,
 * negative, letters, two points, more than eight digits after the point or twelve before it.
 */
export function parseRate(text: string): string | null {
  const match = PLAIN.exec(text.replace(/\s+/g, "").replace(",", "."));
  if (!match) return null;
  const rate = trimZeros(match[1]!, match[2] ?? "");
  return rate === "0" ? null : rate;
}

/** A rate of the server for the field a person edits: without the zeros at its end, the digits not grouped ("12650.5"). */
export function rateToInput(rate: string): string {
  const [whole = "0", fraction = ""] = rate.split(".");
  return trimZeros(whole, fraction);
}

/**
 * A rate of the server to read: without the zeros at its end, the thousands apart by a space that does not break the
 * line ("12 650", "12 650.5", "86.99539234", "0.00012"). The digits after the point are not grouped.
 */
export function formatRate(rate: string): string {
  const [whole = "0", fraction] = rateToInput(rate).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, "\u{A0}");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

/**
 * Whether rates the server answered with are those of the day the screen is on now. An answer can be slow (the bank
 * is waited for up to ten seconds) and the person may have picked another day meanwhile: rates of one day are never
 * shown under the date of another.
 */
export const isOfDay = (answer: { day: string }, dayOnScreen: string): boolean => answer.day === dayOnScreen;

/** A day of the server ("2026-11-26") as people here write it: "26.11.2026". */
export function dayText(day: string): string {
  const [year, month, date] = day.split("-");
  return `${date}.${month}.${year}`;
}

/** A moment of the server (an ISO timestamp) as a date and a time of this place: "26.11.2026 12:05". Empty when it is not a moment. */
export function momentText(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const two = (part: number) => String(part).padStart(2, "0");
  return `${two(at.getDate())}.${two(at.getMonth() + 1)}.${at.getFullYear()} ${two(at.getHours())}:${two(at.getMinutes())}`;
}
