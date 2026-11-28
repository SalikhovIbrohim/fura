import type { Driver, Load, LoadInput, Trip, TripStatus, Truck } from "./api";
import type { Lang } from "./i18n";
import { localName } from "./reference";

/**
 * What the screens of trips work out, kept apart from the screens so it can be tested: who is free to take a new
 * trip, what a person typed into the fields of a trip, and what a correction of a load changes.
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

/**
 * What a correction of a load changes, by the server's rule: "money" when the amount, the currency or the day differ
 * (the old accrual is reversed and a new one written), "route" when only the cities do (the row changes, no
 * document), "none" when nothing does.
 */
export function loadChange(load: Load, input: Omit<LoadInput, "documentId">): "money" | "route" | "none" {
  if (input.amountMinor !== load.amountMinor || input.currency !== load.currency || input.loadDate !== load.loadDate) return "money";
  return input.fromCityId !== load.fromCity.id || input.toCityId !== load.toCity.id ? "route" : "none";
}

/** How a figure of US cents reads: a loss (below zero), a gain (above), or nothing at all. */
export function toneOf(minor: string): "loss" | "gain" | "none" {
  if (/^-0*[1-9]/.test(minor)) return "loss";
  return /[1-9]/.test(minor) ? "gain" : "none";
}
