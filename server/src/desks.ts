import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { operationsById, type CashOperation } from "./cash.js";
import { businessDay } from "./days.js";
import { KEEPERS, deskHolders, deskOf, type Desk } from "./desk-access.js";
import { AMOUNT, CURRENCY, UUID, conflict, requireCurrency } from "./forms.js";
import { cashBalances } from "./journal.js";
import { ID, NAME, Refusal, badRequest, change, cleanName, notFound } from "./reference.js";

/**
 * Cash desks (docs/spec.md, section 17; docs/data-model.md, 5.5; migration 0019). The owner has his desk; an office
 * member has a desk of his own, given by the admin. What an office member records (a payment of a client, money
 * handed to a driver, money a driver handed back, an expense) goes through his desk: the database marks his documents
 * with it (`desk_documents`). Money moves between a desk and the owner's desk by a transfer the receiver confirms;
 * until then it is in the desk of the sender.
 *
 * THE ADMIN AND THE OWNER
 *   GET   /api/desks                 the owner's desk and every desk of the office with their balances, and the
 *                                         transfers that wait; every desk with its part of the total in dollars
 *   GET   /api/desk-transfers?desk=       the last transfers a desk received or sent ("main" is the owner's)
 *   POST  /api/desks                 { name, userId }   the admin: a desk for a member of the office (409
 *                                         `not_office` for anybody else, 409 `desk_exists` for a second desk)
 *   PATCH /api/desks/:id             { name?, isActive? }   the admin
 *   POST  /api/desk-transfers             { id, toDeskId, currency, amountMinor }   from the owner's desk to a desk
 *
 * THE OFFICE MEMBER WITH A DESK (403 without one)
 *   GET   /api/office/desk                his desk: balances, his transfers, what he recorded (the last 50); for an
 *                                         office member without a desk, `desk: null` and nothing else
 *   GET   /api/office/options             what his forms pick from: clients, types of income, drivers, open trips,
 *                                         trucks, categories. No amounts, no debts, no profit.
 *   POST  /api/desk-transfers             { id, currency, amountMinor }   from his desk to the owner's; 409
 *                                         `not_enough` for more than the desk holds (transfers that wait counted)
 *
 * BOTH
 *   POST  /api/desk-transfers/:id/confirm   the receiving side: pending -> confirmed, the money is in its desk
 *   POST  /api/desk-transfers/:id/cancel    either side, while it waits
 *   A decision of a transfer that is decided already is 409 `already_decided`.
 */

type Queryable = pg.Pool | pg.PoolClient;

type Money = { currency: string; amountMinor: string };

/** What each desk of the office holds, per currency: its marked documents and its confirmed transfers. */
export async function deskTotals(db: Queryable, companyId: string): Promise<Map<string, Map<string, bigint>>> {
  const rows = await db.query<{ desk_id: string; currency: string; amount: string }>(
    `SELECT desk_id, currency, sum(amount)::text AS amount FROM (
       SELECT m.cash_desk_id AS desk_id, l.currency_code AS currency, l.amount_minor AS amount
         FROM desk_documents m JOIN entry_lines l ON l.document_id = m.document_id AND l.account = 'cash'
        WHERE m.company_id = $1
       UNION ALL
       SELECT to_desk_id, currency_code, amount_minor FROM desk_transfers WHERE company_id = $1 AND status = 'confirmed' AND to_desk_id IS NOT NULL
       UNION ALL
       SELECT from_desk_id, currency_code, -amount_minor FROM desk_transfers WHERE company_id = $1 AND status = 'confirmed' AND from_desk_id IS NOT NULL
     ) moves GROUP BY desk_id, currency`,
    [companyId],
  );
  const totals = new Map<string, Map<string, bigint>>();
  for (const row of rows.rows) {
    if (!totals.has(row.desk_id)) totals.set(row.desk_id, new Map());
    totals.get(row.desk_id)!.set(row.currency, BigInt(row.amount));
  }
  return totals;
}

const moneyList = (totals: Map<string, bigint> | undefined): Money[] =>
  [...(totals ?? new Map<string, bigint>())]
    .filter(([, amount]) => amount !== 0n)
    .sort(([a], [b]) => (a === "USD" ? -1 : b === "USD" ? 1 : a < b ? -1 : 1))
    .map(([currency, amount]) => ({ currency, amountMinor: amount.toString() }));

export type DeskTransfer = {
  id: string;
  /** null is the desk of the owner. */
  from: Desk | null;
  to: Desk | null;
  currency: string;
  amountMinor: string;
  status: "pending" | "confirmed" | "cancelled";
  createdAt: string;
  createdBy: string | null;
  decidedAt: string | null;
};

type TransferRow = { id: string; from_desk_id: string | null; from_name: string | null; to_desk_id: string | null; to_name: string | null; currency_code: string; amount_minor: string; status: DeskTransfer["status"]; created_at: Date; created_by_name: string | null; decided_at: Date | null };

const TRANSFERS_SQL = `
  SELECT t.id, t.from_desk_id, f.name AS from_name, t.to_desk_id, o.name AS to_name, t.currency_code, t.amount_minor::text AS amount_minor,
         t.status, t.created_at, m.name AS created_by_name, t.decided_at
    FROM desk_transfers t
    LEFT JOIN cash_desks f ON f.company_id = t.company_id AND f.id = t.from_desk_id
    LEFT JOIN cash_desks o ON o.company_id = t.company_id AND o.id = t.to_desk_id
    LEFT JOIN memberships m ON m.company_id = t.company_id AND m.user_id = t.created_by
   WHERE t.company_id = $1`;

const toTransfer = (row: TransferRow): DeskTransfer => ({
  id: row.id,
  from: row.from_desk_id === null ? null : { id: Number(row.from_desk_id), name: row.from_name! },
  to: row.to_desk_id === null ? null : { id: Number(row.to_desk_id), name: row.to_name! },
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  status: row.status,
  createdAt: row.created_at.toISOString(),
  createdBy: row.created_by_name,
  decidedAt: row.decided_at?.toISOString() ?? null,
});

const transferOf = async (db: Queryable, companyId: string, id: string): Promise<DeskTransfer> => toTransfer((await db.query<TransferRow>(`${TRANSFERS_SQL} AND t.id = $2`, [companyId, id])).rows[0]!);

const CONSTRAINTS: Record<string, Refusal> = {
  cash_desks_member_key: conflict("desk_exists"),
  cash_desks_office: conflict("not_office"),
  cash_desks_member_fkey: notFound(),
  desk_transfers_immutable: conflict("already_decided"),
  desk_transfers_pkey: conflict("id_conflict"),
};

const DESK_CREATE_BODY = { type: "object", required: ["name", "userId"], additionalProperties: false, properties: { name: NAME, userId: ID } } as const;
const DESK_PATCH_BODY = { type: "object", minProperties: 1, additionalProperties: false, properties: { name: NAME, isActive: { type: "boolean" } } } as const;
const TRANSFER_BODY = { type: "object", required: ["id", "currency", "amountMinor"], additionalProperties: false, properties: { id: UUID, toDeskId: ID, currency: CURRENCY, amountMinor: AMOUNT } } as const;
const TRANSFERS_QUERY = { type: "object", required: ["desk"], additionalProperties: false, properties: { desk: { type: "string", pattern: "^(main|[1-9][0-9]{0,17})$" } } } as const;
const ID_PARAMS = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,17}$" } } } as const;
const UUID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

type TransferBody = { id: string; toDeskId?: number; currency: string; amountMinor: string };

export type DeskRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

export async function registerDesks(app: FastifyInstance, options: DeskRoutesOptions) {
  const { pool, now, timeZone } = options;
  const requireKeeper = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !KEEPERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const keepers = { onRequest: [app.authenticate, requireKeeper] };
  const admins = { onRequest: [app.authenticate, app.requireAdmin] };
  const holders = deskHolders(app, pool);
  /** The desk of the office member of the request, for a route that is his alone; null when the refusal was sent. */
  const ownDesk = async (request: FastifyRequest, reply: FastifyReply): Promise<Desk | null> => {
    const desk = await deskOf(pool, request.auth);
    if (!desk) await reply.code(403).send({ error: "forbidden" });
    return desk;
  };

  const desksOf = async (companyId: string) =>
    (
      await pool.query<{ id: string; name: string; user_id: string; member: string; is_active: boolean }>(
        "SELECT d.id, d.name, d.user_id, m.name AS member, d.is_active FROM cash_desks d JOIN memberships m ON m.company_id = d.company_id AND m.user_id = d.user_id WHERE d.company_id = $1 ORDER BY d.is_active DESC, lower(d.name), d.id",
        [companyId],
      )
    ).rows;

  app.get("/api/desks", keepers, async (request) => {
    const companyId = request.auth!.company.id;
    const [desks, totals, cash, transfers] = [
      await desksOf(companyId),
      await deskTotals(pool, companyId),
      await cashBalances(pool, companyId),
      await pool.query<TransferRow>(`${TRANSFERS_SQL} AND t.status = 'pending' ORDER BY t.created_at, t.id`, [companyId]),
    ];
    // The owner's desk: the cash of the company minus what the desks of the office hold.
    const main = new Map(cash.map((total) => [total.currency, total.amountMinor]));
    for (const held of totals.values()) for (const [currency, amount] of held) main.set(currency, (main.get(currency) ?? 0n) - amount);
    // The journal knows the dollars of the whole cash, not of one desk: each desk has its part of them by currency,
    // and the owner's desk has the rest, so the desks add up to the total to the cent.
    const whole = new Map(cash.map((total) => [total.currency, total]));
    const totalUsd = cash.reduce((sum, total) => sum + total.usdMinor, 0n);
    const usdOf = (held: Map<string, bigint> | undefined): bigint =>
      [...(held ?? [])].reduce((sum, [currency, amount]) => {
        const total = whole.get(currency);
        return sum + (currency === "USD" ? amount : !total || total.amountMinor === 0n ? 0n : (amount * total.usdMinor) / total.amountMinor);
      }, 0n);
    const shown = desks.map((desk) => ({ desk, usd: usdOf(totals.get(desk.id)) }));
    return {
      totalUsdMinor: totalUsd.toString(),
      main: moneyList(main),
      mainUsdMinor: (totalUsd - shown.reduce((sum, item) => sum + item.usd, 0n)).toString(),
      desks: shown.map(({ desk, usd }) => ({ id: Number(desk.id), name: desk.name, userId: Number(desk.user_id), member: desk.member, isActive: desk.is_active, balances: moneyList(totals.get(desk.id)), usdMinor: usd.toString() })),
      transfers: transfers.rows.map(toTransfer),
    };
  });

  app.get<{ Querystring: { desk: string } }>("/api/desk-transfers", { ...keepers, schema: { querystring: TRANSFERS_QUERY } }, async (request) => {
    const { desk } = request.query;
    const rows = await pool.query<TransferRow>(
      `${TRANSFERS_SQL} AND t.status = 'confirmed' AND ${desk === "main" ? "(t.from_desk_id IS NULL OR t.to_desk_id IS NULL)" : "$2::bigint IN (t.from_desk_id, t.to_desk_id)"} ORDER BY t.decided_at DESC, t.id LIMIT 50`,
      desk === "main" ? [request.auth!.company.id] : [request.auth!.company.id, desk],
    );
    return { transfers: rows.rows.map(toTransfer) };
  });

  app.post<{ Body: { name: string; userId: number } }>("/api/desks", { ...admins, schema: { body: DESK_CREATE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const desk = await change(
      pool,
      request,
      reply,
      async (client) => {
        const member = await client.query<{ role: string }>("SELECT role FROM memberships WHERE company_id = $1 AND user_id = $2 FOR SHARE", [companyId, request.body.userId]);
        // A member of another company is, from here, no member at all.
        if (!member.rows[0]) throw notFound();
        if (member.rows[0].role !== "office") throw conflict("not_office");
        const inserted = await client.query<{ id: string }>("INSERT INTO cash_desks (company_id, name, user_id, created_by) VALUES ($1, $2, $3, $4) RETURNING id", [companyId, cleanName(request.body.name), request.body.userId, request.auth!.user.id]);
        return { id: Number(inserted.rows[0]!.id), name: cleanName(request.body.name), userId: request.body.userId, isActive: true };
      },
      CONSTRAINTS,
    );
    if (reply.sent) return reply;
    return reply.code(201).send({ desk });
  });

  app.patch<{ Params: { id: string }; Body: { name?: string; isActive?: boolean } }>("/api/desks/:id", { ...admins, schema: { params: ID_PARAMS, body: DESK_PATCH_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const desk = await change(
      pool,
      request,
      reply,
      async (client) => {
        const updated = await client.query<{ id: string; name: string; user_id: string; is_active: boolean }>(
          "UPDATE cash_desks SET name = COALESCE($3, name), is_active = COALESCE($4, is_active) WHERE company_id = $1 AND id = $2 RETURNING id, name, user_id, is_active",
          [companyId, request.params.id, request.body.name === undefined ? null : cleanName(request.body.name), request.body.isActive ?? null],
        );
        if (!updated.rows[0]) throw notFound();
        return { id: Number(updated.rows[0].id), name: updated.rows[0].name, userId: Number(updated.rows[0].user_id), isActive: updated.rows[0].is_active };
      },
      CONSTRAINTS,
    );
    if (reply.sent) return reply;
    return { desk };
  });

  app.get("/api/office/desk", { onRequest: app.authenticate }, async (request, reply) => {
    if (request.auth?.role !== "office") return reply.code(403).send({ error: "forbidden" });
    const desk = await deskOf(pool, request.auth);
    // An office member the admin has given no desk yet: he is told so, not refused.
    if (!desk) return { desk: null, today: businessDay(now(), timeZone), balances: [], transfers: [], operations: [] };
    const companyId = request.auth!.company.id;
    const totals = await deskTotals(pool, companyId);
    const transfers = await pool.query<TransferRow>(`${TRANSFERS_SQL} AND $2 IN (t.from_desk_id, t.to_desk_id) ORDER BY (t.status = 'pending') DESC, t.created_at DESC, t.id LIMIT 30`, [companyId, desk.id]);
    const recorded = await pool.query<{ id: string }>(
      `SELECT d.id FROM desk_documents m JOIN documents d ON d.id = m.document_id
        WHERE m.company_id = $1 AND m.cash_desk_id = $2 AND d.kind IN ('client_payment', 'advance_issue', 'wallet_return', 'cash_expense', 'coupon_purchase') AND d.hidden_at IS NULL
        ORDER BY d.doc_date DESC, d.seq DESC LIMIT 50`,
      [companyId, desk.id],
    );
    const operations: CashOperation[] = (await operationsById(pool, companyId, recorded.rows.map((row) => row.id))).reverse();
    return { desk, today: businessDay(now(), timeZone), balances: moneyList(totals.get(String(desk.id))), transfers: transfers.rows.map(toTransfer), operations };
  });

  app.get("/api/office/options", { onRequest: app.authenticate }, async (request, reply) => {
    const desk = await ownDesk(request, reply);
    if (!desk) return reply;
    const companyId = request.auth!.company.id;
    const named = async (table: "clients" | "trucks", column: string) =>
      (await pool.query<{ id: string; name: string }>(`SELECT id, ${column} AS name FROM ${table} WHERE company_id = $1 AND is_active ORDER BY lower(${column}), id`, [companyId])).rows.map((row) => ({ id: Number(row.id), name: row.name }));
    const incomeTypes = await pool.query<{ id: string; name_ru: string; name_uz: string }>("SELECT id, name_ru, name_uz FROM income_types WHERE company_id = $1 AND is_active ORDER BY lower(name_ru), id", [companyId]);
    const drivers = await pool.query<{ id: string; name: string; trip_id: string | null; number: number | null; plate: string | null }>(
      `SELECT d.id, d.name, t.id AS trip_id, t.number, k.plate
         FROM drivers d
         LEFT JOIN trips t ON t.company_id = d.company_id AND t.driver_id = d.id AND t.status = 'in_transit'
         LEFT JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
        WHERE d.company_id = $1 AND d.is_active ORDER BY lower(d.name), d.id`,
      [companyId],
    );
    const trips = await pool.query<{ id: string; number: number; plate: string; driver: string }>(
      `SELECT t.id, t.number, k.plate, d.name AS driver
         FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
        WHERE t.company_id = $1 AND t.status IN ('created', 'in_transit') ORDER BY t.number DESC`,
      [companyId],
    );
    // The leaves the owner's side may pick, without the ones that ask for a load (a commission is the owner's to record).
    const categories = await pool.query<{ id: string; name_ru: string; name_uz: string; parent_ru: string | null; parent_uz: string | null; scope_trip: boolean; scope_truck: boolean; scope_company: boolean }>(
      `SELECT c.id, c.name_ru, c.name_uz, p.name_ru AS parent_ru, p.name_uz AS parent_uz, c.scope_trip, c.scope_truck, c.scope_company
         FROM expense_categories c
         LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
        WHERE c.company_id = $1 AND c.is_active AND COALESCE(p.is_active, true) AND c.allow_owner AND NOT c.has_load_field AND c.system_code IS DISTINCT FROM 'salary'
          AND NOT EXISTS (SELECT 1 FROM expense_categories s WHERE s.company_id = c.company_id AND s.parent_id = c.id AND s.is_active)
        ORDER BY lower(COALESCE(p.name_ru, c.name_ru)), c.parent_id NULLS FIRST, lower(c.name_ru), c.id`,
      [companyId],
    );
    return {
      desk,
      today: businessDay(now(), timeZone),
      clients: await named("clients", "name"),
      trucks: await named("trucks", "plate"),
      incomeTypes: incomeTypes.rows.map((row) => ({ id: Number(row.id), nameRu: row.name_ru, nameUz: row.name_uz })),
      drivers: drivers.rows.map((row) => ({ id: Number(row.id), name: row.name, trip: row.trip_id === null ? null : { id: Number(row.trip_id), number: row.number!, truckPlate: row.plate! } })),
      trips: trips.rows.map((row) => ({ id: Number(row.id), number: row.number, truckPlate: row.plate, driver: row.driver })),
      categories: categories.rows.map((row) => ({
        id: Number(row.id),
        nameRu: row.parent_ru === null ? row.name_ru : `${row.parent_ru} · ${row.name_ru}`,
        nameUz: row.parent_uz === null ? row.name_uz : `${row.parent_uz} · ${row.name_uz}`,
        scopeTrip: row.scope_trip,
        scopeTruck: row.scope_truck,
        scopeCompany: row.scope_company,
      })),
    };
  });

  app.post<{ Body: TransferBody }>("/api/desk-transfers", { ...holders, schema: { body: TRANSFER_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const result = await change(
      pool,
      request,
      reply,
      async (client) => {
        const own = await deskOf(client, request.auth);
        // The office sends from its desk to the owner's; the owner and the admin send from the owner's desk to a desk.
        if ((own === null) !== (body.toDeskId !== undefined)) throw badRequest();
        const existing = await client.query<{ created_by: string | null }>("SELECT created_by FROM desk_transfers WHERE company_id = $1 AND id = $2", [companyId, body.id]);
        if (existing.rows[0]) {
          if (existing.rows[0].created_by !== String(request.auth!.user.id)) throw conflict("id_conflict");
          return { created: false, transfer: await transferOf(client, companyId, body.id) };
        }
        await requireCurrency(client, companyId, body.currency);
        if (own === null) {
          const to = await client.query<{ is_active: boolean }>("SELECT is_active FROM cash_desks WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, body.toDeskId]);
          if (!to.rows[0]) throw notFound();
          if (!to.rows[0].is_active) throw conflict("inactive");
        } else {
          // One transfer of a desk at a time: what it holds is counted under the lock of its row.
          await client.query("SELECT 1 FROM cash_desks WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, own.id]);
          const held = (await deskTotals(client, companyId)).get(String(own.id))?.get(body.currency) ?? 0n;
          const waiting = await client.query<{ amount: string }>("SELECT COALESCE(sum(amount_minor), 0)::text AS amount FROM desk_transfers WHERE company_id = $1 AND from_desk_id = $2 AND currency_code = $3 AND status = 'pending'", [companyId, own.id, body.currency]);
          if (BigInt(body.amountMinor) > held - BigInt(waiting.rows[0]!.amount)) throw conflict("not_enough");
        }
        await client.query("INSERT INTO desk_transfers (id, company_id, from_desk_id, to_desk_id, currency_code, amount_minor, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [
          body.id,
          companyId,
          own?.id ?? null,
          body.toDeskId ?? null,
          body.currency,
          body.amountMinor,
          now(),
          request.auth!.user.id,
        ]);
        return { created: true, transfer: await transferOf(client, companyId, body.id) };
      },
      CONSTRAINTS,
    );
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ transfer: result.transfer });
  });

  for (const decision of ["confirm", "cancel"] as const) {
    app.post<{ Params: { id: string } }>(`/api/desk-transfers/:id/${decision}`, { ...holders, schema: { params: UUID_PARAMS } }, async (request, reply) => {
      const companyId = request.auth!.company.id;
      const transfer = await change(
        pool,
        request,
        reply,
        async (client) => {
          const own = await deskOf(client, request.auth);
          const found = await client.query<{ from_desk_id: string | null; to_desk_id: string | null; status: string }>("SELECT from_desk_id, to_desk_id, status FROM desk_transfers WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, request.params.id]);
          const row = found.rows[0];
          // A transfer of another desk is, for an office member, no transfer at all.
          if (!row || (own !== null && row.from_desk_id !== String(own.id) && row.to_desk_id !== String(own.id))) throw notFound();
          // The receiver confirms: the desk it goes to, or the owner's side when it goes to the owner's desk.
          const receiver = own === null ? row.to_desk_id === null : row.to_desk_id === String(own.id);
          if (decision === "confirm" && !receiver) throw new Refusal(403, "forbidden");
          const to = decision === "confirm" ? "confirmed" : "cancelled";
          if (row.status !== to) {
            if (row.status !== "pending") throw conflict("already_decided");
            await client.query("UPDATE desk_transfers SET status = $3, decided_at = $4, decided_by = $5 WHERE company_id = $1 AND id = $2", [companyId, request.params.id, to, now(), request.auth!.user.id]);
          }
          return transferOf(client, companyId, request.params.id);
        },
        CONSTRAINTS,
      );
      if (reply.sent) return reply;
      return { transfer };
    });
  }
}
