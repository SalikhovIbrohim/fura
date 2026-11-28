/**
 * Money on the screen and on the wire. The server keeps whole minor units (US cents here); a person reads and types
 * dollars. Nothing in between is a fraction: the text is taken apart by its digits, never multiplied as a decimal
 * (0.29 * 100 is 28.999999999999996 to a computer).
 */

/** The largest amount the reference lists take: a hundred million dollars, in cents. */
export const MAX_CENTS = 10_000_000_000;

/**
 * The cents of an amount in dollars as a person typed it: "300", "300.5", "300,50", "1 500". Spaces between the
 * digits are dropped, a comma is a decimal point. Null when it is not an amount: empty, negative, letters, more than
 * two digits of cents, more than the server takes.
 */
export function dollarsToCents(text: string): number | null {
  const match = /^(\d{1,12})(?:[.,](\d{1,2}))?$/.exec(text.replace(/\s+/g, ""));
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents > MAX_CENTS ? null : cents;
}

/** Cents as dollars for a field a person edits: "300" for whole dollars, "300.50" otherwise. */
export function centsToDollars(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const rest = cents % 100;
  return rest === 0 ? String(whole) : `${whole}.${String(rest).padStart(2, "0")}`;
}

/** Cents as dollars to read: thousands apart ("1 500", "12 345.50"), by a space that does not break the line. */
export function formatDollars(cents: number): string {
  return centsToDollars(cents).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}
