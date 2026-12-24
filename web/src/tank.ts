import type { TankMove } from "./api";
import { magnitude } from "./cash";
import { formatLiters } from "./expenses";

/** The litres of a move with their sign, as a row shows them: "+3 000", "−300", "0". */
export function signedLiters(milli: string): string {
  const text = formatLiters(magnitude(milli));
  return /^-?0*$/.test(milli) ? text : `${milli.startsWith("-") ? "−" : "+"}${text}`;
}

/** What a litre costs, in minor units of a currency, to the nearest one; null while there is nothing to divide. */
export function literPrice(amountMinor: string | null, litersMilli: string | null): string | null {
  if (amountMinor === null || litersMilli === null || BigInt(litersMilli) <= 0n) return null;
  return ((BigInt(amountMinor) * 2000n + BigInt(litersMilli)) / (BigInt(litersMilli) * 2n)).toString();
}

/** The average price of a litre in the tank, in whole tens of sums; null without a rate or without diesel. */
export function averageInSums(usdMinor: string, litersMilli: string, unitsPerUsd: string | null): number | null {
  const liters = Number(litersMilli) / 1000;
  if (unitsPerUsd === null || liters <= 0) return null;
  return Math.round(((Number(usdMinor) / 100 / liters) * Number(unitsPerUsd)) / 10) * 10;
}

/** The difference between what was measured and what the books say, as it is shown while it is typed. */
export const differenceOf = (measuredMilli: string | null, bookMilli: string): string | null => (measuredMilli === null ? null : (BigInt(measuredMilli) - BigInt(bookMilli)).toString());

/**
 * Whether this person may take a move back: a purchase whose debt is paid is not cancelled before its payment, the
 * diesel of a trip its driver has closed and the opening balance are the admin's to correct.
 */
export function mayCancelMove(move: Pick<TankMove, "kind" | "cancelledAt" | "paidOn" | "trip">, role: string): boolean {
  if (move.cancelledAt !== null || move.paidOn !== null) return false;
  if (role === "admin") return true;
  return move.kind !== "opening" && (move.trip === null || move.trip.status === "created" || move.trip.status === "in_transit");
}
