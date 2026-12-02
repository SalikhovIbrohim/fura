import { buildApp } from "./app.js";
import { loadConfig, loadLocalEnvFile } from "./config.js";
import { migrateDatabase } from "./migrate.js";

loadLocalEnvFile();
const config = loadConfig();

// Fail fast if the database is down or a migration breaks: the process manager restarts us.
const applied = await migrateDatabase(config.databaseUrl);
if (applied.length > 0) {
  console.log(`Applied migrations: ${applied.join(", ")}`);
}
if (!config.telegramBotToken) console.error("Settings: TELEGRAM_BOT_TOKEN is not set, signing in through Telegram is off");
if (config.telegramBotToken && !config.publicOrigin) console.error("Settings: PUBLIC_ORIGIN is not set, so the server cannot tell whether Telegram delivers to it what drivers send to the bot: proofs through the bot stay off");
if (config.devLogin) console.error("Settings: DEV_LOGIN=1, anyone who knows a Telegram id can sign in. Never on a real server");
else if (process.env.DEV_LOGIN === "1") console.error('Settings: DEV_LOGIN=1 is ignored, it needs NODE_ENV=development (or "test")');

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
