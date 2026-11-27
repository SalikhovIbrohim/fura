import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, patchJson, postJson, signInAs } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

type Member = { userId: number; telegramId: string; name: string; role: string; isActive: boolean };

describe("two companies in one installation", () => {
  let app: TestApp;
  let firstId: number;
  let secondId: number;
  let firstAdmin: string;
  let secondAdmin: string;
  let firstDriver: Member;

  const membersOf = async (cookie: string): Promise<Member[]> => (await (await get(app, "/api/members", cookie)).json()).members;

  beforeAll(async () => {
    app = await startTestApp();
    firstId = (await app.admin.createCompany("First fleet", "Safar One")).id;
    secondId = (await app.admin.createCompany("Second fleet", "Safar Two")).id;
    await app.admin.addMember(firstId, 1001, "Admin One", "admin");
    firstDriver = await app.admin.addMember(firstId, 1002, "Driver One", "driver");
    await app.admin.addMember(secondId, 2001, "Admin Two", "admin");
    await app.admin.addMember(secondId, 2002, "Driver Two", "driver");
    firstAdmin = await signInAs(app, 1001);
    secondAdmin = await signInAs(app, 2001);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("each admin is signed in to their own company", async () => {
    expect(await (await get(app, "/api/me", firstAdmin)).json()).toMatchObject({ company: { id: firstId, name: "First fleet", appName: "Safar One" } });
    expect(await (await get(app, "/api/me", secondAdmin)).json()).toMatchObject({ company: { id: secondId, name: "Second fleet", appName: "Safar Two" } });
  });

  it("an admin sees only the members of their own company", async () => {
    expect((await membersOf(firstAdmin)).map((member) => member.name).sort()).toEqual(["Admin One", "Driver One"]);
    expect((await membersOf(secondAdmin)).map((member) => member.name).sort()).toEqual(["Admin Two", "Driver Two"]);
  });

  it("an admin cannot change a member of the other company: to them there is no such member", async () => {
    const before = await membersOf(firstAdmin);
    const driverCookie = await signInAs(app, 1002);

    for (const change of [{ role: "admin" }, { isActive: false }, { name: "Taken over" }]) {
      const response = await patchJson(app, `/api/members/${firstDriver.userId}`, change, secondAdmin);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }

    expect(await membersOf(firstAdmin)).toEqual(before);
    expect(await (await get(app, "/api/me", driverCookie)).json()).toMatchObject({ user: { name: "Driver One" }, role: "driver" });
  });

  it("an admin cannot remove the other company's only admin either", async () => {
    const firstAdminMember = (await membersOf(firstAdmin)).find((member) => member.role === "admin")!;

    const response = await patchJson(app, `/api/members/${firstAdminMember.userId}`, { role: "driver" }, secondAdmin);

    expect(response.status).toBe(404);
    expect((await get(app, "/api/members", firstAdmin)).status).toBe(200);
  });

  it("adding a person of the other company makes them a member here only, under the name given here", async () => {
    const response = await postJson(app, "/api/members", { telegramId: 1002, name: "Another name", role: "admin" }, secondAdmin);

    expect(response.status).toBe(201);
    const { member } = await response.json();
    // The same Telegram account, but nothing of what the first company calls it comes back.
    expect(member).toEqual({ userId: firstDriver.userId, telegramId: "1002", name: "Another name", role: "admin", isActive: true });
    expect(JSON.stringify(await membersOf(secondAdmin))).not.toContain("Driver One");

    // In the first company nothing changed, and that is where they sign in (the lowest company id).
    expect((await membersOf(firstAdmin)).find((m) => m.userId === firstDriver.userId)).toEqual(firstDriver);
    expect(await (await get(app, "/api/me", await signInAs(app, 1002))).json()).toMatchObject({ company: { id: firstId }, role: "driver" });

    // Taking access away in the second company ends nothing in the first.
    const driverCookie = await signInAs(app, 1002);
    await patchJson(app, `/api/members/${firstDriver.userId}`, { isActive: false }, secondAdmin);
    expect((await get(app, "/api/me", driverCookie)).status).toBe(200);
    expect((await membersOf(firstAdmin)).find((m) => m.userId === firstDriver.userId)).toEqual(firstDriver);
  });

  it("a name is the company's own: renaming a shared account in one company changes nothing in the other", async () => {
    // Telegram account 3001 is in both companies, under a name each company chose.
    const inFirst = await app.admin.addMember(firstId, 3001, "Rustam aka", "office");
    const added = await postJson(app, "/api/members", { telegramId: 3001, name: "Rustam Karimov", role: "owner" }, secondAdmin);
    expect(added.status).toBe(201);
    const inSecond: Member = (await added.json()).member;
    // Adding an account that exists does not show what the other company calls it.
    expect(inSecond).toEqual({ userId: inFirst.userId, telegramId: "3001", name: "Rustam Karimov", role: "owner", isActive: true });
    const nameIn = async (cookie: string) => (await membersOf(cookie)).find((m) => m.telegramId === "3001")!.name;

    const renamed = await patchJson(app, `/api/members/${inSecond.userId}`, { name: "Renamed by second" }, secondAdmin);

    expect(renamed.status).toBe(200);
    expect((await renamed.json()).member.name).toBe("Renamed by second");
    expect(await nameIn(secondAdmin)).toBe("Renamed by second");
    expect(await nameIn(firstAdmin)).toBe("Rustam aka");
    // The person sees, in each company, the name that company gave: GET /api/me follows the session's company.
    const signedIn = await postJson(app, "/api/auth/dev", { telegramId: 3001 });
    expect(await signedIn.json()).toMatchObject({ user: { name: "Rustam aka" }, company: { id: firstId } });
    await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id = $2", [firstId, inFirst.userId]);
    const inSecondNow = await (await get(app, "/api/me", await signInAs(app, 3001))).json();
    expect(inSecondNow).toMatchObject({ user: { name: "Renamed by second" }, company: { id: secondId }, role: "owner" });
    // And the rename is history of the second company only.
    const history = await app.query<{ company_id: string }>(
      "SELECT company_id FROM audit_log WHERE row_id = $1 AND (before ->> 'name' = 'Rustam Karimov' OR after ->> 'name' = 'Renamed by second')",
      [String(inFirst.userId)],
    );
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((row) => row.company_id === String(secondId))).toBe(true);
    await app.query("DELETE FROM sessions WHERE user_id = $1", [inFirst.userId]);
  });

  it("the last-admin rule is counted per company", async () => {
    const secondAdminMember = (await membersOf(secondAdmin)).find((member) => member.telegramId === "2001")!;

    // The first company has an admin; that does not let the second company lose its own.
    const response = await patchJson(app, `/api/members/${secondAdminMember.userId}`, { role: "owner" }, secondAdmin);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "last_admin" });
  });

  it("the history of one company holds nothing of the other", async () => {
    const rows = await app.query<{ company_id: string; table_name: string; after: { company_id?: number } | null }>(
      "SELECT company_id, table_name, after FROM audit_log",
    );

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(String(row.after?.company_id)).toBe(row.company_id);
    }
  });

  it("each company has its own list of currencies", async () => {
    await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'BYN'", [secondId]);

    const first = (await (await get(app, "/api/currencies", firstAdmin)).json()).currencies;
    const second = (await (await get(app, "/api/currencies", secondAdmin)).json()).currencies;

    expect(first.find((c: { code: string }) => c.code === "BYN").isActive).toBe(true);
    expect(second.find((c: { code: string }) => c.code === "BYN").isActive).toBe(false);
  });
});
