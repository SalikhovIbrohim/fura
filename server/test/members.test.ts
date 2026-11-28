import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, patchJson, postJson, signInAs } from "./helpers/http.js";
import { NUL_NAMES, UNSEEN_NAMES, codePoints } from "./helpers/names.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

type Member = { userId: number; telegramId: string; name: string; role: string; isActive: boolean };

const ADMIN = 1001;
const OWNER = 1002;
const DRIVER = 1003;
const OFFICE = 1004;

describe("members of a company", () => {
  let app: TestApp;
  let companyId: number;
  let admin: string;
  let nextTelegramId = 5000;

  /** A new member added by the admin through the API. */
  const addMember = async (role: string, name = "Member"): Promise<Member> => {
    const response = await postJson(app, "/api/members", { telegramId: nextTelegramId++, name, role }, admin);
    expect(response.status).toBe(201);
    return (await response.json()).member;
  };
  const members = async (): Promise<Member[]> => (await (await get(app, "/api/members", admin)).json()).members;
  const memberOf = async (userId: number) => (await members()).find((member) => member.userId === userId);

  beforeAll(async () => {
    app = await startTestApp();
    companyId = (await app.admin.createCompany("Fleet")).id;
    await app.admin.addMember(companyId, ADMIN, "Ibrohim", "admin");
    await app.admin.addMember(companyId, OWNER, "Akmal", "owner");
    await app.admin.addMember(companyId, DRIVER, "Sardor", "driver");
    await app.admin.addMember(companyId, OFFICE, "Dilnoza", "office");
    admin = await signInAs(app, ADMIN);
  });

  afterAll(async () => {
    await app?.close();
  });

  describe("GET /api/members", () => {
    it("lists everyone of the company for the admin, Telegram ids as text", async () => {
      const response = await get(app, "/api/members", admin);

      expect(response.status).toBe(200);
      const list: Member[] = (await response.json()).members;
      expect(list).toEqual(
        expect.arrayContaining([
          { userId: expect.any(Number), telegramId: "1001", name: "Ibrohim", role: "admin", isActive: true },
          { userId: expect.any(Number), telegramId: "1002", name: "Akmal", role: "owner", isActive: true },
          { userId: expect.any(Number), telegramId: "1003", name: "Sardor", role: "driver", isActive: true },
          { userId: expect.any(Number), telegramId: "1004", name: "Dilnoza", role: "office", isActive: true },
        ]),
      );
    });
  });

  describe.each([
    ["owner", OWNER],
    ["driver", DRIVER],
    ["office", OFFICE],
  ])("a member with the role %s", (_role, telegramId) => {
    it("cannot list, add or change members", async () => {
      const cookie = await signInAs(app, telegramId);
      const target = (await members()).find((member) => member.telegramId === String(DRIVER))!;
      const before = await members();

      const responses = [
        await get(app, "/api/members", cookie),
        await postJson(app, "/api/members", { telegramId: 777001, name: "Friend", role: "admin" }, cookie),
        await patchJson(app, `/api/members/${target.userId}`, { role: "admin" }, cookie),
        await patchJson(app, `/api/members/${target.userId}`, { isActive: false }, cookie),
        // Bad input from someone who may not ask at all is still "forbidden": nothing about the route is told.
        await postJson(app, "/api/members", { nonsense: true }, cookie),
      ];

      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "forbidden" });
      }
      expect(await members()).toEqual(before);
    });

    it("can read the currencies and their own profile", async () => {
      const cookie = await signInAs(app, telegramId);

      expect((await get(app, "/api/currencies", cookie)).status).toBe(200);
      expect((await get(app, "/api/me", cookie)).status).toBe(200);
    });
  });

  describe("POST /api/members", () => {
    it("adds a new Telegram account, which can then sign in", async () => {
      const response = await postJson(app, "/api/members", { telegramId: 2001, name: "  Bobur  ", role: "driver" }, admin);

      expect(response.status).toBe(201);
      const { member } = await response.json();
      expect(member).toEqual({ userId: expect.any(Number), telegramId: "2001", name: "Bobur", role: "driver", isActive: true });
      expect(await memberOf(member.userId)).toEqual(member);

      const me = await (await get(app, "/api/me", await signInAs(app, 2001))).json();
      expect(me).toMatchObject({ user: { id: member.userId, name: "Bobur", lang: "ru" }, company: { id: companyId }, role: "driver" });
    });

    it("takes a Telegram id as text and keeps one beyond 2^53 exact", async () => {
      const response = await postJson(app, "/api/members", { telegramId: "9007199254740993", name: "Big", role: "office" }, admin);

      expect(response.status).toBe(201);
      expect((await response.json()).member.telegramId).toBe("9007199254740993");
      expect((await members()).some((member) => member.telegramId === "9007199254740993")).toBe(true);
      expect((await postJson(app, "/api/auth/dev", { telegramId: "9007199254740993" })).status).toBe(200);
    });

    it("refuses an account that is already a member, active or not", async () => {
      const member = await addMember("driver");
      const again = await postJson(app, "/api/members", { telegramId: member.telegramId, name: "Other name", role: "owner" }, admin);
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: "already_member" });

      await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin);
      const afterLeaving = await postJson(app, "/api/members", { telegramId: member.telegramId, name: "Other name", role: "owner" }, admin);
      expect(afterLeaving.status).toBe(409);
      expect(await memberOf(member.userId)).toEqual({ ...member, isActive: false });
    });

    it("adds the same account only once when asked twice at the same moment", async () => {
      const body = { telegramId: 2002, name: "Twice", role: "driver" };

      const responses = await Promise.all([postJson(app, "/api/members", body, admin), postJson(app, "/api/members", body, admin)]);

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      expect((await members()).filter((member) => member.telegramId === "2002")).toHaveLength(1);
    });

    it.each([
      {},
      { telegramId: 3001, name: "No role" },
      { telegramId: 3001, name: "Bad role", role: "boss" },
      { telegramId: 3001, name: "", role: "driver" },
      { telegramId: 3001, name: "   ", role: "driver" },
      { telegramId: 3001, name: "x".repeat(101), role: "driver" },
      { telegramId: 3001, name: "a\u0000b", role: "driver" },
      { telegramId: "not a number", name: "Bad id", role: "driver" },
      { telegramId: 0, name: "Bad id", role: "driver" },
      { telegramId: -3001, name: "Bad id", role: "driver" },
      { telegramId: 30.5, name: "Bad id", role: "driver" },
      { telegramId: 1e20, name: "Bad id", role: "driver" },
      { telegramId: "9223372036854775808", name: "Too big", role: "driver" },
      { telegramId: 3001, name: "Extra", role: "driver", isActive: false },
    ])("refuses %j", async (body) => {
      const before = await members();

      const response = await postJson(app, "/api/members", body, admin);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
      expect(await members()).toEqual(before);
    });
  });

  describe("the name of a member", () => {
    it("is refused when it is empty to the eye or has the NUL character in it, for a new member and in a change", async () => {
      const member = await addMember("driver", "Named");
      const before = await members();

      for (const name of [...UNSEEN_NAMES, ...NUL_NAMES]) {
        for (const response of [
          await postJson(app, "/api/members", { telegramId: 3999, name, role: "driver" }, admin),
          await patchJson(app, `/api/members/${member.userId}`, { name }, admin),
          await patchJson(app, `/api/members/${member.userId}`, { name, role: "owner" }, admin),
        ]) {
          expect(await response.json(), codePoints(name)).toEqual({ error: "bad_request" });
          expect(response.status, codePoints(name)).toBe(400);
        }
      }
      expect(await members()).toEqual(before);
    });

    it("is stored without the blanks and the characters of no width around it", async () => {
      const member = await addMember("driver", "\u{FEFF} Sardor aka\u{200B} ");
      expect(member.name).toBe("Sardor aka");

      const renamed = await patchJson(app, `/api/members/${member.userId}`, { name: "\u{A0}Sardor\u{2060}" }, admin);
      expect((await renamed.json()).member.name).toBe("Sardor");
    });
  });

  describe("PATCH /api/members/:userId", () => {
    it("changes the name", async () => {
      const member = await addMember("driver", "Old name");

      const response = await patchJson(app, `/api/members/${member.userId}`, { name: " New name " }, admin);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ member: { ...member, name: "New name" } });
      expect(await memberOf(member.userId)).toEqual({ ...member, name: "New name" });
    });

    it("changes the role, which the member has from their next request on without signing in again", async () => {
      const member = await addMember("driver");
      const cookie = await signInAs(app, member.telegramId);
      expect((await get(app, "/api/members", cookie)).status).toBe(403);

      const response = await patchJson(app, `/api/members/${member.userId}`, { role: "admin" }, admin);

      expect(response.status).toBe(200);
      expect((await response.json()).member).toEqual({ ...member, role: "admin" });
      expect((await (await get(app, "/api/me", cookie)).json()).role).toBe("admin");
      expect((await get(app, "/api/members", cookie)).status).toBe(200);

      await patchJson(app, `/api/members/${member.userId}`, { role: "office" }, admin);
      expect((await get(app, "/api/members", cookie)).status).toBe(403);
    });

    it("taking access away ends the member's sessions at once and keeps them from signing in", async () => {
      const member = await addMember("owner");
      const phone = await signInAs(app, member.telegramId);
      const laptop = await signInAs(app, member.telegramId);
      expect((await get(app, "/api/me", phone)).status).toBe(200);

      const response = await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin);

      expect(response.status).toBe(200);
      expect((await response.json()).member).toEqual({ ...member, isActive: false });
      for (const cookie of [phone, laptop]) {
        const refused = await get(app, "/api/me", cookie);
        expect(refused.status).toBe(401);
        expect(await refused.json()).toEqual({ error: "unauthorized" });
      }
      const sessions = await app.query("SELECT 1 FROM sessions WHERE user_id = $1", [member.userId]);
      expect(sessions).toHaveLength(0);

      const signIn = await postJson(app, "/api/auth/dev", { telegramId: member.telegramId });
      expect(signIn.status).toBe(403);
      expect(await signIn.json()).toEqual({ error: "no_access" });

      // Given back, they sign in again; the sessions that were ended stay ended.
      await patchJson(app, `/api/members/${member.userId}`, { isActive: true }, admin);
      expect((await get(app, "/api/me", phone)).status).toBe(401);
      expect((await get(app, "/api/me", await signInAs(app, member.telegramId))).status).toBe(200);
    });

    it("a sign-in that meets a deactivation in flight waits for it, and is refused once it is done", async () => {
      const member = await addMember("driver");
      const pool = new pg.Pool({ connectionString: app.databaseUrl });
      const client = await pool.connect();
      try {
        // The admin's change, made but not yet committed.
        await client.query("BEGIN");
        await client.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id = $2", [companyId, member.userId]);
        await client.query("DELETE FROM sessions WHERE company_id = $1 AND user_id = $2", [companyId, member.userId]);

        let answered = false;
        const signIn = postJson(app, "/api/auth/dev", { telegramId: member.telegramId }).finally(() => {
          answered = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(answered).toBe(false);

        await client.query("COMMIT");
        const response = await signIn;
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "no_access" });
        expect(await app.query("SELECT 1 FROM sessions WHERE user_id = $1", [member.userId])).toHaveLength(0);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
        await pool.end();
      }
    });

    it("giving access back ends a session that slipped in while the member had none", async () => {
      const member = await addMember("driver");
      await patchJson(app, `/api/members/${member.userId}`, { isActive: false }, admin);
      // What a sign-in racing with the deactivation could leave behind: a live session of a member without access.
      const token = "left-behind-by-a-race-0123456789abcdefghijk";
      await app.query(
        "INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES (encode(sha256($1::bytea), 'hex'), $2, $3, now() + interval '1 day')",
        [token, companyId, member.userId],
      );
      const stale = `safar_session=${token}`;
      expect((await get(app, "/api/me", stale)).status).toBe(401);

      const response = await patchJson(app, `/api/members/${member.userId}`, { isActive: true }, admin);

      expect(response.status).toBe(200);
      expect((await response.json()).member).toEqual({ ...member, isActive: true });
      expect(await app.query("SELECT 1 FROM sessions WHERE user_id = $1", [member.userId])).toHaveLength(0);
      expect((await get(app, "/api/me", stale)).status).toBe(401);
      // A sign-in after that is a session like any other, and a change that leaves access as it is ends nothing.
      const fresh = await signInAs(app, member.telegramId);
      await patchJson(app, `/api/members/${member.userId}`, { isActive: true, role: "office" }, admin);
      expect((await get(app, "/api/me", fresh)).status).toBe(200);
    });

    it("a session of a membership that was switched off in the database stops at the next request", async () => {
      const member = await addMember("driver");
      const cookie = await signInAs(app, member.telegramId);

      // Not through the API: the session row is still there, only the membership is off.
      await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id = $2", [companyId, member.userId]);

      expect((await get(app, "/api/me", cookie)).status).toBe(401);
      expect((await get(app, "/api/currencies", cookie)).status).toBe(401);
    });

    it("changing only the name or the role leaves the member signed in", async () => {
      const member = await addMember("driver");
      const cookie = await signInAs(app, member.telegramId);

      await patchJson(app, `/api/members/${member.userId}`, { name: "Renamed", role: "owner", isActive: true }, admin);

      expect(await (await get(app, "/api/me", cookie)).json()).toMatchObject({ user: { name: "Renamed" }, role: "owner" });
    });

    it("refuses a name with the NUL character in it, which PostgreSQL keeps in no text, and changes nothing", async () => {
      const member = await addMember("driver", "Kept name");

      const responses = [
        await patchJson(app, `/api/members/${member.userId}`, { name: "a\u0000b" }, admin),
        // Nothing else of the request is done either.
        await patchJson(app, `/api/members/${member.userId}`, { name: "a\u0000b", role: "owner", isActive: false }, admin),
      ];

      for (const response of responses) {
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "bad_request" });
      }
      expect(await memberOf(member.userId)).toEqual(member);
    });

    it("answers not_found for a user who is not a member", async () => {
      const response = await patchJson(app, "/api/members/999999", { role: "owner" }, admin);

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    });

    it.each([
      ["1", {}],
      ["1", { role: "boss" }],
      ["1", { name: "" }],
      ["1", { name: "  " }],
      ["1", { isActive: "no" }],
      ["1", { telegramId: 5 }],
      ["abc", { role: "owner" }],
      ["0", { role: "owner" }],
      ["1;DROP", { role: "owner" }],
    ])("refuses /api/members/%s with %j", async (userId, body) => {
      const response = await patchJson(app, `/api/members/${encodeURIComponent(userId)}`, body, admin);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
    });
  });

  describe("the history of changes (audit_log)", () => {
    type Audit = { table_name: string; row_id: string; user_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null };
    const adminUserId = async () => (await (await get(app, "/api/me", admin)).json()).user.id as number;
    const history = (table: string, userId: number) =>
      app.query<Audit>(
        "SELECT table_name, row_id, user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = $2 AND row_id = $3 ORDER BY id",
        [companyId, table, String(userId)],
      );

    it("records who added a member", async () => {
      const member = await addMember("driver");

      const rows = await history("memberships", member.userId);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ user_id: String(await adminUserId()), before: null });
      expect(rows[0]!.after).toMatchObject({ company_id: companyId, user_id: member.userId, role: "driver", is_active: true, created_by: await adminUserId() });
    });

    it("records who changed a role, with the row before and after", async () => {
      const member = await addMember("driver");

      await patchJson(app, `/api/members/${member.userId}`, { role: "owner" }, admin);

      const rows = await history("memberships", member.userId);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ user_id: String(await adminUserId()) });
      expect(rows[1]!.before).toMatchObject({ role: "driver", is_active: true });
      expect(rows[1]!.after).toMatchObject({ role: "owner", is_active: true });
    });

    it("records another admin as the one who acted when it was them", async () => {
      const second = await addMember("admin");
      const target = await addMember("driver");

      await patchJson(app, `/api/members/${target.userId}`, { isActive: false }, await signInAs(app, second.telegramId));

      const rows = await history("memberships", target.userId);
      expect(rows.at(-1)).toMatchObject({ user_id: String(second.userId) });
      expect(rows.at(-1)!.after).toMatchObject({ is_active: false });
      await patchJson(app, `/api/members/${second.userId}`, { isActive: false }, admin);
    });

    it("records a new name as a change of the membership and a new language as a change of the person", async () => {
      const member = await addMember("driver", "Before");

      await patchJson(app, `/api/members/${member.userId}`, { name: "After" }, admin);
      await patchJson(app, "/api/me", { lang: "uz" }, await signInAs(app, member.telegramId));

      const renamed = await history("memberships", member.userId);
      expect(renamed).toHaveLength(2);
      expect(renamed[1]).toMatchObject({ user_id: String(await adminUserId()), before: { name: "Before" }, after: { name: "After" } });
      const person = await history("users", member.userId);
      expect(person).toHaveLength(1);
      expect(person[0]).toMatchObject({ user_id: String(member.userId), before: { lang: "ru" }, after: { lang: "uz" } });
    });

    it("records nothing when a request changed nothing or was refused", async () => {
      const member = await addMember("driver", "Same");
      const count = async () => (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log"))[0]!.n;
      const before = await count();

      await patchJson(app, `/api/members/${member.userId}`, { name: "Same", role: "driver", isActive: true }, admin);
      await patchJson(app, `/api/members/${member.userId}`, { role: "boss" }, admin);
      await postJson(app, "/api/members", { telegramId: member.telegramId, name: "Same", role: "driver" }, admin);

      expect(await count()).toBe(before);
    });

    it("shows the system (no user) for what the admin command line did", async () => {
      const first = (await members()).find((member) => member.telegramId === String(ADMIN))!;

      const rows = await history("memberships", first.userId);

      expect(rows[0]).toMatchObject({ user_id: null, before: null });
    });
  });
});

describe("the last admin", () => {
  let app: TestApp;
  let companyId: number;

  beforeAll(async () => {
    app = await startTestApp();
    companyId = (await app.admin.createCompany("Fleet")).id;
  });

  afterAll(async () => {
    await app?.close();
  });

  let nextTelegramId = 100;
  /** A fresh company state is too slow per test: each test works with admins of its own and leaves one behind. */
  const newAdmin = async () => {
    const telegramId = nextTelegramId++;
    const member = await app.admin.addMember(companyId, telegramId, `Admin ${telegramId}`, "admin");
    return { ...member, cookie: await signInAs(app, telegramId) };
  };
  const activeAdmins = async () =>
    (await app.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE company_id = $1 AND role = 'admin' AND is_active", [companyId])).map(
      (row) => Number(row.user_id),
    );
  /** Leaves `keep` as the only active admin. */
  const onlyAdmin = async (keep: number) => {
    await app.query("UPDATE memberships SET role = 'office' WHERE company_id = $1 AND role = 'admin' AND user_id <> $2", [companyId, keep]);
  };

  it("cannot give up the role or the access while nobody else is an admin", async () => {
    const only = await newAdmin();
    await onlyAdmin(only.userId);

    for (const change of [{ role: "owner" }, { isActive: false }, { role: "driver", isActive: false }]) {
      const response = await patchJson(app, `/api/members/${only.userId}`, change, only.cookie);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "last_admin" });
    }

    expect(await activeAdmins()).toEqual([only.userId]);
    expect((await get(app, "/api/members", only.cookie)).status).toBe(200);
    // What does not touch the role is still allowed.
    expect((await patchJson(app, `/api/members/${only.userId}`, { name: "Still admin", role: "admin" }, only.cookie)).status).toBe(200);
  });

  it("an inactive admin does not count as one", async () => {
    const only = await newAdmin();
    const former = await newAdmin();
    await onlyAdmin(only.userId);
    await app.query("UPDATE memberships SET role = 'admin', is_active = false WHERE company_id = $1 AND user_id = $2", [companyId, former.userId]);

    const response = await patchJson(app, `/api/members/${only.userId}`, { role: "owner" }, only.cookie);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "last_admin" });
  });

  it("can step down once there is a second admin", async () => {
    const first = await newAdmin();
    await onlyAdmin(first.userId);
    const second = await newAdmin();

    const response = await patchJson(app, `/api/members/${first.userId}`, { role: "owner" }, first.cookie);

    expect(response.status).toBe(200);
    expect(await activeAdmins()).toEqual([second.userId]);
    // And is no admin from then on.
    expect((await get(app, "/api/members", first.cookie)).status).toBe(403);
  });

  it("two admins who step down at the same moment: one does, the other is refused", async () => {
    for (let round = 0; round < 8; round++) {
      const first = await newAdmin();
      const second = await newAdmin();
      await onlyAdmin(first.userId);
      await app.query("UPDATE memberships SET role = 'admin' WHERE company_id = $1 AND user_id = $2", [companyId, second.userId]);
      const change = round % 2 === 0 ? { role: "owner" } : { isActive: false };

      const responses = await Promise.all([
        patchJson(app, `/api/members/${first.userId}`, change, first.cookie),
        patchJson(app, `/api/members/${second.userId}`, change, second.cookie),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const refused = responses.find((response) => response.status === 409)!;
      expect(await refused.json()).toEqual({ error: "last_admin" });
      expect(await activeAdmins()).toHaveLength(1);
    }
  });

  it("two admins who remove each other at the same moment leave one admin", async () => {
    for (let round = 0; round < 8; round++) {
      const first = await newAdmin();
      const second = await newAdmin();
      await onlyAdmin(first.userId);
      await app.query("UPDATE memberships SET role = 'admin' WHERE company_id = $1 AND user_id = $2", [companyId, second.userId]);

      const responses = await Promise.all([
        patchJson(app, `/api/members/${second.userId}`, { role: "driver" }, first.cookie),
        patchJson(app, `/api/members/${first.userId}`, { role: "driver" }, second.cookie),
      ]);

      // The one who came second is no admin any more by the time their change is looked at.
      expect(responses.map((response) => response.status).sort()).toEqual([200, 403]);
      expect(await activeAdmins()).toHaveLength(1);
    }
  });
});
