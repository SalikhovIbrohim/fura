import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { ODOMETER } from "./expenses.js";
import { UUID, conflict } from "./forms.js";
import type { Acting } from "./journal.js";
import { COUNTRIES, type Country } from "./notes.js";
import { note } from "./notify.js";
import { ID_PARAMS, NAME, Refusal, askToCheck, change, cleanName, createBody, idOf, notFound, patchBody, registerList } from "./reference.js";
import { requireDriver, sessionDriver } from "./wallet.js";
import { kmBetween, wayOf, type Way } from "./way.js";

/**
 * Points on the map, the marks of the drivers and the odometer (docs/spec.md, section 21; docs/data-model.md, 5.1, 5.3).
 *
 * A driver presses "I am here": the phone says where and when, he types the odometer. The server finds the point the
 * mark fell in (the nearest of those in use whose radius holds it; none: "away from the points") and keeps it with the
 * mark. The country he is in is the country of the last point he was at: a mark away from any point does not change it.
 *
 * THE LAST ODOMETER of a trip (`lastOdometer`) is the largest reading said on it: at the departure, on the marks, on
 * the requests for diesel that stand, on the fuel he paid for and on what he filled up by coupons. Nothing may be
 * entered below it (409 `odometer_below`), and a jump of more than ODOMETER_JUMP_KM is asked about (409 `check`).
 *
 * THE END OF A TRIP (`requireArrival`, called by closing.ts). While the company has a base in use, a driver ends his
 * trip where he has just made a mark at a base (not the mark of the departure, and after driving at all); the odometer
 * of the end is the last one. Otherwise he says "without a place" and types it (409 `not_at_base` when he does not): the
 * end has no place and the owner sees that. A company with no base ends its trips as before, with the odometer alone.
 *
 * THE ODOMETER AT THE DEPARTURE is the driver's; the owner agrees or sends it back, and so with the one at the end while
 * the trip waits for him. A reading sent back is corrected by the driver between its neighbours. The trip goes on.
 *
 *   /api/points                      the list the admin keeps (GET: the admin and the owner)
 *   GET  /api/me/road                the trip he is on the road with, his marks, the last odometer, the way
 *   POST /api/me/place               { lat, lng }: the point a place falls in, shown before he makes the mark
 *   POST /api/me/marks               { id, lat, lng, accuracyM?, odometerKm, happenedAt?, checked? }
 *   POST /api/me/trips/:id/odometer  { odometerKm }: the reading the owner sent back
 *   GET  /api/odometers              the owner: departures that wait for his word
 *   POST /api/trips/:id/odometer/confirm | /reject { which }
 */

export const ODOMETER_JUMP_KM = 5_000;
const OWNERS: readonly Role[] = ["admin", "owner"];

type Queryable = pg.Pool | pg.PoolClient;

export type Point = { id: number; name: string; country: Country; lat: number; lng: number; radiusKm: number; isBase: boolean; isActive: boolean };
export type Mark = { id: string; kind: "start" | "road" | "end"; lat: number | null; lng: number | null; point: { id: number; name: string; country: Country; isBase: boolean } | null; odometerKm: number; happenedAt: string };

/** The largest odometer said on a trip: see the top of this file. Zero when nobody has said any. */
export async function lastOdometer(db: Queryable, companyId: string, tripId: string): Promise<number> {
  const found = await db.query<{ km: number }>(
    `SELECT GREATEST(
       (SELECT COALESCE(odometer_start_km, 0) FROM trips WHERE company_id = $1 AND id = $2),
       (SELECT COALESCE(max(odometer_km), 0) FROM trip_marks WHERE company_id = $1 AND trip_id = $2),
       (SELECT COALESCE(max(odometer_km), 0) FROM payment_requests WHERE company_id = $1 AND trip_id = $2 AND status NOT IN ('rejected', 'cancelled')),
       (SELECT COALESCE(max(f.odometer_km), 0) FROM fuel_details f JOIN expenses e ON e.company_id = f.company_id AND e.id = f.expense_id
          JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id AND d.hidden_at IS NULL WHERE e.company_id = $1 AND e.trip_id = $2)) AS km`,
    [companyId, tripId],
  );
  return Math.max(found.rows[0]?.km ?? 0, (await couponReadings(db, companyId, tripId)).high ?? 0);
}

/** What was read on a trip while filling up by coupons (coupons.ts): the smallest and the largest, null when there was none. */
async function couponReadings(db: Queryable, companyId: string, tripId: string): Promise<{ low: number | null; high: number | null }> {
  // A database that is being updated may not have the table yet.
  if ((await db.query<{ there: boolean }>("SELECT to_regclass('coupon_fills') IS NOT NULL AS there")).rows[0]!.there === false) return { low: null, high: null };
  return (await db.query<{ low: number | null; high: number | null }>("SELECT min(odometer_km) AS low, max(odometer_km) AS high FROM coupon_fills WHERE company_id = $1 AND trip_id = $2 AND cancelled_at IS NULL", [companyId, tripId])).rows[0]!;
}

/** The marks of a trip in the order of the road. */
export async function marksOf(db: Queryable, companyId: string, tripId: string): Promise<Mark[]> {
  const rows = await db.query<{ id: string; kind: Mark["kind"]; lat: string | null; lng: string | null; odometer_km: number; happened_at: Date; point_id: string | null; name: string | null; country: Country | null; is_base: boolean | null }>(
    `SELECT m.id, m.kind, m.lat, m.lng, m.odometer_km, m.happened_at, m.point_id, p.name, p.country, p.is_base
       FROM trip_marks m LEFT JOIN points p ON p.company_id = m.company_id AND p.id = m.point_id
      WHERE m.company_id = $1 AND m.trip_id = $2
      ORDER BY m.odometer_km, m.happened_at, (m.kind = 'start') DESC, m.received_at, m.id`,
    [companyId, tripId],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    point: row.point_id === null ? null : { id: idOf(row.point_id), name: row.name!, country: row.country!, isBase: row.is_base! },
    odometerKm: row.odometer_km,
    happenedAt: row.happened_at.toISOString(),
  }));
}

/** Where the marks say the driver is: the country of the last point he was at, Uzbekistan before any. */
export const countryOf = (marks: readonly Mark[]): Country => [...marks].reverse().find((mark) => mark.point !== null)?.point?.country ?? "uz";

/** Whether the last mark is one a trip can end with: at a base, not the departure, the truck driven since. */
const atBase = (marks: readonly Mark[], startKm: number | null): boolean => {
  const last = marks.at(-1);
  return last !== undefined && last.kind === "road" && last.point !== null && last.point.isBase && last.odometerKm > (startKm ?? 0);
};

const activePoints = async (db: Queryable, companyId: string): Promise<Point[]> =>
  (await db.query<PointRow>("SELECT id, name, country, lat, lng, radius_km, is_base, is_active FROM points WHERE company_id = $1 AND is_active ORDER BY id", [companyId])).rows.map(toPoint);

/** The point a place falls in: the nearest of those whose radius holds it. */
export function pointAt(points: readonly Point[], lat: number, lng: number): Point | null {
  const near = points.map((point) => ({ point, km: kmBetween(lat, lng, point.lat, point.lng) })).filter((item) => item.km <= item.point.radiusKm);
  return near.sort((a, b) => a.km - b.km)[0]?.point ?? null;
}

export type Place = { lat: number; lng: number; accuracyM?: number };

async function insertMark(
  client: pg.PoolClient,
  acting: Acting,
  mark: { id: string | null; tripId: string; driverId: string; kind: Mark["kind"]; place: Place | null; odometerKm: number; happenedAt: Date },
): Promise<void> {
  const companyId = String(acting.companyId);
  const point = mark.place === null ? null : pointAt(await activePoints(client, companyId), mark.place.lat, mark.place.lng);
  await client.query(
    `INSERT INTO trip_marks (id, company_id, trip_id, driver_id, kind, lat, lng, accuracy_m, point_id, odometer_km, happened_at, received_at, created_by)
     VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [mark.id, companyId, mark.tripId, mark.driverId, mark.kind, mark.place?.lat ?? null, mark.place?.lng ?? null, mark.place?.accuracyM === undefined ? null : Math.round(mark.place.accuracyM), point?.id ?? null, mark.odometerKm, mark.happenedAt, acting.at, acting.actor],
  );
}

/**
 * The first mark of a trip its driver has just taken onto the road (driver.ts). The odometer is not below the one the
 * truck came back with from its trip before.
 */
export async function markDeparture(client: pg.PoolClient, acting: Acting, trip: { id: string; truckId: string }, driverId: string, odometerKm: number, place: Place | null): Promise<void> {
  if (odometerKm < (await previousEnd(client, String(acting.companyId), trip.id))) throw conflict("odometer_below");
  await insertMark(client, acting, { id: null, tripId: trip.id, driverId, kind: "start", place, odometerKm, happenedAt: acting.at });
}

/** What the truck of a trip came back with from the trips before it; zero when it has none. */
export async function previousEnd(db: Queryable, companyId: string, tripId: string): Promise<number> {
  const found = await db.query<{ km: number | null }>(
    "SELECT max(o.odometer_end_km) AS km FROM trips t JOIN trips o ON o.company_id = t.company_id AND o.truck_id = t.truck_id AND o.id <> t.id AND o.number < t.number WHERE t.company_id = $1 AND t.id = $2",
    [companyId, tripId],
  );
  return found.rows[0]?.km ?? 0;
}

/** Whether the driver may end his trip, and the odometer it ends with: see the top of this file. The row of the trip is locked by the caller. */
export async function requireArrival(client: pg.PoolClient, acting: Acting, trip: { id: string; startKm: number | null }, driverId: string, body: { odometerEndKm: number; noLocation?: boolean; checked?: boolean }): Promise<number> {
  const companyId = String(acting.companyId);
  // A database that is being updated may not have the table yet.
  if ((await client.query<{ there: boolean }>("SELECT to_regclass('points') IS NOT NULL AS there")).rows[0]!.there === false) return body.odometerEndKm;
  const base = await client.query("SELECT 1 FROM points WHERE company_id = $1 AND is_base AND is_active LIMIT 1", [companyId]);
  if (base.rowCount === 0) return body.odometerEndKm;
  const marks = await marksOf(client, companyId, trip.id);
  const last = await lastOdometer(client, companyId, trip.id);
  if (atBase(marks, trip.startKm)) {
    await client.query("UPDATE trip_marks SET kind = 'end' WHERE company_id = $1 AND id = $2", [companyId, marks.at(-1)!.id]);
    return last;
  }
  if (body.noLocation !== true) throw conflict("not_at_base");
  if (body.odometerEndKm < last) throw conflict("odometer_below");
  askToCheck(["no_location", body.odometerEndKm - last > ODOMETER_JUMP_KM && "odometer"], body.checked);
  await insertMark(client, acting, { id: null, tripId: trip.id, driverId, kind: "end", place: null, odometerKm: body.odometerEndKm, happenedAt: acting.at });
  return body.odometerEndKm;
}

/** What the driver's screen of the road needs. */
export type Road = {
  trip: { id: number; number: number; truckPlate: string; startedOn: string; odometerStartKm: number | null; tankLiters: number | null } | null;
  marks: Mark[];
  lastOdometerKm: number;
  country: Country;
  /** There is a base to end a trip at; and he stands at one now. */
  hasBase: boolean;
  atBase: boolean;
  way: Way | null;
  /** The route of the loads, in order: the names of the cities. */
  route: string[];
  /** Readings the owner sent back, each with what it was and what it may not be below. */
  toFix: Array<{ tripId: number; number: number; which: "start" | "end"; odometerKm: number; notBelowKm: number }>;
};

async function roadOf(db: Queryable, companyId: string, driverId: string): Promise<Road> {
  const trip = (
    await db.query<{ id: string; number: number; plate: string; started_on: string; odometer_start_km: number | null; tank_liters: number | null }>(
      `SELECT t.id, t.number, k.plate, to_char(t.started_on, 'YYYY-MM-DD') AS started_on, t.odometer_start_km, k.tank_liters
         FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
        WHERE t.company_id = $1 AND t.driver_id = $2 AND t.status = 'in_transit'`,
      [companyId, driverId],
    )
  ).rows[0];
  const points = await activePoints(db, companyId);
  const back = await db.query<{ id: string; number: number; which: "start" | "end"; start_km: number; end_km: number | null }>(
    "SELECT id, number, odometer_rejected AS which, odometer_start_km AS start_km, odometer_end_km AS end_km FROM trips WHERE company_id = $1 AND driver_id = $2 AND odometer_rejected IS NOT NULL AND status <> 'confirmed' ORDER BY number",
    [companyId, driverId],
  );
  const toFix: Road["toFix"] = [];
  for (const row of back.rows) toFix.push({ tripId: idOf(row.id), number: row.number, which: row.which, odometerKm: row.which === "start" ? row.start_km : row.end_km!, notBelowKm: (await boundsOf(db, companyId, row.id, row.which)).low });
  const hasBase = points.some((point) => point.isBase);
  if (!trip) return { trip: null, marks: [], lastOdometerKm: 0, country: "uz", hasBase, atBase: false, way: null, route: [], toFix };
  const marks = await marksOf(db, companyId, trip.id);
  const last = await lastOdometer(db, companyId, trip.id);
  const loads = await db.query<{ from_ru: string; to_ru: string }>(
    `SELECT f.name_ru AS from_ru, g.name_ru AS to_ru FROM live_loads l
       JOIN cities f ON f.company_id = l.company_id AND f.id = l.from_city_id JOIN cities g ON g.company_id = l.company_id AND g.id = l.to_city_id
      WHERE l.company_id = $1 AND l.trip_id = $2 ORDER BY l.load_date, l.created_at, l.id`,
    [companyId, trip.id],
  );
  const route = loads.rows.flatMap((load) => [load.from_ru, load.to_ru]).filter((name, index, all) => name !== all[index - 1]);
  const home = atBase(marks, trip.odometer_start_km);
  return {
    trip: { id: idOf(trip.id), number: trip.number, truckPlate: trip.plate, startedOn: trip.started_on, odometerStartKm: trip.odometer_start_km, tankLiters: trip.tank_liters },
    marks,
    lastOdometerKm: last,
    country: countryOf(marks),
    hasBase,
    atBase: home,
    way: home ? null : wayOf(points, route, marks, last),
    route,
    toFix,
  };
}

/** Between what a corrected reading must stand: the departure after the trip before and before the first mark, the end after everything. */
async function boundsOf(db: Queryable, companyId: string, tripId: string, which: "start" | "end"): Promise<{ low: number; high: number }> {
  const middle = await db.query<{ low: number | null; high: number | null; start_km: number; end_km: number | null }>(
    `SELECT min(m.km) AS low, max(m.km) AS high, t.odometer_start_km AS start_km, t.odometer_end_km AS end_km
       FROM trips t LEFT JOIN LATERAL (
         SELECT odometer_km AS km FROM trip_marks WHERE company_id = t.company_id AND trip_id = t.id AND kind = 'road'
         UNION ALL SELECT odometer_km FROM payment_requests WHERE company_id = t.company_id AND trip_id = t.id AND odometer_km IS NOT NULL AND status NOT IN ('rejected', 'cancelled')) m ON true
      WHERE t.company_id = $1 AND t.id = $2 GROUP BY t.id, t.odometer_start_km, t.odometer_end_km`,
    [companyId, tripId],
  );
  const row = middle.rows[0]!;
  const filled = await couponReadings(db, companyId, tripId);
  if (which === "start") return { low: await previousEnd(db, companyId, tripId), high: Math.min(row.low ?? Infinity, filled.low ?? Infinity, row.end_km ?? Infinity) };
  return { low: Math.max(row.high ?? 0, filled.high ?? 0, row.start_km), high: Infinity };
}

type PointRow = { id: string; name: string; country: Country; lat: string; lng: string; radius_km: number; is_base: boolean; is_active: boolean };
const toPoint = (row: PointRow): Point => ({ id: idOf(row.id), name: row.name, country: row.country, lat: Number(row.lat), lng: Number(row.lng), radiusKm: row.radius_km, isBase: row.is_base, isActive: row.is_active });
type PointBody = { name?: string; country?: Country; lat?: number; lng?: number; radiusKm?: number; isBase?: boolean; isActive?: boolean };

const LAT = { type: "number", minimum: -90, maximum: 90 } as const;
const LNG = { type: "number", minimum: -180, maximum: 180 } as const;
/** A place in the body of a request: both or none. */
export const PLACE = { type: "object", required: ["lat", "lng"], additionalProperties: false, properties: { lat: LAT, lng: LNG, accuracyM: { type: "number", minimum: 0, maximum: 10_000_000 } } } as const;
const MARK_BODY = {
  type: "object",
  required: ["id", "place", "odometerKm"],
  additionalProperties: false,
  properties: { id: UUID, place: PLACE, odometerKm: ODOMETER, happenedAt: { type: "string", format: "date-time" }, checked: { type: "boolean" } },
} as const;
const READING_BODY = { type: "object", required: ["odometerKm"], additionalProperties: false, properties: { odometerKm: ODOMETER } } as const;
const REJECT_BODY = { type: "object", required: ["which"], additionalProperties: false, properties: { which: { type: "string", enum: ["start", "end"] } } } as const;

export async function registerRoad(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const { pool, now, timeZone } = options;
  const drivers = { onRequest: [app.authenticate, requireDriver] };
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !OWNERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const owners = { onRequest: [app.authenticate, requireOwner] };
  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });

  const pointProperties = { name: NAME, country: { type: "string", enum: COUNTRIES }, lat: LAT, lng: LNG, radiusKm: { type: "integer", minimum: 1, maximum: 200 }, isBase: { type: "boolean" } };
  registerList<PointRow, Point, PointBody>(app, pool, {
    path: "/api/points",
    plural: "points",
    singular: "point",
    table: "points",
    select: "SELECT t.id, t.name, t.country, t.lat, t.lng, t.radius_km, t.is_base, t.is_active FROM points t",
    orderBy: "t.is_active DESC, lower(t.name), t.id",
    toItem: toPoint,
    createBody: createBody(pointProperties, ["name", "country", "lat", "lng"]),
    patchBody: patchBody(pointProperties),
    toColumns: (body) => ({
      ...(body.name !== undefined && { name: cleanName(body.name) }),
      ...(body.country !== undefined && { country: body.country }),
      ...(body.lat !== undefined && { lat: body.lat }),
      ...(body.lng !== undefined && { lng: body.lng }),
      ...(body.radiusKm !== undefined && { radius_km: body.radiusKm }),
      ...(body.isBase !== undefined && { is_base: body.isBase }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    }),
    // A trip ends at a base: the last one in use stays one. Held, so two changes at once do not take both away.
    before: async (client, companyId, columns, id) => {
      if (id === null || (columns.is_active !== false && columns.is_base !== false)) return;
      const bases = await client.query<{ id: string }>("SELECT id FROM points WHERE company_id = $1 AND is_base AND is_active ORDER BY id FOR UPDATE", [companyId]);
      if (bases.rows.length === 1 && bases.rows[0]!.id === id) throw conflict("last_base");
    },
    constraints: { points_name_key: conflict("duplicate") },
  });

  app.get("/api/me/road", drivers, async (request, reply) => {
    try {
      const driver = await sessionDriver(pool, request.auth);
      return await roadOf(pool, request.auth!.company.id, driver.id);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code });
    }
  });

  // Read, not written; a POST, so that where a person stands is in no address and no log of addresses.
  app.post<{ Body: Place }>("/api/me/place", { ...drivers, schema: { body: PLACE } }, async (request, reply) => {
    try {
      await sessionDriver(pool, request.auth);
      const point = pointAt(await activePoints(pool, request.auth!.company.id), request.body.lat, request.body.lng);
      return { point: point === null ? null : { name: point.name, isBase: point.isBase } };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code });
    }
  });

  app.post<{ Body: { id: string; place: Place; odometerKm: number; happenedAt?: string; checked?: boolean } }>("/api/me/marks", { ...drivers, schema: { body: MARK_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const result = await change(pool, request, reply, async (client) => {
      const driver = await sessionDriver(client, request.auth, { lock: true });
      const existing = (await client.query<{ driver_id: string }>("SELECT driver_id FROM trip_marks WHERE id = $1", [body.id])).rows[0];
      if (existing) {
        if (existing.driver_id !== driver.id) throw conflict("id_conflict");
        return { created: false, road: await roadOf(client, companyId, driver.id) };
      }
      const trip = (await client.query<{ id: string; since: Date }>(
        "SELECT t.id, COALESCE((SELECT m.happened_at FROM trip_marks m WHERE m.company_id = t.company_id AND m.trip_id = t.id AND m.kind = 'start'), t.started_on::timestamptz - interval '1 day') AS since FROM trips t WHERE t.company_id = $1 AND t.driver_id = $2 AND t.status = 'in_transit' FOR UPDATE OF t",
        [companyId, driver.id],
      )).rows[0];
      if (!trip) throw conflict("no_trip");
      // A mark kept in the phone says when it was made; a clock that runs ahead, or behind the departure, does not decide.
      const said = body.happenedAt === undefined ? now() : new Date(body.happenedAt);
      const happenedAt = said > now() ? now() : said < trip.since ? trip.since : said;
      const last = await lastOdometer(client, companyId, trip.id);
      if (body.odometerKm < last) throw conflict("odometer_below");
      askToCheck([last > 0 && body.odometerKm - last > ODOMETER_JUMP_KM && "odometer"], body.checked);
      await insertMark(client, acting(request), { id: body.id, tripId: trip.id, driverId: driver.id, kind: "road", place: body.place, odometerKm: body.odometerKm, happenedAt });
      return { created: true, road: await roadOf(client, companyId, driver.id) };
    }, { trip_marks_pkey: conflict("id_conflict") });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ road: result.road });
  });

  // The reading the owner sent back, typed anew: it waits for him again.
  app.post<{ Params: { id: string }; Body: { odometerKm: number } }>("/api/me/trips/:id/odometer", { ...drivers, schema: { params: ID_PARAMS, body: READING_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const road = await change(pool, request, reply, async (client) => {
      const driver = await sessionDriver(client, request.auth, { lock: true });
      const trip = (await client.query<{ odometer_rejected: "start" | "end" | null; status: string }>("SELECT odometer_rejected, status FROM trips WHERE company_id = $1 AND id = $2 AND driver_id = $3 FOR UPDATE", [companyId, request.params.id, driver.id])).rows[0];
      if (!trip) throw notFound();
      const which = trip.odometer_rejected;
      if (which === null || trip.status === "confirmed") throw conflict("wrong_status");
      const { low, high } = await boundsOf(client, companyId, request.params.id, which);
      if (request.body.odometerKm < low) throw conflict("odometer_below");
      if (request.body.odometerKm > high) throw conflict("odometer_above");
      await client.query(`UPDATE trips SET odometer_${which}_km = $3, odometer_rejected = NULL WHERE company_id = $1 AND id = $2`, [companyId, request.params.id, request.body.odometerKm]);
      // The mark says what the trip says. (An end made of the last mark of the road keeps its own reading beside it.)
      await client.query("UPDATE trip_marks SET odometer_km = $3 WHERE company_id = $1 AND trip_id = $2 AND kind = $4", [companyId, request.params.id, request.body.odometerKm, which]);
      if (which === "start") await note(client, acting(request), "odometer_check", { tripId: request.params.id });
      return roadOf(client, companyId, driver.id);
    });
    if (reply.sent || !road) return reply;
    return { road };
  });

  app.get("/api/odometers", owners, async (request) => {
    const rows = await pool.query<{ id: string; number: number; plate: string; driver: string; km: number; before: number | null; at: Date }>(
      `SELECT t.id, t.number, k.plate, d.name AS driver, t.odometer_start_km AS km, m.happened_at AS at,
              (SELECT max(o.odometer_end_km) FROM trips o WHERE o.company_id = t.company_id AND o.truck_id = t.truck_id AND o.number < t.number) AS before
         FROM trips t JOIN trip_marks m ON m.company_id = t.company_id AND m.trip_id = t.id AND m.kind = 'start'
         JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
        WHERE t.company_id = $1 AND t.status IN ('in_transit', 'closed_by_driver') AND t.start_odometer_ok_at IS NULL AND t.odometer_rejected IS DISTINCT FROM 'start'
        ORDER BY m.happened_at`,
      [request.auth!.company.id],
    );
    return { odometers: rows.rows.map((row) => ({ tripId: idOf(row.id), number: row.number, truckPlate: row.plate, driver: row.driver, odometerKm: row.km, previousKm: row.before, departedAt: row.at.toISOString() })) };
  });

  app.post<{ Params: { id: string } }>("/api/trips/:id/odometer/confirm", { ...owners, schema: { params: ID_PARAMS } }, async (request, reply) => {
    await change(pool, request, reply, async (client) => {
      const trip = await lockTrip(client, request.auth!.company.id, request.params.id);
      if (trip.start_ok) return;
      if (trip.status === "created" || trip.status === "confirmed" || trip.odometer_rejected === "start" || trip.odometer_start_km === null) throw conflict("wrong_status");
      await client.query("UPDATE trips SET start_odometer_ok_at = $3, start_odometer_ok_by = $4 WHERE company_id = $1 AND id = $2", [request.auth!.company.id, request.params.id, now(), request.auth!.user.id]);
    });
    if (reply.sent) return reply;
    return { confirmed: true };
  });

  app.post<{ Params: { id: string }; Body: { which: "start" | "end" } }>("/api/trips/:id/odometer/reject", { ...owners, schema: { params: ID_PARAMS, body: REJECT_BODY } }, async (request, reply) => {
    const { which } = request.body;
    await change(pool, request, reply, async (client) => {
      const trip = await lockTrip(client, request.auth!.company.id, request.params.id);
      if (trip.odometer_rejected === which) return;
      const there = which === "start" ? trip.odometer_start_km !== null && (trip.status === "in_transit" || trip.status === "closed_by_driver") : trip.status === "closed_by_driver";
      if (!there || trip.odometer_rejected !== null) throw conflict("wrong_status");
      await client.query(`UPDATE trips SET odometer_rejected = $3${which === "start" ? ", start_odometer_ok_at = NULL, start_odometer_ok_by = NULL" : ""} WHERE company_id = $1 AND id = $2`, [request.auth!.company.id, request.params.id, which]);
      await note(client, acting(request), "odometer_wrong", { tripId: request.params.id });
    });
    if (reply.sent) return reply;
    return { rejected: which };
  });
}

type LockedTrip = { status: string; odometer_start_km: number | null; odometer_rejected: "start" | "end" | null; start_ok: boolean };
async function lockTrip(client: pg.PoolClient, companyId: string, id: string): Promise<LockedTrip> {
  const trip = (await client.query<LockedTrip>("SELECT status, odometer_start_km, odometer_rejected, start_odometer_ok_at IS NOT NULL AS start_ok FROM trips WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, id])).rows[0];
  if (!trip) throw notFound();
  return trip;
}
