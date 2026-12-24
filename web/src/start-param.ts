import type { SectionKey } from "./sections";
import { telegramLaunchData } from "./telegram";

/**
 * Where the app is asked to open. The bot's notifications to the owner carry a link into the Mini App,
 * "t.me/<bot>?startapp=<code>", and Telegram hands the code to the page the same way it hands an invite code: in its
 * signed launch data (the field `start_param`) and in the address (`tgWebAppStartParam`). The codes of this file say a
 * screen, never a secret:
 *
 *   trip-<id>     the page of a trip (a driver closed it and it waits for confirmation)
 *   driver-<id>   the page of a driver (his wallet went below zero)
 *   client-<id>   the page of a client (a load is not paid in time)
 *   truck-<id>    the page of a truck
 *   build-<id>    the form of a new trip of a truck
 *   requests, desk, road, wallet, coupons
 *                 a screen with no page of its own: what waits for the owner, the desk of the office, the trip, the
 *                 wallet and the coupons of the driver
 *   desks, drivers, fuel
 *                 the same, opened by the first screen of the owner: his desks, his drivers, his diesel
 *
 * An invite code is 22 characters or more of another alphabet (invite-code.ts), so the two are never taken for each
 * other: a start parameter that is one of these is not an invite, and an invite is none of these.
 */

/** The section of a screen that is named without an id. */
const SCREENS = { requests: "cash", desk: "desk", road: "road", wallet: "wallet", coupons: "road", desks: "cash", drivers: "cash", fuel: "fuel", tank: "fuel" } as const satisfies Record<string, SectionKey>;

type PageKind = "trip" | "driver" | "client" | "truck" | "build";
export type StartTarget = { kind: PageKind; id: number } | { kind: keyof typeof SCREENS };

/** The longest id a link names is twelve digits: with its word in front, a code stays shorter than any invite code. */
const TARGET = /^(trip|driver|client|truck|build)-([1-9][0-9]{0,11})$/;

/** The screen a code names, or null when the text is no such code. */
export function parseStartTarget(code: string | null | undefined): StartTarget | null {
  if (typeof code === "string" && Object.hasOwn(SCREENS, code)) return { kind: code as keyof typeof SCREENS };
  const match = typeof code === "string" ? TARGET.exec(code) : null;
  return match ? { kind: match[1] as PageKind, id: Number(match[2]) } : null;
}

/**
 * The screen the page was opened for, or null: from Telegram's launch data first, then from the address Telegram
 * opened (the query, then the fragment). The same places, in the same order, as the invite code is looked for in.
 */
export function startTargetFrom(url: string, launchData: string | null): StartTarget | null {
  const found: Array<string | null> = [];
  if (launchData) found.push(new URLSearchParams(launchData).get("start_param"));
  try {
    const address = new URL(url);
    found.push(address.searchParams.get("tgWebAppStartParam"));
    found.push(new URLSearchParams(address.hash.replace(/^#/, "")).get("tgWebAppStartParam"));
  } catch {
    // an address that cannot be read names no screen
  }
  for (const code of found) {
    const target = parseStartTarget(code);
    if (target !== null) return target;
  }
  return null;
}

/** The section a target is in. */
const SECTION_OF: Record<StartTarget["kind"], SectionKey> = { ...SCREENS, trip: "trips", driver: "cash", client: "reports", truck: "reports", build: "trips" };

/**
 * The section to open for a target, or null when the person has no such section (a driver who was sent the owner's
 * link): the app then opens where it always does.
 */
export function sectionOfTarget(target: StartTarget | null, sections: readonly SectionKey[]): SectionKey | null {
  if (target === null) return null;
  const section = SECTION_OF[target.kind];
  return sections.includes(section) ? section : null;
}

const KEY = "safar.open";
let pending: StartTarget | null | undefined;

/**
 * The screen to open once the person is in, or null. Read once, when the page starts, and kept for this tab: it is
 * still there when the sign-in through Telegram's button comes back.
 */
export function pendingTarget(): StartTarget | null {
  if (pending !== undefined) return pending;
  pending = null;
  try {
    const found = startTargetFrom(window.location.href, telegramLaunchData());
    if (found !== null) {
      pending = found;
      try {
        sessionStorage.setItem(KEY, "id" in found ? `${found.kind}-${found.id}` : found.kind);
      } catch {
        // not kept: it lasts as long as the page does
      }
    } else {
      pending = parseStartTarget(sessionStorage.getItem(KEY));
    }
  } catch {
    // no address, no storage: whatever was found so far is what there is
  }
  return pending;
}

/** The screen was opened: the link has done its work, and the next visit opens where the app always does. */
export function forgetTarget() {
  pending = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing was kept
  }
}
