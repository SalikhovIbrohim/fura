import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "../src/db.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const FOREIGN_KEY = "23503";
const UNIQUE = "23505";
const CHECK = "23514";
const NOT_NULL = "23502";

/** What the database itself refuses, whatever the code above it does. */
describe("the database", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let firstId: number;
  let secondId: number;
  let adminUserId: number;
  let outsiderUserId: number;

  const rejected = async (sql: string, params: unknown[] = []) => {
    try {
      await pool.query(sql, params);
    } catch (error) {
      return { code: (error as { code?: string }).code, constraint: (error as { constraint?: string }).constraint };
    }
    return { code: "accepted", constraint: undefined };
  };

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    firstId = (await app.admin.createCompany("First")).id;
    secondId = (await app.admin.createCompany("Second")).id;
    adminUserId = (await app.admin.addMember(firstId, 1001, "Admin One", "admin")).userId;
    outsiderUserId = (await app.admin.addMember(secondId, 2001, "Admin Two", "admin")).userId;
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  it("creating a company gives it its settings and all seven currencies", async () => {
    const settings = await app.query("SELECT app_name, payment_due_days, closed_through, telegram_group_id, google_sheet_id, created_by FROM company_settings WHERE company_id = $1", [firstId]);
    const currencies = await app.query<{ currency_code: string; is_active: boolean }>(
      "SELECT currency_code, is_active FROM company_currencies WHERE company_id = $1 ORDER BY currency_code",
      [firstId],
    );

    expect(settings).toEqual([{ app_name: "Trucknote", payment_due_days: 30, closed_through: null, telegram_group_id: null, google_sheet_id: null, created_by: null }]);
    expect(currencies.map((row) => row.currency_code)).toEqual(["BYN", "CNY", "KGS", "KZT", "RUB", "USD", "UZS"]);
    expect(currencies.every((row) => row.is_active)).toBe(true);
  });

  it("creates the company, its settings and its currencies together or not at all", async () => {
    const before = await app.query("SELECT id FROM companies");

    // An empty app name breaks the settings row, the second of the three inserts.
    await expect(app.admin.createCompany("Half made", "   ")).rejects.toMatchObject({ code: CHECK });

    expect(await app.query("SELECT id FROM companies")).toEqual(before);
  });

  it("rejects a session for a user who has no membership in that company", async () => {
    const expires = new Date(Date.now() + 60_000);

    // A real user and a real company, but not together.
    expect(await rejected("INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES ('a', $1, $2, $3)", [firstId, outsiderUserId, expires])).toMatchObject({
      code: FOREIGN_KEY,
    });
    expect(await rejected("INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES ('b', $1, $2, $3)", [secondId, adminUserId, expires])).toMatchObject({
      code: FOREIGN_KEY,
    });
    // Together, it is accepted.
    expect(await rejected("INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES ('c', $1, $2, $3)", [firstId, adminUserId, expires])).toMatchObject({
      code: "accepted",
    });
    // And a session cannot be moved to another company afterwards.
    expect(await rejected("UPDATE sessions SET company_id = $1 WHERE token_hash = 'c'", [secondId])).toMatchObject({ code: FOREIGN_KEY });
  });

  it("rejects a session without a company, a user or an end, and two sessions with one token", async () => {
    const expires = new Date(Date.now() + 60_000);

    expect((await rejected("INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES ('d', NULL, $1, $2)", [adminUserId, expires])).code).toBe(NOT_NULL);
    expect((await rejected("INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES ('d', $1, NULL, $2)", [firstId, expires])).code).toBe(NOT_NULL);
    expect((await rejected("INSERT INTO sessions (token_hash, company_id, user_id) VALUES ('d', $1, $2)", [firstId, adminUserId])).code).toBe(NOT_NULL);
    expect((await rejected("INSERT INTO sessions (token_hash, company_id, user_id, expires_at) VALUES ('c', $1, $2, $3)", [firstId, adminUserId, expires])).code).toBe(UNIQUE);
  });

  it("rejects a second settings row for a company, and settings of no company", async () => {
    expect(await rejected("INSERT INTO company_settings (company_id, app_name) VALUES ($1, 'Again')", [firstId])).toMatchObject({ code: UNIQUE });
    expect(await rejected("INSERT INTO company_settings (company_id, app_name) VALUES (999999, 'Nobody')")).toMatchObject({ code: FOREIGN_KEY });
  });

  it("rejects a second membership of one person in one company, and an unknown role", async () => {
    expect((await rejected("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Again', 'driver')", [firstId, adminUserId])).code).toBe(UNIQUE);
    expect((await rejected("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Boss', 'boss')", [secondId, adminUserId])).code).toBe(CHECK);
    expect((await rejected("UPDATE memberships SET role = 'superuser' WHERE company_id = $1 AND user_id = $2", [firstId, adminUserId])).code).toBe(CHECK);
    expect((await rejected("INSERT INTO memberships (company_id, user_id, name, role) VALUES (999999, $1, 'Nowhere', 'driver')", [adminUserId])).code).toBe(FOREIGN_KEY);
  });

  it("rejects a membership without a name or with a blank one, in a new row and in a rename", async () => {
    expect((await rejected("INSERT INTO memberships (company_id, user_id, role) VALUES ($1, $2, 'driver')", [secondId, adminUserId])).code).toBe(NOT_NULL);
    expect((await rejected("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, '  ', 'driver')", [secondId, adminUserId])).code).toBe(CHECK);
    expect((await rejected("UPDATE memberships SET name = '' WHERE company_id = $1 AND user_id = $2", [firstId, adminUserId])).code).toBe(CHECK);
  });

  it("keeps no name on the person: a name belongs to a membership", async () => {
    const columns = await app.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY column_name",
    );

    expect(columns.map((row) => row.column_name)).toEqual(["created_at", "id", "lang", "telegram_id"]);
  });

  it("rejects a 'created by' that names a person outside the company", async () => {
    await pool.query("INSERT INTO users (telegram_id) VALUES (3001)");
    const newcomer = (await app.query<{ id: string }>("SELECT id FROM users WHERE telegram_id = 3001"))[0]!.id;

    expect((await rejected("INSERT INTO memberships (company_id, user_id, name, role, created_by) VALUES ($1, $2, 'Newcomer', 'driver', $3)", [firstId, newcomer, outsiderUserId])).code).toBe(FOREIGN_KEY);
    expect((await rejected("INSERT INTO memberships (company_id, user_id, name, role, created_by) VALUES ($1, $2, 'Newcomer', 'driver', $3)", [firstId, newcomer, adminUserId])).code).toBe("accepted");
  });

  it("rejects two people with one Telegram account, an unknown language and a person without an account", async () => {
    expect((await rejected("INSERT INTO users (telegram_id) VALUES (1001)")).code).toBe(UNIQUE);
    expect((await rejected("INSERT INTO users (telegram_id, lang) VALUES (3002, 'en')")).code).toBe(CHECK);
    expect((await rejected("INSERT INTO users (telegram_id) VALUES (NULL)")).code).toBe(NOT_NULL);
  });

  it("rejects a currency of a company that is not in the global list, and one listed twice", async () => {
    expect((await rejected("INSERT INTO company_currencies (company_id, currency_code) VALUES ($1, 'EUR')", [firstId])).code).toBe(FOREIGN_KEY);
    expect((await rejected("INSERT INTO company_currencies (company_id, currency_code) VALUES ($1, 'USD')", [firstId])).code).toBe(UNIQUE);
    expect((await rejected("INSERT INTO currencies (code, minor_exponent, name_ru, name_uz) VALUES ('usd', 2, 'x', 'x')")).code).toBe(CHECK);
  });

  it("keeps a Telegram id of 64 bits exact, and hands it to the server as text", async () => {
    await pool.query("INSERT INTO users (telegram_id, lang) VALUES ('9223372036854775807', 'uz')");

    const rows = await pool.query("SELECT telegram_id FROM users WHERE lang = 'uz'");

    expect(rows.rows).toEqual([{ telegram_id: "9223372036854775807" }]);
  });

  describe("the history of changes", () => {
    type Audit = { table_name: string; row_id: string; user_id: string | null; before: unknown; after: Record<string, unknown> | null };
    const lastAudit = async (table: string) =>
      (await app.query<Audit>("SELECT table_name, row_id, user_id, before, after FROM audit_log WHERE table_name = $1 ORDER BY id DESC LIMIT 1", [table]))[0]!;

    it("names the user of the transaction that made the change", async () => {
      await withTransaction(pool, adminUserId, (client) => client.query("UPDATE company_settings SET payment_due_days = 45 WHERE company_id = $1", [firstId]));

      expect(await lastAudit("company_settings")).toMatchObject({
        row_id: String(firstId),
        user_id: String(adminUserId),
        before: { payment_due_days: 30 },
        after: { payment_due_days: 45 },
      });
    });

    it("names nobody when the transaction named nobody, also on a connection that named someone before", async () => {
      const single = new pg.Pool({ connectionString: app.databaseUrl, max: 1 });
      try {
        await withTransaction(single, adminUserId, (client) => client.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [firstId]));
        expect(await lastAudit("company_currencies")).toMatchObject({ row_id: "KGS", user_id: String(adminUserId), after: { is_active: false } });

        // The same connection, outside withTransaction: the setting ended with the transaction.
        await single.query("UPDATE company_currencies SET is_active = true WHERE company_id = $1 AND currency_code = 'KGS'", [firstId]);
        expect(await lastAudit("company_currencies")).toMatchObject({ row_id: "KGS", user_id: null, after: { is_active: true } });

        await withTransaction(single, null, (client) => client.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [firstId]));
        expect(await lastAudit("company_currencies")).toMatchObject({ user_id: null, after: { is_active: false } });
      } finally {
        await single.end();
      }
    });

    it("keeps nothing of a transaction that was rolled back", async () => {
      const count = async () => (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log"))[0]!.n;
      const before = await count();

      await expect(
        withTransaction(pool, adminUserId, async (client) => {
          await client.query("UPDATE company_settings SET app_name = 'Never' WHERE company_id = $1", [firstId]);
          throw new Error("changed my mind");
        }),
      ).rejects.toThrow("changed my mind");

      expect(await count()).toBe(before);
      expect(await app.query("SELECT app_name FROM company_settings WHERE company_id = $1", [firstId])).toEqual([{ app_name: "Trucknote" }]);
    });

    it("rejects a change by a user who is not a member of the company it changes", async () => {
      await expect(
        withTransaction(pool, outsiderUserId, (client) => client.query("UPDATE company_settings SET app_name = 'Taken' WHERE company_id = $1", [firstId])),
      ).rejects.toMatchObject({ code: FOREIGN_KEY });

      expect(await app.query("SELECT app_name FROM company_settings WHERE company_id = $1", [firstId])).toEqual([{ app_name: "Trucknote" }]);
    });

    it("writes a person's own change only into the company it was made from, and nowhere when no company is named", async () => {
      // The admin of the first company joins the second too.
      await app.admin.addMember(secondId, 1001, "Admin One", "driver");
      const usersHistory = () =>
        app.query<{ company_id: string; user_id: string | null; after: { lang: string } }>(
          "SELECT company_id, user_id, after FROM audit_log WHERE table_name = 'users' AND row_id = $1 ORDER BY id",
          [String(adminUserId)],
        );

      await withTransaction(pool, adminUserId, async (client) => {
        await client.query("SELECT set_config('safar.company_id', $1, true)", [String(secondId)]);
        await client.query("UPDATE users SET lang = 'uz' WHERE id = $1", [adminUserId]);
      });
      expect(await usersHistory()).toEqual([{ company_id: String(secondId), user_id: String(adminUserId), after: expect.objectContaining({ lang: "uz" }) }]);

      // No company named, also on a connection that named one before: no history in any company.
      await withTransaction(pool, adminUserId, (client) => client.query("UPDATE users SET lang = 'ru' WHERE id = $1", [adminUserId]));
      expect(await usersHistory()).toHaveLength(1);
    });

    it("records a deleted row with what it was", async () => {
      await withTransaction(pool, adminUserId, (client) => client.query("DELETE FROM company_currencies WHERE company_id = $1 AND currency_code = 'BYN'", [firstId]));

      expect(await lastAudit("company_currencies")).toMatchObject({ row_id: "BYN", user_id: String(adminUserId), before: { currency_code: "BYN" }, after: null });
    });
  });
});
