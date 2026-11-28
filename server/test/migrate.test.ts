import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createCompany } from "../src/accounts.js";
import { DatabaseSetupError, MigrationFailedError, migrate } from "../src/migrate.js";
import { createBlankDatabase } from "./helpers/test-app.js";

const ALL = ["0001_foundation.sql", "0002_invites.sql", "0003_fleet_reference.sql", "0004_categories.sql", "0005_rates.sql", "0006_journal.sql"];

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

  it("apply cleanly to an empty database and create exactly the tables of the foundation, the invites, the reference lists, the rates and the journal", async () => {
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
      "documents",
      "drivers",
      "entry_lines",
      "expense_categories",
      "expenses",
      "income_types",
      "invites",
      "memberships",
      "outbox_messages",
      "rate_fetches",
      "rates",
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

    expect(await migrate(db)).toEqual(["0003_fleet_reference.sql", "0004_categories.sql", "0005_rates.sql", "0006_journal.sql"]);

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

  /** The production server as it stood before the rates: the first four migrations, and a company that works. */
  const deployedBeforeRates = async (db: pg.Pool): Promise<{ companyId: string; adminId: string }> => {
    await applyOnly(db, ALL.slice(0, 4));
    const companyId = (await db.query<{ id: string }>("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id")).rows[0]!.id;
    await db.query("INSERT INTO company_settings (company_id, app_name) VALUES ($1, 'Logistics')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const adminId = (await db.query<{ id: string }>("INSERT INTO users (telegram_id) VALUES (1001) RETURNING id")).rows[0]!.id;
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin')", [companyId, adminId]);
    return { companyId, adminId };
  };

  it("add the rates and the new guards to a database that already holds trucks and categories with rows, and keep every row", async () => {
    const db = await open();
    const { companyId, adminId } = await deployedBeforeRates(db);
    // Trucks typed with every habit of spacing, none of them the same truck twice.
    const plates = ["01 A 123 BC", "01 a 124 bc", "01A125BC", "  01  A 126 BC"];
    for (const plate of plates) {
      await db.query("INSERT INTO trucks (company_id, plate, trailer_type, created_by) VALUES ($1, $2, 'tent', $3)", [companyId, plate, adminId]);
    }
    await db.query("UPDATE trucks SET is_active = false WHERE plate = '01A125BC'");
    // What the admin could do before: a category of their own with a subcategory, and a subcategory under "other".
    const own = (
      await db.query<{ id: string }>(
        `INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, created_by)
         VALUES ($1, 'Мойка', 'Yuvish', true, true, true, true, false, $2) RETURNING id`,
        [companyId, adminId],
      )
    ).rows[0]!.id;
    const other = (await db.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'other'", [companyId])).rows[0]!.id;
    for (const [parent, name] of [
      [own, "Мойка кабины"],
      [other, "Под системной"],
    ]) {
      await db.query(
        `INSERT INTO expense_categories (company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company)
         VALUES ($1, $2, $3, 'Kichik toifa', true, true, true, false, false)`,
        [companyId, parent, name],
      );
    }
    const before = {
      trucks: (await db.query("SELECT * FROM trucks ORDER BY id")).rows,
      categories: (await db.query("SELECT * FROM expense_categories ORDER BY id")).rows,
      history: (await db.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n,
    };
    expect(before.trucks).toHaveLength(4);
    expect(before.categories).toHaveLength(25);

    expect(await migrate(db)).toEqual(["0005_rates.sql", "0006_journal.sql"]);

    // Every row is as it was, the subcategory under the system category included, and nothing was added to the history.
    expect((await db.query("SELECT * FROM trucks ORDER BY id")).rows).toEqual(before.trucks);
    expect((await db.query("SELECT * FROM expense_categories ORDER BY id")).rows).toEqual(before.categories);
    expect((await db.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n).toBe(before.history);
    // The rates start empty, and take a rate.
    expect((await db.query("SELECT count(*)::int AS n FROM rates")).rows).toEqual([{ n: 0 }]);
    expect((await db.query("SELECT count(*)::int AS n FROM rate_fetches")).rows).toEqual([{ n: 0 }]);
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-11-26', 12650, 'cbu')", [companyId]);
    // The new rules hold for the old rows: a plate that differs from an old one by its spaces only, a new
    // subcategory under a system category.
    await expect(db.query("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01a123bc', 'ref')", [companyId])).rejects.toMatchObject({
      code: "23505",
      constraint: "trucks_plate_key",
    });
    await expect(db.query("UPDATE trucks SET plate = '01 A 126 BC' WHERE plate = '01A125BC'")).rejects.toMatchObject({ constraint: "trucks_plate_key" });
    await expect(
      db.query(
        `INSERT INTO expense_categories (company_id, parent_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company)
         VALUES ($1, $2, 'Ещё одна', 'Yana bitta', true, true, true, false, false)`,
        [companyId, other],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "expense_categories_system_parent" });
    expect(await migrate(db)).toEqual([]);
  });

  it("refuse to go on, naming the plates, when two trucks of a company are one truck by the new rule; nothing of the migration stays", async () => {
    const db = await open();
    const { companyId } = await deployedBeforeRates(db);
    const second = (await db.query<{ id: string }>("INSERT INTO companies (name) VALUES ('Second') RETURNING id")).rows[0]!.id;
    // The old index looked at the spaces around a plate only: these went in as different trucks.
    for (const plate of ["01 A 123 BC", "01A123BC", "01  a 123 bc", "70 Z 700 ZZ"]) {
      await db.query("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent')", [companyId, plate]);
    }
    // The same plate in another company is another truck, and no clash.
    await db.query("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '70 Z 700 ZZ', 'tent')", [second]);

    const failure = await migrate(db).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(MigrationFailedError);
    const message = (failure as Error).message;
    expect(message).toMatch(/^Migration 0005_rates\.sql failed: trucks that have one plate/);
    for (const plate of ["01 A 123 BC", "01A123BC", "01  a 123 bc"]) expect(message).toContain(`"${plate}"`);
    expect(message).toContain(`company ${companyId}`);
    expect(message).not.toContain("70 Z 700 ZZ");
    // The migration ran in one transaction: no table of it is there, the old index is, and no truck was touched.
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL.slice(0, 4));
    expect((await db.query("SELECT to_regclass('rates') AS rates, to_regclass('rate_fetches') AS fetches")).rows).toEqual([{ rates: null, fetches: null }]);
    expect((await db.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'trucks_plate_key'")).rows[0].indexdef).toContain("^\\s+|\\s+$");
    expect((await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE is_active)::int AS active FROM trucks")).rows).toEqual([{ n: 5, active: 5 }]);

    // A person says which truck is which, and the server starts.
    await db.query("UPDATE trucks SET plate = '01 A 123 BD' WHERE plate = '01A123BC'");
    await db.query("UPDATE trucks SET plate = '01 A 123 BE' WHERE plate = '01  a 123 bc'");
    expect(await migrate(db)).toEqual(["0005_rates.sql", "0006_journal.sql"]);
  });

  it("add the journal to a database that already works with a company, its trucks, its categories and its rates, and keep every row", async () => {
    const db = await open();
    // The production server as it stands before the journal: the first five migrations, a company with the starting
    // set, its people, trucks with their history, rates read from the bank and corrected by hand.
    await applyOnly(db, ALL.slice(0, 5));
    const companyId = (await db.query<{ id: string }>("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id")).rows[0]!.id;
    await db.query("INSERT INTO company_settings (company_id, app_name) VALUES ($1, 'Logistics')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const adminId = (await db.query<{ id: string }>("INSERT INTO users (telegram_id) VALUES (1001) RETURNING id")).rows[0]!.id;
    const ownerId = (await db.query<{ id: string }>("INSERT INTO users (telegram_id) VALUES (1002) RETURNING id")).rows[0]!.id;
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin'), ($1, $3, 'Owner', 'owner')", [companyId, adminId, ownerId]);
    for (const plate of ["01 A 123 BC", "01 A 124 BC", "01 A 125 BC"]) {
      await db.query("INSERT INTO trucks (company_id, plate, trailer_type, created_by) VALUES ($1, $2, 'tent', $3)", [companyId, plate, adminId]);
    }
    await db.query("INSERT INTO drivers (company_id, name) VALUES ($1, 'Sardor')", [companyId]);
    await db.query("INSERT INTO clients (company_id, name) VALUES ($1, 'Client')", [companyId]);
    await db.query(
      `INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, updated_by)
       VALUES ($1, 'UZS', '2026-11-25', 12650, 'cbu', NULL), ($1, 'UZS', '2026-11-26', 12650.5, 'manual', $2), ($1, 'RUB', '2026-11-26', 95.37, 'cbu', NULL)`,
      [companyId, adminId],
    );
    await db.query("INSERT INTO rate_fetches (company_id, last_fetched_at) VALUES ($1, now())", [companyId]);
    // A period that somebody has closed already, by hand, before the journal was there.
    await db.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [companyId]);
    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "income_types", "rates", "rate_fetches", "audit_log", "invites", "sessions"];
    const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, (await db.query(`SELECT * FROM ${table} ORDER BY 1, 2`)).rows] as const)));
    const before = await snapshot();
    expect(before.trucks).toHaveLength(3);
    expect(before.expense_categories).toHaveLength(22);
    expect(before.rates).toHaveLength(3);

    expect(await migrate(db)).toEqual(["0006_journal.sql"]);

    // Nothing that was there has changed, the history included.
    expect(await snapshot()).toEqual(before);
    // The journal starts empty.
    for (const table of ["documents", "entry_lines", "expenses", "outbox_messages"]) {
      expect((await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows, table).toEqual([{ n: 0 }]);
    }
    // And works with the rows that were there: an expense of a truck in soums at the rate set by hand, by the owner.
    const truckId = (await db.query<{ id: string }>("SELECT id FROM trucks WHERE plate = '01 A 123 BC'")).rows[0]!.id;
    const categoryId = (await db.query<{ id: string }>("SELECT id FROM expense_categories WHERE name_ru = 'Шины'")).rows[0]!.id;
    const documentId = "5b1f6f0e-9a53-4c1e-8a44-1d6b7c9e2f10";
    await db.query("BEGIN");
    await db.query("INSERT INTO documents (id, company_id, kind, doc_date, truck_id, created_by) VALUES ($1, $2, 'cash_expense', '2026-11-26', $3, $4)", [documentId, companyId, truckId, ownerId]);
    await db.query(
      `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, truck_id, category_id)
       VALUES ($1, $2, 'expense', 'UZS', 100000000, 12650.5, 7905, $3, $4), ($1, $2, 'cash', 'UZS', -100000000, 12650.5, -7905, NULL, NULL)`,
      [companyId, documentId, truckId, categoryId],
    );
    await db.query(
      "INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, truck_id, amount_minor, currency_code, created_by) VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', 'truck', $5, 100000000, 'UZS', $6)",
      ["0e9c6f3a-5d3c-4c0b-9b62-3f0d0a7b1c22", companyId, documentId, categoryId, truckId, ownerId],
    );
    await db.query("COMMIT");
    expect((await db.query("SELECT sum(usd_minor)::int AS total, count(*)::int AS lines FROM entry_lines")).rows).toEqual([{ total: 0, lines: 2 }]);
    await expect(db.query("UPDATE entry_lines SET usd_minor = 1")).rejects.toMatchObject({ constraint: "entry_lines_immutable" });
    // The period that was closed before the journal came is closed for it, and stays closed.
    await expect(db.query("INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, $2, 'owner_contribution', '2026-10-31')", ["7c2d8e1f-3a4b-4c5d-8e6f-9a0b1c2d3e4f", companyId])).rejects.toMatchObject({ constraint: "documents_period_closed" });
    await expect(db.query("UPDATE company_settings SET closed_through = NULL WHERE company_id = $1", [companyId])).rejects.toMatchObject({ constraint: "company_settings_closed_forward" });

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const after = { ...(await snapshot()), journal: (await db.query("SELECT * FROM documents")).rows, lines: (await db.query("SELECT * FROM entry_lines ORDER BY id")).rows };
    expect(await migrate(db)).toEqual([]);
    expect({ ...(await snapshot()), journal: (await db.query("SELECT * FROM documents")).rows, lines: (await db.query("SELECT * FROM entry_lines ORDER BY id")).rows }).toEqual(after);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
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
