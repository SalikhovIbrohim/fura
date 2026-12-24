import type { Driver, Load, Trip, TripExpense, TripStatus, Truck } from "./api";
import type { Lang, TextKey } from "./i18n";
import { localName } from "./reference";

/**
 * What the screens of trips work out, kept apart from the screens so it can be tested: who is free to take a new
 * trip, what a person typed into the fields of a trip, what a trip is doing, and what looks like a slip of a finger.
 */

/** The states in which a trip takes loads and expenses: the server's rule. */
export const OPEN_TRIP_STATUSES: readonly TripStatus[] = ["created", "in_transit"];

/** Whether loads and expenses of a trip in this state can still be added, corrected and cancelled. */
export const isOpenTrip = (status: TripStatus): boolean => OPEN_TRIP_STATUSES.includes(status);

/** The largest number a trip may be given: the server's limit. */
export const TRIP_NUMBER_MAX = 999_999;
/** The largest reading of an odometer the server takes, in kilometres. */
export const ODOMETER_MAX = 9_999_999;

type OnTheRoad = Pick<Trip, "truck" | "driver">;

/**
 * The trucks a trip may take: those in use that have no trip on the road (a truck has one trip in transit at most).
 * `keepId` is the truck the trip has already: it stays in the list whatever has become of it.
 */
export function freeTrucks(trucks: readonly Truck[], inTransit: readonly OnTheRoad[], keepId: number | null = null): Truck[] {
  const busy = new Set(inTransit.map((trip) => trip.truck.id));
  return trucks.filter((truck) => truck.id === keepId || (truck.isActive && !busy.has(truck.id)));
}

/** The drivers a trip may take: those in use that have no trip on the road, and the one the trip has already. */
export function freeDrivers(drivers: readonly Driver[], inTransit: readonly OnTheRoad[], keepId: number | null = null): Driver[] {
  const busy = new Set(inTransit.map((trip) => trip.driver.id));
  return drivers.filter((driver) => driver.id === keepId || (driver.isActive && !busy.has(driver.id)));
}

/** A whole number as a person typed it, blanks between the digits dropped; null when it is no whole number. */
function wholeNumber(text: string): number | null {
  const compact = text.replace(/\s+/g, "");
  return /^\d{1,9}$/.test(compact) ? Number(compact) : null;
}

/**
 * The reading of an odometer as a person typed it, in whole kilometres ("412000", "412 000"). Null when nothing was
 * typed (the field may be left empty); `false` when it is no reading: letters, a fraction, more than the server takes.
 */
export function parseOdometer(text: string): number | null | false {
  if (text.trim() === "") return null;
  const km = wholeNumber(text);
  return km === null || km > ODOMETER_MAX ? false : km;
}

/**
 * The number of a trip as a person typed it: a whole number from 1; `false` when it is none, and "limit" when it is a
 * number, but above the largest a trip may have (the person is told the limit, not that a number is wanted).
 */
export function parseTripNumber(text: string): number | false | "limit" {
  const compact = text.replace(/\s+/g, "");
  if (!/^\d+$/.test(compact) || /^0*$/.test(compact)) return false;
  const number = wholeNumber(compact.replace(/^0+/, ""));
  return number === null || number > TRIP_NUMBER_MAX ? "limit" : number;
}

/** The route of a load in the language of the screen: "Ташкент → Москва". */
export const routeText = (load: Pick<Load, "fromCity" | "toCity">, lang: Lang): string => `${localName(load.fromCity, lang)} → ${localName(load.toCity, lang)}`;

/** The states of the trips the first chip of the list shows: all that are not over. */
export const RUNNING_STATUSES: readonly TripStatus[] = ["closed_by_driver", "in_transit", "created"];

/** The chips over the list of trips, in their order. */
export const TRIP_FILTERS = ["all", "in_transit", "closed_by_driver", "created", "confirmed"] as const;
export type TripFilter = (typeof TRIP_FILTERS)[number];

/** The statuses a chip asks the server for. */
export const filterStatuses = (filter: TripFilter): readonly TripStatus[] => (filter === "all" ? RUNNING_STATUSES : [filter]);

/** Those that wait for the owner first, then the road, then the ones that have not left; the newest first within each. */
export const inTripOrder = <T extends Pick<Trip, "status" | "number">>(trips: readonly T[]): T[] =>
  [...trips].sort((a, b) => RUNNING_STATUSES.indexOf(a.status) - RUNNING_STATUSES.indexOf(b.status) || b.number - a.number);

export type TripState = { tone: "wait" | "go" | "plain"; key: TextKey; days?: number };

/** What a trip is doing, in a word or two: amber when somebody has to do something. */
export function tripState(trip: Pick<Trip, "status" | "loadsCount" | "quietDays" | "waits">): TripState {
  if (trip.status === "created") return trip.loadsCount === 0 ? { tone: "wait", key: "trip.state.empty" } : { tone: "plain", key: "trip.state.created" };
  if (trip.status === "in_transit") return trip.quietDays === null ? { tone: "go", key: "trip.state.road" } : { tone: "wait", key: "trip.state.quiet", days: trip.quietDays };
  if (trip.status === "confirmed") return { tone: "plain", key: "trip.state.done" };
  return { tone: "wait", key: `trip.state.${trip.waits ?? "confirm"}` };
}

/** "Баходир Юнусов" on a narrow card: "Баходир Ю." */
export function shortName(name: string): string {
  const [first = "", second] = name.trim().split(/\s+/);
  return second === undefined ? first : `${first} ${second[0]}.`;
}

/** The known towns a person may mean while he types, three at most; none once he has typed one of them. */
export function townHints(typed: string, towns: readonly string[]): string[] {
  const text = typed.trim().toLowerCase();
  if (text === "" || towns.some((town) => town.toLowerCase() === text)) return [];
  return towns.filter((town) => town.toLowerCase().startsWith(text)).slice(0, 3);
}

const DIGITS = /\D/g;
/** A phone as a person typed it, for writing down: nine digits are a number of Uzbekistan without its code. */
export const fullPhone = (typed: string): string => {
  const digits = typed.replace(DIGITS, "");
  return digits.length === 9 ? `+998${digits}` : `+${digits}`;
};

/** A phone to read, in the groups people say it in; one of a country with other groups stays as it is written. */
export function phoneText(phone: string): string {
  const digits = phone.replace(DIGITS, "");
  const groups = /^(998)(\d{2})(\d{3})(\d{2})(\d{2})$/.exec(digits) ?? /^(7)(\d{3})(\d{3})(\d{2})(\d{2})$/.exec(digits);
  return groups === null ? phone : `+${groups.slice(1).join("\u{A0}")}`;
}

/** What a load usually brings, in whole units of a currency: a price outside is asked about once more. */
const USUAL_PRICE: Record<string, readonly [number, number]> = { USD: [100, 30_000], UZS: [1_000_000, 400_000_000], RUB: [10_000, 3_000_000], KZT: [50_000, 15_000_000], BYN: [300, 100_000] };

/** Whether the price of a load looks like a slip of a finger: digits too few or too many. */
export function oddPrice(amountMinor: string, exponent: number, currency: string): boolean {
  const usual = USUAL_PRICE[currency];
  if (usual === undefined) return false;
  const whole = Number(BigInt(amountMinor) / 10n ** BigInt(exponent));
  return whole < usual[0] || whole > usual[1];
}

/** The salaries to offer as buttons (US cents): those of this driver first, then of the others; four at most, the small one first. `last` is what he had the last time. */
export function usualSalaries(trips: ReadonlyArray<Pick<Trip, "number" | "salaryMinor" | "driver">>, driverId: number): { last: string | null; offers: string[] } {
  const paid = [...trips].filter((trip) => trip.salaryMinor !== "0").sort((a, b) => b.number - a.number);
  const his = paid.filter((trip) => trip.driver.id === driverId).map((trip) => trip.salaryMinor);
  const offers = [...new Set([...his, ...paid.map((trip) => trip.salaryMinor)])].slice(0, 4).sort((a, b) => Number(a) - Number(b));
  return { last: his[0] ?? null, offers };
}

/** The expenses of a trip by their kind, the dearest first: what a page can show in a few lines. */
export function byCategory(expenses: readonly TripExpense[]): Array<{ category: TripExpense["category"]; expenses: TripExpense[]; usdMinor: string }> {
  const groups = new Map<number, TripExpense[]>();
  for (const expense of expenses) groups.set(expense.category.id, [...(groups.get(expense.category.id) ?? []), expense]);
  return [...groups.values()]
    .map((items) => ({ category: items[0]!.category, expenses: items, usdMinor: items.reduce((sum, item) => sum + BigInt(item.usdMinor), 0n).toString() }))
    .sort((a, b) => Number(BigInt(b.usdMinor) - BigInt(a.usdMinor)));
}

/** How long it took from one mark to the next: minutes, hours, or days once there are two of them. */
export function between(from: string, to: string): { key: TextKey; count: number } {
  const hours = Math.max(0, Date.parse(to) - Date.parse(from)) / 3_600_000;
  if (hours < 1) return { key: "way.minutes", count: Math.max(1, Math.round(hours * 60)) };
  return hours < 48 ? { key: "way.hours", count: Math.round(hours) } : { key: "way.days", count: Math.round(hours / 24) };
}

/** How a figure of US cents reads: a loss (below zero), a gain (above), or nothing at all. */
export function toneOf(minor: string): "loss" | "gain" | "none" {
  if (/^-0*[1-9]/.test(minor)) return "loss";
  return /[1-9]/.test(minor) ? "gain" : "none";
}
