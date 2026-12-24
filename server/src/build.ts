import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { ADVANCE_CONSTRAINTS, issueAdvance } from "./advances.js";
import { businessDay } from "./days.js";
import { AMOUNT, CURRENCY, UUID, conflict, documentExists, journalRefusal, requireActive } from "./forms.js";
import type { Acting } from "./journal.js";
import { MONEY_REQUEST_CONSTRAINTS, giveByOwner } from "./money-requests.js";
import { note } from "./notify.js";
import { ID, ID_PARAMS, Refusal, change, notFound } from "./reference.js";
import { REQUEST_CONSTRAINTS } from "./requests.js";
import { LOAD_CREATE_BODY, TRIP_CONSTRAINTS, addLoad, cancelLoad, createTrip, findTrip, tripOf, type LoadCreateBody } from "./trips.js";

/**
 * A trip put together on one form (docs/spec.md, section 28): the truck and the driver, the first load with who found
 * it, and the money for the road, in one transaction.
 *
 *   POST /api/trips/build        { truckId, driverId, load, advances }
 *     The truck and the driver are not on the road and have no trip that is put together already (409 `truck_busy`,
 *     `driver_busy`). An empty "created" trip of the truck (the next one, opened when its driver came back) is filled;
 *     otherwise a new one is made, with the next number. Sent twice, it is put together once: the id of the load says
 *     which trip it was.
 *   POST /api/trips/:id/advances { advances }
 *     Money for the road of a trip that is open.
 *   POST /api/trips/:id/unbuild
 *     Put together by mistake: the loads and the money that nobody has handed out are cancelled, and the trip is the
 *     empty next one of its truck again. Only before the departure (409 `wrong_status`), and not when money of the
 *     trip has moved (409 `trip_in_use`).
 *
 * MONEY FOR THE ROAD. Each sum in its currency, `from` the desk of who writes it (an advance, handed out at once:
 * advances.ts) or by the `staff` (a request for money that is agreed already and waits for whoever has it:
 * money-requests.ts). The driver has to say "received" either way. Not while a trip he came back from waits to be
 * confirmed (409 `confirm_first`, with its `number`): the new money would mix with what he has to hand over.
 */

const ADVANCE = {
  type: "object",
  required: ["id", "currency", "amountMinor", "from"],
  additionalProperties: false,
  properties: { id: UUID, documentId: UUID, currency: CURRENCY, amountMinor: AMOUNT, from: { type: "string", enum: ["desk", "staff"] } },
} as const;
const ADVANCES = { type: "array", maxItems: 4, items: ADVANCE } as const;
const BUILD_BODY = { type: "object", required: ["truckId", "driverId", "load", "advances"], additionalProperties: false, properties: { truckId: ID, driverId: ID, load: LOAD_CREATE_BODY, advances: ADVANCES } } as const;
const ADVANCES_BODY = { type: "object", required: ["advances"], additionalProperties: false, properties: { advances: { ...ADVANCES, minItems: 1 } } } as const;

/** `documentId`: of the document that takes the money from the desk; needed exactly then. */
type AdvanceInput = { id: string; documentId?: string; currency: string; amountMinor: string; from: "desk" | "staff" };
type BuildBody = { truckId: number; driverId: number; load: LoadCreateBody; advances: AdvanceInput[] };

const OWNERS: readonly Role[] = ["admin", "owner"];

async function handOut(client: pg.PoolClient, who: Acting, trip: { id: string; driverId: string }, advances: readonly AdvanceInput[]): Promise<void> {
  const companyId = String(who.companyId);
  // Written already, by the same request before: nothing below asks again whether it may be.
  const fresh = [];
  for (const item of advances) {
    const there = item.from === "desk" ? item.documentId !== undefined && (await documentExists(client, item.documentId)) : (await client.query("SELECT 1 FROM money_requests WHERE company_id = $1 AND id = $2", [companyId, item.id])).rowCount !== 0;
    if (!there) fresh.push(item);
  }
  if (fresh.length === 0) return;
  // The trips of the driver are held as they are while his money is written: one of them may be coming to its end.
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, trip.driverId]);
  const back = await client.query<{ number: number }>("SELECT number FROM trips WHERE company_id = $1 AND driver_id = $2 AND status = 'closed_by_driver' ORDER BY number LIMIT 1", [companyId, trip.driverId]);
  if (back.rows[0]) throw new Refusal(409, "confirm_first", { number: back.rows[0].number });
  for (const item of fresh) {
    if (item.from === "staff") await giveByOwner(client, who, { id: item.id, driverId: trip.driverId, tripId: trip.id, currency: item.currency, amountMinor: item.amountMinor });
    else {
      const written = await issueAdvance(client, who, { id: item.id, documentId: item.documentId!, driverId: Number(trip.driverId), tripId: Number(trip.id), docDate: businessDay(who.at, who.timeZone), currency: item.currency, amountMinor: item.amountMinor });
      if (!written) throw conflict("id_conflict");
    }
  }
}

/** The trip the form fills or makes. */
async function tripFor(client: pg.PoolClient, who: Acting, truckId: number, driverId: number): Promise<string> {
  const companyId = String(who.companyId);
  await requireActive(client, "trucks", companyId, truckId);
  await requireActive(client, "drivers", companyId, driverId);
  // Two forms for one truck or one driver go one after the other: the second finds what the first has made.
  for (const key of [`driver:${driverId}`, `truck:${truckId}`]) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`build:${key}`]);
  const open = await client.query<{ id: string; status: string; truck_id: string; driver_id: string; loads: number }>(
    `SELECT t.id, t.status, t.truck_id, t.driver_id, (SELECT count(*)::int FROM live_loads l WHERE l.company_id = t.company_id AND l.trip_id = t.id) AS loads
       FROM trips t WHERE t.company_id = $1 AND t.status IN ('created', 'in_transit') AND (t.truck_id = $2 OR t.driver_id = $3) ORDER BY t.number`,
    [companyId, truckId, driverId],
  );
  const empty = open.rows.find((trip) => trip.status === "created" && trip.loads === 0 && trip.truck_id === String(truckId));
  const others = open.rows.filter((trip) => trip !== empty);
  if (others.some((trip) => trip.truck_id === String(truckId))) throw conflict("truck_busy");
  if (others.some((trip) => trip.driver_id === String(driverId))) throw conflict("driver_busy");
  if (!empty) return createTrip(client, who, { truckId, driverId });
  if ((await findTrip(client, companyId, empty.id, "FOR UPDATE"))?.status !== "created") throw conflict("wrong_status");
  if (empty.driver_id !== String(driverId)) {
    try {
      await client.query("UPDATE trips SET driver_id = $3 WHERE company_id = $1 AND id = $2", [companyId, empty.id, driverId]);
    } catch (error) {
      // Something was written on the empty trip for its driver already.
      const failure = error as { code?: string; table?: string };
      throw failure.code === "23503" && failure.table !== "trips" ? conflict("trip_in_use") : error;
    }
    await note(client, who, "trip_ready", { tripId: empty.id });
  }
  return empty.id;
}

export async function registerBuild(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const { pool, now, timeZone } = options;
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !OWNERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const owners = { onRequest: [app.authenticate, requireOwner] };
  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });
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
      { ...ADVANCE_CONSTRAINTS, ...REQUEST_CONSTRAINTS, ...MONEY_REQUEST_CONSTRAINTS, ...TRIP_CONSTRAINTS },
    );
  /** The document of an advance goes with the desk, and with nothing else. */
  const badAdvances = (advances: readonly AdvanceInput[]) => advances.some((item) => (item.from === "desk") !== (item.documentId !== undefined));

  app.post<{ Body: BuildBody }>("/api/trips/build", { ...owners, schema: { body: BUILD_BODY } }, async (request, reply) => {
    const body = request.body;
    if (badAdvances(body.advances)) return reply.code(400).send({ error: "bad_request" });
    const companyId = request.auth!.company.id;
    const result = await act(request, reply, async (client) => {
      const who = acting(request);
      // One form at a time: the same one, sent again while the first is on its way, finds what the first has written.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`build:${body.load.id}`]);
      const written = (await client.query<{ trip_id: string }>("SELECT trip_id FROM loads WHERE company_id = $1 AND id = $2 AND trip_id IS NOT NULL", [companyId, body.load.id])).rows[0];
      const tripId = written?.trip_id ?? (await tripFor(client, who, body.truckId, body.driverId));
      await addLoad(client, who, request.auth!.role, tripId, body.load);
      await handOut(client, who, { id: tripId, driverId: String(body.driverId) }, body.advances);
      return { created: !written, trip: (await tripOf(client, companyId, tripId, now(), timeZone))! };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ trip: result.trip });
  });

  app.post<{ Params: { id: string }; Body: { advances: AdvanceInput[] } }>("/api/trips/:id/advances", { ...owners, schema: { params: ID_PARAMS, body: ADVANCES_BODY } }, async (request, reply) => {
    if (badAdvances(request.body.advances)) return reply.code(400).send({ error: "bad_request" });
    const companyId = request.auth!.company.id;
    const trip = await act(request, reply, async (client) => {
      const found = await findTrip(client, companyId, request.params.id, "FOR SHARE");
      if (!found) throw notFound();
      if (found.status !== "created" && found.status !== "in_transit") throw conflict("wrong_status");
      await handOut(client, acting(request), found, request.body.advances);
      return (await tripOf(client, companyId, found.id, now(), timeZone))!;
    });
    if (reply.sent) return reply;
    return { trip };
  });

  app.post<{ Params: { id: string } }>("/api/trips/:id/unbuild", { ...owners, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const trip = await act(request, reply, async (client) => {
      const who = acting(request);
      if (!(await findTrip(client, companyId, id))) throw notFound();
      // The clients and the loads before the trip (allocations.ts), each load locked by its own cancellation.
      const loads = await client.query<{ id: string }>("SELECT id FROM live_loads WHERE company_id = $1 AND trip_id = $2 ORDER BY client_id, id", [companyId, id]);
      for (const load of loads.rows) await cancelLoad(client, who, request.auth!.role, load.id);
      if ((await findTrip(client, companyId, id, "FOR UPDATE"))!.status !== "created") throw conflict("wrong_status");
      const used = await client.query("SELECT 1 FROM documents WHERE company_id = $1 AND trip_id = $2 AND hidden_at IS NULL AND kind <> 'reversal' LIMIT 1", [companyId, id]);
      if (used.rowCount !== 0) throw conflict("trip_in_use");
      await client.query("UPDATE money_requests SET status = 'cancelled', decided_at = $3, decided_by = $4 WHERE company_id = $1 AND trip_id = $2 AND status IN ('pending', 'approved')", [companyId, id, who.at, who.actor]);
      return (await tripOf(client, companyId, id, now(), timeZone))!;
    });
    if (reply.sent) return reply;
    return { trip };
  });
}
