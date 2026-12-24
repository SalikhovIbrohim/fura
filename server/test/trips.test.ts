import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { accountTotalsBy } from "../src/journal.js";
import { get, patchJson, postJson, putJson, signInAs } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** Noon in Tashkent on Thursday the 26th of November 2026. */
const NOON = new Date("2026-11-26T07:00:00Z");
const TODAY = "2026-11-26";
const TOMORROW = "2026-11-27";
const NIL = "00000000-0000-0000-0000-000000000000";

type Totals = { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string; profitUsdMinor: string };
type Trip = {
  id: number;
  number: number;
  status: string;
  truck: { id: number; plate: string };
  driver: { id: number; name: string };
  salaryMinor: string;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
  startedOn: string | null;
  closedAt: string | null;
  confirmedAt: string | null;
  createdAt: string;
  loadsCount: number;
  totals: Totals;
};
type Named = { id: number; nameRu: string; nameUz: string };
type Load = {
  id: string;
  tripId: number;
  documentId: string;
  client: { id: number; name: string };
  fromCity: Named;
  toCity: Named;
  loadDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  paidMinor: string;
  paymentStatus: string;
  hiddenAt: string | null;
};
type TripExpense = { id: string; documentId: string; docDate: string; category: Named & { parent: Named | null }; paidFrom: string; loadId: string | null; currency: string; amountMinor: string; usdMinor: string };
type Detail = { trip: Trip; loads: Load[]; expenses: TripExpense[]; exchanges: unknown[]; totals: Totals; today: string; closedThrough: string | null };
type LoadBody = { id: string; documentId: string; clientId: number; fromCityId: number; toCityId: number; loadDate: string; currency: string; amountMinor: string };
type ExpenseBody = { id: string; expenseId: string; docDate: string; categoryId: number; scope: string; truckId?: number | null; tripId?: number | null; loadId?: string | null; currency: string; amountMinor: string };
type Fleet = {
  id: number;
  admin: string;
  owner: string;
  driver: string;
  office: string;
  ownerUserId: number;
  trucks: number[];
  plates: string[];
  drivers: number[];
  clients: number[];
  cities: number[];
  /** The categories of the starting set by their Russian names. */
  category: Record<string, number>;
};

describe("trips and loads", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let fleet: Fleet;
  let rival: Fleet;
  let nextTelegramId = 7000;
  let plates = 0;

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
  const count = async (sql: string, params: unknown[] = []): Promise<number> => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`, params))[0]!.n;
  const rate = (companyId: number, currency: string, day: string, unitsPerUsd: string) =>
    app.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, $2, $3, $4, 'manual')", [companyId, currency, day, unitsPerUsd]);
  const newTruck = async (companyId: number): Promise<{ id: number; plate: string }> => {
    const plate = `01 T ${String(++plates).padStart(3, "0")} TT`;
    return { id: await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [companyId, plate]), plate };
  };
  const newDriver = (companyId: number, name: string, salary = 30000) => idOf("INSERT INTO drivers (company_id, name, default_salary_minor) VALUES ($1, $2, $3) RETURNING id", [companyId, name, salary]);

  /** A company with a member of every role signed in, three trucks, three drivers, two clients, three cities, the starting categories and the rates the tests count by. */
  const newFleet = async (name: string): Promise<Fleet> => {
    const id = (await app.admin.createCompany(`${name} ${nextTelegramId}`)).id;
    const member = async (role: "admin" | "owner" | "driver" | "office", memberName: string) => {
      const telegramId = nextTelegramId++;
      const added = await app.admin.addMember(id, telegramId, memberName, role);
      return { userId: added.userId, cookie: await signInAs(app, telegramId) };
    };
    const [admin, owner, driver, office] = [await member("admin", "Админ"), await member("owner", "Владелец"), await member("driver", "Водитель"), await member("office", "Офис")];
    await rate(id, "UZS", "2026-11-20", "12650.5");
    await rate(id, "UZS", "2026-11-25", "12700");
    await rate(id, "RUB", "2026-11-10", "95");
    await rate(id, "RUB", "2026-11-26", "95.37");
    const trucks = [await newTruck(id), await newTruck(id), await newTruck(id)];
    const categories = await app.query<{ id: string; name_ru: string }>("SELECT id, name_ru FROM expense_categories WHERE company_id = $1", [id]);
    const city = (ru: string, uz: string) => idOf("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [id, ru, uz]);
    const client = (clientName: string) => idOf("INSERT INTO clients (company_id, name) VALUES ($1, $2) RETURNING id", [id, clientName]);
    return {
      id,
      admin: admin.cookie,
      owner: owner.cookie,
      driver: driver.cookie,
      office: office.cookie,
      ownerUserId: owner.userId,
      trucks: trucks.map((truck) => truck.id),
      plates: trucks.map((truck) => truck.plate),
      drivers: [await newDriver(id, "Сардор", 30000), await newDriver(id, "Бобур", 25000), await newDriver(id, "Жасур", 0)],
      clients: [await client("Клиент Один"), await client("Клиент Два")],
      cities: [await city("Ташкент", "Toshkent"), await city("Москва", "Moskva"), await city("Алматы", "Almati")],
      category: Object.fromEntries(categories.map((row) => [row.name_ru, Number(row.id)])),
    };
  };

  const ok = async <Body>(response: Response, status = 200): Promise<Body> => {
    const body = await response.json();
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(response.status).toBe(status);
    return body;
  };
  const refused = async (response: Response, status: number, error: string) => {
    expect(await response.json()).toEqual({ error });
    expect(response.status).toBe(status);
  };

  const buildTrip = (cookie: string | undefined, body: object) => postJson(app, "/api/trips/build", body, cookie);
  const createTrip = (cookie: string | undefined, body: object) => postJson(app, "/api/trips", body, cookie);
  const patchTrip = (cookie: string | undefined, id: number, body: object) => patchJson(app, `/api/trips/${id}`, body, cookie);
  const startTrip = (cookie: string | undefined, id: number, body: object = {}) => postJson(app, `/api/trips/${id}/start`, body, cookie);
  const addLoad = (cookie: string | undefined, tripId: number, body: object) => postJson(app, `/api/trips/${tripId}/loads`, body, cookie);
  const editLoad = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/loads/${id}`, body, cookie);
  const cancelLoad = (cookie: string | undefined, id: string) => postJson(app, `/api/loads/${id}/cancel`, undefined, cookie);
  const spend = (cookie: string | undefined, body: object) => postJson(app, "/api/cash/expenses", body, cookie);
  const editExpense = (cookie: string, expenseId: string, body: object) => putJson(app, `/api/cash/expenses/${expenseId}`, body, cookie);
  const cancelDocument = (cookie: string, id: string) => postJson(app, `/api/cash/documents/${id}/cancel`, undefined, cookie);
  const detailOf = async (cookie: string, id: number): Promise<Detail> => ok(await get(app, `/api/trips/${id}`, cookie));
  const listOf = async (cookie: string, query = ""): Promise<{ trips: Trip[]; nextBefore: string | null; nextNumber: number | null }> => ok(await get(app, `/api/trips${query}`, cookie));

  /** A new trip of the fleet, created by the owner: on a truck and with a driver of its own, so it can start whatever else is on the road. */
  const newTrip = async (of: Fleet = fleet, body: object = {}): Promise<Trip> => {
    const truck = await newTruck(of.id);
    const driver = await newDriver(of.id, `Водитель ${plates}`);
    return (await ok<{ trip: Trip }>(await createTrip(of.owner, { truckId: truck.id, driverId: driver, ...body }), 201)).trip;
  };
  const started = async (of: Fleet = fleet): Promise<Trip> => (await ok<{ trip: Trip }>(await startTrip(of.owner, (await newTrip(of)).id))).trip;
  /** A load of 2 500.00 dollars for the first client from the first city to the second, today, unless said otherwise. */
  const loadBody = (of: Fleet, changes: Partial<LoadBody> = {}): LoadBody => ({
    id: uuid(),
    documentId: uuid(),
    clientId: of.clients[0]!,
    fromCityId: of.cities[0]!,
    toCityId: of.cities[1]!,
    loadDate: TODAY,
    currency: "USD",
    amountMinor: "250000",
    ...changes,
  });
  /** The body of a correction of a load: the same fields without the id of the load, with the id of a new document. */
  const editBody = (body: LoadBody, changes: Partial<LoadBody> = {}) => {
    const { id: _load, ...rest } = { ...body, documentId: uuid(), ...changes };
    return rest;
  };
  const loaded = async (cookie: string, tripId: number, body: LoadBody): Promise<Load> => (await ok<{ load: Load }>(await addLoad(cookie, tripId, body), 201)).load;
  /** An expense of the cash desk on a trip: tolls, 50.00 dollars, today, unless said otherwise. */
  const expenseBody = (of: Fleet, tripId: number, changes: Partial<ExpenseBody> = {}): ExpenseBody => ({
    id: uuid(),
    expenseId: uuid(),
    docDate: TODAY,
    categoryId: of.category["Платные дороги"]!,
    scope: "trip",
    tripId,
    currency: "USD",
    amountMinor: "5000",
    ...changes,
  });
  const expenseEdit = (body: ExpenseBody, changes: Partial<ExpenseBody> = {}) => {
    const { expenseId: _expense, ...rest } = { ...body, id: uuid(), ...changes };
    return rest;
  };
  /** Moves a trip on by SQL: the bare state. The routes that close and confirm a trip have their own tests (closing.test.ts). */
  const closeByDriver = (tripId: number) => app.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now() WHERE id = $1", [tripId]);
  const confirm = (tripId: number) => app.query("UPDATE trips SET status = 'confirmed', confirmed_at = now() WHERE id = $1", [tripId]);

  /** Whatever a company holds, in numbers: for "nothing was written". */
  const everything = async (companyId: number) => ({
    trips: await app.query("SELECT id, number, status, truck_id, driver_id, salary_minor, odometer_start_km, started_on FROM trips WHERE company_id = $1 ORDER BY id", [companyId]),
    loads: await app.query("SELECT * FROM loads WHERE company_id = $1 ORDER BY id", [companyId]),
    documents: await app.query("SELECT id, hidden_at, replaced_by_document_id FROM documents WHERE company_id = $1 ORDER BY seq", [companyId]),
    lines: await count("SELECT 1 FROM entry_lines WHERE company_id = $1", [companyId]),
    expenses: await app.query("SELECT * FROM expenses WHERE company_id = $1 ORDER BY id", [companyId]),
    outbox: await count("SELECT 1 FROM outbox_messages WHERE company_id = $1", [companyId]),
  });
  const linesOf = (documentId: string) =>
    app.query<Record<string, unknown>>(
      `SELECT account, currency_code AS currency, amount_minor::text AS amount, usd_minor::text AS usd, client_id::int AS client, trip_id::int AS trip, truck_id::int AS truck, load_id AS load, category_id::int AS category
         FROM entry_lines WHERE document_id = $1 ORDER BY id`,
      [documentId],
    );

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    fleet = await newFleet("Fleet");
    rival = await newFleet("Rival");
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("who may use them", () => {
    /** What the routes that aim at something need to be there: a trip that waits, a trip on its way with a load, one with its odometer read, and one its driver has closed. */
    type Prepared = { waiting: Trip; moving: Trip; load: LoadBody; measured: Trip; closed: Trip };
    const prepare = async (): Promise<Prepared> => {
      const [waiting, moving, measured, closed] = [await newTrip(), await started(), await started(), await started()];
      const load = loadBody(fleet);
      await loaded(fleet.owner, moving.id, load);
      await ok(await patchTrip(fleet.owner, measured.id, { odometerStartKm: 1000 }));
      await closeByDriver(closed.id);
      return { waiting, moving, load, measured, closed };
    };
    const routes: Array<{ name: string; ok: number; call: (cookie: string | undefined, prepared: Prepared) => Promise<Response> }> = [
      { name: "GET /api/trips", ok: 200, call: (cookie) => get(app, "/api/trips", cookie) },
      { name: "POST /api/trips", ok: 201, call: async (cookie) => createTrip(cookie, { truckId: fleet.trucks[0], driverId: fleet.drivers[0] }) },
      { name: "GET /api/trips/:id", ok: 200, call: (cookie, { moving }) => get(app, `/api/trips/${moving.id}`, cookie) },
      { name: "PATCH /api/trips/:id", ok: 200, call: (cookie, { waiting }) => patchTrip(cookie, waiting.id, { salaryMinor: "31000", truckId: fleet.trucks[1] }) },
      { name: "POST /api/trips/:id/start", ok: 200, call: (cookie, { waiting }) => startTrip(cookie, waiting.id) },
      { name: "POST /api/trips/:id/loads", ok: 201, call: (cookie, { moving }) => addLoad(cookie, moving.id, loadBody(fleet)) },
      { name: "PUT /api/loads/:id", ok: 200, call: (cookie, { load }) => editLoad(cookie, load.id, editBody(load, { amountMinor: "260000" })) },
      { name: "POST /api/loads/:id/cancel", ok: 200, call: (cookie, { load }) => cancelLoad(cookie, load.id) },
      // The end of a trip (closing.test.ts has the rules): closed for its driver, and confirmed.
      { name: "POST /api/trips/:id/close", ok: 200, call: (cookie, { measured }) => postJson(app, `/api/trips/${measured.id}/close`, { odometerEndKm: 2000 }, cookie) },
      { name: "POST /api/trips/:id/confirm", ok: 200, call: (cookie, { closed }) => postJson(app, `/api/trips/${closed.id}/confirm`, { salaryDocumentId: uuid(), revaluationDocumentId: uuid() }, cookie) },
      // The odometer the driver typed: agreed with, or sent back (road.test.ts has the rules).
      { name: "POST /api/trips/:id/odometer/confirm", ok: 200, call: (cookie, { measured }) => postJson(app, `/api/trips/${measured.id}/odometer/confirm`, undefined, cookie) },
      { name: "POST /api/trips/:id/odometer/reject", ok: 200, call: (cookie, { measured }) => postJson(app, `/api/trips/${measured.id}/odometer/reject`, { which: "start" }, cookie) },
      { name: "POST /api/trips/:id/called", ok: 200, call: (cookie, { measured }) => postJson(app, `/api/trips/${measured.id}/called`, undefined, cookie) },
      { name: "POST /api/trips/build", ok: 201, call: async (cookie) => buildTrip(cookie, { truckId: (await newTruck(fleet.id)).id, driverId: await newDriver(fleet.id, "Собран"), load: loadBody(fleet), advances: [] }) },
      { name: "POST /api/trips/:id/advances", ok: 200, call: (cookie, { moving }) => postJson(app, `/api/trips/${moving.id}/advances`, { advances: [{ id: uuid(), currency: "USD", amountMinor: "5000", from: "staff" }] }, cookie) },
      { name: "POST /api/trips/:id/unbuild", ok: 200, call: (cookie, { waiting }) => postJson(app, `/api/trips/${waiting.id}/unbuild`, undefined, cookie) },
    ];

    it("the list above is every route the server has under /api/trips and /api/loads", async () => {
      // The server's own table of routes, read from a second instance of the app on the same database.
      const direct = await buildApp({ databaseUrl: app.appDatabaseUrl });
      try {
        await direct.ready();
        const tree = direct.printRoutes({ commonPrefix: false }).split("\n");
        const methodsUnder = (prefix: string): string[] => {
          const from = tree.findIndex((line) => new RegExp(`^[├└]── ${prefix}(/| )`).test(line));
          expect(from, prefix).toBeGreaterThanOrEqual(0);
          const under = tree.slice(from + 1);
          const until = under.findIndex((line) => /^[├└]── /.test(line));
          const lines = [tree[from]!, ...under.slice(0, until === -1 ? under.length : until)];
          return lines.flatMap((line) => (/\(([A-Z, ]+)\)/.exec(line)?.[1] ?? "").split(", ").filter((method) => method !== "" && method !== "HEAD"));
        };

        // And two more, which are the admin's alone: PUT /api/trips/:id/salary, the correction of the salary of a confirmed trip
        // (closing.test.ts), and POST /api/trips/:id/driver-expenses, the expense a driver forgot (forgotten-expense.test.ts).
        expect([...methodsUnder("/api/trips"), ...methodsUnder("/api/loads")].sort()).toEqual([...routes.map((route) => route.name.split(" ")[0]), "PUT", "POST"].sort());
      } finally {
        await direct.close();
      }
    });

    it.each(routes)("$name: the owner and the admin", async (route) => {
      for (const cookie of [fleet.owner, fleet.admin]) {
        const response = await route.call(cookie, await prepare());
        expect((await response.json()).error).toBeUndefined();
        expect(response.status).toBe(route.ok);
      }
    });

    it.each(routes)("$name: nobody without a session (401), not a driver and not the office (403); nothing changes", async (route) => {
      const prepared = await prepare();
      const before = await everything(fleet.id);

      await refused(await route.call(undefined, prepared), 401, "unauthorized");
      await refused(await route.call("safar_session=not-a-session", prepared), 401, "unauthorized");
      await refused(await route.call(fleet.driver, prepared), 403, "forbidden");
      await refused(await route.call(fleet.office, prepared), 403, "forbidden");

      expect(await everything(fleet.id)).toEqual(before);
    });

    it("a request that changes a trip from another site is refused, whoever is signed in", async () => {
      const { waiting, moving } = await prepare();
      const before = await everything(fleet.id);
      const evil = { origin: "https://evil.example" };

      await refused(await postJson(app, "/api/trips", { truckId: fleet.trucks[0], driverId: fleet.drivers[0] }, fleet.owner, evil), 403, "forbidden");
      await refused(await postJson(app, `/api/trips/${waiting.id}/start`, {}, fleet.owner, evil), 403, "forbidden");
      await refused(await patchJson(app, `/api/trips/${waiting.id}`, { salaryMinor: "1" }, fleet.owner, evil), 403, "forbidden");
      await refused(await postJson(app, `/api/trips/${moving.id}/loads`, loadBody(fleet), fleet.owner, evil), 403, "forbidden");

      expect(await everything(fleet.id)).toEqual(before);
      expect((await postJson(app, `/api/trips/${waiting.id}/start`, {}, fleet.owner, { origin: app.baseUrl })).status).toBe(200);
    });
  });

  describe("a new trip", () => {
    it("is created with the next number of the company and no salary: the card of the driver proposes none (docs/spec.md, section 17)", async () => {
      const company = await newFleet("Numbers");

      const first = (await ok<{ trip: Trip }>(await createTrip(company.owner, { truckId: company.trucks[0], driverId: company.drivers[0] }), 201)).trip;
      const second = (await ok<{ trip: Trip }>(await createTrip(company.admin, { truckId: company.trucks[1], driverId: company.drivers[1] }), 201)).trip;

      expect(first).toEqual({
        id: expect.any(Number),
        number: 1,
        status: "created",
        truck: { id: company.trucks[0], plate: company.plates[0] },
        driver: { id: company.drivers[0], name: "Сардор" },
        // The owner says the salary when he confirms the trip.
        salaryMinor: "0",
        odometerStartKm: null,
        odometerEndKm: null,
        startedOn: null,
        closedAt: null,
        confirmedAt: null,
        createdAt: expect.any(String),
        loadsCount: 0,
        route: [],
        quietDays: null,
        waits: null,
        totals: { incomeUsdMinor: "0", expensesUsdMinor: "0", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "0" },
      });
      expect(second).toMatchObject({ number: 2, salaryMinor: "0", driver: { name: "Бобур" } });
      expect(await app.query("SELECT created_by::int AS created_by FROM trips WHERE id = $1", [first.id])).toEqual([{ created_by: company.ownerUserId }]);
    });

    it("takes the number, the salary and the odometer a person gives, and counts on from the highest number", async () => {
      const company = await newFleet("Given");
      const body = { truckId: company.trucks[0], driverId: company.drivers[0] };

      const given = (await ok<{ trip: Trip }>(await createTrip(company.owner, { ...body, number: 40, salaryMinor: "45050", odometerStartKm: 123456 }), 201)).trip;
      const free = (await ok<{ trip: Trip }>(await createTrip(company.owner, { ...body, salaryMinor: "0" }), 201)).trip;
      const earlier = (await ok<{ trip: Trip }>(await createTrip(company.owner, { ...body, number: 7, odometerStartKm: null }), 201)).trip;

      expect(given).toMatchObject({ number: 40, salaryMinor: "45050", odometerStartKm: 123456 });
      expect(free).toMatchObject({ number: 41, salaryMinor: "0" });
      expect(earlier).toMatchObject({ number: 7, odometerStartKm: null });
      expect((await listOf(company.owner)).nextNumber).toBe(42);
      // A number that is taken is said so; nothing is written.
      await refused(await createTrip(company.owner, { ...body, number: 40 }), 409, "number_taken");
      expect(await count("SELECT 1 FROM trips WHERE company_id = $1", [company.id])).toBe(3);
    });

    it("ten created at the same moment get ten numbers in a row", async () => {
      const company = await newFleet("Race");
      await ok(await createTrip(company.owner, { truckId: company.trucks[0], driverId: company.drivers[0], number: 100 }), 201);

      const responses = await Promise.all(Array.from({ length: 10 }, (_none, index) => createTrip(index % 2 === 0 ? company.owner : company.admin, { truckId: company.trucks[index % 3], driverId: company.drivers[index % 3] })));

      const numbers: number[] = [];
      for (const response of responses) numbers.push((await ok<{ trip: Trip }>(response, 201)).trip.number);
      expect(numbers.sort((a, b) => a - b)).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
      expect(await count("SELECT 1 FROM trips WHERE company_id = $1", [company.id])).toBe(11);
    });

    it("needs a truck and a driver of the company that are in use", async () => {
      const company = await newFleet("Refs");
      const body = { truckId: company.trucks[0], driverId: company.drivers[0] };
      await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [company.trucks[2]]);
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [company.drivers[2]]);

      await refused(await createTrip(company.owner, { ...body, truckId: 999_999 }), 404, "not_found");
      await refused(await createTrip(company.owner, { ...body, driverId: 999_999 }), 404, "not_found");
      await refused(await createTrip(company.owner, { ...body, truckId: fleet.trucks[0] }), 404, "not_found");
      await refused(await createTrip(company.owner, { ...body, driverId: fleet.drivers[0] }), 404, "not_found");
      await refused(await createTrip(company.owner, { ...body, truckId: company.trucks[2] }), 409, "inactive");
      await refused(await createTrip(company.owner, { ...body, driverId: company.drivers[2] }), 409, "inactive");

      expect(await count("SELECT 1 FROM trips WHERE company_id = $1", [company.id])).toBe(0);
    });

    it("400 bad_request: a body that is not the form", async () => {
      const body = { truckId: fleet.trucks[0], driverId: fleet.drivers[0] };
      const before = await count("SELECT 1 FROM trips WHERE company_id = $1", [fleet.id]);
      const bad: unknown[] = [
        undefined,
        {},
        { truckId: fleet.trucks[0] },
        { driverId: fleet.drivers[0] },
        { ...body, truckId: "1" },
        { ...body, driverId: 0 },
        { ...body, driverId: 1.5 },
        { ...body, number: 0 },
        { ...body, number: 1_000_000 },
        { ...body, number: "7" },
        { ...body, number: null },
        { ...body, salaryMinor: 30000 },
        { ...body, salaryMinor: "-1" },
        { ...body, salaryMinor: "300.00" },
        { ...body, salaryMinor: "030000" },
        // Above what the card of a driver takes: a hundred million dollars.
        { ...body, salaryMinor: "10000000001" },
        { ...body, odometerStartKm: -1 },
        { ...body, odometerStartKm: "100" },
        { ...body, odometerStartKm: 10_000_000 },
        { ...body, status: "in_transit" },
        { ...body, note: "free text" },
      ];

      for (const item of bad) await refused(await createTrip(fleet.owner, item as object), 400, "bad_request");

      expect(await count("SELECT 1 FROM trips WHERE company_id = $1", [fleet.id])).toBe(before);
    });
  });

  describe("the list of trips", () => {
    let company: Fleet;
    let trips: Trip[];

    beforeAll(async () => {
      company = await newFleet("List");
      trips = [];
      for (let index = 0; index < 5; index++) trips.push(await newTrip(company));
      // The second and the fourth are on their way; the fourth has a load and an expense.
      await ok(await startTrip(company.owner, trips[1]!.id));
      await ok(await startTrip(company.owner, trips[3]!.id, { startedOn: "2026-11-24" }));
      await loaded(company.owner, trips[3]!.id, loadBody(company));
      await ok(await spend(company.owner, expenseBody(company, trips[3]!.id)), 201);
    });

    it("is newest first, each trip with its truck, its driver, its loads and its figures from the journal", async () => {
      const list = await listOf(company.owner);

      expect(list.trips.map((trip) => trip.number)).toEqual([5, 4, 3, 2, 1]);
      expect(list.nextBefore).toBeNull();
      expect(list.nextNumber).toBe(6);
      expect(list.trips[1]).toMatchObject({
        id: trips[3]!.id,
        status: "in_transit",
        startedOn: "2026-11-24",
        truck: trips[3]!.truck,
        driver: trips[3]!.driver,
        loadsCount: 1,
        totals: { incomeUsdMinor: "250000", expensesUsdMinor: "5000", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "245000" },
      });
      expect(list.trips[0]).toMatchObject({ status: "created", startedOn: null, loadsCount: 0, totals: { profitUsdMinor: "0" } });
      // The admin sees the same.
      expect(await listOf(company.admin)).toEqual(list);
    });

    it("is narrowed to a status, or to several", async () => {
      expect((await listOf(company.owner, "?status=in_transit")).trips.map((trip) => trip.number)).toEqual([4, 2]);
      expect((await listOf(company.owner, "?status=created")).trips.map((trip) => trip.number)).toEqual([5, 3, 1]);
      expect((await listOf(company.owner, "?status=created,in_transit")).trips.map((trip) => trip.number)).toEqual([5, 4, 3, 2, 1]);
      expect((await listOf(company.owner, "?status=confirmed")).trips).toEqual([]);
      expect((await listOf(company.owner, "?status=closed_by_driver,confirmed")).trips).toEqual([]);
    });

    it("is read page by page with the cursor of the page before, without a gap or a repeat", async () => {
      const first = await listOf(company.owner, "?limit=2");
      const second = await listOf(company.owner, `?limit=2&before=${first.nextBefore}`);
      const third = await listOf(company.owner, `?limit=2&before=${second.nextBefore}`);

      expect(first.trips.map((trip) => trip.number)).toEqual([5, 4]);
      expect(second.trips.map((trip) => trip.number)).toEqual([3, 2]);
      expect(third.trips.map((trip) => trip.number)).toEqual([1]);
      expect(first.nextBefore).toBe(String(first.trips[1]!.id));
      expect(third.nextBefore).toBeNull();
      // The cursor and the status together.
      const moving = await listOf(company.owner, "?status=in_transit&limit=1");
      expect((await listOf(company.owner, `?status=in_transit&limit=1&before=${moving.nextBefore}`)).trips.map((trip) => trip.number)).toEqual([2]);
    });

    it("refuses a query that is not one", async () => {
      for (const query of ["?status=lost", "?status=created,", "?status=", "?limit=0", "?limit=201", "?limit=ten", "?before=abc", "?before=0", "?page=2"]) {
        await refused(await get(app, `/api/trips${query}`, company.owner), 400, "bad_request");
      }
    });
  });

  describe("a change to a trip", () => {
    it("the truck and the driver change while the trip is created and nothing names it", async () => {
      const trip = await newTrip();

      const changed = (await ok<{ trip: Trip }>(await patchTrip(fleet.owner, trip.id, { truckId: fleet.trucks[1], driverId: fleet.drivers[1] }))).trip;

      expect(changed).toMatchObject({ id: trip.id, number: trip.number, truck: { id: fleet.trucks[1], plate: fleet.plates[1] }, driver: { id: fleet.drivers[1], name: "Бобур" }, salaryMinor: trip.salaryMinor });
      // The history keeps who drove what before.
      const history = await app.query<{ before: string; after: string; user_id: number }>("SELECT before ->> 'truck_id' AS before, after ->> 'truck_id' AS after, user_id::int AS user_id FROM audit_log WHERE table_name = 'trips' AND row_id = $1 AND before IS NOT NULL", [String(trip.id)]);
      expect(history).toEqual([{ before: String(trip.truck.id), after: String(fleet.trucks[1]), user_id: fleet.ownerUserId }]);
    });

    it("409 wrong_status: the truck or the driver of a trip that has started", async () => {
      const trip = await started();

      await refused(await patchTrip(fleet.owner, trip.id, { truckId: fleet.trucks[1] }), 409, "wrong_status");
      await refused(await patchTrip(fleet.admin, trip.id, { driverId: fleet.drivers[1] }), 409, "wrong_status");
      await refused(await patchTrip(fleet.admin, trip.id, { salaryMinor: "1", driverId: fleet.drivers[1] }), 409, "wrong_status");

      // The crew that is there already is no change: the rest of the request goes through.
      const same = (await ok<{ trip: Trip }>(await patchTrip(fleet.owner, trip.id, { truckId: trip.truck.id, driverId: trip.driver.id, salaryMinor: "35000" }))).trip;
      expect(same).toMatchObject({ truck: trip.truck, driver: trip.driver, salaryMinor: "35000", status: "in_transit" });
    });

    it("409 trip_in_use: the truck of a created trip that a load or an expense already names, cancelled or not", async () => {
      const trip = await newTrip();
      const load = loadBody(fleet);
      await loaded(fleet.owner, trip.id, load);

      await refused(await patchTrip(fleet.owner, trip.id, { truckId: fleet.trucks[1] }), 409, "trip_in_use");
      await ok(await cancelLoad(fleet.owner, load.id));
      // The cancelled accrual and its reversal were posted against this truck: they stay what they were.
      await refused(await patchTrip(fleet.owner, trip.id, { truckId: fleet.trucks[1] }), 409, "trip_in_use");
      expect((await detailOf(fleet.owner, trip.id)).trip.truck).toEqual(trip.truck);
      // Nothing names the driver of the trip (a cash expense has none): the driver still changes.
      expect((await ok<{ trip: Trip }>(await patchTrip(fleet.owner, trip.id, { driverId: fleet.drivers[1] }))).trip.driver.id).toBe(fleet.drivers[1]);
    });

    it("the salary, the number and the odometer change until the trip is confirmed", async () => {
      const trip = await started();
      const taken = await newTrip();

      const moving = (await ok<{ trip: Trip }>(await patchTrip(fleet.owner, trip.id, { salaryMinor: "40000", odometerStartKm: 250000, number: trip.number + 5000 }))).trip;
      expect(moving).toMatchObject({ salaryMinor: "40000", odometerStartKm: 250000, number: trip.number + 5000 });
      await refused(await patchTrip(fleet.owner, trip.id, { number: taken.number }), 409, "number_taken");

      await closeByDriver(trip.id);
      // The reading at the start is still corrected; it is no longer emptied, now that a trip is closed with both readings (closing.test.ts).
      expect((await ok<{ trip: Trip }>(await patchTrip(fleet.admin, trip.id, { salaryMinor: "0", odometerStartKm: 250100 }))).trip).toMatchObject({ status: "closed_by_driver", salaryMinor: "0", odometerStartKm: 250100 });

      await confirm(trip.id);
      await refused(await patchTrip(fleet.admin, trip.id, { salaryMinor: "40000" }), 409, "wrong_status");
      await refused(await patchTrip(fleet.owner, trip.id, { number: 9 }), 409, "wrong_status");
      expect((await detailOf(fleet.owner, trip.id)).trip).toMatchObject({ status: "confirmed", salaryMinor: "0", number: trip.number + 5000 });
    });

    it("409 number_taken, and no deadlock: two trips that take each other's numbers at the same moment", async () => {
      const [one, two] = [await newTrip(), await newTrip()];
      // The change to the second trip as it stands half way: its row is changed and not committed yet. A request
      // cannot be held at that point, so a transaction of the test plays it.
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query("UPDATE trips SET number = $2 WHERE id = $1", [two.id, 900_000 + two.number]);
        // The first trip asks for the number of the second.
        const asked = patchTrip(fleet.owner, one.id, { number: two.number });
        let answered = false;
        void asked.then(() => (answered = true));
        // Until it is answered, or stands in the database waiting for the row of the second trip.
        for (let attempt = 0; attempt < 200 && !answered; attempt++) {
          const waiting = await app.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE trips SET number%'");
          if (waiting.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // And the second trip asks for the number of the first: it has it, so this is refused. Were the first
        // request waiting here, the two would wait for each other, and the database would fail one of them.
        await expect(other.query("UPDATE trips SET number = $2 WHERE id = $1", [two.id, one.number])).rejects.toMatchObject({ code: "23505", constraint: "trips_number_key" });
        await other.query("ROLLBACK");

        await refused(await asked, 409, "number_taken");
      } finally {
        await other.query("ROLLBACK").catch(() => {});
        other.release();
      }
      expect((await detailOf(fleet.owner, one.id)).trip.number).toBe(one.number);
      expect((await detailOf(fleet.owner, two.id)).trip.number).toBe(two.number);

      // The same through the routes alone, both at once, a few times over: each is told the number is taken.
      for (let round = 0; round < 5; round++) {
        const answers = await Promise.all([patchTrip(fleet.owner, one.id, { number: two.number }), patchTrip(fleet.admin, two.id, { number: one.number })]);
        for (const answer of answers) await refused(answer, 409, "number_taken");
      }
    });

    it("400 bad_request: an odometer at the start above the one the driver closed the trip with", async () => {
      const trip = (await ok<{ trip: Trip }>(await startTrip(fleet.owner, (await newTrip()).id, { odometerStartKm: 250_000 }))).trip;
      // The driver closes the trip with the odometer at its end, as ticket 11 will.
      await app.query("UPDATE trips SET status = 'closed_by_driver', closed_at = now(), odometer_end_km = 251_800 WHERE id = $1", [trip.id]);

      await refused(await patchTrip(fleet.admin, trip.id, { odometerStartKm: 251_801 }), 400, "bad_request");
      await refused(await patchTrip(fleet.admin, trip.id, { salaryMinor: "1", odometerStartKm: 9_999_999 }), 400, "bad_request");
      expect((await detailOf(fleet.owner, trip.id)).trip).toMatchObject({ odometerStartKm: 250_000, odometerEndKm: 251_800, salaryMinor: trip.salaryMinor });
      // Up to the end it may be corrected.
      expect((await ok<{ trip: Trip }>(await patchTrip(fleet.admin, trip.id, { odometerStartKm: 251_800 }))).trip.odometerStartKm).toBe(251_800);
    });

    it("needs a truck and a driver that are there and in use; 400 for a body that is not the form", async () => {
      const trip = await newTrip();
      const [spare, retired] = [await newTruck(fleet.id), await newDriver(fleet.id, "Ушёл")];
      await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [spare.id]);
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [retired]);

      await refused(await patchTrip(fleet.owner, trip.id, { truckId: 999_999 }), 404, "not_found");
      await refused(await patchTrip(fleet.owner, trip.id, { truckId: rival.trucks[0] }), 404, "not_found");
      await refused(await patchTrip(fleet.owner, trip.id, { driverId: rival.drivers[0] }), 404, "not_found");
      await refused(await patchTrip(fleet.owner, trip.id, { truckId: spare.id }), 409, "inactive");
      await refused(await patchTrip(fleet.owner, trip.id, { driverId: retired }), 409, "inactive");
      await refused(await patchTrip(fleet.owner, 999_999, { salaryMinor: "1" }), 404, "not_found");
      for (const body of [{}, { status: "in_transit" }, { salaryMinor: 1 }, { number: 0 }, { truckId: null }, { startedOn: TODAY }, { odometerStartKm: 1.5 }]) {
        await refused(await patchTrip(fleet.owner, trip.id, body), 400, "bad_request");
      }
      await refused(await patchJson(app, "/api/trips/abc", { salaryMinor: "1" }, fleet.owner), 400, "bad_request");
      expect((await detailOf(fleet.owner, trip.id)).trip).toEqual(trip);
    });
  });

  describe("the start of a trip", () => {
    it("sends a created trip on its way: today unless a day is said, with the odometer when it is said", async () => {
      const [first, second, third] = [await newTrip(), await newTrip(fleet, { odometerStartKm: 100 }), await newTrip()];

      const today = (await ok<{ trip: Trip }>(await startTrip(fleet.owner, first.id))).trip;
      const earlier = (await ok<{ trip: Trip }>(await startTrip(fleet.admin, second.id, { startedOn: "2026-11-20" }))).trip;
      const measured = (await ok<{ trip: Trip }>(await startTrip(fleet.owner, third.id, { startedOn: TODAY, odometerStartKm: 412000 }))).trip;

      expect(today).toMatchObject({ id: first.id, status: "in_transit", startedOn: TODAY, odometerStartKm: null });
      // The odometer typed when the trip was created stays when the start says none.
      expect(earlier).toMatchObject({ status: "in_transit", startedOn: "2026-11-20", odometerStartKm: 100 });
      expect(measured).toMatchObject({ status: "in_transit", startedOn: TODAY, odometerStartKm: 412000 });
    });

    it("works without a body at all", async () => {
      const trip = await newTrip();

      const response = await fetch(`${app.baseUrl}/api/trips/${trip.id}/start`, { method: "POST", headers: { cookie: fleet.owner } });

      expect((await ok<{ trip: Trip }>(response)).trip).toMatchObject({ status: "in_transit", startedOn: TODAY });
    });

    it("409 wrong_status: a trip that is not waiting to start", async () => {
      const trip = await started();
      const before = (await detailOf(fleet.owner, trip.id)).trip;

      await refused(await startTrip(fleet.owner, trip.id), 409, "wrong_status");
      await refused(await startTrip(fleet.owner, trip.id, { startedOn: "2026-11-01" }), 409, "wrong_status");
      expect((await detailOf(fleet.owner, trip.id)).trip).toEqual(before);
      await closeByDriver(trip.id);
      await refused(await startTrip(fleet.owner, trip.id), 409, "wrong_status");
      await confirm(trip.id);
      await refused(await startTrip(fleet.admin, trip.id), 409, "wrong_status");
    });

    it("409 truck_busy and driver_busy: the truck or the driver has a trip on the road", async () => {
      const company = await newFleet("Busy");
      const create = async (truck: number, driver: number) => (await ok<{ trip: Trip }>(await createTrip(company.owner, { truckId: company.trucks[truck], driverId: company.drivers[driver] }), 201)).trip;
      const [moving, sameTruck, sameDriver, both] = [await create(0, 0), await create(0, 1), await create(1, 0), await create(0, 0)];
      await ok(await startTrip(company.owner, moving.id));

      await refused(await startTrip(company.owner, sameTruck.id), 409, "truck_busy");
      await refused(await startTrip(company.owner, sameDriver.id), 409, "driver_busy");
      // Both are busy: one of the two is said.
      const answer = await startTrip(company.owner, both.id);
      expect(answer.status).toBe(409);
      expect(["truck_busy", "driver_busy"]).toContain((await answer.json()).error);
      expect((await listOf(company.owner, "?status=in_transit")).trips.map((trip) => trip.id)).toEqual([moving.id]);

      // A new trip starts while the last one waits for the owner (spec 6): the truck and the driver are free again.
      await closeByDriver(moving.id);
      expect((await ok<{ trip: Trip }>(await startTrip(company.owner, both.id))).trip.status).toBe("in_transit");
      await refused(await startTrip(company.owner, sameTruck.id), 409, "truck_busy");
    });

    it("two trips of one truck started at the same moment: one goes, the other is truck_busy", async () => {
      const company = await newFleet("Starts");
      const trips: Trip[] = [];
      for (const driver of [0, 1, 2]) trips.push((await ok<{ trip: Trip }>(await createTrip(company.owner, { truckId: company.trucks[0], driverId: company.drivers[driver] }), 201)).trip);

      const responses = await Promise.all(trips.map((trip, index) => startTrip(index === 1 ? company.admin : company.owner, trip.id)));

      const answers = await Promise.all(responses.map(async (response) => `${response.status} ${(await response.json()).error ?? "ok"}`));
      expect(answers.sort()).toEqual(["200 ok", "409 truck_busy", "409 truck_busy"]);
      expect(await count("SELECT 1 FROM trips WHERE company_id = $1 AND status = 'in_transit'", [company.id])).toBe(1);

      // And the same trip started twice at the same moment: it starts once.
      const again = await newTrip(company);
      const twice = await Promise.all([startTrip(company.owner, again.id), startTrip(company.admin, again.id)]);
      expect(twice.map((response) => response.status).sort()).toEqual([200, 409]);
      await refused(twice.find((response) => response.status === 409)!, 409, "wrong_status");
    });

    it("409 future_date for a day after today; 400 for a day that is no day; 404 for a trip that is not there", async () => {
      const trip = await newTrip();

      await refused(await startTrip(fleet.owner, trip.id, { startedOn: TOMORROW }), 409, "future_date");
      for (const body of [{ startedOn: "2026-02-30" }, { startedOn: "26.11.2026" }, { startedOn: "" }, { odometerStartKm: -5 }, { odometerStartKm: null }, { status: "in_transit" }, { truckId: 1 }]) {
        await refused(await startTrip(fleet.owner, trip.id, body), 400, "bad_request");
      }
      await refused(await startTrip(fleet.owner, 999_999), 404, "not_found");
      await refused(await postJson(app, "/api/trips/0/start", {}, fleet.owner), 400, "bad_request");
      expect((await detailOf(fleet.owner, trip.id)).trip).toEqual(trip);
    });
  });

  describe("the page of a trip", () => {
    it("shows the trip, its loads that stand, its expenses and its figures", async () => {
      const trip = await started();
      const load = loadBody(fleet, { currency: "UZS", amountMinor: "4000000000", loadDate: "2026-11-25", fromCityId: fleet.cities[1], toCityId: fleet.cities[2], clientId: fleet.clients[1] });
      const cancelled = loadBody(fleet);
      await loaded(fleet.owner, trip.id, load);
      await loaded(fleet.owner, trip.id, cancelled);
      await ok(await cancelLoad(fleet.owner, cancelled.id));
      const tolls = expenseBody(fleet, trip.id, { currency: "RUB", amountMinor: "1234567" });
      await ok(await spend(fleet.owner, tolls), 201);

      const detail = await detailOf(fleet.admin, trip.id);

      expect(detail.trip).toMatchObject({ id: trip.id, status: "in_transit", loadsCount: 1 });
      expect(detail.loads).toEqual([
        {
          id: load.id,
          tripId: trip.id,
          documentId: load.documentId,
          client: { id: fleet.clients[1], name: "Клиент Два" },
          fromCity: { id: fleet.cities[1], nameRu: "Москва", nameUz: "Moskva" },
          toCity: { id: fleet.cities[2], nameRu: "Алматы", nameUz: "Almati" },
          loadDate: "2026-11-25",
          currency: "UZS",
          amountMinor: "4000000000",
          // 40 000 000.00 UZS at 12 700 are 3 149.606... dollars.
          usdMinor: "314961",
          paidMinor: "0",
          paymentStatus: "unpaid",
          hiddenAt: null,
          dispatcher: null,
        },
      ]);
      expect(detail.expenses).toEqual([
        {
          id: tolls.expenseId,
          documentId: tolls.id,
          docDate: TODAY,
          category: { id: fleet.category["Платные дороги"], nameRu: "Платные дороги", nameUz: expect.any(String), parent: { id: fleet.category["Дорога и граница"], nameRu: "Дорога и граница", nameUz: expect.any(String) }, systemCode: null },
          paidFrom: "cash",
          // An expense of the cash desk: nobody's wallet, no proof asked, no fuel fields.
          driver: null,
          scope: "trip",
          trip: { id: trip.id, number: trip.number },
          truck: { id: trip.truck.id, plate: trip.truck.plate },
          loadId: null,
          currency: "RUB",
          amountMinor: "1234567",
          // 12 345.67 RUB at 95.37 are 129.45 dollars.
          usdMinor: "12945",
          proofStatus: "not_required",
          proofCount: 0,
          fuel: null,
          country: null,
          note: null,
          createdAt: expect.any(String),
          createdBy: expect.any(String),
          hiddenAt: null,
        },
      ]);
      // Nothing was exchanged on this trip.
      expect(detail.exchanges).toEqual([]);
      expect(detail.totals).toEqual({ incomeUsdMinor: "314961", expensesUsdMinor: "12945", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "302016" });
      expect(detail.trip.totals).toEqual(detail.totals);
      expect(detail).toMatchObject({ today: TODAY, closedThrough: null });
    });

    it("404 for a trip that is not there, 400 for an id that is none", async () => {
      await refused(await get(app, "/api/trips/999999", fleet.owner), 404, "not_found");
      await refused(await get(app, "/api/trips/abc", fleet.owner), 400, "bad_request");
    });

    it("counts the salary and the exchange difference of the trip once the journal has them", async () => {
      // What tickets 10 and 11 will post, written here the way they will: a salary accrual and the loss of an exchange.
      const trip = await started();
      await loaded(fleet.owner, trip.id, loadBody(fleet));
      const [salary, exchange] = [uuid(), uuid()];
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id) VALUES ($1, $2, 'salary_accrual', $3, $4, $5), ($6, $2, 'exchange', $3, $4, $5)", [salary, fleet.id, TODAY, trip.id, trip.truck.id, exchange]);
        await client.query(
          `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, trip_id, truck_id, category_id) VALUES
             ($1, $2, 'expense', 'USD', 30000, 1, 30000, NULL, $4, $5, $7), ($1, $2, 'driver_payable', 'USD', -30000, 1, -30000, $6, $4, NULL, NULL),
             ($1, $3, 'fx_difference', 'USD', 526, 1, 526, NULL, $4, $5, NULL), ($1, $3, 'driver_wallet', 'USD', -526, 1, -526, $6, NULL, NULL, NULL)`,
          [fleet.id, salary, exchange, trip.id, trip.truck.id, trip.driver.id, fleet.category["Зарплата"]],
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      // 2 500.00 of income, 300.00 of salary, 5.26 lost on an exchange.
      expect((await detailOf(fleet.owner, trip.id)).totals).toEqual({ incomeUsdMinor: "250000", expensesUsdMinor: "0", salaryUsdMinor: "30000", fxUsdMinor: "526", profitUsdMinor: "219474" });
    });
  });

  describe("a load", () => {
    it("accrues the debt of its client and the income of its trip: Dr client_receivable (client, load) / Cr income (load, trip, truck)", async () => {
      const trip = await started();
      const body = loadBody(fleet, { currency: "UZS", amountMinor: "1000000000", loadDate: "2026-11-24" });

      const load = await loaded(fleet.owner, trip.id, body);

      expect(load).toMatchObject({ id: body.id, tripId: trip.id, documentId: body.documentId, loadDate: "2026-11-24", currency: "UZS", amountMinor: "1000000000", usdMinor: "79048", paymentStatus: "unpaid", hiddenAt: null });
      // 10 000 000.00 UZS at 12 650.5 are 790.48 dollars.
      expect(await linesOf(body.documentId)).toEqual([
        { account: "client_receivable", currency: "UZS", amount: "1000000000", usd: "79048", client: fleet.clients[0], trip: null, truck: null, load: body.id, category: null },
        { account: "income", currency: "UZS", amount: "-1000000000", usd: "-79048", client: null, trip: trip.id, truck: trip.truck.id, load: body.id, category: null },
      ]);
      expect(await app.query("SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day, trip_id::int AS trip, truck_id::int AS truck, created_by::int AS by FROM documents WHERE id = $1", [body.documentId])).toEqual([
        { kind: "load_accrual", day: "2026-11-24", trip: trip.id, truck: trip.truck.id, by: fleet.ownerUserId },
      ]);
      expect(await app.query("SELECT kind, trip_id::int AS trip, client_id::int AS client, accrual_document_id AS document, accrual_kind, created_by::int AS by, created_at FROM loads WHERE id = $1", [body.id])).toEqual([
        { kind: "trip", trip: trip.id, client: fleet.clients[0], document: body.documentId, accrual_kind: "load_accrual", by: fleet.ownerUserId, created_at: NOON },
      ]);
      // The mirrors hear of the accrual, once per channel.
      expect(await app.query("SELECT channel, event FROM outbox_messages WHERE document_id = $1 ORDER BY channel", [body.documentId])).toEqual([
        { channel: "sheets", event: "created" },
        { channel: "telegram", event: "created" },
      ]);
    });

    it("is taken while the trip is created as well as on the road", async () => {
      const trip = await newTrip();

      const load = await loaded(fleet.admin, trip.id, loadBody(fleet));

      expect(load.tripId).toBe(trip.id);
      expect((await detailOf(fleet.owner, trip.id)).trip).toMatchObject({ status: "created", loadsCount: 1, totals: { incomeUsdMinor: "250000", profitUsdMinor: "250000" } });
    });

    it("the same request twice is one load: 201 the first time, 200 with the same answer after it", async () => {
      const trip = await started();
      const body = loadBody(fleet);

      const first = await ok<{ load: Load }>(await addLoad(fleet.owner, trip.id, body), 201);
      const before = await everything(fleet.id);
      const second = await ok<{ load: Load }>(await addLoad(fleet.owner, trip.id, body), 200);

      expect(second).toEqual(first);
      expect(await everything(fleet.id)).toEqual(before);
      // And after the world has moved on: the client switched off, the trip closed by its driver.
      await app.query("UPDATE clients SET is_active = false WHERE id = $1", [fleet.clients[0]]);
      await closeByDriver(trip.id);
      try {
        expect(await ok<{ load: Load }>(await addLoad(fleet.owner, trip.id, body), 200)).toEqual(first);
      } finally {
        await app.query("UPDATE clients SET is_active = true WHERE id = $1", [fleet.clients[0]]);
      }
    });

    it("a double tap, both requests at the same moment, is one load too", async () => {
      const trip = await started();
      const body = loadBody(fleet);

      const responses = await Promise.all([addLoad(fleet.owner, trip.id, body), addLoad(fleet.owner, trip.id, body), addLoad(fleet.owner, trip.id, body)]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 201]);
      expect(await count("SELECT 1 FROM loads WHERE id = $1", [body.id])).toBe(1);
      expect(await count("SELECT 1 FROM entry_lines WHERE load_id = $1", [body.id])).toBe(2);
      expect((await detailOf(fleet.owner, trip.id)).totals.incomeUsdMinor).toBe("250000");
    });

    it("409 id_conflict: an id that is taken, with another content, by another load or by another document", async () => {
      const [trip, anotherTrip] = [await started(), await started()];
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const expense = expenseBody(fleet, trip.id);
      await ok(await spend(fleet.owner, expense), 201);
      const before = await everything(fleet.id);

      // The same ids, another amount, another client, another day, another trip.
      await refused(await addLoad(fleet.owner, trip.id, { ...body, amountMinor: "250001" }), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, trip.id, { ...body, clientId: fleet.clients[1] }), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, trip.id, { ...body, loadDate: "2026-11-25" }), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, anotherTrip.id, body), 409, "id_conflict");
      // The id of the load with a new document; the document of the load under a new load.
      await refused(await addLoad(fleet.owner, trip.id, { ...body, documentId: uuid() }), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, trip.id, { ...body, documentId: uuid(), clientId: fleet.clients[1] }), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, trip.id, { ...body, id: uuid() }), 409, "id_conflict");
      // The id of a document of another kind.
      await refused(await addLoad(fleet.owner, trip.id, loadBody(fleet, { documentId: expense.id })), 409, "id_conflict");

      expect(await everything(fleet.id)).toEqual(before);
    });

    it("409 wrong_status: a trip its driver has closed takes no more loads from the owner; the admin corrects it, closed and confirmed", async () => {
      const trip = await started();
      const kept = loadBody(fleet);
      await loaded(fleet.owner, trip.id, kept);
      await closeByDriver(trip.id);
      const before = await everything(fleet.id);

      const ownerTries = async () => {
        await refused(await addLoad(fleet.owner, trip.id, loadBody(fleet)), 409, "wrong_status");
        await refused(await editLoad(fleet.owner, kept.id, editBody(kept, { amountMinor: "1" })), 409, "wrong_status");
        await refused(await editLoad(fleet.owner, kept.id, editBody(kept, { toCityId: fleet.cities[2] })), 409, "wrong_status");
        await refused(await cancelLoad(fleet.owner, kept.id), 409, "wrong_status");
      };
      await ownerTries();
      expect(await everything(fleet.id)).toEqual(before);

      // After the closing only the admin corrects: a second load, the amount and the route of the first.
      const added = loadBody(fleet, { amountMinor: "40000" });
      await loaded(fleet.admin, trip.id, added);
      expect((await ok<{ load: Load }>(await editLoad(fleet.admin, kept.id, editBody(kept, { amountMinor: "260000", toCityId: fleet.cities[2] })))).load).toMatchObject({ amountMinor: "260000", toCity: { id: fleet.cities[2] } });
      expect((await detailOf(fleet.owner, trip.id)).totals).toMatchObject({ incomeUsdMinor: "300000", profitUsdMinor: "300000" });

      // And after the confirmation: the figures of the trip come from the journal, so its profit follows.
      await confirm(trip.id);
      await ownerTries();
      await ok(await cancelLoad(fleet.admin, added.id));
      const late = loadBody(fleet, { amountMinor: "1500" });
      await loaded(fleet.admin, trip.id, late);
      expect((await detailOf(fleet.owner, trip.id)).totals).toMatchObject({ incomeUsdMinor: "261500", profitUsdMinor: "261500" });
      expect((await detailOf(fleet.owner, trip.id)).loads.map((load) => load.id).sort()).toEqual([kept.id, late.id].sort());
    });

    it("needs a client and cities of the company that are in use, and a currency it works with", async () => {
      const company = await newFleet("Picks");
      const trip = await started(company);
      const [gone, far] = [await idOf("INSERT INTO clients (company_id, name, is_active) VALUES ($1, 'Ушёл', false) RETURNING id", [company.id]), await idOf("INSERT INTO cities (company_id, name_ru, name_uz, is_active) VALUES ($1, 'Нет', 'Yoq', false) RETURNING id", [company.id])];
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'BYN'", [company.id]);
      const before = await everything(company.id);
      const add = (changes: Partial<LoadBody>) => addLoad(company.owner, trip.id, loadBody(company, changes));

      await refused(await add({ clientId: 999_999 }), 404, "not_found");
      await refused(await add({ fromCityId: 999_999 }), 404, "not_found");
      await refused(await add({ toCityId: 999_999 }), 404, "not_found");
      await refused(await add({ clientId: gone }), 409, "inactive");
      await refused(await add({ fromCityId: far }), 409, "inactive");
      await refused(await add({ toCityId: far }), 409, "inactive");
      await refused(await add({ currency: "BYN" }), 409, "inactive");
      await refused(await add({ currency: "EUR" }), 400, "bad_request");
      await refused(await addLoad(company.owner, 999_999, loadBody(company)), 404, "not_found");

      expect(await everything(company.id)).toEqual(before);
    });

    it("400 bad_request: a body that is not the form", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      const before = await everything(fleet.id);
      const bad: object[] = [
        { ...body, id: undefined },
        { ...body, id: "x" },
        { ...body, id: NIL },
        { ...body, documentId: undefined },
        { ...body, documentId: NIL },
        { ...body, documentId: body.documentId.toUpperCase() },
        { ...body, clientId: undefined },
        { ...body, clientId: "1" },
        { ...body, clientId: 0 },
        { ...body, fromCityId: null },
        { ...body, toCityId: 1.5 },
        // From a city to the same city.
        { ...body, toCityId: body.fromCityId },
        { ...body, loadDate: "2026-02-30" },
        { ...body, loadDate: "26.11.2026" },
        { ...body, loadDate: undefined },
        { ...body, currency: "usd" },
        { ...body, currency: "US" },
        { ...body, amountMinor: 250000 },
        { ...body, amountMinor: "0" },
        { ...body, amountMinor: "-5" },
        { ...body, amountMinor: "2500.00" },
        { ...body, amountMinor: "1234567890123456789" },
        { ...body, tripId: trip.id },
        { ...body, comment: "хрупкое" },
        { ...body, usdMinor: "1" },
      ];

      for (const item of bad) await refused(await addLoad(fleet.owner, trip.id, item), 400, "bad_request");
      // The first five are about the ids of a new load; a correction names its load in the path.
      const existing = loadBody(fleet);
      await loaded(fleet.owner, trip.id, existing);
      for (const item of bad.slice(3)) {
        const { id: _id, ...rest } = item as LoadBody;
        await refused(await editLoad(fleet.owner, existing.id, rest), 400, "bad_request");
      }
      await refused(await editLoad(fleet.owner, "not-a-uuid", editBody(existing)), 400, "bad_request");
      await refused(await cancelLoad(fleet.owner, "not-a-uuid"), 400, "bad_request");
      await refused(await addLoad(fleet.owner, 0, body), 400, "bad_request");

      expect((await everything(fleet.id)).documents).toHaveLength(before.documents.length + 1);
      expect((await detailOf(fleet.owner, trip.id)).loads.map((load) => load.id)).toEqual([existing.id]);
    });

    it("the journal's refusals: 409 future_date, 409 no_rate, 400 for an amount worth less than half a cent", async () => {
      const trip = await started();
      const before = await everything(fleet.id);

      await refused(await addLoad(fleet.owner, trip.id, loadBody(fleet, { loadDate: TOMORROW })), 409, "future_date");
      // Tenge have no reference rate at all; soums have none before the 20th.
      await refused(await addLoad(fleet.owner, trip.id, loadBody(fleet, { currency: "KZT" })), 409, "no_rate");
      await refused(await addLoad(fleet.owner, trip.id, loadBody(fleet, { currency: "UZS", loadDate: "2026-11-19" })), 409, "no_rate");
      // 0.50 UZS at 12 700 is 0.004 of a cent.
      await refused(await addLoad(fleet.owner, trip.id, loadBody(fleet, { currency: "UZS", amountMinor: "50" })), 400, "bad_request");

      expect(await everything(fleet.id)).toEqual(before);
    });
  });

  describe("a correction of a load", () => {
    it("of its amount reverses the old accrual, writes a new one and re-points the load, which keeps its id", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const edit = editBody(body, { amountMinor: "230000", toCityId: fleet.cities[2] });

      const load = (await ok<{ load: Load }>(await editLoad(fleet.admin, body.id, edit))).load;

      expect(load).toMatchObject({ id: body.id, documentId: edit.documentId, amountMinor: "230000", usdMinor: "230000", toCity: { nameRu: "Алматы" }, hiddenAt: null });
      const documents = await app.query<{ id: string; kind: string; hidden: boolean; replaced_by: string | null; reverses: string | null }>(
        "SELECT id, kind, hidden_at IS NOT NULL AS hidden, replaced_by_document_id AS replaced_by, reverses_document_id AS reverses FROM documents WHERE trip_id = $1 ORDER BY seq",
        [trip.id],
      );
      expect(documents).toEqual([
        { id: body.documentId, kind: "load_accrual", hidden: true, replaced_by: edit.documentId, reverses: null },
        { id: expect.any(String), kind: "reversal", hidden: false, replaced_by: null, reverses: body.documentId },
        { id: edit.documentId, kind: "load_accrual", hidden: false, replaced_by: null, reverses: null },
      ]);
      // The reversal names the load, the trip and the client as the accrual did.
      expect(await linesOf(documents[1]!.id)).toEqual([
        { account: "client_receivable", currency: "USD", amount: "-250000", usd: "-250000", client: fleet.clients[0], trip: null, truck: null, load: body.id, category: null },
        { account: "income", currency: "USD", amount: "250000", usd: "250000", client: null, trip: trip.id, truck: trip.truck.id, load: body.id, category: null },
      ]);
      expect((await detailOf(fleet.owner, trip.id)).totals).toMatchObject({ incomeUsdMinor: "230000", profitUsdMinor: "230000" });
      // The history of the load keeps what it said, with who changed it.
      const history = await app.query("SELECT user_id::int AS by, before ->> 'amount_minor' AS before, after ->> 'amount_minor' AS after, after ->> 'accrual_document_id' AS document FROM audit_log WHERE table_name = 'loads' AND row_id = $1 ORDER BY id", [body.id]);
      expect(history).toEqual([
        { by: fleet.ownerUserId, before: null, after: "250000", document: body.documentId },
        { by: expect.any(Number), before: "250000", after: "230000", document: edit.documentId },
      ]);
      // The mirrors: the old accrual hidden, the new one created.
      expect(await app.query("SELECT event, count(*)::int AS n FROM outbox_messages WHERE document_id IN ($1, $2) GROUP BY event ORDER BY event", [body.documentId, edit.documentId])).toEqual([
        { event: "created", n: 4 },
        { event: "hidden", n: 2 },
      ]);
    });

    it("of its currency or its day goes through the journal the same way", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);

      const inSoums = (await ok<{ load: Load }>(await editLoad(fleet.owner, body.id, editBody(body, { currency: "UZS", amountMinor: "4000000000" })))).load;
      // Today the rate is 12 700.
      expect(inSoums).toMatchObject({ currency: "UZS", amountMinor: "4000000000", usdMinor: "314961", loadDate: TODAY });
      // Moved to a day of another rate: the load is valued at that day.
      const moved = (await ok<{ load: Load }>(await editLoad(fleet.owner, body.id, editBody(body, { currency: "UZS", amountMinor: "4000000000", loadDate: "2026-11-21" })))).load;
      expect(moved).toMatchObject({ loadDate: "2026-11-21", usdMinor: "316193" });
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE id = $1", [moved.documentId])).toEqual([{ day: "2026-11-21", valued: "2026-11-21" }]);
      expect((await detailOf(fleet.owner, trip.id)).totals.incomeUsdMinor).toBe("316193");
    });

    it("of its route alone writes no document: the row changes, and the history keeps what it said", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const journal = await count("SELECT 1 FROM documents WHERE company_id = $1", [fleet.id]);
      const edit = editBody(body, { fromCityId: fleet.cities[2], toCityId: fleet.cities[0] });

      const load = (await ok<{ load: Load }>(await editLoad(fleet.admin, body.id, edit))).load;

      expect(load).toMatchObject({ documentId: body.documentId, fromCity: { nameRu: "Алматы" }, toCity: { nameRu: "Ташкент" }, amountMinor: "250000" });
      expect(await count("SELECT 1 FROM documents WHERE company_id = $1", [fleet.id])).toBe(journal);
      expect(await count("SELECT 1 FROM documents WHERE id = $1", [edit.documentId])).toBe(0);
      const history = await app.query("SELECT before ->> 'from_city_id' AS before, after ->> 'from_city_id' AS after FROM audit_log WHERE table_name = 'loads' AND row_id = $1 AND before IS NOT NULL", [body.id]);
      expect(history).toEqual([{ before: String(fleet.cities[0]), after: String(fleet.cities[2]) }]);
      // Nothing changed: nothing is written, not even history.
      await ok(await editLoad(fleet.admin, body.id, editBody(body, { fromCityId: fleet.cities[2], toCityId: fleet.cities[0] })));
      expect(await count("SELECT 1 FROM audit_log WHERE table_name = 'loads' AND row_id = $1", [body.id])).toBe(2);
    });

    it("409 client_fixed: a load does not go to another client; that is a cancellation and a new load", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const before = await everything(fleet.id);

      await refused(await editLoad(fleet.owner, body.id, editBody(body, { clientId: fleet.clients[1] })), 409, "client_fixed");
      await refused(await editLoad(fleet.admin, body.id, editBody(body, { clientId: fleet.clients[1], amountMinor: "1" })), 409, "client_fixed");
      await refused(await editLoad(fleet.admin, body.id, editBody(body, { clientId: 999_999 })), 409, "client_fixed");

      expect(await everything(fleet.id)).toEqual(before);
    });

    it("asked twice with the same new document is one correction; with another content it is id_conflict", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const edit = editBody(body, { amountMinor: "230000" });

      const first = await ok<{ load: Load }>(await editLoad(fleet.owner, body.id, edit));
      const before = await everything(fleet.id);
      const second = await ok<{ load: Load }>(await editLoad(fleet.owner, body.id, edit));

      expect(second).toEqual(first);
      expect(await everything(fleet.id)).toEqual(before);
      await refused(await editLoad(fleet.owner, body.id, { ...edit, amountMinor: "240000" }), 409, "id_conflict");
      // A new document whose id is taken: by the first accrual, by a document of another form.
      await refused(await editLoad(fleet.owner, body.id, { ...edit, documentId: body.documentId, amountMinor: "240000" }), 409, "id_conflict");
      expect(await everything(fleet.id)).toEqual(before);
    });

    it("two corrections of one load at the same moment go one after the other: both are in the chain", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const [one, two] = [editBody(body, { amountMinor: "100000" }), editBody(body, { amountMinor: "200000" })];

      const responses = await Promise.all([editLoad(fleet.owner, body.id, one), editLoad(fleet.admin, body.id, two)]);

      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const last = (await detailOf(fleet.owner, trip.id)).loads[0]!;
      expect(["100000", "200000"]).toContain(last.amountMinor);
      expect((await detailOf(fleet.owner, trip.id)).totals.incomeUsdMinor).toBe(last.amountMinor);
      expect(await count("SELECT 1 FROM documents WHERE trip_id = $1 AND kind = 'load_accrual'", [trip.id])).toBe(3);
      expect(await count("SELECT 1 FROM documents WHERE trip_id = $1 AND kind = 'load_accrual' AND hidden_at IS NULL", [trip.id])).toBe(1);
    });

    it("what it changes must be allowed now; what it leaves as it was is not asked again", async () => {
      const company = await newFleet("Kept");
      const trip = await started(company);
      const body = loadBody(company, { currency: "RUB", amountMinor: "1000000" });
      await loaded(company.owner, trip.id, body);
      // Since then: the cities and the currency of the load were switched off.
      await app.query("UPDATE cities SET is_active = false WHERE company_id = $1", [company.id]);
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'RUB'", [company.id]);
      await app.query("UPDATE clients SET is_active = false WHERE company_id = $1", [company.id]);

      const corrected = (await ok<{ load: Load }>(await editLoad(company.owner, body.id, editBody(body, { amountMinor: "1200000" })))).load;
      expect(corrected).toMatchObject({ currency: "RUB", amountMinor: "1200000", usdMinor: "12583" });
      await refused(await editLoad(company.owner, body.id, editBody(body, { amountMinor: "1200000", toCityId: company.cities[2] })), 409, "inactive");
      await refused(await editLoad(company.owner, body.id, editBody(body, { amountMinor: "1200000", fromCityId: company.cities[2] })), 409, "inactive");
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'UZS'", [company.id]);
      await refused(await editLoad(company.owner, body.id, editBody(body, { currency: "UZS", amountMinor: "1200000" })), 409, "inactive");
      await refused(await editLoad(company.owner, body.id, editBody(body, { toCityId: 999_999 })), 404, "not_found");
    });

    it("404 for a load that is not there; 409 already_hidden for one that was cancelled", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      await ok(await cancelLoad(fleet.owner, body.id));

      await refused(await editLoad(fleet.owner, uuid(), editBody(body)), 404, "not_found");
      await refused(await editLoad(fleet.owner, body.id, editBody(body, { amountMinor: "1" })), 409, "already_hidden");
      await refused(await editLoad(fleet.owner, body.id, editBody(body, { toCityId: fleet.cities[2] })), 409, "already_hidden");
      await refused(await editLoad(fleet.owner, body.id, editBody(body)), 409, "already_hidden");
    });
  });

  describe("a cancellation of a load", () => {
    it("reverses the accrual; the load stays pointing at it and leaves the page of the trip", async () => {
      const trip = await started();
      const [kept, gone] = [loadBody(fleet), loadBody(fleet, { amountMinor: "100000", clientId: fleet.clients[1] })];
      await loaded(fleet.owner, trip.id, kept);
      await loaded(fleet.owner, trip.id, gone);

      const cancelled = (await ok<{ load: Load }>(await cancelLoad(fleet.admin, gone.id))).load;

      expect(cancelled).toMatchObject({ id: gone.id, documentId: gone.documentId, amountMinor: "100000" });
      expect(cancelled.hiddenAt).toBe(NOON.toISOString());
      const detail = await detailOf(fleet.owner, trip.id);
      expect(detail.loads.map((load) => load.id)).toEqual([kept.id]);
      expect(detail.trip.loadsCount).toBe(1);
      expect(detail.totals).toMatchObject({ incomeUsdMinor: "250000", profitUsdMinor: "250000" });
      expect(await count("SELECT 1 FROM live_loads WHERE id = $1", [gone.id])).toBe(0);
      expect(await app.query("SELECT accrual_document_id AS document FROM loads WHERE id = $1", [gone.id])).toEqual([{ document: gone.documentId }]);
      // The debt of the second client is nothing again.
      expect((await accountTotalsBy(pool, fleet.id, { account: "client_receivable", groupBy: "load", loadId: gone.id })).map((row) => row.amountMinor)).toEqual([0n]);
      expect(await app.query("SELECT event FROM outbox_messages WHERE document_id = $1 AND channel = 'telegram' ORDER BY id", [gone.documentId])).toEqual([{ event: "created" }, { event: "hidden" }]);
    });

    it("409 already_hidden the second time; 404 for a load that is not there", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      await ok(await cancelLoad(fleet.owner, body.id));
      const before = await everything(fleet.id);

      await refused(await cancelLoad(fleet.owner, body.id), 409, "already_hidden");
      await refused(await cancelLoad(fleet.admin, uuid()), 404, "not_found");

      expect(await everything(fleet.id)).toEqual(before);
    });

    it("a cancellation and a correction at the same moment leave one of the two, never a mix", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);

      const [cancelled, corrected] = await Promise.all([cancelLoad(fleet.owner, body.id), editLoad(fleet.admin, body.id, editBody(body, { amountMinor: "230000" }))]);

      const detail = await detailOf(fleet.owner, trip.id);
      if (cancelled.status === 200 && corrected.status === 200) {
        // The correction went first and the cancellation cancelled what it wrote.
        expect(detail.loads).toEqual([]);
      } else if (cancelled.status === 200) {
        await refused(corrected, 409, "already_hidden");
        expect(detail.loads).toEqual([]);
      } else {
        throw new Error(`unexpected: cancel ${cancelled.status}, correct ${corrected.status}`);
      }
      expect(detail.totals.incomeUsdMinor).toBe("0");
      expect(await count("SELECT 1 FROM documents WHERE trip_id = $1 AND hidden_at IS NULL AND kind = 'load_accrual'", [trip.id])).toBe(0);
    });

    it("409 load_in_use: a dispatcher's commission stands on the load; cancelled first, the load goes", async () => {
      const trip = await started();
      const body = loadBody(fleet);
      await loaded(fleet.owner, trip.id, body);
      const commission = expenseBody(fleet, trip.id, { categoryId: fleet.category["Комиссия диспетчера"]!, loadId: body.id });
      await ok(await spend(fleet.owner, commission), 201);

      await refused(await cancelLoad(fleet.owner, body.id), 409, "load_in_use");
      expect((await detailOf(fleet.owner, trip.id)).loads).toHaveLength(1);

      await ok(await cancelDocument(fleet.owner, commission.id));
      await ok(await cancelLoad(fleet.owner, body.id));
      expect((await detailOf(fleet.owner, trip.id)).totals).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "0", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "0" });
    });
  });

  describe("an expense of the cash desk on a trip", () => {
    type Operation = { id: string; kind: string; scope: string | null; expenseId: string | null; truck: { id: number; plate: string } | null; trip: { id: number; number: number } | null; loadId: string | null; amountMinor: string; usdMinor: string; category: { nameRu: string } | null; hiddenAt: string | null };
    const spent = async (response: Response, status = 201): Promise<Operation> => (await ok<{ operation: Operation }>(response, status)).operation;
    const expenseRow = async (expenseId: string) => (await app.query<Record<string, unknown>>("SELECT document_id, scope, trip_id::int AS trip, truck_id::int AS truck, load_id AS load, category_id::int AS category, paid_from, doc_kind, driver_id FROM expenses WHERE id = $1", [expenseId]))[0];

    it("names the trip and nothing else: the truck is the truck of the trip. Dr expense (category, trip, truck) / Cr cash", async () => {
      const trip = await started();
      const body = expenseBody(fleet, trip.id, { currency: "RUB", amountMinor: "1234567" });

      const operation = await spent(await spend(fleet.owner, body));

      expect(operation).toMatchObject({
        id: body.id,
        kind: "cash_expense",
        scope: "trip",
        expenseId: body.expenseId,
        trip: { id: trip.id, number: trip.number },
        truck: trip.truck,
        loadId: null,
        amountMinor: "-1234567",
        usdMinor: "-12945",
        category: { nameRu: "Платные дороги" },
      });
      expect(await linesOf(body.id)).toEqual([
        { account: "expense", currency: "RUB", amount: "1234567", usd: "12945", client: null, trip: trip.id, truck: trip.truck.id, load: null, category: fleet.category["Платные дороги"] },
        { account: "cash", currency: "RUB", amount: "-1234567", usd: "-12945", client: null, trip: null, truck: null, load: null, category: null },
      ]);
      expect(await app.query("SELECT trip_id::int AS trip, truck_id::int AS truck FROM documents WHERE id = $1", [body.id])).toEqual([{ trip: trip.id, truck: trip.truck.id }]);
      expect(await expenseRow(body.expenseId)).toEqual({ document_id: body.id, scope: "trip", trip: trip.id, truck: trip.truck.id, load: null, category: fleet.category["Платные дороги"], paid_from: "cash", doc_kind: "cash_expense", driver_id: null });
      // The list of the cash desk shows the trip by its number.
      const list = await ok<{ operations: Operation[] }>(await get(app, "/api/cash/operations?limit=200", fleet.owner));
      expect(list.operations.find((item) => item.id === body.id)).toMatchObject({ scope: "trip", trip: { id: trip.id, number: trip.number }, truck: trip.truck });
      // And the same request again is the same operation.
      expect(await spent(await spend(fleet.owner, body), 200)).toEqual(operation);
    });

    it("a dispatcher's commission names a load of the trip that stands; no other category names a load", async () => {
      const [trip, anotherTrip] = [await started(), await started()];
      const [load, foreign, cancelled] = [loadBody(fleet), loadBody(fleet), loadBody(fleet)];
      await loaded(fleet.owner, trip.id, load);
      await loaded(fleet.owner, anotherTrip.id, foreign);
      await loaded(fleet.owner, trip.id, cancelled);
      await ok(await cancelLoad(fleet.owner, cancelled.id));
      const commission = (changes: Partial<ExpenseBody> = {}) => expenseBody(fleet, trip.id, { categoryId: fleet.category["Комиссия диспетчера"]!, loadId: load.id, amountMinor: "15000", ...changes });
      const before = await everything(fleet.id);

      // The category asks for a load, and the body names none; another category, and the body names one.
      await refused(await spend(fleet.owner, commission({ loadId: null })), 400, "bad_request");
      await refused(await spend(fleet.owner, commission({ loadId: undefined })), 400, "bad_request");
      await refused(await spend(fleet.owner, expenseBody(fleet, trip.id, { loadId: load.id })), 400, "bad_request");
      // A load of another trip, a load that is not there, a load of another company: no load of this trip.
      await refused(await spend(fleet.owner, commission({ loadId: foreign.id })), 404, "not_found");
      await refused(await spend(fleet.owner, commission({ loadId: uuid() })), 404, "not_found");
      await refused(await spend(fleet.owner, commission({ loadId: cancelled.id })), 409, "load_cancelled");
      expect(await everything(fleet.id)).toEqual(before);

      const body = commission();
      const operation = await spent(await spend(fleet.owner, body));
      expect(operation).toMatchObject({ scope: "trip", loadId: load.id, trip: { id: trip.id }, usdMinor: "-15000", category: { nameRu: "Комиссия диспетчера" } });
      expect((await linesOf(body.id))[0]).toEqual({ account: "expense", currency: "USD", amount: "15000", usd: "15000", client: null, trip: trip.id, truck: trip.truck.id, load: load.id, category: fleet.category["Комиссия диспетчера"] });
      expect(await expenseRow(body.expenseId)).toMatchObject({ load: load.id, trip: trip.id });
      expect((await detailOf(fleet.owner, trip.id)).expenses).toMatchObject([{ id: body.expenseId, loadId: load.id, paidFrom: "cash", usdMinor: "15000" }]);
    });

    it("400 bad_request: what the body ties the expense to does not hold together", async () => {
      const trip = await started();
      const body = expenseBody(fleet, trip.id);
      const before = await everything(fleet.id);
      const bad: object[] = [
        // A trip and a truck; a trip without its id; a truck or the company with a trip.
        { ...body, truckId: trip.truck.id },
        { ...body, tripId: null },
        { ...body, tripId: undefined },
        { ...body, tripId: "1" },
        { ...body, tripId: 0 },
        { ...body, scope: "truck", truckId: fleet.trucks[0] },
        { ...body, scope: "truck", tripId: null, truckId: fleet.trucks[0], loadId: uuid(), categoryId: fleet.category["Шины"] },
        { ...body, scope: "company", categoryId: fleet.category["Другое"] },
        { ...body, loadId: "not-a-uuid" },
        { ...body, loadId: NIL },
        { ...body, driverId: trip.driver.id },
      ];

      for (const item of bad) await refused(await spend(fleet.owner, item), 400, "bad_request");

      expect(await everything(fleet.id)).toEqual(before);
    });

    it("409 category_not_allowed for a category that is not tied to trips; 404 for a trip that is not there", async () => {
      const trip = await started();
      const before = await everything(fleet.id);

      // The insurance is of a truck, the office of the company, the salary is nobody's to enter, food is the driver's.
      for (const name of ["Страховка", "Связь и офис", "Зарплата", "Питание", "Дорога и граница"]) {
        await refused(await spend(fleet.owner, expenseBody(fleet, trip.id, { categoryId: fleet.category[name]! })), 409, "category_not_allowed");
      }
      await refused(await spend(fleet.owner, expenseBody(fleet, 999_999)), 404, "not_found");
      await refused(await spend(fleet.owner, expenseBody(fleet, trip.id, { categoryId: 999_999 })), 404, "not_found");

      expect(await everything(fleet.id)).toEqual(before);
    });

    it("409 wrong_status: once the driver has closed the trip, the owner does not add, correct or cancel its expenses; the admin does, closed and confirmed", async () => {
      const [trip, open] = [await started(), await started()];
      const [body, elsewhere] = [expenseBody(fleet, trip.id), expenseBody(fleet, open.id)];
      await spent(await spend(fleet.owner, body));
      await spent(await spend(fleet.owner, elsewhere));
      await closeByDriver(trip.id);
      const before = await everything(fleet.id);

      const ownerTries = async (current: ExpenseBody) => {
        await refused(await spend(fleet.owner, expenseBody(fleet, trip.id)), 409, "wrong_status");
        await refused(await editExpense(fleet.owner, body.expenseId, expenseEdit(current, { amountMinor: "6000" })), 409, "wrong_status");
        // Off the closed trip, and onto it: both change its figures.
        await refused(await editExpense(fleet.owner, body.expenseId, expenseEdit(current, { tripId: open.id })), 409, "wrong_status");
        await refused(await editExpense(fleet.owner, body.expenseId, expenseEdit(current, { scope: "company", tripId: null, categoryId: fleet.category["Другое"]! })), 409, "wrong_status");
        await refused(await editExpense(fleet.owner, elsewhere.expenseId, expenseEdit(elsewhere, { tripId: trip.id })), 409, "wrong_status");
        await refused(await cancelDocument(fleet.owner, current.id), 409, "wrong_status");
      };
      await ownerTries(body);
      expect(await everything(fleet.id)).toEqual(before);
      // The same request again is still answered with what it wrote.
      expect((await spent(await spend(fleet.owner, body), 200)).id).toBe(body.id);

      // The admin: a new expense of the closed trip, and a correction of the one that was there.
      const added = expenseBody(fleet, trip.id, { amountMinor: "700" });
      await spent(await spend(fleet.admin, added));
      const corrected = { ...body, ...expenseEdit(body, { amountMinor: "6000" }) };
      await ok(await editExpense(fleet.admin, body.expenseId, expenseEdit(corrected, { id: corrected.id })));
      expect((await detailOf(fleet.owner, trip.id)).totals).toMatchObject({ expensesUsdMinor: "6700", profitUsdMinor: "-6700" });

      // After the confirmation the same: the owner is told where the trip stands, the admin corrects, and the profit follows.
      await confirm(trip.id);
      await ownerTries(corrected);
      await ok(await cancelDocument(fleet.admin, added.id));
      // Off the confirmed trip and onto an open one: the admin may, both trips take it from him.
      const moved = { ...corrected, ...expenseEdit(corrected, { tripId: open.id }) };
      await ok(await editExpense(fleet.admin, body.expenseId, expenseEdit(moved, { id: moved.id })));
      expect((await detailOf(fleet.owner, trip.id)).totals).toMatchObject({ expensesUsdMinor: "0", profitUsdMinor: "0" });
      expect((await detailOf(fleet.owner, open.id)).totals).toMatchObject({ expensesUsdMinor: "11000" });
    });

    it("is corrected: its amount, its trip, and from a trip to a truck and back", async () => {
      const [trip, anotherTrip] = [await started(), await started()];
      const body = expenseBody(fleet, trip.id);
      await spent(await spend(fleet.owner, body));

      const dearer = await spent(await editExpense(fleet.owner, body.expenseId, expenseEdit(body, { amountMinor: "7000" })), 200);
      expect(dearer).toMatchObject({ scope: "trip", trip: { id: trip.id }, amountMinor: "-7000" });
      expect((await detailOf(fleet.owner, trip.id)).totals.expensesUsdMinor).toBe("7000");

      const moved = await spent(await editExpense(fleet.owner, body.expenseId, expenseEdit(body, { amountMinor: "7000", tripId: anotherTrip.id })), 200);
      expect(moved).toMatchObject({ scope: "trip", trip: { id: anotherTrip.id, number: anotherTrip.number }, truck: anotherTrip.truck });
      expect((await detailOf(fleet.owner, trip.id)).totals.expensesUsdMinor).toBe("0");
      expect((await detailOf(fleet.owner, anotherTrip.id)).totals.expensesUsdMinor).toBe("7000");
      expect(await expenseRow(body.expenseId)).toMatchObject({ scope: "trip", trip: anotherTrip.id, truck: anotherTrip.truck.id });

      // To a truck: tyres are of a truck as well as of a trip. And back to the first trip.
      const tyres = { categoryId: fleet.category["Шины"]!, amountMinor: "7000" };
      const onTruck = await spent(await editExpense(fleet.admin, body.expenseId, expenseEdit(body, { ...tyres, scope: "truck", tripId: null, truckId: fleet.trucks[0] })), 200);
      expect(onTruck).toMatchObject({ scope: "truck", trip: null, truck: { id: fleet.trucks[0] } });
      expect(await expenseRow(body.expenseId)).toMatchObject({ scope: "truck", trip: null, truck: fleet.trucks[0] });
      expect((await detailOf(fleet.owner, anotherTrip.id)).expenses).toEqual([]);
      const back = await spent(await editExpense(fleet.admin, body.expenseId, expenseEdit(body, { ...tyres })), 200);
      expect(back).toMatchObject({ scope: "trip", trip: { id: trip.id }, truck: trip.truck, category: { nameRu: "Шины" } });
      expect((await detailOf(fleet.owner, trip.id)).expenses).toMatchObject([{ id: body.expenseId, documentId: back.id, amountMinor: "7000" }]);
    });

    it("is cancelled: the trip no longer carries it", async () => {
      const trip = await started();
      const body = expenseBody(fleet, trip.id);
      await spent(await spend(fleet.owner, body));
      expect((await detailOf(fleet.owner, trip.id)).totals).toMatchObject({ expensesUsdMinor: "5000", profitUsdMinor: "-5000" });

      await ok(await cancelDocument(fleet.owner, body.id));

      const detail = await detailOf(fleet.owner, trip.id);
      expect(detail.expenses).toEqual([]);
      expect(detail.totals).toMatchObject({ expensesUsdMinor: "0", profitUsdMinor: "0" });
    });

    it("an expense on a truck or on the company still names no trip", async () => {
      const onTruck = await spent(await spend(fleet.owner, { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: fleet.category["Шины"], scope: "truck", truckId: fleet.trucks[0], tripId: null, loadId: null, currency: "USD", amountMinor: "100" }));
      const onCompany = await spent(await spend(fleet.owner, { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: fleet.category["Связь и офис"], scope: "company", currency: "USD", amountMinor: "100" }));

      expect(onTruck).toMatchObject({ scope: "truck", trip: null, loadId: null, truck: { id: fleet.trucks[0] } });
      expect(onCompany).toMatchObject({ scope: "company", trip: null, loadId: null, truck: null });
    });
  });

  describe("the whole flow, counted by hand", () => {
    it("create, start, three loads in two currencies, an expense and a commission, a correction, a cancellation: the figures agree after every step", async () => {
      const company = await newFleet("Flow");
      const [one, two] = company.clients as [number, number];
      const liveLoads = () =>
        app.query<{ client: number; currency: string; amount: string }>(
          "SELECT client_id::int AS client, currency_code AS currency, sum(amount_minor)::text AS amount FROM live_loads WHERE company_id = $1 GROUP BY client_id, currency_code ORDER BY client_id, currency_code",
          [company.id],
        );
      let tripId = 0;
      /** After a step: the figures of the trip are what the hand says, the debts of the clients are the loads that stand, the journal sums to zero. */
      const check = async (step: string, income: number, expenses: number, loads: number, debts: Array<[number, string, string]>) => {
        const detail = await detailOf(company.owner, tripId);
        expect(detail.totals, step).toEqual({ incomeUsdMinor: String(income), expensesUsdMinor: String(expenses), salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: String(income - expenses) });
        expect(detail.trip.loadsCount, step).toBe(loads);
        expect(detail.loads, step).toHaveLength(loads);
        // The list says the same as the page.
        expect((await listOf(company.owner)).trips.find((trip) => trip.id === tripId)!.totals, step).toEqual(detail.totals);
        // The debts of the clients, out of the journal, are the loads that stand: no more, no less.
        const balances = (await accountTotalsBy(pool, company.id, { account: "client_receivable", groupBy: "client" })).filter((row) => row.amountMinor !== 0n || row.usdMinor !== 0n);
        expect(
          balances.map((row) => [Number(row.key), row.currency, row.amountMinor.toString()]),
          step,
        ).toEqual(debts);
        expect((await liveLoads()).map((row) => [row.client, row.currency, row.amount]), step).toEqual(debts);
        // The journal sums to zero, and every document in it balances.
        expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::int AS total FROM entry_lines WHERE company_id = $1", [company.id]), step).toEqual([{ total: 0 }]);
        expect(await count("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [company.id]), step).toBe(0);
      };

      // 1. The trip: the first truck, the first driver, no salary until the owner says it at the confirmation.
      const trip = (await ok<{ trip: Trip }>(await createTrip(company.owner, { truckId: company.trucks[0], driverId: company.drivers[0] }), 201)).trip;
      tripId = trip.id;
      expect(trip).toMatchObject({ number: 1, status: "created", salaryMinor: "0" });
      await check("created", 0, 0, 0, []);

      // 2. On its way, on the 24th.
      expect((await ok<{ trip: Trip }>(await startTrip(company.owner, trip.id, { startedOn: "2026-11-24", odometerStartKm: 412000 }))).trip).toMatchObject({ status: "in_transit", startedOn: "2026-11-24" });
      await check("started", 0, 0, 0, []);

      // 3. Load A: client one, 2 500.00 USD on the 24th. Income 2 500.00.
      const a = loadBody(company, { clientId: one, loadDate: "2026-11-24", currency: "USD", amountMinor: "250000" });
      expect(await loaded(company.owner, trip.id, a)).toMatchObject({ usdMinor: "250000" });
      await check("load A", 250000, 0, 1, [[one, "USD", "250000"]]);

      // 4. Load B: client two, 40 000 000.00 UZS on the 25th at 12 700 = 3 149.606... -> 3 149.61. Income 5 649.61.
      const b = loadBody(company, { clientId: two, loadDate: "2026-11-25", currency: "UZS", amountMinor: "4000000000", fromCityId: company.cities[1], toCityId: company.cities[2] });
      expect(await loaded(company.owner, trip.id, b)).toMatchObject({ usdMinor: "314961" });
      await check("load B", 564961, 0, 2, [
        [one, "USD", "250000"],
        [two, "UZS", "4000000000"],
      ]);

      // 5. Load C: client one, 10 000 000.00 UZS on the 24th at 12 650.5 = 790.482... -> 790.48. Income 6 440.09.
      const c = loadBody(company, { clientId: one, loadDate: "2026-11-24", currency: "UZS", amountMinor: "1000000000", fromCityId: company.cities[2], toCityId: company.cities[0] });
      expect(await loaded(company.owner, trip.id, c)).toMatchObject({ usdMinor: "79048" });
      await check("load C", 644009, 0, 3, [
        [one, "USD", "250000"],
        [one, "UZS", "1000000000"],
        [two, "UZS", "4000000000"],
      ]);

      // 6. Tolls from the cash desk: 12 345.67 RUB today at 95.37 = 129.4502... -> 129.45. Profit 6 310.64.
      const tolls = expenseBody(company, trip.id, { currency: "RUB", amountMinor: "1234567" });
      await ok(await spend(company.owner, tolls), 201);
      await check("tolls", 644009, 12945, 3, [
        [one, "USD", "250000"],
        [one, "UZS", "1000000000"],
        [two, "UZS", "4000000000"],
      ]);

      // 7. The dispatcher's commission on load B: 150.00 USD. Expenses 279.45, profit 6 160.64.
      const commission = expenseBody(company, trip.id, { categoryId: company.category["Комиссия диспетчера"]!, loadId: b.id, amountMinor: "15000" });
      await ok(await spend(company.owner, commission), 201);
      await check("commission", 644009, 27945, 3, [
        [one, "USD", "250000"],
        [one, "UZS", "1000000000"],
        [two, "UZS", "4000000000"],
      ]);
      expect((await detailOf(company.owner, trip.id)).expenses.map((expense) => [expense.category.nameRu, expense.loadId, expense.usdMinor])).toEqual([
        ["Платные дороги", null, "12945"],
        ["Комиссия диспетчера", b.id, "15000"],
      ]);

      // 8. Load A was 2 300.00, not 2 500.00. Income 6 240.09, profit 5 960.64.
      await ok(await editLoad(company.owner, a.id, editBody(a, { amountMinor: "230000" })));
      await check("load A corrected", 624009, 27945, 3, [
        [one, "USD", "230000"],
        [one, "UZS", "1000000000"],
        [two, "UZS", "4000000000"],
      ]);

      // 9. Load C is cancelled. Income 5 449.61, profit 5 170.16.
      await ok(await cancelLoad(company.owner, c.id));
      await check("load C cancelled", 544961, 27945, 2, [
        [one, "USD", "230000"],
        [two, "UZS", "4000000000"],
      ]);
      expect((await detailOf(company.owner, trip.id)).totals.profitUsdMinor).toBe("517016");

      // What the cash desk paid for the trip: both expenses, and nothing else moved in it.
      const cash = await ok<{ balances: Array<{ currency: string; amountMinor: string; usdMinor: string; hasMovements: boolean }> }>(await get(app, "/api/cash", company.owner));
      expect(cash.balances.filter((balance) => balance.hasMovements).map((balance) => [balance.currency, balance.amountMinor, balance.usdMinor])).toEqual([
        ["USD", "-15000", "-15000"],
        ["RUB", "-1234567", "-12945"],
      ]);
    });
  });

  describe("a closed period", () => {
    it("takes no load dated in it; a correction of an older load lands on today and keeps its value date", async () => {
      const company = await newFleet("Closed");
      const trip = (await ok<{ trip: Trip }>(await startTrip(company.owner, (await newTrip(company)).id, { startedOn: "2026-11-20" }))).trip;
      // 10 000 000.00 UZS on the 21st at 12 650.5 = 790.48 dollars; another one for a cancellation later.
      const older = loadBody(company, { loadDate: "2026-11-21", currency: "UZS", amountMinor: "1000000000" });
      const other = loadBody(company, { loadDate: "2026-11-22", currency: "USD", amountMinor: "100000", clientId: company.clients[1] });
      await loaded(company.owner, trip.id, older);
      await loaded(company.owner, trip.id, other);
      // The month is closed through the 22nd (ticket 17 will do it; the day only moves forward).
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);
      const dayOf = (documentId: string) => app.query<{ day: string; valued: string }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE id = $1", [documentId]);
      const closedBefore = await app.query("SELECT sum(l.usd_minor)::int AS total FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.account = 'income' AND d.doc_date <= '2026-11-22'", [company.id]);

      // A new load dated in the closed period is refused; one dated after it is taken.
      const before = await everything(company.id);
      await refused(await addLoad(company.owner, trip.id, loadBody(company, { loadDate: "2026-11-22" })), 409, "period_closed");
      await refused(await addLoad(company.owner, trip.id, loadBody(company, { loadDate: "2026-11-21" })), 409, "period_closed");
      expect(await everything(company.id)).toEqual(before);
      await loaded(company.owner, trip.id, loadBody(company, { loadDate: "2026-11-23", amountMinor: "50000" }));
      expect((await detailOf(company.owner, trip.id)).closedThrough).toBe("2026-11-22");

      // The older load was 12 000 000.00 UZS: at the rate of its own day, 12 650.5, that is 948.58 dollars
      // (at today's 12 700 it would be 944.88).
      const edit = editBody(older, { amountMinor: "1200000000" });
      const corrected = (await ok<{ load: Load }>(await editLoad(company.owner, older.id, edit))).load;

      expect(corrected).toMatchObject({ documentId: edit.documentId, amountMinor: "1200000000", usdMinor: "94858", loadDate: "2026-11-21" });
      // The new accrual and the reversal are dated today; the new accrual is valued at the day of the load.
      expect(await dayOf(edit.documentId)).toEqual([{ day: TODAY, valued: "2026-11-21" }]);
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE reverses_document_id = $1", [older.documentId])).toEqual([{ day: TODAY, valued: "2026-11-21" }]);
      expect(await dayOf(older.documentId)).toEqual([{ day: "2026-11-21", valued: "2026-11-21" }]);
      expect((await linesOf(edit.documentId))[0]).toMatchObject({ account: "client_receivable", amount: "1200000000", usd: "94858" });
      // The day the client owes from stays the day of the load.
      expect(await app.query("SELECT to_char(load_date, 'YYYY-MM-DD') AS day FROM loads WHERE id = $1", [older.id])).toEqual([{ day: "2026-11-21" }]);
      // The closed period reads as it did; the difference, 158.10 dollars, is in today.
      expect(await app.query("SELECT sum(l.usd_minor)::int AS total FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.account = 'income' AND d.doc_date <= '2026-11-22'", [company.id])).toEqual(closedBefore);
      expect(await app.query("SELECT -sum(l.usd_minor)::int AS total FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.account = 'income' AND l.load_id = $2 AND d.doc_date = $3", [company.id, older.id, TODAY])).toEqual([{ total: 15810 }]);
      // The profit of the trip counts all of it: 948.58 + 1 000.00 + 500.00.
      expect((await detailOf(company.owner, trip.id)).totals.incomeUsdMinor).toBe("244858");

      // A second correction, of the route and the amount: still valued at the 21st.
      const again = editBody(older, { amountMinor: "1000000000", toCityId: company.cities[2] });
      expect((await ok<{ load: Load }>(await editLoad(company.owner, older.id, again))).load).toMatchObject({ usdMinor: "79048", loadDate: "2026-11-21", toCity: { nameRu: "Алматы" } });
      expect(await dayOf(again.documentId)).toEqual([{ day: TODAY, valued: "2026-11-21" }]);

      // A cancellation of a load of the closed period is dated today as well.
      await ok(await cancelLoad(company.owner, other.id));
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE reverses_document_id = $1", [other.documentId])).toEqual([{ day: TODAY }]);
      expect(await app.query("SELECT sum(l.usd_minor)::int AS total FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.account = 'income' AND d.doc_date <= '2026-11-22'", [company.id])).toEqual(closedBefore);
      expect((await detailOf(company.owner, trip.id)).totals.incomeUsdMinor).toBe("129048");
    });

    it("an expense of a trip dated in it is refused as well", async () => {
      const company = await newFleet("Closed too");
      const trip = await started(company);
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);

      await refused(await spend(company.owner, expenseBody(company, trip.id, { docDate: "2026-11-22" })), 409, "period_closed");
      await ok(await spend(company.owner, expenseBody(company, trip.id, { docDate: "2026-11-23" })), 201);
    });
  });

  describe("what a trip and a load do not let through any more", () => {
    it("a trip does not start with a truck or a driver that was switched off after it was created: 409 inactive", async () => {
      const company = await newFleet("Switched off");
      const trip = await newTrip(company);
      const before = await everything(company.id);

      await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [trip.truck.id]);
      await refused(await startTrip(company.owner, trip.id), 409, "inactive");
      await app.query("UPDATE trucks SET is_active = true WHERE id = $1", [trip.truck.id]);
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [trip.driver.id]);
      await refused(await startTrip(company.admin, trip.id), 409, "inactive");
      expect(await everything(company.id)).toEqual(before);

      // Given another driver (the trip is still "created", so it can be), it leaves; so does one whose driver is back in use.
      const other = await newTrip(company);
      await app.query("UPDATE drivers SET is_active = false WHERE id = $1", [other.driver.id]);
      await refused(await startTrip(company.owner, other.id), 409, "inactive");
      await ok(await patchTrip(company.owner, other.id, { driverId: company.drivers[0] }));
      expect((await ok<{ trip: Trip }>(await startTrip(company.owner, other.id))).trip.status).toBe("in_transit");
      await app.query("UPDATE drivers SET is_active = true WHERE id = $1", [trip.driver.id]);
      expect((await ok<{ trip: Trip }>(await startTrip(company.owner, trip.id))).trip.status).toBe("in_transit");
      // What is refused first stays what it was: a trip that has started is in the wrong status, whatever became of its truck.
      await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [trip.truck.id]);
      await refused(await startTrip(company.owner, trip.id), 409, "wrong_status");
    });

    it("a load that lies in a closed period keeps its day: a correction that asks for another one is refused, the first time and every time", async () => {
      const company = await newFleet("Closed day");
      const trip = (await ok<{ trip: Trip }>(await startTrip(company.owner, (await newTrip(company)).id, { startedOn: "2026-11-20" }))).trip;
      const body = loadBody(company, { loadDate: "2026-11-21", amountMinor: "100000" });
      await loaded(company.owner, trip.id, body);
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);
      const dayOfLoad = () => app.query<{ day: string }>("SELECT to_char(load_date, 'YYYY-MM-DD') AS day FROM loads WHERE id = $1", [body.id]);

      // Another day alone, another day with another amount, a day in the closed period, a day in the open one: all refused.
      const before = await everything(company.id);
      for (const changes of [{ loadDate: "2026-11-25" }, { loadDate: "2026-11-25", amountMinor: "120000" }, { loadDate: "2026-11-20" }, { loadDate: TODAY, toCityId: company.cities[2] }]) {
        await refused(await editLoad(company.owner, body.id, editBody(body, changes)), 409, "period_closed");
      }
      expect(await everything(company.id)).toEqual(before);

      // The amount is corrected (dated today by the journal), and the day of the load is still the 21st.
      const edit = editBody(body, { amountMinor: "120000" });
      expect((await ok<{ load: Load }>(await editLoad(company.owner, body.id, edit))).load).toMatchObject({ loadDate: "2026-11-21", amountMinor: "120000" });
      // The accrual is of today now, in an open period; the load still lies in the closed one, and its day still does not move.
      const corrected = await everything(company.id);
      for (const loadDate of ["2026-11-25", TODAY, "2026-11-22"]) {
        await refused(await editLoad(company.owner, body.id, editBody(body, { loadDate, amountMinor: "120000" })), 409, "period_closed");
        await refused(await editLoad(company.admin, body.id, editBody(body, { loadDate, amountMinor: "130000" })), 409, "period_closed");
      }
      expect(await everything(company.id)).toEqual(corrected);
      expect(await dayOfLoad()).toEqual([{ day: "2026-11-21" }]);
      // The same correction sent again is still the same correction; and the route of such a load may change.
      await ok(await editLoad(company.owner, body.id, edit));
      expect((await ok<{ load: Load }>(await editLoad(company.owner, body.id, editBody(body, { amountMinor: "120000", toCityId: company.cities[2] })))).load).toMatchObject({ loadDate: "2026-11-21", toCity: { nameRu: "Алматы" } });
      // A load of the open period moves as before, but not into the closed one.
      const open = loadBody(company, { loadDate: "2026-11-24" });
      await loaded(company.owner, trip.id, open);
      expect((await ok<{ load: Load }>(await editLoad(company.owner, open.id, editBody(open, { loadDate: "2026-11-25" })))).load.loadDate).toBe("2026-11-25");
      await refused(await editLoad(company.owner, open.id, editBody(open, { loadDate: "2026-11-22" })), 409, "period_closed");
    });

    it("no number is proposed above the largest a trip may have, and none is given by the server on its own: 409 number_limit", async () => {
      const company = await newFleet("Numbers");
      const last = await newTrip(company, { number: 999_998 });
      expect((await listOf(company.owner)).nextNumber).toBe(999_999);
      // The last number there is, taken without being asked for.
      const truck = await newTruck(company.id);
      const driver = await newDriver(company.id, "Последний");
      expect((await ok<{ trip: Trip }>(await createTrip(company.owner, { truckId: truck.id, driverId: driver }), 201)).trip.number).toBe(999_999);

      // Nothing is proposed now, and a trip without a number of its own is refused with a code of its own.
      expect((await listOf(company.owner)).nextNumber).toBeNull();
      const before = await everything(company.id);
      await refused(await createTrip(company.owner, { truckId: truck.id, driverId: driver }), 409, "number_limit");
      await refused(await createTrip(company.admin, { truckId: truck.id, driverId: driver, number: 1_000_000 }), 400, "bad_request");
      expect(await everything(company.id)).toEqual(before);
      // A free number below the limit is taken as before, and a taken one is said to be taken.
      expect((await ok<{ trip: Trip }>(await createTrip(company.owner, { truckId: truck.id, driverId: driver, number: 5 }), 201)).trip.number).toBe(5);
      await refused(await createTrip(company.owner, { truckId: truck.id, driverId: driver, number: last.number }), 409, "number_taken");
      expect((await listOf(company.owner)).nextNumber).toBeNull();
      // A number past the limit that got into the table some other way changes nothing of this.
      await app.query("UPDATE trips SET number = 2000000000 WHERE id = $1", [last.id]);
      expect((await listOf(company.owner)).nextNumber).toBeNull();
      await refused(await createTrip(company.owner, { truckId: truck.id, driverId: driver }), 409, "number_limit");
      await app.query("UPDATE trips SET number = 2147483647 WHERE id = $1", [last.id]);
      expect((await listOf(company.owner)).nextNumber).toBeNull();
      await refused(await createTrip(company.owner, { truckId: truck.id, driverId: driver }), 409, "number_limit");
    });
  });

  describe("two companies", () => {
    let mine: { trip: Trip; load: LoadBody };
    let theirs: { trip: Trip; load: LoadBody };

    beforeAll(async () => {
      const prepare = async (of: Fleet) => {
        const trip = await started(of);
        const load = loadBody(of);
        await loaded(of.owner, trip.id, load);
        return { trip, load };
      };
      mine = await prepare(fleet);
      theirs = await prepare(rival);
    });

    it("each sees its own trips and no other", async () => {
      const own = (await listOf(fleet.admin, "?limit=200")).trips.map((trip) => trip.id);
      const others = (await listOf(rival.admin, "?limit=200")).trips.map((trip) => trip.id);

      expect(own).toContain(mine.trip.id);
      expect(own).not.toContain(theirs.trip.id);
      expect(others).toEqual([theirs.trip.id]);
      // Each counts its own numbers.
      expect((await listOf(rival.admin)).nextNumber).toBe(theirs.trip.number + 1);
      expect(JSON.stringify(await listOf(rival.owner))).not.toContain(mine.load.id);
    });

    it("an id of the other company in the path is no id at all: 404, and nothing happens to the other company", async () => {
      const before = await everything(rival.id);

      for (const cookie of [fleet.admin, fleet.owner]) {
        await refused(await get(app, `/api/trips/${theirs.trip.id}`, cookie), 404, "not_found");
        await refused(await patchTrip(cookie, theirs.trip.id, { salaryMinor: "1" }), 404, "not_found");
        await refused(await startTrip(cookie, theirs.trip.id), 404, "not_found");
        await refused(await addLoad(cookie, theirs.trip.id, loadBody(fleet)), 404, "not_found");
        await refused(await editLoad(cookie, theirs.load.id, editBody(mine.load, { amountMinor: "1" })), 404, "not_found");
        await refused(await cancelLoad(cookie, theirs.load.id), 404, "not_found");
        await refused(await spend(cookie, expenseBody(fleet, theirs.trip.id)), 404, "not_found");
      }

      expect(await everything(rival.id)).toEqual(before);
    });

    it("an id of the other company in the body is no id either: its truck, driver, client, cities and loads are not found", async () => {
      const before = { mine: await everything(fleet.id), theirs: await everything(rival.id) };
      const waiting = await newTrip();
      const created = await everything(fleet.id);

      await refused(await createTrip(fleet.owner, { truckId: rival.trucks[0], driverId: fleet.drivers[0] }), 404, "not_found");
      await refused(await createTrip(fleet.owner, { truckId: fleet.trucks[0], driverId: rival.drivers[0] }), 404, "not_found");
      await refused(await patchTrip(fleet.owner, waiting.id, { truckId: rival.trucks[0] }), 404, "not_found");
      await refused(await addLoad(fleet.owner, mine.trip.id, loadBody(fleet, { clientId: rival.clients[0] })), 404, "not_found");
      await refused(await addLoad(fleet.owner, mine.trip.id, loadBody(fleet, { fromCityId: rival.cities[0] })), 404, "not_found");
      await refused(await addLoad(fleet.owner, mine.trip.id, loadBody(fleet, { toCityId: rival.cities[1] })), 404, "not_found");
      await refused(await editLoad(fleet.owner, mine.load.id, editBody(mine.load, { toCityId: rival.cities[2] })), 404, "not_found");
      await refused(await spend(fleet.owner, expenseBody(fleet, mine.trip.id, { categoryId: fleet.category["Комиссия диспетчера"]!, loadId: theirs.load.id })), 404, "not_found");

      expect(await everything(fleet.id)).toEqual(created);
      expect(created.trips).toHaveLength(before.mine.trips.length + 1);
      expect(await everything(rival.id)).toEqual(before.theirs);
    });

    it("an id the other company has used is taken, and the answer says nothing more: 409 id_conflict", async () => {
      const before = { mine: await everything(fleet.id), theirs: await everything(rival.id) };

      // The very same body the other company sent, the id of its load, the id of its document.
      await refused(await addLoad(fleet.owner, mine.trip.id, theirs.load), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, mine.trip.id, loadBody(fleet, { id: theirs.load.id })), 409, "id_conflict");
      await refused(await addLoad(fleet.owner, mine.trip.id, loadBody(fleet, { documentId: theirs.load.documentId })), 409, "id_conflict");
      await refused(await editLoad(fleet.owner, mine.load.id, editBody(mine.load, { documentId: theirs.load.documentId, amountMinor: "1" })), 409, "id_conflict");

      expect({ mine: await everything(fleet.id), theirs: await everything(rival.id) }).toEqual(before);
    });

    it("the same number, the same truck plate and a busy driver of one company say nothing to the other", async () => {
      // Both companies have a trip number 1 somewhere; a trip of the rival on the road does not make our trucks busy.
      const ours = await newTrip();
      expect((await ok<{ trip: Trip }>(await startTrip(fleet.owner, ours.id))).trip.status).toBe("in_transit");
      expect(await count("SELECT 1 FROM trips t JOIN trips o ON o.number = t.number AND o.company_id <> t.company_id WHERE t.company_id = $1 AND o.company_id = $2", [fleet.id, rival.id])).toBeGreaterThan(0);
    });
  });
});
