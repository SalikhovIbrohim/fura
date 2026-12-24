import type { Place } from "./api";
import { inTelegram, telegramLocation } from "./telegram";

/**
 * Where the phone is, asked once when the driver presses. Telegram asks the person in its own window and remembers the
 * answer; a browser, and a Telegram without that window, asks in the browser's way. The place is never typed or picked
 * by hand: when the phone gives none, there is no mark (docs/spec.md, section 21).
 */

/** Why there is no place: the person (or the phone) does not allow it, or it cannot be found now. */
export type NoPlace = "denied" | "unavailable";

const FIND_MS = 20_000;

const round = (value: number): number => Math.round(value * 1e6) / 1e6;
const placeOf = (lat: number, lng: number, accuracy: number | null | undefined): Place => ({ lat: round(lat), lng: round(lng), ...(accuracy != null && accuracy >= 0 && { accuracyM: Math.round(accuracy) }) });

function byBrowser(): Promise<Place | NoPlace> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) return resolve("unavailable");
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve(placeOf(coords.latitude, coords.longitude, coords.accuracy)),
      (error) => resolve(error.code === error.PERMISSION_DENIED ? "denied" : "unavailable"),
      { enableHighAccuracy: true, timeout: FIND_MS, maximumAge: 60_000 },
    );
  });
}

function byTelegram(): Promise<Place | NoPlace | null> {
  const manager = inTelegram() ? telegramLocation() : null;
  if (!manager) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("unavailable"), FIND_MS);
    const answer = (value: Place | NoPlace | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    const ask = () => (manager.isLocationAvailable ? manager.getLocation((found) => answer(found === null ? "denied" : placeOf(found.latitude, found.longitude, found.horizontal_accuracy))) : answer(null));
    try {
      if (manager.isInited) ask();
      else manager.init(ask);
    } catch {
      answer(null);
    }
  });
}

export const findPlace = async (): Promise<Place | NoPlace> => (await byTelegram()) ?? byBrowser();

/** The place if it is found soon; nothing otherwise: for a step that is not held up by it. */
export const placeWithin = (ms: number): Promise<Place | undefined> =>
  Promise.race([findPlace().then((found) => (typeof found === "string" ? undefined : found)), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))]);

/** Opens the settings of this app in Telegram, where the place is allowed again. False when there are none to open. */
export function openPlaceSettings(): boolean {
  const manager = inTelegram() ? telegramLocation() : null;
  if (!manager) return false;
  manager.openSettings();
  return true;
}
