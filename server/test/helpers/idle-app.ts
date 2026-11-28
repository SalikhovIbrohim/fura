import { buildApp } from "../../src/app.js";

/**
 * A program that builds the app with the background refresh of the rates on, makes it ready, and then does nothing
 * more: it neither listens nor closes. Run by rates.test.ts to see that it ends by itself, which it does only if
 * the timers of the refresh do not hold the process open.
 */
const app = await buildApp({
  databaseUrl: process.env.DATABASE_URL!,
  ratesAutoRefresh: true,
  fetch: async () => {
    throw new Error("a test must not reach the network");
  },
});
await app.ready();
console.log("ready");
