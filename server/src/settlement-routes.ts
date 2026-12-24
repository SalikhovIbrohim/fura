import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { ADVANCE_CONSTRAINTS, issueAdvance } from "./advances.js";
import { businessDay } from "./days.js";
import { KEEPERS, deskHolders } from "./desk-access.js";
import { AMOUNT, CURRENCY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireCurrency } from "./forms.js";
import type { Acting } from "./journal.js";
import { ID, Refusal, change } from "./reference.js";
import { DayRates, cancelSettlement, decideDifference, lockDriver, requireReady, settlementBoard, takeRest, topUpIn, type Money, type TakeBody } from "./settlements.js";

/**
 * The settlement with a driver (settlements.ts has the rules; docs/spec.md, section 25).
 *
 * WHOEVER HANDS OUT MONEY (the owner, the admin, an office member with a desk)
 *   GET  /api/settlements               who has money to hand over or is to be paid, differences that wait, what was taken
 *   POST /api/settlements               { id, driverId, wallet, received? }   the money was taken: all of it, or what is said
 *   POST /api/settlements/top-ups       { id, documentId, driverId, wallet, currency, amountMinor }   he spent his own:
 *                                       an advance that closes the wallet once he says "received"
 *   POST /api/settlements/:id/cancel    until the trip is confirmed; an office member only his own
 * THE OWNER AND THE ADMIN
 *   POST /api/settlements/:id/decide    { decision: "trip" | "salary", wallet }
 *
 * `wallet` is what the screen showed: 409 `wallet_changed` when it is another by now. A driver gets 403 everywhere.
 */

const SIGNED = { type: "string", pattern: "^-?[1-9][0-9]{0,17}$" } as const;
const WALLET = { type: "array", maxItems: 20, items: { type: "object", required: ["currency", "amountMinor"], additionalProperties: false, properties: { currency: CURRENCY, amountMinor: SIGNED } } } as const;
const RECEIVED = { type: "array", maxItems: 20, items: { type: "object", required: ["currency", "amountMinor"], additionalProperties: false, properties: { currency: CURRENCY, amountMinor: AMOUNT } } } as const;
const TAKE_BODY = { type: "object", required: ["id", "driverId", "wallet"], additionalProperties: false, properties: { id: UUID, driverId: ID, wallet: WALLET, received: RECEIVED } } as const;
const TOP_UP_BODY = { type: "object", required: ["id", "documentId", "driverId", "wallet", "currency", "amountMinor"], additionalProperties: false, properties: { id: UUID, documentId: UUID, driverId: ID, wallet: WALLET, currency: CURRENCY, amountMinor: AMOUNT } } as const;
const DECIDE_BODY = { type: "object", required: ["decision", "wallet"], additionalProperties: false, properties: { decision: { type: "string", enum: ["trip", "salary"] }, wallet: WALLET } } as const;
const PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

const CONSTRAINTS: Record<string, Refusal> = { ...DOCUMENT_CONSTRAINTS, ...ADVANCE_CONSTRAINTS, settlements_pkey: conflict("id_conflict"), settlements_waiting_key: conflict("difference_waits"), settlements_immutable: conflict("wrong_status") };

type TopUpBody = { id: string; documentId: string; driverId: number; wallet: Money[]; currency: string; amountMinor: string };

export async function registerSettlements(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const { pool, now, timeZone } = options;
  const hands = deskHolders(app, pool);
  const isKeeper = (role: Role) => KEEPERS.includes(role);
  const keepers = {
    onRequest: [
      app.authenticate,
      async (request: FastifyRequest, reply: FastifyReply) => {
        if (!request.auth || !isKeeper(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
      },
    ],
  };
  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });
  const today = () => businessDay(now(), timeZone);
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
  const board = (request: FastifyRequest) => settlementBoard(pool, request.auth!.company.id, today(), String(request.auth!.user.id));

  app.get("/api/settlements", hands, (request) => board(request));

  app.post<{ Body: TakeBody }>("/api/settlements", { ...hands, schema: { body: TAKE_BODY } }, async (request, reply) => {
    const created = await act(request, reply, (client) => takeRest(client, acting(request), request.body));
    if (reply.sent) return reply;
    return reply.code(created ? 201 : 200).send(await board(request));
  });

  app.post<{ Body: TopUpBody }>("/api/settlements/top-ups", { ...hands, schema: { body: TOP_UP_BODY } }, async (request, reply) => {
    const { wallet, ...body } = request.body;
    const companyId = request.auth!.company.id;
    const created = await act(request, reply, async (client) => {
      await lockDriver(client, companyId, body.driverId);
      const advance = { id: body.id, documentId: body.documentId, driverId: body.driverId, tripId: null, docDate: today(), currency: body.currency, amountMinor: body.amountMinor };
      if (!(await documentExists(client, body.documentId))) {
        const standing = await requireReady(client, companyId, String(body.driverId), today(), wallet);
        if (standing.due.size === 0 || [...standing.due.values()].some((amount) => amount > 0n)) throw conflict("nothing_to_settle");
        await requireCurrency(client, companyId, body.currency);
        const rates = await DayRates.of(client, companyId, today(), ["USD", body.currency, ...standing.due.keys()]);
        if (topUpIn(standing, body.currency, rates) !== BigInt(body.amountMinor)) throw conflict("wallet_changed");
      }
      return issueAdvance(client, acting(request), advance, true);
    });
    if (reply.sent) return reply;
    return reply.code(created ? 201 : 200).send(await board(request));
  });

  app.post<{ Params: { id: string }; Body: { decision: "trip" | "salary"; wallet: Money[] } }>("/api/settlements/:id/decide", { ...keepers, schema: { params: PARAMS, body: DECIDE_BODY } }, async (request, reply) => {
    await act(request, reply, (client) => decideDifference(client, acting(request), request.params.id, request.body));
    if (reply.sent) return reply;
    return board(request);
  });

  app.post<{ Params: { id: string } }>("/api/settlements/:id/cancel", { ...hands, schema: { params: PARAMS } }, async (request, reply) => {
    await act(request, reply, (client) => cancelSettlement(client, acting(request), request.params.id, isKeeper(request.auth!.role)));
    if (reply.sent) return reply;
    return board(request);
  });
}
