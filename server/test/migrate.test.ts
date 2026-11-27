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

  it("apply cleanly to an empty database and create exactly the tables of the foundation", async () => {
    const db = await open();

    const applied = await migrate(db);

    expect(applied).toEqual(["0001_foundation.sql"]);
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "audit_log",
      "companies",
      "company_currencies",
      "company_settings",
      "currencies",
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

    const recorded = await db.query("SELECT name FROM schema_migrations");
    expect(recorded.rows).toEqual([{ name: "0001_foundation.sql" }]);
  });

  it("are applied once when two servers start at the same time", async () => {
    const db = await open();

    const runs = await Promise.all([migrate(db), migrate(db)]);

    expect(runs.map((run) => run.length).sort()).toEqual([0, 1]);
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
