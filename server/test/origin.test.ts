import { afterEach, describe, expect, it } from "vitest";
import { cookieToSend, get, patchJson, postJson, sessionSetCookie, signInAs } from "./helpers/http.js";
import { signInitData } from "./helpers/telegram.js";
import { startTestApp, TEST_BOT_TOKEN, type TestApp } from "./helpers/test-app.js";

/**
 * The session cookie of a real server is SameSite=None, so another site's page could send it along. What stops
 * that page from changing anything is the Origin header the browser adds to its request.
 */
describe("the Origin of a request that changes something", () => {
  let app: TestApp | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const seed = async (started: TestApp) => {
    const company = await started.admin.createCompany("Fleet");
    await started.admin.addMember(company.id, 1001, "Ibrohim", "admin");
    await started.admin.addMember(company.id, 1002, "Sardor", "driver");
    return signInAs(started, 1001);
  };

  it("passes when it is the server's own origin, and when there is none", async () => {
    app = await startTestApp();
    const cookie = await seed(app);
    const own = { origin: app.baseUrl };

    expect((await patchJson(app, "/api/me", { lang: "uz" }, cookie, own)).status).toBe(200);
    expect((await postJson(app, "/api/members", { telegramId: 3001, name: "New", role: "driver" }, cookie, own)).status).toBe(201);
    expect((await postJson(app, "/api/auth/dev", { telegramId: 1002 }, undefined, own)).status).toBe(200);
    // Written another way, the same origin.
    expect((await patchJson(app, "/api/me", { lang: "ru" }, cookie, { origin: app.baseUrl.toUpperCase().replace("HTTP", "http") })).status).toBe(200);
    // curl, a script: no page of another site is behind it.
    expect((await patchJson(app, "/api/me", { lang: "uz" }, cookie)).status).toBe(200);
  });

  it("is refused with 403 forbidden when it is another site, on every changing method, and nothing changes", async () => {
    app = await startTestApp();
    const cookie = await seed(app);
    const port = new URL(app.baseUrl).port;
    const membersBefore = await (await get(app, "/api/members", cookie)).json();

    for (const origin of [
      "https://evil.example",
      "http://127.0.0.1",
      `https://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://127.0.0.1:${port}.evil.example`,
      "null",
      "not an origin",
    ]) {
      const headers = { origin };
      for (const response of [
        await patchJson(app, "/api/me", { lang: "uz" }, cookie, headers),
        await postJson(app, "/api/members", { telegramId: 3002, name: "Planted", role: "admin" }, cookie, headers),
        await postJson(app, "/api/auth/dev", { telegramId: 1002 }, undefined, headers),
        await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1002 }) }, undefined, headers),
        await postJson(app, "/api/auth/logout", undefined, cookie, headers),
        await fetch(`${app.baseUrl}/api/members/1`, { method: "DELETE", headers: { cookie, origin } }),
        await fetch(`${app.baseUrl}/api/members/1`, { method: "PUT", headers: { cookie, origin } }),
        await postJson(app, "/api/no-such-thing", {}, cookie, headers),
      ]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "forbidden" });
        expect(sessionSetCookie(response)).toBeUndefined();
      }
    }

    // Still signed in, in the same language, with the same members.
    const me = await get(app, "/api/me", cookie);
    expect(await me.json()).toMatchObject({ user: { lang: "ru" } });
    expect(await (await get(app, "/api/members", cookie)).json()).toEqual(membersBefore);
  });

  it("does not matter for reading: a GET carries no change", async () => {
    app = await startTestApp();
    const cookie = await seed(app);

    const response = await fetch(`${app.baseUrl}/api/me`, { headers: { cookie, origin: "https://evil.example" } });

    expect(response.status).toBe(200);
  });

  it("is compared with PUBLIC_ORIGIN when that is set, whatever the Host header says", async () => {
    app = await startTestApp({ publicOrigin: "https://safar.example.com" });
    const cookie = await seed(app);

    expect((await patchJson(app, "/api/me", { lang: "uz" }, cookie, { origin: "https://safar.example.com" })).status).toBe(200);
    expect((await patchJson(app, "/api/me", { lang: "ru" }, cookie, { origin: app.baseUrl })).status).toBe(403);
    expect((await patchJson(app, "/api/me", { lang: "ru" }, cookie, { origin: "https://safar.example.com.evil.example" })).status).toBe(403);
  });

  it("is compared with what a trusted proxy forwarded, and a proxy that is not trusted is not believed", async () => {
    const forwarded = { origin: "https://safar.example.com", "x-forwarded-host": "safar.example.com", "x-forwarded-proto": "https" };

    app = await startTestApp({ trustProxy: "127.0.0.1" });
    const behindProxy = await seed(app);
    expect((await patchJson(app, "/api/me", { lang: "uz" }, behindProxy, forwarded)).status).toBe(200);
    expect((await patchJson(app, "/api/me", { lang: "ru" }, behindProxy, { ...forwarded, origin: "https://evil.example" })).status).toBe(403);
    await app.close();

    // Anyone can write those headers: without TRUST_PROXY they say nothing.
    app = await startTestApp();
    const direct = await seed(app);
    expect((await patchJson(app, "/api/me", { lang: "uz" }, direct, forwarded)).status).toBe(403);
  });

  it("guards the production sign-in too: the cross-site cookie is only issued to the app's own pages", async () => {
    app = await startTestApp({ production: true, publicOrigin: "https://safar.example.com" });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 1001, "Ibrohim", "admin");
    const body = () => ({ initData: signInitData(TEST_BOT_TOKEN, { telegramId: 1001 }) });

    const foreign = await postJson(app, "/api/auth/telegram", body(), undefined, { origin: "https://web.telegram.org" });
    expect(foreign.status).toBe(403);
    expect(sessionSetCookie(foreign)).toBeUndefined();

    const own = await postJson(app, "/api/auth/telegram", body(), undefined, { origin: "https://safar.example.com" });
    expect(own.status).toBe(200);
    const cookie = cookieToSend(sessionSetCookie(own)!);
    expect((await patchJson(app, "/api/me", { lang: "uz" }, cookie, { origin: "https://evil.example" })).status).toBe(403);
    expect((await patchJson(app, "/api/me", { lang: "uz" }, cookie, { origin: "https://safar.example.com" })).status).toBe(200);
  });
});
