import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSetupError, migrate } from "../src/migrate.js";
import { createBlankDatabase } from "./helpers/test-app.js";

describe("migrations", () => {
  let database: Awaited<ReturnType<typeof createBlankDatabase>> | undefined;
  let pool: pg.Pool | undefined;

  const open = async (options?: { encoding?: string }) => {
    database = await createBlankDatabase(options);
    pool = new pg.Pool({ connectionString: database.url });
    return pool;
  };

  afterEach(async () => {
    await pool?.end();
    await database?.drop();
    pool = undefined;
    database = undefined;
  });

  it("apply cleanly to an empty database and create exactly the tables of the foundation and the invites", async () => {
    const db = await open();

    const applied = await migrate(db);

    expect(applied).toEqual(["0001_foundation.sql", "0002_invites.sql"]);
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "audit_log",
      "companies",
      "company_currencies",
      "company_settings",
      "currencies",
      "invites",
      "memberships",
      "schema_migrations",
      "sessions",
      "users",
    ]);
  });

  it("are a no-op the second time", async () => {
    const db = await open();
    await migrate(db);

    expect(await migrate(db)).toEqual([]);

    const recorded = await db.query("SELECT name FROM schema_migrations ORDER BY name");
    expect(recorded.rows).toEqual([{ name: "0001_foundation.sql" }, { name: "0002_invites.sql" }]);
  });

  it("add the invites to a database that already runs the foundation, and keep what is in it", async () => {
    const db = await open();
    // A server deployed before the invites: the first migration only, and a company with its admin.
    await migrate(db);
    await db.query("DROP TABLE invites");
    await db.query("DELETE FROM schema_migrations WHERE name = '0002_invites.sql'");
    await db.query("INSERT INTO companies (name) VALUES ('Deployed')");
    await db.query("INSERT INTO users (telegram_id) VALUES (1001)");
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) SELECT c.id, u.id, 'Admin', 'admin' FROM companies c, users u");

    expect(await migrate(db)).toEqual(["0002_invites.sql"]);

    expect((await db.query("SELECT name, role FROM memberships")).rows).toEqual([{ name: "Admin", role: "admin" }]);
    await db.query(
      "INSERT INTO invites (company_id, code, name, role, created_by, expires_at) SELECT company_id, 'abcdefghijklmnopqrstuv', 'Driver', 'driver', user_id, now() FROM memberships",
    );
    expect((await db.query("SELECT table_name FROM audit_log WHERE table_name = 'invites'")).rows).toHaveLength(1);
  });

  it("are applied once when two servers start at the same time", async () => {
    const db = await open();

    const runs = await Promise.all([migrate(db), migrate(db)]);

    expect(runs.map((run) => run.length).sort()).toEqual([0, 2]);
  });

  it("seed the seven currencies with two decimal places and names in both languages", async () => {
    const db = await open();
    await migrate(db);

    const rows = await db.query<{ code: string; minor_exponent: number; name_ru: string; name_uz: string }>(
      "SELECT code, minor_exponent, name_ru, name_uz FROM currencies ORDER BY code",
    );

    expect(rows.rows.map((row) => row.code)).toEqual(["BYN", "CNY", "KGS", "KZT", "RUB", "USD", "UZS"]);
    for (const row of rows.rows) {
      expect(row.minor_exponent).toBe(2);
      expect(row.name_ru).toMatch(/[А-Яа-я]/);
      expect(row.name_uz).toMatch(/^[A-Za-zʻ ]+$/);
    }
  });

  it("refuse a database that cannot store Russian and Uzbek text", async () => {
    const db = await open({ encoding: "WIN1252" });

    await expect(migrate(db)).rejects.toBeInstanceOf(DatabaseSetupError);
  });

  it("refuse a database that a newer version has changed", async () => {
    const db = await open();
    await migrate(db);
    await db.query("INSERT INTO schema_migrations (name) VALUES ('9999_from_the_future.sql')");

    await expect(migrate(db)).rejects.toBeInstanceOf(DatabaseSetupError);
  });
});
