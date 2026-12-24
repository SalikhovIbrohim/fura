import { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cookieToSend, get, patchJson, postJson, SESSION_COOKIE, sessionSetCookie, signInAs } from "./helpers/http.js";
import { signInitData } from "./helpers/telegram.js";
import { startTestApp, TEST_BOT_TOKEN, type TestApp } from "./helpers/test-app.js";

const DAY = 24 * 60 * 60 * 1000;

describe("the signed-in person", () => {
  let app: TestApp;
  let companyId: number;

  beforeAll(async () => {
    app = await startTestApp();
    companyId = (await app.admin.createCompany("Fleet", "Safar Fleet")).id;
    await app.admin.addMember(companyId, 1001, "Ibrohim", "admin");
    await app.admin.addMember(companyId, 1002, "Sardor", "driver");
  });

  afterAll(async () => {
    await app?.close();
  });

  it("GET /api/me says who they are, in which company and in what role", async () => {
    const cookie = await signInAs(app, 1002);

    const response = await get(app, "/api/me", cookie);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      user: { id: expect.any(Number), name: "Sardor", lang: "ru" },
      company: { id: companyId, name: "Fleet", appName: "Safar Fleet" },
      role: "driver",
      canSwitchRole: false,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("answers unauthorized without a session, or with a cookie nobody issued", async () => {
    const forged = `${SESSION_COOKIE}=${"A".repeat(43)}`;

    for (const response of [
      await get(app, "/api/me"),
      await get(app, "/api/me", forged),
      await patchJson(app, "/api/me", { lang: "uz" }),
      await get(app, "/api/members"),
      await get(app, "/api/currencies", forged),
    ]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
  });

  it("PATCH /api/me changes the language, and it stays changed", async () => {
    const cookie = await signInAs(app, 1002);

    const changed = await patchJson(app, "/api/me", { lang: "uz" }, cookie);

    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ user: { name: "Sardor", lang: "uz" }, role: "driver" });
    expect((await (await get(app, "/api/me", cookie)).json()).user.lang).toBe("uz");
    // The language is the person's, not the session's.
    expect((await (await get(app, "/api/me", await signInAs(app, 1002))).json()).user.lang).toBe("uz");
    // And only theirs.
    expect((await (await get(app, "/api/me", await signInAs(app, 1001))).json()).user.lang).toBe("ru");

    await patchJson(app, "/api/me", { lang: "ru" }, cookie);
  });

  it.each([{}, { lang: "en" }, { lang: 5 }, { lang: "uz", name: "Hacker" }, { role: "admin" }])(
    "PATCH /api/me refuses %j",
    async (body) => {
      const cookie = await signInAs(app, 1002);

      const response = await patchJson(app, "/api/me", body, cookie);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
      expect(await (await get(app, "/api/me", cookie)).json()).toMatchObject({ user: { name: "Sardor", lang: "ru" }, role: "driver" });
    },
  );

  it("POST /api/auth/logout ends the session at once", async () => {
    const cookie = await signInAs(app, 1001);
    const other = await signInAs(app, 1001);

    const response = await fetch(`${app.baseUrl}/api/auth/logout`, { method: "POST", headers: { cookie } });

    expect(response.status).toBe(204);
    expect(sessionSetCookie(response)).toMatch(new RegExp(`^${SESSION_COOKIE}=;`));
    expect((await get(app, "/api/me", cookie)).status).toBe(401);
    // Another device of the same person stays signed in.
    expect((await get(app, "/api/me", other)).status).toBe(200);
  });

  it("logout without a session is still 204, also with an empty JSON body", async () => {
    const response = await fetch(`${app.baseUrl}/api/auth/logout`, { method: "POST", headers: { "content-type": "application/json" } });

    expect(response.status).toBe(204);
  });

  it("stores only a hash of the session token", async () => {
    const cookie = await signInAs(app, 1001);
    const token = cookie.slice(SESSION_COOKIE.length + 1);
    expect(token.length).toBeGreaterThanOrEqual(43);

    const stored = await app.query<{ row: string }>("SELECT to_jsonb(s)::text AS row FROM sessions s");

    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((s) => s.row).join("\n")).not.toContain(token);
    expect(stored.every((s) => /"token_hash": "[0-9a-f]{64}"/.test(s.row))).toBe(true);
  });

  it("signing in again from the same browser replaces its session instead of piling up", async () => {
    const countOf = async () =>
      (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.telegram_id = 1002"))[0]!.n;
    const first = await signInAs(app, 1002);
    const before = await countOf();

    const again = await postJson(app, "/api/auth/dev", { telegramId: 1002 }, first);

    expect(again.status).toBe(200);
    expect(await countOf()).toBe(before);
    expect((await get(app, "/api/me", first)).status).toBe(401);
    expect((await get(app, "/api/me", cookieToSend(sessionSetCookie(again)!))).status).toBe(200);
  });
});

describe("sessions over time", () => {
  let app: TestApp | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("last 90 days from their last use by default", async () => {
    app = await startTestApp();
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "admin");
    const start = new Date("2026-01-01T00:00:00Z");
    const at = (days: number) => new Date(start.getTime() + days * DAY);
    app.setNow(start);
    const used = await signInAs(app, 1001);
    const unused = await signInAs(app, 1001);

    // Used on day 60: good for 90 more days. The browser's cookie is renewed with it.
    app.setNow(at(60));
    const extended = await get(app, "/api/me", used);
    expect(extended.status).toBe(200);
    expect(sessionSetCookie(extended)).toMatch(/Max-Age=7776000/);

    app.setNow(at(91));
    expect((await get(app, "/api/me", unused)).status).toBe(401);
    app.setNow(at(149));
    expect((await get(app, "/api/me", used)).status).toBe(200);
    app.setNow(at(149 + 91));
    expect((await get(app, "/api/me", used)).status).toBe(401);
  });

  it("last SESSION_DAYS when that is set", async () => {
    app = await startTestApp({ sessionDays: 2 });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "admin");
    const start = new Date("2026-01-01T00:00:00Z");
    app.setNow(start);
    const cookie = await signInAs(app, 1001);

    app.setNow(new Date(start.getTime() + 1.9 * DAY));
    expect((await get(app, "/api/currencies", cookie)).status).toBe(200);
    app.setNow(new Date(start.getTime() + 3.8 * DAY));
    expect((await get(app, "/api/currencies", cookie)).status).toBe(200);
    app.setNow(new Date(start.getTime() + 5.9 * DAY));
    expect((await get(app, "/api/currencies", cookie)).status).toBe(401);
  });

  const attributesOf = (setCookie: string) =>
    setCookie
      .split(";")
      .slice(1)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => !part.startsWith("max-age=") && !part.startsWith("expires="))
      .sort();

  it("in production issue a cookie that a cross-site frame keeps: SameSite=None, Secure, Partitioned, HttpOnly", async () => {
    app = await startTestApp({ production: true });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "admin");

    // Inside Telegram for the web the Mini App is a frame of another site: this is the sign-in it makes.
    const response = await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001 }) });

    expect(response.status).toBe(200);
    const issued = sessionSetCookie(response)!;
    expect(attributesOf(issued)).toEqual(["httponly", "partitioned", "path=/", "samesite=none", "secure"]);
    expect(issued).toMatch(/Max-Age=7776000/);
    const cookie = cookieToSend(issued);
    expect((await get(app, "/api/me", cookie)).status).toBe(200);

    // Signing out clears it with the same attributes, or the browser would keep the partitioned cookie.
    const signedOut = await fetch(`${app.baseUrl}/api/auth/logout`, { method: "POST", headers: { cookie } });
    expect(signedOut.status).toBe(204);
    expect(attributesOf(sessionSetCookie(signedOut)!)).toEqual(["httponly", "partitioned", "path=/", "samesite=none", "secure"]);
  });

  it("outside production keep the plain SameSite=Lax cookie, which works over HTTP", async () => {
    app = await startTestApp();
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "admin");

    const response = await postJson(app, "/api/auth/dev", { telegramId: 1001 });

    expect(attributesOf(sessionSetCookie(response)!)).toEqual(["httponly", "path=/", "samesite=lax"]);
  });

  it("keep a person in the company they are signed in to when a lower-numbered company adds their Telegram account", async () => {
    app = await startTestApp();
    const lower = await app.admin.createCompany("Lower");
    const own = await app.admin.createCompany("Own");
    await app.admin.addMember(lower.id, 2001, "Lower admin", "admin");
    await app.admin.addMember(own.id, 1001, "Ibrohim", "owner");
    await app.admin.addMember(own.id, 1002, "Sardor", "driver");
    const before = await signInAs(app, 1001);

    // The admin of the other company types in the person's Telegram id.
    const added = await postJson(app, "/api/members", { telegramId: 1001, name: "Pulled over", role: "driver" }, await signInAs(app, 2001));
    expect(added.status).toBe(201);

    // The Mini App signs in again on every opening, with the cookie it has: the person stays where they were.
    const again = await postJson(app, "/api/auth/dev", { telegramId: 1001 }, before);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ user: { name: "Ibrohim" }, company: { id: own.id, name: "Own" }, role: "owner" });
    const kept = cookieToSend(sessionSetCookie(again)!);
    expect(await (await get(app, "/api/me", kept)).json()).toMatchObject({ company: { id: own.id }, role: "owner" });
    // And again, with the new cookie.
    expect(await (await postJson(app, "/api/auth/dev", { telegramId: 1001 }, kept)).json()).toMatchObject({ company: { id: own.id } });

    // Without a cookie (a new device), with a cookie nobody issued, or with the cookie of somebody else: the lowest id.
    const stranger = await signInAs(app, 1002);
    for (const cookie of [undefined, `${SESSION_COOKIE}=${"A".repeat(43)}`, stranger]) {
      const fresh = await postJson(app, "/api/auth/dev", { telegramId: 1001 }, cookie);
      expect(await fresh.json()).toMatchObject({ user: { name: "Pulled over" }, company: { id: lower.id }, role: "driver" });
    }
  });

  it("stop following the cookie's company once the session has run out or the membership there is off", async () => {
    app = await startTestApp({ sessionDays: 2 });
    const lower = await app.admin.createCompany("Lower");
    const own = await app.admin.createCompany("Own");
    await app.admin.addMember(own.id, 1001, "Ibrohim", "owner");
    const start = new Date("2026-01-01T00:00:00Z");
    app.setNow(start);
    const cookie = await signInAs(app, 1001);
    await app.admin.addMember(lower.id, 1001, "Ibrohim", "driver");

    // Still good: the person stays.
    const stays = await postJson(app, "/api/auth/dev", { telegramId: 1001 }, cookie);
    expect(await stays.json()).toMatchObject({ company: { id: own.id } });
    const current = cookieToSend(sessionSetCookie(stays)!);

    // Run out: it says nothing any more.
    app.setNow(new Date(start.getTime() + 3 * DAY));
    const expired = await postJson(app, "/api/auth/dev", { telegramId: 1001 }, current);
    expect(await expired.json()).toMatchObject({ company: { id: lower.id } });

    // Back in their own company, then access there is taken away: the next sign-in lands in the other one.
    await app.query("DELETE FROM sessions");
    await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1", [lower.id]);
    const back = await signInAs(app, 1001);
    await app.query("UPDATE memberships SET is_active = true WHERE company_id = $1", [lower.id]);
    await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1", [own.id]);
    const moved = await postJson(app, "/api/auth/dev", { telegramId: 1001 }, back);
    expect(await moved.json()).toMatchObject({ company: { id: lower.id }, role: "driver" });
  });

  it("pick the company with the lowest id for a person who is in several", async () => {
    app = await startTestApp();
    const first = await app.admin.createCompany("First");
    const second = await app.admin.createCompany("Second");
    // Added to the second company first: the order of joining does not matter.
    await app.admin.addMember(second.id, 1001, "Ibrohim", "admin");
    await app.admin.addMember(first.id, 1001, "Ibrohim", "driver");

    const me = await (await get(app, "/api/me", await signInAs(app, 1001))).json();
    expect(me).toMatchObject({ company: { id: first.id, name: "First" }, role: "driver" });

    // Without access to the first, the second is the one.
    await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1", [first.id]);
    const then = await (await get(app, "/api/me", await signInAs(app, 1001))).json();
    expect(then).toMatchObject({ company: { id: second.id, name: "Second" }, role: "admin" });
  });

  it("never put launch data, tokens or cookies in the log", async () => {
    let log = "";
    const logStream = new Writable({
      write(chunk, _encoding, done) {
        log += chunk.toString();
        done();
      },
    });
    app = await startTestApp({ logStream });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "admin");

    const initData = signInitData(TEST_BOT_TOKEN, { telegramId: 1001 });
    const signedIn = await postJson(app, "/api/auth/telegram", { initData });
    const cookie = cookieToSend(sessionSetCookie(signedIn)!);
    await get(app, "/api/me", cookie);
    await postJson(app, "/api/auth/telegram", { initData: initData.replace(/hash=..../, "hash=0000") });
    await postJson(app, "/api/auth/telegram", { initData: 5 });
    await fetch(`${app.baseUrl}/api/auth/logout`, { method: "POST", headers: { cookie } });

    expect(log).toContain("/api/auth/telegram");
    const hash = new URLSearchParams(initData).get("hash")!;
    for (const secret of [cookie.slice(SESSION_COOKIE.length + 1), hash, "query_id", TEST_BOT_TOKEN, "auth_date"]) {
      expect(log).not.toContain(secret);
    }
  });
});
