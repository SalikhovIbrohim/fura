import type { MyTripSummary, Role, Salary, TripStatus } from "./api";
import type { TextKey } from "./i18n";
import { isNegative, isZero } from "./payments";
import { isOpenTrip, parseOdometer } from "./trips";

/**
 * What the screens of the closing of a trip and of the salaries work out, kept apart from the screens so it can be
 * tested: who may still write into a trip, what a person typed as the odometer at its end, and how a salary reads when it is owed, settled, or owed back.
 */

/**
 * Whether a member with this role adds to, corrects and cancels what a trip in this state holds (its loads, its
 * expenses of the cash desk, its advances): the server's rule. The owner while the trip is created or on the road;
 * once its driver has closed it, only the admin.
 */
export const mayWriteTrip = (status: TripStatus, role: Role): boolean => isOpenTrip(status) || role === "admin";

/**
 * The odometer at the end of a trip as a person typed it, in whole kilometres. "bad" when it is no reading at all
 * (nothing, letters, a fraction, more than any odometer shows); "below" when it is less than the reading at the start:
 * the truck did not drive backwards, a digit is wrong.
 */
export function endReading(text: string, startKm: number | null): number | "bad" | "below" {
  const km = parseOdometer(text);
  if (km === null || km === false) return "bad";
  return startKm !== null && km < startKm ? "below" : km;
}

/** The kilometres a trip covered, once both readings are there; null before. */
export const distanceKm = (trip: { odometerStartKm: number | null; odometerEndKm: number | null }): number | null =>
  trip.odometerStartKm === null || trip.odometerEndKm === null ? null : trip.odometerEndKm - trip.odometerStartKm;

/**
 * What is left of a salary, in a word: "payable" (the company owes the driver), "debt" (he was paid above what was
 * accrued, or a salary was corrected below what was paid: he owes the company), "settled" (nothing either way).
 */
export function salaryState(salary: Pick<Salary, "payableUsdMinor">): "payable" | "debt" | "settled" {
  if (isZero(salary.payableUsdMinor)) return "settled";
  return isNegative(salary.payableUsdMinor) ? "debt" : "payable";
}

/** An amount without its sign: a debt is shown as an amount, and the word beside it says whose it is. */
export const magnitude = (minor: string): string => minor.replace(/^-/, "");

/** What the figure of a salary is called on the owner's screens, by what is left of it. */
export const salaryLabel = (salary: Pick<Salary, "payableUsdMinor">): TextKey => (salaryState(salary) === "debt" ? "salary.debt" : "salary.payable");

/**
 * What the driver's screen says about the end of his trips, out of the list of his own (newest first): the trips he
 * closed that still wait for the owner, and the one that was confirmed last, while nothing newer than it waits or is
 * on the road (its salary is then the news).
 */
export function tripNews(trips: readonly MyTripSummary[]): { waiting: MyTripSummary[]; confirmed: MyTripSummary | null } {
  const waiting = trips.filter((trip) => trip.status === "closed_by_driver");
  const newest = trips.find((trip) => trip.status !== "created");
  return { waiting, confirmed: newest?.status === "confirmed" ? newest : null };
}
