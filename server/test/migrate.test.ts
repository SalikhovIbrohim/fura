import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createCompany } from "../src/accounts.js";
import { DatabaseSetupError, MigrationFailedError, migrate } from "../src/migrate.js";
import { deliver, update, videoNote } from "./helpers/bot.js";
import { get, patchJson, postJson, putJson, signInAs } from "./helpers/http.js";
import { createBlankDatabase, startTestApp } from "./helpers/test-app.js";

const ALL = ["0001_foundation.sql", "0002_invites.sql", "0003_fleet_reference.sql", "0004_categories.sql", "0005_rates.sql", "0006_journal.sql", "0007_trips.sql", "0008_payments.sql", "0009_advances.sql", "0010_driver_expenses.sql", "0011_trip_closing.sql", "0012_attachments.sql", "0013_mirrors.sql", "0014_opening_balances.sql", "0015_round_trips.sql", "0016_payment_requests.sql", "0017_suppliers.sql", "0018_diesel_sales.sql", "0019_cash_desks.sql", "0020_advance_claims.sql", "0021_desk_not_below_zero.sql", "0022_money_requests.sql", "0023_points_and_marks.sql", "0024_category_countries.sql", "0025_coupons.sql", "0026_more_notifications.sql", "0027_settlements.sql", "0028_switch_role.sql", "0029_owner_home.sql", "0030_trip_build.sql", "0031_document_note.sql", "0032_tank.sql", "0033_truck_papers.sql", "0034_driver_links.sql"];

/**
 * What migration 0013 (the mirrors and the notifications) brought, for the tests of the migrations before it: each of
 * them migrates to today and then looks at what its own migration added and at the rows that were there. The names of
 * the new tables, triggers, indexes and constraints are left out of what those tests count, and the columns 0013 added
 * to tables that were there already are left out of their snapshots (a row of before does not have them). So is the
 * one column 0014 added to the settings (`auto_close_since`: the moment of that migration for a company that was
 * there, which the test of 0014 looks at), the column 0015 added (`round_trips`), and the column 0016 added to the categories (`driver_mode`).
 */
/**
 * The names the migrations after 0014 bring (the requests for payment, the intermediaries, the sale of diesel, the cash
 * desks: docs/spec.md, section 17). The tests of the older migrations migrate to today and leave them out, as they do
 * with what 0013 brought; each of those migrations is looked at by its own test.
 */
const LATER = /^(settlements|settlement_documents|advance_claims|money_requests|points|trip_marks|payment_requests|suppliers|diesel_sales|cash_desks|desk_documents|desk_transfers|coupons|coupon_purchases|coupon_requests|coupon_fills|coupon_codes|coupon_documents|coupon_forms|tank_moves|tank_photos|tank_documents|truck_papers|truck_paper_parts|truck_paper_documents)(_|\.|$)|^coupon_document_matches$|^entry_lines_coupon_stock$|^tank_document_matches$|^truck_paper_matches$|^entry_lines_prepaid_cost(_check)?$|^expense_categories(_|\.)paper(_|$)|^entry_lines_tank(_stock_check)?$|^(live_)?loads(\.dispatcher_id|_dispatcher_(fkey|check))$|^documents_desk_(mark|replaced)$|^documents_note(_kind)?_check$|^documents\.note$|^entry_lines_desk_check$|^cash_desk_(holds|not_below_zero)$|^entry_lines_income_load$|^expense_categories_driver_mode_check$|^expense_categories\.(driver_mode|countries|note_required)$|^expense_categories_countries_check$|^expenses_(country|note)_check$|^expenses\.(country|note)$|^memberships\.may_switch_role$|^advances\.(denied_at|settles)$|^advances_settles_fixed$|^documents_settlement$|^trips_(odometer_rejected|start_odometer_ok)(_|$)|^trips\.(odometer_rejected|start_odometer_ok_at|start_odometer_ok_by)$|^trucks_(tank|make|year|norm|fridge_tank)_check$|^trucks\.(tank_liters|make|year|norm_l_100km|fridge_tank_liters|insurance_until|inspection_until)$|^invites(_|\.)driver_|^trips\.called_at$|^expense_categories\.is_repair$|^notifications_(payment_request|money_request|coupon_request|advance|trip_once|settlement)_|^notifications\.(payment_request_id|money_request_id|coupon_request_id|advance_id|settlement_id)$/;
const OF_0013 = new RegExp(`^(notifications|notification_settings)(_|$)|^company_settings_telegram_group_key$|^outbox_messages_(lane|open|sent)_idx$|^outbox_messages_(reason|sent)_check$|${LATER.source}`);
const COLUMNS_OF_0013: Record<string, string[]> = { memberships: ["may_switch_role"], company_settings: ["lang", "telegram_group_is_forum", "telegram_cash_thread_id", "auto_close_since", "round_trips"], invites: ["driver_id"], outbox_messages: ["last_error", "sent_at"], expense_categories: ["driver_mode", "countries", "note_required", "is_repair", "paper"], expenses: ["country", "note"], advances: ["denied_at", "settles"], trips: ["odometer_rejected", "start_odometer_ok_at", "start_odometer_ok_by", "called_at"], loads: ["dispatcher_id"], documents: ["note"], trucks: ["tank_liters", "make", "year", "norm_l_100km", "fridge_tank_liters", "insurance_until", "inspection_until"], notifications: ["payment_request_id", "money_request_id", "coupon_request_id", "advance_id", "settlement_id"] };

/** The rows of a table in the order of its first two columns, as a snapshot keeps them: see `COLUMNS_OF_0013`. */
async function rowsOf(db: pg.Pool, table: string): Promise<Array<Record<string, unknown>>> {
  const rows = (await db.query<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY 1, 2`)).rows;
  for (const row of rows) for (const column of COLUMNS_OF_0013[table] ?? []) delete row[column];
  return rows;
}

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

/**
 * A fuel expense a driver paid from his wallet, written as the server of that day wrote it: the document with its two
 * lines, the form (waiting for its proof), the fuel details and the two rows of the mirrors, in one transaction. The
 * server of today reads every expense together with its files, so on a database that has no `attachments` yet it
 * cannot stand in for the server that wrote before them.
 */
async function writeFuelExpense(db: pg.Pool, spec: { companyId: string; userId: string; driverId: string; tripId: number; truckId: string; categoryId: number; day: string; currency: string; amountMinor: number; rate: number; usdMinor: number; litersMilli: number; odometerKm: number }): Promise<{ id: string; documentId: string }> {
  const [id, documentId] = [randomUUID(), randomUUID()];
  const at = `${spec.day}T08:00:00Z`;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('safar.user_id', $1, true)", [spec.userId]);
    await client.query("INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id, created_at, created_by) VALUES ($1, $2, 'driver_expense', $3, $4, $5, $6, $7)", [documentId, spec.companyId, spec.day, spec.tripId, spec.truckId, at, spec.userId]);
    const line = "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, trip_id, truck_id, category_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)";
    await client.query(line, [spec.companyId, documentId, "expense", spec.currency, spec.amountMinor, spec.rate, spec.usdMinor, spec.driverId, spec.tripId, spec.truckId, spec.categoryId]);
    await client.query(line, [spec.companyId, documentId, "driver_wallet", spec.currency, -spec.amountMinor, spec.rate, -spec.usdMinor, spec.driverId, null, null, null]);
    await client.query(
      `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, trip_id, truck_id, amount_minor, currency_code, proof_status, created_at, created_by)
       VALUES ($1, $2, $3, 'driver_expense', $4, 'wallet', $5, 'trip', $6, $7, $8, $9, 'waiting', $10, $11)`,
      [id, spec.companyId, documentId, spec.categoryId, spec.driverId, spec.tripId, spec.truckId, spec.amountMinor, spec.currency, at, spec.userId],
    );
    await client.query("INSERT INTO fuel_details (expense_id, company_id, liters_milli, odometer_km, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6)", [id, spec.companyId, spec.litersMilli, spec.odometerKm, at, spec.userId]);
    await client.query("INSERT INTO outbox_messages (company_id, channel, event, document_id, next_try_at, created_at, created_by) SELECT $1, channel, 'created', $2, $3, $3, $4 FROM unnest(ARRAY['telegram', 'sheets']) AS channel", [spec.companyId, documentId, at, spec.userId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return { id, documentId };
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

  it("apply cleanly to an empty database and create exactly the tables of the foundation, the invites, the reference lists, the rates, the journal, the trips, the payments, the advances, the fuel details, the exchanges, the attachments and the updates of the bot (the closing of trips adds none)", async () => {
    const db = await open();

    const applied = await migrate(db);

    expect(applied).toEqual(ALL);
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "advance_claims",
      "advances",
      "attachments",
      "audit_log",
      "cash_desks",
      "cities",
      "clients",
      "companies",
      "company_currencies",
      "company_settings",
      // The coupons for diesel: the codes in a table of their own.
      "coupon_codes",
      "coupon_fills",
      "coupon_purchases",
      "coupon_requests",
      "coupons",
      "currencies",
      "desk_documents",
      "desk_transfers",
      "diesel_sales",
      "documents",
      "drivers",
      "entry_lines",
      "exchanges",
      "expense_categories",
      "expenses",
      "fuel_details",
      "income_types",
      "invites",
      // A view: the loads whose accrual stands.
      "live_loads",
      // Two views: the allocations whose payment and load both stand, and the payments whose document stands.
      "live_payment_allocations",
      "live_payments",
      "loads",
      "memberships",
      // The money a driver asks for.
      "money_requests",
      // The owner's switches and what the bot tells him privately (the mirrors and the notifications).
      "notification_settings",
      "notifications",
      "outbox_messages",
      "payment_allocations",
      // What a driver asks the owner to pay (the fuel, the crossing).
      "payment_requests",
      "payments",
      // The places the admin puts on the map, and the marks of the drivers.
      "points",
      "rate_fetches",
      "rates",
      "schema_migrations",
      "sessions",
      // The money of a finished trip taken from its driver, and the documents of it.
      "settlement_documents",
      "settlements",
      "suppliers",
      // The diesel in the tank of the company, and the photos of its fills.
      "tank_moves",
      "tank_photos",
      "telegram_updates",
      "trip_marks",
      "trips",
      // The papers of the trucks and the parts they become a cost by.
      "truck_paper_parts",
      "truck_papers",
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

    expect(await migrate(db)).toEqual(ALL.slice(2));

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

    expect(await migrate(db)).toEqual(ALL.slice(4));

    // Every row is as it was, the subcategory under the system category included, and nothing was added to the history.
    expect(await rowsOf(db, "trucks")).toEqual(before.trucks);
    expect(await rowsOf(db, "expense_categories")).toEqual(before.categories.map((row: Record<string, unknown>) => ({ ...row })));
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
    expect(await migrate(db)).toEqual(ALL.slice(4));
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
    const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    expect(before.trucks).toHaveLength(3);
    expect(before.expense_categories).toHaveLength(22);
    expect(before.rates).toHaveLength(3);

    expect(await migrate(db)).toEqual(ALL.slice(5));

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

  it("add the trips to a database that already holds documents, lines, cash expenses and mirror rows, and keep every row", async () => {
    const db = await open();
    // The production server as it stands before the trips: the first six migrations, a company that has kept its
    // cash desk for a while. Money in, expenses on a truck and on the company, one of them corrected, one cancelled.
    await applyOnly(db, ALL.slice(0, 6));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through) VALUES ($1, 'Logistics', '2026-10-31')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const ownerId = await one("INSERT INTO users (telegram_id) VALUES (1002) RETURNING id");
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Owner', 'owner')", [companyId, ownerId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor) VALUES ($1, 'Sardor', 30000) RETURNING id", [companyId]);
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [companyId]);
    const cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-11-20', 12650.5, 'manual')", [companyId]);
    const tyres = await one("SELECT id FROM expense_categories WHERE name_ru = 'Шины'");
    const office = await one("SELECT id FROM expense_categories WHERE name_ru = 'Связь и офис'");

    const DOCUMENT = "INSERT INTO documents (id, company_id, kind, doc_date, truck_id, reverses_document_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)";
    const LINE = "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, truck_id, category_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)";
    const EXPENSE = "INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, truck_id, amount_minor, currency_code, created_by) VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', $5, $6, $7, $8, $9)";
    const OUTBOX = "INSERT INTO outbox_messages (company_id, channel, event, document_id, created_by) SELECT $1, channel, $2, $3, $4 FROM unnest(ARRAY['telegram', 'sheets']) AS channel";
    const ids = {
      contribution: "10000000-0000-4000-8000-000000000001",
      tyres: "10000000-0000-4000-8000-000000000002",
      tyresReversal: "10000000-0000-4000-8000-000000000003",
      tyresAgain: "10000000-0000-4000-8000-000000000004",
      office: "10000000-0000-4000-8000-000000000005",
      officeReversal: "10000000-0000-4000-8000-000000000006",
      tyresExpense: "20000000-0000-4000-8000-000000000001",
      officeExpense: "20000000-0000-4000-8000-000000000002",
    };
    const spend = async (id: string, kind: string, category: string | null, truck: string | null, currency: string, amount: number, rate: number, usd: number, reverses: string | null = null) => {
      await db.query(DOCUMENT, [id, companyId, kind, "2026-11-20", truck, reverses, ownerId]);
      await db.query(LINE, [companyId, id, "expense", currency, amount, rate, usd, truck, category]);
      await db.query(LINE, [companyId, id, "cash", currency, -amount, rate, -usd, null, null]);
    };
    await db.query("BEGIN");
    await db.query(DOCUMENT, [ids.contribution, companyId, "owner_contribution", "2026-11-20", null, null, ownerId]);
    await db.query(LINE, [companyId, ids.contribution, "cash", "USD", 500000, 1, 500000, null, null]);
    await db.query(LINE, [companyId, ids.contribution, "owner_equity", "USD", -500000, 1, -500000, null, null]);
    await db.query(OUTBOX, [companyId, "created", ids.contribution, ownerId]);
    // Tyres on the truck in soums, corrected once: the first document hidden, reversed and replaced.
    await spend(ids.tyres, "cash_expense", tyres, truckId, "UZS", 100000000, 12650.5, 7905);
    await db.query(OUTBOX, [companyId, "created", ids.tyres, ownerId]);
    await spend(ids.tyresReversal, "reversal", tyres, truckId, "UZS", -100000000, 12650.5, -7905, ids.tyres);
    await db.query(OUTBOX, [companyId, "hidden", ids.tyres, ownerId]);
    await spend(ids.tyresAgain, "cash_expense", tyres, truckId, "UZS", 120000000, 12650.5, 9486);
    await db.query(OUTBOX, [companyId, "created", ids.tyresAgain, ownerId]);
    await db.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [ids.tyres, ids.tyresAgain]);
    await db.query(EXPENSE, [ids.tyresExpense, companyId, ids.tyresAgain, tyres, "truck", truckId, 120000000, "UZS", ownerId]);
    // The office, cancelled: the expense stays pointing at its hidden document.
    await spend(ids.office, "cash_expense", office, null, "USD", 2500, 1, 2500);
    await spend(ids.officeReversal, "reversal", office, null, "USD", -2500, 1, -2500, ids.office);
    await db.query(EXPENSE, [ids.officeExpense, companyId, ids.office, office, "company", null, 2500, "USD", ownerId]);
    await db.query("COMMIT");

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "income_types", "rates", "audit_log", "documents", "entry_lines", "expenses", "outbox_messages"];
    const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const constraints = async () => (await db.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE conrelid::regclass::text IN ('documents', 'entry_lines', 'expenses', 'outbox_messages') ORDER BY conname")).rows.map((row) => row.conname);
    const before = await snapshot();
    expect(before.documents).toHaveLength(6);
    expect(before.entry_lines).toHaveLength(12);
    expect(before.expenses).toHaveLength(2);
    expect(before.outbox_messages).toHaveLength(8);
    expect(await constraints()).toEqual(expect.arrayContaining(["documents_no_trips_yet", "entry_lines_no_trips_yet", "expenses_no_trips_yet", "outbox_messages_no_trips_yet", "outbox_messages_no_attachments_yet"]));

    expect(await migrate(db)).toEqual(ALL.slice(6));

    // Nothing that was there has changed: the journal, the forms, the queue, the history.
    expect(await snapshot()).toEqual(before);
    // The CHECKs that kept trips out are gone, and the keys that let them in are there. (The attachments came later, with
    // the last migration of this run: its guard is gone as well, and the key that lets them in is there.)
    const after = await constraints();
    for (const name of ["documents_no_trips_yet", "entry_lines_no_trips_yet", "expenses_no_trips_yet", "outbox_messages_no_trips_yet"]) expect(after, name).not.toContain(name);
    expect(after).toEqual(
      expect.arrayContaining([
        "documents_trip_fkey",
        "documents_trip_truck_fkey",
        "entry_lines_trip_fkey",
        "entry_lines_load_fkey",
        "entry_lines_trip_truck_fkey",
        "entry_lines_load_trip_fkey",
        "entry_lines_load_client_fkey",
        "expenses_trip_fkey",
        "expenses_load_fkey",
        "expenses_trip_truck_fkey",
        "expenses_load_trip_fkey",
        "expenses_trip_driver_fkey",
        "outbox_messages_trip_fkey",
        "outbox_messages_attachment_fkey",
      ]),
    );
    expect(after).not.toContain("outbox_messages_no_attachments_yet");
    expect((await db.query("SELECT count(*)::int AS n FROM trips")).rows).toEqual([{ n: 0 }]);
    expect((await db.query("SELECT count(*)::int AS n FROM loads")).rows).toEqual([{ n: 0 }]);

    // The rows that were there work with what came: a trip of the truck and the driver, a load of the client with
    // its accrual, an expense of the cash desk on the trip, a mirror row about the trip.
    const tripId = await one("INSERT INTO trips (company_id, number, truck_id, driver_id, salary_minor, created_by) VALUES ($1, 1, $2, $3, 30000, $4) RETURNING id", [companyId, truckId, driverId, ownerId]);
    await db.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-21' WHERE id = $1", [tripId]);
    const loadId = "30000000-0000-4000-8000-000000000001";
    const accrual = "10000000-0000-4000-8000-000000000007";
    const toll = "10000000-0000-4000-8000-000000000008";
    const tolls = await one("SELECT id FROM expense_categories WHERE name_ru = 'Платные дороги'");
    await db.query("BEGIN");
    await db.query(
      "INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind) VALUES ($1, $2, 'trip', $3, $4, $5, $6, '2026-11-21', 250000, 'USD', $7, 'load_accrual')",
      [loadId, companyId, tripId, clientId, cities[0], cities[1], accrual],
    );
    await db.query("INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id) VALUES ($1, $2, 'load_accrual', '2026-11-21', $3, $4)", [accrual, companyId, tripId, truckId]);
    await db.query(
      `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, client_id, trip_id, truck_id, load_id)
       VALUES ($1, $2, 'client_receivable', 'USD', 250000, 1, 250000, $3, NULL, NULL, $6), ($1, $2, 'income', 'USD', -250000, 1, -250000, NULL, $4, $5, $6)`,
      [companyId, accrual, clientId, tripId, truckId, loadId],
    );
    await db.query("INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id) VALUES ($1, $2, 'cash_expense', '2026-11-21', $3, $4)", [toll, companyId, tripId, truckId]);
    await db.query(
      `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, trip_id, truck_id, category_id)
       VALUES ($1, $2, 'expense', 'USD', 4000, 1, 4000, $3, $4, $5), ($1, $2, 'cash', 'USD', -4000, 1, -4000, NULL, NULL, NULL)`,
      [companyId, toll, tripId, truckId, tolls],
    );
    await db.query(
      "INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, trip_id, truck_id, amount_minor, currency_code) VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', 'trip', $5, $6, 4000, 'USD')",
      ["20000000-0000-4000-8000-000000000003", companyId, toll, tolls, tripId, truckId],
    );
    await db.query("INSERT INTO outbox_messages (company_id, channel, event, trip_id) VALUES ($1, 'telegram', 'trip_closed', $2)", [companyId, tripId]);
    await db.query("COMMIT");
    expect((await db.query("SELECT -sum(usd_minor)::int AS profit FROM entry_lines WHERE trip_id = $1 AND account IN ('income', 'expense', 'fx_difference')", [tripId])).rows).toEqual([{ profit: 246000 }]);
    expect((await db.query("SELECT id FROM live_loads")).rows).toEqual([{ id: loadId }]);
    // And the journal still keeps a wrong trip out: another truck than the trip's own.
    const otherTruck = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 124 BC', 'tent') RETURNING id", [companyId]);
    await expect(db.query("INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id) VALUES ($1, $2, 'cash_expense', '2026-11-21', $3, $4)", ["10000000-0000-4000-8000-000000000009", companyId, tripId, otherTruck])).rejects.toMatchObject({
      code: "23503",
      constraint: "documents_trip_truck_fkey",
    });

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const full = async () => ({ ...(await snapshot()), trips: (await db.query("SELECT * FROM trips")).rows, loads: (await db.query("SELECT * FROM loads")).rows });
    const settled = await full();
    expect(await migrate(db)).toEqual([]);
    expect(await full()).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  });

  it("add the payments to a database that already holds trips, loads and documents, and keep every row; the loads that were there are paid by the payments that come", async () => {
    const db = await open();
    // The production server as it stands before the payments: the first seven migrations, a company that has run trips
    // for a while. Loads in two currencies, one corrected, one cancelled, a commission on one of them, a closed month.
    await applyOnly(db, ALL.slice(0, 7));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through) VALUES ($1, 'Logistics', '2026-10-31')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const ownerId = await one("INSERT INTO users (telegram_id) VALUES (1002) RETURNING id");
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Owner', 'owner')", [companyId, ownerId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor) VALUES ($1, 'Sardor', 30000) RETURNING id", [companyId]);
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [companyId]);
    const cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-11-01', 12000, 'manual'), ($1, 'UZS', '2026-11-26', 12500, 'manual')", [companyId]);
    const commission = await one("SELECT id FROM expense_categories WHERE name_ru = 'Комиссия диспетчера'");
    const tripId = await one("INSERT INTO trips (company_id, number, truck_id, driver_id, salary_minor, created_by) VALUES ($1, 14, $2, $3, 30000, $4) RETURNING id", [companyId, truckId, driverId, ownerId]);
    await db.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-10' WHERE id = $1", [tripId]);

    const ids = {
      dollars: "30000000-0000-4000-8000-000000000001",
      soums: "30000000-0000-4000-8000-000000000002",
      cancelled: "30000000-0000-4000-8000-000000000003",
      opening: "30000000-0000-4000-8000-000000000004",
      dollarsAccrual: "10000000-0000-4000-8000-000000000001",
      soumsAccrual: "10000000-0000-4000-8000-000000000002",
      soumsReversal: "10000000-0000-4000-8000-000000000003",
      soumsAgain: "10000000-0000-4000-8000-000000000004",
      cancelledAccrual: "10000000-0000-4000-8000-000000000005",
      cancelledReversal: "10000000-0000-4000-8000-000000000006",
      openingAccrual: "10000000-0000-4000-8000-000000000007",
      commission: "10000000-0000-4000-8000-000000000008",
    };
    const LOAD = "INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)";
    const DOCUMENT = "INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id, reverses_document_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)";
    const LINE = "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, client_id, trip_id, truck_id, load_id, category_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)";
    /** The accrual of a load of the trip (or, with the sign turned, its reversal). */
    const accrual = async (id: string, loadId: string, day: string, currency: string, amount: number, rate: number, usd: number, reverses: string | null = null) => {
      await db.query(DOCUMENT, [id, companyId, reverses === null ? "load_accrual" : "reversal", day, tripId, truckId, reverses, ownerId]);
      await db.query(LINE, [companyId, id, "client_receivable", currency, amount, rate, usd, clientId, null, null, loadId, null]);
      await db.query(LINE, [companyId, id, "income", currency, -amount, rate, -usd, null, tripId, truckId, loadId, null]);
    };
    await db.query("BEGIN");
    // 2 500.00 dollars on the 12th of November.
    await db.query(LOAD, [ids.dollars, companyId, "trip", tripId, clientId, cities[0], cities[1], "2026-11-12", 250000, "USD", ids.dollarsAccrual, "load_accrual", ownerId]);
    await accrual(ids.dollarsAccrual, ids.dollars, "2026-11-12", "USD", 250000, 1, 250000);
    // 10 000 000.00 soums on the 14th, corrected to 12 000 000.00: the first accrual hidden, reversed and replaced.
    await db.query(LOAD, [ids.soums, companyId, "trip", tripId, clientId, cities[1], cities[0], "2026-11-14", 1200000000, "UZS", ids.soumsAgain, "load_accrual", ownerId]);
    await accrual(ids.soumsAccrual, ids.soums, "2026-11-14", "UZS", 1000000000, 12000, 83333);
    await accrual(ids.soumsReversal, ids.soums, "2026-11-14", "UZS", -1000000000, 12000, -83333, ids.soumsAccrual);
    await accrual(ids.soumsAgain, ids.soums, "2026-11-14", "UZS", 1200000000, 12000, 100000);
    await db.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [ids.soumsAccrual, ids.soumsAgain]);
    // 900.00 dollars on the 15th, cancelled: the load stays pointing at its hidden accrual.
    await db.query(LOAD, [ids.cancelled, companyId, "trip", tripId, clientId, cities[0], cities[1], "2026-11-15", 90000, "USD", ids.cancelledAccrual, "load_accrual", ownerId]);
    await accrual(ids.cancelledAccrual, ids.cancelled, "2026-11-15", "USD", 90000, 1, 90000);
    await accrual(ids.cancelledReversal, ids.cancelled, "2026-11-15", "USD", -90000, 1, -90000, ids.cancelledAccrual);
    // What the client owed on the day the books began: 400.00 dollars, a load without a trip.
    await db.query(LOAD, [ids.opening, companyId, "opening", null, clientId, null, null, "2026-11-01", 40000, "USD", ids.openingAccrual, "opening_balance", ownerId]);
    await db.query(DOCUMENT, [ids.openingAccrual, companyId, "opening_balance", "2026-11-01", null, null, null, ownerId]);
    await db.query(LINE, [companyId, ids.openingAccrual, "client_receivable", "USD", 40000, 1, 40000, clientId, null, null, ids.opening, null]);
    await db.query(LINE, [companyId, ids.openingAccrual, "owner_equity", "USD", -40000, 1, -40000, null, null, null, null, null]);
    // A dispatcher's commission of 50.00 dollars on the first load, from the cash desk.
    await db.query(DOCUMENT, [ids.commission, companyId, "cash_expense", "2026-11-12", tripId, truckId, null, ownerId]);
    await db.query(LINE, [companyId, ids.commission, "expense", "USD", 5000, 1, 5000, null, tripId, truckId, ids.dollars, commission]);
    await db.query(LINE, [companyId, ids.commission, "cash", "USD", -5000, 1, -5000, null, null, null, null, null]);
    await db.query(
      "INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, trip_id, truck_id, load_id, amount_minor, currency_code, created_by) VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', 'trip', $5, $6, $7, 5000, 'USD', $8)",
      ["20000000-0000-4000-8000-000000000001", companyId, ids.commission, commission, tripId, truckId, ids.dollars, ownerId],
    );
    await db.query("INSERT INTO outbox_messages (company_id, channel, event, document_id, created_by) SELECT $1, channel, 'created', $2, $3 FROM unnest(ARRAY['telegram', 'sheets']) AS channel", [companyId, ids.dollarsAccrual, ownerId]);
    await db.query("COMMIT");

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "income_types", "rates", "audit_log", "documents", "entry_lines", "expenses", "outbox_messages", "trips", "loads"];
    const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    expect(before.loads).toHaveLength(4);
    expect(before.documents).toHaveLength(8);
    expect(before.entry_lines).toHaveLength(16);
    expect((await db.query("SELECT id FROM live_loads ORDER BY id")).rows.map((row) => row.id)).toEqual([ids.dollars, ids.soums, ids.opening]);

    expect(await migrate(db)).toEqual(ALL.slice(7));

    // Nothing that was there has changed: the trips, the loads, the journal, the forms, the queue, the history.
    expect(await snapshot()).toEqual(before);
    // What came: two tables with nothing in them, two views, the guards on the tables that were there.
    expect((await db.query("SELECT (SELECT count(*) FROM payments)::int AS payments, (SELECT count(*) FROM payment_allocations)::int AS allocations, (SELECT count(*) FROM live_payments)::int AS live, (SELECT count(*) FROM live_payment_allocations)::int AS counted")).rows).toEqual([
      { payments: 0, allocations: 0, live: 0, counted: 0 },
    ]);
    const triggers = (await db.query<{ tgname: string }>("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('loads', 'payments', 'payment_allocations') ORDER BY tgname")).rows.map((row) => row.tgname);
    expect(triggers).toEqual([
      "loads_allocated_check",
      "loads_audit",
      "loads_guard",
      "payment_allocations_audit_delete",
      "payment_allocations_audit_insert",
      "payment_allocations_before_insert",
      "payment_allocations_no_truncate",
      "payment_allocations_no_update",
      "payment_allocations_sums",
      "payments_allocated_check",
      "payments_audit",
      "payments_guard",
    ]);
    expect((await db.query<{ proname: string }>("SELECT proname FROM pg_proc WHERE proname IN ('allocate_payment', 'release_load_allocations') ORDER BY proname")).rows.map((row) => row.proname)).toEqual(["allocate_payment", "release_load_allocations"]);

    // The server of this ticket on top of it: the owner records what the client paid, and the loads that were there
    // before the migration are closed, the oldest first, the opening debt among them.
    const app = await startTestApp({ databaseUrl: database!.url });
    try {
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      const owner = await signInAs(app, 1002);
      const incomeType = Number(await one("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [companyId]));
      const pay = async (body: object) => {
        const response = await postJson(app, "/api/payments", { id: randomUUID(), documentId: randomUUID(), clientId: Number(clientId), incomeTypeId: incomeType, docDate: "2026-11-26", ...body }, owner);
        expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
        return (await response.json()) as { payment: { id: string; allocations: Array<{ loadId: string; amountMinor: string }>; unallocatedMinor: string } };
      };
      type Debt = { currency: string; accruedMinor: string; paidMinor: string; balanceMinor: string; usdMinor: string; unpaidLoads: number; oldestUnpaidDate: string | null };
      const debts = async () => ((await (await get(app, "/api/clients/debts", owner)).json()) as { debts: Debt[] }).debts.map((debt) => [debt.currency, debt.accruedMinor, debt.paidMinor, debt.balanceMinor, debt.usdMinor, debt.unpaidLoads, debt.oldestUnpaidDate]);
      // Before any payment: what the old loads say, the cancelled one not among them.
      expect(await debts()).toEqual([
        ["USD", "290000", "0", "290000", "290000", 2, "2026-11-01"],
        ["UZS", "1200000000", "0", "1200000000", "100000", 1, "2026-11-14"],
      ]);

      // 1 000.00 dollars: the opening debt of 400.00 in full, and 600.00 of the load of the 12th.
      const dollars = await pay({ receivedCurrency: "USD", receivedAmountMinor: "100000" });
      expect(dollars.payment.allocations).toEqual([
        { loadId: ids.dollars, amountMinor: "60000" },
        { loadId: ids.opening, amountMinor: "40000" },
      ]);
      // 960.00 dollars for the 12 000 000.00 soums: revalued at 12 500 first (1 000.00 becomes 960.00), then paid to the cent.
      const soums = await pay({ receivedCurrency: "USD", receivedAmountMinor: "96000", settledCurrency: "UZS", settledAmountMinor: "1200000000" });
      expect(soums.payment.allocations).toEqual([{ loadId: ids.soums, amountMinor: "1200000000" }]);
      expect(await debts()).toEqual([["USD", "290000", "100000", "190000", "190000", 1, "2026-11-12"]]);
      const trip = (await (await get(app, `/api/trips/${tripId}`, owner)).json()) as { loads: Array<{ id: string; paymentStatus: string; paidMinor: string }> };
      expect(trip.loads.map((load) => [load.id, load.paymentStatus, load.paidMinor])).toEqual([
        [ids.dollars, "partial", "60000"],
        [ids.soums, "paid", "1200000000"],
      ]);
      // And the guards hold for the rows that were there before them: the old load is not made smaller than what is paid of it.
      await expect(db.query("UPDATE loads SET amount_minor = 59999 WHERE id = $1", [ids.dollars])).rejects.toMatchObject({ code: "23514", constraint: "loads_allocated_check" });
      await expect(db.query("INSERT INTO payment_allocations (company_id, payment_id, load_id, client_id, currency_code, amount_minor) VALUES ($1, $2, $3, $4, 'USD', 1)", [companyId, dollars.payment.id, ids.cancelled, clientId])).rejects.toMatchObject({
        code: "23514",
        constraint: "payment_allocations_live_check",
      });
    } finally {
      // The app was given a database of this test: it closes its own connections and leaves the database to the test.
      await app.close();
    }
    expect((await db.query("SELECT sum(usd_minor)::int AS total FROM entry_lines")).rows).toEqual([{ total: 0 }]);

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const full = async () => ({ ...(await snapshot()), payments: (await db.query("SELECT * FROM payments ORDER BY id")).rows, allocations: (await db.query("SELECT * FROM payment_allocations ORDER BY payment_id, load_id")).rows });
    const settled = await full();
    expect(settled.payments).toHaveLength(2);
    expect(settled.allocations).toHaveLength(3);
    expect(await migrate(db)).toEqual([]);
    expect(await full()).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  });

  it("add the advances to a database that already holds trips, loads, payments and documents, and keep every row; a driver that was there is handed money and confirms it", async () => {
    const db = await open();
    // The production server as it stands before the advances: the first eight migrations, a company that has run
    // trips and taken payments for a while. A closed month, a trip on the road, loads in two currencies, a payment
    // allocated to them, an expense of the cash desk, a driver whose card is linked to his Telegram account.
    await applyOnly(db, ALL.slice(0, 8));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through) VALUES ($1, 'Logistics', '2026-10-31')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const ownerId = await one("INSERT INTO users (telegram_id) VALUES (1002) RETURNING id");
    const driverUserId = await one("INSERT INTO users (telegram_id) VALUES (1003) RETURNING id");
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Owner', 'owner'), ($1, $3, 'Sardor', 'driver')", [companyId, ownerId, driverUserId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor, user_id) VALUES ($1, 'Sardor', 30000, $2) RETURNING id", [companyId, driverUserId]);
    const idleDriverId = await one("INSERT INTO drivers (company_id, name) VALUES ($1, 'Botir') RETURNING id", [companyId]);
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [companyId]);
    const cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-11-01', 12000, 'manual'), ($1, 'UZS', '2026-11-23', 12500, 'manual'), ($1, 'UZS', '2026-11-26', 12800, 'manual')", [companyId]);
    const fuel = await one("SELECT id FROM expense_categories WHERE name_ru = 'Дизель'");
    const incomeType = await one("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [companyId]);
    const tripId = await one("INSERT INTO trips (company_id, number, truck_id, driver_id, salary_minor, created_by) VALUES ($1, 14, $2, $3, 30000, $4) RETURNING id", [companyId, truckId, driverId, ownerId]);
    await db.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-10' WHERE id = $1", [tripId]);

    const ids = {
      dollars: "30000000-0000-4000-8000-000000000001",
      soums: "30000000-0000-4000-8000-000000000002",
      payment: "40000000-0000-4000-8000-000000000001",
      dollarsAccrual: "10000000-0000-4000-8000-000000000001",
      soumsAccrual: "10000000-0000-4000-8000-000000000002",
      paymentDocument: "10000000-0000-4000-8000-000000000003",
      contribution: "10000000-0000-4000-8000-000000000004",
      expense: "10000000-0000-4000-8000-000000000005",
      expenseReversal: "10000000-0000-4000-8000-000000000006",
    };
    const DOCUMENT = "INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id, reverses_document_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)";
    const LINE = "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, client_id, trip_id, truck_id, load_id, category_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)";
    const LOAD = "INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind, created_by) VALUES ($1, $2, 'trip', $3, $4, $5, $6, $7, $8, $9, $10, 'load_accrual', $11)";
    const accrual = async (id: string, loadId: string, day: string, currency: string, amount: number, rate: number, usd: number) => {
      await db.query(LOAD, [loadId, companyId, tripId, clientId, cities[0], cities[1], day, amount, currency, id, ownerId]);
      await db.query(DOCUMENT, [id, companyId, "load_accrual", day, tripId, truckId, null, ownerId]);
      await db.query(LINE, [companyId, id, "client_receivable", currency, amount, rate, usd, clientId, null, null, loadId, null]);
      await db.query(LINE, [companyId, id, "income", currency, -amount, rate, -usd, null, tripId, truckId, loadId, null]);
    };
    await db.query("BEGIN");
    await db.query("SELECT set_config('safar.user_id', $1, true)", [ownerId]);
    // The owner put 5 000.00 dollars into the cash desk.
    await db.query(DOCUMENT, [ids.contribution, companyId, "owner_contribution", "2026-11-05", null, null, null, ownerId]);
    await db.query(LINE, [companyId, ids.contribution, "cash", "USD", 500000, 1, 500000, null, null, null, null, null]);
    await db.query(LINE, [companyId, ids.contribution, "owner_equity", "USD", -500000, 1, -500000, null, null, null, null, null]);
    // Two loads of the trip: 2 500.00 dollars, and 12 000 000.00 soums at 12 000.
    await accrual(ids.dollarsAccrual, ids.dollars, "2026-11-12", "USD", 250000, 1, 250000);
    await accrual(ids.soumsAccrual, ids.soums, "2026-11-14", "UZS", 1200000000, 12000, 100000);
    // The client paid 1 000.00 dollars, allocated to the first load.
    await db.query(DOCUMENT, [ids.paymentDocument, companyId, "client_payment", "2026-11-20", null, null, null, ownerId]);
    await db.query(LINE, [companyId, ids.paymentDocument, "cash", "USD", 100000, 1, 100000, null, null, null, null, null]);
    await db.query(LINE, [companyId, ids.paymentDocument, "client_receivable", "USD", -100000, 1, -100000, clientId, null, null, null, null]);
    await db.query("INSERT INTO payments (id, company_id, document_id, client_id, income_type_id, received_amount_minor, received_currency, settled_amount_minor, settled_currency, created_by) VALUES ($1, $2, $3, $4, $5, 100000, 'USD', 100000, 'USD', $6)", [
      ids.payment,
      companyId,
      ids.paymentDocument,
      clientId,
      incomeType,
      ownerId,
    ]);
    await db.query("SELECT allocate_payment($1, $2, ARRAY[$3]::uuid[], ARRAY[100000]::bigint[])", [companyId, ids.payment, ids.dollars]);
    // Fuel for the trip from the cash desk, 200.00 dollars, recorded and cancelled.
    await db.query(DOCUMENT, [ids.expense, companyId, "cash_expense", "2026-11-15", tripId, truckId, null, ownerId]);
    await db.query(LINE, [companyId, ids.expense, "expense", "USD", 20000, 1, 20000, null, tripId, truckId, null, fuel]);
    await db.query(LINE, [companyId, ids.expense, "cash", "USD", -20000, 1, -20000, null, null, null, null, null]);
    await db.query("INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, trip_id, truck_id, amount_minor, currency_code, created_by) VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', 'trip', $5, $6, 20000, 'USD', $7)", [
      "20000000-0000-4000-8000-000000000001",
      companyId,
      ids.expense,
      fuel,
      tripId,
      truckId,
      ownerId,
    ]);
    await db.query(DOCUMENT, [ids.expenseReversal, companyId, "reversal", "2026-11-15", tripId, truckId, ids.expense, ownerId]);
    await db.query(LINE, [companyId, ids.expenseReversal, "expense", "USD", -20000, 1, -20000, null, tripId, truckId, null, fuel]);
    await db.query(LINE, [companyId, ids.expenseReversal, "cash", "USD", 20000, 1, 20000, null, null, null, null, null]);
    await db.query("INSERT INTO outbox_messages (company_id, channel, event, document_id, created_by) SELECT $1, channel, 'created', $2, $3 FROM unnest(ARRAY['telegram', 'sheets']) AS channel", [companyId, ids.contribution, ownerId]);
    await db.query("COMMIT");

    const TABLES = [
      "companies",
      "company_settings",
      "company_currencies",
      "users",
      "memberships",
      "trucks",
      "drivers",
      "clients",
      "cities",
      "expense_categories",
      "income_types",
      "rates",
      "audit_log",
      "documents",
      "entry_lines",
      "expenses",
      "outbox_messages",
      "trips",
      "loads",
      "payments",
      "payment_allocations",
    ];
    const snapshot = async (tables: string[] = TABLES) => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    expect(before.documents).toHaveLength(6);
    expect(before.entry_lines).toHaveLength(12);
    expect(before.payments).toHaveLength(1);
    expect(before.payment_allocations).toHaveLength(1);
    const cashBefore = (await db.query("SELECT sum(amount_minor)::int AS cash FROM entry_lines WHERE account = 'cash'")).rows[0].cash;
    expect(cashBefore).toBe(600000);

    expect(await migrate(db)).toEqual(ALL.slice(8));

    // Nothing that was there has changed: the trips, the loads, the payments, the journal, the queue, the history.
    expect(await snapshot()).toEqual(before);
    // What came: one table with nothing in it, its guards, and two guards on the tables of the journal.
    expect((await db.query("SELECT count(*)::int AS advances FROM advances")).rows).toEqual([{ advances: 0 }]);
    const triggers = (await db.query<{ tgname: string }>("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND (tgrelid::regclass::text = 'advances' OR (tgname LIKE '%advance%' AND tgname NOT LIKE 'advance_claims%')) ORDER BY tgname")).rows.map((row) => row.tgname);
    expect(triggers).toEqual(["advances_audit", "advances_check", "advances_confirm_released", "advances_guard", "advances_no_truncate", "advances_settles_fixed", "documents_advance_reversal", "entry_lines_advance_check"]);
    // The guards that came hold for the documents that were there: a document of before the migration is reversed as it always was.
    expect((await db.query("SELECT hidden_at IS NOT NULL AS hidden FROM documents WHERE id = $1", [ids.expense])).rows).toEqual([{ hidden: true }]);

    // The server of this ticket on top of it: the owner hands the driver that was there money for the trip that was
    // there, the driver signs in with the account his card was linked to all along, and confirms.
    const app = await startTestApp({ databaseUrl: database!.url });
    const advance = { id: randomUUID(), documentId: randomUUID(), confirmId: randomUUID(), soums: randomUUID(), soumsDocument: randomUUID(), returned: randomUUID() };
    try {
      const [owner, driver] = [await signInAs(app, 1002), await signInAs(app, 1003)];
      const sent = async (response: Response, status: number) => {
        expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
        return response.json();
      };
      type MyWallet = { wallet: { balances: Array<{ currency: string; amountMinor: string; usdMinor: string }>; pending: Array<{ currency: string; amountMinor: string }>; netUsdMinor: string }; advances: Array<{ id: string; tripNumber: number | null }> };
      const myWallet = async (): Promise<MyWallet> => (await get(app, "/api/me/wallet", driver)).json() as Promise<MyWallet>;

      // The 23rd: 300.00 dollars, and 5 000 000.00 soums at 12 500 (400.00). No trip is named: the trip on the road is found.
      app.setNow(new Date("2026-11-23T07:00:00Z"));
      const issued = await sent(await postJson(app, "/api/advances", { id: advance.id, documentId: advance.documentId, driverId: Number(driverId), docDate: "2026-11-23", currency: "USD", amountMinor: "30000" }, owner), 201);
      expect(issued.advance).toMatchObject({ status: "pending", driver: { id: Number(driverId), name: "Sardor" }, trip: { id: Number(tripId), number: 14 } });
      await sent(await postJson(app, "/api/advances", { id: advance.soums, documentId: advance.soumsDocument, driverId: Number(driverId), docDate: "2026-11-23", currency: "UZS", amountMinor: "500000000" }, owner), 201);
      // An advance dated in the month that was closed before the migration is refused, as every document is.
      await sent(await postJson(app, "/api/advances", { id: randomUUID(), documentId: randomUUID(), driverId: Number(driverId), docDate: "2026-10-30", currency: "USD", amountMinor: "100" }, owner), 409);
      expect((await myWallet()).advances).toEqual([
        expect.objectContaining({ id: advance.id, tripNumber: 14 }),
        expect.objectContaining({ id: advance.soums, tripNumber: 14 }),
      ]);

      // The 26th: the driver confirms the soums, at the value of the 23rd though the rate is 12 800 now.
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      await sent(await postJson(app, `/api/me/advances/${advance.soums}/confirm`, { documentId: advance.confirmId, issueDocumentId: advance.soumsDocument }, driver), 201);
      expect(await myWallet()).toMatchObject({ wallet: { balances: [{ currency: "UZS", amountMinor: "500000000", usdMinor: "40000" }], pending: [{ currency: "USD", amountMinor: "30000" }], netUsdMinor: "39063" }, advances: [{ id: advance.id }] });
      // 1 000 000.00 soums come back, at 12 800: 78.13.
      await sent(await postJson(app, `/api/drivers/${driverId}/returns`, { documentId: advance.returned, docDate: "2026-11-26", currency: "UZS", amountMinor: "100000000" }, owner), 201);

      const wallets = (await (await get(app, "/api/drivers/wallets", owner)).json()) as { drivers: Array<{ driver: { id: number; hasAccount: boolean; trip: { number: number } | null }; wallet: { balances: unknown[]; pendingUsdMinor: string; carryingUsdMinor: string } }> };
      expect(wallets.drivers.map((item) => [item.driver.id, item.driver.hasAccount, item.driver.trip?.number ?? null, item.wallet.carryingUsdMinor, item.wallet.pendingUsdMinor])).toEqual([
        [Number(idleDriverId), false, null, "0", "0"],
        [Number(driverId), true, 14, "32187", "30000"],
      ]);
      // The cash desk of before, less what went out and plus what came back.
      const cash = (await (await get(app, "/api/cash", owner)).json()) as { balances: Array<{ currency: string; amountMinor: string; hasMovements: boolean }> };
      expect(cash.balances.filter((balance) => balance.hasMovements).map((balance) => [balance.currency, balance.amountMinor])).toEqual([
        ["USD", "570000"],
        ["UZS", "-400000000"],
      ]);
      // And the trip that was there before the migration keeps its driver now that an advance names it.
      await db.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [tripId]);
      await expect(db.query("UPDATE advances SET trip_id = NULL WHERE id = $1", [advance.id])).rejects.toMatchObject({ code: "23514", constraint: "advances_correction_only" });
    } finally {
      // The app was given a database of this test: it closes its own connections and leaves the database to the test.
      await app.close();
    }
    expect((await db.query("SELECT sum(usd_minor)::int AS total FROM entry_lines")).rows).toEqual([{ total: 0 }]);
    // What was there before the migration is still there as it was, the trip apart, which this test closed.
    const after = await snapshot(TABLES.filter((table) => !["documents", "entry_lines", "outbox_messages", "audit_log", "trips"].includes(table)));
    expect(after).toEqual(Object.fromEntries(Object.entries(before).filter(([table]) => table in after)));
    // So are the documents of before, line for line: the new ones stand beside them.
    const old = Object.values(ids).filter((id) => id.startsWith("1"));
    expect((await db.query("SELECT * FROM documents WHERE id = ANY($1::uuid[]) ORDER BY 1, 2", [old])).rows.map(({ note: _note, ...row }) => row)).toEqual(before.documents);
    expect((await db.query("SELECT * FROM entry_lines WHERE document_id = ANY($1::uuid[]) ORDER BY 1, 2", [old])).rows).toEqual(before.entry_lines);

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const full = async () => ({ tables: await snapshot(), advances: (await db.query("SELECT * FROM advances ORDER BY id")).rows });
    const settled = await full();
    expect(settled.advances).toHaveLength(2);
    // Two issues, a confirmation and a return beside the six documents of before.
    expect(settled.tables.documents).toHaveLength(6 + 4);
    expect(await migrate(db)).toEqual([]);
    expect(await full()).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  });

  it("add the fuel details and the exchanges to a database that already holds trips, advances, wallets and expenses, and keep every row; the driver that was there spends and exchanges", async () => {
    const db = await open();
    // The production server as it stands before this migration: the first nine, a company that has run trips, paid
    // from its cash desk and handed its driver money for a while. A closed month, a trip on the road, a load, an
    // expense of the cash desk that stands and one that was cancelled, an advance the driver confirmed in soums, one
    // that still waits, and money he handed back.
    await applyOnly(db, ALL.slice(0, 9));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through) VALUES ($1, 'Logistics', '2026-10-31')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const adminId = await one("INSERT INTO users (telegram_id) VALUES (2001) RETURNING id");
    const ownerId = await one("INSERT INTO users (telegram_id) VALUES (2002) RETURNING id");
    const driverUserId = await one("INSERT INTO users (telegram_id) VALUES (2003) RETURNING id");
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin'), ($1, $3, 'Owner', 'owner'), ($1, $4, 'Sardor', 'driver')", [companyId, adminId, ownerId, driverUserId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor, user_id) VALUES ($1, 'Sardor', 30000, $2) RETURNING id", [companyId, driverUserId]);
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [companyId]);
    const cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    await db.query(
      `INSERT INTO rates (company_id, currency_code, day, units_per_usd, source)
       VALUES ($1, 'UZS', '2026-11-01', 12500, 'manual'), ($1, 'UZS', '2026-11-26', 12800, 'manual'), ($1, 'RUB', '2026-11-01', 95, 'manual')`,
      [companyId],
    );
    const category = (name: string) => one("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = $2", [companyId, name]);
    const [tolls, diesel, food] = [await category("Платные дороги"), await category("Дизель"), await category("Питание")];
    const tripId = await one("INSERT INTO trips (company_id, number, truck_id, driver_id, salary_minor, created_by) VALUES ($1, 21, $2, $3, 30000, $4) RETURNING id", [companyId, truckId, driverId, ownerId]);
    await db.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-10' WHERE id = $1", [tripId]);

    const ids = {
      load: "30000000-0000-4000-8000-000000000011",
      advance: "50000000-0000-4000-8000-000000000011",
      waiting: "50000000-0000-4000-8000-000000000012",
      contribution: "10000000-0000-4000-8000-000000000011",
      accrual: "10000000-0000-4000-8000-000000000012",
      toll: "10000000-0000-4000-8000-000000000013",
      repair: "10000000-0000-4000-8000-000000000014",
      repairReversal: "10000000-0000-4000-8000-000000000015",
      issue: "10000000-0000-4000-8000-000000000016",
      confirm: "10000000-0000-4000-8000-000000000017",
      waitingIssue: "10000000-0000-4000-8000-000000000018",
      returned: "10000000-0000-4000-8000-000000000019",
    };
    const expenseIds = { toll: "20000000-0000-4000-8000-000000000011", repair: "20000000-0000-4000-8000-000000000012" };
    const DOCUMENT = "INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id, reverses_document_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)";
    const LINE = "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)";
    const line = (documentId: string, account: string, currency: string, amount: number, rate: number, usd: number, dimensions: { driver?: string; client?: string; trip?: string; truck?: string; load?: string; category?: string } = {}) =>
      db.query(LINE, [companyId, documentId, account, currency, amount, rate, usd, dimensions.driver ?? null, dimensions.client ?? null, dimensions.trip ?? null, dimensions.truck ?? null, dimensions.load ?? null, dimensions.category ?? null]);
    const EXPENSE = "INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, trip_id, truck_id, amount_minor, currency_code, created_by) VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', 'trip', $5, $6, $7, 'USD', $8)";
    await db.query("BEGIN");
    await db.query("SELECT set_config('safar.user_id', $1, true)", [ownerId]);
    // The owner put 10 000.00 dollars and 30 000 000.00 soums into the cash desk.
    await db.query(DOCUMENT, [ids.contribution, companyId, "owner_contribution", "2026-11-05", null, null, null, ownerId]);
    await line(ids.contribution, "cash", "USD", 1000000, 1, 1000000);
    await line(ids.contribution, "owner_equity", "USD", -1000000, 1, -1000000);
    await line(ids.contribution, "cash", "UZS", 3000000000, 12500, 240000);
    await line(ids.contribution, "owner_equity", "UZS", -3000000000, 12500, -240000);
    // A load of the trip: 2 500.00 dollars.
    await db.query(
      "INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind, created_by) VALUES ($1, $2, 'trip', $3, $4, $5, $6, '2026-11-12', 250000, 'USD', $7, 'load_accrual', $8)",
      [ids.load, companyId, tripId, clientId, cities[0], cities[1], ids.accrual, ownerId],
    );
    await db.query(DOCUMENT, [ids.accrual, companyId, "load_accrual", "2026-11-12", tripId, truckId, null, ownerId]);
    await line(ids.accrual, "client_receivable", "USD", 250000, 1, 250000, { client: clientId, load: ids.load });
    await line(ids.accrual, "income", "USD", -250000, 1, -250000, { trip: tripId, truck: truckId, load: ids.load });
    // A toll for the trip from the cash desk, 40.00 dollars: it stands. A repair of 200.00: recorded and cancelled.
    await db.query(DOCUMENT, [ids.toll, companyId, "cash_expense", "2026-11-13", tripId, truckId, null, ownerId]);
    await line(ids.toll, "expense", "USD", 4000, 1, 4000, { trip: tripId, truck: truckId, category: tolls });
    await line(ids.toll, "cash", "USD", -4000, 1, -4000);
    await db.query(EXPENSE, [expenseIds.toll, companyId, ids.toll, tolls, tripId, truckId, 4000, ownerId]);
    await db.query(DOCUMENT, [ids.repair, companyId, "cash_expense", "2026-11-14", tripId, truckId, null, ownerId]);
    await line(ids.repair, "expense", "USD", 20000, 1, 20000, { trip: tripId, truck: truckId, category: await category("Шины") });
    await line(ids.repair, "cash", "USD", -20000, 1, -20000);
    await db.query(EXPENSE, [expenseIds.repair, companyId, ids.repair, await category("Шины"), tripId, truckId, 20000, ownerId]);
    await db.query(DOCUMENT, [ids.repairReversal, companyId, "reversal", "2026-11-14", tripId, truckId, ids.repair, ownerId]);
    await line(ids.repairReversal, "expense", "USD", -20000, 1, -20000, { trip: tripId, truck: truckId, category: await category("Шины") });
    await line(ids.repairReversal, "cash", "USD", 20000, 1, 20000);
    // 2 500.00 dollars handed to the driver for the trip and confirmed by him; 10 000 000.00 soums that still wait.
    await db.query(DOCUMENT, [ids.issue, companyId, "advance_issue", "2026-11-15", tripId, truckId, null, ownerId]);
    await line(ids.issue, "advance_pending", "USD", 250000, 1, 250000, { driver: driverId });
    await line(ids.issue, "cash", "USD", -250000, 1, -250000);
    await db.query("INSERT INTO advances (id, company_id, driver_id, trip_id, amount_minor, currency_code, issue_document_id, created_by) VALUES ($1, $2, $3, $4, 250000, 'USD', $5, $6)", [ids.advance, companyId, driverId, tripId, ids.issue, ownerId]);
    await db.query(DOCUMENT, [ids.confirm, companyId, "advance_confirm", "2026-11-15", tripId, truckId, null, driverUserId]);
    await line(ids.confirm, "driver_wallet", "USD", 250000, 1, 250000, { driver: driverId });
    await line(ids.confirm, "advance_pending", "USD", -250000, 1, -250000, { driver: driverId });
    await db.query("UPDATE advances SET confirm_document_id = $2, confirmed_at = '2026-11-15T09:00:00Z', confirmed_by = $3 WHERE id = $1", [ids.advance, ids.confirm, driverUserId]);
    await db.query(DOCUMENT, [ids.waitingIssue, companyId, "advance_issue", "2026-11-20", tripId, truckId, null, ownerId]);
    await line(ids.waitingIssue, "advance_pending", "UZS", 1000000000, 12500, 80000, { driver: driverId });
    await line(ids.waitingIssue, "cash", "UZS", -1000000000, 12500, -80000);
    await db.query("INSERT INTO advances (id, company_id, driver_id, trip_id, amount_minor, currency_code, issue_document_id, created_by) VALUES ($1, $2, $3, $4, 1000000000, 'UZS', $5, $6)", [ids.waiting, companyId, driverId, tripId, ids.waitingIssue, ownerId]);
    // He handed 100.00 dollars back.
    await db.query(DOCUMENT, [ids.returned, companyId, "wallet_return", "2026-11-18", null, null, null, ownerId]);
    await line(ids.returned, "cash", "USD", 10000, 1, 10000);
    await line(ids.returned, "driver_wallet", "USD", -10000, 1, -10000, { driver: driverId });
    await db.query("INSERT INTO outbox_messages (company_id, channel, event, document_id, created_by) SELECT $1, channel, 'created', $2, $3 FROM unnest(ARRAY['telegram', 'sheets']) AS channel", [companyId, ids.toll, ownerId]);
    await db.query("COMMIT");

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "income_types", "rates", "audit_log", "documents", "entry_lines", "expenses", "outbox_messages", "trips", "loads", "payments", "payment_allocations", "advances"];
    const snapshot = async (tables: string[] = TABLES) => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    expect(before.documents).toHaveLength(9);
    expect(before.entry_lines).toHaveLength(20);
    expect(before.expenses).toHaveLength(2);
    expect(before.advances).toHaveLength(2);
    const triggersBefore = (await db.query<{ tgname: string }>("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname")).rows.map((row) => row.tgname);

    expect(await migrate(db)).toEqual(ALL.slice(9));

    // Nothing that was there has changed: the trips, the expenses, the advances, the journal, the queue, the history.
    expect(await snapshot()).toEqual(before);
    // What came: two tables with nothing in them, their guards, and one guard on the expenses that were there.
    expect((await db.query("SELECT (SELECT count(*) FROM fuel_details)::int AS fuel, (SELECT count(*) FROM exchanges)::int AS exchanges")).rows).toEqual([{ fuel: 0, exchanges: 0 }]);
    const triggers = (await db.query<{ tgname: string }>("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname")).rows.map((row) => row.tgname);
    // (And the three guards of the pointer at the accrual of a salary, which the migration after this one brings;
    // the guards of the attachments, which the one after that brings, are left to its own test.)
    expect(triggers.filter((name) => !triggersBefore.includes(name) && !/^(attachments|telegram_updates)_/.test(name) && !OF_0013.test(name))).toEqual([
      "documents_salary_hidden",
      "exchanges_audit",
      "exchanges_guard",
      "exchanges_no_truncate",
      "expenses_payer_guard",
      "fuel_details_audit",
      "fuel_details_guard",
      "fuel_details_no_truncate",
      "trips_salary_pointer",
      "trips_salary_released",
    ]);
    expect(triggersBefore.filter((name) => !triggers.includes(name))).toEqual([]);
    // The guard that came holds for the expenses that were there: an expense of the cash desk does not become a driver's.
    await expect(db.query("UPDATE expenses SET paid_from = 'wallet', doc_kind = 'driver_expense', driver_id = $2 WHERE id = $1", [expenseIds.toll, driverId])).rejects.toMatchObject({ code: "23514", constraint: "expenses_paid_from_fixed" });
    expect(await snapshot(["expenses"])).toEqual({ expenses: before.expenses });

    // The server of this ticket on top of it: the driver that was there, signed in with the account his card was linked
    // to all along, spends from the wallet he had and exchanges in it; the owner corrects an expense of before.
    const app = await startTestApp({ databaseUrl: database!.url });
    const made = { fuel: randomUUID(), fuelDocument: randomUUID(), fee: randomUUID(), feeDocument: randomUUID(), exchange: randomUUID(), exchangeDocument: randomUUID(), tollAgain: randomUUID(), feeAgain: randomUUID() };
    try {
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      const [admin, owner, driver] = [await signInAs(app, 2001), await signInAs(app, 2002), await signInAs(app, 2003)];
      const sent = async (response: Response, status: number) => {
        expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
        return response.json();
      };
      type MyWallet = { wallet: { balances: Array<{ currency: string; amountMinor: string; usdMinor: string }>; pending: Array<{ currency: string; amountMinor: string }>; netUsdMinor: string }; movements: Array<{ kind: string; currency: string; amountMinor: string }> };
      const myWallet = async (): Promise<MyWallet> => (await get(app, "/api/me/wallet", driver)).json() as Promise<MyWallet>;

      // What he held before the migration is what he holds after it: 2 500.00 − 100.00 dollars, and the soums wait.
      expect(await myWallet()).toMatchObject({ wallet: { balances: [{ currency: "USD", amountMinor: "240000", usdMinor: "240000" }], pending: [{ currency: "UZS", amountMinor: "1000000000" }], netUsdMinor: "240000" } });
      const options = await sent(await get(app, "/api/me/expense-options", driver), 200);
      expect(options).toMatchObject({ today: "2026-11-26", earliestDate: "2026-11-10", trip: { id: Number(tripId), number: 21, truckPlate: "01 A 123 BC", odometerStartKm: null } });
      expect(options.trip.loads).toHaveLength(1);
      await sent(await patchJson(app, "/api/me/trip", { odometerStartKm: 412000 }, driver), 200);

      // 600.00 dollars for 55 800.00 roubles at 95 (587.37: 12.63 lost by the trip); fuel for 38 000.00 roubles (400.00)
      // with its litres; food for 150 000.00 soums he does not hold yet (11.72 at 12 800).
      await sent(await postJson(app, "/api/me/exchanges", { id: made.exchange, documentId: made.exchangeDocument, docDate: "2026-11-26", fromCurrency: "USD", fromAmountMinor: "60000", toCurrency: "RUB", toAmountMinor: "5580000" }, driver), 201);
      const fuel = await sent(await postJson(app, "/api/me/expenses", { id: made.fuel, documentId: made.fuelDocument, categoryId: Number(diesel), docDate: "2026-11-26", currency: "RUB", amountMinor: "3800000", litersMilli: "500000", odometerKm: 412600 }, driver), 201);
      expect(fuel.expense).toMatchObject({ scope: "trip", trip: { id: Number(tripId), number: 21 }, usdMinor: "40000", proofStatus: "waiting", fuel: { litersMilli: "500000", odometerKm: 412600 } });
      await sent(await postJson(app, "/api/me/expenses", { id: made.fee, documentId: made.feeDocument, categoryId: Number(food), docDate: "2026-11-26", currency: "UZS", amountMinor: "15000000" }, driver), 201);
      // A day of the month that was closed before the migration is refused, as every document is; so is a day before the trip.
      await sent(await postJson(app, "/api/me/expenses", { id: randomUUID(), documentId: randomUUID(), categoryId: Number(food), docDate: "2026-10-30", currency: "USD", amountMinor: "100" }, driver), 409);
      expect(await myWallet()).toMatchObject({
        wallet: {
          balances: [
            { currency: "USD", amountMinor: "180000", usdMinor: "180000" },
            { currency: "RUB", amountMinor: "1780000", usdMinor: "18737" },
            { currency: "UZS", amountMinor: "-15000000", usdMinor: "-1172" },
          ],
          netUsdMinor: "197565",
        },
      });

      // The owner corrects the toll that was recorded before the migration, as he always could. The driver's food is
      // not his to correct (403, and nothing is written): the admin corrects it.
      const toll = await sent(await putJson(app, `/api/cash/expenses/${expenseIds.toll}`, { id: made.tollAgain, docDate: "2026-11-13", categoryId: Number(tolls), scope: "trip", tripId: Number(tripId), currency: "USD", amountMinor: "4500" }, owner), 200);
      expect(toll.operation).toMatchObject({ kind: "cash_expense", amountMinor: "-4500", expenseId: expenseIds.toll, driver: null });
      const feeBody = { id: made.feeAgain, docDate: "2026-11-26", categoryId: Number(food), scope: "trip", tripId: Number(tripId), currency: "UZS", amountMinor: "16000000" };
      expect(await sent(await putJson(app, `/api/cash/expenses/${made.fee}`, feeBody, owner), 403)).toEqual({ error: "forbidden" });
      const fee = await sent(await putJson(app, `/api/cash/expenses/${made.fee}`, feeBody, admin), 200);
      expect(fee.operation).toMatchObject({ kind: "driver_expense", amountMinor: "-16000000", usdMinor: "-1250", expenseId: made.fee, driver: { id: Number(driverId), name: "Sardor" } });

      // The trip, by hand: 2 500.00 of income; 45.00 + 400.00 + 12.50 spent; 12.63 lost on the exchange.
      const trip = await sent(await get(app, `/api/trips/${tripId}`, owner), 200);
      expect(trip.totals).toEqual({ incomeUsdMinor: "250000", expensesUsdMinor: "45750", salaryUsdMinor: "0", fxUsdMinor: "1263", profitUsdMinor: "202987" });
      expect(trip.trip.odometerStartKm).toBe(412000);
      expect(trip.expenses.map((expense: { paidFrom: string; driver: { name: string } | null; usdMinor: string }) => [expense.paidFrom, expense.driver?.name ?? null, expense.usdMinor])).toEqual([
        ["cash", null, "4500"],
        ["wallet", "Sardor", "40000"],
        ["wallet", "Sardor", "1250"],
      ]);
      expect(trip.exchanges).toMatchObject([{ id: made.exchange, fxUsdMinor: "1263", rate: { base: "USD", quote: "RUB", actual: "93.0000", reference: "95.0000" } }]);
      const byDriver = await sent(await get(app, `/api/expenses?driverId=${driverId}`, owner), 200);
      expect(byDriver.totals).toEqual({ count: 2, usdMinor: "41250" });
      expect((await sent(await get(app, "/api/expenses?other=1", admin), 200)).expenses).toEqual([]);
      // The cash desk of before, less the 5.00 the toll grew by: the wallet's expenses are none of its business.
      const cash = (await (await get(app, "/api/cash", owner)).json()) as { balances: Array<{ currency: string; amountMinor: string; hasMovements: boolean }> };
      expect(cash.balances.filter((balance) => balance.hasMovements).map((balance) => [balance.currency, balance.amountMinor])).toEqual([
        ["USD", "755500"],
        ["UZS", "2000000000"],
      ]);
    } finally {
      // The app was given a database of this test: it closes its own connections and leaves the database to the test.
      await app.close();
    }
    expect((await db.query("SELECT sum(usd_minor)::int AS total FROM entry_lines")).rows).toEqual([{ total: 0 }]);
    // What was there before the migration is still there as it was: the toll apart, which this test corrected, and the
    // trip, whose odometer the driver entered.
    const after = await snapshot(TABLES.filter((table) => !["documents", "entry_lines", "outbox_messages", "audit_log", "trips", "expenses"].includes(table)));
    expect(after).toEqual(Object.fromEntries(Object.entries(before).filter(([table]) => table in after)));
    // So are the documents of before, line for line (the toll is hidden now, and says by what it was replaced).
    const old = Object.values(ids).filter((id) => id.startsWith("1") && id !== ids.toll);
    const unhidden = (rows: Array<Record<string, unknown>>) => rows.filter((row) => old.includes(row.id as string));
    expect((await db.query("SELECT * FROM documents WHERE id = ANY($1::uuid[]) ORDER BY 1, 2", [old])).rows.map(({ note: _note, ...row }) => row)).toEqual(unhidden(before.documents as Array<Record<string, unknown>>));
    expect((await db.query("SELECT * FROM entry_lines WHERE document_id = ANY($1::uuid[]) ORDER BY 1, 2", [Object.values(ids).filter((id) => id.startsWith("1"))])).rows).toEqual(before.entry_lines);
    expect((await db.query("SELECT replaced_by_document_id, hidden_at IS NOT NULL AS hidden FROM documents WHERE id = $1", [ids.toll])).rows).toEqual([{ replaced_by_document_id: made.tollAgain, hidden: true }]);

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const full = async () => ({ tables: await snapshot(), fuel: (await db.query("SELECT * FROM fuel_details ORDER BY expense_id")).rows, exchanges: (await db.query("SELECT * FROM exchanges ORDER BY id")).rows });
    const settled = await full();
    expect(settled.fuel).toHaveLength(1);
    expect(settled.exchanges).toHaveLength(1);
    expect(settled.tables.expenses).toHaveLength(4);
    // An exchange, two expenses, and two corrections (a reversal and a new document each) beside the nine documents of before.
    expect(settled.tables.documents).toHaveLength(9 + 3 + 4);
    expect(await migrate(db)).toEqual([]);
    expect(await full()).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  });

  it("add the guards of the salary of a trip to a database that already holds a trip on the road with its loads, advances, expenses and exchanges, and keep every row; the trip that was there is closed, confirmed and its salary paid", async () => {
    const db = await open();
    // The production server as it stands before this migration: the first ten, a company in the middle of a trip.
    await applyOnly(db, ALL.slice(0, 10));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through) VALUES ($1, 'Logistics', '2026-10-31')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const [adminId, ownerId, driverUserId] = [await one("INSERT INTO users (telegram_id) VALUES (3001) RETURNING id"), await one("INSERT INTO users (telegram_id) VALUES (3002) RETURNING id"), await one("INSERT INTO users (telegram_id) VALUES (3003) RETURNING id")];
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin'), ($1, $3, 'Owner', 'owner'), ($1, $4, 'Sardor', 'driver')", [companyId, adminId, ownerId, driverUserId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor, user_id) VALUES ($1, 'Sardor', 30000, $2) RETURNING id", [companyId, driverUserId]);
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Client') RETURNING id", [companyId]);
    const cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    await db.query(
      `INSERT INTO rates (company_id, currency_code, day, units_per_usd, source)
       VALUES ($1, 'UZS', '2026-11-01', 12500, 'manual'), ($1, 'UZS', '2026-11-26', 12800, 'manual'), ($1, 'RUB', '2026-11-01', 95, 'manual')`,
      [companyId],
    );
    const diesel = Number(await one("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Дизель'", [companyId]));
    const sent = async (response: Response, status: number) => {
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
      return response.json();
    };

    // What the deployed server wrote before the update, through the routes it had (they are the routes of today: the
    // server is started on the schema as it stands, without migrating): the owner's money, a trip on the road since
    // the 10th, a load of 2 500.00 dollars, 1 000.00 dollars and 5 000 000.00 soums handed to the driver and
    // confirmed by him, 100.00 dollars exchanged for 9 000.00 roubles, fuel for 4 750.00 roubles.
    let tripId = 0;
    const deployed = await startTestApp({ databaseUrl: database!.url });
    try {
      deployed.setNow(new Date("2026-11-24T07:00:00Z"));
      const [owner, driver] = [await signInAs(deployed, 3002), await signInAs(deployed, 3003)];
      await sent(await postJson(deployed, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-11-05", currency: "USD", amountMinor: "500000" }, owner), 201);
      await sent(await postJson(deployed, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-11-05", currency: "UZS", amountMinor: "1000000000" }, owner), 201);
      tripId = (await sent(await postJson(deployed, "/api/trips", { truckId: Number(truckId), driverId: Number(driverId), number: 31, salaryMinor: "30000" }, owner), 201)).trip.id;
      await sent(await postJson(deployed, `/api/trips/${tripId}/start`, { startedOn: "2026-11-10", odometerStartKm: 412000 }, owner), 200);
      await sent(await postJson(deployed, `/api/trips/${tripId}/loads`, { id: randomUUID(), documentId: randomUUID(), clientId: Number(clientId), fromCityId: Number(cities[0]), toCityId: Number(cities[1]), loadDate: "2026-11-12", currency: "USD", amountMinor: "250000" }, owner), 201);
      for (const [currency, amountMinor] of [
        ["USD", "100000"],
        ["UZS", "500000000"],
      ] as const) {
        const advance = { id: randomUUID(), documentId: randomUUID(), driverId: Number(driverId), docDate: "2026-11-15", currency, amountMinor };
        await sent(await postJson(deployed, "/api/advances", advance, owner), 201);
        await sent(await postJson(deployed, `/api/me/advances/${advance.id}/confirm`, { documentId: randomUUID(), issueDocumentId: advance.documentId }, driver), 201);
      }
      await sent(await postJson(deployed, "/api/me/exchanges", { id: randomUUID(), documentId: randomUUID(), docDate: "2026-11-20", fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "900000" }, driver), 201);
    } finally {
      await deployed.close();
    }
    // 4 750.00 roubles at 95 are 50.00 dollars.
    await writeFuelExpense(db, { companyId, userId: driverUserId, driverId, tripId, truckId, categoryId: diesel, day: "2026-11-21", currency: "RUB", amountMinor: 475000, rate: 95, usdMinor: 5000, litersMilli: 70000, odometerKm: 412900 });

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "income_types", "rates", "audit_log", "documents", "entry_lines", "expenses", "fuel_details", "exchanges", "outbox_messages", "trips", "loads", "payments", "payment_allocations", "advances"];
    const snapshot = async (tables: string[] = TABLES) => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    expect(before.trips).toMatchObject([{ status: "in_transit", salary_minor: "30000", salary_document_id: null, closed_at: null }]);
    expect(before.documents).toHaveLength(9);
    expect(before.exchanges).toHaveLength(1);
    expect(before.fuel_details).toHaveLength(1);
    const names = async (sql: string): Promise<string[]> => (await db.query<{ name: string }>(sql)).rows.map((row) => row.name);
    const TRIGGERS = "SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname";
    const INDEXES = "SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname";
    const TABLE_NAMES = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1";
    const [triggersBefore, indexesBefore, tablesBefore] = [await names(TRIGGERS), await names(INDEXES), await names(TABLE_NAMES)];

    // The guards of the salary, and after them the attachments of ticket 12 (the test below is about those): the
    // server of today reads the files of every expense, so it runs on nothing older.
    expect(await migrate(db)).toEqual(ALL.slice(10));

    // Nothing that was there has changed: the trip, its documents, the wallet, the queue, the history.
    expect(await snapshot()).toEqual(before);
    // What came: three guards of the pointer at the accrual of a salary, and the index of the trips of a driver. No table.
    const [triggers, indexes] = [await names(TRIGGERS), await names(INDEXES)];
    expect(triggers.filter((name) => !triggersBefore.includes(name) && !/^(attachments|telegram_updates)_/.test(name) && !OF_0013.test(name))).toEqual(["documents_salary_hidden", "trips_salary_pointer", "trips_salary_released"]);
    expect(triggersBefore.filter((name) => !triggers.includes(name))).toEqual([]);
    expect(indexes.filter((name) => !indexesBefore.includes(name) && !/^(attachments|telegram_updates)_/.test(name) && !OF_0013.test(name))).toEqual(["trips_driver_idx"]);
    expect(indexesBefore.filter((name) => !indexes.includes(name))).toEqual([]);
    expect((await names(TABLE_NAMES)).filter((name) => !["attachments", "telegram_updates"].includes(name) && !OF_0013.test(name))).toEqual(tablesBefore);

    // The server of this ticket on top of it: the driver that was on the road closes the trip that was there, the
    // owner confirms it, pays a part of the salary from the cash desk and offsets the rest with the driver's soums.
    const app = await startTestApp({ databaseUrl: database!.url });
    const made = { salary: randomUUID(), revaluation: randomUUID(), payout: randomUUID(), offset: randomUUID() };
    try {
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      const [owner, driver] = [await signInAs(app, 3002), await signInAs(app, 3003)];
      // This test is about the salary and the revaluation of 0011: the rounds of 0015, which keep the money from
      // staying with a driver after his trip, are the business of their own test.
      await db.query("UPDATE company_settings SET round_trips = false WHERE company_id = $1", [companyId]);
      expect((await sent(await get(app, "/api/me/trips", driver), 200)).trips).toMatchObject([{ id: tripId, number: 31, status: "in_transit", truckPlate: "01 A 123 BC", salaryMinor: null, expensesCount: 1, expensesUsdMinor: "5000", exchangesCount: 1 }]);
      await sent(await postJson(app, "/api/me/trip/close", { odometerEndKm: 413500 }, driver), 200);
      // Before he confirms the owner sees the fuel that still waits for its proof, and the wallet: 900.00 dollars,
      // 5 000 000.00 soums carried at 400.00, 4 250.00 roubles carried at 94.74 - 50.00 = 44.74.
      const page = await sent(await get(app, `/api/trips/${tripId}`, owner), 200);
      expect(page.closing).toMatchObject({ closedBy: "Sardor", confirmedBy: null, salaryMinor: "30000", waitingProof: { count: 1 }, pendingAdvances: [], wallet: { carryingUsdMinor: "134474" } });
      const confirmed = await sent(await postJson(app, `/api/trips/${tripId}/confirm`, { salaryDocumentId: made.salary, revaluationDocumentId: made.revaluation }, owner), 200);
      expect(confirmed).toMatchObject({ salaryDocumentId: made.salary, revaluationDocumentId: made.revaluation, trip: { status: "confirmed", odometerEndKm: 413500 } });
      // The trip, by hand: 2 500.00 of income; 50.00 of fuel; 300.00 of salary; 5.26 lost on the exchange.
      expect(confirmed.trip.totals).toEqual({ incomeUsdMinor: "250000", expensesUsdMinor: "5000", salaryUsdMinor: "30000", fxUsdMinor: "526", profitUsdMinor: "214474" });
      // The soums are worth 390.63 at 12 800, 9.37 less; the roubles are at their rate still.
      expect((await db.query("SELECT account, currency_code AS currency, amount_minor::int AS amount, usd_minor::int AS usd FROM entry_lines WHERE document_id = $1 ORDER BY id", [made.revaluation])).rows).toEqual([
        { account: "driver_wallet", currency: "UZS", amount: 0, usd: -937 },
        { account: "fx_difference", currency: "USD", amount: 937, usd: 937 },
      ]);
      // 100.00 dollars from the desk and 2 560 000.00 soums of the wallet (200.00 at 12 800): nothing is left to pay.
      await sent(await postJson(app, `/api/drivers/${driverId}/salary/payouts`, { documentId: made.payout, docDate: "2026-11-26", currency: "USD", amountMinor: "10000" }, owner), 201);
      const offset = await sent(await postJson(app, `/api/drivers/${driverId}/salary/offsets`, { documentId: made.offset, docDate: "2026-11-26", currency: "UZS", amountMinor: "256000000" }, owner), 201);
      expect(offset.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "30000", payableUsdMinor: "0" });
      expect((await sent(await get(app, "/api/me/salary", driver), 200)).salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "30000", payableUsdMinor: "0" });
      // The wallet: 900.00 dollars, 2 440 000.00 soums at 190.63, 4 250.00 roubles at 44.74.
      expect((await sent(await get(app, `/api/drivers/${driverId}/wallet`, owner), 200)).wallet).toMatchObject({
        balances: [
          { currency: "USD", amountMinor: "90000", usdMinor: "90000" },
          { currency: "RUB", amountMinor: "425000", usdMinor: "4474", todayUsdMinor: "4474" },
          { currency: "UZS", amountMinor: "244000000", usdMinor: "19063", todayUsdMinor: "19063" },
        ],
        netUsdMinor: "113537",
        carryingUsdMinor: "113537",
      });
    } finally {
      // The app was given a database of this test: it closes its own connections and leaves the database to the test.
      await app.close();
    }
    expect((await db.query("SELECT sum(usd_minor)::int AS total FROM entry_lines")).rows).toEqual([{ total: 0 }]);
    // The guards that came hold for the trip that was there: it does not let go of its accrual, nor point at another document.
    await expect(db.query("UPDATE trips SET salary_document_id = NULL, salary_kind = NULL WHERE id = $1", [tripId])).rejects.toMatchObject({ code: "23514", constraint: "trips_salary_left" });
    expect((await db.query("SELECT salary_document_id FROM trips WHERE id = $1", [tripId])).rows).toEqual([{ salary_document_id: made.salary }]);
    // What was there before the migration is still there as it was: every document, line for line, and every row but that of the trip.
    const after = await snapshot(TABLES.filter((table) => !["documents", "entry_lines", "outbox_messages", "audit_log", "trips"].includes(table)));
    expect(after).toEqual(Object.fromEntries(Object.entries(before).filter(([table]) => table in after)));
    const old = (before.documents as Array<{ id: string }>).map((row) => row.id);
    expect((await db.query("SELECT * FROM documents WHERE id = ANY($1::uuid[]) ORDER BY 1, 2", [old])).rows.map(({ note: _note, ...row }) => row)).toEqual(before.documents);
    expect((await db.query("SELECT * FROM entry_lines WHERE document_id = ANY($1::uuid[]) ORDER BY 1, 2", [old])).rows).toEqual(before.entry_lines);

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const settled = await snapshot();
    // The accrual, the revaluation, the payout and the offset beside the nine documents of before.
    expect(settled.documents).toHaveLength(9 + 4);
    expect(await migrate(db)).toEqual([]);
    expect(await snapshot()).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  });

  it("add the attachments to a database that already holds a trip on the road with its expenses, one of them waiting for a proof, and keep every row; the driver that was there is asked by the bot and proves it, and a second start changes nothing", async () => {
    const db = await open();
    // The production server as it stands before this migration: the first eleven, a company in the middle of a trip.
    await applyOnly(db, ALL.slice(0, 11));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through) VALUES ($1, 'Logistics', '2026-10-31')", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const [adminId, ownerId, driverUserId] = [await one("INSERT INTO users (telegram_id) VALUES (4001) RETURNING id"), await one("INSERT INTO users (telegram_id) VALUES (4002) RETURNING id"), await one("INSERT INTO users (telegram_id, lang) VALUES (4003, 'uz') RETURNING id")];
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin'), ($1, $3, 'Owner', 'owner'), ($1, $4, 'Sardor', 'driver')", [companyId, adminId, ownerId, driverUserId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor, user_id) VALUES ($1, 'Sardor', 30000, $2) RETURNING id", [companyId, driverUserId]);
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-11-01', 12500, 'manual'), ($1, 'RUB', '2026-11-01', 95, 'manual')", [companyId]);
    const [diesel, tolls] = [Number(await one("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Дизель'", [companyId])), Number(await one("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Платные дороги'", [companyId]))];
    const sent = async (response: Response, status: number) => {
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
      return response.json();
    };

    // What the deployed server wrote before the update: the owner's money, a trip on the road since the 10th, a toll
    // paid from the cash desk on it, 1 000.00 dollars handed to the driver and confirmed, and fuel for 4 750.00
    // roubles from his wallet, which waits for its proof (the bot did not exist to ask for it).
    let tripId = 0;
    const deployed = await startTestApp({ databaseUrl: database!.url });
    try {
      deployed.setNow(new Date("2026-11-24T07:00:00Z"));
      const [owner, driver] = [await signInAs(deployed, 4002), await signInAs(deployed, 4003)];
      await sent(await postJson(deployed, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-11-05", currency: "USD", amountMinor: "500000" }, owner), 201);
      tripId = (await sent(await postJson(deployed, "/api/trips", { truckId: Number(truckId), driverId: Number(driverId), number: 41 }, owner), 201)).trip.id;
      await sent(await postJson(deployed, `/api/trips/${tripId}/start`, { startedOn: "2026-11-10", odometerStartKm: 412000 }, owner), 200);
      await sent(await postJson(deployed, "/api/cash/expenses", { id: randomUUID(), expenseId: randomUUID(), docDate: "2026-11-12", categoryId: tolls, scope: "trip", tripId, currency: "USD", amountMinor: "2000" }, owner), 201);
      const advance = { id: randomUUID(), documentId: randomUUID(), driverId: Number(driverId), docDate: "2026-11-15", currency: "USD", amountMinor: "100000" };
      await sent(await postJson(deployed, "/api/advances", advance, owner), 201);
      await sent(await postJson(deployed, `/api/me/advances/${advance.id}/confirm`, { documentId: randomUUID(), issueDocumentId: advance.documentId }, driver), 201);
    } finally {
      await deployed.close();
    }
    const fuel = await writeFuelExpense(db, { companyId, userId: driverUserId, driverId, tripId, truckId, categoryId: diesel, day: "2026-11-21", currency: "RUB", amountMinor: 475000, rate: 95, usdMinor: 5000, litersMilli: 70000, odometerKm: 412900 });

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "expense_categories", "rates", "audit_log", "documents", "entry_lines", "expenses", "fuel_details", "outbox_messages", "trips", "advances"];
    const snapshot = async (tables: string[] = TABLES) => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    expect(before.expenses).toHaveLength(2);
    expect(before.expenses).toEqual(expect.arrayContaining([expect.objectContaining({ id: fuel.id, proof_status: "waiting", bot_prompt_message_id: null })]));
    // Every document of before told the two mirrors of itself: the queue is not empty when the migration changes its rules.
    expect((before.outbox_messages as unknown[]).length).toBe(2 * (before.documents as unknown[]).length);
    const names = async (sql: string): Promise<string[]> => (await db.query<{ name: string }>(sql)).rows.map((row) => row.name);
    const TRIGGERS = "SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname";
    const INDEXES = "SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname";
    const TABLE_NAMES = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1";
    const CONSTRAINTS = "SELECT conname AS name FROM pg_constraint WHERE conrelid = 'outbox_messages'::regclass ORDER BY conname";
    const [triggersBefore, indexesBefore, tablesBefore, constraintsBefore] = [await names(TRIGGERS), await names(INDEXES), await names(TABLE_NAMES), await names(CONSTRAINTS)];

    // And after it the mirrors of tickets 14, 15 and 18 (the last test is about those): the server of today runs on nothing older.
    expect(await migrate(db)).toEqual(ALL.slice(11));

    // Nothing that was there has changed: the trip, its documents, its expenses, the queue, the history.
    expect(await snapshot()).toEqual(before);
    // What came: two tables with nothing in them, the guards of one, and the queue of the mirrors lets attachments in.
    const withoutLater = async (sql: string) => (await names(sql)).filter((name) => !OF_0013.test(name));
    const [triggers, indexes, tables, constraints] = [await withoutLater(TRIGGERS), await withoutLater(INDEXES), await withoutLater(TABLE_NAMES), await withoutLater(CONSTRAINTS)];
    expect(tables.filter((name) => !tablesBefore.includes(name))).toEqual(["attachments", "telegram_updates"]);
    expect(tablesBefore.filter((name) => !tables.includes(name))).toEqual([]);
    expect(triggers.filter((name) => !triggersBefore.includes(name))).toEqual(["attachments_audit", "attachments_guard", "attachments_no_truncate", "telegram_updates_guard", "telegram_updates_no_truncate"]);
    expect(triggersBefore.filter((name) => !triggers.includes(name))).toEqual([]);
    expect(indexes.filter((name) => !indexesBefore.includes(name))).toEqual(["attachments_company_id_key", "attachments_content_key", "attachments_expense_idx", "attachments_file_key", "attachments_media_group_idx", "attachments_pkey", "telegram_updates_pkey"]);
    expect(indexesBefore.filter((name) => !indexes.includes(name))).toEqual([]);
    expect(constraints.filter((name) => !constraintsBefore.includes(name))).toEqual(["outbox_messages_attachment_document_check", "outbox_messages_attachment_fkey", "outbox_messages_proof_attachment_check"]);
    expect(constraintsBefore.filter((name) => !constraints.includes(name))).toEqual(["outbox_messages_no_attachments_yet"]);
    expect((await db.query("SELECT (SELECT count(*) FROM attachments)::int AS attachments, (SELECT count(*) FROM telegram_updates)::int AS updates")).rows).toEqual([{ attachments: 0, updates: 0 }]);

    // The server of this ticket on top of it. The driver that was on the road starts the bot: it asks him, in his
    // language, for the proof of the fuel that was waiting; he answers with a video note; the owner sees the file.
    const app = await startTestApp({ databaseUrl: database!.url });
    try {
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      const [owner, driver] = [await signInAs(app, 4002), await signInAs(app, 4003)];
      expect((await sent(await get(app, "/api/me/proofs", driver), 200)).waiting).toMatchObject([{ id: fuel.id, proofStatus: "waiting", proof: "photo_or_video", proofCount: 0, botPrompted: false }]);
      expect((await deliver(app, update({ from: 4003 }, { text: "/start" }))).status).toBe(200);
      const asked = app.telegram.messages.find((message) => message.text.includes("4 750.00 RUB"));
      expect(asked).toMatchObject({ chatId: "4003", text: expect.stringContaining("Xarajat uchun foto yoki video kerak") });
      expect((await sent(await get(app, "/api/me/proofs", driver), 200)).waiting).toMatchObject([{ id: fuel.id, botPrompted: true }]);
      expect((await deliver(app, update({ from: 4003, replyTo: asked!.messageId }, videoNote("note-of-before")))).status).toBe(200);
      expect(app.telegram.messages.at(-1)!.text).toContain("Qabul qilindi");
      const page = await sent(await get(app, `/api/trips/${tripId}`, owner), 200);
      expect(page.closing.waitingProof).toEqual({ count: 0, expenses: [] });
      expect(page.expenses).toEqual(expect.arrayContaining([expect.objectContaining({ id: fuel.id, proofStatus: "received", proofCount: 1 }), expect.objectContaining({ paidFrom: "cash", proofStatus: "not_required", proofCount: 0 })]));
      expect((await sent(await get(app, `/api/expenses/${fuel.id}/attachments`, owner), 200)).attachments).toMatchObject([{ kind: "video_note", source: "chat", sentBy: "Sardor", durationSeconds: 7 }]);
      // The file went to the two mirrors with the document of the expense that was there before the migration.
      expect((await db.query("SELECT channel, document_id FROM outbox_messages WHERE event = 'proof_added' ORDER BY channel")).rows).toEqual([
        { channel: "sheets", document_id: fuel.documentId },
        { channel: "telegram", document_id: fuel.documentId },
      ]);
      // And the history of that expense reads from what the old server left: recorded, then proved.
      expect((await sent(await get(app, `/api/history/expense/${fuel.id}`, owner), 200)).steps.map((step: { type: string }) => step.type)).toEqual(["created", "changed"]);
    } finally {
      await app.close();
    }
    expect((await db.query("SELECT sum(usd_minor)::int AS total FROM entry_lines")).rows).toEqual([{ total: 0 }]);
    // What was there before the migration is still there as it was: every document and every line; of the expense
    // only the proof and the message of the bot have changed.
    expect(await snapshot(["documents", "entry_lines", "fuel_details", "trips", "advances"])).toEqual(Object.fromEntries(Object.entries(before).filter(([table]) => ["documents", "entry_lines", "fuel_details", "trips", "advances"].includes(table))));

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const settled = await snapshot([...TABLES, "attachments", "telegram_updates"]);
    expect(settled.attachments).toHaveLength(1);
    expect(await migrate(db)).toEqual([]);
    expect(await snapshot([...TABLES, "attachments", "telegram_updates"])).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  });

  it("add the mirrors and the notifications to a database that already holds thousands of rows of the queue nobody ever sent, and keep every row; nothing of before floods a group or a sheet, and a second start changes nothing", async () => {
    const db = await open();
    // The production server as it stands before this migration: the first twelve, a company in the middle of a trip.
    await applyOnly(db, ALL.slice(0, 12));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through, payment_due_days) VALUES ($1, 'Logistics', '2026-09-30', 30)", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const [adminId, ownerId, driverUserId] = [await one("INSERT INTO users (telegram_id) VALUES (5001) RETURNING id"), await one("INSERT INTO users (telegram_id) VALUES (5002) RETURNING id"), await one("INSERT INTO users (telegram_id, lang) VALUES (5003, 'uz') RETURNING id")];
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin'), ($1, $3, 'Owner', 'owner'), ($1, $4, 'Sardor', 'driver')", [companyId, adminId, ownerId, driverUserId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor, user_id) VALUES ($1, 'Sardor', 30000, $2) RETURNING id", [companyId, driverUserId]);
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-10-01', 12500, 'manual'), ($1, 'RUB', '2026-10-01', 95, 'manual')", [companyId]);
    const food = Number(await one("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Питание'", [companyId]));
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Старый клиент') RETURNING id", [companyId]);
    const [fromCity, toCity] = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    const sent = async (response: Response, status: number) => {
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
      return response.json();
    };

    // What the deployed server wrote before the update, through its own forms: money of the owner, a trip on the road
    // with a load of October that nobody has paid, an advance confirmed, an expense. Each told the two mirrors of
    // itself, and nothing ever sent those rows.
    let tripId = 0;
    const deployed = await startTestApp({ databaseUrl: database!.url });
    try {
      deployed.setNow(new Date("2026-11-24T07:00:00Z"));
      const [owner, driver] = [await signInAs(deployed, 5002), await signInAs(deployed, 5003)];
      await sent(await postJson(deployed, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-10-05", currency: "USD", amountMinor: "500000" }, owner), 201);
      tripId = (await sent(await postJson(deployed, "/api/trips", { truckId: Number(truckId), driverId: Number(driverId), number: 51 }, owner), 201)).trip.id;
      await sent(await postJson(deployed, `/api/trips/${tripId}/start`, { startedOn: "2026-10-10", odometerStartKm: 412000 }, owner), 200);
      await sent(await postJson(deployed, `/api/trips/${tripId}/loads`, { id: randomUUID(), documentId: randomUUID(), clientId: Number(clientId), fromCityId: Number(fromCity), toCityId: Number(toCity), loadDate: "2026-10-12", currency: "USD", amountMinor: "200000" }, owner), 201);
      const advance = { id: randomUUID(), documentId: randomUUID(), driverId: Number(driverId), tripId, docDate: "2026-10-15", currency: "USD", amountMinor: "100000" };
      await sent(await postJson(deployed, "/api/advances", advance, owner), 201);
      await sent(await postJson(deployed, `/api/me/advances/${advance.id}/confirm`, { documentId: randomUUID(), issueDocumentId: advance.documentId }, driver), 201);
      await sent(await postJson(deployed, "/api/me/expenses", { id: randomUUID(), documentId: randomUUID(), categoryId: food, docDate: "2026-11-20", currency: "USD", amountMinor: "2500" }, driver), 201);
    } finally {
      await deployed.close();
    }
    // And the weeks of work before that, as the same forms wrote them: 1 500 contributions to the cash desk, each a
    // document with its two lines and its two rows of the queue.
    const bulk = await db.connect();
    try {
      await bulk.query("BEGIN");
      await bulk.query("SELECT set_config('safar.user_id', $1, true)", [ownerId]);
      await bulk.query("CREATE TEMP TABLE old_documents ON COMMIT DROP AS SELECT gen_random_uuid() AS id, n, '2026-10-01'::date + (n % 50) AS day, '2026-10-01T05:00:00Z'::timestamptz + (n % 50) * interval '1 day' + n * interval '1 second' AS at FROM generate_series(1, 1500) AS n");
      await bulk.query("INSERT INTO documents (id, company_id, kind, doc_date, created_at, created_by) SELECT id, $1, 'owner_contribution', day, at, $2 FROM old_documents ORDER BY at", [companyId, ownerId]);
      await bulk.query(
        "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) SELECT $1, d.id, a.account, 'USD', a.sign * (1000 + d.n), 1, a.sign * (1000 + d.n) FROM old_documents d CROSS JOIN (VALUES ('cash', 1), ('owner_equity', -1)) AS a (account, sign) ORDER BY d.at, a.sign DESC",
        [companyId],
      );
      await bulk.query("INSERT INTO outbox_messages (company_id, channel, event, document_id, next_try_at, created_at, created_by) SELECT $1, c.channel, 'created', d.id, d.at, d.at, $2 FROM old_documents d CROSS JOIN (VALUES ('telegram'), ('sheets')) AS c (channel) ORDER BY d.at, c.channel DESC", [companyId, ownerId]);
      await bulk.query("COMMIT");
    } catch (error) {
      await bulk.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      bulk.release();
    }

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "rates", "audit_log", "documents", "entry_lines", "expenses", "outbox_messages", "trips", "loads", "advances", "attachments", "telegram_updates"];
    const snapshot = async (tables: string[] = TABLES) => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rowsOf(db, table)] as const)));
    const before = await snapshot();
    // Every document of before told the two mirrors of itself, and every row is still pending: 3 010 of them.
    expect(before.documents).toHaveLength(1505);
    expect(before.outbox_messages).toHaveLength(3010);
    expect((before.outbox_messages as Array<{ status: string; attempts: number }>).every((row) => row.status === "pending" && row.attempts === 0)).toBe(true);
    const names = async (sql: string): Promise<string[]> => (await db.query<{ name: string }>(sql)).rows.map((row) => row.name);
    const TRIGGERS = "SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname";
    const INDEXES = "SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname";
    const TABLE_NAMES = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1";
    const CONSTRAINTS = "SELECT conrelid::regclass::text || '.' || conname AS name FROM pg_constraint WHERE conrelid IN ('outbox_messages'::regclass, 'company_settings'::regclass) ORDER BY 1";
    const COLUMNS = "SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1";
    const [triggersBefore, indexesBefore, tablesBefore, constraintsBefore, columnsBefore] = [await names(TRIGGERS), await names(INDEXES), await names(TABLE_NAMES), await names(CONSTRAINTS), await names(COLUMNS)];

    expect(await migrate(db)).toEqual(ALL.slice(12));

    // Nothing that was there has changed: not a document, not a line, and not one row of the queue.
    expect(await snapshot()).toEqual(before);
    // What came. Two tables with nothing in them and the guard of one; the columns the worker and the mirrors need,
    // every one with the value it has when nothing was ever configured or sent.
    const later = async (sql: string) => (await names(sql)).filter((name) => !LATER.test(name));
    const [triggers, indexes, tables, constraints, columns] = [await later(TRIGGERS), await later(INDEXES), await later(TABLE_NAMES), await later(CONSTRAINTS), await later(COLUMNS)];
    expect(tables.filter((name) => !tablesBefore.includes(name))).toEqual(["notification_settings", "notifications"]);
    expect(tablesBefore.filter((name) => !tables.includes(name))).toEqual([]);
    expect(triggers.filter((name) => !triggersBefore.includes(name))).toEqual(["notification_settings_audit"]);
    expect(triggersBefore.filter((name) => !triggers.includes(name))).toEqual([]);
    expect(indexes.filter((name) => !indexesBefore.includes(name))).toEqual([
      "company_settings_telegram_group_key",
      "notification_settings_pkey",
      "notifications_document_key",
      "notifications_load_key",
      "notifications_pkey",
      "notifications_queue_idx",
      "notifications_trip_key",
      "outbox_messages_lane_idx",
      "outbox_messages_open_idx",
      "outbox_messages_sent_idx",
    ]);
    expect(indexesBefore.filter((name) => !indexes.includes(name))).toEqual([]);
    expect(constraints.filter((name) => !constraintsBefore.includes(name))).toEqual([
      "company_settings.company_settings_google_sheet_check",
      "company_settings.company_settings_lang_check",
      "company_settings.company_settings_telegram_group_check",
      "outbox_messages.outbox_messages_reason_check",
      "outbox_messages.outbox_messages_sent_check",
    ]);
    // The check of the statuses was replaced by one of the same name that knows "skipped".
    expect(constraintsBefore.filter((name) => !constraints.includes(name))).toEqual([]);
    // (The migrations run to today: the one column of 0014, `company_settings.auto_close_since`, is the business of its own test.)
    expect(columns.filter((name) => !columnsBefore.includes(name) && !/^(notifications|notification_settings)\./.test(name) && name !== "company_settings.auto_close_since" && name !== "company_settings.round_trips")).toEqual([
      "company_settings.lang",
      "company_settings.telegram_cash_thread_id",
      "company_settings.telegram_group_is_forum",
      "outbox_messages.last_error",
      "outbox_messages.sent_at",
    ]);
    expect((await db.query("SELECT lang, telegram_group_is_forum AS forum, telegram_cash_thread_id AS cash, telegram_group_id AS group_id, google_sheet_id AS sheet FROM company_settings")).rows).toEqual([{ lang: "ru", forum: false, cash: null, group_id: null, sheet: null }]);
    expect((await db.query("SELECT status, count(*)::int AS rows, count(last_error)::int AS errors, count(sent_at)::int AS sent FROM outbox_messages GROUP BY status")).rows).toEqual([{ status: "pending", rows: 3010, errors: 0, sent: 0 }]);
    expect((await db.query("SELECT (SELECT count(*) FROM notifications)::int AS notifications, (SELECT count(*) FROM notification_settings)::int AS settings")).rows).toEqual([{ notifications: 0, settings: 0 }]);

    // The server of these tickets on top of it. Nothing is configured yet, and the worker has not turned once.
    const queue = async (channel: string) =>
      (await db.query<{ status: string; reason: string | null; rows: number }>("SELECT status, last_error AS reason, count(*)::int AS rows FROM outbox_messages WHERE channel = $1 GROUP BY status, last_error ORDER BY status, last_error", [channel])).rows.map((row) => [row.status, row.reason, row.rows]);
    const GROUP = -1005550001;
    const app = await startTestApp({ databaseUrl: database!.url, telegramBotUsername: "safar_test_bot" });
    try {
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      const [admin, owner, driver] = [await signInAs(app, 5001), await signInAs(app, 5002), await signInAs(app, 5003)];
      // The admin binds the group BEFORE the worker has looked at the queue: the 1 505 events that were waiting for
      // Telegram are skipped at that very moment, and the bot says so. Not one of them goes to the group.
      app.telegram.addGroup(GROUP);
      expect((await deliver(app, update({ from: 5001, chat: { id: GROUP, type: "supergroup" } }, { text: "/bind" }))).status).toBe(200);
      expect(app.telegram.messages.at(-1)!.text).toContain("Прежние события сюда не отправлены (1505)");
      expect(await queue("telegram")).toEqual([["skipped", "before_configured", 1505]]);
      app.telegram.reset();
      // The worker turns: the sheet is not configured, so the 1 505 rows that waited for it are skipped as well.
      expect(await app.outbox.tick()).toMatchObject({ sent: 0, failed: 0, retried: 0 });
      expect(await queue("sheets")).toEqual([["skipped", "not_configured", 1505]]);
      expect(app.telegram.calls).toEqual([]);
      expect(app.google.calls).toEqual([]);
      const status = await sent(await get(app, "/api/mirrors/status", admin), 200);
      expect(status.telegram).toMatchObject({ configured: true, pending: 0, failed: 0, skipped: 1505, skippedSince: "2026-10-01T05:00:50.000Z", lastSuccessAt: null });
      expect(status.sheets).toMatchObject({ configured: false, pending: 0, skipped: 1505 });

      // From now on the group gets what happens: the expense the driver records today, and nothing else.
      await sent(await postJson(app, "/api/me/expenses", { id: randomUUID(), documentId: randomUUID(), categoryId: food, docDate: "2026-11-26", currency: "USD", amountMinor: "1200" }, driver), 201);
      expect(await app.outbox.tick()).toMatchObject({ sent: 1 });
      const group = app.telegram.sent.filter((item) => item.chatId === String(GROUP));
      expect(group).toHaveLength(1);
      expect(group[0]!.text!.split("\n").slice(0, 2)).toEqual(["Расход водителя", "Сумма: 12.00 USD"]);
      expect([...app.telegram.group(GROUP)!.topics.values()].map((topic) => topic.name)).toEqual(["01 A 123 BC"]);

      // The same with the sheet: named now, it gets the next event and no row of before.
      const sheetId = app.google.newSheet();
      expect(await sent(await patchJson(app, "/api/company-settings", { googleSheetId: sheetId }, admin), 200)).toMatchObject({ skipped: 0 });
      await sent(await postJson(app, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-11-26", currency: "USD", amountMinor: "70000" }, owner), 201);
      await app.outbox.tick();
      expect(app.google.rows(sheetId)!.slice(1).map((row) => [row[2], row[8]])).toEqual([["Взнос владельца", "700"]]);

      // What was skipped is sent only when the admin asks, from the day he names: the 30 contributions written on
      // the 19th of November and the five documents the forms wrote on the 24th, in the order they were written.
      expect(await sent(await postJson(app, "/api/mirrors/send-skipped", { channel: "telegram", since: "2026-11-19" }, admin), 200)).toEqual({ requeued: 35 });
      app.telegram.reset();
      expect(await app.outbox.tick()).toMatchObject({ sent: 35, failed: 0 });
      const backlog = app.telegram.sent.filter((item) => item.chatId === String(GROUP)).map((item) => item.text!.split("\n")[0]);
      // (The rows of the forms were written down first here, so they go first: the queue goes by the order of its rows.)
      expect(backlog).toEqual(["Взнос владельца", "Начислен груз", "Аванс выдан", "Аванс подтверждён водителем", "Расход водителя", ...Array.from({ length: 30 }, () => "Взнос владельца")]);
      expect(await queue("telegram")).toEqual([
        ["sent", null, 37],
        ["skipped", "before_configured", 1470],
      ]);

      // The driver that was on the road closes the trip that was there: the owner is told privately, the group in the
      // topic of the truck; and the daily check finds the load of October that nobody has paid.
      await sent(await postJson(app, "/api/me/trip/close", { odometerEndKm: 413500 }, driver), 200);
      expect((await sent(await postJson(app, "/api/notifications/overdue-check", {}, owner), 200)).written).toBe(1);
      app.telegram.reset();
      expect(await app.outbox.tick()).toMatchObject({ notified: 2 });
      const told = app.telegram.messages.filter((message) => message.chatId === "5002").map((message) => message.text.split("\n")[0]);
      expect(told).toEqual(["Рейс №51 закрыт водителем и ждёт подтверждения.", "Клиент «Старый клиент» не оплатил груз дольше 30 дн."]);
      expect(app.telegram.sent.filter((item) => item.chatId === String(GROUP)).map((item) => item.text!.split("\n")[0])).toEqual(["Рейс №51 закрыт водителем"]);
    } finally {
      await app.close();
    }
    expect((await db.query("SELECT sum(usd_minor)::int AS total FROM entry_lines")).rows).toEqual([{ total: 0 }]);
    // What was there before the migration is still there as it was: every document and every line.
    const kept = ["companies", "users", "memberships", "drivers", "clients", "cities", "expense_categories", "rates", "loads", "advances"];
    expect(await snapshot(kept)).toEqual(Object.fromEntries(Object.entries(before).filter(([table]) => kept.includes(table))));
    const ids = (rows: unknown) => new Set((rows as Array<{ id: string }>).map((row) => row.id));
    const after = await snapshot(["documents", "entry_lines"]);
    for (const table of ["documents", "entry_lines"]) for (const id of ids(before[table])) expect(ids(after[table]).has(id), `${table} ${id}`).toBe(true);

    // A second start of the server changes nothing: no migration runs, and every row is where it was.
    const settled = await snapshot([...TABLES, "notifications", "notification_settings"]);
    expect(await migrate(db)).toEqual([]);
    expect(await snapshot([...TABLES, "notifications", "notification_settings"])).toEqual(settled);
    const again = await startTestApp({ databaseUrl: database!.url });
    try {
      again.setNow(new Date("2026-11-26T08:00:00Z"));
      expect(await again.outbox.tick()).toEqual({ sent: 0, failed: 0, retried: 0, skipped: 0, deferred: 0, notified: 0 });
      // The server asks where the bot delivers, as at every start; it sends nothing to anybody.
      expect(again.telegram.calls.filter((call) => call.method !== "getWebhookInfo")).toEqual([]);
      expect(again.google.calls).toEqual([]);
    } finally {
      await again.close();
    }
    expect(await snapshot([...TABLES, "notifications", "notification_settings"])).toEqual(settled);
    expect((await db.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((row) => row.name)).toEqual(ALL);
  }, 120_000);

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

  it("add the mirrors to a database where somebody wrote by hand what no form wrote yet: rows of the queue marked sent or failed, a sheet typed as an address, a group named twice or as a private chat. The file applies, keeps what can be read, and nothing of before goes out to a group or a sheet named that way", async () => {
    const db = await open();
    await applyOnly(db, ALL.slice(0, 12));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const SHEET = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd";
    /** A company with an owner and three contributions, each with its rows of the queue for the two mirrors and for 1C. */
    const company = async (name: string, telegramId: number): Promise<string> => {
      const companyId = await one("INSERT INTO companies (name) VALUES ($1) RETURNING id", [name]);
      await db.query("INSERT INTO company_settings (company_id, app_name) VALUES ($1, 'Logistics')", [companyId]);
      await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
      const ownerId = await one("INSERT INTO users (telegram_id) VALUES ($1) RETURNING id", [telegramId]);
      await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Owner', 'owner')", [companyId, ownerId]);
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('safar.user_id', $1, true)", [ownerId]);
        await client.query("CREATE TEMP TABLE old_documents ON COMMIT DROP AS SELECT gen_random_uuid() AS id, n FROM generate_series(1, 3) AS n");
        await client.query("INSERT INTO documents (id, company_id, kind, doc_date, created_at, created_by) SELECT id, $1, 'owner_contribution', '2026-10-01', '2026-10-01T05:00:00Z'::timestamptz + n * interval '1 minute', $2 FROM old_documents ORDER BY n", [companyId, ownerId]);
        await client.query(
          "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) SELECT $1, d.id, a.account, 'USD', a.sign * (1000 + d.n), 1, a.sign * (1000 + d.n) FROM old_documents d CROSS JOIN (VALUES ('cash', 1), ('owner_equity', -1)) AS a (account, sign) ORDER BY d.n, a.sign DESC",
          [companyId],
        );
        await client.query(
          "INSERT INTO outbox_messages (company_id, channel, event, document_id, next_try_at, created_at, created_by) SELECT $1, c.channel, 'created', d.id, '2026-10-01T05:00:00Z', '2026-10-01T05:00:00Z'::timestamptz + d.n * interval '1 minute', $2 FROM old_documents d CROSS JOIN (VALUES ('telegram'), ('sheets'), ('onec')) AS c (channel) ORDER BY d.n, c.channel",
          [companyId, ownerId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      return companyId;
    };
    const [first, second, third, untouched] = [await company("First", 6001), await company("Second", 6002), await company("Third", 6003), await company("Untouched", 6004)];
    // What a person with psql and good intentions left behind, before there was a form or a worker.
    await db.query("UPDATE company_settings SET telegram_group_id = -1001234567890, google_sheet_id = $2 WHERE company_id = $1", [first, `https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=0`]);
    await db.query("UPDATE company_settings SET telegram_group_id = -1001234567890, google_sheet_id = 'таблица владельца' WHERE company_id = $1", [second]);
    await db.query("UPDATE company_settings SET telegram_group_id = 123456789, google_sheet_id = $2 WHERE company_id = $1", [third, SHEET]);
    const marked = async (companyId: string, channel: string, status: string, ref: string | null) =>
      one("UPDATE outbox_messages SET status = $3, external_ref = $4 WHERE id = (SELECT min(id) FROM outbox_messages WHERE company_id = $1 AND channel = $2) RETURNING id", [companyId, channel, status, ref]);
    const [sentRow, failedRow] = [await marked(untouched, "telegram", "sent", "17"), await marked(untouched, "sheets", "failed", null)];

    expect(await migrate(db)).toEqual(ALL.slice(12));

    const settings = (await db.query<{ company_id: string; telegram_group_id: string | null; google_sheet_id: string | null; forum: boolean }>("SELECT company_id, telegram_group_id::text AS telegram_group_id, google_sheet_id, telegram_group_is_forum AS forum FROM company_settings ORDER BY company_id")).rows;
    expect(settings).toEqual([
      // The id out of the address; the group stays with the company that had it first.
      { company_id: first, telegram_group_id: "-1001234567890", google_sheet_id: SHEET, forum: false },
      { company_id: second, telegram_group_id: null, google_sheet_id: null, forum: false },
      // A private chat is no group.
      { company_id: third, telegram_group_id: null, google_sheet_id: SHEET, forum: false },
      { company_id: untouched, telegram_group_id: null, google_sheet_id: null, forum: false },
    ]);
    // The repairs are in the history of each company, as every change of the settings is.
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'company_settings' AND before IS NOT NULL AND company_id = ANY($1::bigint[])", [[first, second, third]])).rows[0]!.n).toBeGreaterThanOrEqual(3);

    const queue = async (companyId: string) =>
      (await db.query<{ channel: string; status: string; last_error: string | null; n: number }>("SELECT channel, status, last_error, count(*)::int AS n FROM outbox_messages WHERE company_id = $1 GROUP BY 1, 2, 3 ORDER BY 1, 2", [companyId])).rows;
    // A channel that is named from the first turn of the worker on has nothing of before left to send.
    expect(await queue(first)).toEqual([
      { channel: "onec", status: "pending", last_error: null, n: 3 },
      { channel: "sheets", status: "skipped", last_error: "before_configured", n: 3 },
      { channel: "telegram", status: "skipped", last_error: "before_configured", n: 3 },
    ]);
    expect(await queue(third)).toEqual([
      { channel: "onec", status: "pending", last_error: null, n: 3 },
      { channel: "sheets", status: "skipped", last_error: "before_configured", n: 3 },
      { channel: "telegram", status: "pending", last_error: null, n: 3 },
    ]);
    // A channel that is not named keeps its rows as they were: the worker skips them when their turn comes.
    expect(await queue(second)).toEqual([
      { channel: "onec", status: "pending", last_error: null, n: 3 },
      { channel: "sheets", status: "pending", last_error: null, n: 3 },
      { channel: "telegram", status: "pending", last_error: null, n: 3 },
    ]);
    // The rows marked by hand satisfy the new rules: sent has a moment (the one it was written at), failed a reason.
    const rows = (await db.query<{ id: string; status: string; sent: string | null; last_error: string | null; external_ref: string | null }>("SELECT id, status, to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS sent, last_error, external_ref FROM outbox_messages WHERE id = ANY($1::bigint[]) ORDER BY id", [[sentRow, failedRow]])).rows;
    expect(rows.find((row) => row.id === sentRow)).toEqual({ id: sentRow, status: "sent", sent: "2026-10-01 05:01", last_error: null, external_ref: "17" });
    expect(rows.find((row) => row.id === failedRow)).toEqual({ id: failedRow, status: "failed", sent: null, last_error: "unknown", external_ref: null });

    // And the server of today, started on it, sends nothing of before to the group and the sheet that were named by hand.
    const app = await startTestApp({ databaseUrl: database!.url });
    try {
      app.setNow(new Date("2026-11-24T07:00:00Z"));
      app.telegram.addGroup(-1001234567890);
      app.google.newSheet(SHEET);
      expect(await app.outbox.tick()).toMatchObject({ sent: 0, failed: 0, retried: 0 });
      expect(app.telegram.sent).toEqual([]);
      expect(app.google.calls.filter((call) => call.what === "append")).toEqual([]);
      // What is written from now on goes out.
      const owner = await signInAs(app, 6001);
      expect((await postJson(app, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-11-24", currency: "USD", amountMinor: "500" }, owner)).status).toBe(201);
      expect(await app.outbox.tick()).toMatchObject({ sent: 2, failed: 0 });
      expect(app.telegram.sent).toHaveLength(1);
      expect(app.google.rows(SHEET)).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it("add the rule of the opening balances to a database that holds documents of every kind, keep every row, and from then on refuse an opening balance with a line of income, of an expense or of an exchange difference; the months that ended before the update are closed by the admin and by nobody else", async () => {
    const db = await open();
    // The production server as it stands before this migration: the first thirteen, a company that has worked.
    await applyOnly(db, ALL.slice(0, 13));
    const one = async (sql: string, params: unknown[] = []): Promise<string> => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const companyId = await one("INSERT INTO companies (name) VALUES ('Deployed') RETURNING id");
    await db.query("INSERT INTO company_settings (company_id, app_name, closed_through, payment_due_days) VALUES ($1, 'Logistics', '2026-09-30', 30)", [companyId]);
    await db.query("INSERT INTO company_currencies (company_id, currency_code) SELECT $1, code FROM currencies", [companyId]);
    await db.query("SELECT seed_company_defaults($1)", [companyId]);
    const [adminId, ownerId, driverUserId] = [await one("INSERT INTO users (telegram_id) VALUES (7001) RETURNING id"), await one("INSERT INTO users (telegram_id) VALUES (7002) RETURNING id"), await one("INSERT INTO users (telegram_id) VALUES (7003) RETURNING id")];
    await db.query("INSERT INTO memberships (company_id, user_id, name, role) VALUES ($1, $2, 'Admin', 'admin'), ($1, $3, 'Owner', 'owner'), ($1, $4, 'Sardor', 'driver')", [companyId, adminId, ownerId, driverUserId]);
    const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 123 BC', 'tent') RETURNING id", [companyId]);
    const driverId = await one("INSERT INTO drivers (company_id, name, default_salary_minor, user_id) VALUES ($1, 'Sardor', 30000, $2) RETURNING id", [companyId, driverUserId]);
    await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-10-01', 12500, 'manual'), ($1, 'UZS', '2026-11-24', 12800, 'manual'), ($1, 'RUB', '2026-10-01', 95, 'manual')", [companyId]);
    const food = Number(await one("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Питание'", [companyId]));
    const clientId = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Старый клиент') RETURNING id", [companyId]);
    const [fromCity, toCity] = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [companyId]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [companyId])];
    const incomeType = Number(await one("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [companyId]));
    const sent = async (response: Response, status: number) => {
      expect(response.status, JSON.stringify(await response.clone().json())).toBe(status);
      return response.json();
    };

    // What the deployed server wrote before the update, through its own forms: an opening balance of the desk (the
    // one kind of opening balance it knew) and its cancellation, money of the owner, a trip with a load and a payment
    // of it in another currency (an exchange difference and a revaluation of the debt), an advance confirmed, an
    // expense and an exchange of the driver, the trip closed and confirmed (a salary, a revaluation of the wallet).
    const openingId = randomUUID();
    const deployed = await startTestApp({ databaseUrl: database!.url });
    try {
      deployed.setNow(new Date("2026-11-24T07:00:00Z"));
      const [admin, owner, driver] = [await signInAs(deployed, 7001), await signInAs(deployed, 7002), await signInAs(deployed, 7003)];
      await sent(await postJson(deployed, "/api/cash/opening", { id: openingId, docDate: "2026-10-01", currency: "UZS", amountMinor: "2500000000" }, owner), 201);
      const wrong = randomUUID();
      await sent(await postJson(deployed, "/api/cash/opening", { id: wrong, docDate: "2026-10-01", currency: "RUB", amountMinor: "950000" }, owner), 201);
      await sent(await postJson(deployed, `/api/cash/documents/${wrong}/cancel`, undefined, owner), 200);
      await sent(await postJson(deployed, "/api/cash/contributions", { id: randomUUID(), docDate: "2026-10-05", currency: "USD", amountMinor: "500000" }, owner), 201);
      const tripId = (await sent(await postJson(deployed, "/api/trips", { truckId: Number(truckId), driverId: Number(driverId), number: 61 }, owner), 201)).trip.id;
      await sent(await postJson(deployed, `/api/trips/${tripId}/start`, { startedOn: "2026-10-10", odometerStartKm: 412000 }, owner), 200);
      await sent(await postJson(deployed, `/api/trips/${tripId}/loads`, { id: randomUUID(), documentId: randomUUID(), clientId: Number(clientId), fromCityId: Number(fromCity), toCityId: Number(toCity), loadDate: "2026-10-12", currency: "UZS", amountMinor: "2500000000" }, owner), 201);
      await sent(await postJson(deployed, "/api/payments", { id: randomUUID(), documentId: randomUUID(), clientId: Number(clientId), incomeTypeId: incomeType, docDate: "2026-11-24", receivedCurrency: "USD", receivedAmountMinor: "100000", settledCurrency: "UZS", settledAmountMinor: "1280000000" }, owner), 201);
      const advance = { id: randomUUID(), documentId: randomUUID(), driverId: Number(driverId), tripId, docDate: "2026-10-15", currency: "UZS", amountMinor: "1250000000" };
      await sent(await postJson(deployed, "/api/advances", advance, owner), 201);
      await sent(await postJson(deployed, `/api/me/advances/${advance.id}/confirm`, { documentId: randomUUID(), issueDocumentId: advance.documentId }, driver), 201);
      await sent(await postJson(deployed, "/api/me/expenses", { id: randomUUID(), documentId: randomUUID(), categoryId: food, docDate: "2026-11-20", currency: "UZS", amountMinor: "25000000" }, driver), 201);
      await sent(await postJson(deployed, "/api/me/exchanges", { id: randomUUID(), documentId: randomUUID(), docDate: "2026-11-20", fromCurrency: "UZS", fromAmountMinor: "125000000", toCurrency: "RUB", toAmountMinor: "9000" }, driver), 201);
      await sent(await postJson(deployed, "/api/me/trip/close", { odometerEndKm: 413500 }, driver), 200);
      await sent(await postJson(deployed, `/api/trips/${tripId}/confirm`, { salaryDocumentId: randomUUID(), revaluationDocumentId: randomUUID(), salaryMinor: "30000" }, owner), 200);
      void admin;
    } finally {
      await deployed.close();
    }
    // And a debt of the day the books began, as the tables have taken it since the trips came: a load with no trip
    // and its document against the capital of the owner.
    const [debtId, debtDocumentId] = [randomUUID(), randomUUID()];
    const old = await db.connect();
    try {
      await old.query("BEGIN");
      await old.query("INSERT INTO loads (id, company_id, kind, client_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind) VALUES ($1, $2, 'opening', $3, '2026-10-01', 50000, 'USD', $4, 'opening_balance')", [debtId, companyId, clientId, debtDocumentId]);
      await old.query("INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, $2, 'opening_balance', '2026-10-01')", [debtDocumentId, companyId]);
      await old.query("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, client_id, load_id) VALUES ($1, $2, 'client_receivable', 'USD', 50000, 1, 50000, $3, $4)", [companyId, debtDocumentId, clientId, debtId]);
      await old.query("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) VALUES ($1, $2, 'owner_equity', 'USD', -50000, 1, -50000)", [companyId, debtDocumentId]);
      await old.query("COMMIT");
    } catch (error) {
      await old.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      old.release();
    }

    const TABLES = ["companies", "company_settings", "company_currencies", "users", "memberships", "trucks", "drivers", "clients", "cities", "expense_categories", "rates", "audit_log", "documents", "entry_lines", "expenses", "exchanges", "payments", "payment_allocations", "outbox_messages", "trips", "loads", "advances", "notifications"];
    const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, (await db.query(`SELECT * FROM ${table} ORDER BY 1, 2`)).rows] as const)));
    const before = await snapshot();
    const kinds = (await db.query<{ kind: string }>("SELECT DISTINCT kind FROM documents ORDER BY 1")).rows.map((row) => row.kind);
    expect(kinds).toEqual(["advance_confirm", "advance_issue", "client_payment", "driver_expense", "exchange", "load_accrual", "opening_balance", "owner_contribution", "revaluation", "reversal", "salary_accrual"]);
    const names = async (sql: string): Promise<string[]> => (await db.query<{ name: string }>(sql)).rows.map((row) => row.name);
    const SCHEMA = [
      "SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname",
      "SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname",
      "SELECT conrelid::regclass::text || '.' || conname AS name FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1",
      "SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1",
    ];
    const schemaBefore = await Promise.all(SCHEMA.map(names));

    const startedAt = Date.now();
    expect(await migrate(db)).toEqual(["0014_opening_balances.sql", "0015_round_trips.sql", "0016_payment_requests.sql", "0017_suppliers.sql", "0018_diesel_sales.sql", "0019_cash_desks.sql", "0020_advance_claims.sql", "0021_desk_not_below_zero.sql", "0022_money_requests.sql", "0023_points_and_marks.sql", "0024_category_countries.sql", "0025_coupons.sql", "0026_more_notifications.sql", "0027_settlements.sql", "0028_switch_role.sql", "0029_owner_home.sql", "0030_trip_build.sql", "0031_document_note.sql", "0032_tank.sql", "0033_truck_papers.sql", "0034_driver_links.sql"]);

    // Not a row has changed but for the two new columns of the settings (the moment of this update, for the company
    // that was there; and 0015: the company that was there works in rounds, with nothing written to the audit), and
    // not a table, an index, a constraint or a trigger was added or taken away.
    const after = await snapshot();
    const since: Date = after.company_settings![0]!.auto_close_since;
    expect(since.getTime()).toBeGreaterThanOrEqual(startedAt - 60_000);
    expect(since.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(after.company_settings!.map((row) => row.round_trips)).toEqual([true]);
    for (const row of after.company_settings!) {
      delete row.auto_close_since;
      delete row.round_trips;
    }
    // (What 0016 and later add is looked at by their own tests.)
    for (const [table, columns] of Object.entries(COLUMNS_OF_0013)) if (table !== "company_settings" && table !== "outbox_messages") for (const row of after[table] ?? []) for (const column of columns) delete row[column];
    expect(after).toEqual(before);
    const schemaAfter = await Promise.all(SCHEMA.map(async (sql) => (await names(sql)).filter((name) => !LATER.test(name) && !LATER.test(name.replace(/^[a-z_]+\./, "")))));
    expect(schemaAfter.slice(0, 3)).toEqual(schemaBefore.slice(0, 3));
    expect(schemaAfter[3]!.filter((name) => !schemaBefore[3]!.includes(name))).toEqual(["company_settings.auto_close_since", "company_settings.round_trips"]);
    expect(schemaBefore[3]!.filter((name) => !schemaAfter[3]!.includes(name))).toEqual([]);
    expect(await migrate(db)).toEqual([]);
    expect((await db.query("SELECT auto_close_since FROM company_settings WHERE company_id = $1", [companyId])).rows).toEqual([{ auto_close_since: since }]);
    // A company made after the update has never lived without the closing: no such moment.
    const later = await createCompany(db, { name: "Made after the update" });
    expect((await db.query("SELECT auto_close_since, round_trips FROM company_settings WHERE company_id = $1", [later.id])).rows).toEqual([{ auto_close_since: null, round_trips: false }]);

    // The rule, tried from underneath the server. An opening balance takes the desk, a wallet and a debt against the
    // capital of the owner...
    const attempt = async (account: string, extra: Record<string, unknown> = {}, kind = "opening_balance"): Promise<string> => {
      const client = await db.connect();
      const id = randomUUID();
      try {
        await client.query("BEGIN");
        await client.query("INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, $2, $3, '2026-11-24')", [id, companyId, kind]);
        const columns = Object.keys(extra);
        await client.query(
          `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor${columns.map((name) => `, ${name}`).join("")}) VALUES ($1, $2, $3, 'USD', 1000, 1, 1000${columns.map((_name, index) => `, $${index + 4}`).join("")})`,
          [companyId, id, account, ...Object.values(extra)],
        );
        await client.query("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) VALUES ($1, $2, 'owner_equity', 'USD', -1000, 1, -1000)", [companyId, id]);
        await client.query("COMMIT");
        return "accepted";
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        return (error as { constraint?: string }).constraint ?? String(error);
      } finally {
        client.release();
      }
    };
    expect(await attempt("cash")).toBe("accepted");
    expect(await attempt("driver_wallet", { driver_id: driverId })).toBe("accepted");
    // ...and nothing that would reach a profit: no income, no expense, no exchange difference, no salary, no advance.
    const tripId = await one("SELECT id FROM trips WHERE company_id = $1", [companyId]);
    expect(await attempt("income", { trip_id: tripId, truck_id: truckId })).toBe("entry_lines_opening_account_check");
    expect(await attempt("expense", { category_id: food })).toBe("entry_lines_opening_account_check");
    expect(await attempt("fx_difference")).toBe("entry_lines_opening_account_check");
    expect(await attempt("driver_payable", { driver_id: driverId })).toBe("entry_lines_opening_account_check");
    expect(await attempt("advance_pending", { driver_id: driverId })).toBe("entry_lines_opening_account_check");
    // The rule is about opening balances alone: a contribution of the owner with a line of an expense is not its business.
    expect(await attempt("fx_difference", {}, "owner_contribution")).toBe("accepted");

    // The server of today on top of it: the opening balance of before is still corrected and cancelled through the
    // journal (its reversal copies its lines), and the launch screen reads what stood before the update.
    const app = await startTestApp({ databaseUrl: database!.url });
    try {
      app.setNow(new Date("2026-11-26T07:00:00Z"));
      const admin = await signInAs(app, 7001);
      const overview = await sent(await get(app, "/api/opening", admin), 200);
      expect(overview.cash.filter((row: { documentId: string }) => row.documentId === openingId)).toMatchObject([{ currency: "UZS", amountMinor: "2500000000", usdMinor: "200000", docDate: "2026-10-01" }]);
      expect(overview.debts.filter((row: { id: string }) => row.id === debtId)).toMatchObject([{ currency: "USD", amountMinor: "50000", loadDate: "2026-10-01", inUse: false }]);
      await sent(await postJson(app, `/api/opening/debts/${debtId}/cancel`, undefined, admin), 200);
      expect((await db.query("SELECT d.hidden_at IS NOT NULL AS hidden FROM documents d WHERE d.id = $1", [debtDocumentId])).rows).toEqual([{ hidden: true }]);
      expect((await db.query("SELECT sum(usd_minor)::text AS total FROM entry_lines WHERE company_id = $1", [companyId])).rows).toEqual([{ total: "0" }]);

      // THE MONTHS THAT ENDED BEFORE THE UPDATE. The company has lived through October and November (September was
      // closed by hand in the settings). The clock of this test is not the clock of the wall, so the moment of the
      // update is put where the test is: the 2nd of December.
      await db.query("UPDATE company_settings SET auto_close_since = '2026-12-02T05:00:00Z' WHERE company_id = $1", [companyId]);
      await db.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) SELECT $1, code, day::date, rate, 'manual' FROM (VALUES ('UZS', 12900), ('RUB', 97)) AS r (code, rate), (VALUES ('2026-10-31'), ('2026-11-30'), ('2026-12-31')) AS d (day)", [companyId]);
      const closedThrough = async () => (await db.query<{ day: string }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS day FROM company_settings WHERE company_id = $1", [companyId])).rows[0]!.day;
      const turn = async () => (await app.monthEnd.tick()).find((result) => result.companyId === String(companyId))!.outcomes;
      app.setNow(new Date("2026-12-02T05:00:20Z"));
      // The first turn of the timer after the update, and every one after it: nothing is closed. Without the column
      // both months were closed here, twenty seconds after the start, for good.
      expect(await turn()).toEqual([{ status: "waits_for_admin", day: "2026-10-31" }]);
      expect(await turn()).toEqual([{ status: "waits_for_admin", day: "2026-10-31" }]);
      expect(await closedThrough()).toBe("2026-09-30");
      expect((await sent(await get(app, "/api/month-end", admin), 200)).next).toMatchObject({ day: "2026-10-31", due: true, canRun: true, waitsFor: "admin" });
      // So what came with the update can still be dated where it belongs: the wallet a driver held on the launch day.
      await sent(await postJson(app, "/api/opening/wallets", { id: randomUUID(), docDate: "2026-10-01", driverId: Number(driverId), currency: "RUB", amountMinor: "950000" }, admin), 201);
      // The admin closes October; November had ended before the update as well and is his too.
      expect((await sent(await postJson(app, "/api/month-end/run", { day: "2026-10-31" }, admin), 200)).outcome).toMatchObject({ status: "closed", day: "2026-10-31" });
      expect(await turn()).toEqual([{ status: "waits_for_admin", day: "2026-11-30" }]);
      expect((await sent(await postJson(app, "/api/month-end/run", { day: "2026-11-30" }, admin), 200)).outcome).toMatchObject({ status: "closed", day: "2026-11-30" });
      // December ends after the update: the server closes it by itself, once its last day is over in Tashkent.
      expect(await turn()).toEqual([{ status: "not_due", day: "2026-12-31" }]);
      app.setNow(new Date("2026-12-31T18:59:59Z"));
      expect(await turn()).toEqual([{ status: "not_due", day: "2026-12-31" }]);
      app.setNow(new Date("2026-12-31T19:00:00Z"));
      expect(await turn()).toMatchObject([{ status: "closed", day: "2026-12-31" }, { status: "not_due", day: "2027-01-31" }]);
      expect(await closedThrough()).toBe("2026-12-31");
    } finally {
      await app.close();
    }
  });
});
