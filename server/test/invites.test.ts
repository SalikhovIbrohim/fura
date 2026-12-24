import { Writable } from "node:stream";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cookieToSend, get, patchJson, postJson, sessionSetCookie, signInAs } from "./helpers/http.js";
import { signInitData, signWidgetData } from "./helpers/telegram.js";
import { NUL_NAMES, UNSEEN_NAMES, codePoints } from "./helpers/names.js";
import { startTestApp, TEST_BOT_TOKEN, type TestApp } from "./helpers/test-app.js";

type Invite = {
  id: number;
  name: string;
  role: string;
  status: string;
  createdAt: string;
  expiresAt: string;
  telegramLink: string | null;
  webLink: string | null;
};

const DAY = 24 * 60 * 60 * 1000;
const BOT = "safar_test_bot";
const ADMIN = 1001;
const OWNER = 1002;
const DRIVER = 1003;
const OFFICE = 1004;
const OTHER_ADMIN = 2001;

/** The secret a link carries, read the way the web app reads it. */
const codeOf = (invite: Invite) => new URL(invite.telegramLink ?? invite.webLink!).searchParams.get(invite.telegramLink ? "startapp" : "invite")!;

const createInvite = async (app: TestApp, cookie: string, name: string, role = "driver"): Promise<Invite> => {
  const response = await postJson(app, "/api/invites", { name, role }, cookie);
  expect(response.status).toBe(201);
  return (await response.json()).invite;
};
const listInvites = async (app: TestApp, cookie: string): Promise<Invite[]> => (await (await get(app, "/api/invites", cookie)).json()).invites;
const inviteById = async (app: TestApp, cookie: string, id: number) => (await listInvites(app, cookie)).find((invite) => invite.id === id);
const joinDev = (app: TestApp, telegramId: number | string, invite: string, cookie?: string) =>
  postJson(app, "/api/auth/dev", { telegramId, invite }, cookie);
const meOf = async (app: TestApp, response: Response) => (await get(app, "/api/me", cookieToSend(sessionSetCookie(response)!))).json();

describe("invite links", () => {
  let app: TestApp;
  let companyId: number;
  let otherCompanyId: number;
  let adminUserId: number;
  let admin: string;
  let otherAdmin: string;
  let nextTelegramId = 50_000;
  const newTelegramId = () => nextTelegramId++;

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: BOT });
    companyId = (await app.admin.createCompany("Fleet", "Safar Fleet")).id;
    otherCompanyId = (await app.admin.createCompany("Other")).id;
    adminUserId = (await app.admin.addMember(companyId, ADMIN, "Ibrohim", "admin")).userId;
    await app.admin.addMember(companyId, OWNER, "Akmal", "owner");
    await app.admin.addMember(companyId, DRIVER, "Sardor", "driver");
    await app.admin.addMember(companyId, OFFICE, "Dilnoza", "office");
    await app.admin.addMember(otherCompanyId, OTHER_ADMIN, "Stranger", "admin");
    admin = await signInAs(app, ADMIN);
    otherAdmin = await signInAs(app, OTHER_ADMIN);
  });

  afterAll(async () => {
    await app?.close();
  });

  describe("POST /api/invites", () => {
    it("gives the admin a pending invite with both links, good for seven days", async () => {
      const response = await postJson(app, "/api/invites", { name: "  Bahodir aka  ", role: "driver" }, admin);

      expect(response.status).toBe(201);
      const invite: Invite = (await response.json()).invite;
      expect(invite).toEqual({
        id: expect.any(Number),
        name: "Bahodir aka",
        role: "driver",
        status: "pending",
        createdAt: expect.any(String),
        expiresAt: expect.any(String),
        telegramLink: expect.stringMatching(new RegExp(`^https://t\\.me/${BOT}\\?startapp=[A-Za-z0-9_-]{22,}$`)),
        driverId: null,
        webLink: expect.stringMatching(new RegExp(`^${app.baseUrl}/\\?invite=[A-Za-z0-9_-]{22,}$`)),
      });
      expect(new Date(invite.expiresAt).getTime() - new Date(invite.createdAt).getTime()).toBe(7 * DAY);
      // One code in both links.
      expect(new URL(invite.webLink!).searchParams.get("invite")).toBe(new URL(invite.telegramLink!).searchParams.get("startapp"));

      const rows = await app.query("SELECT company_id::int, created_by::int, used_at, revoked_at FROM invites WHERE id = $1", [invite.id]);
      expect(rows).toEqual([{ company_id: companyId, created_by: adminUserId, used_at: null, revoked_at: null }]);
    });

    it("makes a different code every time", async () => {
      const codes = new Set<string>();
      for (let round = 0; round < 5; round++) codes.add(codeOf(await createInvite(app, admin, "Same name")));
      expect(codes.size).toBe(5);
    });

    it.each([
      {},
      { name: "No role" },
      { name: "Bad role", role: "boss" },
      { name: "", role: "driver" },
      { name: "   ", role: "driver" },
      { name: "x".repeat(101), role: "driver" },
      { name: "a\u0000b", role: "driver" },
      { name: "Extra", role: "driver", telegramId: 5 },
      { name: "Extra", role: "driver", code: "chosen-by-the-client-000000" },
      { name: 5, role: "driver" },
    ])("refuses %j", async (body) => {
      const before = await listInvites(app, admin);

      const response = await postJson(app, "/api/invites", body, admin);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
      expect(await listInvites(app, admin)).toEqual(before);
    });

    it("refuses a name that is empty to the eye or has the NUL character in it: a bad request, not an error of the server", async () => {
      const before = await listInvites(app, admin);

      for (const name of [...UNSEEN_NAMES, ...NUL_NAMES]) {
        const response = await postJson(app, "/api/invites", { name, role: "driver" }, admin);
        expect(await response.json(), codePoints(name)).toEqual({ error: "bad_request" });
        expect(response.status, codePoints(name)).toBe(400);
      }
      expect(await listInvites(app, admin)).toEqual(before);
    });

    it("stores the name without the blanks and the characters of no width around it", async () => {
      expect((await createInvite(app, admin, "\u{FEFF} Jasur aka\u{200B} ")).name).toBe("Jasur aka");
    });

    it("refuses a request from another site", async () => {
      const response = await postJson(app, "/api/invites", { name: "Forged", role: "admin" }, admin, { origin: "https://evil.example" });

      expect(response.status).toBe(403);
      expect((await listInvites(app, admin)).some((invite) => invite.name === "Forged")).toBe(false);
    });
  });

  describe.each([
    ["owner", OWNER],
    ["driver", DRIVER],
    ["office", OFFICE],
  ])("a member with the role %s", (_role, telegramId) => {
    it("cannot create, list or revoke invites", async () => {
      const cookie = await signInAs(app, telegramId);
      const invite = await createInvite(app, admin, "Guarded");

      const responses = [
        await get(app, "/api/invites", cookie),
        await postJson(app, "/api/invites", { name: "Friend", role: "admin" }, cookie),
        await postJson(app, `/api/invites/${invite.id}/revoke`, undefined, cookie),
        await postJson(app, "/api/invites", { nonsense: true }, cookie),
      ];

      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "forbidden" });
      }
      expect((await inviteById(app, admin, invite.id))!.status).toBe("pending");
      expect((await listInvites(app, admin)).some((item) => item.name === "Friend")).toBe(false);
    });
  });

  it("is closed to someone who is not signed in", async () => {
    const invite = await createInvite(app, admin, "Closed");

    for (const response of [
      await get(app, "/api/invites"),
      await postJson(app, "/api/invites", { name: "Nobody", role: "driver" }),
      await postJson(app, `/api/invites/${invite.id}/revoke`, undefined),
    ]) {
      expect(response.status).toBe(401);
    }
  });

  describe("another company", () => {
    it("does not see, and cannot revoke, the invites of this one", async () => {
      const invite = await createInvite(app, admin, "Ours");
      const theirs = await createInvite(app, otherAdmin, "Theirs");

      expect((await listInvites(app, otherAdmin)).map((item) => item.id)).toEqual([theirs.id]);
      expect((await listInvites(app, admin)).some((item) => item.id === theirs.id)).toBe(false);

      const response = await postJson(app, `/api/invites/${invite.id}/revoke`, undefined, otherAdmin);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
      expect((await inviteById(app, admin, invite.id))!.status).toBe("pending");
    });
  });

  describe("POST /api/invites/:id/revoke", () => {
    it("revokes a pending invite: the links are gone and the link lets nobody in", async () => {
      const invite = await createInvite(app, admin, "Changed my mind");

      const response = await postJson(app, `/api/invites/${invite.id}/revoke`, undefined, admin);

      expect(response.status).toBe(200);
      expect((await response.json()).invite).toEqual({ ...invite, status: "revoked", telegramLink: null, webLink: null });
      expect(await inviteById(app, admin, invite.id)).toMatchObject({ status: "revoked", telegramLink: null, webLink: null });
      const rows = await app.query<{ revoked_by: number; revoked_at: Date }>("SELECT revoked_by::int, revoked_at FROM invites WHERE id = $1", [invite.id]);
      expect(rows[0]!.revoked_by).toBe(adminUserId);

      const join = await joinDev(app, newTelegramId(), codeOf(invite));
      expect(join.status).toBe(403);
      expect(await join.json()).toEqual({ error: "invite_revoked" });

      // Once more changes nothing.
      const again = await postJson(app, `/api/invites/${invite.id}/revoke`, undefined, admin);
      expect(again.status).toBe(200);
      expect((await again.json()).invite.status).toBe("revoked");
      expect(await app.query("SELECT revoked_by::int, revoked_at FROM invites WHERE id = $1", [invite.id])).toEqual(rows);
    });

    it("answers not_found for an id that is not there, and bad_request for what is no id", async () => {
      const unknown = await postJson(app, "/api/invites/999999/revoke", undefined, admin);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ error: "not_found" });

      expect((await postJson(app, "/api/invites/abc/revoke", undefined, admin)).status).toBe(400);
    });

    it("refuses to revoke an invite that was used, and the member stays", async () => {
      const invite = await createInvite(app, admin, "Already in");
      const telegramId = newTelegramId();
      expect((await joinDev(app, telegramId, codeOf(invite))).status).toBe(200);

      const response = await postJson(app, `/api/invites/${invite.id}/revoke`, undefined, admin);

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "invite_used" });
      expect((await inviteById(app, admin, invite.id))!.status).toBe("used");
      await signInAs(app, telegramId);
    });
  });

  describe("signing in with an invite", () => {
    it("lets a new Telegram account in through the development route, under the invite's name and role", async () => {
      const invite = await createInvite(app, admin, "Bahodir aka", "driver");
      const telegramId = newTelegramId();

      const response = await joinDev(app, telegramId, codeOf(invite));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        user: { id: expect.any(Number), name: "Bahodir aka", lang: "ru" },
        company: { id: companyId, name: "Fleet", appName: "Safar Fleet" },
        role: "driver",
        canSwitchRole: false,
      });
      expect(await meOf(app, response)).toEqual(body);

      // Used once: the invite says so, and its links are gone.
      expect(await inviteById(app, admin, invite.id)).toMatchObject({ status: "used", telegramLink: null, webLink: null });
      const rows = await app.query("SELECT used_by::int, used_at IS NOT NULL AS used FROM invites WHERE id = $1", [invite.id]);
      expect(rows).toEqual([{ used_by: body.user.id, used: true }]);
      const members = (await (await get(app, "/api/members", admin)).json()).members;
      expect(members).toContainEqual({ userId: body.user.id, telegramId: String(telegramId), name: "Bahodir aka", role: "driver", isActive: true });

      // From now on the person signs in without the link.
      await signInAs(app, telegramId);
    });

    it("writes the history in the name of the admin who invited", async () => {
      const invite = await createInvite(app, admin, "Audited", "office");
      const body = await (await joinDev(app, newTelegramId(), codeOf(invite))).json();

      const membership = await app.query(
        "SELECT user_id::int, before, after ->> 'name' AS name, after ->> 'created_by' AS created_by FROM audit_log WHERE company_id = $1 AND table_name = 'memberships' AND row_id = $2",
        [companyId, String(body.user.id)],
      );
      expect(membership).toEqual([{ user_id: adminUserId, before: null, name: "Audited", created_by: String(adminUserId) }]);

      const history = await app.query<{ user_id: number; before: Record<string, unknown> | null; after: Record<string, unknown> }>(
        "SELECT user_id::int, before, after FROM audit_log WHERE company_id = $1 AND table_name = 'invites' AND row_id = $2 ORDER BY id",
        [companyId, String(invite.id)],
      );
      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({ user_id: adminUserId, before: null, after: { name: "Audited", used_at: null } });
      expect(history[1]).toMatchObject({ user_id: adminUserId, before: { used_by: null }, after: { used_by: body.user.id } });
      expect(history[1]!.after.used_at).not.toBeNull();
    });

    it("lets a new account in through the Mini App route", async () => {
      const invite = await createInvite(app, admin, "From the Mini App", "owner");
      const telegramId = newTelegramId();

      const response = await postJson(app, "/api/auth/telegram", { initData: signInitData(TEST_BOT_TOKEN, { telegramId }), invite: codeOf(invite) });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ user: { name: "From the Mini App" }, company: { id: companyId }, role: "owner" });
      expect((await inviteById(app, admin, invite.id))!.status).toBe("used");
    });

    it("lets a new account in through the Login Widget route; the invite is no part of what Telegram signed", async () => {
      const invite = await createInvite(app, admin, "From a browser", "office");
      const telegramId = newTelegramId();

      const response = await postJson(app, "/api/auth/telegram-widget", { ...signWidgetData(TEST_BOT_TOKEN, { telegramId }), invite: codeOf(invite) });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ user: { name: "From a browser" }, company: { id: companyId }, role: "office" });
      expect((await inviteById(app, admin, invite.id))!.status).toBe("used");
    });

    it("does not let an invite stand in for Telegram's signature", async () => {
      const invite = await createInvite(app, admin, "Unsigned");
      const telegramId = newTelegramId();
      const forgedInit = signInitData("7000000002:another-bot", { telegramId });
      const forgedWidget = signWidgetData("7000000002:another-bot", { telegramId });

      const responses = [
        await postJson(app, "/api/auth/telegram", { initData: forgedInit, invite: codeOf(invite) }),
        await postJson(app, "/api/auth/telegram-widget", { ...forgedWidget, invite: codeOf(invite) }),
      ];

      for (const response of responses) {
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "bad_signature" });
      }
      expect((await inviteById(app, admin, invite.id))!.status).toBe("pending");
    });

    it("lets a person who is already in another company into this one, and opens the session here", async () => {
      const telegramId = newTelegramId();
      const there = await app.admin.addMember(otherCompanyId, telegramId, "Name over there", "driver");
      const invite = await createInvite(app, admin, "Name over here", "owner");

      const response = await joinDev(app, telegramId, codeOf(invite));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        user: { id: there.userId, name: "Name over here", lang: "ru" },
        company: { id: companyId, name: "Fleet", appName: "Safar Fleet" },
        role: "owner",
        canSwitchRole: false,
      });
      // One person, two memberships; the other company's is as it was.
      const memberships = await app.query("SELECT company_id::int, name, role, is_active FROM memberships WHERE user_id = $1 ORDER BY company_id", [there.userId]);
      expect(memberships).toEqual([
        { company_id: companyId, name: "Name over here", role: "owner", is_active: true },
        { company_id: otherCompanyId, name: "Name over there", role: "driver", is_active: true },
      ]);
    });

    it("gives access back to a member who had lost it, under the invite's name and role", async () => {
      const telegramId = newTelegramId();
      const member = await app.admin.addMember(companyId, telegramId, "Old name", "driver");
      const oldSession = await signInAs(app, telegramId);
      expect((await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin)).status).toBe(200);
      const invite = await createInvite(app, admin, "New name", "office");

      const response = await joinDev(app, telegramId, codeOf(invite));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ user: { id: member.userId, name: "New name" }, company: { id: companyId }, role: "office" });
      expect(await app.query("SELECT name, role, is_active FROM memberships WHERE company_id = $1 AND user_id = $2", [companyId, member.userId])).toEqual([
        { name: "New name", role: "office", is_active: true },
      ]);
      expect(await app.query("SELECT used_by::int FROM invites WHERE id = $1", [invite.id])).toEqual([{ used_by: member.userId }]);
      // The session from before the access was taken away does not come alive.
      expect((await get(app, "/api/me", oldSession)).status).toBe(401);
    });

    it.each(["AAAAAAAAAAAAAAAAAAAAAA", "short", "", "has spaces and ' quotes -- ;", "x".repeat(128)])("answers invite_invalid for the unknown code %j", async (code) => {
      const telegramId = newTelegramId();

      const response = await joinDev(app, telegramId, code);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "invite_invalid" });
      expect(sessionSetCookie(response)).toBeUndefined();
      expect(await app.query("SELECT 1 FROM users WHERE telegram_id = $1", [telegramId])).toEqual([]);
    });

    it("refuses an invite that is not text, or is longer than any code", async () => {
      for (const invite of [5, null, { code: "x" }, "x".repeat(129)]) {
        expect((await postJson(app, "/api/auth/dev", { telegramId: newTelegramId(), invite })).status).toBe(400);
      }
    });

    it("answers invite_used to the second person who opens a link, and lets only the first in", async () => {
      const invite = await createInvite(app, admin, "Only one");
      const first = newTelegramId();
      const second = newTelegramId();
      expect((await joinDev(app, first, codeOf(invite))).status).toBe(200);

      const response = await joinDev(app, second, codeOf(invite));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "invite_used" });
      expect(await app.query("SELECT 1 FROM users WHERE telegram_id = $1", [second])).toEqual([]);
    });

    it("signs a member in as always when they come with an invite that is no good", async () => {
      const used = await createInvite(app, admin, "Used up");
      await joinDev(app, newTelegramId(), codeOf(used));
      const revoked = await createInvite(app, admin, "Taken back");
      await postJson(app, `/api/invites/${revoked.id}/revoke`, undefined, admin);

      for (const code of ["AAAAAAAAAAAAAAAAAAAAAA", codeOf(used), codeOf(revoked)]) {
        const response = await joinDev(app, DRIVER, code);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ user: { name: "Sardor" }, company: { id: companyId }, role: "driver" });
      }
    });

    it("signs an active member in as always when they open somebody's link, and leaves the invite for its person", async () => {
      const invite = await createInvite(app, admin, "For someone else", "admin");

      const response = await joinDev(app, DRIVER, codeOf(invite));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ user: { name: "Sardor" }, company: { id: companyId }, role: "driver" });
      expect(await inviteById(app, admin, invite.id)).toEqual(invite);
      expect(await app.query("SELECT used_at, used_by FROM invites WHERE id = $1", [invite.id])).toEqual([{ used_at: null, used_by: null }]);

      // And its person still gets in by it.
      const theirs = await joinDev(app, newTelegramId(), codeOf(invite));
      expect(await theirs.json()).toMatchObject({ user: { name: "For someone else" }, role: "admin" });
    });

    it("keeps a member of another company there when the invite into this one is no good", async () => {
      const revoked = await createInvite(app, admin, "Taken back");
      await postJson(app, `/api/invites/${revoked.id}/revoke`, undefined, admin);

      const response = await joinDev(app, OTHER_ADMIN, codeOf(revoked));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ company: { id: otherCompanyId }, role: "admin" });
    });

    it("answers no_access, as without a link, to someone whose access was taken away after they used their invite", async () => {
      const invite = await createInvite(app, admin, "Came and went");
      const telegramId = newTelegramId();
      const joined = await (await joinDev(app, telegramId, codeOf(invite))).json();
      await patchJson(app, `/api/members/${joined.user.id}`, { isActive: false }, admin);

      const response = await joinDev(app, telegramId, codeOf(invite));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "no_access" });
    });

    it("lets exactly one of two people in when they open one link at the same moment", async () => {
      for (let round = 0; round < 8; round++) {
        const invite = await createInvite(app, admin, `Race ${round}`);
        const rivals = [newTelegramId(), newTelegramId()];

        const responses = await Promise.all(rivals.map((telegramId) => joinDev(app, telegramId, codeOf(invite))));

        expect(responses.map((response) => response.status).sort()).toEqual([200, 403]);
        expect(await responses.find((response) => response.status === 403)!.json()).toEqual({ error: "invite_used" });
        const members = await app.query("SELECT 1 FROM memberships WHERE company_id = $1 AND name = $2", [companyId, `Race ${round}`]);
        expect(members).toHaveLength(1);
      }
    });

    it("makes one membership when one person opens their link twice at the same moment", async () => {
      const invite = await createInvite(app, admin, "Double tap");
      const telegramId = newTelegramId();

      const responses = await Promise.all([joinDev(app, telegramId, codeOf(invite)), joinDev(app, telegramId, codeOf(invite))]);

      // The second finds the person a member already and signs them in as always.
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(await app.query("SELECT 1 FROM memberships WHERE company_id = $1 AND name = 'Double tap'", [companyId])).toHaveLength(1);
    });

    it("lets one of two in when a revoke and a join meet", async () => {
      for (let round = 0; round < 6; round++) {
        const invite = await createInvite(app, admin, `Revoke race ${round}`);

        const [revoke, join] = await Promise.all([
          postJson(app, `/api/invites/${invite.id}/revoke`, undefined, admin),
          joinDev(app, newTelegramId(), codeOf(invite)),
        ]);

        const status = (await inviteById(app, admin, invite.id))!.status;
        if (join.status === 200) {
          expect([status, revoke.status]).toEqual(["used", 409]);
        } else {
          expect(await join.json()).toEqual({ error: "invite_revoked" });
          expect([status, revoke.status]).toEqual(["revoked", 200]);
        }
      }
    });

    it("ends the sessions of an invited member when access is taken away", async () => {
      const invite = await createInvite(app, admin, "Short stay");
      const response = await joinDev(app, newTelegramId(), codeOf(invite));
      const cookie = cookieToSend(sessionSetCookie(response)!);
      const userId = (await response.json()).user.id;
      expect((await get(app, "/api/me", cookie)).status).toBe(200);

      expect((await patchJson(app, `/api/members/${userId}`, { isActive: false }, admin)).status).toBe(200);

      expect((await get(app, "/api/me", cookie)).status).toBe(401);
    });

    it("takes back the pending invites of an admin whose access is taken away: their own link does not let them in again", async () => {
      const telegramId = newTelegramId();
      const removed = await app.admin.addMember(companyId, telegramId, "Leaving admin", "admin");
      const theirCookie = await signInAs(app, telegramId);
      const kept = await createInvite(app, theirCookie, "A way back", "admin");
      const used = await createInvite(app, theirCookie, "Came in time");
      expect((await joinDev(app, newTelegramId(), codeOf(used))).status).toBe(200);
      const ofAnother = await createInvite(app, admin, "Invited by the one who stays");

      expect((await patchJson(app, `/api/members/${removed.userId}`, { isActive: false }, admin)).status).toBe(200);

      expect(await app.query("SELECT revoked_by, revoked_at IS NOT NULL AS revoked FROM invites WHERE id = $1", [kept.id])).toEqual([
        { revoked_by: String(adminUserId), revoked: true },
      ]);
      expect((await inviteById(app, admin, kept.id))!.status).toBe("revoked");
      // What was used stays used, and the invites of the other admin are not touched.
      expect((await inviteById(app, admin, used.id))!.status).toBe("used");
      expect((await inviteById(app, admin, ofAnother.id))!.status).toBe("pending");

      const plain = await postJson(app, "/api/auth/dev", { telegramId });
      expect([plain.status, await plain.json()]).toEqual([403, { error: "no_access" }]);
      const back = await joinDev(app, telegramId, codeOf(kept));
      expect([back.status, await back.json()]).toEqual([403, { error: "invite_revoked" }]);
      const fresh = await joinDev(app, newTelegramId(), codeOf(kept));
      expect([fresh.status, await fresh.json()]).toEqual([403, { error: "invite_revoked" }]);
      expect(await app.query("SELECT role, is_active FROM memberships WHERE company_id = $1 AND user_id = $2", [companyId, removed.userId])).toEqual([
        { role: "admin", is_active: false },
      ]);
    });

    it("takes back the pending invites of an admin who gets another role, and leaves them alone on any other change", async () => {
      const telegramId = newTelegramId();
      const demoted = await app.admin.addMember(companyId, telegramId, "Admin for now", "admin");
      const invite = await createInvite(app, await signInAs(app, telegramId), "Invited before the change");

      expect((await patchJson(app, `/api/members/${demoted.userId}`, { name: "Renamed admin" }, admin)).status).toBe(200);
      expect((await inviteById(app, admin, invite.id))!.status).toBe("pending");

      expect((await patchJson(app, `/api/members/${demoted.userId}`, { role: "office" }, admin)).status).toBe(200);

      expect((await inviteById(app, admin, invite.id))!.status).toBe("revoked");
      const response = await joinDev(app, newTelegramId(), codeOf(invite));
      expect([response.status, await response.json()]).toEqual([403, { error: "invite_revoked" }]);
    });

    it("leaves an invite of the system alone when an admin goes", async () => {
      const [row] = await app.query<{ id: string; code: string }>(
        `INSERT INTO invites (company_id, code, name, role, created_by, expires_at)
         VALUES ($1, 'SystemInviteStaysValid_01', 'From the command line', 'driver', NULL, now() + interval '7 days')
         RETURNING id, code`,
        [companyId],
      );
      const telegramId = newTelegramId();
      const removed = await app.admin.addMember(companyId, telegramId, "Another leaving admin", "admin");

      expect((await patchJson(app, `/api/members/${removed.userId}`, { isActive: false }, admin)).status).toBe(200);

      expect((await inviteById(app, admin, Number(row!.id)))!.status).toBe("pending");
      expect((await joinDev(app, newTelegramId(), row!.code)).status).toBe(200);
    });
  });
});

describe("invite links and the last admin", () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: BOT });
  });

  afterAll(async () => {
    await app?.close();
  });

  it("an invited admin counts: the first may step down after, and the one left may not", async () => {
    const company = await app.admin.createCompany("Fleet");
    const first = await app.admin.addMember(company.id, ADMIN, "First", "admin");
    const firstCookie = await signInAs(app, ADMIN);
    const invite = await createInvite(app, firstCookie, "Second", "admin");
    const joined = await joinDev(app, 9001, codeOf(invite));
    const secondCookie = cookieToSend(sessionSetCookie(joined)!);
    const second = (await joined.json()).user.id;

    expect((await patchJson(app, `/api/members/${first.userId}`, { role: "driver" }, firstCookie)).status).toBe(200);

    const lastOne = await patchJson(app, `/api/members/${second}`, { isActive: false }, secondCookie);
    expect(lastOne.status).toBe(409);
    expect(await lastOne.json()).toEqual({ error: "last_admin" });
    // The invited admin does everything an admin does.
    expect((await createInvite(app, secondCookie, "Third")).status).toBe("pending");
  });
});

describe("invite links and the clock", () => {
  let app: TestApp;
  let companyId: number;
  let admin: string;
  const start = new Date("2026-03-01T08:00:00.000Z");
  const at = (days: number, ms = 0) => new Date(start.getTime() + days * DAY + ms);

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: BOT });
    app.setNow(start);
    companyId = (await app.admin.createCompany("Fleet")).id;
    await app.admin.addMember(companyId, ADMIN, "Ibrohim", "admin");
    admin = await signInAs(app, ADMIN);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("an invite lets a person in until the end of its seventh day, and nobody after", async () => {
    app.setNow(start);
    const early = await createInvite(app, admin, "In time");
    const late = await createInvite(app, admin, "Too late");
    expect(early).toMatchObject({ createdAt: start.toISOString(), expiresAt: at(7).toISOString() });

    app.setNow(at(7, -1000));
    const inTime = await joinDev(app, 7001, codeOf(early));
    expect(inTime.status).toBe(200);
    expect(await app.query("SELECT used_at FROM invites WHERE id = $1", [early.id])).toEqual([{ used_at: at(7, -1000) }]);

    app.setNow(at(7));
    const tooLate = await joinDev(app, 7002, codeOf(late));
    expect(tooLate.status).toBe(403);
    expect(await tooLate.json()).toEqual({ error: "invite_expired" });
    expect(await app.query("SELECT 1 FROM users WHERE telegram_id = 7002")).toEqual([]);

    // The list calls it expired and hands out no link; revoking it changes nothing.
    expect(await inviteById(app, admin, late.id)).toMatchObject({ status: "expired", telegramLink: null, webLink: null });
    const revoke = await postJson(app, `/api/invites/${late.id}/revoke`, undefined, admin);
    expect(revoke.status).toBe(200);
    expect((await revoke.json()).invite.status).toBe("expired");
    expect(await app.query("SELECT revoked_at, revoked_by FROM invites WHERE id = $1", [late.id])).toEqual([{ revoked_at: null, revoked_by: null }]);
  });

  it("the list shows every pending invite, the others for thirty days, newest first", async () => {
    app.setNow(at(100));
    // The session of the first test has run out by now.
    admin = await signInAs(app, ADMIN);
    const used = await createInvite(app, admin, "Used");
    expect((await joinDev(app, 7101, codeOf(used))).status).toBe(200);
    app.setNow(at(100, 1000));
    const revoked = await createInvite(app, admin, "Revoked");
    await postJson(app, `/api/invites/${revoked.id}/revoke`, undefined, admin);
    app.setNow(at(100, 2000));
    const expired = await createInvite(app, admin, "Expired");

    const names = async () => (await listInvites(app, admin)).filter((invite) => invite.id >= used.id).map((invite) => `${invite.name}: ${invite.status}`);

    app.setNow(at(106));
    const pending = await createInvite(app, admin, "Pending");
    expect(await names()).toEqual(["Pending: pending", "Expired: pending", "Revoked: revoked", "Used: used"]);

    app.setNow(at(112));
    expect(await names()).toEqual(["Pending: pending", "Expired: expired", "Revoked: revoked", "Used: used"]);
    // Thirty days after the use and the revoke those two are gone; one that ran out stays thirty days past its end.
    app.setNow(at(130, 1000));
    expect(await names()).toEqual(["Pending: expired", "Expired: expired"]);
    app.setNow(at(137, 2000));
    expect(await names()).toEqual(["Pending: expired"]);
    app.setNow(at(143));
    expect(await names()).toEqual([]);
    // Nothing was deleted: the rows are all there.
    expect(await app.query("SELECT count(*)::int AS rows FROM invites WHERE id >= $1 AND id <= $2", [used.id, pending.id])).toEqual([{ rows: 4 }]);
  });
});

describe("invite links without a bot name, at a configured address", () => {
  let app: TestApp;

  afterAll(async () => {
    await app?.close();
  });

  it("there is no Telegram link, and the browser link starts with PUBLIC_ORIGIN", async () => {
    app = await startTestApp({ publicOrigin: "https://safar.example.com" });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, ADMIN, "Ibrohim", "admin");
    const admin = await signInAs(app, ADMIN);

    const invite = await createInvite(app, admin, "By the browser");

    expect(invite.telegramLink).toBeNull();
    expect(invite.webLink).toMatch(/^https:\/\/safar\.example\.com\/\?invite=[A-Za-z0-9_-]{22,}$/);
    expect((await joinDev(app, 8001, codeOf(invite))).status).toBe(200);
  });
});

describe("invite links behind a proxy", () => {
  let app: TestApp;

  afterAll(async () => {
    await app?.close();
  });

  it("the browser link is at the address the trusted proxy names", async () => {
    app = await startTestApp({ trustProxy: "127.0.0.1" });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, ADMIN, "Ibrohim", "admin");
    const admin = await signInAs(app, ADMIN);

    const response = await postJson(app, "/api/invites", { name: "Proxied", role: "driver" }, admin, {
      "x-forwarded-host": "safar.example.uz",
      "x-forwarded-proto": "https",
    });

    expect((await response.json()).invite.webLink).toMatch(/^https:\/\/safar\.example\.uz\/\?invite=/);
  });
});

describe("invite links and the log", () => {
  let app: TestApp;

  afterAll(async () => {
    await app?.close();
  });

  it("the code of an invite never gets into the log", async () => {
    let log = "";
    const logStream = new Writable({
      write(chunk, _encoding, done) {
        log += chunk.toString();
        done();
      },
    });
    app = await startTestApp({ logStream, telegramBotUsername: BOT });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, ADMIN, "Ibrohim", "admin");
    const admin = await signInAs(app, ADMIN);
    const invite = await createInvite(app, admin, "Quiet");
    const code = codeOf(invite);

    // The page is opened by the link (in a browser, and the way Telegram opens a Mini App), then the code is sent.
    await get(app, `/?invite=${code}`);
    await get(app, `/?tgWebAppStartParam=${code}&x=1`);
    await get(app, `/api/health?x=1&invite=${code}`);
    await joinDev(app, 8101, code);
    await joinDev(app, 8102, code);
    await postJson(app, "/api/auth/dev", { telegramId: 8103, invite: 5 });
    await postJson(app, `/api/invites/${invite.id}/revoke`, undefined, admin);
    await get(app, "/api/invites", admin);

    expect(log).toContain("/?invite=[redacted]");
    expect(log).toContain("/?tgWebAppStartParam=[redacted]&x=1");
    expect(log).toContain("/api/auth/dev");
    expect(log).not.toContain(code);
  });
});

/** What the database itself refuses, whatever the code above it does. */
describe("the invites table", () => {
  const FOREIGN_KEY = "23503";
  const UNIQUE = "23505";
  const CHECK = "23514";
  const NOT_NULL = "23502";
  const CODE = "abcdefghijklmnopqrstuv";

  let app: TestApp;
  let pool: pg.Pool;
  let firstId: number;
  let secondId: number;
  let insider: number;
  let outsider: number;
  let serial = 0;
  /** A code nobody has used yet, 22 characters. */
  const freshCode = () => `test-code-${String(serial++).padStart(12, "0")}`;

  const rejected = async (sql: string, params: unknown[] = []) => {
    try {
      await pool.query(sql, params);
    } catch (error) {
      return { code: (error as { code?: string }).code, constraint: (error as { constraint?: string }).constraint };
    }
    return { code: "accepted", constraint: undefined };
  };
  const INSERT = "INSERT INTO invites (company_id, code, name, role, expires_at";
  const insert = (columns: string, values: string, params: unknown[]) =>
    rejected(`${INSERT}${columns}) VALUES ($1, $2, 'Name', 'driver', now() + interval '7 days'${values})`, params);

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    firstId = (await app.admin.createCompany("First")).id;
    secondId = (await app.admin.createCompany("Second")).id;
    insider = (await app.admin.addMember(firstId, 1001, "Admin One", "admin")).userId;
    outsider = (await app.admin.addMember(secondId, 2001, "Admin Two", "admin")).userId;
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  it("accepts an invite of the system, and one of a member of the company", async () => {
    expect((await insert("", "", [firstId, freshCode()])).code).toBe("accepted");
    expect((await insert(", created_by", ", $3", [firstId, freshCode(), insider])).code).toBe("accepted");
  });

  it("refuses a second invite with the same code, in any company", async () => {
    expect((await insert("", "", [firstId, CODE])).code).toBe("accepted");
    expect(await insert("", "", [secondId, CODE])).toMatchObject({ code: UNIQUE });
  });

  it.each(["short", "has space in it 0123456789", "кириллица-кириллица-кириллица", "x".repeat(65), "with/slash/0123456789012345", ""])(
    "refuses the code %j",
    async (code) => {
      expect(await insert("", "", [firstId, code])).toMatchObject({ code: CHECK });
    },
  );

  it("refuses an invite without a company, a code, a name, a role or an end", async () => {
    const code = freshCode();
    expect(await rejected(`${INSERT}) VALUES (NULL, $1, 'Name', 'driver', now())`, [code])).toMatchObject({ code: NOT_NULL });
    expect(await rejected(`${INSERT}) VALUES ($1, NULL, 'Name', 'driver', now())`, [firstId])).toMatchObject({ code: NOT_NULL });
    expect(await rejected(`${INSERT}) VALUES ($1, $2, NULL, 'driver', now())`, [firstId, code])).toMatchObject({ code: NOT_NULL });
    expect(await rejected(`${INSERT}) VALUES ($1, $2, '   ', 'driver', now())`, [firstId, code])).toMatchObject({ code: CHECK });
    expect(await rejected(`${INSERT}) VALUES ($1, $2, 'Name', NULL, now())`, [firstId, code])).toMatchObject({ code: NOT_NULL });
    expect(await rejected(`${INSERT}) VALUES ($1, $2, 'Name', 'boss', now())`, [firstId, code])).toMatchObject({ code: CHECK });
    expect(await rejected(`${INSERT}) VALUES ($1, $2, 'Name', 'driver', NULL)`, [firstId, code])).toMatchObject({ code: NOT_NULL });
    expect(await rejected(`${INSERT}) VALUES (999999, $1, 'Name', 'driver', now())`, [code])).toMatchObject({ code: FOREIGN_KEY });
  });

  it("refuses a creator, a user or a revoker who is not a member of the invite's company", async () => {
    expect(await insert(", created_by", ", $3", [firstId, freshCode(), outsider])).toMatchObject({ code: FOREIGN_KEY });
    expect(await insert(", used_at, used_by", ", now(), $3", [firstId, freshCode(), outsider])).toMatchObject({ code: FOREIGN_KEY });
    expect(await insert(", revoked_at, revoked_by", ", now(), $3", [firstId, freshCode(), outsider])).toMatchObject({ code: FOREIGN_KEY });
    expect((await insert(", used_at, used_by", ", now(), $3", [firstId, freshCode(), insider])).code).toBe("accepted");
    expect((await insert(", revoked_at, revoked_by", ", now(), $3", [firstId, freshCode(), insider])).code).toBe("accepted");
  });

  it("refuses a use without its member, and a member without the time of use", async () => {
    expect(await insert(", used_at", ", now()", [firstId, freshCode()])).toMatchObject({ code: CHECK, constraint: "invites_used_pair_check" });
    expect(await insert(", used_by", ", $3", [firstId, freshCode(), insider])).toMatchObject({ code: CHECK, constraint: "invites_used_pair_check" });
  });

  it("refuses an invite that is both used and revoked", async () => {
    expect(await insert(", used_at, used_by, revoked_at", ", now(), $3, now()", [firstId, freshCode(), insider])).toMatchObject({
      code: CHECK,
      constraint: "invites_used_or_revoked_check",
    });

    const code = freshCode();
    await insert(", revoked_at", ", now()", [firstId, code]);
    expect(await rejected("UPDATE invites SET used_at = now(), used_by = $2 WHERE code = $1", [code, insider])).toMatchObject({
      code: CHECK,
      constraint: "invites_used_or_revoked_check",
    });
  });

  it("can be a parent inside its company: (company_id, id) is unique", async () => {
    const unique = await app.query<{ columns: string }>(
      `SELECT string_agg(a.attname, ',' ORDER BY k.position) AS columns
         FROM pg_constraint c
         CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k (attnum, position)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.conrelid = 'invites'::regclass AND c.contype = 'u'
        GROUP BY c.oid`,
    );
    expect(unique.map((row) => row.columns).sort()).toEqual(["code", "company_id,id"]);
  });

  it("has an index for the list of a company", async () => {
    const indexes = await app.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE tablename = 'invites' AND indexname = 'invites_company_idx'");
    expect(indexes).toHaveLength(1);
    expect(indexes[0]!.indexdef).toContain("(company_id, created_at DESC, id DESC)");
  });

  it("writes every change into the history of the company", async () => {
    const code = freshCode();
    await pool.query(`${INSERT}) VALUES ($1, $2, 'Name', 'driver', now() + interval '7 days')`, [secondId, code]);
    await pool.query("UPDATE invites SET revoked_at = now() WHERE code = $1", [code]);
    // An update that changes nothing is not history.
    await pool.query("UPDATE invites SET name = name WHERE code = $1", [code]);
    const id = (await app.query<{ id: string }>("SELECT id FROM invites WHERE code = $1", [code]))[0]!.id;

    const history = await app.query<{ user_id: number | null; before: { revoked_at: unknown } | null; after: { revoked_at: unknown } }>(
      "SELECT user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = 'invites' AND row_id = $2 ORDER BY id",
      [secondId, id],
    );
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ user_id: null, before: null, after: { revoked_at: null } });
    expect(history[1]!.before!.revoked_at).toBeNull();
    expect(history[1]!.after.revoked_at).not.toBeNull();
    expect(await app.query("SELECT 1 FROM audit_log WHERE company_id = $1 AND table_name = 'invites'", [firstId])).not.toHaveLength(0);
  });
});
