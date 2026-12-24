import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cookieToSend, get, postJson, sessionSetCookie } from "./helpers/http.js";
import { signInitData, signWidgetData } from "./helpers/telegram.js";
import { startTestApp, TEST_BOT_TOKEN, type TestApp } from "./helpers/test-app.js";

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

describe("signing in through Telegram", () => {
  let app: TestApp;
  let companyId: number;

  beforeAll(async () => {
    app = await startTestApp({ devLogin: false });
    const company = await app.admin.createCompany("Fleet", "Safar Fleet");
    companyId = company.id;
    await app.admin.addMember(companyId, 1001, "Ibrohim", "admin");
    await app.admin.addMember(companyId, 1002, "Sardor", "driver");
    // An account larger than a JavaScript number can hold exactly.
    await app.admin.addMember(companyId, "9007199254740993", "Big", "owner");
    await app.admin.addMember(companyId, 1003, "Gone", "driver");
    await app.query("UPDATE memberships SET is_active = false WHERE user_id = (SELECT id FROM users WHERE telegram_id = 1003)");
  });

  afterAll(async () => {
    await app?.close();
  });

  describe("POST /api/auth/telegram (Mini App)", () => {
    it("signs in a member whose launch data Telegram signed, with the body of /api/me and a session cookie", async () => {
      const response = await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001 }) });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        user: { id: expect.any(Number), name: "Ibrohim", lang: "ru" },
        company: { id: companyId, name: "Fleet", appName: "Safar Fleet" },
        role: "admin",
        canSwitchRole: true,
      });

      const setCookie = sessionSetCookie(response)!;
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Lax/i);
      expect(setCookie).toMatch(/Path=\//i);
      expect(setCookie).not.toMatch(/Secure/i);

      const me = await get(app, "/api/me", cookieToSend(setCookie));
      expect(me.status).toBe(200);
      expect(await me.json()).toEqual(body);
    });

    it("keeps an account id beyond 2^53 exact", async () => {
      const response = await postJson(app, "/api/auth/telegram", {
        initData: signInitData(TEST_BOT_TOKEN, { telegramId: "9007199254740993" }),
      });

      expect(response.status).toBe(200);
      expect((await response.json()).user.name).toBe("Big");
    });

    it("refuses data that was changed after Telegram signed it", async () => {
      const initData = signInitData(TEST_BOT_TOKEN, { telegramId: 1002 });
      // The driver writes the admin's id into his own launch data.
      const tampered = initData.replace("%22id%22%3A1002", "%22id%22%3A1001");
      expect(tampered).not.toBe(initData);

      const response = await postJson(app, "/api/auth/telegram", { initData: tampered });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "bad_signature" });
      expect(sessionSetCookie(response)).toBeUndefined();
    });

    it("refuses data signed by another bot", async () => {
      const response = await postJson(app, "/api/auth/telegram", {
        initData: signInitData("7000000002:AAF-another-bot", { telegramId: 1001 }),
      });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "bad_signature" });
    });

    it("refuses data signed the way the Login Widget signs", async () => {
      const widget = signWidgetData(TEST_BOT_TOKEN, { telegramId: 1001 });
      const initData = new URLSearchParams(Object.entries(widget).map(([name, value]) => [name, String(value)])).toString();

      const response = await postJson(app, "/api/auth/telegram", { initData });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "bad_signature" });
    });

    it.each(["", "hash=", "no-equals-sign", "auth_date=1&hash=zz", `hash=${"a".repeat(64)}`])(
      "refuses malformed data %j",
      async (initData) => {
        const response = await postJson(app, "/api/auth/telegram", { initData });

        expect([400, 401]).toContain(response.status);
        expect(await response.json()).toEqual({ error: response.status === 400 ? "bad_request" : "bad_signature" });
      },
    );

    it("refuses signed data that names no person", async () => {
      const response = await postJson(app, "/api/auth/telegram", {
        initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001, withoutUser: true }),
      });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "bad_signature" });
    });

    it("accepts data up to 24 hours old and refuses older", async () => {
      const fresh = await postJson(app, "/api/auth/telegram", {
        initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001, authDate: ago(23 * HOUR) }),
      });
      const stale = await postJson(app, "/api/auth/telegram", {
        initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001, authDate: ago(25 * HOUR) }),
      });

      expect(fresh.status).toBe(200);
      expect(stale.status).toBe(401);
      expect(await stale.json()).toEqual({ error: "expired" });
    });

    it("tolerates a clock up to 5 minutes ahead and refuses data from further in the future", async () => {
      const slightlyAhead = await postJson(app, "/api/auth/telegram", {
        initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001, authDate: ago(-3 * 60 * 1000) }),
      });
      const farAhead = await postJson(app, "/api/auth/telegram", {
        initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001, authDate: ago(-10 * 60 * 1000) }),
      });

      expect(slightlyAhead.status).toBe(200);
      expect(farAhead.status).toBe(401);
      expect(await farAhead.json()).toEqual({ error: "expired" });
    });

    it("gives a Telegram account nobody added no access", async () => {
      const response = await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId: 555 }) });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "no_access" });
      expect(sessionSetCookie(response)).toBeUndefined();
    });

    it("gives a member whose access was taken away no access", async () => {
      const response = await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1003 }) });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "no_access" });
    });

    it.each([{}, { initData: 5 }, { initData: "x", extra: 1 }, "text"])("answers bad input %j with bad_request", async (body) => {
      const response = await postJson(app, "/api/auth/telegram", body);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
    });
  });

  describe("POST /api/auth/telegram-widget (browser)", () => {
    it("signs in a member whose data the Login Widget signed", async () => {
      const response = await postJson(app, "/api/auth/telegram-widget", signWidgetData(TEST_BOT_TOKEN, { telegramId: 1002, username: "sardor" }));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ user: { name: "Sardor", lang: "ru" }, role: "driver" });
      const me = await get(app, "/api/me", cookieToSend(sessionSetCookie(response)!));
      expect(me.status).toBe(200);
    });

    it("refuses data whose id was changed", async () => {
      const data = signWidgetData(TEST_BOT_TOKEN, { telegramId: 1002 });

      const response = await postJson(app, "/api/auth/telegram-widget", { ...data, id: 1001 });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "bad_signature" });
    });

    it("refuses data with a field added or taken away", async () => {
      const data = signWidgetData(TEST_BOT_TOKEN, { telegramId: 1002, username: "sardor" });
      const { username: _username, ...without } = data;

      const added = await postJson(app, "/api/auth/telegram-widget", { ...data, last_name: "Admin" });
      const removed = await postJson(app, "/api/auth/telegram-widget", without);

      expect(added.status).toBe(401);
      expect(removed.status).toBe(401);
    });

    it("refuses data signed the way a Mini App's is, and data of another bot", async () => {
      const miniApp = Object.fromEntries(new URLSearchParams(signInitData(TEST_BOT_TOKEN, { telegramId: 1001 })));
      const first = await postJson(app, "/api/auth/telegram-widget", { ...miniApp, id: 1001 });
      const second = await postJson(app, "/api/auth/telegram-widget", signWidgetData("7000000002:AAF-another-bot", { telegramId: 1001 }));

      expect(first.status).toBe(401);
      expect(await first.json()).toEqual({ error: "bad_signature" });
      expect(second.status).toBe(401);
      expect(await second.json()).toEqual({ error: "bad_signature" });
    });

    it("refuses data older than 24 hours", async () => {
      const response = await postJson(app, "/api/auth/telegram-widget", signWidgetData(TEST_BOT_TOKEN, { telegramId: 1001, authDate: ago(25 * HOUR) }));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "expired" });
    });

    it("gives an unknown account no access", async () => {
      const response = await postJson(app, "/api/auth/telegram-widget", signWidgetData(TEST_BOT_TOKEN, { telegramId: 556 }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "no_access" });
    });

    it.each([{}, { id: 1001, auth_date: 1 }, { id: { nested: 1 }, auth_date: 1, hash: "a" }, { id: 1, auth_date: 1, hash: "a", photo_url: ["x"] }])(
      "answers bad input %j with bad_request",
      async (body) => {
        const response = await postJson(app, "/api/auth/telegram-widget", body);

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "bad_request" });
      },
    );
  });
});

describe("Telegram sign-in without a bot token", () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await startTestApp({ telegramBotToken: null });
  });

  afterAll(async () => {
    await app?.close();
  });

  it("answers both routes with telegram_not_configured, whatever is sent", async () => {
    const miniApp = await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1 }) });
    const widget = await postJson(app, "/api/auth/telegram-widget", signWidgetData(TEST_BOT_TOKEN, { telegramId: 1 }));
    const empty = await postJson(app, "/api/auth/telegram", {});

    for (const response of [miniApp, widget, empty]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "telegram_not_configured" });
    }
  });

  it("tells the sign-in screen there is no bot", async () => {
    const response = await get(app, "/api/config");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ botUsername: null, devLogin: true });
  });
});
