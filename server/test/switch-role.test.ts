import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, patchJson, postJson, signInAs } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** One person tries every role from one phone (docs/spec.md, section 26). */
describe("an admin moves himself to another role and back", () => {
  let app: TestApp;
  let companyId: number;
  let admin: string;

  const become = (cookie: string, role: string) => postJson(app, "/api/me/role", { role }, cookie);
  const status = async (path: string, cookie: string) => (await get(app, path, cookie)).status;
  const count = async (table: string, userId: number) => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1 AND user_id = $2`, [companyId, userId]))[0]!.n;

  beforeAll(async () => {
    app = await startTestApp();
    companyId = (await app.admin.createCompany("Fleet")).id;
    await app.admin.addMember(companyId, 1001, "Ibrohim", "admin");
    await app.admin.addMember(companyId, 1002, "Akmal", "owner");
    await app.admin.addMember(companyId, 1003, "Sardor", "driver");
    await app.admin.addMember(companyId, 1004, "Dilnoza", "office");
    admin = await signInAs(app, 1001);
  });
  afterAll(async () => {
    await app?.close();
  });

  it("is for an admin alone", async () => {
    for (const telegramId of [1002, 1003, 1004]) {
      const cookie = await signInAs(app, telegramId);
      expect((await (await get(app, "/api/me", cookie)).json()).canSwitchRole).toBe(false);
      expect((await become(cookie, "admin")).status).toBe(403);
    }
    expect((await postJson(app, "/api/me/role", { role: "admin" }, undefined)).status).toBe(401);
    expect((await become(admin, "king")).status).toBe(400);
  });

  it("gives him the rights of that role and no others, with a card and a desk made once, and lets the only admin back", async () => {
    const me = await (await become(admin, "driver")).json();
    expect(me).toMatchObject({ role: "driver", canSwitchRole: true });
    expect(await status("/api/me/driver", admin)).toBe(200);
    expect(await status("/api/members", admin)).toBe(403);
    expect(await status("/api/trips", admin)).toBe(403);

    expect((await become(admin, "office")).status).toBe(200);
    expect(await status("/api/settlements", admin)).toBe(200);
    expect(await status("/api/me/driver", admin)).toBe(403);

    expect((await become(admin, "owner")).status).toBe(200);
    expect(await status("/api/trips", admin)).toBe(200);
    expect(await status("/api/members", admin)).toBe(403);

    expect((await become(admin, "driver")).status).toBe(200);
    expect((await become(admin, "office")).status).toBe(200);
    expect((await become(admin, "admin")).status).toBe(200);
    expect(await status("/api/members", admin)).toBe(200);
    expect([await count("drivers", me.user.id), await count("cash_desks", me.user.id)]).toEqual([1, 1]);
    // Every move is in the history, in his own name.
    const moves = await app.query<{ role: string }>("SELECT after ->> 'role' AS role FROM audit_log WHERE table_name = 'memberships' AND user_id = $1 AND before ->> 'role' <> after ->> 'role' ORDER BY id", [me.user.id]);
    expect(moves.map((row) => row.role)).toEqual(["driver", "office", "owner", "driver", "office", "admin"]);
  });

  it("ends when another admin says what he is", async () => {
    await app.admin.addMember(companyId, 1005, "Second", "admin");
    const second = await signInAs(app, 1005);
    const { user } = await (await become(second, "owner")).json();

    expect((await patchJson(app, `/api/members/${user.id}`, { role: "office" }, admin)).status).toBe(200);
    expect(await (await get(app, "/api/me", second)).json()).toMatchObject({ role: "office", canSwitchRole: false });
    expect((await become(second, "admin")).status).toBe(403);
  });

  it("does not leave a driver's card on somebody another admin made something else", async () => {
    await app.admin.addMember(companyId, 1006, "Third", "admin");
    const third = await signInAs(app, 1006);
    const { user } = await (await become(third, "driver")).json();
    await become(third, "owner");

    const refused = await patchJson(app, `/api/members/${user.id}`, { role: "office" }, admin);
    expect([refused.status, await refused.json()]).toEqual([409, { error: "driver_card_linked" }]);
    // Access is taken away all the same, and with it the way back.
    expect((await patchJson(app, `/api/members/${user.id}`, { isActive: false }, admin)).status).toBe(200);
    expect((await patchJson(app, `/api/members/${user.id}`, { isActive: true }, admin)).status).toBe(200);
    expect((await become(await signInAs(app, 1006), "admin")).status).toBe(403);
  });
});
