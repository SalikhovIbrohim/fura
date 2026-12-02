import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCEPTED, CHECK, FOREIGN_KEY, NOT_NULL, UNIQUE, attempt, insertDocument, insertLine, insertReversal, insertTrip, insertTripInTransit, rejected, uuid, type Refused } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself refuses about expenses paid from a wallet, their fuel details and exchanges, whatever the
 * code above it does. Every test here goes past the server and writes SQL straight into the tables, the way a bug in
 * a later ticket would. Two companies: whatever the first may not do with its own rows, it may not do with the rows
 * of the second either.
 */
describe("the database of driver expenses and exchanges", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let first: number;
  let second: number;
  let owner: number;
  let driverA: number;
  let driverB: number;
  /** A trip of driver A and a trip of driver B, both on the road, each on a truck of its own. */
  let tripA: { id: number; truck: number };
  let tripB: { id: number; truck: number };
  /** The second company: a driver, a trip of his, a member, and its fuel category. */
  let other: { driver: number; trip: number; truck: number; user: number; diesel: number };
  let diesel: number;
  let food: number;

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const one = async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row> => (await pool.query<Row>(sql, params)).rows[0]!;
  const refusal = (code: string, constraint: string): Refused => ({ code, constraint });
  type Db = pg.Pool | pg.PoolClient;

  /** In a transaction of its own, committed. */
  const committed = async <Result>(work: (client: pg.PoolClient) => Promise<Result>): Promise<Result> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  type ExpenseSpec = {
    companyId?: number;
    kind?: string;
    paidFrom?: string;
    driverId?: number | null;
    /** The driver of the wallet line, when the test wants another one than the expense names. */
    scope?: string;
    tripId?: number | null;
    truckId?: number | null;
    categoryId?: number;
    amount?: number;
  };

  /** The document of an expense, written straight into the journal: Dr expense / Cr the wallet of the driver, or the cash desk. */
  const expenseDocument = async (db: Db, id: string, spec: ExpenseSpec = {}): Promise<void> => {
    const companyId = spec.companyId ?? first;
    const [kind, amount, categoryId] = [spec.kind ?? "driver_expense", spec.amount ?? 1000, spec.categoryId ?? food];
    const driverId = spec.driverId === undefined ? driverA : spec.driverId;
    const place = { trip_id: spec.tripId ?? null, truck_id: spec.truckId ?? null };
    await insertDocument(db, companyId, id, kind, "2026-11-20", place.trip_id === null ? (place.truck_id === null ? {} : { truck_id: place.truck_id }) : place);
    await insertLine(db, companyId, id, "expense", "USD", amount, 1, amount, { ...place, category_id: categoryId, driver_id: kind === "driver_expense" ? driverId : null });
    if (kind === "driver_expense") await insertLine(db, companyId, id, "driver_wallet", "USD", -amount, 1, -amount, { driver_id: driverId ?? driverA });
    else await insertLine(db, companyId, id, "cash", "USD", -amount, 1, -amount);
  };

  const EXPENSE = `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, trip_id, truck_id, amount_minor, currency_code)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'USD')`;
  const expenseRow = (db: Db, id: string, documentId: string, spec: ExpenseSpec = {}) => {
    const tripId = spec.tripId ?? null;
    const truckId = spec.truckId ?? null;
    return db.query(EXPENSE, [
      id,
      spec.companyId ?? first,
      documentId,
      spec.kind ?? "driver_expense",
      spec.categoryId ?? food,
      spec.paidFrom ?? ((spec.kind ?? "driver_expense") === "driver_expense" ? "wallet" : "cash"),
      spec.driverId === undefined ? ((spec.kind ?? "driver_expense") === "driver_expense" ? driverA : null) : spec.driverId,
      spec.scope ?? (tripId !== null ? "trip" : truckId !== null ? "truck" : "company"),
      tripId,
      truckId,
      spec.amount ?? 1000,
    ]);
  };

  /** An expense with its document, written straight into the tables and committed: paid from the wallet of driver A, of the company, unless said. */
  const expense = (spec: ExpenseSpec = {}): Promise<{ id: string; documentId: string }> =>
    committed(async (client) => {
      const [id, documentId] = [uuid(), uuid()];
      await expenseDocument(client, documentId, spec);
      await expenseRow(client, id, documentId, spec);
      return { id, documentId };
    });

  /** What the database answers to an expense row whose document is written with it. `document` is what the document says when it is to say something else than the row. */
  const tryExpense = (spec: ExpenseSpec = {}, document: ExpenseSpec = spec) =>
    attempt(pool, async (client) => {
      const documentId = uuid();
      await expenseDocument(client, documentId, document);
      await expenseRow(client, uuid(), documentId, spec);
    });

  const FUEL = "INSERT INTO fuel_details (expense_id, company_id, liters_milli, odometer_km) VALUES ($1, $2, $3, $4)";

  type ExchangeSpec = { companyId?: number; driverId?: number; tripId?: number | null; truckId?: number | null; from?: string; to?: string; fromAmount?: number; toAmount?: number; kind?: string };

  /** The document of an exchange, written straight into the journal: 100.00 dollars for 9 000.00 roubles at 95, the difference on the trip. */
  const exchangeDocument = async (db: Db, id: string, spec: ExchangeSpec = {}): Promise<void> => {
    const [companyId, driverId] = [spec.companyId ?? first, spec.driverId ?? driverA];
    const place = spec.tripId == null ? {} : { trip_id: spec.tripId, truck_id: spec.truckId };
    await insertDocument(db, companyId, id, spec.kind ?? "exchange", "2026-11-20", place);
    await insertLine(db, companyId, id, "driver_wallet", "RUB", 900000, 95, 9474, { driver_id: driverId });
    await insertLine(db, companyId, id, "driver_wallet", "USD", -10000, 1, -10000, { driver_id: driverId });
    await insertLine(db, companyId, id, "fx_difference", "USD", 526, 1, 526, place);
  };

  const EXCHANGE = "INSERT INTO exchanges (id, company_id, document_id, driver_id, trip_id, from_currency, from_amount_minor, to_currency, to_amount_minor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)";
  const exchangeRow = (db: Db, id: string, documentId: string, spec: ExchangeSpec = {}) =>
    db.query(EXCHANGE, [id, spec.companyId ?? first, documentId, spec.driverId ?? driverA, spec.tripId ?? null, spec.from ?? "USD", spec.fromAmount ?? 10000, spec.to ?? "RUB", spec.toAmount ?? 900000]);

  const exchange = (spec: ExchangeSpec = {}): Promise<{ id: string; documentId: string }> =>
    committed(async (client) => {
      const [id, documentId] = [uuid(), uuid()];
      await exchangeDocument(client, documentId, spec);
      await exchangeRow(client, id, documentId, spec);
      return { id, documentId };
    });

  /** What the database answers to an exchange row whose document is written with it. */
  const tryExchange = (spec: ExchangeSpec = {}, document: ExchangeSpec = spec) =>
    attempt(pool, async (client) => {
      const documentId = uuid();
      await exchangeDocument(client, documentId, document);
      await exchangeRow(client, uuid(), documentId, spec);
    });

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl, max: 20 });
    first = (await app.admin.createCompany("First")).id;
    second = (await app.admin.createCompany("Second")).id;
    owner = (await app.admin.addMember(first, 93001, "Владелец", "owner")).userId;
    const driver = (companyId: number, name: string) => idOf("INSERT INTO drivers (company_id, name) VALUES ($1, $2) RETURNING id", [companyId, name]);
    const truck = (companyId: number, plate: string) => idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [companyId, plate]);
    const category = (companyId: number, name: string) => idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = $2", [companyId, name]);
    [driverA, driverB] = [await driver(first, "A"), await driver(first, "B")];
    const [truckA, truckB, truckC] = [await truck(first, "95 A 001 AA"), await truck(first, "95 A 002 AA"), await truck(second, "95 B 001 BB")];
    tripA = { id: await insertTripInTransit(pool, first, truckA, driverA), truck: truckA };
    tripB = { id: await insertTripInTransit(pool, first, truckB, driverB), truck: truckB };
    const otherDriver = await driver(second, "C");
    other = {
      driver: otherDriver,
      trip: await insertTripInTransit(pool, second, truckC, otherDriver),
      truck: truckC,
      user: (await app.admin.addMember(second, 93002, "Чужой", "owner")).userId,
      diesel: await category(second, "Дизель"),
    };
    [diesel, food] = [await category(first, "Дизель"), await category(first, "Питание")];
    for (const companyId of [first, second]) await pool.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'RUB', '2026-11-01', 95, 'manual')", [companyId]);
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("an expense paid from a wallet", () => {
    it("is accepted as the server writes it: of the company, of a truck, and of a trip of its own driver", async () => {
      expect(await tryExpense()).toEqual(ACCEPTED);
      expect(await tryExpense({ truckId: tripA.truck })).toEqual(ACCEPTED);
      expect(await tryExpense({ tripId: tripA.id, truckId: tripA.truck })).toEqual(ACCEPTED);
      expect(await tryExpense({ driverId: driverB, tripId: tripB.id, truckId: tripB.truck })).toEqual(ACCEPTED);
    });

    it("names its driver: a wallet without a driver is refused, and so is a driver on an expense of the cash desk", async () => {
      // The row says "wallet" and names nobody; its document is one the journal takes (of a driver), so only the row is at fault.
      expect(await tryExpense({ driverId: null }, {})).toEqual(refusal(CHECK, "expenses_driver_check"));
      expect(await tryExpense({ kind: "cash_expense", driverId: driverA }, { kind: "cash_expense" })).toEqual(refusal(CHECK, "expenses_driver_check"));
      // "Paid from the wallet" and the kind of the document say one thing.
      expect(await tryExpense({ kind: "cash_expense", paidFrom: "wallet", driverId: driverA }, { kind: "cash_expense" })).toEqual(refusal(CHECK, "expenses_paid_from_kind_check"));
      expect(await tryExpense({ paidFrom: "cash", driverId: null }, {})).toEqual(refusal(CHECK, "expenses_paid_from_kind_check"));
      // The row says a driver's expense, the document is one of the cash desk: the pointer finds no document of that kind.
      expect(await tryExpense({}, { kind: "cash_expense" })).toEqual(refusal(FOREIGN_KEY, "expenses_document_fkey"));
    });

    it("is not put on a trip of another driver, nor on a trip, a truck or a driver of another company", async () => {
      // Driver A, the trip of driver B. The document is about the trip of B as well, and the journal has nothing against it.
      expect(await tryExpense({ driverId: driverA, tripId: tripB.id, truckId: tripB.truck })).toEqual(refusal(FOREIGN_KEY, "expenses_trip_driver_fkey"));
      // The trip of the other company: the row names it, the document cannot (the journal refuses that first), so it names none.
      expect(await tryExpense({ tripId: other.trip, truckId: other.truck }, {})).toMatchObject({ code: FOREIGN_KEY });
      expect(await tryExpense({ driverId: other.driver }, {})).toEqual(refusal(FOREIGN_KEY, "expenses_driver_fkey"));
      expect(await tryExpense({ truckId: other.truck }, {})).toEqual(refusal(FOREIGN_KEY, "expenses_truck_fkey"));
      expect(await tryExpense({ companyId: second, driverId: other.driver, categoryId: other.diesel }, { companyId: second, driverId: other.driver, categoryId: other.diesel })).toEqual(ACCEPTED);
      expect(await tryExpense({ companyId: second, driverId: driverA, categoryId: other.diesel }, { companyId: second, driverId: other.driver, categoryId: other.diesel })).toEqual(refusal(FOREIGN_KEY, "expenses_driver_fkey"));
    });

    it("the lines of the journal are held to the same: an expense line names a driver of its company, and a wallet line a driver", async () => {
      expect(await attempt(pool, (client) => expenseDocument(client, uuid(), { driverId: other.driver }))).toEqual(refusal(FOREIGN_KEY, "entry_lines_driver_fkey"));
      expect(
        await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "driver_expense");
          await insertLine(client, first, id, "expense", "USD", 1000, 1, 1000, { category_id: food, driver_id: driverA });
          await insertLine(client, first, id, "driver_wallet", "USD", -1000, 1, -1000);
        }),
      ).toEqual(refusal(CHECK, "entry_lines_dimensions_check"));
    });

    it("stays paid by who paid it: a correction changes neither the wallet into the cash desk, nor the driver, nor the company", async () => {
      const paid = await expense({ tripId: tripA.id, truckId: tripA.truck });
      expect(await rejected(pool, "UPDATE expenses SET driver_id = $2 WHERE id = $1", [paid.id, driverB])).toEqual(refusal(CHECK, "expenses_driver_fixed"));
      expect(await rejected(pool, "UPDATE expenses SET driver_id = NULL, paid_from = 'cash', doc_kind = 'cash_expense' WHERE id = $1", [paid.id])).toEqual(refusal(CHECK, "expenses_paid_from_fixed"));
      expect(await rejected(pool, "UPDATE expenses SET paid_from = 'cash' WHERE id = $1", [paid.id])).toEqual(refusal(CHECK, "expenses_paid_from_fixed"));
      expect(await rejected(pool, "UPDATE expenses SET company_id = $2 WHERE id = $1", [paid.id, second])).toEqual(refusal(CHECK, "expenses_company_fixed"));
      // And the other way: an expense of the cash desk does not become a driver's.
      const desk = await expense({ kind: "cash_expense" });
      expect(await rejected(pool, "UPDATE expenses SET driver_id = $2, paid_from = 'wallet', doc_kind = 'driver_expense' WHERE id = $1", [desk.id, driverA])).toEqual(refusal(CHECK, "expenses_paid_from_fixed"));
      expect(await rejected(pool, "UPDATE expenses SET driver_id = $2 WHERE id = $1", [desk.id, driverA])).toEqual(refusal(CHECK, "expenses_driver_fixed"));
      // What a correction does change is still changed: the amount, the category, the place.
      expect(await rejected(pool, "UPDATE expenses SET amount_minor = 2000, category_id = $2, scope = 'company', trip_id = NULL, truck_id = NULL WHERE id = $1", [paid.id, diesel])).toEqual(ACCEPTED);
      expect(await one("SELECT paid_from, driver_id::int AS driver_id, amount_minor::int AS amount FROM expenses WHERE id = $1", [paid.id])).toEqual({ paid_from: "wallet", driver_id: driverA, amount: 2000 });
    });

    it("moved to a trip by a correction, it is still held to the trips of its own driver", async () => {
      const paid = await expense();
      expect(await rejected(pool, "UPDATE expenses SET scope = 'trip', trip_id = $2, truck_id = $3 WHERE id = $1", [paid.id, tripB.id, tripB.truck])).toEqual(refusal(FOREIGN_KEY, "expenses_trip_driver_fkey"));
      expect(await rejected(pool, "UPDATE expenses SET scope = 'trip', trip_id = $2, truck_id = $3 WHERE id = $1", [paid.id, tripA.id, tripA.truck])).toEqual(ACCEPTED);
      // A trip that an expense of a wallet names keeps its driver.
      expect(await rejected(pool, "UPDATE trips SET driver_id = $2 WHERE id = $1", [tripA.id, driverB])).toMatchObject({ code: expect.stringMatching(/^23/) });
    });
  });

  describe("fuel details", () => {
    it("are accepted for an expense whose category asks for litres and an odometer", async () => {
      const fuel = await expense({ categoryId: diesel });
      expect(await rejected(pool, FUEL, [fuel.id, first, 45500, 184250])).toEqual(ACCEPTED);
      expect(await one("SELECT liters_milli::int AS liters, odometer_km FROM fuel_details WHERE expense_id = $1", [fuel.id])).toEqual({ liters: 45500, odometer_km: 184250 });
      // An expense of the cash desk in a fuel category may have them as well: the table is of expenses, not of wallets.
      const desk = await expense({ kind: "cash_expense", categoryId: diesel });
      expect(await rejected(pool, FUEL, [desk.id, first, 1000, 0])).toEqual(ACCEPTED);
    });

    it("are refused for an expense of a category without the fuel fields", async () => {
      const lunch = await expense({ categoryId: food });
      expect(await rejected(pool, FUEL, [lunch.id, first, 45500, 184250])).toEqual(refusal(CHECK, "fuel_details_category_check"));
      // In the transaction that writes the expense too.
      expect(
        await attempt(pool, async (client) => {
          const [id, documentId] = [uuid(), uuid()];
          await expenseDocument(client, documentId, { categoryId: food });
          await expenseRow(client, id, documentId, { categoryId: food });
          await client.query(FUEL, [id, first, 1000, 1]);
        }),
      ).toEqual(refusal(CHECK, "fuel_details_category_check"));
    });

    it("are refused for an expense of another company, and for one that does not exist", async () => {
      const theirs = await expense({ companyId: second, driverId: other.driver, categoryId: other.diesel });
      // Under the company of the row there is no such expense.
      expect(await rejected(pool, FUEL, [theirs.id, first, 45500, 184250])).toEqual(refusal(FOREIGN_KEY, "fuel_details_expense_fkey"));
      expect(await rejected(pool, FUEL, [uuid(), first, 45500, 184250])).toEqual(refusal(FOREIGN_KEY, "fuel_details_expense_fkey"));
      // Under its own company it is taken.
      expect(await rejected(pool, FUEL, [theirs.id, second, 45500, 184250])).toEqual(ACCEPTED);
      // A row does not move to another expense or company afterwards.
      const mine = await expense({ categoryId: diesel });
      expect(await rejected(pool, "UPDATE fuel_details SET expense_id = $2 WHERE expense_id = $1", [theirs.id, mine.id])).toEqual(refusal(CHECK, "fuel_details_expense_fixed"));
      expect(await rejected(pool, "UPDATE fuel_details SET company_id = $2 WHERE expense_id = $1", [theirs.id, first])).toEqual(refusal(CHECK, "fuel_details_expense_fixed"));
    });

    it("are one row per expense", async () => {
      const fuel = await expense({ categoryId: diesel });
      expect(await rejected(pool, FUEL, [fuel.id, first, 45500, 184250])).toEqual(ACCEPTED);
      expect(await rejected(pool, FUEL, [fuel.id, first, 50000, 184300])).toEqual(refusal(UNIQUE, "fuel_details_pkey"));
      expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM fuel_details WHERE expense_id = $1", [fuel.id])).n).toBe(1);
    });

    it("are litres above nothing and an odometer that is not below it, and both are there", async () => {
      const fuel = await expense({ categoryId: diesel });
      expect(await rejected(pool, FUEL, [fuel.id, first, 0, 100])).toEqual(refusal(CHECK, "fuel_details_liters_check"));
      expect(await rejected(pool, FUEL, [fuel.id, first, -5, 100])).toEqual(refusal(CHECK, "fuel_details_liters_check"));
      expect(await rejected(pool, FUEL, [fuel.id, first, 1000, -1])).toEqual(refusal(CHECK, "fuel_details_odometer_check"));
      expect(await rejected(pool, FUEL, [fuel.id, first, null, 100])).toMatchObject({ code: NOT_NULL });
      expect(await rejected(pool, FUEL, [fuel.id, first, 1000, null])).toMatchObject({ code: NOT_NULL });
      expect(await rejected(pool, "INSERT INTO fuel_details (expense_id, company_id, liters_milli, odometer_km, created_by) VALUES ($1, $2, 1000, 1, $3)", [fuel.id, first, other.user])).toEqual(refusal(FOREIGN_KEY, "fuel_details_created_by_fkey"));
      expect(await rejected(pool, FUEL, [fuel.id, first, 1000, 0])).toEqual(ACCEPTED);
    });

    it("the category is looked at when the row is written, and only then: old rows outlive the setting and the category of the expense", async () => {
      const fuel = await expense({ categoryId: diesel });
      await pool.query(FUEL, [fuel.id, first, 45500, 184250]);
      // The expense is moved to a category without the fuel fields: the row stays, as history.
      expect(await rejected(pool, "UPDATE expenses SET category_id = $2 WHERE id = $1", [fuel.id, food])).toEqual(ACCEPTED);
      expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM fuel_details WHERE expense_id = $1", [fuel.id])).n).toBe(1);
      // Its figures can still be corrected (the server does when the expense comes back to a fuel category).
      expect(await rejected(pool, "UPDATE fuel_details SET liters_milli = 46000 WHERE expense_id = $1", [fuel.id])).toEqual(ACCEPTED);
      // The admin switches the fuel fields off on the category: the rows of its expenses stay.
      const second = await expense({ categoryId: diesel });
      await pool.query(FUEL, [second.id, first, 30000, 1]);
      await pool.query("UPDATE expense_categories SET has_fuel_fields = false WHERE id = $1", [diesel]);
      expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM fuel_details WHERE expense_id = $1", [second.id])).n).toBe(1);
      // But a new row is not written while it is off.
      const third = await expense({ categoryId: diesel });
      expect(await rejected(pool, FUEL, [third.id, first, 30000, 1])).toEqual(refusal(CHECK, "fuel_details_category_check"));
      await pool.query("UPDATE expense_categories SET has_fuel_fields = true WHERE id = $1", [diesel]);
      expect(await rejected(pool, FUEL, [third.id, first, 30000, 1])).toEqual(ACCEPTED);
    });

    it("are never deleted, one by one or all at once, and every change of them is history", async () => {
      const fuel = await expense({ categoryId: diesel });
      await pool.query(FUEL, [fuel.id, first, 45500, 184250]);
      expect(await rejected(pool, "DELETE FROM fuel_details WHERE expense_id = $1", [fuel.id])).toEqual(refusal(CHECK, "fuel_details_immutable"));
      expect(await rejected(pool, "TRUNCATE fuel_details")).toEqual(refusal(CHECK, "fuel_details_immutable"));
      // Nor is the expense they hang on.
      expect(await rejected(pool, "DELETE FROM expenses WHERE id = $1", [fuel.id])).toEqual(refusal(FOREIGN_KEY, "fuel_details_expense_fkey"));
      await pool.query("UPDATE fuel_details SET odometer_km = 184300 WHERE expense_id = $1", [fuel.id]);
      const history = await pool.query("SELECT before ->> 'odometer_km' AS before, after ->> 'odometer_km' AS after FROM audit_log WHERE table_name = 'fuel_details' AND row_id = $1 ORDER BY id", [fuel.id]);
      expect(history.rows).toEqual([
        { before: null, after: "184250" },
        { before: "184250", after: "184300" },
      ]);
    });
  });

  describe("an exchange", () => {
    it("is accepted as the server writes it: with a trip of its driver, and without a trip", async () => {
      expect(await tryExchange()).toEqual(ACCEPTED);
      expect(await tryExchange({ tripId: tripA.id, truckId: tripA.truck })).toEqual(ACCEPTED);
      expect(await tryExchange({ companyId: second, driverId: other.driver, tripId: other.trip, truckId: other.truck })).toEqual(ACCEPTED);
    });

    it("is of two different currencies, both of the company, and two amounts above nothing", async () => {
      expect(await tryExchange({ from: "USD", to: "USD" })).toEqual(refusal(CHECK, "exchanges_currencies_differ_check"));
      expect(await tryExchange({ from: "RUB", to: "RUB" })).toEqual(refusal(CHECK, "exchanges_currencies_differ_check"));
      expect(await tryExchange({ fromAmount: 0 })).toEqual(refusal(CHECK, "exchanges_from_amount_check"));
      expect(await tryExchange({ toAmount: 0 })).toEqual(refusal(CHECK, "exchanges_to_amount_check"));
      expect(await tryExchange({ toAmount: -900000 })).toEqual(refusal(CHECK, "exchanges_to_amount_check"));
      expect(await tryExchange({ from: "EUR" })).toEqual(refusal(FOREIGN_KEY, "exchanges_from_currency_fkey"));
      expect(await tryExchange({ to: "EUR" })).toEqual(refusal(FOREIGN_KEY, "exchanges_to_currency_fkey"));
    });

    it("is not tied to a trip of another driver, nor to a trip or a driver of another company", async () => {
      // Driver A, the trip of driver B: the document is about that trip, and the journal has nothing against it.
      expect(await tryExchange({ driverId: driverA, tripId: tripB.id, truckId: tripB.truck })).toEqual(refusal(FOREIGN_KEY, "exchanges_trip_driver_fkey"));
      expect(await tryExchange({ tripId: other.trip }, {})).toMatchObject({ code: FOREIGN_KEY });
      expect(await tryExchange({ driverId: other.driver }, {})).toEqual(refusal(FOREIGN_KEY, "exchanges_driver_fkey"));
      expect(await tryExchange({ tripId: 999_999_999 }, {})).toMatchObject({ code: FOREIGN_KEY });
    });

    it("points at a document of its company and of the kind \"exchange\", and no two exchanges at one", async () => {
      // A document of another kind: the same lines under the name of a return to the cash desk, and an expense's own.
      expect(await tryExchange({}, { kind: "wallet_return" })).toEqual(refusal(FOREIGN_KEY, "exchanges_document_fkey"));
      const paid = await expense();
      expect(await attempt(pool, (client) => exchangeRow(client, uuid(), paid.documentId))).toEqual(refusal(FOREIGN_KEY, "exchanges_document_fkey"));
      // No document at all, and a document of another company.
      expect(await attempt(pool, (client) => exchangeRow(client, uuid(), uuid()))).toEqual(refusal(FOREIGN_KEY, "exchanges_document_fkey"));
      const theirs = await exchange({ companyId: second, driverId: other.driver });
      expect(await attempt(pool, (client) => exchangeRow(client, uuid(), theirs.documentId))).toMatchObject({ code: expect.stringMatching(/^23/) });
      // Its kind is not for the row to say otherwise.
      expect(await rejected(pool, "UPDATE exchanges SET doc_kind = 'wallet_return' WHERE id = $1", [theirs.id])).toEqual(refusal(CHECK, "exchanges_doc_kind_check"));
      // One document, one exchange.
      const mine = await exchange();
      expect(await attempt(pool, (client) => exchangeRow(client, uuid(), mine.documentId))).toEqual(refusal(UNIQUE, "exchanges_document_key"));
      expect(await attempt(pool, (client) => exchangeRow(client, mine.id, uuid()))).toEqual(refusal(UNIQUE, "exchanges_pkey"));
      // And an expense does not point at the document of an exchange.
      expect(await attempt(pool, (client) => expenseRow(client, uuid(), mine.documentId))).toEqual(refusal(FOREIGN_KEY, "expenses_document_fkey"));
    });

    it("stays the exchange of its driver, in its trip, in its company; a correction changes the day and the money", async () => {
      const made = await exchange({ tripId: tripA.id, truckId: tripA.truck });
      expect(await rejected(pool, "UPDATE exchanges SET driver_id = $2, trip_id = NULL WHERE id = $1", [made.id, driverB])).toEqual(refusal(CHECK, "exchanges_driver_fixed"));
      expect(await rejected(pool, "UPDATE exchanges SET trip_id = NULL WHERE id = $1", [made.id])).toEqual(refusal(CHECK, "exchanges_trip_fixed"));
      expect(await rejected(pool, "UPDATE exchanges SET company_id = $2 WHERE id = $1", [made.id, second])).toEqual(refusal(CHECK, "exchanges_company_fixed"));
      const free = await exchange();
      expect(await rejected(pool, "UPDATE exchanges SET trip_id = $2 WHERE id = $1", [free.id, tripA.id])).toEqual(refusal(CHECK, "exchanges_trip_fixed"));
      // The correction as the server makes it: the old document reversed and replaced, the row pointed at the new one.
      expect(
        await attempt(pool, async (client) => {
          const next = uuid();
          await insertReversal(client, first, free.documentId, uuid(), "2026-11-20");
          await exchangeDocument(client, next);
          await client.query("UPDATE documents SET replaced_by_document_id = $2 WHERE id = $1", [free.documentId, next]);
          await client.query("UPDATE exchanges SET document_id = $2, to_amount_minor = 910000 WHERE id = $1", [free.id, next]);
        }),
      ).toEqual(ACCEPTED);
      // A trip that an exchange names keeps its driver.
      expect(await rejected(pool, "UPDATE trips SET driver_id = $2 WHERE id = $1", [tripA.id, driverB])).toMatchObject({ code: expect.stringMatching(/^23/) });
      const parked = await insertTrip(pool, first, tripB.truck, driverB);
      expect(await rejected(pool, "UPDATE trips SET driver_id = $2 WHERE id = $1", [parked, driverA])).toEqual(ACCEPTED);
    });

    it("is never deleted, one by one or all at once, and every change of it is history", async () => {
      const made = await committed(async (client) => {
        await client.query("SELECT set_config('safar.user_id', $1, true)", [String(owner)]);
        const [id, documentId] = [uuid(), uuid()];
        await exchangeDocument(client, documentId);
        await exchangeRow(client, id, documentId);
        return { id, documentId };
      });
      expect(await rejected(pool, "DELETE FROM exchanges WHERE id = $1", [made.id])).toEqual(refusal(CHECK, "exchanges_immutable"));
      expect(await rejected(pool, "TRUNCATE exchanges")).toEqual(refusal(CHECK, "exchanges_immutable"));
      // Nor is it given another id: the exchange its driver recorded would be gone as surely, and its history with it.
      expect(await rejected(pool, "UPDATE exchanges SET id = $2 WHERE id = $1", [made.id, uuid()])).toEqual(refusal(CHECK, "exchanges_id_fixed"));
      expect((await pool.query("SELECT document_id FROM exchanges WHERE id = $1", [made.id])).rows).toEqual([{ document_id: made.documentId }]);
      expect((await pool.query("SELECT user_id::int AS user_id, before, after ->> 'to_amount_minor' AS got FROM audit_log WHERE table_name = 'exchanges' AND row_id = $1", [made.id])).rows).toEqual([{ user_id: owner, before: null, got: "900000" }]);
    });

    it("its document is held by the journal like any other: it balances, and the exchange difference names a trip only with its truck", async () => {
      // The exchange difference left out: 94.74 against 100.00 does not balance.
      expect(
        await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "exchange");
          await insertLine(client, first, id, "driver_wallet", "RUB", 900000, 95, 9474, { driver_id: driverA });
          await insertLine(client, first, id, "driver_wallet", "USD", -10000, 1, -10000, { driver_id: driverA });
        }),
      ).toEqual(refusal(CHECK, "documents_balance_check"));
      // The roubles valued at something that is not their amount at their rate.
      expect(
        await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "exchange");
          await insertLine(client, first, id, "driver_wallet", "RUB", 900000, 95, 10000, { driver_id: driverA });
          await insertLine(client, first, id, "driver_wallet", "USD", -10000, 1, -10000, { driver_id: driverA });
        }),
      ).toEqual(refusal(CHECK, "entry_lines_usd_check"));
      expect(
        await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "exchange");
          await insertLine(client, first, id, "driver_wallet", "RUB", 900000, 95, 9474, { driver_id: driverA });
          await insertLine(client, first, id, "driver_wallet", "USD", -10000, 1, -10000, { driver_id: driverA });
          await insertLine(client, first, id, "fx_difference", "USD", 526, 1, 526, { trip_id: tripA.id });
        }),
      ).toEqual(refusal(CHECK, "entry_lines_dimensions_check"));
      // The trip of one driver with the truck of another.
      expect(
        await attempt(pool, async (client) => {
          const id = uuid();
          await insertDocument(client, first, id, "exchange");
          await insertLine(client, first, id, "driver_wallet", "RUB", 900000, 95, 9474, { driver_id: driverA });
          await insertLine(client, first, id, "driver_wallet", "USD", -10000, 1, -10000, { driver_id: driverA });
          await insertLine(client, first, id, "fx_difference", "USD", 526, 1, 526, { trip_id: tripA.id, truck_id: tripB.truck });
        }),
      ).toEqual(refusal(FOREIGN_KEY, "entry_lines_trip_truck_fkey"));
    });
  });

  it("after every attack above, the journal and the forms are whole", async () => {
    const count = async (sql: string): Promise<number> => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`)).n;
    // Every document balances.
    expect(await count("SELECT d.id FROM documents d LEFT JOIN entry_lines l ON l.document_id = d.id GROUP BY d.id HAVING count(l.id) < 2 OR COALESCE(sum(l.usd_minor), 0) <> 0")).toBe(0);
    // Every expense paid from a wallet names a driver of its company, and a trip only of that driver.
    expect(await count("SELECT 1 FROM expenses e LEFT JOIN drivers d ON d.company_id = e.company_id AND d.id = e.driver_id WHERE e.paid_from = 'wallet' AND d.id IS NULL")).toBe(0);
    expect(await count("SELECT 1 FROM expenses e JOIN trips t ON t.id = e.trip_id WHERE e.paid_from = 'wallet' AND (t.driver_id <> e.driver_id OR t.company_id <> e.company_id)")).toBe(0);
    expect(await count("SELECT 1 FROM expenses e WHERE (e.paid_from = 'wallet') <> (e.driver_id IS NOT NULL)")).toBe(0);
    // Every exchange points at an exchange document of its company, of two currencies, in a trip of its driver.
    expect(await count("SELECT 1 FROM exchanges x LEFT JOIN documents d ON d.company_id = x.company_id AND d.id = x.document_id AND d.kind = 'exchange' WHERE d.id IS NULL")).toBe(0);
    expect(await count("SELECT 1 FROM exchanges x WHERE x.from_currency = x.to_currency")).toBe(0);
    expect(await count("SELECT 1 FROM exchanges x JOIN trips t ON t.id = x.trip_id WHERE t.driver_id <> x.driver_id OR t.company_id <> x.company_id")).toBe(0);
    // Every row of fuel details hangs on an expense of its company.
    expect(await count("SELECT 1 FROM fuel_details f LEFT JOIN expenses e ON e.company_id = f.company_id AND e.id = f.expense_id WHERE e.id IS NULL")).toBe(0);
  });
});
