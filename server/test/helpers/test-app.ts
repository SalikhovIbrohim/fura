import { randomBytes } from "node:crypto";
import pg from "pg";
import { addMember, createCompany, lockCompanyMembers, type Company, type Member, type Role } from "../../src/accounts.js";
import { AppRoleError, grantAppRole } from "../../src/admin/app-role.js";
import { buildApp } from "../../src/app.js";
import { withTransaction } from "../../src/db.js";
import { migrate } from "../../src/migrate.js";
import { bankStub, type BankStub } from "./bank.js";
import type { MonthEnd } from "../../src/month-end.js";
import type { OutboxRow, OutboxWorker } from "../../src/outbox.js";
import type { Queue } from "../../src/reports.js";
import { webhookSecretOf, webhookUrlOf } from "../../src/telegram-bot.js";
import { TEST_BOT_TOKEN, botStub, type BotStub } from "./bot.js";
import { googleStub, type GoogleStub } from "./google.js";

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://safar_test:safar_test@localhost:5432/postgres";

/**
 * SAFAR_TEST_APP_ROLE=1 (`npm run test:restricted -w server`): every application a test starts connects as the
 * restricted application role of an installation with two roles (src/admin/app-role.ts), not as the owner of the
 * tables. The role is made once for the run by test/helpers/restricted-setup.ts; here it gets its rights in each
 * throwaway database. What a test does to the database behind the application's back (`query`, a pool of its own on
 * `databaseUrl`) stays the owner's.
 */
export const RESTRICTED = process.env.SAFAR_TEST_APP_ROLE === "1";
export const TEST_APP_ROLE = "safar_test_app";

/** The same database as the application role reaches it. */
function asAppRole(ownerUrl: string): string {
  const parsed = new URL(ownerUrl);
  parsed.username = TEST_APP_ROLE;
  parsed.password = TEST_APP_ROLE;
  return parsed.toString();
}

/**
 * The connection an application under test uses for the database `ownerUrl` names: the owner's own, or, in a
 * restricted run, the application role's, which first gets its rights there (as `migrate` of the command line gives
 * them). A database that cannot be reached is left to the application to find out about.
 */
export async function appConnection(ownerUrl: string): Promise<string> {
  if (!RESTRICTED) return ownerUrl;
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1, connectionTimeoutMillis: 2_000 });
  owner.on("error", () => {});
  try {
    await grantAppRole(owner, TEST_APP_ROLE);
  } catch (error) {
    if (error instanceof AppRoleError) throw error;
    return ownerUrl;
  } finally {
    await owner.end().catch(() => {});
  }
  return asAppRole(ownerUrl);
}

export { TEST_BOT_TOKEN };

/** The address the app of a test takes for its own webhook when the test names no public origin. */
export const TEST_WEBHOOK_URL = "https://safar.test/api/telegram/webhook";

/** What the developer does with the admin commands, bound to this app's database. */
export type TestAdmin = {
  createCompany(name: string, appName?: string): Promise<Company>;
  addMember(companyId: number, telegramId: string | number, name: string, role: Role): Promise<Member>;
};

export type TestApp = {
  readonly baseUrl: string;
  readonly admin: TestAdmin;
  /** The throwaway database, for tests that need a connection of their own: the connection of the owner of the tables. */
  readonly databaseUrl: string;
  /**
   * The connection the application itself uses, for a test that starts a second application (or the command line) on
   * the same database. The same as `databaseUrl` unless the run is restricted (RESTRICTED): then the application role's.
   */
  readonly appDatabaseUrl: string;
  /** Runs SQL directly. Only for what the API cannot produce or show (storage-level properties). */
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<Row[]>;
  /** Moves the application's clock (sessions expire by it, Telegram's data is dated by it). */
  setNow(date: Date): void;
  /** The central bank as this app sees it: a stub, down until a test says what it answers. No test reaches the real one. */
  readonly bank: BankStub;
  /** The Bot API of Telegram as this app sees it: a stub that takes what the bot sends. No test reaches the real one. */
  readonly telegram: BotStub;
  /** Google as this app sees it: a stub that keeps spreadsheets in memory. No test reaches the real one. */
  readonly google: GoogleStub;
  /** The worker of the queue of the mirrors and of the notifications. No timer runs unless the test asked: a test calls `outbox.tick()`. */
  readonly outbox: OutboxWorker;
  /** The closing of the months. No timer runs unless the test asked: a test calls `monthEnd.tick()`. */
  readonly monthEnd: MonthEnd;
  /** Every route the application has registered: its method and its path as declared ("/api/trips/:id"). */
  readonly routes: ReadonlyArray<{ method: string; url: string }>;
  close(): Promise<void>;
};

type StartOptions = {
  /** Use this database instead of creating a fresh one (e.g. an unreachable one). */
  databaseUrl?: string;
  /**
   * With `databaseUrl`: the connection of the application itself, when the test made the two roles of the database
   * on its own (`databaseUrl` is then the owner's, for `query`). Nothing is granted here.
   */
  appDatabaseUrl?: string;
  webDistDir?: string;
  /** Run as a real server does (NODE_ENV=production): the cross-site session cookie, and no development sign-in. */
  production?: boolean;
  publicOrigin?: string;
  trustProxy?: string | string[];
  sessionDays?: number;
  /** The token of the Telegram bot; TEST_BOT_TOKEN unless said. `null` leaves Telegram sign-in unconfigured. */
  telegramBotToken?: string | null;
  telegramBotUsername?: string;
  /** The secret of the webhook; derived from the token of the bot unless said. */
  telegramWebhookSecret?: string;
  /**
   * What Telegram (the stub) has as the webhook of the bot when the app starts: "ours" (the address of this app, as
   * after the admin command set-webhook; the default, so the bot asks drivers for proofs), "none" (nothing was ever
   * registered: a fresh bot, or one another program reads by polling) or "other" (another address).
   */
  telegramWebhook?: "ours" | "none" | "other";
  /** Sign-in by a bare Telegram id: on unless said, it is how most tests sign in. Never on with `production`. */
  devLogin?: boolean;
  /** Gets the server's log lines, for tests that look at what is logged. */
  logStream?: NodeJS.WritableStream;
  timeZone?: string;
  /** The background refresh of the rates: off unless said, so no timer runs under a test that did not ask for one. */
  ratesAutoRefresh?: boolean | { firstAfterMs: number; everyMs: number };
  /** `false`: the installation has no key of a Google service account, so no company has a Google sheet. */
  google?: boolean;
  /** The timer of the worker of the queue: off unless said. */
  outboxWorker?: boolean | { everyMs: number };
  /** The timer that closes the months: off unless said. */
  monthClose?: boolean | { firstAfterMs: number; everyMs: number };
  /** The days of grace after the last day of a month before it is closed by itself: none unless said (the real server waits 5). */
  monthCloseGraceDays?: number;
  /** The most lines the file of the trips lists: two hundred thousand unless said. */
  reportExportRowsMax?: number;
  /** What the files of the reports are made through: the server's own queue unless a test watches it. */
  reportExportQueue?: Queue;
  /** `false`: a month-end never asks the bank for a missing rate (the installation runs with RATES_AUTO_REFRESH=0). */
  monthEndAsksBank?: boolean;
  /** The timer of the daily check of overdue loads: off unless said. */
  dailyNotifications?: boolean | { everyMs: number };
  notifyHour?: number;
  /** The pacing of the mirrors: none to speak of unless the test is about it (the clock of a test stands still). */
  mirrorPacing?: { group?: { capacity: number; refillMs: number }; sheet?: { capacity: number; refillMs: number }; private?: { capacity: number; refillMs: number } };
  /** Called between the send of a row of the mirrors and its mark: a test throws here to play a process that died there. */
  outboxAfterSend?: (row: OutboxRow) => void | Promise<void>;
};

/**
 * Starts the real application on an ephemeral port against a real, throwaway PostgreSQL database.
 * Tests talk to it over HTTP; seeding companies and first members goes through `admin`, the way the developer does it.
 */
export async function startTestApp(options: StartOptions = {}): Promise<TestApp> {
  const blank = options.databaseUrl ? undefined : await createBlankDatabase();
  const url = options.databaseUrl ?? blank!.url;

  let clock: Date | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const pool = new pg.Pool({ connectionString: url });
  // An idle connection cut by the server must not crash the test run.
  pool.on("error", () => {});
  let appUrl = url;
  // What the developer does with the admin commands is done as the application too: only `migrate` is the owner's.
  let appPool = pool;

  const stopAll = async () => {
    await app?.close().catch(() => {});
    if (appPool !== pool) await appPool.end().catch(() => {});
    await pool.end().catch(() => {});
    await blank?.drop().catch(() => {});
  };

  const bank = bankStub();
  const telegram = botStub();
  const google = googleStub();
  const unpaced = { capacity: 1_000_000, refillMs: 1 };
  const registered = options.telegramWebhook ?? "ours";
  const ownWebhookUrl = options.publicOrigin ? webhookUrlOf(options.publicOrigin) : TEST_WEBHOOK_URL;
  if (registered !== "none") telegram.webhook = { url: registered === "ours" ? ownWebhookUrl : "https://kassa.example.com/bot/hook", secret: webhookSecretOf(TEST_BOT_TOKEN), allowedUpdates: ["message"] };
  let baseUrl = "";
  try {
    if (blank) await migrate(pool);
    appUrl = options.appDatabaseUrl ?? (await appConnection(url));
    if (appUrl !== url) {
      appPool = new pg.Pool({ connectionString: appUrl });
      appPool.on("error", () => {});
    }
    app = await buildApp({
      databaseUrl: appUrl,
      webDistDir: options.webDistDir,
      production: options.production,
      publicOrigin: options.publicOrigin,
      trustProxy: options.trustProxy,
      sessionDays: options.sessionDays,
      telegramBotToken: options.telegramBotToken === null ? undefined : (options.telegramBotToken ?? TEST_BOT_TOKEN),
      telegramBotUsername: options.telegramBotUsername,
      devLogin: options.devLogin ?? true,
      logger: options.logStream ? { stream: options.logStream } : undefined,
      now: () => clock ?? new Date(),
      timeZone: options.timeZone,
      telegramWebhookSecret: options.telegramWebhookSecret,
      // The server of a test has no public address: this is the one Telegram is expected to deliver to.
      telegramWebhookUrl: options.publicOrigin ? undefined : TEST_WEBHOOK_URL,
      // One way out of the process, and three stubs behind it: Telegram's addresses go to its stub, Google's to its own, anything else to the bank's.
      fetch: (input, init) => {
        const address = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return telegram.handles(address) ? telegram.fetch(input, init) : google.handles(address) ? google.fetch(input, init) : bank.fetch(input, init);
      },
      ratesAutoRefresh: options.ratesAutoRefresh,
      googleServiceAccount: options.google === false ? undefined : google.account,
      outboxWorker: options.outboxWorker,
      monthClose: options.monthClose,
      monthCloseGraceDays: options.monthCloseGraceDays,
      reportExportRowsMax: options.reportExportRowsMax,
      reportExportQueue: options.reportExportQueue,
      monthEndAsksBank: options.monthEndAsksBank,
      dailyNotifications: options.dailyNotifications,
      notifyHour: options.notifyHour,
      mirrorPacing: { group: options.mirrorPacing?.group ?? unpaced, sheet: options.mirrorPacing?.sheet ?? unpaced, private: options.mirrorPacing?.private ?? unpaced },
      outboxAfterSend: options.outboxAfterSend,
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Test server did not bind to a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  } catch (error) {
    // Setup failed half way: do not leave the throwaway database behind.
    await stopAll();
    throw error;
  }

  return {
    baseUrl,
    databaseUrl: url,
    appDatabaseUrl: appUrl,
    async query<Row>(sql: string, params?: unknown[]) {
      return (await pool.query(sql, params)).rows as Row[];
    },
    admin: {
      createCompany: (name, appName) => createCompany(appPool, { name, appName }),
      addMember: (companyId, telegramId, name, role) =>
        withTransaction(appPool, null, async (client) => {
          await lockCompanyMembers(client, companyId);
          return addMember(client, { companyId, telegramId: String(telegramId), name, role, createdBy: null });
        }),
    },
    setNow(date) {
      clock = date;
    },
    bank,
    telegram,
    google,
    outbox: app.outbox,
    monthEnd: app.monthEnd,
    routes: app.routeList,
    close: stopAll,
  };
}

/**
 * An empty throwaway database, for tests that start something of their own against it (the migrations, say).
 * `drop` waits for stragglers, then removes it.
 */
export async function createBlankDatabase(options: { encoding?: string } = {}): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `safar_test_${randomBytes(6).toString("hex")}`;
  // Another encoding needs the plain "C" locale to be allowed next to it.
  await runAdmin(
    options.encoding
      ? `CREATE DATABASE ${name} ENCODING '${options.encoding}' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`
      : `CREATE DATABASE ${name}`,
  );
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${name}`;
  return {
    url: parsed.toString(),
    async drop() {
      // Our own connections may still be closing: try plainly first, force only as the last resort.
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          await runAdmin(`DROP DATABASE ${name}`);
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      await runAdmin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

async function runAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}
