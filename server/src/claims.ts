import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { AuthContext } from "./auth.js";
import { ADVANCE_CONSTRAINTS, confirmAdvance } from "./advances.js";
import { businessDay } from "./days.js";
import { KEEPERS, deskHolders, deskOf } from "./desk-access.js";
import { deskTotals } from "./desks.js";
import { tripInTransit } from "./expenses.js";
import { AMOUNT, CURRENCY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireCurrency } from "./forms.js";
import { cashBalances, postDocument, type Acting } from "./journal.js";
import { ID, Refusal, badRequest, change, notFound } from "./reference.js";
import { requireDriver, sessionDriver, type SessionDriver } from "./wallet.js";

/**
 * Money a driver says he received (docs/spec.md, section 19; docs/data-model.md, 5.5, `advance_claims`; migration
 * 0020). The driver writes how much he was handed, in what currency and by whom: the owner, or a member of the office
 * who has a cash desk. The one he named confirms or refuses. Nothing is in the journal while the record waits. The
 * confirmation writes an ordinary advance, both of its documents at once: the issue, written by who confirms (so the
 * database marks it with his desk when he is of the office), and the confirmation, which is the driver's word and
 * carries his name. From then on it is an advance like any other: the admin takes its confirmation back, corrects or
 * cancels it in the cash desk. The first way stays: who hands the money records the advance, the driver confirms.
 *
 * THE DRIVER (his session; 403 for anybody else)
 *   GET  /api/me/advance-claims          his records, newest first (the last 30), and who he may name: `givers`
 *                                        ({ deskId: null } is the owner, the others the desks of the office in use)
 *   POST /api/me/advance-claims          { id, currency, amountMinor, deskId }   deskId null: from the owner.
 *     Tied to the trip he is on the road with, when there is one. 409 `advance_waits` when an advance of the same
 *     amount and currency already waits for his confirmation (the giver recorded it himself: he confirms that one),
 *     409 `claim_exists` when the same record (amount, currency, giver) of his already waits. The same id again
 *     answers the record as it stands.
 *   POST /api/me/advance-claims/:id/cancel   a record of his that still waits (409 `wrong_status`).
 *
 * WHO CONFIRMS: the owner and the admin for a record that names the owner; the office member for one that names his
 * desk. Everybody else gets 403, and a record addressed to somebody else is 404 for an office member.
 *   GET  /api/advance-claims             the records that wait: all of them for the owner and the admin (`mine` says
 *                                        which they decide), those of his desk for an office member. Each with what
 *                                        the desk it names holds in its currency (`deskHoldsMinor`) and the advances
 *                                        of that driver that look like it (`similar`: same amount and currency, not
 *                                        cancelled, recorded within three days of it).
 *   POST /api/advance-claims/:id/confirm { advanceId, issueDocumentId, confirmDocumentId }
 *     pending -> confirmed. From a desk of the office that holds less (transfers that wait counted): 409
 *     `not_enough`. The owner's desk is not held by its balance, as it is not for an advance he records himself.
 *     Confirmed already: answered as it stands, nothing is written.
 *   POST /api/advance-claims/:id/reject  pending -> rejected. The owner and the admin may refuse any record.
 *   A decision of a record that is decided otherwise is 409 `wrong_status`.
 *
 * WHAT THE OTHER FILES USE
 *   pendingClaimOf(client, companyId, driverId): whether a record of the driver waits. A trip is not confirmed while
 *   one does (closing.ts): the money it speaks of is either in his wallet or it is not, and the trip is settled
 *   after that is known.
 */

export const CLAIM_STATUSES = ["pending", "confirmed", "rejected", "cancelled"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/** How far apart an advance and a record may be recorded and still look like the same money. */
const SIMILAR_DAYS = 3;

export type SimilarAdvance = { id: string; docDate: string; status: "pending" | "confirmed" };

/** A record as the API shows it. Amounts are decimal strings of minor units. `desk` null is the owner. */
export type AdvanceClaim = {
  id: string;
  status: ClaimStatus;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string } | null;
  desk: { id: number; name: string } | null;
  currency: string;
  amountMinor: string;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  advanceId: string | null;
};

/** A record as the one who decides sees it. */
export type ClaimToDecide = AdvanceClaim & { mine: boolean; deskHoldsMinor: string; similar: SimilarAdvance[] };

type Queryable = pg.Pool | pg.PoolClient;

type ClaimRow = {
  id: string;
  status: ClaimStatus;
  driver_id: string;
  driver_name: string;
  trip_id: string | null;
  trip_number: number | null;
  plate: string | null;
  cash_desk_id: string | null;
  desk_name: string | null;
  currency_code: string;
  amount_minor: string;
  created_at: Date;
  created_by: string | null;
  decided_at: Date | null;
  decided_by_name: string | null;
  advance_id: string | null;
};

const CLAIMS_SQL = `
  SELECT c.id, c.status, c.driver_id, dr.name AS driver_name, c.trip_id, t.number AS trip_number, k.plate, c.cash_desk_id, d.name AS desk_name,
         c.currency_code, c.amount_minor::text AS amount_minor, c.created_at, c.created_by, c.decided_at, m.name AS decided_by_name, c.advance_id
    FROM advance_claims c
    JOIN drivers dr ON dr.company_id = c.company_id AND dr.id = c.driver_id
    LEFT JOIN trips t ON t.company_id = c.company_id AND t.id = c.trip_id
    LEFT JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
    LEFT JOIN cash_desks d ON d.company_id = c.company_id AND d.id = c.cash_desk_id
    LEFT JOIN memberships m ON m.company_id = c.company_id AND m.user_id = c.decided_by
   WHERE c.company_id = $1`;

const toClaim = (row: ClaimRow): AdvanceClaim => ({
  id: row.id,
  status: row.status,
  driver: { id: Number(row.driver_id), name: row.driver_name },
  trip: row.trip_id === null ? null : { id: Number(row.trip_id), number: row.trip_number!, truckPlate: row.plate! },
  desk: row.cash_desk_id === null ? null : { id: Number(row.cash_desk_id), name: row.desk_name! },
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  createdAt: row.created_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  decidedBy: row.decided_by_name,
  advanceId: row.advance_id,
});

async function claimOf(db: Queryable, companyId: string, id: string): Promise<AdvanceClaim | null> {
  const found = await db.query<ClaimRow>(`${CLAIMS_SQL} AND c.id = $2`, [companyId, id]);
  return found.rows[0] ? toClaim(found.rows[0]) : null;
}

/** See the top of this file. */
export async function pendingClaimOf(db: Queryable, companyId: string | number, driverId: string | number): Promise<boolean> {
  // A database that has no such records yet (it is being updated): nobody has one.
  if ((await db.query<{ there: boolean }>("SELECT to_regclass('advance_claims') IS NOT NULL AS there")).rows[0]!.there !== true) return false;
  const found = await db.query("SELECT 1 FROM advance_claims WHERE company_id = $1 AND driver_id = $2 AND status = 'pending' LIMIT 1", [companyId, driverId]);
  return found.rowCount === 1;
}

/** What the database refuses about a record on its own, as answers. */
const CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  ...ADVANCE_CONSTRAINTS,
  advance_claims_pkey: conflict("id_conflict"),
  advance_claims_company_id_key: conflict("id_conflict"),
  advance_claims_advance_key: conflict("id_conflict"),
  advance_claims_amount_check: badRequest(),
  advance_claims_currency_fkey: badRequest(),
  advance_claims_desk_fkey: notFound(),
  // Decided by somebody else while this request was on its way.
  advance_claims_status_step: conflict("wrong_status"),
};

type CreateBody = { id: string; currency: string; amountMinor: string; deskId: number | null };
type ConfirmBody = { advanceId: string; issueDocumentId: string; confirmDocumentId: string };

const CREATE_BODY = {
  type: "object",
  required: ["id", "currency", "amountMinor", "deskId"],
  additionalProperties: false,
  properties: { id: UUID, currency: CURRENCY, amountMinor: AMOUNT, deskId: { anyOf: [ID, { type: "null" }] } },
} as const;
const CONFIRM_BODY = {
  type: "object",
  required: ["advanceId", "issueDocumentId", "confirmDocumentId"],
  additionalProperties: false,
  properties: { advanceId: UUID, issueDocumentId: UUID, confirmDocumentId: UUID },
} as const;
const UUID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

/** The driver writes down what he received. Answers the record and whether this call made it. */
async function createClaim(client: pg.PoolClient, acting: Acting, driver: SessionDriver, body: CreateBody): Promise<{ created: boolean; claim: AdvanceClaim }> {
  const companyId = String(acting.companyId);
  // The same record again (a second press, a retry over a bad connection): as it stands, whatever has changed since.
  const again = await client.query<{ driver_id: string }>("SELECT driver_id FROM advance_claims WHERE id = $1 AND company_id = $2", [body.id, companyId]);
  if (again.rows[0]) {
    if (again.rows[0].driver_id !== driver.id) throw conflict("id_conflict");
    return { created: false, claim: (await claimOf(client, companyId, body.id))! };
  }
  if (!driver.isActive) throw conflict("inactive");
  await requireCurrency(client, companyId, body.currency);
  if (body.deskId !== null) {
    const desk = await client.query<{ is_active: boolean }>("SELECT is_active FROM cash_desks WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, body.deskId]);
    // A desk of another company is, from here, no desk at all.
    if (!desk.rows[0]) throw notFound();
    if (!desk.rows[0].is_active) throw conflict("inactive");
  }
  // One record of a driver at a time: the two checks below read what the other request of his has just written.
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, driver.id]);
  // The giver recorded this very money himself and it waits for the driver's word: he confirms that, and writes nothing.
  const waits = await client.query(
    `SELECT 1 FROM advances a JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
      WHERE a.company_id = $1 AND a.driver_id = $2 AND a.currency_code = $3 AND a.amount_minor = $4 AND a.confirm_document_id IS NULL AND d.hidden_at IS NULL LIMIT 1`,
    [companyId, driver.id, body.currency, body.amountMinor],
  );
  if (waits.rowCount === 1) throw conflict("advance_waits");
  const same = await client.query(
    "SELECT 1 FROM advance_claims WHERE company_id = $1 AND driver_id = $2 AND currency_code = $3 AND amount_minor = $4 AND cash_desk_id IS NOT DISTINCT FROM $5 AND status = 'pending' LIMIT 1",
    [companyId, driver.id, body.currency, body.amountMinor, body.deskId],
  );
  if (same.rowCount === 1) throw conflict("claim_exists");
  const trip = await tripInTransit(client, companyId, driver.id, true);
  await client.query("INSERT INTO advance_claims (id, company_id, driver_id, trip_id, cash_desk_id, currency_code, amount_minor, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
    body.id,
    companyId,
    driver.id,
    trip?.id ?? null,
    body.deskId,
    body.currency,
    body.amountMinor,
    acting.at,
    acting.actor,
  ]);
  return { created: true, claim: (await claimOf(client, companyId, body.id))! };
}

type StoredClaim = { id: string; status: ClaimStatus; driver_id: string; trip_id: string | null; cash_desk_id: string | null; currency_code: string; amount_minor: string; created_by: string | null };

/** A record of the company with its row locked until the transaction ends: the first step of every decision. */
async function lockClaim(client: pg.PoolClient, companyId: string, id: string): Promise<StoredClaim | null> {
  const found = await client.query<StoredClaim>(
    "SELECT id, status, driver_id, trip_id, cash_desk_id, currency_code, amount_minor::text AS amount_minor, created_by FROM advance_claims WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, id],
  );
  return found.rows[0] ?? null;
}

/**
 * Whose word a record waits for, for the member of the request: "decides" (he confirms and refuses it), "refuses" (the
 * owner and the admin, for a record that names a desk of the office) or nothing (it is not his to see).
 */
async function partOf(db: Queryable, auth: AuthContext, deskId: string | null): Promise<"decides" | "refuses" | null> {
  if (KEEPERS.includes(auth.role)) return deskId === null ? "decides" : "refuses";
  const own = await deskOf(db, auth);
  return own !== null && deskId !== null && String(own.id) === deskId ? "decides" : null;
}

async function decide(client: pg.PoolClient, acting: Acting, id: string, to: "rejected" | "cancelled", advanceId: string | null = null): Promise<void> {
  await client.query("UPDATE advance_claims SET status = $3, decided_at = $4, decided_by = $5, advance_id = $6 WHERE company_id = $1 AND id = $2", [acting.companyId, id, to, acting.at, acting.actor, advanceId]);
}

/** The one the driver named confirms: the advance and both of its documents, or nothing. */
async function confirmClaim(client: pg.PoolClient, acting: Acting, auth: AuthContext, id: string, body: ConfirmBody): Promise<AdvanceClaim> {
  const companyId = String(acting.companyId);
  const stored = await lockClaim(client, companyId, id);
  if (!stored) throw notFound();
  const part = await partOf(client, auth, stored.cash_desk_id);
  if (part === null) throw notFound();
  if (part !== "decides") throw new Refusal(403, "forbidden");
  // A second press: the record as it stands.
  if (stored.status === "confirmed") return (await claimOf(client, companyId, id))!;
  if (stored.status !== "pending") throw conflict("wrong_status");
  if ((await documentExists(client, body.issueDocumentId)) || (await documentExists(client, body.confirmDocumentId))) throw conflict("id_conflict");

  const amount = BigInt(stored.amount_minor);
  if (stored.cash_desk_id !== null) {
    // What a desk of the office holds is counted under the lock of its row, as a transfer from it is (desks.ts).
    await client.query("SELECT 1 FROM cash_desks WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, stored.cash_desk_id]);
    const held = (await deskTotals(client, companyId)).get(stored.cash_desk_id)?.get(stored.currency_code) ?? 0n;
    const waiting = await client.query<{ amount: string }>("SELECT COALESCE(sum(amount_minor), 0)::text AS amount FROM desk_transfers WHERE company_id = $1 AND from_desk_id = $2 AND currency_code = $3 AND status = 'pending'", [
      companyId,
      stored.cash_desk_id,
      stored.currency_code,
    ]);
    if (amount > held - BigInt(waiting.rows[0]!.amount)) throw conflict("not_enough");
  }
  await requireCurrency(client, companyId, stored.currency_code);
  const driver = await client.query<{ user_id: string | null }>("SELECT user_id FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, stored.driver_id]);
  // The trip of the record, unless it is settled: a trip is not confirmed while a record waits (closing.ts).
  let trip: { id: string; truck_id: string } | null = null;
  if (stored.trip_id !== null) {
    const found = await client.query<{ id: string; truck_id: string; status: string }>("SELECT id, truck_id, status FROM trips WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, stored.trip_id]);
    if (found.rows[0]!.status === "confirmed") throw conflict("wrong_status");
    trip = found.rows[0]!;
  }
  const today = businessDay(acting.at, acting.timeZone);
  // The issue, by who confirms: Dr advance_pending of the driver / Cr the cash desk.
  await postDocument(client, {
    ...acting,
    id: body.issueDocumentId,
    kind: "advance_issue",
    docDate: today,
    tripId: trip?.id ?? null,
    truckId: trip?.truck_id ?? null,
    lines: [
      { account: "advance_pending", currency: stored.currency_code, amountMinor: amount, driverId: Number(stored.driver_id) },
      { account: "cash", currency: stored.currency_code, amountMinor: -amount },
    ],
  });
  const inserted = await client.query(
    `INSERT INTO advances (id, company_id, driver_id, trip_id, amount_minor, currency_code, issue_document_id, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
    [body.advanceId, companyId, stored.driver_id, trip?.id ?? null, stored.amount_minor, stored.currency_code, body.issueDocumentId, acting.at, acting.actor],
  );
  if (inserted.rowCount !== 1) throw conflict("id_conflict");
  // The confirmation is the driver's word, said when he wrote the record: it carries his name when he still has one here.
  const said = stored.created_by ?? driver.rows[0]?.user_id ?? null;
  await confirmAdvance(client, { ...acting, actor: said ?? acting.actor }, stored.driver_id, body.advanceId, body.confirmDocumentId, body.issueDocumentId);
  await client.query("UPDATE advance_claims SET status = 'confirmed', decided_at = $3, decided_by = $4, advance_id = $5 WHERE company_id = $1 AND id = $2", [companyId, id, acting.at, acting.actor, body.advanceId]);
  return (await claimOf(client, companyId, id))!;
}

export type ClaimRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

export async function registerClaims(app: FastifyInstance, options: ClaimRoutesOptions) {
  const { pool, now, timeZone } = options;
  const drivers = { onRequest: [app.authenticate, requireDriver] };
  const deciders = deskHolders(app, pool);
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
      CONSTRAINTS,
    );

  app.get("/api/me/advance-claims", drivers, async (request, reply) => {
    let driver: SessionDriver;
    try {
      driver = await sessionDriver(pool, request.auth);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code });
    }
    const companyId = request.auth!.company.id;
    const rows = await pool.query<ClaimRow>(`${CLAIMS_SQL} AND c.driver_id = $2 ORDER BY c.created_at DESC, c.id LIMIT 30`, [companyId, driver.id]);
    const desks = await pool.query<{ id: string; name: string; member: string }>(
      "SELECT d.id, d.name, m.name AS member FROM cash_desks d JOIN memberships m ON m.company_id = d.company_id AND m.user_id = d.user_id AND m.role = 'office' AND m.is_active WHERE d.company_id = $1 AND d.is_active ORDER BY lower(d.name), d.id",
      [companyId],
    );
    return {
      claims: rows.rows.map(toClaim),
      givers: [{ deskId: null, name: null, member: null }, ...desks.rows.map((desk) => ({ deskId: Number(desk.id), name: desk.name, member: desk.member }))],
    };
  });

  app.post<{ Body: CreateBody }>("/api/me/advance-claims", { ...drivers, schema: { body: CREATE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => createClaim(client, acting(request), await sessionDriver(client, request.auth, { lock: true }), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ claim: result.claim });
  });

  app.post<{ Params: { id: string } }>("/api/me/advance-claims/:id/cancel", { ...drivers, schema: { params: UUID_PARAMS } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => {
      const driver = await sessionDriver(client, request.auth, { lock: true });
      const companyId = request.auth!.company.id;
      const stored = await lockClaim(client, companyId, request.params.id);
      // Another driver's record is, from here, no record at all.
      if (!stored || stored.driver_id !== driver.id) throw notFound();
      if (stored.status === "cancelled") return (await claimOf(client, companyId, stored.id))!;
      if (stored.status !== "pending") throw conflict("wrong_status");
      await decide(client, acting(request), stored.id, "cancelled");
      return (await claimOf(client, companyId, stored.id))!;
    });
    if (reply.sent || !result) return reply;
    return { claim: result };
  });

  app.get("/api/advance-claims", deciders, async (request) => {
    const auth = request.auth!;
    const companyId = auth.company.id;
    const own = await deskOf(pool, auth);
    const rows = await pool.query<ClaimRow>(`${CLAIMS_SQL} AND c.status = 'pending' AND ($2::bigint IS NULL OR c.cash_desk_id = $2) ORDER BY c.created_at, c.id LIMIT 200`, [companyId, own?.id ?? null]);
    if (rows.rows.length === 0) return { claims: [] };
    const [totals, cash, similar] = [
      await deskTotals(pool, companyId),
      await cashBalances(pool, companyId),
      await pool.query<{ claim_id: string; id: string; doc_date: string; confirmed: boolean }>(
        `SELECT c.id AS claim_id, a.id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, a.confirm_document_id IS NOT NULL AS confirmed
           FROM advance_claims c
           JOIN advances a ON a.company_id = c.company_id AND a.driver_id = c.driver_id AND a.currency_code = c.currency_code AND a.amount_minor = c.amount_minor
                          AND a.created_at BETWEEN c.created_at - make_interval(days => $2) AND c.created_at + make_interval(days => $2)
           JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id AND d.hidden_at IS NULL
          WHERE c.company_id = $1 AND c.status = 'pending'
          ORDER BY d.doc_date, d.seq`,
        [companyId, SIMILAR_DAYS],
      ),
    ];
    // The owner's desk: the cash of the company minus what the desks of the office hold.
    const main = new Map(cash.map((total) => [total.currency, total.amountMinor]));
    for (const held of totals.values()) for (const [currency, amount] of held) main.set(currency, (main.get(currency) ?? 0n) - amount);
    const claims: ClaimToDecide[] = rows.rows.map((row) => ({
      ...toClaim(row),
      mine: own !== null || row.cash_desk_id === null,
      deskHoldsMinor: ((row.cash_desk_id === null ? main : totals.get(row.cash_desk_id))?.get(row.currency_code) ?? 0n).toString(),
      similar: similar.rows.filter((item) => item.claim_id === row.id).map((item) => ({ id: item.id, docDate: item.doc_date, status: item.confirmed ? "confirmed" : "pending" })),
    }));
    return { claims };
  });

  app.post<{ Params: { id: string }; Body: ConfirmBody }>("/api/advance-claims/:id/confirm", { ...deciders, schema: { params: UUID_PARAMS, body: CONFIRM_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client) => confirmClaim(client, acting(request), request.auth!, request.params.id, request.body));
    if (reply.sent || !result) return reply;
    return { claim: result };
  });

  app.post<{ Params: { id: string } }>("/api/advance-claims/:id/reject", { ...deciders, schema: { params: UUID_PARAMS } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => {
      const companyId = request.auth!.company.id;
      const stored = await lockClaim(client, companyId, request.params.id);
      if (!stored || (await partOf(client, request.auth!, stored.cash_desk_id)) === null) throw notFound();
      if (stored.status === "rejected") return (await claimOf(client, companyId, stored.id))!;
      if (stored.status !== "pending") throw conflict("wrong_status");
      await decide(client, acting(request), stored.id, "rejected");
      return (await claimOf(client, companyId, stored.id))!;
    });
    if (reply.sent || !result) return reply;
    return { claim: result };
  });
}
