import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TIME_ZONE, isTimeZone } from "./days.js";
import { DEFAULT_SHEETS_API_BASE } from "./sheets-api.js";
import { DEFAULT_API_BASE, isWebhookSecret } from "./telegram-bot.js";

export type Config = {
  host: string;
  port: number;
  databaseUrl: string;
  /**
   * The connection of the owner of the tables (MIGRATION_DATABASE_URL), in an installation with two roles: only the
   * migrations run as it. Unset: DATABASE_URL names the owner, and the server applies the migrations as that role.
   * A server kept apart from the owner's password does not have this either; it then refuses to start on a database
   * that waits for a migration (admin/app-role.ts).
   */
  migrationDatabaseUrl: string | undefined;
  /** NODE_ENV is "production": the session cookie is `SameSite=None; Secure; Partitioned` (HTTPS only). */
  production: boolean;
  /**
   * The origin browsers reach the app at, like "https://safar.example.com". Unset: every request's own Host (or
   * X-Forwarded-Host and X-Forwarded-Proto from a trusted proxy) says it. State-changing requests from another
   * origin are refused.
   */
  publicOrigin: string | undefined;
  /** Folder with the built web app, or undefined when there is none. */
  webDistDir: string | undefined;
  /** How many days a session lives without use. */
  sessionDays: number;
  /** Reverse proxies whose X-Forwarded-For is believed; undefined when none is trusted. */
  trustProxy: string[] | undefined;
  /** The token of the Telegram bot. Unset: signing in through Telegram answers "not configured". */
  telegramBotToken: string | undefined;
  /** The bot's username without "@", for the Telegram Login Widget in a browser. */
  telegramBotUsername: string | undefined;
  /**
   * The secret Telegram sends with every update of the bot (TELEGRAM_WEBHOOK_SECRET). Unset: one is derived from the
   * token of the bot, so nothing needs to be configured.
   */
  telegramWebhookSecret: string | undefined;
  /** Where the Bot API is: https://api.telegram.org unless TELEGRAM_API_BASE names a stand-in (a test, a local stub). */
  telegramApiBase: string;
  /**
   * Sign-in by a bare Telegram id, for local runs and tests: DEV_LOGIN=1 and NODE_ENV explicitly "development" or
   * "test". A server that forgot to set NODE_ENV never has it.
   */
  devLogin: boolean;
  /** The time zone whose calendar date is the business day: "today" for the rates and, later, for every document. */
  timeZone: string;
  /** Whether the server refreshes the rates from the bank on its own (RATES_AUTO_REFRESH=0 switches it off). */
  ratesAutoRefresh: boolean;
  /** Whether the server closes the months that have ended by itself (MONTH_CLOSE_AUTO=0 switches it off: the admin then closes them by hand). */
  monthCloseAuto: boolean;
  /**
   * How many whole days pass after the last day of a month before the server closes it by itself
   * (MONTH_CLOSE_GRACE_DAYS, 0 to 27, 5 unless said): the days in which what belongs to the month is still entered.
   */
  monthCloseGraceDays: number;
  /**
   * The key file of the Google service account that writes the mirror sheet (GOOGLE_SERVICE_ACCOUNT_FILE), a path
   * outside the repository. Unset: no company has a Google sheet, whatever its settings name.
   */
  googleServiceAccountFile: string | undefined;
  /** Where the Sheets API is: https://sheets.googleapis.com unless GOOGLE_SHEETS_API_BASE names a stand-in. For tests only. */
  googleApiBase: string;
  /** Where the tokens of the service account are asked for instead of what its key file says (GOOGLE_TOKEN_URL). For tests only. */
  googleTokenUrl: string | undefined;
  /** The hour of the business time zone from which the daily check of overdue loads runs (NOTIFY_HOUR, 0 to 23; 9 unless set). */
  notifyHour: number;
};

// server/src/config.ts and server/dist/config.js both sit two levels below the repo root.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const defaultWebDistDir = resolve(repoRoot, "web/dist");

/**
 * For local runs: reads the `.env` file at the repo root, when there is one. Variables that are already set win.
 * A server keeps its settings outside the repository and passes them itself (`node --env-file=...`).
 */
export function loadLocalEnvFile(): void {
  const file = resolve(repoRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Whether sign-in by a bare Telegram id may exist: asked for, in a run that says it is development or a test. */
export function devLoginAllowed(env: { DEV_LOGIN?: string; NODE_ENV?: string }): boolean {
  return env.DEV_LOGIN === "1" && (env.NODE_ENV === "development" || env.NODE_ENV === "test");
}

/** An origin as browsers write it in the Origin header ("https://host[:port]"), or null when the text is not one. */
export function parseOrigin(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.origin;
}

/** TELEGRAM_BOT_USERNAME without "@", or undefined when it is not set. Throws when it is not a bot's username. */
export function botUsernameOf(env: { TELEGRAM_BOT_USERNAME?: string }): string | undefined {
  const botUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, "") || undefined;
  if (botUsername !== undefined && !/^[A-Za-z0-9_]{3,64}$/.test(botUsername)) {
    throw new Error(`TELEGRAM_BOT_USERNAME must be the username of the bot, like safar_fleet_bot, got "${env.TELEGRAM_BOT_USERNAME}"`);
  }
  return botUsername;
}

/** PUBLIC_ORIGIN as an origin, or undefined when it is not set. Throws when it is anything but an origin. */
export function publicOriginOf(env: { PUBLIC_ORIGIN?: string }): string | undefined {
  const publicOriginText = env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || undefined;
  const publicOrigin = publicOriginText === undefined ? undefined : (parseOrigin(publicOriginText) ?? "");
  // Only the origin itself: a path, a query or a login in it is a mistake, not something to drop quietly.
  if (publicOrigin !== undefined && publicOrigin !== publicOriginText?.toLowerCase()) {
    throw new Error(`PUBLIC_ORIGIN must be the address of the app without a path, like https://safar.example.com, got "${env.PUBLIC_ORIGIN}"`);
  }
  return publicOrigin;
}

/** TELEGRAM_WEBHOOK_SECRET, or undefined when it is not set. Throws when it is not what Telegram takes as a secret. */
export function webhookSecretSettingOf(env: { TELEGRAM_WEBHOOK_SECRET?: string }): string | undefined {
  const secret = env.TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;
  // The value itself is not repeated: it is a secret.
  if (secret !== undefined && !isWebhookSecret(secret)) throw new Error("TELEGRAM_WEBHOOK_SECRET must be 1 to 256 characters of A-Z, a-z, 0-9, _ and -");
  return secret;
}

/** TELEGRAM_API_BASE as the address of the Bot API without a slash at the end; https://api.telegram.org when it is not set. */
export function telegramApiBaseOf(env: { TELEGRAM_API_BASE?: string }): string {
  const text = env.TELEGRAM_API_BASE?.trim().replace(/\/+$/, "") || undefined;
  if (text === undefined) return DEFAULT_API_BASE;
  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.search !== "" || url.hash !== "") {
    throw new Error(`TELEGRAM_API_BASE must be an http(s) address like ${DEFAULT_API_BASE}, got "${env.TELEGRAM_API_BASE}"`);
  }
  return text;
}

/** An http(s) address of a stand-in of one of Google's services, without a slash at the end; undefined when the variable is not set. */
export function googleAddressOf(name: "GOOGLE_SHEETS_API_BASE" | "GOOGLE_TOKEN_URL", value: string | undefined): string | undefined {
  const text = value?.trim().replace(/\/+$/, "") || undefined;
  if (text === undefined) return undefined;
  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.hash !== "") throw new Error(`${name} must be an http(s) address, got "${value}"`);
  return text;
}

/** The days after the end of a month in which it is still open, unless MONTH_CLOSE_GRACE_DAYS says otherwise. */
export const DEFAULT_MONTH_CLOSE_GRACE_DAYS = 5;
/** No more than this: the shortest month has 28 days, and a month is closed before the one after it has ended. */
export const MAX_MONTH_CLOSE_GRACE_DAYS = 27;

/** NOTIFY_HOUR as an hour of the day; 9 when it is not set. Throws when it is not one. */
export function notifyHourOf(env: { NOTIFY_HOUR?: string }): number {
  const text = env.NOTIFY_HOUR?.trim();
  if (!text) return 9;
  if (!/^(?:[0-9]|1[0-9]|2[0-3])$/.test(text)) throw new Error(`NOTIFY_HOUR must be an hour of the day, 0 to 23, got "${env.NOTIFY_HOUR}"`);
  return Number(text);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required (see .env.example)");
  }

  const port = env.PORT ? Number(env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a valid port number, got "${env.PORT}"`);
  }

  const sessionDays = env.SESSION_DAYS ? Number(env.SESSION_DAYS) : 90;
  if (!Number.isInteger(sessionDays) || sessionDays < 1 || sessionDays > 3650) {
    throw new Error(`SESSION_DAYS must be a whole number of days, got "${env.SESSION_DAYS}"`);
  }

  const trustedProxies = (env.TRUST_PROXY ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);

  const botUsername = botUsernameOf(env);

  const timeZone = env.TIME_ZONE?.trim() || DEFAULT_TIME_ZONE;
  if (!isTimeZone(timeZone)) {
    throw new Error(`TIME_ZONE must be the name of a time zone, like ${DEFAULT_TIME_ZONE}, got "${env.TIME_ZONE}"`);
  }

  const autoRefresh = env.RATES_AUTO_REFRESH?.trim() || "1";
  if (autoRefresh !== "0" && autoRefresh !== "1") {
    throw new Error(`RATES_AUTO_REFRESH must be 1 (refresh the rates from the bank) or 0 (do not), got "${env.RATES_AUTO_REFRESH}"`);
  }

  const monthClose = env.MONTH_CLOSE_AUTO?.trim() || "1";
  if (monthClose !== "0" && monthClose !== "1") {
    throw new Error(`MONTH_CLOSE_AUTO must be 1 (close the months that have ended) or 0 (do not), got "${env.MONTH_CLOSE_AUTO}"`);
  }

  const graceText = env.MONTH_CLOSE_GRACE_DAYS?.trim() || String(DEFAULT_MONTH_CLOSE_GRACE_DAYS);
  if (!/^(?:[0-9]|1[0-9]|2[0-7])$/.test(graceText)) {
    throw new Error(
      `MONTH_CLOSE_GRACE_DAYS must be a whole number of days from 0 (close a month as soon as its last day is over) to ${MAX_MONTH_CLOSE_GRACE_DAYS}, got "${env.MONTH_CLOSE_GRACE_DAYS}"`,
    );
  }

  const production = env.NODE_ENV === "production";
  const publicOrigin = publicOriginOf(env);
  const webDistDir = env.WEB_DIST_DIR ? resolve(env.WEB_DIST_DIR) : defaultWebDistDir;

  return {
    host: env.HOST ?? "127.0.0.1",
    port,
    databaseUrl,
    migrationDatabaseUrl: env.MIGRATION_DATABASE_URL?.trim() || undefined,
    production,
    publicOrigin,
    webDistDir: existsSync(webDistDir) ? webDistDir : undefined,
    sessionDays,
    trustProxy: trustedProxies.length > 0 ? trustedProxies : undefined,
    telegramBotToken: env.TELEGRAM_BOT_TOKEN?.trim() || undefined,
    telegramBotUsername: botUsername,
    telegramWebhookSecret: webhookSecretSettingOf(env),
    telegramApiBase: telegramApiBaseOf(env),
    devLogin: devLoginAllowed(env),
    timeZone,
    ratesAutoRefresh: autoRefresh === "1",
    monthCloseAuto: monthClose === "1",
    monthCloseGraceDays: Number(graceText),
    googleServiceAccountFile: env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim() || undefined,
    googleApiBase: googleAddressOf("GOOGLE_SHEETS_API_BASE", env.GOOGLE_SHEETS_API_BASE) ?? DEFAULT_SHEETS_API_BASE,
    googleTokenUrl: googleAddressOf("GOOGLE_TOKEN_URL", env.GOOGLE_TOKEN_URL),
    notifyHour: notifyHourOf(env),
  };
}
