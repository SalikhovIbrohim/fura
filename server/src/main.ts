import { buildApp } from "./app.js";
import { loadConfig, loadLocalEnvFile } from "./config.js";
import { migrateAtStart } from "./admin/app-role.js";
import { DatabaseSetupError, MigrationFailedError } from "./migrate.js";
import { readServiceAccountFile, type ServiceAccount } from "./sheets-api.js";

loadLocalEnvFile();
const config = loadConfig();

// Fail fast if the database is down or a migration breaks: the process manager restarts us. The same when migrations
// wait and this role may not apply them (an installation with two roles, admin/app-role.ts): never on an old schema.
let applied: string[];
try {
  applied = await migrateAtStart(config.databaseUrl, config.migrationDatabaseUrl);
} catch (error) {
  if (!(error instanceof DatabaseSetupError) && !(error instanceof MigrationFailedError)) throw error;
  // Said in one line, for the log of the service: a stack trace would bury it.
  console.error(`The server does not start: ${error.message}`);
  process.exit(1);
}
if (applied.length > 0) {
  console.log(`Applied migrations: ${applied.join(", ")}`);
}
if (!config.telegramBotToken) console.error("Settings: TELEGRAM_BOT_TOKEN is not set, signing in through Telegram is off");
if (config.telegramBotToken && !config.publicOrigin) console.error("Settings: PUBLIC_ORIGIN is not set, so the server cannot tell whether Telegram delivers to it what drivers send to the bot: proofs through the bot stay off");
if (config.devLogin) console.error("Settings: DEV_LOGIN=1, anyone who knows a Telegram id can sign in. Never on a real server");
else if (process.env.DEV_LOGIN === "1") console.error('Settings: DEV_LOGIN=1 is ignored, it needs NODE_ENV=development (or "test")');

// The key of the Google service account, when the installation has one. A file that cannot be read or is no key does
// not stop the server: the mirror in the Google sheet stays off, and the admin sees that it is not configured.
let googleServiceAccount: ServiceAccount | undefined;
if (config.googleServiceAccountFile) {
  try {
    googleServiceAccount = readServiceAccountFile(config.googleServiceAccountFile);
  } catch (error) {
    console.error(`Settings: ${(error as Error).message}. The mirror in the Google sheet is off`);
  }
}

const app = await buildApp({
  databaseUrl: config.databaseUrl,
  webDistDir: config.webDistDir,
  production: config.production,
  publicOrigin: config.publicOrigin,
  sessionDays: config.sessionDays,
  trustProxy: config.trustProxy,
  telegramBotToken: config.telegramBotToken,
  telegramBotUsername: config.telegramBotUsername,
  telegramWebhookSecret: config.telegramWebhookSecret,
  telegramApiBase: config.telegramApiBase,
  devLogin: config.devLogin,
  timeZone: config.timeZone,
  ratesAutoRefresh: config.ratesAutoRefresh,
  // The months that have ended are revalued and closed by the server itself, unless MONTH_CLOSE_AUTO=0.
  monthClose: config.monthCloseAuto,
  // ...and only once the days of grace after its last day have passed (MONTH_CLOSE_GRACE_DAYS).
  monthCloseGraceDays: config.monthCloseGraceDays,
  // An installation that does not go to the bank for today's rates does not go there for a month-end either.
  monthEndAsksBank: config.ratesAutoRefresh,
  googleServiceAccount,
  googleApiBase: config.googleApiBase,
  googleTokenUrl: config.googleTokenUrl,
  // The one worker of the queue of the mirrors and of the notifications, and the daily check of overdue loads.
  outboxWorker: true,
  dailyNotifications: true,
  notifyHour: config.notifyHour,
  logger: true,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}

await app.listen({ host: config.host, port: config.port });
