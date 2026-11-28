import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createCompany } from "../src/accounts.js";
import { DatabaseSetupError, migrate } from "../src/migrate.js";
import { createBlankDatabase } from "./helpers/test-app.js";

const ALL = ["0001_foundation.sql", "0002_invites.sql", "0003_fleet_reference.sql", "0004_categories.sql"];

/**
 * Brings an empty database to where a server stood after the migrations named: each file run as the server runs it
 * and recorded as applied.
 */
async function applyOnly(db: pg.Pool, files: string[]): Promise<void> {
  await db.query("CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const file of files) {
    await db.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
    await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
  }
}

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

  it("apply cleanly to an empty database and create exactly the tables of the foundation, the invites and the reference lists", async () => {
    const db = await open();

    const applied = await migrate(db);

    expect(applied).toEqual(ALL);
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "audit_log",
      "cities",
      "clients",
      "companies",
      "company_currencies",
      "company_settings",
      "currencies",
      "drivers",
      "expense_categories",
      "income_types",
      "invites",
      "memberships",
      "schema_migrations",
      "sessions",
      "trucks",
      "users",
    ]);
  });

  it("are a no-op the second time", async () => {
    const db = await open();
    await migrate(db);

    expect(await migrate(db)).toEqual([]);

    const recorded = await db.query("SELECT name FROM schema_migrations ORDER BY name");
    expect(recorded.rows).toEqual(ALL.map((name) => ({ name })));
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

  it("add the reference lists to a database that already runs with a company, and give that company the starting set", async () => {
    const db = await open();
    // The production server as it stands: the first two migrations, one company with its settings and its admin,
    // and a second company to show that every company is seeded, each with rows of its own.
    await applyOnly(db, ["0001_foundation.sql", "0002_invites.sql"]);
    await db.query("INSERT INTO companies (name) VALUES ('Deployed'), ('Another')");
    await db.query("INSERT INTO company_settings (company_id, app_name) SELECT id, 'Logistics' FROM companies");
    await db.query("INSERT INTO users (telegram_id) VALUES (1001)");
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) SELECT c.id, u.id, 'Admin', 'admin' FROM companies c, users u WHERE c.name = 'Deployed'");
    const historyBefore = (await db.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n;

    expect(await migrate(db)).toEqual(["0003_fleet_reference.sql", "0004_categories.sql"]);

    // What was there is kept.
    expect((await db.query("SELECT name FROM companies ORDER BY id")).rows).toEqual([{ name: "Deployed" }, { name: "Another" }]);
    expect((await db.query("SELECT name, role FROM memberships")).rows).toEqual([{ name: "Admin", role: "admin" }]);
    // Each company has the starting set: 12 categories, 10 subcategories, 2 income types, the two system rows.
    const seeded = await db.query(
      `SELECT c.name,
              (SELECT count(*)::int FROM expense_categories e WHERE e.company_id = c.id AND e.parent_id IS NULL) AS categories,
              (SELECT count(*)::int FROM expense_categories e WHERE e.company_id = c.id AND e.parent_id IS NOT NULL) AS subcategories,
              (SELECT array_agg(e.system_code ORDER BY e.id) FROM expense_categories e WHERE e.company_id = c.id AND e.system_code IS NOT NULL) AS system,
              (SELECT array_agg(i.name_ru ORDER BY i.id) FROM income_types i WHERE i.company_id = c.id) AS income_types
         FROM companies c ORDER BY c.id`,
    );
    const set = { categories: 12, subcategories: 10, system: ["salary", "other"], income_types: ["Наличные", "Поступление на счёт"] };
    expect(seeded.rows).toEqual([{ name: "Deployed", ...set }, { name: "Another", ...set }]);
    const fuel = await db.query(
      `SELECT p.name_uz, p.proof, p.has_fuel_fields, array_agg(s.name_ru ORDER BY s.id) AS subs
         FROM expense_categories p JOIN expense_categories s ON s.company_id = p.company_id AND s.parent_id = p.id
         JOIN companies c ON c.id = p.company_id
        WHERE c.name = 'Deployed' AND p.name_ru = 'Топливо' GROUP BY p.id`,
    );
    expect(fuel.rows).toEqual([{ name_uz: "Yoqilgʻi", proof: "photo_or_video", has_fuel_fields: true, subs: ["Дизель", "AdBlue"] }]);
    // The system did it: the rows and their history name nobody.
    expect((await db.query("SELECT DISTINCT created_by FROM expense_categories")).rows).toEqual([{ created_by: null }]);
    const history = await db.query("SELECT table_name, count(*)::int AS n, count(user_id)::int AS users FROM audit_log WHERE id > $1 GROUP BY table_name ORDER BY table_name", [historyBefore]);
    expect(history.rows).toEqual([
      { table_name: "expense_categories", n: 44, users: 0 },
      { table_name: "income_types", n: 4, users: 0 },
    ]);
    // The other new lists start empty, and a later start of the server adds nothing.
    for (const table of ["trucks", "drivers", "clients", "cities"]) {
      expect((await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows, table).toEqual([{ n: 0 }]);
    }
    expect(await migrate(db)).toEqual([]);
    expect((await db.query("SELECT count(*)::int AS n FROM expense_categories")).rows).toEqual([{ n: 44 }]);
  });

  it("add the categories to a database without a company: there is nothing to seed, and a company made later gets the set", async () => {
    const db = await open();
    await migrate(db);

    expect((await db.query("SELECT count(*)::int AS n FROM expense_categories")).rows).toEqual([{ n: 0 }]);

    const company = await createCompany(db, { name: "Made later" });
    expect((await db.query("SELECT count(*)::int AS n FROM expense_categories WHERE company_id = $1", [company.id])).rows).toEqual([{ n: 22 }]);
    expect((await db.query("SELECT count(*)::int AS n FROM income_types WHERE company_id = $1", [company.id])).rows).toEqual([{ n: 2 }]);
  });

  it("are applied once when two servers start at the same time", async () => {
    const db = await open();

    const runs = await Promise.all([migrate(db), migrate(db)]);

    expect(runs.map((run) => run.length).sort()).toEqual([0, ALL.length]);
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
