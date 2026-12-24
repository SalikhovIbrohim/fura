import { useEffect, useRef, useSyncExternalStore } from "react";
import { onThemeApplied, setTelegramScheme, THEME_BACKGROUND } from "./theme";

/**
 * Telegram opens a Mini App with its launch data in the fragment of the address (#tgWebAppData=...). That is all the
 * app needs to sign in. Inside Telegram (and only there) the official script telegram-web-app.js is loaded as well, for
 * what the app asks of Telegram: the whole screen (Fullscreen), the margins of Telegram's buttons, the back button,
 * no closing by a swipe down, the colors of the bars. Without the script (no connection to telegram.org when the app
 * opened) the app still works, with Telegram's ordinary header.
 */
let launch: string | null | undefined;

/** The launch data that Telegram gave when it opened the app, or null when this is an ordinary browser. */
export function telegramLaunchData(): string | null {
  if (launch !== undefined) return launch;
  launch = null;
  try {
    const found = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("tgWebAppData");
    if (found) launch = found;
  } catch {
    // an address that cannot be read: an ordinary browser
  }
  return launch;
}

export const inTelegram = () => telegramLaunchData() !== null;

type Inset = { top: number; bottom: number; left: number; right: number };

/** What the app uses of window.Telegram.WebApp (the script describes much more). */
type WebApp = {
  platform: string;
  colorScheme: "light" | "dark";
  isFullscreen?: boolean;
  safeAreaInset?: Inset;
  contentSafeAreaInset?: Inset;
  isVersionAtLeast: (version: string) => boolean;
  ready: () => void;
  expand: () => void;
  requestFullscreen?: () => void;
  disableVerticalSwipes?: () => void;
  setHeaderColor: (color: string) => void;
  setBackgroundColor: (color: string) => void;
  setBottomBarColor?: (color: string) => void;
  openTelegramLink?: (url: string) => void;
  openLink?: (url: string, options?: { try_instant_view?: boolean }) => void;
  downloadFile?: (params: { url: string; file_name: string }, callback?: (accepted: boolean) => void) => void;
  onEvent: (event: string, handler: () => void) => void;
  LocationManager?: {
    isInited: boolean;
    isLocationAvailable: boolean;
    init: (callback?: () => void) => void;
    getLocation: (callback: (location: { latitude: number; longitude: number; horizontal_accuracy: number | null } | null) => void) => void;
    openSettings: () => void;
  };
  BackButton: { show: () => void; hide: () => void; onClick: (handler: () => void) => void; offClick: (handler: () => void) => void };
};

const SCRIPT = "https://telegram.org/js/telegram-web-app.js";
let webApp: WebApp | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Telegram's WebApp once the script is there (null before, and outside Telegram). */
function useWebApp(): WebApp | null {
  return useSyncExternalStore(subscribe, () => webApp);
}

const telegramWebApp = () => (window as unknown as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;

/**
 * Opens a "t.me" address (the page where a person picks a chat to send a link to). Inside Telegram, Telegram opens it
 * itself and the app stays where it is; in a browser it is a new tab. Call it from the handler of a press: a browser
 * opens no tab otherwise.
 */
export function openTelegramLink(url: string) {
  const app = webApp ?? telegramWebApp();
  if (app?.openTelegramLink) {
    try {
      app.openTelegramLink(url);
      return;
    } catch {
      // a Telegram too old for it: the ordinary way below
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * What this Telegram can do with a file: hand it to its own downloader (`downloadFile`, Bot API 8.0), or at least
 * open a link in the phone's browser (`openLink`). Nothing of either outside Telegram, or while its script is not there.
 */
export function telegramFileAbilities(): { canDownloadFile: boolean; canOpenLink: boolean } {
  const app = webApp ?? telegramWebApp();
  if (!app) return { canDownloadFile: false, canOpenLink: false };
  let recent = false;
  try {
    recent = app.isVersionAtLeast("8.0");
  } catch {
    // a Telegram that cannot say its version is an old one
  }
  return { canDownloadFile: recent && typeof app.downloadFile === "function", canOpenLink: typeof app.openLink === "function" };
}

/**
 * Hands a file to Telegram's downloader: Telegram asks the person and saves it. `url` is a whole https address the
 * downloader can fetch without the session of the app. False when this Telegram has no downloader (or refused the call).
 */
export function telegramDownloadFile(url: string, fileName: string): boolean {
  const app = webApp ?? telegramWebApp();
  if (!app?.downloadFile) return false;
  try {
    app.downloadFile({ url, file_name: fileName });
    return true;
  } catch {
    return false;
  }
}

/** Opens a link in the phone's browser, outside the Mini App. False when this Telegram cannot. */
export function telegramOpenLink(url: string): boolean {
  const app = webApp ?? telegramWebApp();
  if (!app?.openLink) return false;
  try {
    app.openLink(url);
    return true;
  } catch {
    return false;
  }
}

/** Telegram's own way to the place of the phone (8.0 and later); null when this Telegram has none. */
export function telegramLocation(): NonNullable<WebApp["LocationManager"]> | null {
  const app = webApp ?? telegramWebApp();
  return app?.LocationManager && app.isVersionAtLeast("8.0") ? app.LocationManager : null;
}

type Bridge = { postEvent?: (type: string, data: string) => void };

/** A message to Telegram without the script: what is needed when the script could not be loaded. */
function post(eventType: string, eventData: Record<string, never>) {
  try {
    const proxy = (window as unknown as { TelegramWebviewProxy?: Bridge }).TelegramWebviewProxy;
    if (proxy?.postEvent) {
      proxy.postEvent(eventType, JSON.stringify(eventData));
      return;
    }
    const external = (window as unknown as { external?: { notify?: (message: string) => void } }).external;
    if (external && typeof external.notify === "function") {
      external.notify(JSON.stringify({ eventType, eventData }));
      return;
    }
    // Telegram for the web and some desktop versions show the app in a frame of their own page.
    if (window.parent !== window) window.parent.postMessage(JSON.stringify({ eventType, eventData }), "*");
  } catch {
    // Telegram not there: nothing to tell
  }
}

/** The margins Telegram asks for in full screen: its own buttons at the top, the phone's bars, as CSS variables. */
function placeMargins(app: WebApp) {
  const root = document.documentElement;
  const full = app.isFullscreen === true;
  root.classList.toggle("tg-fullscreen", full);
  const none = { top: 0, bottom: 0, left: 0, right: 0 };
  const safe = app.safeAreaInset ?? none;
  const content = app.contentSafeAreaInset ?? none;
  root.style.setProperty("--tg-safe-top", `${full ? safe.top : 0}px`);
  root.style.setProperty("--tg-content-top", `${full ? content.top : 0}px`);
  root.style.setProperty("--tg-safe-bottom", `${safe.bottom}px`);
  root.style.setProperty("--tg-content-bottom", `${content.bottom}px`);
}

/** Telegram's script is there: the whole screen on a phone, the margins, the colors, the theme. */
function started(app: WebApp) {
  webApp = app;
  document.documentElement.classList.add("tg-app");
  app.ready();
  app.expand();
  const phone = ["ios", "android", "android_x"].includes(app.platform);
  if (phone && app.isVersionAtLeast("8.0")) app.requestFullscreen?.();
  // A swipe down scrolls the page; it does not close the app.
  if (app.isVersionAtLeast("7.7")) app.disableVerticalSwipes?.();
  placeMargins(app);
  for (const event of ["safeAreaChanged", "contentSafeAreaChanged", "fullscreenChanged", "viewportChanged"]) {
    app.onEvent(event, () => placeMargins(app));
  }
  setTelegramScheme(app.colorScheme);
  app.onEvent("themeChanged", () => setTelegramScheme(app.colorScheme));
  // Telegram's bars in the color of the page, in either theme.
  onThemeApplied((dark) => {
    const color = dark ? THEME_BACKGROUND.dark : THEME_BACKGROUND.light;
    try {
      app.setHeaderColor(color);
      app.setBackgroundColor(color);
      if (app.isVersionAtLeast("7.10")) app.setBottomBarColor?.(color);
    } catch {
      // an older Telegram: its own colors
    }
  });
  listeners.forEach((listener) => listener());
}

/** Inside Telegram: loads the official script, then sets the app up. Outside Telegram: nothing. */
export function startTelegram() {
  if (!inTelegram() || webApp) return;
  const existing = telegramWebApp();
  if (existing) {
    started(existing);
    return;
  }
  const script = document.createElement("script");
  script.src = SCRIPT;
  script.async = true;
  script.onload = () => {
    const app = telegramWebApp();
    if (app) started(app);
    else tellTelegramReady();
  };
  // No connection to telegram.org: the app is shown all the same, with Telegram's ordinary header.
  script.onerror = () => tellTelegramReady();
  document.head.appendChild(script);
}

/** Tells Telegram that the app is ready to be shown, and asks for the whole height of the window (without the script). */
function tellTelegramReady() {
  post("web_app_ready", {});
  post("web_app_expand", {});
}

/**
 * Who Telegram's back button belongs to, the last to ask on top: a section opened from the settings, and over it every
 * window that is open, the newest last. A press goes to the one on top; when that one is gone the button is the one's
 * below again, and with nobody left it is hidden.
 */
export type BackOwner = { back: () => void };
const backOwners: BackOwner[] = [];
let backShownBy: WebApp | null = null;
const backPressed = () => backOwners[backOwners.length - 1]?.back();

/** Puts the button in step with the stack: shown, with the one handler, while somebody owns it. */
function syncBackButton(app: WebApp | null) {
  if (!app) return;
  if (backOwners.length > 0 && backShownBy !== app) {
    app.BackButton.onClick(backPressed);
    app.BackButton.show();
    backShownBy = app;
  } else if (backOwners.length === 0 && backShownBy === app) {
    app.BackButton.offClick(backPressed);
    app.BackButton.hide();
    backShownBy = null;
  }
}

/** Takes the back button (on top of whoever has it); the answer gives it back. For the tests of the stack too. */
export function ownBackButton(owner: BackOwner, app: WebApp | null = webApp): () => void {
  backOwners.push(owner);
  syncBackButton(app);
  return () => {
    const at = backOwners.lastIndexOf(owner);
    if (at >= 0) backOwners.splice(at, 1);
    syncBackButton(app);
  };
}

/**
 * Telegram's own back button (at the top left) is this one's while `onBack` is given: a section opened from
 * the settings, a window that is open. Several may ask at once: the last to ask has it (see `ownBackButton`).
 */
export function useTelegramBackButton(onBack: (() => void) | undefined) {
  const app = useWebApp();
  const latest = useRef(onBack);
  latest.current = onBack;
  const shown = onBack !== undefined;
  useEffect(() => {
    if (!app || !shown) return;
    return ownBackButton({ back: () => latest.current?.() }, app);
  }, [app, shown]);
}
