import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { ADVANCE_CONSTRAINTS, issueAdvance, lockAdvance } from "./advances.js";
import { businessDay } from "./days.js";
import { deskHolders } from "./desk-access.js";
import { heldBy, usdOf } from "./driver-money.js";
import { categoryRule } from "./expenses.js";
import { AMOUNT, CURRENCY, DOCUMENT_CONSTRAINTS, UUID, conflict, journalRefusal, requireCurrency } from "./forms.js";
import type { Acting } from "./journal.js";
import { note as tell } from "./notify.js";
import { COUNTRIES, NOTE, noteOf, type Country } from "./notes.js";
import { ID, Refusal, askToCheck, change, notFound } from "./reference.js";
import { requireDriver, sessionDriver, type SessionDriver } from "./wallet.js";

/**
 * Money a driver asks for (docs/spec.md, section 20; docs/data-model.md, 5.5, `money_requests`).
 *
 *   the driver asks            pending     no entry in the journal
 *   the owner says yes         approved    no entry
 *   the money is handed out    issued      an ordinary advance (advances.ts): out of the desk of who hands it
 *   the driver says "received"             the confirmation of that advance: the money is in his wallet
 *
 * The driver cancels only what the owner has not answered; what was handed to him he cannot cancel, he can only say
 * that he has not received it (`denied`), which moves nothing and is seen by the owner and by who handed it out.
 *
 * THE DRIVER (his session; 403 for anybody else)
 *   GET  /api/me/money-requests              the last 50, newest first
 *   POST /api/me/money-requests              { id, country, categoryId, currency, amountMinor, note?, checked? }
 *     On his trip that is open: on the road, or put together and not left yet (409 `no_trip`). 409 `check` with
 *     `duplicate` (the same amount waits already) and `large` (above LARGE_USD_MINOR).
 *   POST /api/me/money-requests/:id/cancel   while it is pending (409 `wrong_status`)
 *   POST /api/me/advances/:id/deny           "I have not received it", while he has not confirmed it
 *
 * THE OWNER AND THE ADMIN
 *   POST /api/money-requests/:id/approve | /reject
 * WHOEVER HANDS OUT MONEY (they, and an office member from his desk)
 *   GET  /api/money-requests                 what waits: for a decision, for the money, and for the driver's word
 *   POST /api/money-requests/:id/issue       { advanceId, documentId }
 *     approved -> issued: the whole amount, out of the desk of who presses. The same ids again answer as the first time.
 *
 * THE ORDER OF THE LOCKS: the driver, the request, then what advances.ts takes.
 */

export const MONEY_REQUEST_STATUSES = ["pending", "approved", "issued", "rejected", "cancelled", "ended"] as const;
export type MoneyRequestStatus = (typeof MONEY_REQUEST_STATUSES)[number];
/** What the people read: `issued` is told apart by what has become of the advance. */
export type MoneyRequestState = Exclude<MoneyRequestStatus, "issued"> | "issued" | "denied" | "received" | "withdrawn";

/** An amount above this (3 000 dollars) is asked about once more. */
const LARGE_USD_MINOR = 300_000n;
const DECIDERS: readonly Role[] = ["admin", "owner"];

type Queryable = pg.Pool | pg.PoolClient;

export type MoneyRequest = {
  id: string;
  state: MoneyRequestState;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  country: Country | null;
  category: { id: number; nameRu: string; nameUz: string } | null;
  /** The diesel or the crossing whose missing money this is. */
  paymentRequestId: string | null;
  currency: string;
  amountMinor: string;
  note: string | null;
  createdAt: string;
  decidedAt: string | null;
  issuedBy: string | null;
  advanceId: string | null;
};

type Row = {
  id: string;
  status: MoneyRequestStatus;
  driver_id: string;
  driver_name: string;
  trip_id: string;
  trip_number: number;
  plate: string;
  country: Country | null;
  category_id: string | null;
  name_ru: string | null;
  name_uz: string | null;
  payment_request_id: string | null;
  currency_code: string;
  amount_minor: string;
  note: string | null;
  created_at: Date;
  decided_at: Date | null;
  advance_id: string | null;
  denied_at: Date | null;
  confirmed: boolean;
  withdrawn: boolean;
  issued_by: string | null;
};

const SELECT = `
  SELECT r.id, r.status, r.driver_id, dr.name AS driver_name, r.trip_id, t.number AS trip_number, k.plate, r.country,
         r.category_id, c.name_ru, c.name_uz, r.payment_request_id, r.currency_code, r.amount_minor::text AS amount_minor, r.note,
         r.created_at, r.decided_at, r.advance_id, a.denied_at, COALESCE(a.confirm_document_id IS NOT NULL, false) AS confirmed,
         COALESCE(d.hidden_at IS NOT NULL, false) AS withdrawn, m.name AS issued_by
    FROM money_requests r
    JOIN drivers dr ON dr.company_id = r.company_id AND dr.id = r.driver_id
    JOIN trips t ON t.company_id = r.company_id AND t.id = r.trip_id
    JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
    LEFT JOIN expense_categories c ON c.company_id = r.company_id AND c.id = r.category_id
    LEFT JOIN advances a ON a.company_id = r.company_id AND a.id = r.advance_id
    LEFT JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
    LEFT JOIN memberships m ON m.company_id = a.company_id AND m.user_id = a.created_by
   WHERE r.company_id = $1`;

const stateOf = (row: Row): MoneyRequestState => {
  if (row.status !== "issued") return row.status;
  if (row.confirmed) return "received";
  if (row.withdrawn) return "withdrawn";
  return row.denied_at === null ? "issued" : "denied";
};

const toRequest = (row: Row): MoneyRequest => ({
  id: row.id,
  state: stateOf(row),
  driver: { id: Number(row.driver_id), name: row.driver_name },
  trip: { id: Number(row.trip_id), number: row.trip_number, truckPlate: row.plate },
  country: row.country,
  category: row.category_id === null ? null : { id: Number(row.category_id), nameRu: row.name_ru!, nameUz: row.name_uz! },
  paymentRequestId: row.payment_request_id,
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  note: row.note,
  createdAt: row.created_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  issuedBy: row.issued_by,
  advanceId: row.advance_id,
});

async function one(db: Queryable, companyId: string, id: string): Promise<MoneyRequest> {
  const row = (await db.query<Row>(`${SELECT} AND r.id = $2`, [companyId, id])).rows[0];
  if (!row) throw conflict("id_conflict");
  return toRequest(row);
}

type CreateBody = { id: string; country: Country; categoryId: number; currency: string; amountMinor: string; note?: string; checked?: boolean };

/** The driver asks: see the top of this file. */
async function createMoneyRequest(client: pg.PoolClient, acting: Acting, driver: SessionDriver, body: CreateBody): Promise<{ created: boolean; request: MoneyRequest }> {
  const companyId = String(acting.companyId);
  const existing = (await client.query<{ driver_id: string }>("SELECT driver_id FROM money_requests WHERE id = $1", [body.id])).rows[0];
  if (existing) {
    if (existing.driver_id !== driver.id) throw conflict("id_conflict");
    return { created: false, request: await one(client, companyId, body.id) };
  }
  // The trip on the road, or the one that waits for him to leave: held, so that its end waits for this request.
  const trip = (
    await client.query<{ id: string }>(
      "SELECT id FROM trips WHERE company_id = $1 AND driver_id = $2 AND status IN ('created', 'in_transit') ORDER BY (status = 'in_transit') DESC, number LIMIT 1 FOR SHARE",
      [companyId, driver.id],
    )
  ).rows[0];
  if (!trip) throw conflict("no_trip");
  const rule = await categoryRule(client, companyId, body.categoryId, true);
  if (!rule) throw notFound();
  if (!rule.isActive || rule.parentActive === false) throw conflict("inactive");
  if (!rule.allowDriver || rule.hasSubcategories || rule.systemCode === "salary") throw conflict("category_not_allowed");
  const note = noteOf(body.note, rule.noteRequired);
  await requireCurrency(client, companyId, body.currency);
  const same = await client.query(
    `SELECT 1 FROM money_requests r LEFT JOIN advances a ON a.company_id = r.company_id AND a.id = r.advance_id
       LEFT JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
      WHERE r.company_id = $1 AND r.driver_id = $2 AND r.currency_code = $3 AND r.amount_minor = $4
        AND (r.status IN ('pending', 'approved') OR (r.status = 'issued' AND a.confirm_document_id IS NULL AND d.hidden_at IS NULL)) LIMIT 1`,
    [companyId, driver.id, body.currency, body.amountMinor],
  );
  const large = (await usdOf(client, companyId, body.currency, BigInt(body.amountMinor), businessDay(acting.at, acting.timeZone))) > LARGE_USD_MINOR;
  askToCheck([same.rowCount !== 0 && "duplicate", large && "large"], body.checked);
  await client.query(
    `INSERT INTO money_requests (id, company_id, driver_id, trip_id, country, category_id, currency_code, amount_minor, note, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [body.id, companyId, driver.id, trip.id, body.country, body.categoryId, body.currency, body.amountMinor, note, acting.at, acting.actor],
  );
  await tell(client, acting, "request_new", { moneyRequestId: body.id });
  return { created: true, request: await one(client, companyId, body.id) };
}

type Locked = { id: string; status: MoneyRequestStatus; driver_id: string; trip_id: string; currency_code: string; amount_minor: string; advance_id: string | null };

/** The request with its row locked, after the row of its driver: everything that weighs his money takes the driver first. */
async function lock(client: pg.PoolClient, companyId: string, id: string): Promise<Locked> {
  const whose = (await client.query<{ driver_id: string }>("SELECT driver_id FROM money_requests WHERE company_id = $1 AND id = $2", [companyId, id])).rows[0];
  if (!whose) throw notFound();
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, whose.driver_id]);
  return (
    await client.query<Locked>("SELECT id, status, driver_id, trip_id, currency_code, amount_minor::text AS amount_minor, advance_id FROM money_requests WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, id])
  ).rows[0]!;
}

async function step(client: pg.PoolClient, acting: Acting, id: string, to: "approved" | "rejected" | "cancelled", from: readonly MoneyRequestStatus[], driverId?: string): Promise<MoneyRequest> {
  const companyId = String(acting.companyId);
  const locked = await lock(client, companyId, id);
  if (driverId !== undefined && locked.driver_id !== driverId) throw notFound();
  if (locked.status !== to) {
    if (!from.includes(locked.status)) throw conflict("wrong_status");
    await client.query("UPDATE money_requests SET status = $3, decided_at = $4, decided_by = $5 WHERE company_id = $1 AND id = $2", [companyId, id, to, acting.at, acting.actor]);
    if (to !== "cancelled") await tell(client, acting, to === "approved" ? "request_approved" : "request_rejected", { moneyRequestId: id });
    if (to === "approved") await tell(client, acting, "money_to_give", { moneyRequestId: id });
  }
  return one(client, companyId, id);
}

async function issue(client: pg.PoolClient, acting: Acting, id: string, body: { advanceId: string; documentId: string }): Promise<{ created: boolean; request: MoneyRequest }> {
  const companyId = String(acting.companyId);
  const locked = await lock(client, companyId, id);
  if (locked.status === "issued") {
    if (locked.advance_id !== body.advanceId) throw conflict("wrong_status");
    return { created: false, request: await one(client, companyId, id) };
  }
  if (locked.status !== "approved") throw conflict("wrong_status");
  const issued = await issueAdvance(client, acting, {
    id: body.advanceId,
    documentId: body.documentId,
    driverId: Number(locked.driver_id),
    tripId: Number(locked.trip_id),
    docDate: businessDay(acting.at, acting.timeZone),
    currency: locked.currency_code,
    amountMinor: locked.amount_minor,
  });
  if (!issued) throw conflict("id_conflict");
  await client.query("UPDATE money_requests SET status = 'issued', advance_id = $3 WHERE company_id = $1 AND id = $2", [companyId, id, body.advanceId]);
  return { created: true, request: await one(client, companyId, id) };
}

/**
 * What the wallet of the driver lacks for a payment the owner has just agreed to, asked for at once (docs/spec.md,
 * section 20): the amount less what he holds in the currency, with the money already agreed for other payments on its
 * way to him and less what those payments will take. From nothing to the whole amount. The caller holds the row of
 * the driver so that two approvals at once are weighed one after the other.
 */
export async function askForShortfall(
  client: pg.PoolClient,
  acting: Acting,
  payment: { id: string; driverId: string; tripId: string; categoryId: string; currency: string; amountMinor: string },
): Promise<void> {
  const companyId = String(acting.companyId);
  const coming = await client.query<{ sum: string }>(
    `SELECT COALESCE(sum(r.amount_minor), 0)::text AS sum FROM money_requests r
       LEFT JOIN advances a ON a.company_id = r.company_id AND a.id = r.advance_id
       LEFT JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
      WHERE r.company_id = $1 AND r.driver_id = $2 AND r.currency_code = $3 AND r.payment_request_id IS NOT NULL
        AND (r.status = 'approved' OR (r.status = 'issued' AND a.confirm_document_id IS NULL AND a.denied_at IS NULL AND d.hidden_at IS NULL))`,
    [companyId, payment.driverId, payment.currency],
  );
  const taken = await client.query<{ sum: string }>(
    "SELECT COALESCE(sum(amount_minor), 0)::text AS sum FROM payment_requests WHERE company_id = $1 AND driver_id = $2 AND currency_code = $3 AND status = 'approved' AND supplier_id IS NULL AND id <> $4",
    [companyId, payment.driverId, payment.currency, payment.id],
  );
  const free = (await heldBy(client, companyId, payment.driverId, payment.currency)) + BigInt(coming.rows[0]!.sum) - BigInt(taken.rows[0]!.sum);
  const amount = BigInt(payment.amountMinor);
  const lacking = free <= 0n ? amount : amount - free;
  if (lacking <= 0n) return;
  const asked = await client.query<{ id: string }>(
    `INSERT INTO money_requests (id, company_id, driver_id, trip_id, payment_request_id, category_id, currency_code, amount_minor, status, decided_at, decided_by, created_at, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'approved', $8, $9, $8, $9) RETURNING id`,
    [companyId, payment.driverId, payment.tripId, payment.id, payment.categoryId, payment.currency, lacking.toString(), acting.at, acting.actor],
  );
  await tell(client, acting, "money_to_give", { moneyRequestId: asked.rows[0]!.id });
}

/** Money for the road the owner tells the staff to hand out (build.ts): agreed from the start, it waits for whoever has it. */
export async function giveByOwner(client: pg.PoolClient, acting: Acting, money: { id: string; driverId: string; tripId: string; currency: string; amountMinor: string }): Promise<void> {
  const companyId = String(acting.companyId);
  await requireCurrency(client, companyId, money.currency);
  await client.query(
    `INSERT INTO money_requests (id, company_id, driver_id, trip_id, currency_code, amount_minor, status, by_owner, decided_at, decided_by, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'approved', true, $7, $8, $7, $8)`,
    [money.id, companyId, money.driverId, money.tripId, money.currency, money.amountMinor, acting.at, acting.actor],
  );
  await tell(client, acting, "money_to_give", { moneyRequestId: money.id });
}

/** The payment is off: the money asked for it and not handed out yet is not needed either. */
export async function dropShortfall(client: pg.PoolClient, acting: Acting, paymentRequestId: string): Promise<void> {
  await client.query("UPDATE money_requests SET status = 'cancelled', decided_at = $3, decided_by = $4 WHERE company_id = $1 AND payment_request_id = $2 AND status = 'approved'", [acting.companyId, paymentRequestId, acting.at, acting.actor]);
}

/** The trip is over: what was asked for on it and not handed out is closed (closing.ts). Handed out and not received stays: it is money. */
export async function endMoneyRequests(client: pg.PoolClient, acting: Acting, tripId: string): Promise<void> {
  // A database that is being updated may not have the table yet.
  if ((await client.query<{ there: boolean }>("SELECT to_regclass('money_requests') IS NOT NULL AS there")).rows[0]!.there === false) return;
  await client.query("UPDATE money_requests SET status = 'ended', decided_at = $3, decided_by = $4 WHERE company_id = $1 AND trip_id = $2 AND status IN ('pending', 'approved')", [acting.companyId, tripId, acting.at, acting.actor]);
}

const CREATE_BODY = {
  type: "object",
  required: ["id", "country", "categoryId", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { id: UUID, country: { type: "string", enum: COUNTRIES }, categoryId: ID, currency: CURRENCY, amountMinor: AMOUNT, note: NOTE, checked: { type: "boolean" } },
} as const;
const ISSUE_BODY = { type: "object", required: ["advanceId", "documentId"], additionalProperties: false, properties: { advanceId: UUID, documentId: UUID } } as const;
const PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

export const MONEY_REQUEST_CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  ...ADVANCE_CONSTRAINTS,
  money_requests_pkey: conflict("id_conflict"),
  money_requests_status_step: conflict("wrong_status"),
  money_requests_immutable: conflict("wrong_status"),
};

export async function registerMoneyRequests(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const { pool, now, timeZone } = options;
  const drivers = { onRequest: [app.authenticate, requireDriver] };
  const requireDecider = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !DECIDERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const deciders = { onRequest: [app.authenticate, requireDecider] };
  const givers = deskHolders(app, pool);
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
      MONEY_REQUEST_CONSTRAINTS,
    );

  app.get("/api/me/money-requests", drivers, async (request, reply) => {
    try {
      const driver = await sessionDriver(pool, request.auth);
      const rows = await pool.query<Row>(`${SELECT} AND r.driver_id = $2 ORDER BY r.created_at DESC, r.id LIMIT 50`, [request.auth!.company.id, driver.id]);
      return { requests: rows.rows.map(toRequest) };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code });
    }
  });

  app.post<{ Body: CreateBody }>("/api/me/money-requests", { ...drivers, schema: { body: CREATE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => createMoneyRequest(client, acting(request), await sessionDriver(client, request.auth, { lock: true }), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request });
  });

  app.post<{ Params: { id: string } }>("/api/me/money-requests/:id/cancel", { ...drivers, schema: { params: PARAMS } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => step(client, acting(request), request.params.id, "cancelled", ["pending"], (await sessionDriver(client, request.auth, { lock: true })).id));
    if (reply.sent || !result) return reply;
    return { request: result };
  });

  // "I have not received it": nothing moves, the advance keeps waiting, and those who can sort it out see it.
  app.post<{ Params: { id: string } }>("/api/me/advances/:id/deny", { ...drivers, schema: { params: PARAMS } }, async (request, reply) => {
    await act(request, reply, async (client) => {
      const driver = await sessionDriver(client, request.auth, { lock: true });
      const companyId = request.auth!.company.id;
      const advance = await lockAdvance(client, companyId, request.params.id, driver.id);
      if (!advance) throw notFound();
      if (advance.confirm_document_id !== null) throw conflict("confirmed");
      if (advance.hidden_at !== null) throw conflict("advance_cancelled");
      await client.query("UPDATE advances SET denied_at = COALESCE(denied_at, $3) WHERE company_id = $1 AND id = $2", [companyId, advance.id, now()]);
      await tell(client, acting(request), "advance_denied", { advanceId: advance.id });
    });
    if (reply.sent) return reply;
    return { denied: true };
  });

  app.get("/api/money-requests", givers, async (request) => {
    // What was handed out and is not in the wallet yet stays on the list until the driver says his word.
    const rows = await pool.query<Row>(
      `${SELECT} AND (r.status IN ('pending', 'approved') OR (r.status = 'issued' AND a.confirm_document_id IS NULL AND d.hidden_at IS NULL)) ORDER BY r.created_at, r.id LIMIT 200`,
      [request.auth!.company.id],
    );
    const requests = rows.rows.map(toRequest);
    // The office hands out what the owner has agreed to; what waits for him is not its business.
    return { requests: DECIDERS.includes(request.auth!.role) ? requests : requests.filter((item) => item.state !== "pending") };
  });

  for (const [path, to, from] of [
    ["approve", "approved", ["pending"]],
    ["reject", "rejected", ["pending", "approved"]],
  ] as const) {
    app.post<{ Params: { id: string } }>(`/api/money-requests/:id/${path}`, { ...deciders, schema: { params: PARAMS } }, async (request, reply) => {
      const result = await act(request, reply, (client) => step(client, acting(request), request.params.id, to, from));
      if (reply.sent || !result) return reply;
      return { request: result };
    });
  }

  app.post<{ Params: { id: string }; Body: { advanceId: string; documentId: string } }>("/api/money-requests/:id/issue", { ...givers, schema: { params: PARAMS, body: ISSUE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client) => issue(client, acting(request), request.params.id, request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request });
  });
}
