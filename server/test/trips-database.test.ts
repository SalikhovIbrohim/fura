import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ACCEPTED,
  CHECK,
  FOREIGN_KEY,
  LOAD_SQL,
  NOT_NULL,
  UNIQUE,
  attempt,
  committedLoad,
  insertCities,
  insertDocument,
  insertLine,
  insertLoad,
  insertPair,
  insertReversal,
  insertTrip,
  insertTripInTransit,
  rejected,
  uuid,
  type Dimensions,
  type Refused,
} from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the database itself refuses about trips and loads, whatever the code above it does. Every test here goes past
 * the server and writes SQL straight into the tables, the way a bug in a later ticket would. Two companies: whatever
 * the first may not do with its own rows, it may not do with the rows of the second either.
 */
describe("the database of trips and loads", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let first: number;
  let second: number;
  let adminId: number;
  let outsiderId: number;
  let truckA: number;
  let truckB: number;
  let driverA: number;
  let driverB: number;
  let clientA: number;
  let clientB: number;
  let cities: [number, number];
  let categoryId: number;
  /** The second company: its truck, driver, client and cities, a trip of them and a load of that trip. */
  let other: { truck: number; driver: number; client: number; cities: [number, number]; trip: number; load: string; category: number };

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await pool.query<{ id: string }>(sql, params)).rows[0]!.id);
  const one = async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row> => (await pool.query<Row>(sql, params)).rows[0]!;
  const truck = (companyId: number, plate: string) => idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [companyId, plate]);
  const driver = (companyId: number, name: string) => idOf("INSERT INTO drivers (company_id, name) VALUES ($1, $2) RETURNING id", [companyId, name]);
  const client = (companyId: number, name: string) => idOf("INSERT INTO clients (company_id, name) VALUES ($1, $2) RETURNING id", [companyId, name]);
  /** A new trip of the first company, "created": on truck A with driver A unless said. */
  const trip = (truckId = truckA, driverId = driverA) => insertTrip(pool, first, truckId, driverId);
  /** A truck and a driver nobody else drives, for the tests that put a trip in transit. */
  let fresh = 0;
  const crew = async (): Promise<[number, number]> => [await truck(first, `90 F ${String(++fresh).padStart(3, "0")} FF`), await driver(first, `Driver ${fresh}`)];
  const start = (id: number) => rejected(pool, "UPDATE trips SET status = 'in_transit', started_on = '2026-11-20' WHERE id = $1", [id]);
  const update = (id: number, set: string, params: unknown[] = []) => rejected(pool, `UPDATE trips SET ${set} WHERE id = $1`, [id, ...params]);
  /** A foreign key refused the row: one of those named (when two pairs are wrong at once, either may speak first). */
  const foreignKey = (answer: Refused, ...names: string[]) => {
    expect(answer.code, JSON.stringify(answer)).toBe(FOREIGN_KEY);
    expect(names, JSON.stringify(answer)).toContain(answer.constraint);
  };
  const definition = async (name: string): Promise<string> => (await one<{ definition: string }>("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = $1", [name])).definition;

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    first = (await app.admin.createCompany("First")).id;
    second = (await app.admin.createCompany("Second")).id;
    adminId = (await app.admin.addMember(first, 1101, "Admin One", "admin")).userId;
    outsiderId = (await app.admin.addMember(second, 2101, "Admin Two", "admin")).userId;
    [truckA, truckB] = [await truck(first, "01 A 111 AA"), await truck(first, "01 B 222 BB")];
    [driverA, driverB] = [await driver(first, "Driver A"), await driver(first, "Driver B")];
    [clientA, clientB] = [await client(first, "Client A"), await client(first, "Client B")];
    cities = await insertCities(pool, first);
    categoryId = await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Шины'", [first]);
    const [otherTruck, otherDriver, otherClient, otherCities] = [await truck(second, "02 C 333 CC"), await driver(second, "Driver"), await client(second, "Client"), await insertCities(pool, second)];
    const otherTrip = await insertTrip(pool, second, otherTruck, otherDriver);
    other = {
      truck: otherTruck,
      driver: otherDriver,
      client: otherClient,
      cities: otherCities,
      trip: otherTrip,
      load: (await committedLoad(pool, second, { tripId: otherTrip, clientId: otherClient, cities: otherCities })).id,
      category: await idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = 'Шины'", [second]),
    };
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("a trip", () => {
    const TRIP = "INSERT INTO trips (company_id, number, truck_id, driver_id, created_by) VALUES ($1, $2, $3, $4, $5)";

    it("is of a truck and a driver of its own company", async () => {
      expect(await rejected(pool, TRIP, [first, 9001, null, driverA, null])).toMatchObject({ code: NOT_NULL });
      expect(await rejected(pool, TRIP, [first, 9001, truckA, null, null])).toMatchObject({ code: NOT_NULL });
      expect(await rejected(pool, TRIP, [first, 9001, other.truck, driverA, null])).toEqual({ code: FOREIGN_KEY, constraint: "trips_truck_fkey" });
      expect(await rejected(pool, TRIP, [first, 9001, truckA, other.driver, null])).toEqual({ code: FOREIGN_KEY, constraint: "trips_driver_fkey" });
      expect(await rejected(pool, TRIP, [first, 9001, 999_999, driverA, null])).toEqual({ code: FOREIGN_KEY, constraint: "trips_truck_fkey" });
      expect(await rejected(pool, TRIP, [first, 9001, truckA, driverA, outsiderId])).toEqual({ code: FOREIGN_KEY, constraint: "trips_created_by_fkey" });
      expect(await rejected(pool, TRIP, [first, 9001, truckA, driverA, adminId])).toEqual(ACCEPTED);
    });

    it("has a number that is its own in its company", async () => {
      expect(await rejected(pool, TRIP, [first, 9002, truckA, driverA, null])).toEqual(ACCEPTED);

      expect(await rejected(pool, TRIP, [first, 9002, truckB, driverB, null])).toEqual({ code: UNIQUE, constraint: "trips_number_key" });
      expect(await rejected(pool, TRIP, [first, 0, truckA, driverA, null])).toEqual({ code: CHECK, constraint: "trips_number_check" });
      expect(await rejected(pool, TRIP, [first, null, truckA, driverA, null])).toMatchObject({ code: NOT_NULL });
      // Another company counts its own trips.
      expect(await rejected(pool, TRIP, [second, 9002, other.truck, other.driver, null])).toEqual(ACCEPTED);
    });

    it("has a salary and an odometer that make sense", async () => {
      const id = await trip();

      expect(await update(id, "salary_minor = -1")).toEqual({ code: CHECK, constraint: "trips_salary_check" });
      expect(await update(id, "odometer_start_km = -1")).toEqual({ code: CHECK, constraint: "trips_odometer_start_check" });
      expect(await update(id, "odometer_start_km = 1000, odometer_end_km = 999")).toEqual({ code: CHECK, constraint: "trips_odometer_check" });
      expect(await update(id, "salary_minor = 0, odometer_start_km = 1000, odometer_end_km = 1000")).toEqual(ACCEPTED);
      expect(await one("SELECT salary_minor::int AS salary, status FROM trips WHERE id = $1", [id])).toEqual({ salary: 0, status: "created" });
    });

    it("is born created, whatever the INSERT says", async () => {
      const born = (status: string, extra = "", values = "") =>
        rejected(pool, `INSERT INTO trips (company_id, number, truck_id, driver_id, status${extra}) VALUES ($1, $2, $3, $4, $5${values})`, [first, 9100, truckA, driverA, status]);

      expect(await born("in_transit", ", started_on", ", '2026-11-20'")).toEqual({ code: CHECK, constraint: "trips_status_step" });
      expect(await born("closed_by_driver", ", started_on, closed_at", ", '2026-11-20', now()")).toEqual({ code: CHECK, constraint: "trips_status_step" });
      expect(await born("confirmed", ", started_on, closed_at, confirmed_at", ", '2026-11-20', now(), now()")).toEqual({ code: CHECK, constraint: "trips_status_step" });
      expect(await born("created")).toEqual(ACCEPTED);
    });

    it("goes one step forward at a time, and never back", async () => {
      const step = { code: CHECK, constraint: "trips_status_step" };
      const [truckId, driverId] = await crew();
      const id = await trip(truckId, driverId);
      const to = (status: string, extra = "") => update(id, `status = '${status}'${extra}`);

      // Created: only on its way.
      expect(await to("closed_by_driver", ", started_on = '2026-11-20', closed_at = now()")).toEqual(step);
      expect(await to("confirmed", ", started_on = '2026-11-20', closed_at = now(), confirmed_at = now()")).toEqual(step);
      expect(await to("lost", ", started_on = '2026-11-20'")).toEqual({ code: CHECK, constraint: "trips_status_check" });
      expect(await to("in_transit", ", started_on = '2026-11-20'")).toEqual(ACCEPTED);
      // In transit: not back, not over the driver's head.
      expect(await to("created", ", started_on = NULL")).toEqual(step);
      expect(await to("confirmed", ", closed_at = now(), confirmed_at = now()")).toEqual(step);
      expect(await to("closed_by_driver", ", closed_at = now()")).toEqual(ACCEPTED);
      // Closed by the driver: not back on the road.
      expect(await to("in_transit", ", closed_at = NULL")).toEqual(step);
      expect(await to("created", ", closed_at = NULL, started_on = NULL")).toEqual(step);
      expect(await to("confirmed", ", confirmed_at = now()")).toEqual(ACCEPTED);
      // Confirmed: for good.
      for (const [status, extra] of [
        ["closed_by_driver", ", confirmed_at = NULL"],
        ["in_transit", ", confirmed_at = NULL, closed_at = NULL"],
        ["created", ", confirmed_at = NULL, closed_at = NULL, started_on = NULL"],
      ] as const) {
        expect(await to(status, extra), status).toEqual(step);
      }
      expect(await one("SELECT status FROM trips WHERE id = $1", [id])).toEqual({ status: "confirmed" });
    });

    it("says with its columns what its status says", async () => {
      const [truckId, driverId] = await crew();
      const id = await trip(truckId, driverId);

      // Created: not started.
      expect(await update(id, "started_on = '2026-11-20'")).toEqual({ code: CHECK, constraint: "trips_started_check" });
      expect(await update(id, "closed_at = now()")).toEqual({ code: CHECK, constraint: "trips_closed_check" });
      expect(await update(id, "confirmed_at = now()")).toEqual({ code: CHECK, constraint: "trips_confirmed_check" });
      // In transit: started, not closed.
      expect(await update(id, "status = 'in_transit'")).toEqual({ code: CHECK, constraint: "trips_started_check" });
      expect(await start(id)).toEqual(ACCEPTED);
      expect(await update(id, "closed_at = now()")).toEqual({ code: CHECK, constraint: "trips_closed_check" });
      expect(await update(id, "closed_by = $2", [adminId])).toEqual({ code: CHECK, constraint: "trips_closed_by_check" });
      expect(await update(id, "confirmed_by = $2", [adminId])).toEqual({ code: CHECK, constraint: "trips_confirmed_by_check" });
      // Closed by the driver: the moment is there, and whoever closed it is a member of the company.
      expect(await update(id, "status = 'closed_by_driver'")).toEqual({ code: CHECK, constraint: "trips_closed_check" });
      expect(await update(id, "status = 'closed_by_driver', closed_at = now(), closed_by = $2", [outsiderId])).toEqual({ code: FOREIGN_KEY, constraint: "trips_closed_by_fkey" });
      expect(await update(id, "status = 'closed_by_driver', closed_at = now(), closed_by = $2", [adminId])).toEqual(ACCEPTED);
      expect(await update(id, "closed_at = NULL, closed_by = NULL")).toEqual({ code: CHECK, constraint: "trips_closed_check" });
      // Confirmed: the moment is there too.
      expect(await update(id, "status = 'confirmed'")).toEqual({ code: CHECK, constraint: "trips_confirmed_check" });
      expect(await update(id, "status = 'confirmed', confirmed_at = now(), confirmed_by = $2", [outsiderId])).toEqual({ code: FOREIGN_KEY, constraint: "trips_confirmed_by_fkey" });
      expect(await update(id, "status = 'confirmed', confirmed_at = now(), confirmed_by = $2", [adminId])).toEqual(ACCEPTED);
      expect(await update(id, "confirmed_at = NULL, confirmed_by = NULL")).toEqual({ code: CHECK, constraint: "trips_confirmed_check" });
    });

    it("does not move to another company", async () => {
      const id = await trip();

      expect(await update(id, "company_id = $2", [second])).toEqual({ code: CHECK, constraint: "trips_company_fixed" });
      expect(await update(id, "company_id = $2, truck_id = $3, driver_id = $4", [second, other.truck, other.driver])).toEqual({ code: CHECK, constraint: "trips_company_fixed" });
    });

    it("writes its changes into the history, with the user of the transaction", async () => {
      const connection = await pool.connect();
      let id: number;
      try {
        await connection.query("BEGIN");
        await connection.query("SELECT set_config('safar.user_id', $1, true)", [String(adminId)]);
        id = await insertTrip(connection, first, truckA, driverA, { salary_minor: 30000 });
        await connection.query("UPDATE trips SET salary_minor = 35000 WHERE id = $1", [id]);
        await connection.query("COMMIT");
      } finally {
        connection.release();
      }

      const history = await pool.query("SELECT user_id::int AS user_id, before ->> 'salary_minor' AS before, after ->> 'salary_minor' AS after FROM audit_log WHERE table_name = 'trips' AND row_id = $1 ORDER BY id", [String(id)]);
      expect(history.rows).toEqual([
        { user_id: adminId, before: null, after: "30000" },
        { user_id: adminId, before: "30000", after: "35000" },
      ]);
    });
  });

  describe("one trip in transit", () => {
    it("per truck: a second one of the same truck is refused, with whatever driver", async () => {
      const [truckId, driverId] = await crew();
      const [, anotherDriver] = await crew();
      const [one, two] = [await trip(truckId, driverId), await trip(truckId, anotherDriver)];

      expect(await start(one)).toEqual(ACCEPTED);
      expect(await start(two)).toEqual({ code: UNIQUE, constraint: "trips_truck_in_transit_key" });

      // Any number of trips of the truck wait to start, and a new one starts while the last waits for the owner (spec 6).
      expect(await rejected(pool, "UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [one])).toEqual(ACCEPTED);
      expect(await start(two)).toEqual(ACCEPTED);
    });

    it("per driver: a second one of the same driver is refused, on whatever truck", async () => {
      const [truckId, driverId] = await crew();
      const [anotherTruck] = await crew();
      const [one, two] = [await trip(truckId, driverId), await trip(anotherTruck, driverId)];

      expect(await start(one)).toEqual(ACCEPTED);
      expect(await start(two)).toEqual({ code: UNIQUE, constraint: "trips_driver_in_transit_key" });
    });

    it("a trip written as in transit by an UPDATE of its truck or driver is refused the same", async () => {
      const [truckId, driverId] = await crew();
      const [anotherTruck, anotherDriver] = await crew();
      await insertTripInTransit(pool, first, truckId, driverId);
      const waiting = await trip(anotherTruck, anotherDriver);

      // Created, it may take the busy truck; then it cannot start.
      expect(await update(waiting, "truck_id = $2", [truckId])).toEqual(ACCEPTED);
      expect(await start(waiting)).toEqual({ code: UNIQUE, constraint: "trips_truck_in_transit_key" });
      // And in one statement: the busy truck and the start together.
      expect(await update(waiting, "truck_id = $2, driver_id = $3, status = 'in_transit', started_on = '2026-11-20'", [anotherTruck, driverId])).toEqual({ code: UNIQUE, constraint: "trips_driver_in_transit_key" });
    });

    it("two starts at the same moment: one goes, the others wait and are refused", async () => {
      // Six trips of one truck, each with a driver of its own.
      const [truckId] = await crew();
      const sameTruck: number[] = [];
      for (let index = 0; index < 6; index++) sameTruck.push(await trip(truckId, (await crew())[1]));
      const byTruck = await Promise.all(sameTruck.map(start));

      expect(byTruck.filter((answer) => answer.code === "accepted")).toHaveLength(1);
      expect(byTruck.filter((answer) => answer.constraint === "trips_truck_in_transit_key")).toHaveLength(5);

      // Six trips of one driver, each on a truck of its own.
      const [, driverId] = await crew();
      const sameDriver: number[] = [];
      for (let index = 0; index < 6; index++) sameDriver.push(await trip((await crew())[0], driverId));
      const byDriver = await Promise.all(sameDriver.map(start));

      expect(byDriver.filter((answer) => answer.code === "accepted")).toHaveLength(1);
      expect(byDriver.filter((answer) => answer.constraint === "trips_driver_in_transit_key")).toHaveLength(5);
      expect(await one("SELECT count(*)::int AS n FROM trips WHERE status = 'in_transit' AND (truck_id = $1 OR driver_id = $2)", [truckId, driverId])).toEqual({ n: 2 });
    });

    it("a start that waits for another one sees it committed, not as it stood", async () => {
      const [truckId, driverId] = await crew();
      const [, anotherDriver] = await crew();
      const [one, two] = [await trip(truckId, driverId), await trip(truckId, anotherDriver)];
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-20' WHERE id = $1", [one]);
        const waiting = start(two);
        // The second start is held by the first, which has not committed.
        expect(await Promise.race([waiting, new Promise((resolve) => setTimeout(() => resolve("waiting"), 150))])).toBe("waiting");
        await holder.query("COMMIT");
        expect(await waiting).toEqual({ code: UNIQUE, constraint: "trips_truck_in_transit_key" });
      } finally {
        holder.release();
      }
    });

    it("has the two indexes that say so", async () => {
      const indexes = await pool.query<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('trips_truck_in_transit_key', 'trips_driver_in_transit_key') ORDER BY indexname");

      expect(indexes.rows.map((row) => row.indexname)).toEqual(["trips_driver_in_transit_key", "trips_truck_in_transit_key"]);
      for (const row of indexes.rows) expect(row.indexdef).toMatch(/^CREATE UNIQUE INDEX .* \(company_id, (truck|driver)_id\) WHERE \(status = 'in_transit'::text\)$/);
    });
  });

  describe("the truck and the driver of a trip", () => {
    it("change while the trip is created, to a truck and a driver of the company", async () => {
      const id = await trip();

      expect(await update(id, "truck_id = $2, driver_id = $3", [truckB, driverB])).toEqual(ACCEPTED);
      expect(await update(id, "truck_id = $2", [other.truck])).toEqual({ code: FOREIGN_KEY, constraint: "trips_truck_fkey" });
      expect(await update(id, "driver_id = $2", [other.driver])).toEqual({ code: FOREIGN_KEY, constraint: "trips_driver_fkey" });
    });

    it("do not change once the trip has started, or later", async () => {
      const fixed = { code: CHECK, constraint: "trips_crew_fixed" };
      const [truckId, driverId] = await crew();
      const id = await insertTripInTransit(pool, first, truckId, driverId);

      expect(await update(id, "truck_id = $2", [truckB])).toEqual(fixed);
      expect(await update(id, "driver_id = $2", [driverB])).toEqual(fixed);
      await pool.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [id]);
      expect(await update(id, "truck_id = $2", [truckB])).toEqual(fixed);
      await pool.query("UPDATE trips SET status = 'confirmed', confirmed_at = now() WHERE id = $1", [id]);
      expect(await update(id, "driver_id = $2", [driverB])).toEqual(fixed);
      // The rest of the trip is not held by this.
      expect(await update(id, "number = number + 50000")).toEqual(ACCEPTED);
    });

    it("do not change, even on a created trip, once a row names the trip together with them", async () => {
      const id = await trip();
      // A load: its accrual names the trip with its truck (the document and the income line).
      await committedLoad(pool, first, { tripId: id, clientId: clientA, cities });

      foreignKey(await update(id, "truck_id = $2", [truckB]), "documents_trip_truck_fkey", "entry_lines_trip_truck_fkey");
      // Nothing names the driver yet: the driver still changes.
      expect(await update(id, "driver_id = $2", [driverB])).toEqual(ACCEPTED);
      // A wallet expense names the trip with its driver.
      const document = uuid();
      expect(
        await attempt(pool, async (connection) => {
          await insertPair(connection, first, document, "driver_expense", "2026-11-20", { trip_id: id, truck_id: truckA });
          await connection.query(
            "INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, trip_id, truck_id, amount_minor, currency_code) VALUES ($1, $2, $3, 'driver_expense', $4, 'wallet', $5, 'trip', $6, $7, 100, 'USD')",
            [uuid(), first, document, categoryId, driverB, id, truckA],
          );
        }),
      ).toEqual(ACCEPTED);
      expect(await update(id, "driver_id = $2", [driverA])).toEqual({ code: FOREIGN_KEY, constraint: "expenses_trip_driver_fkey" });
    });

    it("are what the helper unique sets of the trip say, for the keys of the other tables", async () => {
      expect(await definition("trips_truck_key")).toBe("UNIQUE (company_id, id, truck_id)");
      expect(await definition("trips_driver_key")).toBe("UNIQUE (company_id, id, driver_id)");
      expect(await definition("trips_company_id_key")).toBe("UNIQUE (company_id, id)");
      expect(await definition("trips_number_key")).toBe("UNIQUE (company_id, number)");
    });
  });

  describe("the accrual of the salary of a trip", () => {
    const confirmed = async (): Promise<number> => {
      const [truckId, driverId] = await crew();
      const id = await insertTripInTransit(pool, first, truckId, driverId);
      await pool.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [id]);
      await pool.query("UPDATE trips SET status = 'confirmed', confirmed_at = now() WHERE id = $1", [id]);
      return id;
    };
    /** What a document about a trip carries: the trip and its truck. */
    const about = async (tripId: number): Promise<Record<string, unknown>> => ({ trip_id: tripId, truck_id: (await one<{ truck_id: string }>("SELECT truck_id FROM trips WHERE id = $1", [tripId])).truck_id });
    /** A document the journal accepts, of a kind, about a trip when one is named. */
    const document = async (companyId = first, kind = "salary_accrual", tripId?: number): Promise<string> => {
      const id = uuid();
      const extra = tripId === undefined ? {} : await about(tripId);
      expect(await attempt(pool, (connection) => insertPair(connection, companyId, id, kind, "2026-11-20", extra))).toEqual(ACCEPTED);
      return id;
    };
    const point = (id: number, documentId: string | null, kind: string | null) => update(id, "salary_document_id = $2, salary_kind = $3", [documentId, kind]);
    const pointerOf = async (id: number) => (await one<{ salary_document_id: string | null }>("SELECT salary_document_id FROM trips WHERE id = $1", [id])).salary_document_id;

    it("is a document of that kind and of the company, pointed at by one trip, and only once the trip is confirmed", async () => {
      const id = await confirmed();
      const salary = await document(first, "salary_accrual", id);

      expect(await point(id, salary, null)).toEqual({ code: CHECK, constraint: "trips_salary_document_check" });
      expect(await point(id, null, "salary_accrual")).toEqual({ code: CHECK, constraint: "trips_salary_document_check" });
      expect(await point(id, salary, "cash_expense")).toEqual({ code: CHECK, constraint: "trips_salary_kind_check" });
      expect(await point(id, await document(first, "owner_contribution"), "salary_accrual")).toEqual({ code: FOREIGN_KEY, constraint: "trips_salary_document_fkey" });
      expect(await point(id, await document(second), "salary_accrual")).toEqual({ code: FOREIGN_KEY, constraint: "trips_salary_document_fkey" });
      expect(await point(id, uuid(), "salary_accrual")).toEqual({ code: FOREIGN_KEY, constraint: "trips_salary_document_fkey" });
      expect(await point(id, salary, "salary_accrual")).toEqual(ACCEPTED);

      expect(await point(await confirmed(), salary, "salary_accrual")).toEqual({ code: UNIQUE, constraint: "trips_salary_document_key" });
      // A trip that is not confirmed has no accrual of its salary.
      const [truckId, driverId] = await crew();
      const onTheRoad = await insertTripInTransit(pool, first, truckId, driverId);
      expect(await point(onTheRoad, await document(first, "salary_accrual", onTheRoad), "salary_accrual")).toEqual({ code: CHECK, constraint: "trips_salary_confirmed_check" });
      // A salary of zero: confirmed, and the pointer stays empty.
      expect(await pointerOf(await confirmed())).toBeNull();
    });

    it("may be written after the trip points at it, in the same transaction: the pointer is checked at commit", async () => {
      const id = await confirmed();
      const salary = uuid();

      const answer = await attempt(pool, async (connection) => {
        await connection.query("UPDATE trips SET salary_document_id = $2, salary_kind = 'salary_accrual' WHERE id = $1", [id, salary]);
        await insertPair(connection, first, salary, "salary_accrual", "2026-11-20", await about(id));
      });

      expect(answer).toEqual(ACCEPTED);
      expect(await pointerOf(id)).toBe(salary);
    });

    it("is the accrual of that very trip: one about another trip, or about no trip at all, is refused at commit", async () => {
      const id = await confirmed();
      const other = await confirmed();
      const theirs = await document(first, "salary_accrual", other);
      const nobodys = await document();

      expect(await point(id, theirs, "salary_accrual")).toEqual({ code: CHECK, constraint: "trips_salary_trip" });
      expect(await point(id, nobodys, "salary_accrual")).toEqual({ code: CHECK, constraint: "trips_salary_trip" });
      // In whatever order the two are written inside one transaction.
      const late = uuid();
      const third = await confirmed();
      expect(
        await attempt(pool, async (connection) => {
          await connection.query("UPDATE trips SET salary_document_id = $2, salary_kind = 'salary_accrual' WHERE id = $1", [id, late]);
          await insertPair(connection, first, late, "salary_accrual", "2026-11-20", await about(third));
        }),
      ).toEqual({ code: CHECK, constraint: "trips_salary_trip" });
      expect(await pointerOf(id)).toBeNull();
      // Its own is taken, and the other trip takes the one that is about it.
      expect(await point(id, await document(first, "salary_accrual", id), "salary_accrual")).toEqual(ACCEPTED);
      expect(await point(other, theirs, "salary_accrual")).toEqual(ACCEPTED);
    });

    it("stands: a trip does not take a reversed accrual, and an accrual a trip points at is not reversed under it", async () => {
      const id = await confirmed();
      const reversedAlready = await document(first, "salary_accrual", id);
      expect(await attempt(pool, async (connection) => insertReversal(connection, first, reversedAlready, uuid(), "2026-11-20", await about(id)))).toEqual(ACCEPTED);
      expect(await point(id, reversedAlready, "salary_accrual")).toEqual({ code: CHECK, constraint: "trips_salary_hidden" });

      const salary = await document(first, "salary_accrual", id);
      expect(await point(id, salary, "salary_accrual")).toEqual(ACCEPTED);
      // The reversal alone, the trip left pointing at what it hides: refused at commit, and nothing of it stays.
      expect(await attempt(pool, async (connection) => insertReversal(connection, first, salary, uuid(), "2026-11-20", await about(id)))).toEqual({ code: CHECK, constraint: "trips_salary_hidden" });
      expect(await one<{ hidden: boolean }>("SELECT hidden_at IS NOT NULL AS hidden FROM documents WHERE id = $1", [salary])).toEqual({ hidden: false });
      expect(await pointerOf(id)).toBe(salary);
    });

    it("is let go of only when it is reversed: the pointer is not emptied, or moved, over an accrual that stands", async () => {
      const id = await confirmed();
      const salary = await document(first, "salary_accrual", id);
      expect(await point(id, salary, "salary_accrual")).toEqual(ACCEPTED);

      expect(await point(id, null, null)).toEqual({ code: CHECK, constraint: "trips_salary_left" });
      expect(await pointerOf(id)).toBe(salary);
      // A salary corrected to nothing: the reversal and the empty pointer in one transaction.
      expect(
        await attempt(pool, async (connection) => {
          await insertReversal(connection, first, salary, uuid(), "2026-11-20", await about(id));
          await connection.query("UPDATE trips SET salary_document_id = NULL, salary_kind = NULL WHERE id = $1", [id]);
        }),
      ).toEqual(ACCEPTED);
      expect(await pointerOf(id)).toBeNull();

      // A salary corrected to another amount: the old accrual reversed, the new one written, the pointer moved.
      const old = await document(first, "salary_accrual", id);
      expect(await point(id, old, "salary_accrual")).toEqual(ACCEPTED);
      const next = uuid();
      expect(
        await attempt(pool, async (connection) => {
          await insertReversal(connection, first, old, uuid(), "2026-11-20", await about(id));
          await insertPair(connection, first, next, "salary_accrual", "2026-11-20", await about(id));
          await connection.query("UPDATE trips SET salary_document_id = $2 WHERE id = $1", [id, next]);
        }),
      ).toEqual(ACCEPTED);
      expect(await pointerOf(id)).toBe(next);
      // Moved without the reversal: the old one would stay accrued beside the new one. (The journal refuses the second
      // accrual that stands on its own; with the first one reversed in another transaction the pointer still may not skip.)
      const skipped = uuid();
      expect(
        await attempt(pool, async (connection) => {
          await insertPair(connection, first, skipped, "owner_contribution");
          await connection.query("UPDATE trips SET salary_document_id = NULL, salary_kind = NULL WHERE id = $1", [id]);
        }),
      ).toEqual({ code: CHECK, constraint: "trips_salary_left" });
      expect(await pointerOf(id)).toBe(next);
    });

    it("has an index for the trips of a driver", async () => {
      const index = await one<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname = 'trips_driver_idx'");
      expect(index.indexdef).toMatch(/ON public\.trips USING btree \(company_id, driver_id\)/);
    });
  });

  describe("a load", () => {
    type Row = { id: string; company: number; kind: string; trip: number | null; client: number; from: number | null; to: number | null; day: string; amount: number; currency: string; document: string; accrualKind: string };
    let tripId: number;
    /** The row of a load of the trip, unless said otherwise; its document is not there, which only a row that gets past the CHECKs finds out. */
    const row = (changes: Partial<Row> = {}): unknown[] => {
      const load: Row = { id: uuid(), company: first, kind: "trip", trip: tripId, client: clientA, from: cities[0], to: cities[1], day: "2026-11-20", amount: 250000, currency: "USD", document: uuid(), accrualKind: "load_accrual", ...changes };
      return [load.id, load.company, load.kind, load.trip, load.client, load.from, load.to, load.day, load.amount, load.currency, load.document, load.accrualKind];
    };
    const opening = (changes: Partial<Row> = {}) => row({ kind: "opening", trip: null, from: null, to: null, accrualKind: "opening_balance", ...changes });

    beforeAll(async () => {
      tripId = await trip();
    });

    it("of a trip has its trip and its route; the debt of a client on the day the books began has neither", async () => {
      const tripCheck = { code: CHECK, constraint: "loads_trip_check" };
      const citiesCheck = { code: CHECK, constraint: "loads_cities_check" };

      expect(await rejected(pool, LOAD_SQL, row({ trip: null }))).toEqual(tripCheck);
      expect(await rejected(pool, LOAD_SQL, row({ from: null }))).toEqual(citiesCheck);
      expect(await rejected(pool, LOAD_SQL, row({ to: null }))).toEqual(citiesCheck);
      expect(await rejected(pool, LOAD_SQL, row({ from: null, to: null }))).toEqual(citiesCheck);
      expect(await rejected(pool, LOAD_SQL, row({ to: cities[0] }))).toEqual({ code: CHECK, constraint: "loads_cities_differ_check" });
      expect(await rejected(pool, LOAD_SQL, opening({ trip: tripId }))).toEqual(tripCheck);
      expect(await rejected(pool, LOAD_SQL, opening({ from: cities[0], to: cities[1] }))).toEqual(citiesCheck);
      expect(await rejected(pool, LOAD_SQL, opening({ from: cities[0] }))).toEqual(citiesCheck);
      expect(await rejected(pool, LOAD_SQL, opening({ kind: "gift" }))).toEqual({ code: CHECK, constraint: "loads_kind_check" });
    });

    it("has a client, a day, an amount above zero and a currency of the company", async () => {
      expect(await rejected(pool, LOAD_SQL, row({ client: null as unknown as number }))).toMatchObject({ code: NOT_NULL });
      expect(await rejected(pool, LOAD_SQL, row({ day: null as unknown as string }))).toMatchObject({ code: NOT_NULL });
      expect(await rejected(pool, LOAD_SQL, row({ amount: 0 }))).toEqual({ code: CHECK, constraint: "loads_amount_check" });
      expect(await rejected(pool, LOAD_SQL, row({ amount: -5 }))).toEqual({ code: CHECK, constraint: "loads_amount_check" });
      expect(await rejected(pool, LOAD_SQL, row({ currency: "EUR" }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_currency_fkey" });
    });

    it("names a trip, a client and cities of its own company", async () => {
      expect(await rejected(pool, LOAD_SQL, row({ trip: other.trip }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_trip_fkey" });
      expect(await rejected(pool, LOAD_SQL, row({ trip: 999_999 }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_trip_fkey" });
      expect(await rejected(pool, LOAD_SQL, row({ client: other.client }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_client_fkey" });
      expect(await rejected(pool, LOAD_SQL, row({ from: other.cities[0] }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_from_city_fkey" });
      expect(await rejected(pool, LOAD_SQL, row({ to: other.cities[1] }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_to_city_fkey" });
      expect(await rejected(pool, LOAD_SQL, opening({ client: other.client }))).toEqual({ code: FOREIGN_KEY, constraint: "loads_client_fkey" });
      expect(await rejected(pool, `${LOAD_SQL.replace("accrual_kind)", "accrual_kind, created_by)").replace("$12)", "$12, $13)")}`, [...row(), outsiderId])).toEqual({ code: FOREIGN_KEY, constraint: "loads_created_by_fkey" });
    });

    it("points at its accrual: a document of its company and of the kind the load asks for, one load per document", async () => {
      const kind = { code: CHECK, constraint: "loads_accrual_kind_check" };
      const pointer = { code: FOREIGN_KEY, constraint: "loads_accrual_document_fkey" };
      const document = async (companyId: number, documentKind: string): Promise<string> => {
        const id = uuid();
        expect(await attempt(pool, (connection) => insertPair(connection, companyId, id, documentKind))).toEqual(ACCEPTED);
        return id;
      };

      // The kind beside the pointer is the kind the load asks for.
      expect(await rejected(pool, LOAD_SQL, row({ accrualKind: "opening_balance" }))).toEqual(kind);
      expect(await rejected(pool, LOAD_SQL, row({ accrualKind: "client_payment" }))).toEqual(kind);
      expect(await rejected(pool, LOAD_SQL, opening({ accrualKind: "load_accrual" }))).toEqual(kind);
      expect(await rejected(pool, LOAD_SQL, row({ document: null as unknown as string }))).toMatchObject({ code: NOT_NULL });
      // And the document is of that kind: no document, a document of another kind, of another company.
      expect(await rejected(pool, LOAD_SQL, row())).toEqual(pointer);
      expect(await rejected(pool, LOAD_SQL, row({ document: await document(first, "opening_balance") }))).toEqual(pointer);
      expect(await rejected(pool, LOAD_SQL, row({ document: await document(first, "client_payment") }))).toEqual(pointer);
      expect(await rejected(pool, LOAD_SQL, opening({ document: await document(first, "load_accrual") }))).toEqual(pointer);
      expect(await rejected(pool, LOAD_SQL, row({ document: await document(second, "load_accrual") }))).toEqual(pointer);

      const accrual = await document(first, "load_accrual");
      expect(await rejected(pool, LOAD_SQL, row({ document: accrual }))).toEqual(ACCEPTED);
      expect(await rejected(pool, LOAD_SQL, row({ document: accrual }))).toEqual({ code: UNIQUE, constraint: "loads_accrual_document_key" });
      expect(await rejected(pool, LOAD_SQL, opening({ document: await document(first, "opening_balance") }))).toEqual(ACCEPTED);
    });

    it("goes in before its accrual, in the same transaction: the pointer is checked at commit", async () => {
      const answer = await attempt(pool, (connection) => insertLoad(connection, first, { tripId, clientId: clientA, cities }));
      const debt = await attempt(pool, (connection) => insertLoad(connection, first, { tripId: null, clientId: clientA }));

      expect(answer).toEqual(ACCEPTED);
      expect(debt).toEqual(ACCEPTED);
    });

    it("stays in its trip, with its client and in its company", async () => {
      const load = await committedLoad(pool, first, { tripId, clientId: clientA, cities });
      const debt = await committedLoad(pool, first, { tripId: null, clientId: clientA });
      const anotherTrip = await trip();
      const change = (id: string, set: string, params: unknown[] = []) => rejected(pool, `UPDATE loads SET ${set} WHERE id = $1`, [id, ...params]);

      expect(await change(load.id, "trip_id = $2", [anotherTrip])).toEqual({ code: CHECK, constraint: "loads_trip_fixed" });
      expect(await change(load.id, "trip_id = NULL")).toEqual({ code: CHECK, constraint: "loads_trip_fixed" });
      expect(await change(load.id, "kind = 'opening', trip_id = NULL, from_city_id = NULL, to_city_id = NULL, accrual_kind = 'opening_balance'")).toEqual({ code: CHECK, constraint: "loads_trip_fixed" });
      expect(await change(debt.id, "kind = 'trip', trip_id = $2, from_city_id = $3, to_city_id = $4, accrual_kind = 'load_accrual'", [tripId, ...cities])).toEqual({ code: CHECK, constraint: "loads_trip_fixed" });
      expect(await change(load.id, "client_id = $2", [clientB])).toEqual({ code: CHECK, constraint: "loads_client_fixed" });
      expect(await change(debt.id, "client_id = $2", [clientB])).toEqual({ code: CHECK, constraint: "loads_client_fixed" });
      expect(await change(load.id, "company_id = $2", [second])).toEqual({ code: CHECK, constraint: "loads_company_fixed" });
      // What a correction changes does change: the route, the day, the amount, the currency.
      expect(await change(load.id, "from_city_id = $3, to_city_id = $2, load_date = '2026-11-21', amount_minor = 300000, currency_code = 'UZS'", cities)).toEqual(ACCEPTED);
      expect(await one("SELECT trip_id::int AS trip, client_id::int AS client FROM loads WHERE id = $1", [load.id])).toEqual({ trip: tripId, client: clientA });
    });

    it("stands while its accrual stands: live_loads has it until the accrual is reversed", async () => {
      const kept = await committedLoad(pool, first, { tripId, clientId: clientA, cities });
      const cancelled = await committedLoad(pool, first, { tripId, clientId: clientA, cities });
      const live = async (id: string) => (await pool.query("SELECT 1 FROM live_loads WHERE id = $1", [id])).rowCount;
      expect(await live(cancelled.id)).toBe(1);

      expect(await attempt(pool, (connection) => insertReversal(connection, first, cancelled.documentId, uuid(), "2026-11-20", { trip_id: tripId, truck_id: truckA }))).toEqual(ACCEPTED);

      expect(await live(cancelled.id)).toBe(0);
      expect(await live(kept.id)).toBe(1);
      // The cancelled load is still there, pointing at its hidden accrual.
      expect(await one("SELECT l.accrual_document_id AS document, d.hidden_at IS NOT NULL AS hidden FROM loads l JOIN documents d ON d.id = l.accrual_document_id WHERE l.id = $1", [cancelled.id])).toEqual({ document: cancelled.documentId, hidden: true });
      // The view shows a load as the table has it.
      const columns = async (table: string) => (await pool.query<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position", [table])).rows.map((column) => column.name);
      expect(await columns("live_loads")).toEqual(await columns("loads"));
    });

    it("has the unique sets the other tables reference, and the indexes its lists are read by", async () => {
      expect(await definition("loads_company_id_key")).toBe("UNIQUE (company_id, id)");
      expect(await definition("loads_trip_key")).toBe("UNIQUE (company_id, id, trip_id)");
      expect(await definition("loads_client_key")).toBe("UNIQUE (company_id, id, client_id)");
      expect(await definition("loads_client_currency_key")).toBe("UNIQUE (company_id, id, client_id, currency_code)");
      const indexes = await pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE tablename IN ('loads', 'expenses', 'documents')");
      expect(indexes.rows.map((index) => index.indexdef.replace(/^.* USING btree /, ""))).toEqual(
        expect.arrayContaining(["(company_id, trip_id)", "(company_id, client_id, load_date)", "(company_id, trip_id) WHERE (trip_id IS NOT NULL)"]),
      );
    });

    it("writes its changes into the history", async () => {
      const load = await committedLoad(pool, first, { tripId, clientId: clientA, cities, amount: 250000 });
      await pool.query("UPDATE loads SET amount_minor = 300000 WHERE id = $1", [load.id]);

      const history = await pool.query("SELECT before ->> 'amount_minor' AS before, after ->> 'amount_minor' AS after FROM audit_log WHERE table_name = 'loads' AND row_id = $1 ORDER BY id", [load.id]);
      expect(history.rows).toEqual([
        { before: null, after: "250000" },
        { before: "250000", after: "300000" },
      ]);
    });
  });

  describe("a document and a line of the journal that name a trip and a load", () => {
    let tripOne: number;
    let tripTwo: number;
    let load: string;
    let debt: string;

    /** What the database answers to a line of these dimensions, in a document of the first company written with it. */
    const line = (account: string, dimensions: Dimensions, companyId = first) =>
      attempt(pool, async (connection) => {
        const id = uuid();
        await insertDocument(connection, companyId, id, "load_accrual");
        await insertLine(connection, companyId, id, account, "USD", 100, 1, 100, dimensions);
        await insertLine(connection, companyId, id, "cash", "USD", -100, 1, -100);
      });
    const document = (tripId: number | null, truckId: number | null, companyId = first) => attempt(pool, (connection) => insertPair(connection, companyId, uuid(), "cash_expense", "2026-11-20", { trip_id: tripId, truck_id: truckId }));

    beforeAll(async () => {
      // Trip one on truck A, trip two on truck B; the load is of trip one and of client A; the debt is of client A and of no trip.
      tripOne = await trip(truckA, driverA);
      tripTwo = await trip(truckB, driverB);
      load = (await committedLoad(pool, first, { tripId: tripOne, clientId: clientA, cities })).id;
      debt = (await committedLoad(pool, first, { tripId: null, clientId: clientA })).id;
    });

    it("a document names a trip of its company, on the truck of that trip", async () => {
      expect(await document(tripOne, truckA)).toEqual(ACCEPTED);

      expect(await document(tripOne, truckB)).toEqual({ code: FOREIGN_KEY, constraint: "documents_trip_truck_fkey" });
      expect(await document(tripOne, null)).toEqual({ code: CHECK, constraint: "documents_trip_truck_check" });
      foreignKey(await document(999_999, truckA), "documents_trip_fkey", "documents_trip_truck_fkey");
      foreignKey(await document(other.trip, truckA), "documents_trip_fkey", "documents_trip_truck_fkey");
      // The other company's trip on its own truck, in a document of the first company: the truck is not the first's either.
      foreignKey(await document(other.trip, other.truck), "documents_truck_fkey", "documents_trip_fkey", "documents_trip_truck_fkey");
      expect(await document(other.trip, other.truck, second)).toEqual(ACCEPTED);
    });

    it("the income of a load lands in the trip of that load, on the truck of that trip", async () => {
      expect(await line("income", { load_id: load, trip_id: tripOne, truck_id: truckA })).toEqual(ACCEPTED);

      // The load belongs to another trip.
      expect(await line("income", { load_id: load, trip_id: tripTwo, truck_id: truckB })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_load_trip_fkey" });
      // The trip is on another truck.
      expect(await line("income", { load_id: load, trip_id: tripOne, truck_id: truckB })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_trip_truck_fkey" });
      // A debt of the day the books began is of no trip: it earns nothing in any.
      expect(await line("income", { load_id: debt, trip_id: tripOne, truck_id: truckA })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_load_trip_fkey" });
      // A load that is not there.
      foreignKey(await line("income", { load_id: uuid(), trip_id: tripOne, truck_id: truckA }), "entry_lines_load_fkey", "entry_lines_load_trip_fkey");
    });

    it("the accrual of a load names the client of that load", async () => {
      expect(await line("client_receivable", { client_id: clientA, load_id: load })).toEqual(ACCEPTED);
      expect(await line("client_receivable", { client_id: clientA, load_id: debt })).toEqual(ACCEPTED);

      expect(await line("client_receivable", { client_id: clientB, load_id: load })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_load_client_fkey" });
      expect(await line("client_receivable", { client_id: clientB, load_id: debt })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_load_client_fkey" });
      foreignKey(await line("client_receivable", { client_id: clientA, load_id: uuid() }), "entry_lines_load_fkey", "entry_lines_load_client_fkey");
    });

    it("an expense of a trip is on the truck of that trip, and its load is a load of that trip", async () => {
      expect(await line("expense", { category_id: categoryId, trip_id: tripOne, truck_id: truckA })).toEqual(ACCEPTED);
      expect(await line("expense", { category_id: categoryId, trip_id: tripOne, truck_id: truckA, load_id: load })).toEqual(ACCEPTED);
      expect(await line("expense", { category_id: categoryId, trip_id: tripOne, truck_id: truckA, driver_id: driverA })).toEqual(ACCEPTED);

      expect(await line("expense", { category_id: categoryId, trip_id: tripOne, truck_id: truckB })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_trip_truck_fkey" });
      expect(await line("expense", { category_id: categoryId, trip_id: tripTwo, truck_id: truckB, load_id: load })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_load_trip_fkey" });
      expect(await line("expense", { category_id: categoryId, trip_id: tripOne, truck_id: truckA, load_id: debt })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_load_trip_fkey" });
      // A load without its trip, a trip without its truck: the table of accounts speaks before any key is asked.
      expect(await line("expense", { category_id: categoryId, truck_id: truckA, load_id: load })).toEqual({ code: CHECK, constraint: "entry_lines_dimensions_check" });
      expect(await line("expense", { category_id: categoryId, trip_id: tripOne })).toEqual({ code: CHECK, constraint: "entry_lines_dimensions_check" });
    });

    it("the difference of an exchange and the salary to pay name a trip of the company, the first on its truck", async () => {
      expect(await line("fx_difference", { trip_id: tripOne, truck_id: truckA })).toEqual(ACCEPTED);
      expect(await line("driver_payable", { driver_id: driverA, trip_id: tripOne })).toEqual(ACCEPTED);

      expect(await line("fx_difference", { trip_id: tripOne, truck_id: truckB })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_trip_truck_fkey" });
      expect(await line("driver_payable", { driver_id: driverA, trip_id: 999_999 })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_trip_fkey" });
      expect(await line("driver_payable", { driver_id: driverA, trip_id: other.trip })).toEqual({ code: FOREIGN_KEY, constraint: "entry_lines_trip_fkey" });
    });

    it("nothing of another company: its trip, its load, its truck, in a line of the first", async () => {
      foreignKey(await line("fx_difference", { trip_id: other.trip, truck_id: truckA }), "entry_lines_trip_fkey", "entry_lines_trip_truck_fkey");
      foreignKey(await line("fx_difference", { trip_id: other.trip, truck_id: other.truck }), "entry_lines_truck_fkey", "entry_lines_trip_fkey", "entry_lines_trip_truck_fkey");
      foreignKey(await line("client_receivable", { client_id: clientA, load_id: other.load }), "entry_lines_load_fkey", "entry_lines_load_client_fkey");
      foreignKey(await line("income", { load_id: other.load, trip_id: tripOne, truck_id: truckA }), "entry_lines_load_fkey", "entry_lines_load_trip_fkey");
      foreignKey(await line("income", { load_id: other.load, trip_id: other.trip, truck_id: other.truck }), "entry_lines_truck_fkey", "entry_lines_trip_fkey", "entry_lines_load_fkey", "entry_lines_trip_truck_fkey", "entry_lines_load_trip_fkey");
      // The same rows in a document of their own company are fine.
      expect(await line("income", { load_id: other.load, trip_id: other.trip, truck_id: other.truck }, second)).toEqual(ACCEPTED);
      expect(await line("client_receivable", { client_id: other.client, load_id: other.load }, second)).toEqual(ACCEPTED);
    });

    it("every pair that must agree is complete: the CHECKs that make the composite keys bite", async () => {
      // A composite key with an empty column is not checked (rule 11): these say the column is there.
      expect(await definition("entry_lines_trip_truck_check")).toBe("CHECK (((account <> ALL (ARRAY['income'::text, 'expense'::text, 'fx_difference'::text])) OR (trip_id IS NULL) OR (truck_id IS NOT NULL)))");
      expect(await definition("entry_lines_load_trip_check")).toBe("CHECK (((account <> 'expense'::text) OR (load_id IS NULL) OR (trip_id IS NOT NULL)))");
      expect(await definition("documents_trip_truck_check")).toBe("CHECK (((trip_id IS NULL) OR (truck_id IS NOT NULL)))");
      expect(await definition("expenses_load_trip_check")).toBe("CHECK (((load_id IS NULL) OR (trip_id IS NOT NULL)))");
      // And each optional reference has a key of its own, as a pair with the company.
      for (const [name, columns, target] of [
        ["documents_trip_fkey", "trip_id", "trips(company_id, id)"],
        ["entry_lines_trip_fkey", "trip_id", "trips(company_id, id)"],
        ["entry_lines_load_fkey", "load_id", "loads(company_id, id)"],
        ["expenses_trip_fkey", "trip_id", "trips(company_id, id)"],
        ["expenses_load_fkey", "load_id", "loads(company_id, id)"],
        ["outbox_messages_trip_fkey", "trip_id", "trips(company_id, id)"],
      ] as const) {
        expect(await definition(name), name).toBe(`FOREIGN KEY (company_id, ${columns}) REFERENCES ${target}`);
      }
    });
  });

  describe("an expense that names a trip and a load", () => {
    let tripOne: number;
    let tripTwo: number;
    let load: string;
    let debt: string;
    type Expense = { company: number; kind: string; paidFrom: string; driver: number | null; scope: string; trip: number | null; truck: number | null; load: string | null; category: number };
    /** What the database answers to the form of an expense, written with a document of its kind. A cash expense of trip one unless said. */
    const expense = async (changes: Partial<Expense> = {}): Promise<Refused> => {
      const form: Expense = { company: first, kind: "cash_expense", paidFrom: "cash", driver: null, scope: "trip", trip: tripOne, truck: truckA, load: null, category: categoryId, ...changes };
      const document = uuid();
      return attempt(pool, async (connection) => {
        await insertPair(connection, form.company, document, form.kind);
        await connection.query(
          `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, trip_id, truck_id, load_id, amount_minor, currency_code)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 100, 'USD')`,
          [uuid(), form.company, document, form.kind, form.category, form.paidFrom, form.driver, form.scope, form.trip, form.truck, form.load],
        );
      });
    };
    const wallet = { kind: "driver_expense", paidFrom: "wallet" };

    beforeAll(async () => {
      tripOne = await trip(truckA, driverA);
      tripTwo = await trip(truckB, driverB);
      load = (await committedLoad(pool, first, { tripId: tripOne, clientId: clientA, cities })).id;
      debt = (await committedLoad(pool, first, { tripId: null, clientId: clientA })).id;
    });

    it("of a trip names the trip and the truck of that trip", async () => {
      expect(await expense()).toEqual(ACCEPTED);

      expect(await expense({ truck: truckB })).toEqual({ code: FOREIGN_KEY, constraint: "expenses_trip_truck_fkey" });
      expect(await expense({ truck: null })).toEqual({ code: CHECK, constraint: "expenses_scope_dimensions_check" });
      expect(await expense({ trip: null })).toEqual({ code: CHECK, constraint: "expenses_scope_dimensions_check" });
      expect(await expense({ scope: "truck" })).toEqual({ code: CHECK, constraint: "expenses_scope_dimensions_check" });
      foreignKey(await expense({ trip: 999_999 }), "expenses_trip_fkey", "expenses_trip_truck_fkey");
      foreignKey(await expense({ trip: other.trip }), "expenses_trip_fkey", "expenses_trip_truck_fkey");
    });

    it("names a load only with its trip, and only a load of that trip", async () => {
      expect(await expense({ load })).toEqual(ACCEPTED);

      // A load but no trip.
      expect(await expense({ scope: "truck", trip: null, load })).toEqual({ code: CHECK, constraint: "expenses_load_trip_check" });
      expect(await expense({ scope: "company", trip: null, truck: null, load })).toEqual({ code: CHECK, constraint: "expenses_load_trip_check" });
      // A load of another trip.
      expect(await expense({ trip: tripTwo, truck: truckB, load })).toEqual({ code: FOREIGN_KEY, constraint: "expenses_load_trip_fkey" });
      // A debt of the day the books began is a load of no trip.
      expect(await expense({ load: debt })).toEqual({ code: FOREIGN_KEY, constraint: "expenses_load_trip_fkey" });
      foreignKey(await expense({ load: uuid() }), "expenses_load_fkey", "expenses_load_trip_fkey");
      foreignKey(await expense({ load: other.load }), "expenses_load_fkey", "expenses_load_trip_fkey");
    });

    it("paid from a wallet in a trip is paid by the driver of that trip", async () => {
      expect(await expense({ ...wallet, driver: driverA })).toEqual(ACCEPTED);

      // The wallet of the driver of another trip.
      expect(await expense({ ...wallet, driver: driverB })).toEqual({ code: FOREIGN_KEY, constraint: "expenses_trip_driver_fkey" });
      expect(await expense({ ...wallet, trip: tripTwo, truck: truckB, driver: driverA })).toEqual({ code: FOREIGN_KEY, constraint: "expenses_trip_driver_fkey" });
      foreignKey(await expense({ ...wallet, driver: other.driver }), "expenses_driver_fkey", "expenses_trip_driver_fkey");
      // Outside a trip a wallet pays for whatever truck: there is no trip to say whose it is.
      expect(await expense({ ...wallet, driver: driverB, scope: "truck", trip: null })).toEqual(ACCEPTED);
    });

    it("of another company, with its own trip, truck, driver and load, is fine there and nowhere else", async () => {
      const theirs = { company: second, trip: other.trip, truck: other.truck, category: other.category };

      expect(await expense({ ...theirs, load: other.load })).toEqual(ACCEPTED);
      expect(await expense({ ...theirs, ...wallet, driver: other.driver })).toEqual(ACCEPTED);
      foreignKey(await expense({ ...theirs, load }), "expenses_load_fkey", "expenses_load_trip_fkey");
      foreignKey(await expense({ ...theirs, ...wallet, driver: driverA }), "expenses_driver_fkey", "expenses_trip_driver_fkey");
      foreignKey(await expense({ ...theirs, truck: truckA }), "expenses_truck_fkey", "expenses_trip_truck_fkey");
    });
  });

  describe("the queue of the mirrors", () => {
    it("takes an event about a trip of the company, and no attachment without a document", async () => {
      const id = await trip();
      const outbox = (columns: string, values: string, event: string, companyId = first) =>
        rejected(pool, `INSERT INTO outbox_messages (company_id, channel, event, ${columns}) VALUES ($1, 'telegram', '${event}', ${values})`, [companyId]);

      // A driver closing a trip makes no document: the event is about the trip.
      expect(await outbox("trip_id", String(id), "trip_closed")).toEqual(ACCEPTED);
      expect(await outbox("trip_id", String(id), "trip_closed")).toEqual({ code: UNIQUE, constraint: "outbox_messages_event_key" });
      expect(await outbox("trip_id", String(other.trip), "trip_closed")).toEqual({ code: FOREIGN_KEY, constraint: "outbox_messages_trip_fkey" });
      expect(await outbox("trip_id", "999999", "trip_closed")).toEqual({ code: FOREIGN_KEY, constraint: "outbox_messages_trip_fkey" });
      expect(await outbox("trip_id", String(other.trip), "trip_closed", second)).toEqual(ACCEPTED);
      expect(await outbox("channel", "'sheets'", "created").then((answer) => answer.code)).not.toBe("accepted");
      // The attachments came with ticket 12 (proofs-database.test.ts): a file is told with the document of its expense, never with a trip alone.
      expect(await outbox("trip_id, attachment_id", `${id}, 1`, "proof_added")).toEqual({ code: CHECK, constraint: "outbox_messages_attachment_document_check" });
    });
  });

  describe("what the journal postponed until the trips came", () => {
    it("the CHECKs that kept trips and loads out are gone, and so is the one that kept attachments out (ticket 12)", async () => {
      const waiting = await pool.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE conname LIKE '%\\_yet' ORDER BY conname");

      expect(waiting.rows.map((row) => row.conname)).toEqual([]);
      for (const name of ["documents_no_trips_yet", "entry_lines_no_trips_yet", "expenses_no_trips_yet", "outbox_messages_no_trips_yet"]) {
        expect((await pool.query("SELECT 1 FROM pg_constraint WHERE conname = $1", [name])).rowCount, name).toBe(0);
      }
    });

    it("every reference to a trip or a load is a foreign key that stays inside the company", async () => {
      const keys = await pool.query<{ conname: string; definition: string }>(
        `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
          WHERE contype = 'f' AND confrelid::regclass::text IN ('trips', 'loads') ORDER BY conname`,
      );

      expect(keys.rows.map((row) => row.conname)).toEqual([
        // A record of money a driver says he received names the trip of that driver (migration 0020).
        "advance_claims_trip_driver_fkey",
        // An advance names its trip, and names it together with its driver (ticket 8).
        "advances_trip_driver_fkey",
        "advances_trip_fkey",
        // Diesel filled up by coupons, and a request for them, name the trip of that driver (migration 0025).
        "coupon_fills_trip_driver_fkey",
        "coupon_fills_trip_truck_fkey",
        "coupon_requests_trip_driver_fkey",
        // A sale of diesel names its trip together with the truck of that trip (ticket 25).
        "diesel_sales_trip_truck_fkey",
        "documents_trip_fkey",
        "documents_trip_truck_fkey",
        "entry_lines_load_client_fkey",
        "entry_lines_load_fkey",
        "entry_lines_load_trip_fkey",
        "entry_lines_trip_fkey",
        "entry_lines_trip_truck_fkey",
        // An exchange names the trip its driver was on the road with, and names it together with that driver (ticket 10).
        "exchanges_trip_driver_fkey",
        "exchanges_trip_fkey",
        "expenses_load_fkey",
        "expenses_load_trip_fkey",
        "expenses_trip_driver_fkey",
        "expenses_trip_fkey",
        "expenses_trip_truck_fkey",
        "loads_trip_fkey",
        // The money a driver asks for names the trip of that driver (migration 0022).
        "money_requests_trip_driver_fkey",
        // A notification of an owner names the trip that was closed, or the load that is not paid (ticket 18).
        "notifications_load_fkey",
        "notifications_trip_fkey",
        "outbox_messages_trip_fkey",
        // The allocation of a payment names its load together with the client and the currency of that load (ticket 7).
        "payment_allocations_load_fkey",
        // A request for payment names the trip of its driver and that trip's truck (ticket 23).
        // The commission of the dispatcher who found a load (migration 0030).
        "payment_requests_load_trip_fkey",
        "payment_requests_trip_driver_fkey",
        "payment_requests_trip_truck_fkey",
        // The settlement with a driver names the trip it closed (migration 0027).
        "settlements_trip_driver_fkey",
        // A fill out of the tank of the company names the trip of that truck (migration 0032).
        "tank_moves_trip_truck_fkey",
        // A mark of a driver names his trip (migration 0023).
        "trip_marks_trip_driver_fkey",
      ]);
      // Each starts with the company on both sides, and none follows a change or a deletion of what it references.
      for (const key of keys.rows) {
        expect(key.definition, key.conname).toMatch(/^FOREIGN KEY \(company_id, [a-z_, ]+\) REFERENCES (trips|loads)\(company_id, id[a-z_, ]*\)$/);
      }
    });
  });

  it("after every attack above, the journal and the forms are whole", async () => {
    const count = async (sql: string): Promise<number> => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`)).n;
    // Every document balances.
    expect(await count("SELECT d.id FROM documents d LEFT JOIN entry_lines l ON l.document_id = d.id GROUP BY d.id HAVING count(l.id) < 2 OR COALESCE(sum(l.usd_minor), 0) <> 0")).toBe(0);
    // Every line that names a trip and a truck names the truck of the trip; every line that names a load and a trip, the trip of the load.
    expect(await count("SELECT 1 FROM entry_lines l JOIN trips t ON t.id = l.trip_id WHERE l.truck_id IS NOT NULL AND (l.truck_id <> t.truck_id OR l.company_id <> t.company_id)")).toBe(0);
    expect(await count("SELECT 1 FROM entry_lines l JOIN loads o ON o.id = l.load_id WHERE l.company_id <> o.company_id OR (l.trip_id IS NOT NULL AND l.trip_id IS DISTINCT FROM o.trip_id) OR (l.client_id IS NOT NULL AND l.client_id <> o.client_id)")).toBe(0);
    // No truck and no driver is on two trips at once.
    expect(await count("SELECT 1 FROM trips WHERE status = 'in_transit' GROUP BY company_id, truck_id HAVING count(*) > 1")).toBe(0);
    expect(await count("SELECT 1 FROM trips WHERE status = 'in_transit' GROUP BY company_id, driver_id HAVING count(*) > 1")).toBe(0);
    // Every load points at a document of its kind.
    expect(await count("SELECT 1 FROM loads l LEFT JOIN documents d ON d.id = l.accrual_document_id AND d.kind = l.accrual_kind AND d.company_id = l.company_id WHERE d.id IS NULL")).toBe(0);
  });
});
