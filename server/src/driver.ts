import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { ADVANCE_CONSTRAINTS, advanceOf, confirmAdvance, pendingAdvances, type Advance } from "./advances.js";
import { businessDay, isDay } from "./days.js";
import { DOCUMENT_CONSTRAINTS, UUID, journalRefusal } from "./forms.js";
import type { Acting } from "./journal.js";
import { Refusal, change, notFound } from "./reference.js";
import { MOVEMENTS_BEFORE_PATTERN, MOVEMENTS_PAGE_MAX, requireDriver, sessionDriver, walletMovements, walletOf, type SessionDriver } from "./wallet.js";

/**
 * The driver's own routes, all under /api/me: who he is and where he is going, what he holds, and the confirmation
 * that he received an advance. See docs/spec.md, sections 3 and 7.
 *
 * This is the one place where the role with the fewest rights reads money, so every route here goes the same way:
 * `authenticate`, then `requireDriver` (nobody but a driver: the owner and the admin have their own routes, in
 * advances.ts), then `sessionDriver` (wallet.ts), which finds the driver's card by the membership of the session. No
 * route takes a driver from its path, its query or its body: what a driver may see and do is what belongs to that one
 * card. A driver without a card gets 409 `no_driver_card` from every route. An advance of another driver, of another
 * company, or one that does not exist at all, is one and the same 404.
 *
 * A driver sees of an advance what concerns him: the amount, the day, who handed it out, whether he has confirmed it.
 * He records no return of money himself: the owner does, when the money is in the cash desk.
 */

// `documentId` is the id of the confirmation the request writes; `issueDocumentId` the document of issue the driver was shown.
const CONFIRM_BODY = { type: "object", required: ["documentId", "issueDocumentId"], additionalProperties: false, properties: { documentId: UUID, issueDocumentId: UUID } } as const;
const ADVANCE_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const WALLET_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" }, before: { type: "string", pattern: MOVEMENTS_BEFORE_PATTERN } },
} as const;

/**
 * An advance as its driver sees it. `issuedOn` is the day of the issue, `issuedAt` the moment it was first recorded,
 * `issuedBy` the name of who handed it out; `trip` the number of the trip it was handed out for. `issueDocumentId` is
 * its current document of issue: the confirmation sends it back, so the driver confirms what he was shown and not
 * what a correction has made of the advance since.
 */
export type MyAdvance = {
  id: string;
  issueDocumentId: string;
  currency: string;
  amountMinor: string;
  status: Advance["status"];
  issuedOn: string;
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  tripNumber: number | null;
};

const mine = (advance: Advance): MyAdvance => ({
  id: advance.id,
  issueDocumentId: advance.documentId,
  currency: advance.currency,
  amountMinor: advance.amountMinor,
  status: advance.status,
  issuedOn: advance.docDate,
  issuedAt: advance.issuedAt,
  issuedBy: advance.issuedBy,
  confirmedAt: advance.confirmedAt,
  tripNumber: advance.trip?.number ?? null,
});

const CONSTRAINTS: Record<string, Refusal> = { ...DOCUMENT_CONSTRAINTS, ...ADVANCE_CONSTRAINTS };

export type DriverRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** The routes of the signed-in driver. Every query here is bound to the company of the session and to the driver's own card. */
export async function registerDriver(app: FastifyInstance, options: DriverRoutesOptions) {
  const { pool, now, timeZone } = options;
  const drivers = { onRequest: [app.authenticate, requireDriver] };

  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });

  /** The driver of the session, for a route that only reads; null when its refusal (403, 409) was sent as the answer. */
  const driverOf = async (request: FastifyRequest, reply: FastifyReply): Promise<SessionDriver | null> => {
    try {
      return await sessionDriver(pool, request.auth);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await reply.code(error.status).send({ error: error.code });
      return null;
    }
  };

  // Who the driver is and where he is going: the card, and the trip he is on the road with, when there is one.
  app.get("/api/me/driver", drivers, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const trip = await pool.query<{ number: number; plate: string; started_on: string }>(
      `SELECT t.number, k.plate, to_char(t.started_on, 'YYYY-MM-DD') AS started_on
         FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
        WHERE t.company_id = $1 AND t.driver_id = $2 AND t.status = 'in_transit'`,
      [companyId, driver.id],
    );
    return {
      today: businessDay(now(), timeZone),
      driver: { id: Number(driver.id), name: driver.name },
      trip: trip.rows[0] ? { number: trip.rows[0].number, truckPlate: trip.rows[0].plate, startedOn: trip.rows[0].started_on } : null,
    };
  });

  // What the driver holds, by currency, and what it is worth in dollars today; what was handed to him and waits for
  // his confirmation (oldest first); what moved in the wallet (newest first; `before` asks for the page after).
  app.get<{ Querystring: { limit?: string; before?: string } }>("/api/me/wallet", { ...drivers, schema: { querystring: WALLET_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((limit !== undefined && limit > MOVEMENTS_PAGE_MAX) || (request.query.before !== undefined && !isDay(request.query.before.slice(0, 10)))) return reply.code(400).send({ error: "bad_request" });
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const today = businessDay(now(), timeZone);
    return {
      today,
      wallet: await walletOf(pool, companyId, today, driver.id),
      advances: (await pendingAdvances(pool, companyId, driver.id)).map(mine),
      ...(await walletMovements(pool, companyId, driver.id, { limit, before: request.query.before })),
    };
  });

  // "I received it": the advance goes from "issued, not confirmed" into the wallet. Asked a second time, with the
  // same id of a document or another, it writes nothing and answers the advance as it stands. The driver confirms
  // the issue he was shown: an advance corrected since is 409 `advance_changed`, and he reads it again first.
  app.post<{ Params: { id: string }; Body: { documentId: string; issueDocumentId: string } }>("/api/me/advances/:id/confirm", { ...drivers, schema: { params: ADVANCE_PARAMS, body: CONFIRM_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const result = await change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          // The driver of the session, held until the confirmation is written: an unlinking of the card or a closing
          // of the access that runs beside this request waits for it, and one that got there first is seen here.
          const driver = await sessionDriver(client, request.auth, { lock: true });
          const confirmed = await confirmAdvance(client, acting(request), driver.id, id, request.body.documentId, request.body.issueDocumentId);
          const advance = await advanceOf(client, companyId, id);
          if (!advance) throw notFound();
          return { confirmed, advance: mine(advance) };
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      CONSTRAINTS,
    );
    if (reply.sent || !result) return reply;
    return reply.code(result.confirmed ? 201 : 200).send({ advance: result.advance });
  });
}
