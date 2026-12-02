import type { MyTripSummary, Role, Salary, TripStatus } from "./api";
import type { TextKey } from "./i18n";
import { isNegative, isZero } from "./payments";
import { isOpenTrip, parseOdometer } from "./trips";

/**
 * What the screens of the closing of a trip and of the salaries work out, kept apart from the screens so it can be
 * tested: who may still write into a trip, what a person typed as the odometer at its end, how a list of trips puts
 * those that wait for the owner first, and how a salary reads when it is owed, settled, or owed back.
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

/** What the filter of the list of trips offers, in the order of its chips: the trips that wait for the owner come first. */
export const TRIP_FILTERS = ["closed_by_driver", "all", "in_transit", "created", "confirmed"] as const;
export type TripFilter = (typeof TRIP_FILTERS)[number];

/** The statuses a filter asks the server for; none for "all". */
export const filterStatuses = (filter: TripFilter): TripStatus[] | undefined => (filter === "all" ? undefined : [filter]);

/**
 * A list of trips with those that wait for the owner's confirmation first, each group in the order it came in.
 * `waiting` are the trips known to wait (the list of all of them, read apart): they lead, and a trip of the page that
 * is among them, or waits itself, is not shown a second time.
 */
export function waitingFirst<T extends { id: number; status: TripStatus }>(waiting: readonly T[], page: readonly T[]): T[] {
  const leading = new Set(waiting.map((trip) => trip.id));
  return [...waiting, ...page.filter((trip) => !leading.has(trip.id) && trip.status !== "closed_by_driver")];
}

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

/** What the figure of a salary is called on the screens of the owner and of the driver, by what is left of it. */
export const salaryLabel = (salary: Pick<Salary, "payableUsdMinor">, mine: boolean): TextKey => {
  const state = salaryState(salary);
  if (mine) return state === "debt" ? "mySalary.debt" : state === "settled" ? "mySalary.settled" : "mySalary.payable";
  return state === "debt" ? "salary.debt" : "salary.payable";
};

/** Whether a salary has anything to show at all: a driver nothing was ever accrued to or paid sees no card of it. */
export const hasSalary = (salary: Salary): boolean => !isZero(salary.accruedUsdMinor) || !isZero(salary.paidUsdMinor) || !isZero(salary.payableUsdMinor);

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
