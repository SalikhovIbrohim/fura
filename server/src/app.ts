import { extname, relative, sep } from "node:path";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import { registerAdvances } from "./advances.js";
import { registerAuth } from "./auth.js";
import { registerCash } from "./cash.js";
import { registerCategories } from "./categories.js";
import { registerClosing } from "./closing.js";
import { parseOrigin } from "./config.js";
import { registerCurrencies } from "./currencies.js";
import { DEFAULT_TIME_ZONE, isTimeZone } from "./days.js";
import { createDatabase } from "./db.js";
import { registerDriver } from "./driver.js";
import { registerExchanges } from "./exchanges.js";
import { registerExpenses } from "./expenses.js";
import { registerFleet } from "./fleet.js";
import { registerInvites } from "./invites.js";
import { registerMembers } from "./members.js";
import { registerHistory } from "./history.js";
import { isApiPath, pathnameOf, withoutInviteCode } from "./paths.js";
import { registerPayments } from "./payments.js";
import { createProofs, registerProofs } from "./proofs.js";
import { registerRates, startRatesRefresh } from "./rates.js";
import { TelegramError, WEBHOOK_PATH, botClient, webhookSecretOf, webhookUrlOf } from "./telegram-bot.js";
import { registerTrips } from "./trips.js";

export type AppOptions = {
  databaseUrl: string;
  /** Folder with the built web app. When set, the server also serves it. */
  webDistDir?: string;
  /** `true` logs to the console; a stream gets the log lines (for tests that read them). */
  logger?: boolean | { stream: NodeJS.WritableStream };
  /** The application's clock. Sessions expire by it and Telegram's data is dated by it, so tests can move it. */
  now?: () => Date;
  /**
   * A real server (NODE_ENV=production): the session cookie is `SameSite=None; Secure; Partitioned`, and the
   * development sign-in does not exist whatever `devLogin` says. Off for plain-HTTP development and tests.
   */
  production?: boolean;
  /**
   * The origin browsers reach the app at ("https://safar.example.com"). Unset: the request's own Host and protocol
   * say it (X-Forwarded-Host and X-Forwarded-Proto when they come from a trusted proxy).
   */
  publicOrigin?: string;
  /** How long a session lives without use. */
  sessionDays?: number;
  /**
   * Addresses of reverse proxies (e.g. "127.0.0.1" for Caddy on the same machine) whose X-Forwarded-* headers are
   * believed. Unset: the headers are ignored and the address, host and protocol of the connection are used.
   */
  trustProxy?: string | string[];
  /** The token of the Telegram bot; without it the Telegram sign-in routes answer 503. */
  telegramBotToken?: string;
  /** The bot's username, handed to the web app for the Telegram Login Widget. */
  telegramBotUsername?: string;
  /** The secret Telegram sends with every update of the bot; derived from the token when not given. */
  telegramWebhookSecret?: string;
  /** Where the Bot API is: https://api.telegram.org unless said. */
  telegramApiBase?: string;
  /**
   * Tell Telegram, once the server is ready, where the updates of the bot go (setWebhook with `publicOrigin`, the
   * secret and the updates the bot reads). A failure is logged and nothing more: the server runs, and the admin
   * command `set-webhook` does the same by hand. Off unless asked for (main.ts asks on a real server).
   */
  registerTelegramWebhook?: boolean;
  /**
   * Sign-in by a bare Telegram id. For local runs and tests only: `loadConfig` turns it on only when NODE_ENV says
   * "development" or "test", and `production` here switches it off again.
   */
  devLogin?: boolean;
  /** The time zone whose calendar date is the business day ("Asia/Tashkent" unless said). */
  timeZone?: string;
  /**
   * How the server reaches the outside world (the central bank's rates): the global `fetch` unless said. Tests put
   * a stub here, so they never touch the network.
   */
  fetch?: typeof fetch;
  /**
   * Refreshes today's rates of every company from the bank on its own: shortly after the start, then every three
   * hours. Off unless asked for (the real server asks, see main.ts and RATES_AUTO_REFRESH); the waits can be given
   * for a test that cannot sit through them.
   */
  ratesAutoRefresh?: boolean | { firstAfterMs: number; everyMs: number };
};

declare module "fastify" {
  interface FastifyInstance {
    /** Every route of the application, in the order of registration: its method and its path as it was declared ("/api/trips/:id"). */
    routeList: ReadonlyArray<{ method: string; url: string }>;
  }
}

const STATE_CHANGING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/** The machine code of an answer to a client's mistake, by HTTP status. */
function clientErrorCode(statusCode: number): string {
  switch (statusCode) {
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 413:
      return "payload_too_large";
    case 415:
      return "unsupported_media_type";
    case 429:
      return "too_many_requests";
    default:
      return "bad_request";
  }
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const loggerOptions = {
    // Belt and braces: the default request log has no headers or bodies, and none must ever get in.
    redact: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]'],
    serializers: {
      // What Fastify logs of a request by default, except that the code of an invite link ("/?invite=...", a
      // secret that lets its bearer in) never reaches the log.
      req(request: FastifyRequest) {
        return {
          method: request.method,
          url: withoutInviteCode(request.url),
          host: request.host,
          remoteAddress: request.ip,
          remotePort: request.socket?.remotePort,
        };
      },
    },
  };
  const app = Fastify({
    logger:
      typeof options.logger === "object"
        ? { ...loggerOptions, stream: options.logger.stream }
        : options.logger
          ? loggerOptions
          : false,
    trustProxy: options.trustProxy ?? false,
    // A wrong type or an unexpected field is a bad request, never quietly "fixed".
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const database = createDatabase(options.databaseUrl);
  const now = options.now ?? (() => new Date());
  const production = options.production ?? false;
  const devLogin = (options.devLogin ?? false) && !production;
  const publicOrigin = options.publicOrigin === undefined ? undefined : parseOrigin(options.publicOrigin);
  if (publicOrigin === null) throw new Error(`publicOrigin must be an http(s) origin, got "${options.publicOrigin}"`);

  /** The origin the app is reached at: the configured one, or what this request (or a trusted proxy) says. */
  const ownOrigin = (request: FastifyRequest) => publicOrigin ?? parseOrigin(`${request.protocol}://${request.host}`);

  // JSON as Fastify reads it, except that nothing at all is no body, not an error: a client that sends
  // "Content-Type: application/json" with an empty POST (sign-out) has asked for nothing wrong.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    const text = body.toString();
    if (text === "") return done(null, undefined);
    parseJson(request, text, done);
  });

  // Every error answer is {"error": "<code>"}: the web app has the words, in two languages. Anything unexpected
  // is logged here and answered with a fixed code: a database error must never travel to the browser.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: clientErrorCode(statusCode) });
    }
    // PostgreSQL's "detail" quotes the failing row: it stays out of the log.
    const { detail: _row, ...loggable } = error as FastifyError & { detail?: unknown };
    request.log.error(Object.assign(new Error(error.message), loggable, { stack: error.stack }));
    return reply.code(500).send({ error: "internal" });
  });

  // Every route as it is registered, for whoever has to walk them all (the test that a driver is let into nothing
  // but his own). Before the first route: the hook sees only what comes after it.
  const routeList: Array<{ method: string; url: string }> = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routeList.push({ method, url: route.url });
  });
  app.decorate("routeList", routeList);

  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  if (!isTimeZone(timeZone)) throw new Error(`timeZone must be the name of a time zone, got "${options.timeZone}"`);
  // Looked up at each call, not once: whoever replaces the global `fetch` later is still heard.
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  let ratesRefresh: ReturnType<typeof startRatesRefresh> | undefined;
  const autoRefresh = options.ratesAutoRefresh ?? false;
  if (autoRefresh !== false) {
    // From the moment the server is ready, not before: a server that failed to start refreshes nothing.
    app.addHook("onReady", async () => {
      ratesRefresh = startRatesRefresh({ pool: database.pool, fetchImpl, now, timeZone, log: app.log, ...(autoRefresh === true ? {} : autoRefresh) });
    });
  }

  // The bot: it asks drivers for the proofs of their expenses and takes the files they send (proofs.ts). Its
  // requests are short: a driver's request waits for the message the bot sends him, and must not wait long.
  const botToken = options.telegramBotToken;
  const bot = botToken === undefined ? null : botClient({ token: botToken, apiBase: options.telegramApiBase, fetch: fetchImpl, timeoutMs: 5_000 });
  const webhookSecret = botToken === undefined ? undefined : webhookSecretOf(botToken, options.telegramWebhookSecret);
  const proofs = createProofs({ pool: database.pool, now, timeZone, bot, botUsername: options.telegramBotUsername, log: app.log });
  let webhookRegistration: Promise<void> | undefined;
  if (options.registerTelegramWebhook && bot && webhookSecret !== undefined && publicOrigin) {
    app.addHook("onReady", async () => {
      // Not waited for: a Telegram that cannot be reached must not hold the start of the server.
      webhookRegistration = bot.setWebhook(webhookUrlOf(publicOrigin), webhookSecret, ["message"]).then(
        () => app.log.info("Telegram delivers the updates of the bot to this server"),
        (error: unknown) => app.log.error({ telegram: error instanceof TelegramError ? error.code : "failed" }, "Telegram was not told where to deliver the updates of the bot; run the admin command set-webhook"),
      );
    });
  }

  app.addHook("onClose", async () => {
    await webhookRegistration;
    // First the refresh, which uses the database; a turn that is under way gives up and is waited for.
    await ratesRefresh?.stop();
    await database.close();
  });

  // A request that changes something must come from the app's own pages. Browsers name the page's origin in the
  // Origin header of every such request; the session cookie may be SameSite=None (see registerAuth), so this check
  // is what keeps another site from acting with a signed-in person's cookie. No Origin header: not a browser
  // acting for a page (curl, a script), and such a client has no cookie of anyone else to abuse.
  app.addHook("onRequest", async (request, reply) => {
    const pathname = pathnameOf(request.url);
    if (!STATE_CHANGING_METHODS.has(request.method) || !isApiPath(pathname)) return;
    // Telegram's updates come from no page and carry no session: the secret of the webhook lets them in, or nothing does.
    if (pathname === WEBHOOK_PATH) return;
    const origin = request.headers.origin;
    if (origin === undefined) return;
    const own = ownOrigin(request);
    if (own === null || parseOrigin(origin) !== own) {
      return reply.code(403).send({ error: "forbidden" });
    }
  });

  // API answers are personal and live: never let a browser or proxy keep them.
  app.addHook("onSend", async (request, reply) => {
    if (isApiPath(pathnameOf(request.url))) {
      reply.header("Cache-Control", "no-store");
    }
  });

  await registerAuth(app, {
    pool: database.pool,
    now,
    sessionDays: options.sessionDays ?? 90,
    production,
    telegramBotToken: options.telegramBotToken,
    devLogin,
  });
  await registerMembers(app, { pool: database.pool, now });
  await registerInvites(app, { pool: database.pool, now, botUsername: options.telegramBotUsername, ownOrigin });
  await registerCurrencies(app, { pool: database.pool });
  await registerFleet(app, { pool: database.pool });
  await registerCategories(app, { pool: database.pool });
  await registerRates(app, { pool: database.pool, now, timeZone, fetchImpl });
  await registerCash(app, { pool: database.pool, now, timeZone, proofs });
  await registerTrips(app, { pool: database.pool, now, timeZone });
  await registerClosing(app, { pool: database.pool, now, timeZone });
  await registerPayments(app, { pool: database.pool, now, timeZone });
  await registerAdvances(app, { pool: database.pool, now, timeZone });
  await registerExpenses(app, { pool: database.pool, now, timeZone, proofs });
  await registerExchanges(app, { pool: database.pool, now, timeZone });
  await registerDriver(app, { pool: database.pool, now, timeZone, proofs });
  await registerProofs(app, { pool: database.pool, now, timeZone, proofs, webhookSecret });
  await registerHistory(app, { pool: database.pool });

  // What the sign-in screen needs before anyone is signed in. Public.
  app.get("/api/config", async () => ({
    botUsername: options.telegramBotUsername ?? null,
    devLogin,
  }));

  app.get("/api/health", async (_request, reply) => {
    const databaseUp = await database.ping();
    return reply
      .code(databaseUp ? 200 : 503)
      .send({ status: databaseUp ? "ok" : "error", database: databaseUp ? "up" : "down" });
  });

  const webDistDir = options.webDistDir;
  if (webDistDir) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      // Revalidate by default so the shell follows every deploy.
      cacheControl: false,
      setHeaders(reply, path) {
        // Vite fingerprints everything under /assets/, so those files never change.
        const fingerprinted = relative(webDistDir, path).startsWith(`assets${sep}`);
        reply.header("Cache-Control", fingerprinted ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
  }

  // Deep links belong to the client-side router: answer them with the shell.
  // API routes and missing files (anything with an extension) stay real 404s.
  app.setNotFoundHandler((request, reply) => {
    const pathname = pathnameOf(request.url);
    const wantsShell = webDistDir !== undefined && request.method === "GET" && !isApiPath(pathname) && !extname(pathname);
    if (wantsShell) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "not_found" });
  });

  return app;
}
