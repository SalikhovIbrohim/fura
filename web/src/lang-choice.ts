import { isLang, type Lang } from "./i18n";

/**
 * The language a person picked with their own hand before signing in (on the sign-in or the "no access" screen), kept
 * on the device until the server has it. It outlives a reload and the wait for an admin to give access, so the choice
 * is still there at the first sign-in that succeeds.
 */
const CHOSEN_KEY = "safar.lang.chosen";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function store(): Store | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function chosenLang(from: Store | null = store()): Lang | null {
  try {
    const kept = from?.getItem(CHOSEN_KEY);
    return isLang(kept) ? kept : null;
  } catch {
    return null;
  }
}

export function rememberChosenLang(lang: Lang, to: Store | null = store()): void {
  try {
    to?.setItem(CHOSEN_KEY, lang);
  } catch {
    // not kept: the choice lives as long as this page does
  }
}

export function forgetChosenLang(from: Store | null = store()): void {
  try {
    from?.removeItem(CHOSEN_KEY);
  } catch {
    // nothing was kept
  }
}

/**
 * The language to show once the server has said who signed in, and whether the server has to be told.
 *
 * A choice made on this device before the sign-in wins and is sent to the server. Without one the server's language
 * wins: it is the choice the person made earlier, here or on another device, and a guess (Telegram's or the browser's
 * language) must never replace it.
 */
export function langAfterSignIn(serverLang: Lang, chosen: Lang | null): { lang: Lang; save: boolean } {
  if (chosen === null) return { lang: serverLang, save: false };
  return { lang: chosen, save: chosen !== serverLang };
}
