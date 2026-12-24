import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { deskHolders } from "./desk-access.js";
import type { Role } from "./accounts.js";
import { ADVANCE_CONSTRAINTS, cancelAdvance } from "./advances.js";
import { lockClients } from "./allocations.js";
import { businessDay, isDay } from "./days.js";
import { EXPENSE_CONSTRAINTS, LITERS, PROMPT_AFTER_MOVE, categoryRule, fuelOfBody, proofAfterMove, releasePaidRequest, requireWalletEditor, requireWalletTrip, saveFuel, storedFuel, walletExpenseLines } from "./expenses.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireActive, requireCurrency, ODOMETER } from "./forms.js";
import { cashBalances, documentVersions, postDocument, replaceDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { requireOpeningCashFree } from "./opening.js";
import { cancelPayment } from "./payments.js";
import { NOTE, noteOf } from "./notes.js";
import type { Proofs } from "./proofs.js";
import { ID, Refusal, badRequest, change, idOf, notFound } from "./reference.js";
import { findTrip, requireLiveLoad, requireWritableTrip } from "./trips.js";
import { cancelPaper } from "./papers.js";
import { cancelTankDocument } from "./tank.js";

/**
 * The cash desk: the money of the owner, one desk with a balance in every currency. What goes through it: the
 * opening balance, the owner's contributions and withdrawals, expenses paid from the desk on a trip, on a truck or
 * on the company, and the payments of clients. Each is a document of the journal (journal.ts); the balance is a sum
 * over the journal and is kept nowhere. See docs/spec.md, sections 4 and 11, and docs/data-model.md, 5.4 and 5.5.
 *
 * A payment of a client is recorded and corrected by its own routes (payments.ts). Here it is money that came into
 * the desk: the balance counts it, the list shows it with its client, and it can be cancelled from the list like any
 * other operation (the cancellation is the one of payments.ts, which also frees the loads the payment had closed).
 *
 * So is money handed to a driver and money a driver handed back (advances.ts): an advance takes its amount out of the
 * desk the day it is issued, confirmed by the driver or not, and a return brings it in. Both are listed with the name
 * of the driver. The issue of an advance is cancelled from the list by the rule of its own route (only while the
 * driver has not confirmed it); a return has no form of its own and is cancelled like a contribution. So is a salary
 * paid from the desk (closing.ts): a payout is listed with the name of the driver, has no form of its own, and is
 * cancelled from the list like a return (a wrong one is cancelled and recorded anew).
 *
 * An expense on a trip names the trip and nothing else: its truck is the truck of the trip. The trip must be open
 * ("created" or "in_transit") for the owner to record, correct or cancel the expense; once its driver has closed the
 * trip, and after it is confirmed, only the admin does (trips.ts, `requireWritableTrip`). The category must be one
 * that is tied to trips. A category with the load field (a dispatcher's commission) asks for a load of
 * that trip, one that stands; any other category takes none.
 *
 * An expense a driver paid from his wallet (expenses.ts) is not money of the desk and is not in its list. But it is
 * corrected and cancelled by the admin through the same two routes as an expense of the desk (PUT
 * /api/cash/expenses/:expenseId, POST /api/cash/documents/:id/cancel), and shows its history through the third: it
 * stays paid from the wallet of its driver whatever is corrected, and its amount is then what it did to that wallet.
 * Correcting and cancelling it is the admin's alone, at any time (docs/spec.md, section 10: the driver corrects his own
 * entries while his trip is on the road, after that only the admin does). The owner reads it, with its history, and
 * changes nothing of it: 403 `forbidden`.
 *
 * The owner and the admin read and write; a driver and the office get 403. Amounts travel as decimal strings of
 * minor units ("123456" is 1 234.56): a JSON number would have been through floating point. The ids of documents and
 * expenses are UUIDs the client makes, so a request sent twice is stored once.
 */

/** The kinds of documents the cash desk writes. */
export const CASH_KINDS = ["opening_balance", "owner_contribution", "owner_withdrawal", "cash_expense"] as const;
export type CashKind = (typeof CASH_KINDS)[number];
/**
 * The kinds of documents the cash desk lists: its own, the payments of clients, which bring money into it, and what
 * moves between the desk and the drivers: the issue of an advance, the return of money from a wallet, and a salary
 * paid from the desk; the sale of diesel drained from a truck, which brings money in as income of its trip; and a sheet
 * of coupons bought for diesel (coupons.ts), which takes money out and is a stock, not an expense.
 */
export const CASH_LISTED_KINDS = [...CASH_KINDS, "client_payment", "advance_issue", "wallet_return", "salary_payout", "diesel_sale", "coupon_purchase", "tank_arrival", "supplier_payment", "truck_paper"] as const;
export type CashListedKind = (typeof CASH_LISTED_KINDS)[number];
/**
 * The kinds of documents the routes of one document take (its correction, its cancellation, its history): those the
 * desk lists, and an expense paid from a driver's wallet.
 */
export const OPERATION_KINDS = [...CASH_LISTED_KINDS, "driver_expense"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

const CASH_ROLES: readonly Role[] = ["admin", "owner"];

const SCOPES = ["trip", "truck", "company"] as const;
type Scope = (typeof SCOPES)[number];

const MONEY_PROPERTIES = { id: UUID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT } as const;
// A dividend and a contribution carry a comment of the owner (migration 0031).
const NOTED_BODY = { type: "object", required: ["id", "docDate", "currency", "amountMinor"], additionalProperties: false, properties: { ...MONEY_PROPERTIES, note: NOTE } } as const;
const MONEY_BODY = { type: "object", required: ["id", "docDate", "currency", "amountMinor"], additionalProperties: false, properties: MONEY_PROPERTIES } as const;
const EXPENSE_PROPERTIES = {
  ...MONEY_PROPERTIES,
  categoryId: ID,
  scope: { type: "string", enum: SCOPES },
  truckId: { anyOf: [ID, { type: "null" }] },
  tripId: { anyOf: [ID, { type: "null" }] },
  loadId: { anyOf: [UUID, { type: "null" }] },
  note: NOTE,
} as const;
const EXPENSE_REQUIRED = ["id", "docDate", "categoryId", "scope", "currency", "amountMinor"];
const EXPENSE_CREATE_BODY = {
  type: "object",
  required: [...EXPENSE_REQUIRED, "expenseId"],
  additionalProperties: false,
  properties: { ...EXPENSE_PROPERTIES, expenseId: UUID },
} as const;
// The fuel fields: only on an expense paid from a wallet, whose category asks for them.
const EXPENSE_EDIT_BODY = { type: "object", required: EXPENSE_REQUIRED, additionalProperties: false, properties: { ...EXPENSE_PROPERTIES, litersMilli: LITERS, odometerKm: ODOMETER } } as const;

const ID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const EXPENSE_PARAMS = { type: "object", required: ["expenseId"], properties: { expenseId: UUID } } as const;

/** How many operations a page holds unless asked, and at most. */
export const PAGE_SIZE = 50;
export const PAGE_MAX = 200;

const OPERATIONS_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    from: DAY,
    to: DAY,
    limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" },
    // Where the page before ended: "<day>:<seq>", as `nextBefore` of that page gave it.
    before: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{1,18}$" },
    hidden: { type: "string", enum: ["0", "1"] },
    // Of one desk: "main" is the owner's, a number a desk of the office.
    desk: { type: "string", pattern: "^(main|[1-9][0-9]{0,17})$" },
  },
} as const;

const DIESEL_BODY = {
  type: "object",
  required: ["id", "saleId", "docDate", "truckId", "litersMilli", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { ...MONEY_PROPERTIES, saleId: UUID, truckId: ID, tripId: { anyOf: [ID, { type: "null" }] }, litersMilli: LITERS },
} as const;
type DieselBody = { id: string; saleId: string; docDate: string; truckId: number; tripId?: number | null; litersMilli: string; currency: string; amountMinor: string };

type MoneyBody = { id: string; docDate: string; currency: string; amountMinor: string };
type ExpenseBody = MoneyBody & { note?: string } & { categoryId: number; scope: Scope; truckId?: number | null; tripId?: number | null; loadId?: string | null };
type ExpenseCreateBody = ExpenseBody & { expenseId: string };
type ExpenseEditBody = ExpenseBody & { litersMilli?: string; odometerKm?: number };
type OperationsQuery = { from?: string; to?: string; limit?: string; before?: string; hidden?: "0" | "1"; desk?: string };

type Named = { id: number; nameRu: string; nameUz: string };

/**
 * A document of the cash desk as the API shows it. `amountMinor` and `usdMinor` are what it did to the desk, signed:
 * plus for money in (an opening balance, a contribution), minus for money out (a withdrawal, an expense); the
 * reversal of a document carries the opposite sign. `usdMinor` is the value in US cents at the reference rate of the
 * document. `expenseId` is the expense form whose current document this is (so it can be corrected); `hiddenAt` is
 * filled on a cancelled or corrected document, `replacedBy` on a corrected one; `reverses` on a reversal. An expense
 * on a trip names the trip (with the number people know it by) and its truck, and `loadId` when it belongs to a load.
 * A payment of a client names the client, and `paymentId` is the payment whose current document this is. Its amount
 * is what came into the desk, in the currency it came in. The issue of an advance, a return from a wallet and a
 * payout of a salary name the driver; `advanceId` is the advance whose current document of issue this is. An expense paid from a driver's wallet
 * (kind "driver_expense": never in the list of the desk, answered by the routes of one document) names the driver
 * too, and its amount is what it did to his wallet.
 */
export type CashOperation = {
  id: string;
  seq: string;
  kind: OperationKind | "reversal";
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  expenseId: string | null;
  scope: Scope | null;
  category: (Named & { parent: Named | null }) | null;
  truck: { id: number; plate: string } | null;
  trip: { id: number; number: number } | null;
  loadId: string | null;
  paymentId: string | null;
  client: { id: number; name: string } | null;
  advanceId: string | null;
  driver: { id: number; name: string } | null;
  /** The comment: of an expense, a dividend or a contribution. */
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  hiddenAt: string | null;
  hiddenBy: string | null;
  replacedBy: string | null;
  reverses: { id: string; kind: OperationKind } | null;
};

type OperationRow = {
  id: string;
  seq: string;
  kind: OperationKind | "reversal";
  doc_date: string;
  currency: string;
  amount_minor: string;
  usd_minor: string;
  expense_id: string | null;
  category_id: string | null;
  name_ru: string | null;
  name_uz: string | null;
  parent_id: string | null;
  parent_name_ru: string | null;
  parent_name_uz: string | null;
  truck_id: string | null;
  plate: string | null;
  trip_id: string | null;
  trip_number: number | null;
  load_id: string | null;
  payment_id: string | null;
  client_id: string | null;
  client_name: string | null;
  advance_id: string | null;
  driver_id: string | null;
  driver_name: string | null;
  note: string | null;
  created_at: Date;
  created_by_name: string | null;
  hidden_at: Date | null;
  hidden_by_name: string | null;
  replaced_by_document_id: string | null;
  reverses_document_id: string | null;
  reverses_kind: OperationKind | null;
};

/**
 * The documents of the cash desk of a company ($1): those of its kinds ($2) that have a line of the cash account,
 * and their reversals. The amounts are those of the cash line; the category, the truck, the trip and the load are
 * those of the expense line (or of the line of what is paid ahead) of the document itself, so an earlier version of a corrected expense shows what it said
 * then; the client of a payment is that of the line of the client's debt of the document itself, for the same reason,
 * and so is the driver of an advance, of a return or of a payout of a salary: that of the line of advance_pending, of
 * the wallet or of the salary to pay. An expense paid from a wallet has no line of the cash account: its amounts are
 * those of its wallet line.
 */
const OPERATIONS_SQL = `
  SELECT d.id, d.seq, d.kind, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
         cash.currency, cash.amount_minor::text AS amount_minor, cash.usd_minor::text AS usd_minor,
         e.id AS expense_id,
         spent.category_id, c.name_ru, c.name_uz, c.parent_id, p.name_ru AS parent_name_ru, p.name_uz AS parent_name_uz,
         spent.truck_id, t.plate, spent.trip_id, trip.number AS trip_number, spent.load_id,
         pay.id AS payment_id, paid.client_id, payer.name AS client_name,
         adv.id AS advance_id, held.driver_id, holder.name AS driver_name,
         -- Read through the row: a database that is being updated may not have the columns yet.
         COALESCE(to_jsonb(e) ->> 'note', to_jsonb(d) ->> 'note') AS note,
         d.created_at, author.name AS created_by_name, d.hidden_at, hider.name AS hidden_by_name,
         d.replaced_by_document_id, d.reverses_document_id, target.kind AS reverses_kind
    FROM documents d
    LEFT JOIN documents target ON target.company_id = d.company_id AND target.id = d.reverses_document_id
    JOIN LATERAL (
           SELECT l.currency_code AS currency, sum(l.amount_minor) AS amount_minor, sum(l.usd_minor) AS usd_minor
             FROM entry_lines l
            WHERE l.document_id = d.id AND l.account = CASE WHEN COALESCE(target.kind, d.kind) = 'driver_expense' THEN 'driver_wallet' ELSE 'cash' END
            GROUP BY l.currency_code
            ORDER BY l.currency_code
            LIMIT 1
         ) cash ON true
    LEFT JOIN LATERAL (
           SELECT l.category_id, l.truck_id, l.trip_id, l.load_id FROM entry_lines l WHERE l.document_id = d.id AND l.account IN ('expense', 'income', 'prepaid_cost') ORDER BY l.id LIMIT 1
         ) spent ON true
    LEFT JOIN expense_categories c ON c.company_id = d.company_id AND c.id = spent.category_id
    LEFT JOIN expense_categories p ON p.company_id = d.company_id AND p.id = c.parent_id
    LEFT JOIN trucks t ON t.company_id = d.company_id AND t.id = spent.truck_id
    LEFT JOIN trips trip ON trip.company_id = d.company_id AND trip.id = spent.trip_id
    LEFT JOIN expenses e ON e.company_id = d.company_id AND e.document_id = d.id
    LEFT JOIN LATERAL (
           SELECT l.client_id FROM entry_lines l WHERE l.document_id = d.id AND l.account = 'client_receivable' ORDER BY l.id LIMIT 1
         ) paid ON true
    LEFT JOIN clients payer ON payer.company_id = d.company_id AND payer.id = paid.client_id
    LEFT JOIN payments pay ON pay.company_id = d.company_id AND pay.document_id = d.id
    LEFT JOIN LATERAL (
           SELECT l.driver_id FROM entry_lines l WHERE l.document_id = d.id AND l.account IN ('advance_pending', 'driver_wallet', 'driver_payable') ORDER BY l.id LIMIT 1
         ) held ON true
    LEFT JOIN drivers holder ON holder.company_id = d.company_id AND holder.id = held.driver_id
    LEFT JOIN advances adv ON adv.company_id = d.company_id AND adv.issue_document_id = d.id
    LEFT JOIN memberships author ON author.company_id = d.company_id AND author.user_id = d.created_by
    LEFT JOIN memberships hider ON hider.company_id = d.company_id AND hider.user_id = d.hidden_by
   WHERE d.company_id = $1 AND (d.kind = ANY($2::text[]) OR (d.kind = 'reversal' AND target.kind = ANY($2::text[])))`;

function toOperation(row: OperationRow): CashOperation {
  const category =
    row.category_id === null
      ? null
      : {
          id: idOf(row.category_id),
          nameRu: row.name_ru!,
          nameUz: row.name_uz!,
          parent: row.parent_id === null ? null : { id: idOf(row.parent_id), nameRu: row.parent_name_ru!, nameUz: row.parent_name_uz! },
        };
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    docDate: row.doc_date,
    currency: row.currency,
    amountMinor: row.amount_minor,
    usdMinor: row.usd_minor,
    expenseId: row.expense_id,
    scope: category === null ? null : row.trip_id !== null ? "trip" : row.truck_id === null ? "company" : "truck",
    category,
    truck: row.truck_id === null ? null : { id: idOf(row.truck_id), plate: row.plate! },
    trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
    loadId: row.load_id,
    paymentId: row.payment_id,
    client: row.client_id === null ? null : { id: idOf(row.client_id), name: row.client_name! },
    advanceId: row.advance_id,
    driver: row.driver_id === null ? null : { id: idOf(row.driver_id), name: row.driver_name! },
    note: row.note,
    createdBy: row.created_by_name,
    createdAt: row.created_at.toISOString(),
    hiddenAt: row.hidden_at?.toISOString() ?? null,
    hiddenBy: row.hidden_by_name,
    replacedBy: row.replaced_by_document_id,
    reverses: row.reverses_document_id === null ? null : { id: row.reverses_document_id, kind: row.reverses_kind! },
  };
}

type Queryable = pg.Pool | pg.PoolClient;

/** The documents of the cash desk, and the expenses paid from wallets, among those named, in the order of writing. */
export async function operationsById(db: Queryable, companyId: string, ids: readonly string[]): Promise<CashOperation[]> {
  if (ids.length === 0) return [];
  const result = await db.query<OperationRow>(`${OPERATIONS_SQL} AND d.id = ANY($3::uuid[]) ORDER BY d.seq`, [companyId, [...OPERATION_KINDS], [...ids]]);
  return result.rows.map(toOperation);
}

/** What the database refuses on its own, should a request get past the checks of the code (two requests at once). */
const CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  ...ADVANCE_CONSTRAINTS,
  ...EXPENSE_CONSTRAINTS,
};

export type CashRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string; proofs: Proofs };

/** The cash desk of the signed-in member's company. Every query here is bound to that company and to no other. */
export async function registerCash(app: FastifyInstance, options: CashRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireCashier = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !CASH_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const cashiers = { onRequest: [app.authenticate, requireCashier] };
  // An office member with a desk records too, through his desk (desks.ts); correcting and cancelling stays with the cashiers.
  const recorders = deskHolders(app, pool);

  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });

  /**
   * Runs a change to the cash desk as the signed-in member, in one transaction whose history names them. A refusal
   * (of the journal, of this file, of a named constraint of the database) becomes the answer `{"error": code}` and
   * nothing of the change is kept.
   */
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

  const operationOf = async (client: pg.PoolClient, companyId: string, id: string): Promise<CashOperation> => {
    const [operation] = await operationsById(client, companyId, [id]);
    // The id is used by a document that is not one of the cash desk.
    if (!operation) throw conflict("id_conflict");
    return operation;
  };

  /**
   * A category an expense of the cash desk may go to: of this company, in use (and its category too, when it is a
   * subcategory), a leaf, one the owner may pick, tied to what the expense is tied to. Never the salary. With
   * `wallet`, the category an expense a driver paid is moved to by the admin: the same, except that who
   * may pick it in a form of his own is not asked (the driver had no right entry to pick, and the one who corrects
   * knows where the expense belongs).
   */
  const requireCategory = async (client: pg.PoolClient, companyId: string, categoryId: number, scope: Scope, wallet = false): Promise<void> => {
    const found = await client.query<{
      is_active: boolean;
      allow_owner: boolean;
      scope_trip: boolean;
      scope_truck: boolean;
      scope_company: boolean;
      system_code: string | null;
      parent_active: boolean | null;
      has_subcategories: boolean;
    }>(
      `SELECT c.is_active, c.allow_owner, c.scope_trip, c.scope_truck, c.scope_company, c.system_code, p.is_active AS parent_active,
              EXISTS (SELECT 1 FROM expense_categories s WHERE s.company_id = c.company_id AND s.parent_id = c.id AND s.is_active) AS has_subcategories
         FROM expense_categories c
         LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
        WHERE c.company_id = $1 AND c.id = $2
          FOR SHARE OF c`,
      [companyId, categoryId],
    );
    const category = found.rows[0];
    // A category of another company is, from here, no category at all.
    if (!category) throw notFound();
    if (!category.is_active || category.parent_active === false) throw conflict("inactive");
    const tied = scope === "trip" ? category.scope_trip : scope === "truck" ? category.scope_truck : category.scope_company;
    if (category.system_code === "salary" || category.system_code === "expired_coupons" || (!wallet && !category.allow_owner) || category.has_subcategories || !tied) throw conflict("category_not_allowed");
  };

  /** What an expense is tied to, as its body says it. */
  type Place = { scope: Scope; tripId: number | null; truckId: number | null; loadId: string | null };

  /**
   * What the body ties the expense to: a trip names its trip and no truck (the truck is the trip's own), a truck
   * names its truck and no trip, the company names neither. A load stands only on an expense of a trip.
   */
  const placeOf = (body: ExpenseBody): Place => {
    const [tripId, truckId, loadId] = [body.tripId ?? null, body.truckId ?? null, body.loadId ?? null];
    if ((body.scope === "trip") !== (tripId !== null) || (body.scope === "truck") !== (truckId !== null)) throw badRequest();
    if (loadId !== null && body.scope !== "trip") throw badRequest();
    return { scope: body.scope, tripId, truckId, loadId };
  };

  /** Whether the form of the category asks for a load (a dispatcher's commission). A category of another company is none. */
  const hasLoadField = async (client: pg.PoolClient, companyId: string, categoryId: number): Promise<boolean> => {
    const found = await client.query<{ has_load_field: boolean }>("SELECT has_load_field FROM expense_categories WHERE company_id = $1 AND id = $2", [companyId, categoryId]);
    if (!found.rows[0]) throw notFound();
    return found.rows[0].has_load_field;
  };

  /**
   * The load of an expense as its category wants it: an expense of a trip in a category with the load field names a
   * load of that trip that stands; any other expense names none.
   */
  const requireLoad = async (client: pg.PoolClient, companyId: string, body: ExpenseBody, place: Place): Promise<void> => {
    const wanted = place.scope === "trip" && (await hasLoadField(client, companyId, body.categoryId));
    if (wanted !== (place.loadId !== null)) throw badRequest();
    if (place.loadId !== null) await requireLiveLoad(client, companyId, place.tripId!, place.loadId);
  };

  /**
   * The truck of the expense line: the one the body names, or the truck of its trip. `role`: the trip must take
   * expenses from that member now; without it the trip only has to be there (a request sent a second time is
   * answered whatever became of the trip).
   */
  const truckOf = async (client: pg.PoolClient, companyId: string, place: Place, role: Role | null): Promise<string | number | null> => {
    if (place.tripId === null) return place.truckId;
    const trip = role !== null ? await requireWritableTrip(client, companyId, place.tripId, role) : await findTrip(client, companyId, place.tripId);
    if (!trip) throw notFound();
    return trip.truckId;
  };

  /**
   * Dr expense (the category; the truck when it is tied to one; the trip and the load when it is of a trip) / Cr cash.
   * With `driverId`, an expense paid from that driver's wallet: the expense line names him, and the credit is his wallet.
   */
  const expenseLines = (body: ExpenseBody, place: Place, truckId: string | number | null, driverId: string | null = null): LineInput[] =>
    driverId !== null
      ? walletExpenseLines({ ...body, driverId }, { tripId: place.tripId, truckId, loadId: place.loadId })
      : [
          { account: "expense", currency: body.currency, amountMinor: BigInt(body.amountMinor), categoryId: body.categoryId, tripId: place.tripId, truckId, loadId: place.loadId },
          { account: "cash", currency: body.currency, amountMinor: -BigInt(body.amountMinor) },
        ];

  // The balance: every currency the company works with, and any other that has ever moved through the desk.
  app.get("/api/cash", cashiers, async (request) => {
    const companyId = request.auth!.company.id;
    const currencies = await pool.query<{ code: string; is_active: boolean }>(
      "SELECT currency_code AS code, is_active FROM company_currencies WHERE company_id = $1 ORDER BY (currency_code = 'USD') DESC, currency_code",
      [companyId],
    );
    const totals = new Map((await cashBalances(pool, companyId)).map((total) => [total.currency, total]));
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    let totalUsdMinor = 0n;
    const balances = currencies.rows
      .filter((currency) => currency.is_active || totals.has(currency.code))
      .map((currency) => {
        const total = totals.get(currency.code);
        totalUsdMinor += total?.usdMinor ?? 0n;
        return {
          currency: currency.code,
          amountMinor: (total?.amountMinor ?? 0n).toString(),
          // What the journal carries the balance at, not the balance at today's rate: the two meet at a revaluation.
          usdMinor: (total?.usdMinor ?? 0n).toString(),
          // The desk may go below zero: an expense is recorded before where the money came from. It is shown, not refused.
          negative: (total?.amountMinor ?? 0n) < 0n,
          hasMovements: total !== undefined,
        };
      });
    return {
      // What the forms need: the last day a document may carry, and the day through which the periods are closed.
      today: businessDay(now(), timeZone),
      closedThrough: settings.rows[0]?.closed_through ?? null,
      balances,
      totalUsdMinor: totalUsdMinor.toString(),
    };
  });

  app.get<{ Querystring: OperationsQuery }>("/api/cash/operations", { ...cashiers, schema: { querystring: OPERATIONS_QUERY } }, async (request, reply) => {
    const { from, to, before } = request.query;
    const limit = request.query.limit === undefined ? PAGE_SIZE : Number(request.query.limit);
    const beforeDay = before?.slice(0, 10);
    if ([from, to, beforeDay].some((day) => day !== undefined && !isDay(day)) || limit > PAGE_MAX) return reply.code(400).send({ error: "bad_request" });

    const params: unknown[] = [request.auth!.company.id, [...CASH_LISTED_KINDS]];
    const bind = (value: unknown): string => `$${params.push(value)}`;
    let where = "";
    // Cancelled and corrected documents, and the reversals that cancelled them, only when asked for.
    if (request.query.hidden !== "1") where += " AND d.hidden_at IS NULL AND d.kind <> 'reversal'";
    if (from !== undefined) where += ` AND d.doc_date >= ${bind(from)}::date`;
    if (to !== undefined) where += ` AND d.doc_date <= ${bind(to)}::date`;
    if (before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(beforeDay)}::date, ${bind(before.slice(11))}::bigint)`;
    const { desk } = request.query;
    const mark = "FROM desk_documents m WHERE m.document_id = d.id";
    if (desk === "main") where += ` AND NOT EXISTS (SELECT 1 ${mark})`;
    else if (desk !== undefined) where += ` AND EXISTS (SELECT 1 ${mark} AND m.cash_desk_id = ${bind(desk)}::bigint)`;
    // One more than the page: whether there is a page after it.
    const result = await pool.query<OperationRow>(`${OPERATIONS_SQL}${where} ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`, params);
    const rows = result.rows.slice(0, limit);
    const desks = await pool.query<{ document_id: string; id: string; name: string }>(
      "SELECT m.document_id, k.id, k.name FROM desk_documents m JOIN cash_desks k ON k.company_id = m.company_id AND k.id = m.cash_desk_id WHERE m.company_id = $1 AND m.document_id = ANY($2::uuid[])",
      [request.auth!.company.id, rows.map((row) => row.id)],
    );
    const through = new Map(desks.rows.map((row) => [row.document_id, { id: idOf(row.id), name: row.name }]));
    // Whose desk each went through: null is the owner's.
    const page = rows.map((row) => ({ ...toOperation(row), desk: through.get(row.id) ?? null }));
    const last = page.at(-1);
    return { operations: page, nextBefore: result.rows.length > limit && last ? `${last.docDate}:${last.seq}` : null };
  });

  /** The opening balance and a contribution bring money in from the owner's capital; a withdrawal takes it back. */
  const money = (path: string, kind: Exclude<CashKind, "cash_expense">, direction: "in" | "out") =>
    app.post<{ Body: MoneyBody & { note?: string } }>(path, { ...cashiers, schema: { body: kind === "opening_balance" ? MONEY_BODY : NOTED_BODY } }, async (request, reply) => {
      const { id, docDate, currency } = request.body;
      const companyId = request.auth!.company.id;
      const amount = BigInt(request.body.amountMinor);
      const cash: LineInput = { account: "cash", currency, amountMinor: direction === "in" ? amount : -amount };
      const equity: LineInput = { account: "owner_equity", currency, amountMinor: direction === "in" ? -amount : amount };
      const result = await act(request, reply, async (client) => {
        // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
        if (!(await documentExists(client, id))) await requireCurrency(client, companyId, currency);
        // The debit first.
        const posted = await postDocument(client, { ...acting(request), id, kind, docDate, note: noteOf(request.body.note, false), lines: direction === "in" ? [cash, equity] : [equity, cash] });
        return { created: posted.created, operation: await operationOf(client, companyId, id) };
      });
      if (reply.sent || !result) return reply;
      return reply.code(result.created ? 201 : 200).send({ operation: result.operation });
    });

  money("/api/cash/opening", "opening_balance", "in");
  money("/api/cash/contributions", "owner_contribution", "in");
  money("/api/cash/withdrawals", "owner_withdrawal", "out");

  // The sale of diesel (docs/spec.md, section 17): the owner drained what was left in the tanks and sold it. The money
  // comes into the desk as income of the trip the truck came back from: the trip named, or the latest trip of the
  // truck that has left (409 `truck_no_trip` when it has none; 409 `wrong_status` for a trip that has not left yet; 404 for
  // a trip of another truck). Never corrected: a wrong sale is cancelled from the list and recorded anew.
  app.post<{ Body: DieselBody }>("/api/diesel-sales", { ...cashiers, schema: { body: DIESEL_BODY } }, async (request, reply) => {
    const body = request.body;
    const companyId = request.auth!.company.id;
    const result = await act(request, reply, async (client) => {
      if (await documentExists(client, body.id)) {
        // The same request again: only if it is this very sale.
        const same = await client.query("SELECT 1 FROM diesel_sales WHERE company_id = $1 AND id = $2 AND document_id = $3", [companyId, body.saleId, body.id]);
        if (same.rowCount !== 1) throw conflict("id_conflict");
        return { created: false, operation: await operationOf(client, companyId, body.id) };
      }
      await requireCurrency(client, companyId, body.currency);
      const truck = await client.query("SELECT 1 FROM trucks WHERE company_id = $1 AND id = $2", [companyId, body.truckId]);
      if (truck.rowCount !== 1) throw notFound();
      const trip = await client.query<{ id: string; status: string }>(
        body.tripId === undefined || body.tripId === null
          ? "SELECT id, status FROM trips WHERE company_id = $1 AND truck_id = $2 AND status <> 'created' ORDER BY number DESC LIMIT 1 FOR SHARE"
          : "SELECT id, status FROM trips WHERE company_id = $1 AND truck_id = $2 AND id = $3 FOR SHARE",
        body.tripId === undefined || body.tripId === null ? [companyId, body.truckId] : [companyId, body.truckId, body.tripId],
      );
      if (!trip.rows[0]) throw body.tripId === undefined || body.tripId === null ? conflict("truck_no_trip") : notFound();
      if (trip.rows[0].status === "created") throw conflict("wrong_status");
      const tripId = trip.rows[0].id;
      const amount = BigInt(body.amountMinor);
      const posted = await postDocument(client, {
        ...acting(request),
        id: body.id,
        kind: "diesel_sale",
        docDate: body.docDate,
        tripId,
        truckId: body.truckId,
        lines: [
          { account: "cash", currency: body.currency, amountMinor: amount },
          { account: "income", currency: body.currency, amountMinor: -amount, tripId, truckId: body.truckId },
        ],
      });
      const inserted = await client.query(
        `INSERT INTO diesel_sales (id, company_id, document_id, trip_id, truck_id, liters_milli, amount_minor, currency_code, created_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT DO NOTHING`,
        [body.saleId, companyId, body.id, tripId, body.truckId, body.litersMilli, body.amountMinor, body.currency, posted.document.createdAt, request.auth!.user.id],
      );
      if (inserted.rowCount !== 1) throw conflict("id_conflict");
      return { created: true, operation: await operationOf(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ operation: result.operation });
  });

  app.post<{ Body: ExpenseCreateBody }>("/api/cash/expenses", { ...recorders, schema: { body: EXPENSE_CREATE_BODY } }, async (request, reply) => {
    const body = request.body;
    const companyId = request.auth!.company.id;
    const result = await act(request, reply, async (client) => {
      const place = placeOf(body);
      // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
      const fresh = !(await documentExists(client, body.id));
      const truckId = await truckOf(client, companyId, place, fresh ? request.auth!.role : null);
      if (fresh) {
        await requireCurrency(client, companyId, body.currency);
        await requireCategory(client, companyId, body.categoryId, body.scope);
        if (place.scope === "truck") await requireActive(client, "trucks", companyId, place.truckId!);
        await requireLoad(client, companyId, body, place);
      }
      const posted = await postDocument(client, {
        ...acting(request),
        id: body.id,
        kind: "cash_expense",
        docDate: body.docDate,
        tripId: place.tripId,
        truckId,
        lines: expenseLines(body, place, truckId),
      });
      if (posted.created) {
        // The form: its own id, and the pointer at its current document. Nothing asks the owner for a proof.
        const inserted = await client.query(
          `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, trip_id, truck_id, load_id, amount_minor, currency_code, created_at, created_by)
           VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT DO NOTHING`,
          [body.expenseId, companyId, body.id, body.categoryId, body.scope, place.tripId, truckId, place.loadId, body.amountMinor, body.currency, posted.document.createdAt, request.auth!.user.id],
        );
        // The id of the expense is taken, by another expense: the document just written is not kept either.
        if (inserted.rowCount !== 1) throw conflict("id_conflict");
        const note = noteOf(body.note, false);
        if (note !== null) await client.query("UPDATE expenses SET note = $3 WHERE company_id = $1 AND id = $2", [companyId, body.expenseId, note]);
      } else {
        // The document was there: the request is the same one again only if it is a version of this very expense.
        const expense = await client.query<{ document_id: string }>("SELECT document_id FROM expenses WHERE company_id = $1 AND id = $2", [companyId, body.expenseId]);
        if (!expense.rows[0] || !(await documentVersions(client, companyId, expense.rows[0].document_id)).includes(body.id)) throw conflict("id_conflict");
      }
      return { created: posted.created, operation: await operationOf(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ operation: result.operation });
  });

  // The correction: the old document is reversed, a new one is written, the expense is changed and pointed at it. An
  // expense of the desk and an expense a driver paid from his wallet are both corrected here; whose money it was is
  // not for a correction to change.
  app.put<{ Params: { expenseId: string }; Body: ExpenseEditBody }>(
    "/api/cash/expenses/:expenseId",
    { ...cashiers, schema: { params: EXPENSE_PARAMS, body: EXPENSE_EDIT_BODY } },
    async (request, reply) => {
      const body = request.body;
      const companyId = request.auth!.company.id;
      const role = request.auth!.role;
      const operation = await act(request, reply, async (client) => {
        const place = placeOf(body);
        const fuel = fuelOfBody(body);
        // Locked first: two corrections of one expense go one after the other.
        const found = await client.query<{
          document_id: string;
          category_id: string;
          paid_from: "cash" | "wallet";
          driver_id: string | null;
          scope: string;
          trip_id: string | null;
          truck_id: string | null;
          load_id: string | null;
          currency_code: string;
          proof_status: "not_required" | "waiting" | "received";
        }>("SELECT document_id, category_id, paid_from, driver_id, scope, trip_id, truck_id, load_id, currency_code, proof_status FROM expenses WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, request.params.expenseId]);
        const expense = found.rows[0];
        if (!expense) throw notFound();
        const wallet = expense.paid_from === "wallet";
        // What a driver entered is his to correct while his trip is on the road, and the admin's after that: never the owner's.
        if (wallet) requireWalletEditor(role);
        // Litres and an odometer are said of what a driver bought on the road: an expense of the desk has none.
        if (!wallet && fuel !== null) throw badRequest();
        // A commission moved from one load to another touches both: the new one is locked as a load that stands, the
        // old one by the lines of the reversal. Everything else that holds one load and waits for another (the
        // allocation of payments: allocations.ts) has locked the client of the loads first, and so does this: without
        // it the two wait for each other, and the database ends the deadlock by failing one of the requests.
        if (expense.load_id !== null && place.loadId !== null && place.loadId !== expense.load_id) {
          const owners = await client.query<{ client_id: string }>("SELECT client_id FROM loads WHERE company_id = $1 AND id = ANY($2::uuid[])", [companyId, [expense.load_id, place.loadId]]);
          await lockClients(
            client,
            companyId,
            owners.rows.map((row) => row.client_id),
          );
        }
        /**
         * A trip the correction changes the figures of. An expense of the desk: the trip must take it from this
         * member (open, or the member is the admin). An expense a driver paid (the admin corrects it, whatever has
         * become of the trip): the trip is one of that driver.
         */
        const tripOf = async (tripId: number | string) => {
          if (!wallet) return requireWritableTrip(client, companyId, tripId, role);
          const trip = await requireWalletTrip(client, companyId, tripId);
          if (trip.driverId !== expense.driver_id) throw conflict("trip_mismatch");
          return trip;
        };

        let documentId = expense.document_id;
        const again = documentId === body.id;
        const sameCategory = String(body.categoryId) === expense.category_id;
        let truckId: string | number | null;
        if (again) {
          // The expense points at this document already: the same correction, asked for again. It is compared with
          // what it wrote, through the document it replaced.
          const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, body.id]);
          if (!previous.rows[0]) throw conflict("id_conflict");
          documentId = previous.rows[0].id;
          truckId = await truckOf(client, companyId, place, null);
        } else {
          // A correction changes the figures of the trip the expense was on and of the trip it goes to: both must take it.
          const sameTrip = String(place.tripId) === String(expense.trip_id);
          if (expense.trip_id !== null && !sameTrip) await tripOf(expense.trip_id);
          truckId = place.tripId === null ? place.truckId : (await tripOf(place.tripId)).truckId;
          // What the correction changes must be allowed now; what it leaves as it was is not asked again, so an old
          // expense whose category or truck has been switched off since can still have its amount corrected.
          if (body.currency !== expense.currency_code) await requireCurrency(client, companyId, body.currency);
          if (!sameCategory || body.scope !== expense.scope) await requireCategory(client, companyId, body.categoryId, body.scope, wallet);
          if (place.scope === "truck" && String(place.truckId) !== expense.truck_id) await requireActive(client, "trucks", companyId, place.truckId!);
          if (!sameCategory || !sameTrip || place.loadId !== expense.load_id) await requireLoad(client, companyId, body, place);
        }
        // What the category of a wallet expense says of its form: the fuel fields are given, or the expense has them
        // already (they hang on the expense, and stay with it whatever category it goes through).
        const rule = wallet ? await categoryRule(client, companyId, body.categoryId) : null;
        if (wallet && !again) {
          if (!rule) throw notFound();
          if (!rule.hasFuelFields && fuel !== null) throw badRequest();
          // No litres were ever said of this expense: the one who moves it to a fuel category says them.
          if (rule.hasFuelFields && fuel === null && (await storedFuel(client, companyId, request.params.expenseId)) === null) throw conflict("fuel_required");
        }
        const replaced = await replaceDocument(client, {
          ...acting(request),
          documentId,
          document: { id: body.id, docDate: body.docDate, tripId: place.tripId, truckId, lines: expenseLines(body, place, truckId, expense.driver_id) },
        });
        if (replaced.created) {
          // The form keeps its id: files and fuel details hang on it, not on the document. A proof that is awaited
          // follows the category: an expense moved to one that asks for none waits for none.
          const proofStatus = wallet && !sameCategory ? proofAfterMove(expense.proof_status, rule!.proof) : expense.proof_status;
          await client.query(
            `UPDATE expenses SET document_id = $3, category_id = $4, scope = $5, trip_id = $6, truck_id = $7, load_id = $8, amount_minor = $9, currency_code = $10, proof_status = $11,
                    bot_prompt_message_id = ${PROMPT_AFTER_MOVE}
              WHERE company_id = $1 AND id = $2`,
            [companyId, request.params.expenseId, body.id, body.categoryId, body.scope, place.tripId, truckId, place.loadId, body.amountMinor, body.currency, proofStatus],
          );
          if (body.note !== undefined) await client.query("UPDATE expenses SET note = $3 WHERE company_id = $1 AND id = $2", [companyId, request.params.expenseId, noteOf(body.note, false)]);
          if (fuel !== null) await saveFuel(client, acting(request), request.params.expenseId, fuel);
        }
        return operationOf(client, companyId, body.id);
      });
      if (reply.sent) return reply;
      // A wallet expense the correction left waiting for a proof (it was moved to a category that asks for one): the
      // bot tells its driver, after the transaction.
      await options.proofs.prompt(companyId, request.params.expenseId);
      return { operation };
    },
  );

  // Cancellation without a replacement. The form of an expense stays pointing at the hidden document: that is how it is known as cancelled.
  app.post<{ Params: { id: string } }>("/api/cash/documents/:id/cancel", { ...cashiers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const operation = await act(request, reply, async (client) => {
      // Only a document of the cash desk, or an expense paid from a wallet, is cancelled here; a reversal is none.
      const [found] = await operationsById(client, companyId, [id]);
      if (!found || found.kind === "reversal") throw notFound();
      // Coupons that were bought stay bought: drivers may have used them.
      if (found.kind === "coupon_purchase") throw conflict("not_reversible");
      // The diesel of the tank and the payment of a debt for it are taken back with what they are about.
      if (found.kind === "tank_arrival" || found.kind === "supplier_payment") {
        await cancelTankDocument(client, acting(request), request.auth!.role, id);
        return operationOf(client, companyId, id);
      }
      // A paper of a truck is taken back with the parts of it that were a cost already, and with its day.
      if (found.kind === "truck_paper") {
        await cancelPaper(client, acting(request), id);
        return operationOf(client, companyId, id);
      }
      if (found.kind === "driver_expense") {
        // An expense a driver paid is cancelled by the admin alone, whatever has become of its trip; the owner reads it.
        requireWalletEditor(request.auth!.role);
        // The row of the expense first, as every request about it takes it. (An earlier version of a corrected
        // expense is no expense's document any more: the journal says that it is hidden already.)
        if (found.expenseId !== null) await client.query("SELECT 1 FROM expenses WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, found.expenseId]);
        if (found.trip !== null && found.hiddenAt === null) await requireWalletTrip(client, companyId, found.trip.id);
        await reverseDocument(client, { ...acting(request), documentId: id });
        if (found.expenseId !== null && found.hiddenAt === null) await releasePaidRequest(client, companyId, found.expenseId);
        return operationOf(client, companyId, id);
      }
      // An expense of a trip changes the figures of the trip: the owner cancels it while the trip is open, the admin always.
      // (Not a sale of diesel: the owner sells after the trip is back, and cancels his own wrong entry.)
      if (found.trip !== null && found.hiddenAt === null && found.kind !== "diesel_sale") await requireWritableTrip(client, companyId, found.trip.id, request.auth!.role);
      // A payment of a client is cancelled as its own route cancels it: the loads it had closed are freed for the
      // other payments of the client. (An earlier version of a corrected payment is no payment's document any more:
      // the journal says that it is hidden already. So does the cancellation, when a correction replaces this very
      // document while the request waits for the client: the document that replaced it is not cancelled in its place.)
      if (found.paymentId !== null) await cancelPayment(client, acting(request), found.paymentId, id);
      // The issue of an advance is cancelled as its own route cancels it: only while the driver has not confirmed
      // it (409 `confirmed` otherwise), and only if the advance still points at this very document.
      else if (found.advanceId !== null) await cancelAdvance(client, acting(request), request.auth!.role, found.advanceId, id);
      else {
        // An opening balance is cancelled only until the first operation with the desk in its currency (opening.ts).
        if (found.kind === "opening_balance" && found.hiddenAt === null) await requireOpeningCashFree(client, companyId, found.currency);
        await reverseDocument(client, { ...acting(request), documentId: id });
        // What the desk paid to an intermediary is owed to him again.
        if (found.expenseId !== null && found.hiddenAt === null) await releasePaidRequest(client, companyId, found.expenseId);
      }
      return operationOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { operation };
  });

  // The versions of a document, oldest first: each says who wrote it and when, and who hid it and when.
  app.get<{ Params: { id: string } }>("/api/cash/documents/:id/history", { ...cashiers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const versions = await operationsById(pool, companyId, await documentVersions(pool, companyId, request.params.id));
    // A reversal is not a version of anything: it has no history of its own.
    if (!versions.some((version) => version.id === request.params.id && version.kind !== "reversal")) return reply.code(404).send({ error: "not_found" });
    return { versions };
  });
}
