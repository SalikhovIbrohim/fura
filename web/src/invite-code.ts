import { parseStartTarget } from "./start-param";
import { telegramLaunchData } from "./telegram";

/**
 * A person comes to the app by a personal invite link. The link carries a code, and the code reaches the page in one
 * of three ways: Telegram opens the Mini App by "t.me/<bot>?startapp=<code>" and puts the code into its signed launch
 * data (the field `start_param`) and into the address (`tgWebAppStartParam`); a browser opens "/?invite=<code>".
 * The code goes to the server with the sign-in, and the server says whether it is any good.
 *
 * Telegram's start parameter has a second use: the bot's notifications open the app on a screen ("trip-41", see
 * start-param.ts). Such a code is not an invite and is passed over here, as anything else that is no invite code is.
 */

/** What a code looks like (the server's rule): anything else in those places is not an invite. */
const CODE = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * The invite code the page was opened with, or null: from Telegram's launch data first, then from the address
 * Telegram opened, then from "?invite=" of an ordinary link.
 */
export function inviteCodeFrom(url: string, launchData: string | null): string | null {
  const found: Array<string | null> = [];
  if (launchData) found.push(new URLSearchParams(launchData).get("start_param"));
  try {
    const address = new URL(url);
    found.push(address.searchParams.get("tgWebAppStartParam"));
    found.push(new URLSearchParams(address.hash.replace(/^#/, "")).get("tgWebAppStartParam"));
    found.push(address.searchParams.get("invite"));
  } catch {
    // an address that cannot be read carries no invite
  }
  return found.find((code) => code !== null && CODE.test(code) && parseStartTarget(code) === null) ?? null;
}

/**
 * The address without "?invite=", as a path for `history.replaceState` (the rest of the query and the fragment, where
 * Telegram keeps its launch data, stay). Null when there is nothing to remove.
 */
export function withoutInviteParam(url: string): string | null {
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return null;
  }
  if (!address.searchParams.has("invite")) return null;
  address.searchParams.delete("invite");
  return `${address.pathname}${address.search}${address.hash}`;
}

const KEY = "safar.invite";
let invite: string | null | undefined;

/**
 * The invite code to send with the sign-in, or null. Read once, when the page starts: the code leaves the address
 * bar (a secret has no place in a screenshot or in a copied address) and is kept for this tab, so it is still there
 * when the sign-in through Telegram's button comes back.
 */
export function pendingInvite(): string | null {
  if (invite !== undefined) return invite;
  invite = null;
  try {
    const found = inviteCodeFrom(window.location.href, telegramLaunchData());
    const cleaned = withoutInviteParam(window.location.href);
    if (cleaned !== null) window.history.replaceState(window.history.state, "", cleaned);
    if (found !== null) {
      invite = found;
      try {
        sessionStorage.setItem(KEY, found);
      } catch {
        // not kept: it lasts as long as the page does
      }
    } else {
      const kept = sessionStorage.getItem(KEY);
      if (kept !== null && CODE.test(kept)) invite = kept;
    }
  } catch {
    // no address, no storage: whatever was found so far is what there is
  }
  return invite;
}

/** The invite went to the server with a sign-in that let the person in: it has done its work, and is not sent again. */
export function forgetInvite() {
  invite = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing was kept
  }
}

/**
 * Whether a browser may first ask the server if an earlier sign-in still stands. Not with an invite in hand: a
 * session kept from before (maybe in another company) would let the person in without the code ever being sent, and
 * the invite would be lost. The person signs in again, and the sign-in carries the code.
 */
export function mayRestoreSession(invite: string | null): boolean {
  return invite === null;
}

/**
 * A sign-in that carries the pending invite. The invite is forgotten only when this very request, with the code in
 * it, let the person in: a session that merely still stood, or a sign-in that failed, leaves it for the next try.
 */
export async function signInWithInvite<Result>(
  send: (invite: string | null) => Promise<Result>,
  read: () => string | null = pendingInvite,
  forget: () => void = forgetInvite,
): Promise<Result> {
  const code = read();
  const result = await send(code);
  // Only the code that was sent: nothing newer is thrown away.
  if (code !== null && read() === code) forget();
  return result;
}
