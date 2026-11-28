import { parseAmount } from "./cash";

/**
 * What the screens of payments and debts work out, kept apart from the screens so it can be tested: the rate a
 * payment in another currency was made at, beside the reference rate of the day, and whether a manual allocation of
 * a payment may be sent.
 *
 * Nothing here is a JavaScript number with a fraction. Amounts are whole minor units as decimal strings, rates are
 * decimal strings; every sum and every division is done on whole numbers (BigInt), rounded half up where it must be.
 */

/** One side of a payment: what came, or what it settled. `exponent` is the number of digits the currency has after the point. */
export type Side = { currency: string; amountMinor: string; exponent: number };

/** Digits after the point of a rate in a hint: enough to tell 12 698.41 from 12 698.42 and 0.0105 from 0.0106. */
export const HINT_PLACES = 4;

const WHOLE = /^\d+$/;

/** `numerator / denominator` as a decimal string with `places` digits after the point, rounded half up. Both are whole and the denominator is above zero. */
export function divide(numerator: bigint, denominator: bigint, places: number): string {
  const scaled = (2n * numerator * 10n ** BigInt(places) + denominator) / (2n * denominator);
  const digits = scaled.toString().padStart(places + 1, "0");
  return places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** A decimal text ("12650.5", "1") as a whole number of 10^-8; null when it is no such text or stands for nothing. */
function scaledRate(text: string | null | undefined): bigint | null {
  const match = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(text ?? "");
  if (!match) return null;
  const scaled = BigInt(match[1]! + (match[2] ?? "").padEnd(8, "0"));
  return scaled === 0n ? null : scaled;
}

/**
 * What a payment in two currencies says about the rate, to show under its form: "1 `base` = `implied` `quote`" as the
 * two amounts make it, and "1 `base` = `reference` `quote`" by the reference rates of the day.
 *
 * The dollar is the base when it is one of the two (people here count soums and roubles per dollar). Otherwise the
 * base is the side with the smaller amount, so the rate reads as a number above one. `unitsPerUsd` gives the
 * reference rate of a currency on the day of the payment (units of it per US dollar; "1" for the dollar; null when
 * there is none): `reference` is then null as well.
 *
 * Null when there is nothing to say: one currency, or an amount that is not there yet.
 */
export function rateHint(received: Side, settled: Side, unitsPerUsd: (currency: string) => string | null): { base: string; quote: string; implied: string; reference: string | null } | null {
  if (received.currency === settled.currency) return null;
  if (!WHOLE.test(received.amountMinor) || !WHOLE.test(settled.amountMinor)) return null;
  // The two amounts in units of one size: minor units of a currency with as many digits as the longer of the two.
  const receivedUnits = BigInt(received.amountMinor) * 10n ** BigInt(settled.exponent);
  const settledUnits = BigInt(settled.amountMinor) * 10n ** BigInt(received.exponent);
  if (receivedUnits === 0n || settledUnits === 0n) return null;
  const receivedIsBase = received.currency === "USD" || (settled.currency !== "USD" && receivedUnits <= settledUnits);
  const [base, quote] = receivedIsBase ? [received, settled] : [settled, received];
  const [baseUnits, quoteUnits] = receivedIsBase ? [receivedUnits, settledUnits] : [settledUnits, receivedUnits];
  const [baseRate, quoteRate] = [scaledRate(base.currency === "USD" ? "1" : unitsPerUsd(base.currency)), scaledRate(quote.currency === "USD" ? "1" : unitsPerUsd(quote.currency))];
  return {
    base: base.currency,
    quote: quote.currency,
    implied: divide(quoteUnits, baseUnits, HINT_PLACES),
    reference: baseRate === null || quoteRate === null ? null : divide(quoteRate, baseRate, HINT_PLACES),
  };
}

/** A load in the form of a manual allocation: what it is in all, and what the person typed for this payment. */
export type AllocationRow = { loadId: string; amountMinor: string; text: string };

/**
 * What is wrong with a manual allocation, by the server's rules: an amount that is no amount ("bad_amount"), more
 * than the load is ("exceeds_load"), or more in all than the payment settled ("exceeds_payment").
 */
export type AllocationProblem = "bad_amount" | "exceeds_load" | "exceeds_payment";

/**
 * A manual allocation as it stands in the form. `allocatedMinor` is the sum of the amounts that could be read, and
 * `remainderMinor` what is left of the payment after them (below zero when too much is given out): shown while the
 * person types. `allocations` is what is sent when nothing is wrong: the loads with an amount, in the order of the
 * form. `problem` is the first thing to correct, and `loadId` the line it is in (null: the sum).
 */
export type AllocationCheck = {
  allocations: Array<{ loadId: string; amountMinor: string }>;
  allocatedMinor: string;
  remainderMinor: string;
  problem: AllocationProblem | null;
  loadId: string | null;
};

/** Nothing typed, or a zero of any spelling ("0", "0,00"): the load gets nothing of this payment. */
const isNothing = (text: string): boolean => /^[\s0.,]*$/.test(text);

/**
 * Checks a manual allocation of a payment that settled `settledMinor`, in a currency with `exponent` digits after the
 * point. A line left empty (or zero) gives its load nothing. A line may give a load up to its whole amount: what other
 * payments hold of it beyond the room left makes way on the server.
 */
export function checkAllocation(settledMinor: string, exponent: number, rows: readonly AllocationRow[]): AllocationCheck {
  const allocations: Array<{ loadId: string; amountMinor: string }> = [];
  let allocated = 0n;
  let problem: AllocationProblem | null = null;
  let loadId: string | null = null;
  for (const row of rows) {
    if (isNothing(row.text)) continue;
    const amountMinor = parseAmount(row.text, exponent);
    if (amountMinor === null) {
      // What cannot be read is not counted; the line is the one to correct.
      if (problem === null) [problem, loadId] = ["bad_amount", row.loadId];
      continue;
    }
    if (BigInt(amountMinor) > BigInt(row.amountMinor) && problem === null) [problem, loadId] = ["exceeds_load", row.loadId];
    allocations.push({ loadId: row.loadId, amountMinor });
    allocated += BigInt(amountMinor);
  }
  const remainder = BigInt(settledMinor) - allocated;
  if (remainder < 0n && problem === null) problem = "exceeds_payment";
  return { allocations, allocatedMinor: allocated.toString(), remainderMinor: remainder.toString(), problem, loadId };
}

/** How a load is paid, by the server's rule: nothing of it, a part, all of it. */
export function paymentStatusOf(amountMinor: string, paidMinor: string): "unpaid" | "partial" | "paid" {
  const paid = BigInt(paidMinor);
  if (paid <= 0n) return "unpaid";
  return paid < BigInt(amountMinor) ? "partial" : "paid";
}

/** Whether minor units of the server stand for nothing at all ("0", "-0", "000"). */
export const isZero = (minor: string): boolean => /^-?0*$/.test(minor);

/** Whether minor units of the server are below zero. */
export const isNegative = (minor: string): boolean => minor.startsWith("-") && !isZero(minor);
