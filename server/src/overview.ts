import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { businessDay, daysBefore, isDay } from "./days.js";
import { usdOf } from "./driver-money.js";
import { accountTotals, accountTotalsBy, tripTotals } from "./journal.js";
import { lastDayOfMonth } from "./month-end.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, journalRefusal } from "./forms.js";
import { renewPaper, type PaperBody } from "./papers.js";
import { ID_PARAMS, Refusal, badRequest, change, idOf, notFound } from "./reference.js";
import { PROFIT_LINES, periodOf, snapshot, type Period } from "./reports.js";
import { supplierDebts } from "./requests.js";
import { TANK_LOW_MILLI, tankLevel } from "./tank.js";
import { settlementBoard } from "./settlements.js";

/**
 * The first screen of the owner and the card of a truck (docs/spec.md, section 27).
 *
 *   GET  /api/overview                     how much was earned, do the trucks work, what waits for the owner, where the
 *                                          money is: one read, in one snapshot
 *   GET  /api/attention                    how many matters wait on the desk and among the trips: the numbers of the menu
 *   GET  /api/trucks/:id/card              a truck: its parameters, papers, trips with their profit, costs outside trips
 *   POST /api/trucks/:id/papers            { kind, until }: a paper is renewed
 *   POST /api/trips/:id/called             the owner got in touch with the driver: no reminder for a day
 *   GET  /api/reports/repairs?from&to      the repairs: by truck and one by one
 *
 * The owner and the admin; every query is bound to the company of the session.
 */

type Queryable = pg.Pool | pg.PoolClient;

/** A driver on the road who has sent no mark for this long is called. */
const QUIET_MS = 24 * 60 * 60 * 1000;
/** A paper of a truck is reminded of when so many days are left. */
export const PAPER_DAYS = 14;
/** How many months the line of the profit shows. */
const MONTHS = 6;

export type TruckState = "go" | "ready" | "idle";
export type ConfirmKind = "money" | "diesel" | "shortage" | "odometer" | "desks";

export type Todo =
  | { kind: "confirm"; count: number; about: ConfirmKind[] }
  /** The driver says he has not received what was handed to him. */
  | { kind: "denied"; driver: { id: number; name: string } }
  | { kind: "confirmTrip"; tripId: number; plate: string }
  /** `going`: the truck is still on the road and its next trip has no load; `days` it has stood, null when it never drove. */
  | { kind: "buildTrip"; tripId: number | null; truckId: number; plate: string; going: boolean; days: number | null }
  | { kind: "call"; reason: "quiet" | "coupons"; days: number | null; litersMilli: string | null; until: string | null; tripId: number; plate: string; driver: { id: number; name: string; phone: string | null }; mark: { at: string; point: string | null } | null }
  | { kind: "paper"; paper: "insurance" | "inspection"; truckId: number; plate: string; until: string; daysLeft: number }
  | { kind: "coupons"; litersMilli: string; until: string }
  /** The tank of the company is low. */
  | { kind: "tank"; litersMilli: string };

export type Overview = {
  today: string;
  /** Oldest first, this month last. */
  profit: { month: string; profitUsdMinor: string }[];
  trucks: { id: number; plate: string; state: TruckState; days: number | null }[];
  todo: Todo[];
  /** The three parts of the owner's money, and what is added to or taken from them when everything is counted. */
  money: {
    cashUsdMinor: string;
    driversUsdMinor: string;
    clientsUsdMinor: string;
    pendingUsdMinor: string;
    couponsUsdMinor: string;
    /** The diesel in the tank. */
    tankUsdMinor: string;
    /** Paid for the papers of the trucks and not a cost yet. */
    papersUsdMinor: string;
    suppliersUsdMinor: string;
    salariesUsdMinor: string;
    prepaidUsdMinor: string;
  };
  repairUsdMinor: string;
};

const days = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const sumUsd = (totals: readonly { usdMinor: bigint }[]): bigint => totals.reduce((sum, total) => sum + total.usdMinor, 0n);

/** What waits for the owner on the desk: the cards of the tab "To confirm", counted. */
async function toConfirm(db: Queryable, companyId: string, differences: number): Promise<{ count: number; about: ConfirmKind[] }> {
  const row = (
    await db.query<{ claims: number; money: number; diesel: number; other: number; coupons: number; odometers: number; desks: number }>(
      `SELECT (SELECT count(*)::int FROM advance_claims WHERE company_id = $1 AND status = 'pending') AS claims,
              (SELECT count(*)::int FROM money_requests WHERE company_id = $1 AND status = 'pending') AS money,
              (SELECT count(*)::int FROM payment_requests WHERE company_id = $1 AND status = 'pending' AND supplier_id IS NULL AND liters_milli IS NOT NULL) AS diesel,
              (SELECT count(*)::int FROM payment_requests WHERE company_id = $1 AND status = 'pending' AND supplier_id IS NULL AND liters_milli IS NULL) AS other,
              (SELECT count(*)::int FROM coupon_requests WHERE company_id = $1 AND status = 'pending') AS coupons,
              (SELECT count(*)::int FROM trips t JOIN trip_marks m ON m.company_id = t.company_id AND m.trip_id = t.id AND m.kind = 'start'
                WHERE t.company_id = $1 AND t.status IN ('in_transit', 'closed_by_driver') AND t.start_odometer_ok_at IS NULL AND t.odometer_rejected IS DISTINCT FROM 'start') AS odometers,
              (SELECT count(*)::int FROM desk_transfers WHERE company_id = $1 AND status = 'pending' AND to_desk_id IS NULL) AS desks`,
      [companyId],
    )
  ).rows[0]!;
  const parts: [ConfirmKind, number][] = [
    ["money", row.claims + row.money + row.other],
    ["diesel", row.diesel + row.coupons],
    ["shortage", differences],
    ["odometer", row.odometers],
    ["desks", row.desks],
  ];
  return { count: parts.reduce((sum, [, count]) => sum + count, 0), about: parts.filter(([, count]) => count > 0).map(([kind]) => kind) };
}

/** The lists of the admin, counted (rows in use), and what others have to finish before the month closes. */
export type AdminOverview = {
  lists: { people: number; withoutLogin: number; trucks: number; points: number; clients: number; suppliers: number; categories: number };
  /** The day the books begin: the earliest opening balance that stands. */
  startedOn: string | null;
  /** Trips that wait for the owner's word, requests nobody answered, money on its way to a desk, money a driver has not said he got. */
  todo: { trips: number; requests: number; transfers: number; receipts: number };
};

async function adminOverviewOf(db: Queryable, companyId: string, requests: number): Promise<AdminOverview> {
  const row = (
    await db.query<Record<"people" | "without_login" | "trucks" | "points" | "clients" | "suppliers" | "categories" | "trips" | "transfers" | "receipts", number> & { started_on: string | null }>(
      `SELECT (SELECT count(*)::int FROM drivers WHERE company_id = $1 AND is_active) + (SELECT count(*)::int FROM memberships WHERE company_id = $1 AND is_active AND role <> 'driver') AS people,
              (SELECT count(*)::int FROM drivers WHERE company_id = $1 AND is_active AND user_id IS NULL) AS without_login,
              (SELECT count(*)::int FROM trucks WHERE company_id = $1 AND is_active) AS trucks,
              (SELECT count(*)::int FROM points WHERE company_id = $1 AND is_active) AS points,
              (SELECT count(*)::int FROM clients WHERE company_id = $1 AND is_active) AS clients,
              (SELECT count(*)::int FROM suppliers WHERE company_id = $1 AND is_active) AS suppliers,
              (SELECT count(*)::int FROM expense_categories WHERE company_id = $1 AND is_active AND parent_id IS NULL AND (system_code IS NULL OR system_code = 'other')) AS categories,
              (SELECT count(*)::int FROM trips WHERE company_id = $1 AND status = 'closed_by_driver') AS trips,
              (SELECT count(*)::int FROM desk_transfers WHERE company_id = $1 AND status = 'pending' AND to_desk_id IS NOT NULL) AS transfers,
              (SELECT count(*)::int FROM advances a JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
                WHERE a.company_id = $1 AND a.confirm_document_id IS NULL AND d.hidden_at IS NULL) AS receipts,
              (SELECT to_char(min(doc_date), 'YYYY-MM-DD') FROM documents WHERE company_id = $1 AND kind = 'opening_balance' AND hidden_at IS NULL) AS started_on`,
      [companyId],
    )
  ).rows[0]!;
  return {
    lists: { people: row.people, withoutLogin: row.without_login, trucks: row.trucks, points: row.points, clients: row.clients, suppliers: row.suppliers, categories: row.categories },
    startedOn: row.started_on,
    todo: { trips: row.trips, requests, transfers: row.transfers, receipts: row.receipts },
  };
}

/** The trips whose driver is back and has settled everything: only the word of the owner is missing. */
async function readyTrips(db: Queryable, companyId: string, owing: ReadonlySet<number>): Promise<{ tripId: number; plate: string }[]> {
  const rows = await db.query<{ id: string; plate: string; driver_id: string }>(
    `SELECT t.id, k.plate, t.driver_id
       FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
      WHERE t.company_id = $1 AND t.status = 'closed_by_driver' AND t.odometer_rejected IS NULL
        AND NOT EXISTS (SELECT 1 FROM advances a JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
                         WHERE a.company_id = t.company_id AND a.trip_id = t.id AND a.confirm_document_id IS NULL AND d.hidden_at IS NULL)
      ORDER BY t.closed_at, t.id`,
    [companyId],
  );
  return rows.rows.filter((row) => !owing.has(idOf(row.driver_id))).map((row) => ({ tripId: idOf(row.id), plate: row.plate }));
}

type TruckRow = { id: string; plate: string; insurance_until: string | null; inspection_until: string | null; going: boolean; next_trip: string | null; next_loads: number; last_day: string | null };

/** The trucks in use, each with what it does now. `last_day`: when its last trip ended. */
const truckRows = async (db: Queryable, companyId: string, timeZone: string): Promise<TruckRow[]> =>
  (
    await db.query<TruckRow>(
      `SELECT k.id, k.plate, to_char(k.insurance_until, 'YYYY-MM-DD') AS insurance_until, to_char(k.inspection_until, 'YYYY-MM-DD') AS inspection_until,
              EXISTS (SELECT 1 FROM trips t WHERE t.company_id = k.company_id AND t.truck_id = k.id AND t.status = 'in_transit') AS going,
              n.id AS next_trip,
              COALESCE((SELECT count(*)::int FROM live_loads l WHERE l.company_id = k.company_id AND l.trip_id = n.id), 0) AS next_loads,
              (SELECT to_char(max(t.closed_at AT TIME ZONE $2), 'YYYY-MM-DD') FROM trips t WHERE t.company_id = k.company_id AND t.truck_id = k.id) AS last_day
         FROM trucks k
         LEFT JOIN LATERAL (SELECT t.id FROM trips t WHERE t.company_id = k.company_id AND t.truck_id = k.id AND t.status = 'created' ORDER BY t.number LIMIT 1) n ON true
        WHERE k.company_id = $1 AND k.is_active
        ORDER BY upper(k.plate), k.id`,
      [companyId, timeZone],
    )
  ).rows;

const stateOf = (row: TruckRow): TruckState => (row.going ? "go" : row.next_loads > 0 ? "ready" : "idle");

/** The drivers on the road who have been silent for a day, or whose coupons are about to run out, unless called within a day. */
async function toCall(db: Queryable, companyId: string, at: Date, today: string): Promise<Todo[]> {
  const rows = await db.query<{ trip_id: string; driver_id: string; name: string; phone: string | null; plate: string; mark_at: Date | null; point: string | null; last_at: Date | null; liters: string | null; until: string | null }>(
    `SELECT t.id AS trip_id, t.driver_id, d.name, d.phone, k.plate, m.happened_at AS mark_at, m.point,
            COALESCE(m.happened_at, t.started_on::timestamp AT TIME ZONE 'UTC') AS last_at,
            c.liters, c.until
       FROM trips t JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
       JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
       LEFT JOIN LATERAL (SELECT m.happened_at, p.name AS point
                            FROM trip_marks m LEFT JOIN points p ON p.company_id = m.company_id AND p.id = m.point_id
                           WHERE m.company_id = t.company_id AND m.trip_id = t.id ORDER BY m.happened_at DESC, m.odometer_km DESC LIMIT 1) m ON true
       LEFT JOIN LATERAL (SELECT sum(p.liters_milli)::text AS liters, to_char(min(p.valid_until), 'YYYY-MM-DD') AS until
                            FROM coupons c JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id
                           WHERE c.company_id = t.company_id AND c.driver_id = t.driver_id AND c.fill_id IS NULL AND c.write_off_document_id IS NULL
                             AND p.valid_until BETWEEN $2::date AND $2::date + 1) c ON true
      WHERE t.company_id = $1 AND t.status = 'in_transit' AND (t.called_at IS NULL OR t.called_at <= $3)
      ORDER BY last_at, t.id`,
    [companyId, today, new Date(at.getTime() - QUIET_MS)],
  );
  const calls: Todo[] = [];
  for (const row of rows.rows) {
    const about = { kind: "call" as const, tripId: idOf(row.trip_id), plate: row.plate, driver: { id: idOf(row.driver_id), name: row.name, phone: row.phone }, mark: row.mark_at === null ? null : { at: row.mark_at.toISOString(), point: row.point } };
    const silent = row.last_at === null ? 0 : at.getTime() - row.last_at.getTime();
    if (silent > QUIET_MS) calls.push({ ...about, reason: "quiet", days: Math.max(1, Math.round(silent / QUIET_MS)), litersMilli: null, until: null });
    else if (row.liters !== null) calls.push({ ...about, reason: "coupons", days: null, litersMilli: row.liters, until: row.until });
  }
  return calls;
}

const monthOf = (day: string): Period => ({ from: `${day.slice(0, 8)}01`, to: lastDayOfMonth(day) });

/** What was spent on repairs over a period: the marked categories with what is under them. The period is $2 and $3. */
const REPAIR_LINES = `
    FROM entry_lines l
    JOIN documents d ON d.company_id = l.company_id AND d.id = l.document_id
    JOIN expense_categories c ON c.company_id = l.company_id AND c.id = l.category_id
    LEFT JOIN expense_categories u ON u.company_id = c.company_id AND u.id = c.parent_id
   WHERE l.company_id = $1 AND l.account = 'expense' AND (c.is_repair OR u.is_repair) AND d.doc_date BETWEEN $2::date AND $3::date`;

const repairSum = async (db: Queryable, companyId: string, period: Period): Promise<string> =>
  (await db.query<{ usd: string }>(`SELECT COALESCE(sum(l.usd_minor), 0)::text AS usd ${REPAIR_LINES}`, [companyId, period.from, period.to])).rows[0]!.usd;

export async function overviewOf(db: Queryable, companyId: string, at: Date, timeZone: string, viewer: string): Promise<Overview> {
  const today = businessDay(at, timeZone);
  const month = monthOf(today);

  const months: string[] = [];
  for (let day = month.from; months.length < MONTHS; day = `${daysBefore(day, 1).slice(0, 8)}01`) months.unshift(day.slice(0, 7));
  const profits = new Map(
    (
      await db.query<{ month: string; profit: string }>(`SELECT to_char(d.doc_date, 'YYYY-MM') AS month, (-sum(l.usd_minor))::text AS profit ${PROFIT_LINES} GROUP BY 1`, [companyId, `${months[0]}-01`, month.to])
    ).rows.map((row) => [row.month, row.profit]),
  );

  const board = await settlementBoard(db, companyId, today, viewer);
  const owing = new Set([...board.tasks, ...board.differences].map((item) => item.driver.id));
  const trucks = (await truckRows(db, companyId, timeZone)).map((row) => ({ row, id: idOf(row.id), plate: row.plate, state: stateOf(row), days: row.last_day === null ? null : Math.max(0, days(row.last_day, today)) }));

  const todo: Todo[] = [];
  const confirm = await toConfirm(db, companyId, board.differences.length);
  if (confirm.count > 0) todo.push({ kind: "confirm", ...confirm });
  const denied = await db.query<{ id: string; name: string }>(
    `SELECT DISTINCT p.id, p.name
       FROM advances a JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
       JOIN drivers p ON p.company_id = a.company_id AND p.id = a.driver_id
      WHERE a.company_id = $1 AND a.confirm_document_id IS NULL AND d.hidden_at IS NULL AND a.denied_at IS NOT NULL ORDER BY p.name, p.id`,
    [companyId],
  );
  for (const row of denied.rows) todo.push({ kind: "denied", driver: { id: idOf(row.id), name: row.name } });
  for (const trip of await readyTrips(db, companyId, owing)) todo.push({ kind: "confirmTrip", ...trip });
  // A trip without a load: the empty next one of a truck. A truck that has never driven is not reminded of.
  for (const truck of trucks) {
    const empty = truck.row.next_trip !== null && truck.row.next_loads === 0;
    if (empty || (truck.state === "idle" && truck.days !== null)) {
      todo.push({ kind: "buildTrip", tripId: truck.row.next_trip === null ? null : idOf(truck.row.next_trip), truckId: truck.id, plate: truck.plate, going: truck.state === "go", days: truck.days });
    }
  }
  todo.push(...(await toCall(db, companyId, at, today)));
  for (const truck of trucks) {
    for (const [paper, until] of [["insurance", truck.row.insurance_until], ["inspection", truck.row.inspection_until]] as const) {
      if (until !== null && days(today, until) <= PAPER_DAYS) todo.push({ kind: "paper", paper, truckId: truck.id, plate: truck.plate, until, daysLeft: days(today, until) });
    }
  }
  const free = (
    await db.query<{ liters: string | null; until: string | null }>(
      `SELECT sum(p.liters_milli)::text AS liters, to_char(min(p.valid_until), 'YYYY-MM-DD') AS until
         FROM coupons c JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id
        WHERE c.company_id = $1 AND c.driver_id IS NULL AND c.fill_id IS NULL AND c.write_off_document_id IS NULL AND p.valid_until BETWEEN $2::date AND $2::date + 1`,
      [companyId, today],
    )
  ).rows[0]!;
  if (free.liters !== null) todo.push({ kind: "coupons", litersMilli: free.liters, until: free.until! });

  const tank = await tankLevel(db, companyId);
  if (tank.used && tank.liters < TANK_LOW_MILLI) todo.push({ kind: "tank", litersMilli: tank.liters.toString() });

  const clients = await accountTotalsBy(db, companyId, { account: "client_receivable", groupBy: "client" });
  const byClient = new Map<string | null, bigint>();
  for (const total of clients) byClient.set(total.key, (byClient.get(total.key) ?? 0n) + total.usdMinor);
  const owed = [...byClient.values()];
  let suppliers = 0n;
  for (const debt of await supplierDebts(db, companyId)) {
    for (const total of debt.totals) {
      try {
        suppliers += await usdOf(db, companyId, total.currency, BigInt(total.amountMinor), today);
      } catch (error) {
        // A currency without a rate cannot be told in dollars: the debt is in its own list all the same.
        if (!(error instanceof Refusal)) throw error;
      }
    }
  }

  return {
    today,
    profit: months.map((name) => ({ month: name, profitUsdMinor: profits.get(name) ?? "0" })),
    trucks: trucks.map(({ id, plate, state, days: stood }) => ({ id, plate, state, days: stood })),
    todo,
    money: {
      cashUsdMinor: sumUsd(await accountTotals(db, companyId, { account: "cash" })).toString(),
      driversUsdMinor: sumUsd(await accountTotals(db, companyId, { account: "driver_wallet" })).toString(),
      clientsUsdMinor: owed.filter((usd) => usd > 0n).reduce((sum, usd) => sum + usd, 0n).toString(),
      pendingUsdMinor: sumUsd(await accountTotals(db, companyId, { account: "advance_pending" })).toString(),
      couponsUsdMinor: sumUsd(await accountTotals(db, companyId, { account: "coupon_stock" })).toString(),
      tankUsdMinor: tank.usd.toString(),
      papersUsdMinor: sumUsd(await accountTotals(db, companyId, { account: "prepaid_cost" })).toString(),
      suppliersUsdMinor: (-suppliers).toString(),
      salariesUsdMinor: sumUsd(await accountTotals(db, companyId, { account: "driver_payable" })).toString(),
      prepaidUsdMinor: owed.filter((usd) => usd < 0n).reduce((sum, usd) => sum + usd, 0n).toString(),
    },
    repairUsdMinor: await repairSum(db, companyId, month),
  };
}

export type TruckCard = {
  truck: {
    id: number;
    plate: string;
    trailerType: "tent" | "ref";
    make: string | null;
    year: number | null;
    tankLiters: number | null;
    fridgeTankLiters: number | null;
    normL100km: number | null;
    insuranceUntil: string | null;
    inspectionUntil: string | null;
    isActive: boolean;
  };
  state: TruckState;
  odometerKm: number | null;
  /** The trip it is on now. */
  driving: { id: number; number: number; driver: string } | null;
  /** The next trip that is put together or waits for a load. */
  next: { id: number; number: number; loads: number } | null;
  trips: { id: number; number: number; driver: string; startedOn: string | null; closedOn: string | null; km: number | null; profitUsdMinor: string }[];
  expenses: { id: string; nameRu: string; nameUz: string; docDate: string; currency: string; amountMinor: string }[];
};

async function truckCard(db: Queryable, companyId: string, id: string, timeZone: string): Promise<TruckCard | null> {
  const truck = (
    await db.query<{ id: string; plate: string; trailer_type: "tent" | "ref"; make: string | null; year: number | null; tank_liters: number | null; fridge_tank_liters: number | null; norm_l_100km: number | null; insurance_until: string | null; inspection_until: string | null; is_active: boolean }>(
      `SELECT id, plate, trailer_type, make, year, tank_liters, fridge_tank_liters, norm_l_100km, to_char(insurance_until, 'YYYY-MM-DD') AS insurance_until, to_char(inspection_until, 'YYYY-MM-DD') AS inspection_until, is_active
         FROM trucks WHERE company_id = $1 AND id = $2`,
      [companyId, id],
    )
  ).rows[0];
  if (!truck) return null;
  const trips = (
    await db.query<{ id: string; number: number; status: string; driver: string; started_on: string | null; closed_on: string | null; from_km: number | null; to_km: number | null; last_km: number | null; loads: number }>(
      `SELECT t.id, t.number, t.status, d.name AS driver, to_char(t.started_on, 'YYYY-MM-DD') AS started_on, to_char(t.closed_at AT TIME ZONE $3, 'YYYY-MM-DD') AS closed_on,
              t.odometer_start_km AS from_km, t.odometer_end_km AS to_km,
              (SELECT max(m.odometer_km) FROM trip_marks m WHERE m.company_id = t.company_id AND m.trip_id = t.id) AS last_km,
              (SELECT count(*)::int FROM live_loads l WHERE l.company_id = t.company_id AND l.trip_id = t.id) AS loads
         FROM trips t JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
        WHERE t.company_id = $1 AND t.truck_id = $2 ORDER BY t.number DESC LIMIT 50`,
      [companyId, id, timeZone],
    )
  ).rows;
  const totals = await tripTotals(db, companyId, trips.map((trip) => trip.id));
  const expenses = await db.query<{ id: string; name_ru: string; name_uz: string; doc_date: string; currency: string; amount: string }>(
    `SELECT d.id, c.name_ru, c.name_uz, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, l.currency_code AS currency, l.amount_minor::text AS amount
       FROM entry_lines l JOIN documents d ON d.company_id = l.company_id AND d.id = l.document_id
       JOIN expense_categories c ON c.company_id = l.company_id AND c.id = l.category_id
      WHERE l.company_id = $1 AND l.truck_id = $2 AND l.trip_id IS NULL AND l.account = 'expense' AND d.hidden_at IS NULL AND d.reverses_document_id IS NULL
      ORDER BY d.doc_date DESC, d.seq DESC LIMIT 50`,
    [companyId, id],
  );
  const going = trips.find((trip) => trip.status === "in_transit");
  const next = trips.filter((trip) => trip.status === "created").at(-1);
  const readings = trips.flatMap((trip) => [trip.from_km, trip.to_km, trip.last_km]).filter((km): km is number => km !== null);
  return {
    truck: {
      id: idOf(truck.id),
      plate: truck.plate,
      trailerType: truck.trailer_type,
      make: truck.make,
      year: truck.year,
      tankLiters: truck.tank_liters,
      fridgeTankLiters: truck.fridge_tank_liters,
      normL100km: truck.norm_l_100km,
      insuranceUntil: truck.insurance_until,
      inspectionUntil: truck.inspection_until,
      isActive: truck.is_active,
    },
    state: going ? "go" : next && next.loads > 0 ? "ready" : "idle",
    odometerKm: readings.length === 0 ? null : Math.max(...readings),
    driving: going ? { id: idOf(going.id), number: going.number, driver: going.driver } : null,
    next: next ? { id: idOf(next.id), number: next.number, loads: next.loads } : null,
    trips: trips
      .filter((trip) => trip.status !== "created")
      .map((trip) => ({
        id: idOf(trip.id),
        number: trip.number,
        driver: trip.driver,
        startedOn: trip.started_on,
        closedOn: trip.closed_on,
        km: trip.from_km === null ? null : trip.to_km !== null ? trip.to_km - trip.from_km : trip.last_km !== null ? trip.last_km - trip.from_km : null,
        profitUsdMinor: totals.get(trip.id)!.profitUsdMinor.toString(),
      })),
    expenses: expenses.rows.map((row) => ({ id: row.id, nameRu: row.name_ru, nameUz: row.name_uz, docDate: row.doc_date, currency: row.currency, amountMinor: row.amount })),
  };
}

export type RepairsReport = Period & {
  usdMinor: string;
  trucks: { truck: { id: number; plate: string } | null; usdMinor: string }[];
  /** Newest first. `trip` is the number of the trip it was paid on, null when outside trips. A correction is below zero. */
  records: { id: string; nameRu: string; nameUz: string; docDate: string; plate: string | null; trip: number | null; currency: string; amountMinor: string; usdMinor: string }[];
};

async function repairsReport(db: Queryable, companyId: string, period: Period): Promise<RepairsReport> {
  const params = [companyId, period.from, period.to];
  const trucks = await db.query<{ id: string | null; plate: string | null; usd: string }>(
    `SELECT x.truck_id AS id, k.plate, x.usd::text AS usd FROM (SELECT l.truck_id, sum(l.usd_minor) AS usd ${REPAIR_LINES} GROUP BY l.truck_id HAVING sum(l.usd_minor) <> 0) x
       LEFT JOIN trucks k ON k.company_id = $1 AND k.id = x.truck_id ORDER BY x.usd DESC, k.plate`,
    params,
  );
  // A record and its cancellation inside the period are nothing together: neither is listed.
  const records = await db.query<{ id: string; name_ru: string; name_uz: string; doc_date: string; plate: string | null; trip: number | null; currency: string; amount: string; usd: string }>(
    `SELECT x.*, k.plate, t.number AS trip FROM (
       SELECT d.id, d.seq, c.name_ru, c.name_uz, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, l.truck_id, l.trip_id, l.currency_code AS currency, l.amount_minor::text AS amount, l.usd_minor::text AS usd
       ${REPAIR_LINES}
         AND NOT EXISTS (SELECT 1 FROM documents o WHERE o.company_id = d.company_id AND (o.id = d.reverses_document_id OR o.reverses_document_id = d.id) AND o.doc_date BETWEEN $2::date AND $3::date)
     ) x
     LEFT JOIN trucks k ON k.company_id = $1 AND k.id = x.truck_id
     LEFT JOIN trips t ON t.company_id = $1 AND t.id = x.trip_id
     ORDER BY x.doc_date DESC, x.seq DESC LIMIT 200`,
    params,
  );
  return {
    ...period,
    usdMinor: await repairSum(db, companyId, period),
    trucks: trucks.rows.map((row) => ({ truck: row.id === null ? null : { id: idOf(row.id), plate: row.plate! }, usdMinor: row.usd })),
    records: records.rows.map((row) => ({ id: row.id, nameRu: row.name_ru, nameUz: row.name_uz, docDate: row.doc_date, plate: row.plate, trip: row.trip, currency: row.currency, amountMinor: row.amount, usdMinor: row.usd })),
  };
}

const PAPER_BODY = {
  type: "object",
  required: ["kind", "until"],
  additionalProperties: false,
  properties: { id: UUID, kind: { type: "string", enum: ["insurance", "inspection"] }, until: DAY, day: DAY, currency: CURRENCY, amountMinor: AMOUNT, checked: { type: "boolean" } },
} as const;
const PERIOD_QUERY = { type: "object", required: ["from", "to"], additionalProperties: false, properties: { from: DAY, to: DAY } } as const;

export async function registerOverview(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const { pool, now, timeZone } = options;
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || (request.auth.role !== "owner" && request.auth.role !== "admin")) return reply.code(403).send({ error: "forbidden" });
  };
  const owners = { onRequest: [app.authenticate, requireOwner] };

  app.get("/api/overview", owners, (request) => snapshot(pool, (db) => overviewOf(db, request.auth!.company.id, now(), timeZone, request.auth!.user.id)));

  app.get("/api/attention", owners, (request) =>
    snapshot(pool, async (db) => {
      const companyId = request.auth!.company.id;
      const board = await settlementBoard(db, companyId, businessDay(now(), timeZone), request.auth!.user.id);
      const owing = new Set([...board.tasks, ...board.differences].map((item) => item.driver.id));
      return { cash: (await toConfirm(db, companyId, board.differences.length)).count, trips: (await readyTrips(db, companyId, owing)).length };
    }),
  );

  app.get("/api/admin/overview", { onRequest: [app.authenticate, app.requireAdmin] }, (request) =>
    snapshot(pool, async (db): Promise<AdminOverview> => {
      const companyId = request.auth!.company.id;
      const board = await settlementBoard(db, companyId, businessDay(now(), timeZone), request.auth!.user.id);
      return adminOverviewOf(db, companyId, (await toConfirm(db, companyId, board.differences.length)).count);
    }),
  );

  app.get<{ Params: { id: string } }>("/api/trucks/:id/card", { ...owners, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const card = await snapshot(pool, (db) => truckCard(db, request.auth!.company.id, request.params.id, timeZone));
    return card ?? reply.code(404).send({ error: "not_found" });
  });

  // A paper renewed, and what was paid for it (papers.ts).
  app.post<{ Params: { id: string }; Body: PaperBody }>("/api/trucks/:id/papers", { ...owners, schema: { params: ID_PARAMS, body: PAPER_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    await change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          await renewPaper(client, { companyId, actor: request.auth!.user.id, at: now(), timeZone }, request.params.id, request.body);
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      { ...DOCUMENT_CONSTRAINTS, truck_papers_pkey: conflict("id_conflict") },
    );
    if (reply.sent) return reply;
    return snapshot(pool, (db) => truckCard(db, companyId, request.params.id, timeZone));
  });

  app.post<{ Params: { id: string } }>("/api/trips/:id/called", { ...owners, schema: { params: ID_PARAMS } }, async (request, reply) => {
    await change(pool, request, reply, async (client) => {
      const done = await client.query("UPDATE trips SET called_at = $3 WHERE company_id = $1 AND id = $2 AND status = 'in_transit'", [request.auth!.company.id, request.params.id, now()]);
      if (done.rowCount === 1) return;
      const there = await client.query("SELECT 1 FROM trips WHERE company_id = $1 AND id = $2", [request.auth!.company.id, request.params.id]);
      throw there.rowCount === 1 ? conflict("wrong_status") : notFound();
    });
    if (reply.sent) return reply;
    return { called: true };
  });

  app.get<{ Querystring: Period }>("/api/reports/repairs", { ...owners, schema: { querystring: PERIOD_QUERY } }, async (request, reply) => {
    try {
      const period = periodOf(request.query.from, request.query.to);
      return await snapshot(pool, (db) => repairsReport(db, request.auth!.company.id, period));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code });
    }
  });
}
