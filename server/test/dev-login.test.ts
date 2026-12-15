import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { cookieToSend, get, postJson, sessionSetCookie } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("POST /api/auth/dev", () => {
  let app: TestApp | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("when on, signs in a member by the Telegram id alone", async () => {
    app = await startTestApp({ devLogin: true, telegramBotUsername: "safar_test_bot" });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "owner");

    const response = await postJson(app, "/api/auth/dev", { telegramId: 1001 });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ user: { name: "Ibrohim" }, company: { id: company.id, appName: "Trucknote" }, role: "owner" });
    const me = await get(app, "/api/me", cookieToSend(sessionSetCookie(response)!));
    expect(await me.json()).toEqual(body);

    expect(await (await get(app, "/api/config")).json()).toEqual({ botUsername: "safar_test_bot", devLogin: true });
  });

  it("when on, still gives an unknown account no access and refuses bad input", async () => {
    app = await startTestApp({ devLogin: true });

    const unknown = await postJson(app, "/api/auth/dev", { telegramId: 42 });
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toEqual({ error: "no_access" });

    for (const body of [{}, { telegramId: "abc" }, { telegramId: -5 }, { telegramId: 1.5 }, { telegramId: "99999999999999999999" }]) {
      const response = await postJson(app, "/api/auth/dev", body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
    }
  });

  it("when off, does not exist", async () => {
    app = await startTestApp({ devLogin: false });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "owner");

    const response = await postJson(app, "/api/auth/dev", { telegramId: 1001 });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(sessionSetCookie(response)).toBeUndefined();
    expect(await (await get(app, "/api/config")).json()).toEqual({ botUsername: null, devLogin: false });
  });

  it("is on only with DEV_LOGIN=1 in a run that says it is development or a test", () => {
    const base = { DATABASE_URL: "postgres://localhost/safar" };

    expect(loadConfig({ ...base, DEV_LOGIN: "1", NODE_ENV: "development" }).devLogin).toBe(true);
    expect(loadConfig({ ...base, DEV_LOGIN: "1", NODE_ENV: "test" }).devLogin).toBe(true);
    // A server where nobody set NODE_ENV is not a development machine.
    expect(loadConfig({ ...base, DEV_LOGIN: "1" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, DEV_LOGIN: "1", NODE_ENV: "" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, DEV_LOGIN: "1", NODE_ENV: "production" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, DEV_LOGIN: "1", NODE_ENV: "staging" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, DEV_LOGIN: "1", NODE_ENV: "Development" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, NODE_ENV: "development" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, DEV_LOGIN: "0", NODE_ENV: "development" }).devLogin).toBe(false);
    expect(loadConfig({ ...base, DEV_LOGIN: "true", NODE_ENV: "development" }).devLogin).toBe(false);
  });

  it("does not exist on a production server even when the switch was passed on", async () => {
    app = await startTestApp({ devLogin: true, production: true });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "owner");

    const response = await postJson(app, "/api/auth/dev", { telegramId: 1001 });

    expect(response.status).toBe(404);
    expect(sessionSetCookie(response)).toBeUndefined();
    expect(await (await get(app, "/api/config")).json()).toEqual({ botUsername: null, devLogin: false });
  });
});

describe("settings", () => {
  const base = { DATABASE_URL: "postgres://localhost/safar" };

  it("have defaults for everything but the database", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(loadConfig(base)).toMatchObject({
      host: "127.0.0.1",
      port: 3000,
      production: false,
      publicOrigin: undefined,
      sessionDays: 90,
      trustProxy: undefined,
      telegramBotToken: undefined,
      telegramBotUsername: undefined,
      devLogin: false,
    });
  });

  it("are read from the environment", () => {
    const config = loadConfig({
      ...base,
      PORT: "8080",
      HOST: "0.0.0.0",
      NODE_ENV: "production",
      SESSION_DAYS: "30",
      TRUST_PROXY: "127.0.0.1, 10.0.0.1",
      TELEGRAM_BOT_TOKEN: " 1:abc ",
      TELEGRAM_BOT_USERNAME: "@safar_bot",
      WEB_DIST_DIR: "/no/such/folder",
      PUBLIC_ORIGIN: "https://Safar.example.com/",
    });

    expect(config).toMatchObject({
      host: "0.0.0.0",
      port: 8080,
      production: true,
      publicOrigin: "https://safar.example.com",
      sessionDays: 30,
      trustProxy: ["127.0.0.1", "10.0.0.1"],
      telegramBotToken: "1:abc",
      telegramBotUsername: "safar_bot",
      webDistDir: undefined,
    });
  });

  it("refuse values that make no sense", () => {
    expect(() => loadConfig({ ...base, PORT: "0" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, SESSION_DAYS: "soon" })).toThrow(/SESSION_DAYS/);
    expect(() => loadConfig({ ...base, TELEGRAM_BOT_USERNAME: "t.me/safar bot" })).toThrow(/TELEGRAM_BOT_USERNAME/);
    for (const origin of ["safar.example.com", "https://safar.example.com/app", "ftp://safar.example.com", "https://user@safar.example.com"]) {
      expect(() => loadConfig({ ...base, PUBLIC_ORIGIN: origin })).toThrow(/PUBLIC_ORIGIN/);
    }
  });
});
