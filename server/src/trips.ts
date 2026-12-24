import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { ALLOCATION_CONSTRAINTS, allocate, lockClients, paidOf, releaseLoad } from "./allocations.js";
import { businessDay, isDay } from "./days.js";
import { toExchange, tripExchanges } from "./exchange-view.js";
import { toExpense, tripExpenses, type Expense } from "./expense-view.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireActive, requireCurrency } from "./forms.js";
import { documentVersions, lockPeriod, postDocument, replaceDocument, reverseDocument, tripTotals, type Acting, type LineInput, type TripTotals } from "./journal.js";
import { note } from "./notify.js";
import { ID, ID_PARAMS, MAX_MINOR, Refusal, badRequest, change, idOf, notFound } from "./reference.js";
import { walletOf, type Wallet } from "./wallet.js";

/**
 * Trips and loads. A trip is a round: a truck leaves the base with a driver and comes back; inside it there are loads
 * for different clients. The owner creates a trip, sends it on its way and adds loads; each load accrues a debt of
 * its client and income of the trip with one document of the journal (Dr client_receivable / Cr income). The profit
 * of a trip is a sum over the journal and is kept nowhere. See docs/spec.md, section 6, and docs/data-model.md, 5.3.
 *
 * A load is paid by the payments of its client (payments.ts). Which payment closed which load is kept by the
 * allocations (allocations.ts), and the routes of the loads keep them right: a new load takes what the client has paid
 * ahead, a load whose amount goes below what is allocated to it is allocated anew, a cancelled load frees what was
 * allocated to it for the next unpaid one. Every route that may do so locks the client of the load first (the order
 * of the locks: the client, the load, the trip).
 *
 * The owner and the admin read and write; a driver and the office get 403 (the driver has his own routes, in
 * driver.ts). Here a trip goes from "created" to "in_transit"; its closing, its confirmation and the salary are in
 * closing.ts.
 *
 * WHO WRITES WHAT A TRIP HOLDS, AND UNTIL WHEN (docs/spec.md, sections 6 and 10)
 *
 *   While the trip is "created" or "in_transit": the owner and the admin add, correct and cancel its loads and its
 *   expenses of the cash desk. Once its driver has closed it ("closed_by_driver"), and after it is confirmed: the
 *   admin alone. The owner gets 409 `wrong_status`: nothing is wrong with who he is, the trip has moved on. The
 *   figures of a trip always come from the journal, so a correction after the confirmation changes its profit, and
 *   that is meant. (What a driver paid from his wallet and what he exchanged follow their own rule, in expenses.ts
 *   and exchanges.ts: the driver while the trip is on the road, the admin always, the owner never.)
 *
 * WHAT THE OTHER FORMS USE
 *
 *   requireWritableTrip(client, companyId, tripId, role) -> { id, truckId, driverId, status }
 *     The trip a form of that member may post against, by the rule above, with its row locked FOR SHARE until the
 *     transaction ends (a change of the status takes the row FOR UPDATE, so the status read here is the status at
 *     commit). 404 `not_found` when the company has no such trip, 409 `wrong_status` when the trip is closed and the
 *     member is not the admin.
 *   requireOpenTrip(client, companyId, tripId): the same for whoever asks: the trip must be "created" or
 *     "in_transit" (a new advance names such a trip only).
 *   findTrip(client, companyId, tripId): the same row without the lock and without the rule, or null.
 *   requireLiveLoad(client, companyId, tripId, loadId): a load of that trip whose accrual stands, locked FOR SHARE (a
 *     cancellation takes it FOR UPDATE). 404 `not_found` when it is not a load of that trip, 409 `load_cancelled`.
 */

export const TRIP_STATUSES = ["created", "in_transit", "closed_by_driver", "confirmed"] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];
/** The states in which a trip takes loads and expenses. */
export const OPEN_TRIP_STATUSES: readonly TripStatus[] = ["created", "in_transit"];

const TRIP_ROLES: readonly Role[] = ["admin", "owner"];

/** How many trips a page holds unless asked, and at most. */
export const TRIPS_PAGE_SIZE = 50;
export const TRIPS_PAGE_MAX = 200;
/** The largest number a person may give a trip: the next one is always a number the column holds. */
export const TRIP_NUMBER_MAX = 999_999;

/** US cents as a decimal string, zero allowed: the salary of a trip. Not above `MAX_MINOR` (checked in the code). */
export const SALARY = { type: "string", pattern: "^(0|[1-9][0-9]{0,10})$" } as const;
export const ODOMETER = { type: "integer", minimum: 0, maximum: 9_999_999 } as const;
const NUMBER = { type: "integer", minimum: 1, maximum: TRIP_NUMBER_MAX } as const;
const NULLABLE_ODOMETER = { anyOf: [ODOMETER, { type: "null" }] } as const;

const TRIP_PROPERTIES = { truckId: ID, driverId: ID, number: NUMBER, salaryMinor: SALARY, odometerStartKm: NULLABLE_ODOMETER } as const;
const TRIP_CREATE_BODY = { type: "object", required: ["truckId", "driverId"], additionalProperties: false, properties: TRIP_PROPERTIES } as const;
// The odometer at the end is entered when the trip is closed; a correction of it is the admin's, while the trip waits to be confirmed.
const TRIP_PATCH_BODY = { type: "object", minProperties: 1, additionalProperties: false, properties: { ...TRIP_PROPERTIES, odometerEndKm: ODOMETER } } as const;
const START_BODY = { type: "object", additionalProperties: false, properties: { startedOn: DAY, odometerStartKm: ODOMETER } } as const;

const STATUS_LIST = `(${TRIP_STATUSES.join("|")})`;
const TRIPS_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    // One status, or several with commas between them: "created,in_transit" is every trip that is still open.
    status: { type: "string", pattern: `^${STATUS_LIST}(,${STATUS_LIST})*$` },
    limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" },
    // Where the page before ended: the id of its last trip, as `nextBefore` of that page gave it.
    before: { type: "string", pattern: "^[1-9][0-9]{0,15}$" },
  },
} as const;

const LOAD_PROPERTIES = { documentId: UUID, clientId: ID, fromCityId: ID, toCityId: ID, loadDate: DAY, currency: CURRENCY, amountMinor: AMOUNT } as const;
const LOAD_REQUIRED = ["documentId", "clientId", "fromCityId", "toCityId", "loadDate", "currency", "amountMinor"];
const LOAD_CREATE_BODY = { type: "object", required: ["id", ...LOAD_REQUIRED], additionalProperties: false, properties: { id: UUID, ...LOAD_PROPERTIES } } as const;
const LOAD_EDIT_BODY = { type: "object", required: LOAD_REQUIRED, additionalProperties: false, properties: LOAD_PROPERTIES } as const;
const LOAD_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

type TripBody = { truckId?: number; driverId?: number; number?: number; salaryMinor?: string; odometerStartKm?: number | null; odometerEndKm?: number };
type StartBody = { startedOn?: string; odometerStartKm?: number };
type TripsQuery = { status?: string; limit?: string; before?: string };
type LoadBody = { documentId: string; clientId: number; fromCityId: number; toCityId: number; loadDate: string; currency: string; amountMinor: string };
type LoadCreateBody = LoadBody & { id: string };

type Named = { id: number; nameRu: string; nameUz: string };
type TotalsJson = { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string; profitUsdMinor: string };

/**
 * A trip as the API shows it. `salaryMinor` is the driver's pay for the trip in US cents, a decimal string like every
 * amount. `loadsCount` counts the loads that stand. `totals` are US cents out of the journal: what the loads accrued,
 * what was spent (the salary apart), the salary accrued (nothing until the trip is confirmed), what the driver's
 * exchanges lost, and the profit: income minus the other three.
 */
export type Trip = {
  id: number;
  number: number;
  status: TripStatus;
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
  totals: TotalsJson;
};

/**
 * A load as the API shows it. `documentId` is its current accrual; `usdMinor` what that accrual is worth in US cents
 * (the amount at the reference rate of its day). `paidMinor` is what the payments of the client that stand have
 * closed of it, in its currency, and `paymentStatus` says the same in a word: nothing of it, a part, all of it.
 * `hiddenAt` is filled on a cancelled load, of which nothing counts as paid.
 */
export type Load = {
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
  paymentStatus: PaymentStatus;
  hiddenAt: string | null;
};

export type PaymentStatus = "unpaid" | "partial" | "paid";

/** How far a load is paid, in a word. */
export function paymentStatusOf(amountMinor: bigint, paidMinor: bigint): PaymentStatus {
  if (paidMinor <= 0n) return "unpaid";
  return paidMinor < amountMinor ? "partial" : "paid";
}

/** An expense of a trip that stands: the form (`id`) and its current document, from the cash desk or from a driver's wallet (expense-view.ts). */
export type TripExpense = Expense;

/** An advance tied to a trip that its driver has not confirmed: money that left the cash desk and is not in his wallet yet. */
export type TripAdvance = { id: string; documentId: string; docDate: string; currency: string; amountMinor: string; usdMinor: string; issuedBy: string | null };

/**
 * What the owner looks at before he confirms a trip, and what the page says of its closing afterwards. `closedBy` and
 * `confirmedBy` are names (null: nobody yet, or the system). `waitingProof` are the expenses of the trip that stand
 * and still wait for their proof, `pendingAdvances` the advances tied to it that the driver has not confirmed;
 * neither stops the confirmation, both are shown. `wallet` is the wallet of the driver of the trip as it is now, by
 * currency, with what it is worth at today's reference rates: the confirmation revalues it to that. `salaryMinor` is
 * what the confirmation will accrue, in US cents (the owner may change it as he confirms), and after it what the trip
 * accrued; `salaryDocumentId` is that accrual, null before the confirmation and for a salary of nothing.
 */
export type TripClosing = {
  closedBy: string | null;
  confirmedBy: string | null;
  waitingProof: { count: number; expenses: Expense[] };
  pendingAdvances: TripAdvance[];
  wallet: Wallet;
  salaryMinor: string;
  salaryDocumentId: string | null;
};

type Queryable = pg.Pool | pg.PoolClient;

type TripRow = {
  id: string;
  number: number;
  status: TripStatus;
  truck_id: string;
  plate: string;
  driver_id: string;
  driver_name: string;
  salary_minor: string;
  odometer_start_km: number | null;
  odometer_end_km: number | null;
  started_on: string | null;
  closed_at: Date | null;
  confirmed_at: Date | null;
  created_at: Date;
  loads_count: number;
};

const TRIPS_SQL = `
  SELECT t.id, t.number, t.status, t.truck_id, k.plate, t.driver_id, d.name AS driver_name, t.salary_minor::text AS salary_minor,
         t.odometer_start_km, t.odometer_end_km, to_char(t.started_on, 'YYYY-MM-DD') AS started_on, t.closed_at, t.confirmed_at, t.created_at,
         (SELECT count(*)::int FROM live_loads l WHERE l.company_id = t.company_id AND l.trip_id = t.id) AS loads_count
    FROM trips t
    JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
    JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
   WHERE t.company_id = $1`;

const totalsJson = (totals: TripTotals): TotalsJson => ({
  incomeUsdMinor: totals.incomeUsdMinor.toString(),
  expensesUsdMinor: totals.expensesUsdMinor.toString(),
  salaryUsdMinor: totals.salaryUsdMinor.toString(),
  fxUsdMinor: totals.fxUsdMinor.toString(),
  profitUsdMinor: totals.profitUsdMinor.toString(),
});

/** The rows of trips as the API shows them, each with its figures from the journal (one query for all of them). */
async function toTrips(db: Queryable, companyId: string, rows: readonly TripRow[]): Promise<Trip[]> {
  const totals = await tripTotals(
    db,
    companyId,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    id: idOf(row.id),
    number: row.number,
    status: row.status,
    truck: { id: idOf(row.truck_id), plate: row.plate },
    driver: { id: idOf(row.driver_id), name: row.driver_name },
    salaryMinor: row.salary_minor,
    odometerStartKm: row.odometer_start_km,
    odometerEndKm: row.odometer_end_km,
    startedOn: row.started_on,
    closedAt: row.closed_at?.toISOString() ?? null,
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    loadsCount: row.loads_count,
    totals: totalsJson(totals.get(row.id)!),
  }));
}

/** A trip of the company; null when it has none by this id (another company's is none). */
export async function tripOf(db: Queryable, companyId: string, id: string | number): Promise<Trip | null> {
  const found = await db.query<TripRow>(`${TRIPS_SQL} AND t.id = $2`, [companyId, id]);
  return found.rows[0] ? (await toTrips(db, companyId, found.rows))[0]! : null;
}

type LoadRow = {
  id: string;
  trip_id: string;
  accrual_document_id: string;
  client_id: string;
  client_name: string;
  from_city_id: string;
  from_ru: string;
  from_uz: string;
  to_city_id: string;
  to_ru: string;
  to_uz: string;
  load_date: string;
  currency_code: string;
  amount_minor: string;
  usd_minor: string;
  paid_minor: string;
  hidden_at: Date | null;
};

/**
 * The loads of trips of a company ($1) with what their current accrual is worth (the debt line of that accrual says
 * it) and what is paid of them: the allocations that count.
 */
const LOADS_SQL = `
  SELECT l.id, l.trip_id, l.accrual_document_id, l.client_id, c.name AS client_name,
         l.from_city_id, f.name_ru AS from_ru, f.name_uz AS from_uz, l.to_city_id, t.name_ru AS to_ru, t.name_uz AS to_uz,
         to_char(l.load_date, 'YYYY-MM-DD') AS load_date, l.currency_code, l.amount_minor::text AS amount_minor,
         (SELECT COALESCE(sum(e.usd_minor), 0)::text FROM entry_lines e WHERE e.document_id = l.accrual_document_id AND e.account = 'client_receivable') AS usd_minor,
         (SELECT COALESCE(sum(a.amount_minor), 0)::text FROM live_payment_allocations a WHERE a.company_id = l.company_id AND a.load_id = l.id) AS paid_minor,
         d.hidden_at
    FROM loads l
    JOIN documents d ON d.company_id = l.company_id AND d.id = l.accrual_document_id
    JOIN clients c ON c.company_id = l.company_id AND c.id = l.client_id
    JOIN cities f ON f.company_id = l.company_id AND f.id = l.from_city_id
    JOIN cities t ON t.company_id = l.company_id AND t.id = l.to_city_id
   WHERE l.company_id = $1 AND l.kind = 'trip'`;

const toLoad = (row: LoadRow): Load => ({
  id: row.id,
  tripId: idOf(row.trip_id),
  documentId: row.accrual_document_id,
  client: { id: idOf(row.client_id), name: row.client_name },
  fromCity: { id: idOf(row.from_city_id), nameRu: row.from_ru, nameUz: row.from_uz },
  toCity: { id: idOf(row.to_city_id), nameRu: row.to_ru, nameUz: row.to_uz },
  loadDate: row.load_date,
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  usdMinor: row.usd_minor,
  paidMinor: row.paid_minor,
  paymentStatus: paymentStatusOf(BigInt(row.amount_minor), BigInt(row.paid_minor)),
  hiddenAt: row.hidden_at?.toISOString() ?? null,
});

async function loadOf(db: Queryable, companyId: string, id: string): Promise<Load> {
  const found = await db.query<LoadRow>(`${LOADS_SQL} AND l.id = $2`, [companyId, id]);
  // The id is used by something that is not a load of a trip of this company.
  if (!found.rows[0]) throw conflict("id_conflict");
  return toLoad(found.rows[0]);
}

// ---------------------------------------------------------------------------------------------------------------
// What the other forms use

/** A trip as a form needs it: whose it is and where it stands. */
export type TripRef = { id: string; truckId: string; driverId: string; status: TripStatus };

type TripRefRow = { id: string; truck_id: string; driver_id: string; status: TripStatus };
const toRef = (row: TripRefRow): TripRef => ({ id: row.id, truckId: row.truck_id, driverId: row.driver_id, status: row.status });

/** The trip of the company by this id, or null. `lock` holds its row until the transaction ends. */
export async function findTrip(client: Queryable, companyId: string, tripId: number | string, lock: "" | "FOR SHARE" | "FOR UPDATE" = ""): Promise<TripRef | null> {
  const found = await client.query<TripRefRow>(`SELECT id, truck_id, driver_id, status FROM trips WHERE company_id = $1 AND id = $2 ${lock}`, [companyId, tripId]);
  return found.rows[0] ? toRef(found.rows[0]) : null;
}

/** Whether a trip in this state takes loads and expenses. */
export const isOpenTrip = (status: TripStatus): boolean => OPEN_TRIP_STATUSES.includes(status);

/** See the top of this file. */
export async function requireOpenTrip(client: pg.PoolClient, companyId: string, tripId: number | string): Promise<TripRef> {
  const trip = await findTrip(client, companyId, tripId, "FOR SHARE");
  // A trip of another company is, from here, no trip at all.
  if (!trip) throw notFound();
  if (!isOpenTrip(trip.status)) throw conflict("wrong_status");
  return trip;
}

/** Whether a member with this role adds to, corrects and cancels what a trip in this state holds: see the top of this file. */
export const mayWriteTrip = (status: TripStatus, role: Role): boolean => isOpenTrip(status) || role === "admin";

/** See the top of this file. */
export async function requireWritableTrip(client: pg.PoolClient, companyId: string, tripId: number | string, role: Role): Promise<TripRef> {
  const trip = await findTrip(client, companyId, tripId, "FOR SHARE");
  if (!trip) throw notFound();
  // After its driver has closed the trip only the admin corrects it. The owner is told where the trip stands.
  if (!mayWriteTrip(trip.status, role)) throw conflict("wrong_status");
  return trip;
}

/** See the top of this file. */
export async function requireLiveLoad(client: pg.PoolClient, companyId: string, tripId: number | string, loadId: string): Promise<void> {
  // The row on its own, and its accrual afterwards: a request that waited here for a correction of the load must see
  // the document the correction has just pointed it at.
  const found = await client.query<{ trip_id: string | null; accrual_document_id: string }>("SELECT trip_id, accrual_document_id FROM loads WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, loadId]);
  const load = found.rows[0];
  if (!load || load.trip_id !== String(tripId)) throw notFound();
  const accrual = await client.query<{ hidden_at: Date | null }>("SELECT hidden_at FROM documents WHERE company_id = $1 AND id = $2", [companyId, load.accrual_document_id]);
  if (accrual.rows[0]!.hidden_at !== null) throw conflict("load_cancelled");
}

// ---------------------------------------------------------------------------------------------------------------
// The routes

/** What the database refuses on its own, should a request get past the checks of the code (two requests at once). */
const CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  ...ALLOCATION_CONSTRAINTS,
  trips_number_key: conflict("number_taken"),
  // One trip in transit per truck and per driver: the unique indexes are what decides, not a look beforehand.
  trips_truck_in_transit_key: conflict("truck_busy"),
  trips_driver_in_transit_key: conflict("driver_busy"),
  trips_truck_fkey: notFound(),
  trips_driver_fkey: notFound(),
  trips_status_step: conflict("wrong_status"),
  // The odometer at the start above the one the trip was closed with: not a reading of this trip.
  trips_odometer_check: badRequest(),
  trips_crew_fixed: conflict("wrong_status"),
  loads_pkey: conflict("id_conflict"),
  loads_company_id_key: conflict("id_conflict"),
  loads_trip_key: conflict("id_conflict"),
  loads_client_key: conflict("id_conflict"),
  loads_client_currency_key: conflict("id_conflict"),
  loads_accrual_document_key: conflict("id_conflict"),
  loads_trip_fkey: notFound(),
  loads_client_fkey: notFound(),
  loads_from_city_fkey: notFound(),
  loads_to_city_fkey: notFound(),
  loads_currency_fkey: badRequest(),
  loads_cities_differ_check: badRequest(),
  loads_client_fixed: conflict("client_fixed"),
};

export type TripRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** The trips and loads of the signed-in member's company. Every query here is bound to that company and to no other. */
export async function registerTrips(app: FastifyInstance, options: TripRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireDispatcher = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !TRIP_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const dispatchers = { onRequest: [app.authenticate, requireDispatcher] };

  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });

  /** A change as the signed-in member, in one transaction whose history names them; a refusal becomes `{"error": code}`. */
  const act = <Result>(request: FastifyRequest, reply: FastifyReply, work: (client: pg.PoolClient) => Promise<Result>) =>
    change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          return await work(client);
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      CONSTRAINTS,
    );

  /** The salary of a body as the column takes it; one above what the reference lists take is no salary. */
  const salaryOf = (text: string): string => {
    if (BigInt(text) > BigInt(MAX_MINOR)) throw badRequest();
    return text;
  };

  app.get<{ Querystring: TripsQuery }>("/api/trips", { ...dispatchers, schema: { querystring: TRIPS_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const limit = request.query.limit === undefined ? TRIPS_PAGE_SIZE : Number(request.query.limit);
    if (limit > TRIPS_PAGE_MAX) return reply.code(400).send({ error: "bad_request" });
    const params: unknown[] = [companyId];
    const bind = (value: unknown): string => `$${params.push(value)}`;
    let where = "";
    if (request.query.status !== undefined) where += ` AND t.status = ANY(${bind(request.query.status.split(","))}::text[])`;
    if (request.query.before !== undefined) where += ` AND t.id < ${bind(request.query.before)}`;
    // Newest first: in the order the trips were created. One more than the page: whether there is a page after it.
    const result = await pool.query<TripRow>(`${TRIPS_SQL}${where} ORDER BY t.id DESC LIMIT ${bind(limit + 1)}`, params);
    const page = await toTrips(pool, companyId, result.rows.slice(0, limit));
    const next = await pool.query<{ number: string }>("SELECT (COALESCE(max(number), 0)::bigint + 1)::text AS number FROM trips WHERE company_id = $1", [companyId]);
    return {
      trips: page,
      nextBefore: result.rows.length > limit ? String(page.at(-1)!.id) : null,
      // What a new trip would be numbered unless the person says otherwise: the form shows it. Nothing is proposed
      // above the largest number a trip may be given: the person then picks a free one.
      nextNumber: BigInt(next.rows[0]!.number) <= BigInt(TRIP_NUMBER_MAX) ? Number(next.rows[0]!.number) : null,
    };
  });

  app.post<{ Body: TripBody }>("/api/trips", { ...dispatchers, schema: { body: TRIP_CREATE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const trip = await act(request, reply, async (client) => {
      const salary = body.salaryMinor === undefined ? null : salaryOf(body.salaryMinor);
      await requireActive(client, "trucks", companyId, body.truckId!);
      await requireActive(client, "drivers", companyId, body.driverId!);
      // The number, unless given, is the highest of the company and one. Two trips created at the same moment would
      // take the same one: the unique set lets the first in, the second waits for it, is refused and counts again.
      for (let attempt = 0; ; attempt++) {
        await client.query("SAVEPOINT trip_number");
        try {
          // The next number is counted by the database, with room to spare (a bigint), and looked at before it is
          // written: one above the largest a trip may be given is not given by the server on its own.
          const number = body.number ?? Number((await client.query<{ number: string }>("SELECT LEAST(COALESCE(max(number), 0)::bigint + 1, $2::bigint)::text AS number FROM trips WHERE company_id = $1", [companyId, TRIP_NUMBER_MAX + 1])).rows[0]!.number);
          if (number > TRIP_NUMBER_MAX) throw conflict("number_limit");
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO trips (company_id, created_by, number, truck_id, driver_id, salary_minor, odometer_start_km)
             VALUES ($1, $2, $3::integer, $4, $5,
                     COALESCE($6::bigint, 0),
                     $7)
             RETURNING id`,
            [companyId, request.auth!.user.id, number, body.truckId, body.driverId, salary, body.odometerStartKm ?? null],
          );
          await client.query("RELEASE SAVEPOINT trip_number");
          await note(client, { companyId, actor: request.auth!.user.id, at: now(), timeZone }, "trip_ready", { tripId: inserted.rows[0]!.id });
          return (await tripOf(client, companyId, inserted.rows[0]!.id))!;
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT trip_number");
          const taken = (error as { constraint?: string }).constraint === "trips_number_key";
          // A number the person gave and somebody has: said as it is (`number_taken`, by the table of constraints).
          if (!taken || body.number !== undefined || attempt >= 100) throw error;
        }
      }
    });
    if (reply.sent) return reply;
    return reply.code(201).send({ trip });
  });

  app.get<{ Params: { id: string } }>("/api/trips/:id", { ...dispatchers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const trip = await tripOf(pool, companyId, request.params.id);
    if (!trip) return reply.code(404).send({ error: "not_found" });
    const loads = await pool.query<LoadRow>(`${LOADS_SQL} AND l.trip_id = $2 AND d.hidden_at IS NULL ORDER BY l.load_date, l.created_at, l.id`, [companyId, request.params.id]);
    const expenses = await tripExpenses(pool, companyId, request.params.id);
    const exchanges = await tripExchanges(pool, companyId, request.params.id);
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    const today = businessDay(now(), timeZone);
    const shown = expenses.map(toExpense);
    return {
      trip,
      loads: loads.rows.map(toLoad),
      // From the cash desk and from the driver's wallet: who paid, the fuel fields and the proof are on each.
      expenses: shown,
      // What the driver exchanged on this trip, with the rate he got beside the reference one.
      exchanges: exchanges.map(toExchange),
      totals: trip.totals,
      // What the owner looks at before he confirms the trip.
      closing: await closingOf(companyId, trip, shown, today),
      // What the forms of the page need: the last day a document may carry, and the day through which the periods are closed.
      today,
      closedThrough: settings.rows[0]?.closed_through ?? null,
    };
  });

  /** See `TripClosing`. The advances are read here and not through advances.ts, which itself reads trips through this file. */
  const closingOf = async (companyId: string, trip: Trip, expenses: Expense[], today: string): Promise<TripClosing> => {
    const row = await pool.query<{ closed_by_name: string | null; confirmed_by_name: string | null; salary_document_id: string | null }>(
      `SELECT closer.name AS closed_by_name, confirmer.name AS confirmed_by_name, t.salary_document_id
         FROM trips t
         LEFT JOIN memberships closer ON closer.company_id = t.company_id AND closer.user_id = t.closed_by
         LEFT JOIN memberships confirmer ON confirmer.company_id = t.company_id AND confirmer.user_id = t.confirmed_by
        WHERE t.company_id = $1 AND t.id = $2`,
      [companyId, trip.id],
    );
    const pending = await pool.query<{ id: string; issue_document_id: string; doc_date: string; currency_code: string; amount_minor: string; usd_minor: string; issued_by: string | null }>(
      `SELECT a.id, a.issue_document_id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, a.currency_code, a.amount_minor::text AS amount_minor,
              (SELECT COALESCE(sum(e.usd_minor), 0)::text FROM entry_lines e WHERE e.document_id = a.issue_document_id AND e.account = 'advance_pending') AS usd_minor,
              author.name AS issued_by
         FROM advances a
         JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
         LEFT JOIN memberships author ON author.company_id = a.company_id AND author.user_id = a.created_by
        WHERE a.company_id = $1 AND a.trip_id = $2 AND d.hidden_at IS NULL AND a.confirm_document_id IS NULL
        ORDER BY d.doc_date, d.seq`,
      [companyId, trip.id],
    );
    const waiting = expenses.filter((expense) => expense.proofStatus === "waiting");
    return {
      closedBy: row.rows[0]?.closed_by_name ?? null,
      confirmedBy: row.rows[0]?.confirmed_by_name ?? null,
      waitingProof: { count: waiting.length, expenses: waiting },
      pendingAdvances: pending.rows.map((advance) => ({
        id: advance.id,
        documentId: advance.issue_document_id,
        docDate: advance.doc_date,
        currency: advance.currency_code,
        amountMinor: advance.amount_minor,
        usdMinor: advance.usd_minor,
        issuedBy: advance.issued_by,
      })),
      wallet: await walletOf(pool, companyId, today, trip.driver.id),
      salaryMinor: trip.salaryMinor,
      salaryDocumentId: row.rows[0]?.salary_document_id ?? null,
    };
  };

  // The truck and the driver only while the trip is "created" and nothing names it; the rest until it is confirmed.
  // (The salary of a confirmed trip is corrected by its own route, in closing.ts: it is accrued in the journal by then.)
  app.patch<{ Params: { id: string }; Body: TripBody }>("/api/trips/:id", { ...dispatchers, schema: { params: ID_PARAMS, body: TRIP_PATCH_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const { id } = request.params;
    const trip = await act(request, reply, async (client) => {
      const current = await findTrip(client, companyId, id, "FOR UPDATE");
      if (!current) throw notFound();
      // A confirmed trip is closed for good: its salary is accrued by what it says.
      if (current.status === "confirmed") throw conflict("wrong_status");
      const columns: Record<string, unknown> = {};
      if (body.number !== undefined) {
        // A number another trip has is refused before anything is written. Two trips that take each other's numbers
        // at the same moment would otherwise each change its own row and then wait, in the unique set of the numbers,
        // for the change of the other: a deadlock, which the database ends after a second by failing one of the two.
        // A number nobody has yet is still for the unique set to decide (`number_taken`, by the table of constraints).
        const holder = await client.query("SELECT 1 FROM trips WHERE company_id = $1 AND number = $2 AND id <> $3", [companyId, body.number, id]);
        if (holder.rowCount !== 0) throw conflict("number_taken");
        columns.number = body.number;
      }
      if (body.salaryMinor !== undefined) columns.salary_minor = salaryOf(body.salaryMinor);
      if (body.odometerStartKm !== undefined) {
        // A trip is closed with both readings (closing.ts refuses one whose start is empty): from then on the
        // reading at its start is corrected, not emptied, or the distance of the trip would be lost after all.
        if (body.odometerStartKm === null && current.status === "closed_by_driver") throw conflict("odometer_start_missing");
        columns.odometer_start_km = body.odometerStartKm;
      }
      if (body.odometerEndKm !== undefined) {
        // The reading the trip was closed with, corrected: there is one only once the trip is closed, and after
        // that only the admin corrects (the same rule as for what the trip holds).
        if (current.status !== "closed_by_driver" || request.auth!.role !== "admin") throw conflict("wrong_status");
        columns.odometer_end_km = body.odometerEndKm;
      }
      // The crew that is there already is no change, whatever the state of the trip.
      const truck = body.truckId !== undefined && String(body.truckId) !== current.truckId;
      const driver = body.driverId !== undefined && String(body.driverId) !== current.driverId;
      if (truck || driver) {
        if (current.status !== "created") throw conflict("wrong_status");
        if (truck) {
          await requireActive(client, "trucks", companyId, body.truckId!);
          columns.truck_id = body.truckId;
        }
        if (driver) {
          await requireActive(client, "drivers", companyId, body.driverId!);
          columns.driver_id = body.driverId;
        }
      }
      const names = Object.keys(columns);
      if (names.length > 0) {
        try {
          await client.query(`UPDATE trips SET ${names.map((name, index) => `${name} = $${index + 3}`).join(", ")} WHERE company_id = $1 AND id = $2`, [companyId, id, ...Object.values(columns)]);
        } catch (error) {
          // A row of another table names the trip together with its truck or its driver (a document, a line of the
          // journal, an expense, later an advance): those keys do not follow a change. Cancelled or not, it was posted
          // against this truck and this driver, so the crew stays.
          const failure = error as { code?: string; table?: string };
          if (failure.code === "23503" && failure.table !== "trips") throw conflict("trip_in_use");
          throw error;
        }
      }
      return (await tripOf(client, companyId, id))!;
    });
    if (reply.sent) return reply;
    return { trip };
  });

  // On its way: created -> in_transit, under the lock of the row.
  app.post<{ Params: { id: string }; Body: StartBody }>(
    "/api/trips/:id/start",
    {
      ...dispatchers,
      // No body at all is a start today with nothing more to say.
      preValidation: async (request) => {
        if (request.body === undefined || request.body === null) request.body = {};
      },
      schema: { params: ID_PARAMS, body: START_BODY },
    },
    async (request, reply) => {
      const companyId = request.auth!.company.id;
      const { id } = request.params;
      const body = request.body;
      const trip = await act(request, reply, async (client) => {
        const today = businessDay(now(), timeZone);
        const startedOn = body.startedOn ?? today;
        if (!isDay(startedOn)) throw badRequest();
        const current = await findTrip(client, companyId, id, "FOR UPDATE");
        if (!current) throw notFound();
        if (current.status !== "created") throw conflict("wrong_status");
        if (startedOn > today) throw conflict("future_date");
        // A truck or a driver switched off after the trip was created does not leave: the trip is given another
        // one first (it is still "created", so it can be).
        await requireActive(client, "trucks", companyId, current.truckId);
        await requireActive(client, "drivers", companyId, current.driverId);
        // Whether the truck or the driver is on another trip is for the unique indexes to say (`truck_busy`,
        // `driver_busy`): two trips started at the same moment both see the other one parked.
        await client.query("UPDATE trips SET status = 'in_transit', started_on = $3::date, odometer_start_km = COALESCE($4::integer, odometer_start_km) WHERE company_id = $1 AND id = $2", [
          companyId,
          id,
          startedOn,
          body.odometerStartKm ?? null,
        ]);
        return (await tripOf(client, companyId, id))!;
      });
      if (reply.sent) return reply;
      return { trip };
    },
  );

  /** Dr the debt of the client (the load) / Cr income (the load, the trip, the truck). */
  const accrualLines = (loadId: string, body: LoadBody, trip: TripRef): LineInput[] => [
    { account: "client_receivable", currency: body.currency, amountMinor: BigInt(body.amountMinor), clientId: body.clientId, loadId },
    { account: "income", currency: body.currency, amountMinor: -BigInt(body.amountMinor), loadId, tripId: trip.id, truckId: trip.truckId },
  ];

  app.post<{ Params: { id: string }; Body: LoadCreateBody }>("/api/trips/:id/loads", { ...dispatchers, schema: { params: ID_PARAMS, body: LOAD_CREATE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const tripId = request.params.id;
    const result = await act(request, reply, async (client) => {
      const who = acting(request);
      // A day the calendar does not have, a route from a city to itself: not a load.
      if (!isDay(body.loadDate) || body.fromCityId === body.toCityId) throw badRequest();
      // First of all (allocations.ts): the load may take what its client has paid ahead.
      await lockClients(client, companyId, [body.clientId]);
      // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
      const existed = await documentExists(client, body.documentId);
      let trip: TripRef | null;
      let inserted = false;
      if (existed) {
        trip = await findTrip(client, companyId, tripId);
        if (!trip) throw notFound();
      } else {
        trip = await requireWritableTrip(client, companyId, tripId, request.auth!.role);
        await requireCurrency(client, companyId, body.currency);
        await requireActive(client, "clients", companyId, body.clientId);
        await requireActive(client, "cities", companyId, body.fromCityId);
        await requireActive(client, "cities", companyId, body.toCityId);
        // The load first: the lines of the accrual name it. Its pointer at the document is checked at commit.
        const row = await client.query(
          `INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind, created_at, created_by)
           VALUES ($1, $2, 'trip', $3, $4, $5, $6, $7::date, $8, $9, $10, 'load_accrual', $11, $12)
           ON CONFLICT DO NOTHING`,
          [body.id, companyId, trip.id, body.clientId, body.fromCityId, body.toCityId, body.loadDate, body.amountMinor, body.currency, body.documentId, who.at, who.actor],
        );
        inserted = row.rowCount === 1;
        // The id of the load is taken. By this very request, sent twice at the same moment (its document is there
        // now, and is compared below), or by another load: then nothing is written.
        if (!inserted && !(await documentExists(client, body.documentId))) throw conflict("id_conflict");
      }
      const posted = await postDocument(client, { ...who, id: body.documentId, kind: "load_accrual", docDate: body.loadDate, tripId: trip.id, truckId: trip.truckId, lines: accrualLines(body.id, body, trip) });
      if (posted.created !== inserted) throw conflict("id_conflict");
      if (!posted.created) {
        // The document was there: the request is the same one again only if it is a version of the accrual of this very load.
        const load = await client.query<{ accrual_document_id: string; trip_id: string | null }>("SELECT accrual_document_id, trip_id FROM loads WHERE company_id = $1 AND id = $2", [companyId, body.id]);
        if (!load.rows[0] || load.rows[0].trip_id !== trip.id || !(await documentVersions(client, companyId, load.rows[0].accrual_document_id)).includes(body.documentId)) throw conflict("id_conflict");
      } else {
        // What the client has paid ahead in this currency closes the new load, oldest payment first.
        await allocate(client, companyId, body.clientId, body.currency);
      }
      return { created: posted.created, load: await loadOf(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ load: result.load });
  });

  type StoredLoad = {
    trip_id: string;
    client_id: string;
    from_city_id: string;
    to_city_id: string;
    load_date: string;
    amount_minor: string;
    currency_code: string;
    accrual_document_id: string;
    /** The day of the accrual the load points at: the day of the load, or the day it was last corrected when the load is of a closed period. */
    doc_date: string;
    hidden_at: Date | null;
  };

  /**
   * A load of a trip of the company, its client and then its row locked: a correction and a cancellation of one load
   * go one after the other. The row is locked on its own and its accrual is read afterwards: a request that waited here for another
   * one must see the document the other one has just pointed the load at.
   */
  const lockLoad = async (client: pg.PoolClient, companyId: string, id: string): Promise<StoredLoad> => {
    // The client first (allocations.ts): what follows may change which payment closes which load. The client of a
    // load never changes, so it can be read before anything is locked.
    const owner = await client.query<{ client_id: string }>("SELECT client_id FROM loads WHERE company_id = $1 AND id = $2 AND kind = 'trip'", [companyId, id]);
    if (!owner.rows[0]) throw notFound();
    await lockClients(client, companyId, [owner.rows[0].client_id]);
    const found = await client.query<Omit<StoredLoad, "doc_date" | "hidden_at">>(
      `SELECT trip_id, client_id, from_city_id, to_city_id, to_char(load_date, 'YYYY-MM-DD') AS load_date, amount_minor::text AS amount_minor, currency_code, accrual_document_id
         FROM loads
        WHERE company_id = $1 AND id = $2 AND kind = 'trip'
          FOR UPDATE`,
      [companyId, id],
    );
    if (!found.rows[0]) throw notFound();
    const accrual = await client.query<{ doc_date: string; hidden_at: Date | null }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS doc_date, hidden_at FROM documents WHERE company_id = $1 AND id = $2", [companyId, found.rows[0].accrual_document_id]);
    return { ...found.rows[0], ...accrual.rows[0]! };
  };

  // The correction. What changes the money (the amount, the currency, the day) goes through the journal: the old
  // accrual is reversed, a new one is written, the load is changed and pointed at it. A change of the route alone
  // changes the row, and the history keeps what it said. The trip and the client of a load do not change.
  app.put<{ Params: { id: string }; Body: LoadBody }>("/api/loads/:id", { ...dispatchers, schema: { params: LOAD_PARAMS, body: LOAD_EDIT_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const { id } = request.params;
    const load = await act(request, reply, async (client) => {
      if (!isDay(body.loadDate) || body.fromCityId === body.toCityId) throw badRequest();
      const stored = await lockLoad(client, companyId, id);
      const trip = await requireWritableTrip(client, companyId, stored.trip_id, request.auth!.role);
      // The lines of the journal name the load together with its client, and they never change: another client is
      // another load (cancel this one and add it anew).
      if (String(body.clientId) !== stored.client_id) throw conflict("client_fixed");
      const route = String(body.fromCityId) !== stored.from_city_id || String(body.toCityId) !== stored.to_city_id;
      const dated = body.loadDate !== stored.load_date;
      const money = dated || body.amountMinor !== stored.amount_minor || body.currency !== stored.currency_code;
      // A load that lies in a closed period keeps its day: the age of the debt counts from it, and a correction of
      // such a load lands on today in the journal whatever day is asked for. A request for another day is told so.
      const closedThrough = await lockPeriod(client, companyId);
      if (dated && closedThrough !== null && stored.load_date <= closedThrough) throw conflict("period_closed");

      let documentId = stored.accrual_document_id;
      const again = documentId === body.documentId;
      if (again && money) {
        // The load points at this document already: the same correction, asked for again. It is compared with what
        // it wrote, through the document it replaced.
        const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, body.documentId]);
        if (!previous.rows[0]) throw conflict("id_conflict");
        documentId = previous.rows[0].id;
      } else {
        if (stored.hidden_at !== null) throw conflict("already_hidden");
        // What the correction changes must be allowed now; what it leaves as it was is not asked again.
        if (body.currency !== stored.currency_code) await requireCurrency(client, companyId, body.currency);
        if (String(body.fromCityId) !== stored.from_city_id) await requireActive(client, "cities", companyId, body.fromCityId);
        if (String(body.toCityId) !== stored.to_city_id) await requireActive(client, "cities", companyId, body.toCityId);
      }

      if (!money) {
        if (route) await client.query("UPDATE loads SET from_city_id = $3, to_city_id = $4 WHERE company_id = $1 AND id = $2", [companyId, id, body.fromCityId, body.toCityId]);
        return loadOf(client, companyId, id);
      }
      // The day of the new accrual. A correction that leaves the day of the load as it is leaves the day of its
      // document as it is too (the journal then keeps its valuation); the two differ once a load of a closed period
      // has been corrected, when the document is dated on the day of the correction.
      const docDate = dated || again ? body.loadDate : stored.doc_date;
      // The allocations give way first. Another currency: the rows name the old one, all of them go. An amount below
      // what is allocated: they go as well, and the allocation below starts the load anew. The database refuses the
      // change of the row otherwise.
      const otherCurrency = body.currency !== stored.currency_code;
      if (!again && (otherCurrency || BigInt(body.amountMinor) < (await paidOf(client, companyId, id)))) await releaseLoad(client, companyId, id);
      const replaced = await replaceDocument(client, {
        ...acting(request),
        documentId,
        document: { id: body.documentId, docDate, tripId: trip.id, truckId: trip.truckId, lines: accrualLines(id, body, trip) },
      });
      if (replaced.created) {
        // The day the client owes from moves only when the journal took the new day as the day of the operation. It
        // did not when the accrual corrected is of a closed period: the new document is then dated today and valued
        // as before, and the load keeps its day (the age of the debt counts from it).
        const moved = !dated || replaced.document.docDate !== body.loadDate || replaced.document.valueDate !== body.loadDate;
        await client.query("UPDATE loads SET accrual_document_id = $3, from_city_id = $4, to_city_id = $5, load_date = $6::date, amount_minor = $7, currency_code = $8 WHERE company_id = $1 AND id = $2", [
          companyId,
          id,
          body.documentId,
          body.fromCityId,
          body.toCityId,
          moved ? stored.load_date : body.loadDate,
          body.amountMinor,
          body.currency,
        ]);
        // A larger load takes what the client has paid ahead; what a smaller one or another currency freed goes to
        // the next unpaid load of the client.
        await allocate(client, companyId, stored.client_id, body.currency);
        if (otherCurrency) await allocate(client, companyId, stored.client_id, stored.currency_code);
      }
      return loadOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { load };
  });

  // Cancellation: the accrual is reversed, and the load stays pointing at it. That is how it is known as cancelled.
  app.post<{ Params: { id: string } }>("/api/loads/:id/cancel", { ...dispatchers, schema: { params: LOAD_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const load = await act(request, reply, async (client) => {
      const stored = await lockLoad(client, companyId, id);
      await requireWritableTrip(client, companyId, stored.trip_id, request.auth!.role);
      if (stored.hidden_at !== null) throw conflict("already_hidden");
      // An expense that stands names this load (a dispatcher's commission): it is cancelled or moved first, or it
      // would be left on a load that is not there.
      const used = await client.query(
        `SELECT 1 FROM expenses e JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
          WHERE e.company_id = $1 AND e.load_id = $2 AND d.hidden_at IS NULL LIMIT 1`,
        [companyId, id],
      );
      if (used.rowCount !== 0) throw conflict("load_in_use");
      await reverseDocument(client, { ...acting(request), documentId: stored.accrual_document_id });
      // Its allocations stay and stop counting: the accrual they hang on is hidden. What they held of the payments
      // is free again and goes to the next unpaid load of the client.
      await allocate(client, companyId, stored.client_id, stored.currency_code);
      return loadOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { load };
  });
}
