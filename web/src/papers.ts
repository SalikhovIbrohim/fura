/** What an insurance costs by months, as the form tells it before it is written; the server counts the same (server/src/papers.ts). */

const DAY_MS = 86_400_000;
const DAYS_IN_MONTH = 30.44;

/** The same day of the next year; the 29th of February becomes the 28th. */
export const yearFrom = (day: string): string => `${Number(day.slice(0, 4)) + 1}${day.slice(4) === "-02-29" ? "-02-28" : day.slice(4)}`;

/** From which day the new term is a cost, and by how many months: the old one is let to end first. Null when the new day is not after that. */
export function costMonths(was: string | null, paidOn: string, until: string): { from: string; count: number } | null {
  const from = was !== null && was >= paidOn ? new Date(Date.parse(was) + DAY_MS).toISOString().slice(0, 10) : paidOn;
  if (until < from) return null;
  return { from, count: Math.max(1, Math.round((Date.parse(until) - Date.parse(from)) / DAY_MS / DAYS_IN_MONTH)) };
}

/** One part of a sum, to the nearest minor unit. */
export const partOf = (amountMinor: string, count: number): string => ((BigInt(amountMinor) * 2n + BigInt(count)) / (2n * BigInt(count))).toString();
