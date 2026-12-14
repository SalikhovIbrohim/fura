import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { deskHolders } from "./desk-access.js";
import type { Role } from "./accounts.js";
import { ALLOCATION_CONSTRAINTS, allocate, allocatedOf, lockClients, releasePayment, setAllocations } from "./allocations.js";
import { businessDay, isDay } from "./days.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireActive, requireCurrency } from "./forms.js";
import { accountTotals, accountTotalsBy, correctionDays, documentVersions, getDocument, postDocument, replaceDocument, reverseDocument, usdMinorOf, type Acting, type LineInput } from "./journal.js";
import { NoRateError, rateOn } from "./rates.js";
import { ID, ID_PARAMS, Refusal, badRequest, change, idOf, notFound } from "./reference.js";

/**
 * Payments of clients and their debts. The owner records what a client paid: all of a debt or a part of it, for one
 * load or for several, ahead of any load (a prepayment), in the currency of the debt or in another. Each payment is a
 * document of the journal (Dr cash / Cr the debt of the client); the debt of a client is a sum over the journal and
 * is kept nowhere. Which load a payment closed is kept by the allocations (allocations.ts), and from them come the
 * age of a debt and what is overdue. See docs/spec.md, sections 4 and 5, and docs/data-model.md, 3.2, 5.5 and 6.
 *
 * A payment in another currency than the debt says both sides: what came into the cash desk and how much of the debt
 * it closed. The difference between the two, valued at the reference rates of the day, is the company's exchange
 * difference. Before a payment of a debt that is not in dollars is written, the debt of that client in that currency
 * is revalued at the rate of the day (a document of kind "revaluation", its id derived from the id of the payment's
 * document), so the payment takes off the debt what the debt is worth that day. A payment dated before a revaluation
 * of the same debt (recorded late, or moved to an earlier day) is followed by one more: that later revaluation is
 * counted again, on its own day, from the balance the payment has changed (`revalueAfter`).
 *
 * The owner and the admin read and write; a driver and the office get 403. Amounts travel as decimal strings of
 * minor units. The ids of payments and of their documents are UUIDs the client makes: sent twice, recorded once.
 *
 * WHAT THE OTHER FILES USE
 *
 *   cancelPayment(client, acting, paymentId, documentId?): cancels a payment that stands (its document is reversed,
 *     its allocations stop counting, what they freed is allocated anew). The cash desk cancels a payment through it,
 *     and names the document its list showed: a payment that has been pointed at another one since is not cancelled.
 *   revaluationId(documentId): the id of the revaluation that goes before the payment document of that id.
 */

const PAYMENT_ROLES: readonly Role[] = ["admin", "owner"];

/** The most loads one manual allocation names. */
export const ALLOCATIONS_MAX = 500;

const PAYMENT_PROPERTIES = {
  documentId: UUID,
  clientId: ID,
  incomeTypeId: ID,
  docDate: DAY,
  receivedCurrency: CURRENCY,
  receivedAmountMinor: AMOUNT,
  settledCurrency: CURRENCY,
  settledAmountMinor: AMOUNT,
} as const;
const PAYMENT_REQUIRED = ["documentId", "clientId", "incomeTypeId", "docDate", "receivedCurrency", "receivedAmountMinor"];
const PAYMENT_CREATE_BODY = { type: "object", required: ["id", ...PAYMENT_REQUIRED], additionalProperties: false, properties: { id: UUID, ...PAYMENT_PROPERTIES } } as const;
const PAYMENT_EDIT_BODY = { type: "object", required: PAYMENT_REQUIRED, additionalProperties: false, properties: PAYMENT_PROPERTIES } as const;
const PAYMENT_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const ALLOCATIONS_BODY = {
  type: "object",
  required: ["allocations"],
  additionalProperties: false,
  properties: {
    allocations: {
      type: "array",
      maxItems: ALLOCATIONS_MAX,
      items: { type: "object", required: ["loadId", "amountMinor"], additionalProperties: false, properties: { loadId: UUID, amountMinor: AMOUNT } },
    },
  },
} as const;
const DEBTS_QUERY = { type: "object", additionalProperties: false, properties: { currency: CURRENCY, overdue: { type: "string", enum: ["0", "1"] } } } as const;
const PAYMENT_QUERY = { type: "object", additionalProperties: false, properties: { paid: { type: "string", enum: ["0", "1"] } } } as const;

type PaymentBody = {
  documentId: string;
  clientId: number;
  incomeTypeId: number;
  docDate: string;
  receivedCurrency: string;
  receivedAmountMinor: string;
  settledCurrency?: string;
  settledAmountMinor?: string;
};
type PaymentCreateBody = PaymentBody & { id: string };
type AllocationsBody = { allocations: Array<{ loadId: string; amountMinor: string }> };

/** A payment as a request says it, with the settled side filled in. */
type Asked = Required<PaymentBody>;

type Named = { id: number; nameRu: string; nameUz: string };

/**
 * A payment as the API shows it. `documentId` is its current document and `docDate` the day of that document.
 * `usdMinor` is what came into the cash desk in US cents (at the reference rate of the document); `fxUsdMinor` the
 * exchange difference of a payment in another currency than the debt (a loss above zero, a gain below; "0" when
 * there is none). `allocations` are those that count: `allocatedMinor` is their sum and `unallocatedMinor` what is
 * left of the settled amount, the prepayment. `hiddenAt` is filled on a cancelled payment, of which nothing counts.
 */
export type Payment = {
  id: string;
  documentId: string;
  docDate: string;
  client: { id: number; name: string };
  incomeType: Named;
  receivedCurrency: string;
  receivedAmountMinor: string;
  settledCurrency: string;
  settledAmountMinor: string;
  usdMinor: string;
  fxUsdMinor: string;
  allocatedMinor: string;
  unallocatedMinor: string;
  allocations: Array<{ loadId: string; amountMinor: string }>;
  hiddenAt: string | null;
};

/**
 * A load as the pages of debts show it: of a trip (with the number people know the trip by and its route) or a debt
 * of the day the books began (kind "opening": no trip, no route). `paidMinor` is what the payments that stand have
 * closed of it, `remainderMinor` what is left, `days` how long the client has owed it (from the day of the load),
 * `overdue` whether that is longer than the company allows and something is still unpaid.
 */
export type DebtLoad = {
  id: string;
  kind: "trip" | "opening";
  trip: { id: number; number: number } | null;
  fromCity: Named | null;
  toCity: Named | null;
  loadDate: string;
  currency: string;
  amountMinor: string;
  paidMinor: string;
  remainderMinor: string;
  days: number;
  overdue: boolean;
};

/**
 * What a client owes in one currency. `accruedMinor` is the sum of the loads that stand, `paidMinor` of what the
 * payments that stand settled; `balanceMinor` is the debt out of the journal (above zero the client owes, below zero
 * the client has paid ahead) and `usdMinor` what the journal carries it at in US cents. `unallocatedMinor` is what
 * of the payments closed no load yet: the prepayment.
 */
export type DebtFigures = { currency: string; accruedMinor: string; paidMinor: string; balanceMinor: string; usdMinor: string; unallocatedMinor: string };

/** A line of the list of debts: a client and a currency, with the loads that are not paid in full and the age of the oldest. */
export type Debt = DebtFigures & {
  client: { id: number; name: string };
  unpaidLoads: number;
  oldestUnpaidDate: string | null;
  oldestDays: number | null;
  overdue: boolean;
};

type Queryable = pg.Pool | pg.PoolClient;

type PaymentRow = {
  id: string;
  document_id: string;
  doc_date: string;
  hidden_at: Date | null;
  client_id: string;
  client_name: string;
  income_type_id: string;
  name_ru: string;
  name_uz: string;
  received_currency: string;
  received_amount_minor: string;
  settled_currency: string;
  settled_amount_minor: string;
  usd_minor: string;
  fx_usd_minor: string;
  allocated_minor: string;
  allocations: Array<{ loadId: string; amountMinor: string }>;
};

/** The payments of a company ($1) with what their current document says and the allocations that count. */
const PAYMENTS_SQL = `
  SELECT p.id, p.document_id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.hidden_at,
         p.client_id, c.name AS client_name, p.income_type_id, t.name_ru, t.name_uz,
         p.received_currency, p.received_amount_minor::text AS received_amount_minor, p.settled_currency, p.settled_amount_minor::text AS settled_amount_minor,
         (SELECT COALESCE(sum(e.usd_minor), 0)::text FROM entry_lines e WHERE e.document_id = p.document_id AND e.account = 'cash') AS usd_minor,
         (SELECT COALESCE(sum(e.usd_minor), 0)::text FROM entry_lines e WHERE e.document_id = p.document_id AND e.account = 'fx_difference') AS fx_usd_minor,
         a.allocated_minor::text AS allocated_minor, a.allocations
    FROM payments p
    JOIN documents d ON d.company_id = p.company_id AND d.id = p.document_id
    JOIN clients c ON c.company_id = p.company_id AND c.id = p.client_id
    JOIN income_types t ON t.company_id = p.company_id AND t.id = p.income_type_id
    CROSS JOIN LATERAL (
           SELECT COALESCE(sum(x.amount_minor), 0) AS allocated_minor,
                  COALESCE(jsonb_agg(jsonb_build_object('loadId', x.load_id, 'amountMinor', x.amount_minor::text) ORDER BY x.load_id), '[]'::jsonb) AS allocations
             FROM live_payment_allocations x
            WHERE x.company_id = p.company_id AND x.payment_id = p.id
         ) a
   WHERE p.company_id = $1`;

const toPayment = (row: PaymentRow): Payment => ({
  id: row.id,
  documentId: row.document_id,
  docDate: row.doc_date,
  client: { id: idOf(row.client_id), name: row.client_name },
  incomeType: { id: idOf(row.income_type_id), nameRu: row.name_ru, nameUz: row.name_uz },
  receivedCurrency: row.received_currency,
  receivedAmountMinor: row.received_amount_minor,
  settledCurrency: row.settled_currency,
  settledAmountMinor: row.settled_amount_minor,
  usdMinor: row.usd_minor,
  fxUsdMinor: row.fx_usd_minor,
  allocatedMinor: row.allocated_minor,
  // Nothing of a cancelled payment counts, and nothing of it is left to allocate.
  unallocatedMinor: row.hidden_at === null ? (BigInt(row.settled_amount_minor) - BigInt(row.allocated_minor)).toString() : "0",
  allocations: row.allocations,
  hiddenAt: row.hidden_at?.toISOString() ?? null,
});

async function paymentOf(db: Queryable, companyId: string, id: string): Promise<Payment> {
  const found = await db.query<PaymentRow>(`${PAYMENTS_SQL} AND p.id = $2`, [companyId, id]);
  // The id is used by something that is not a payment of this company.
  if (!found.rows[0]) throw conflict("id_conflict");
  return toPayment(found.rows[0]);
}

type DebtLoadRow = {
  id: string;
  kind: "trip" | "opening";
  trip_id: string | null;
  trip_number: number | null;
  from_city_id: string | null;
  from_ru: string | null;
  from_uz: string | null;
  to_city_id: string | null;
  to_ru: string | null;
  to_uz: string | null;
  load_date: string;
  currency_code: string;
  amount_minor: string;
  paid_minor: string;
  days: number;
};

/**
 * The loads of a company ($1) that stand, of any kind, with what is paid of each and its age on the day $2. A debt of
 * the day the books began has no trip and no route: the joins are left ones.
 */
const DEBT_LOADS_SQL = `
  SELECT l.id, l.kind, l.trip_id, t.number AS trip_number,
         l.from_city_id, f.name_ru AS from_ru, f.name_uz AS from_uz, l.to_city_id, o.name_ru AS to_ru, o.name_uz AS to_uz,
         to_char(l.load_date, 'YYYY-MM-DD') AS load_date, l.currency_code, l.amount_minor::text AS amount_minor,
         p.paid_minor::text AS paid_minor, GREATEST($2::date - l.load_date, 0) AS days
    FROM live_loads l
    LEFT JOIN trips t ON t.company_id = l.company_id AND t.id = l.trip_id
    LEFT JOIN cities f ON f.company_id = l.company_id AND f.id = l.from_city_id
    LEFT JOIN cities o ON o.company_id = l.company_id AND o.id = l.to_city_id
    CROSS JOIN LATERAL (SELECT COALESCE(sum(a.amount_minor), 0) AS paid_minor FROM live_payment_allocations a WHERE a.company_id = l.company_id AND a.load_id = l.id) p
   WHERE l.company_id = $1`;

const toDebtLoad = (row: DebtLoadRow, dueDays: number): DebtLoad => {
  const remainder = BigInt(row.amount_minor) - BigInt(row.paid_minor);
  return {
    id: row.id,
    kind: row.kind,
    trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
    fromCity: row.from_city_id === null ? null : { id: idOf(row.from_city_id), nameRu: row.from_ru!, nameUz: row.from_uz! },
    toCity: row.to_city_id === null ? null : { id: idOf(row.to_city_id), nameRu: row.to_ru!, nameUz: row.to_uz! },
    loadDate: row.load_date,
    currency: row.currency_code,
    amountMinor: row.amount_minor,
    paidMinor: row.paid_minor,
    remainderMinor: remainder.toString(),
    days: row.days,
    overdue: remainder > 0n && isOverdue(row.days, dueDays),
  };
};

/** A debt is overdue when the client has owed it for more days than the company gives a client to pay. */
export const isOverdue = (days: number, dueDays: number): boolean => days > dueDays;

/** The namespace of the ids this file derives (a UUID of version 5 is the SHA-1 of a namespace and a name). */
const REVALUATION_NAMESPACE = "8f0c3f0e-5b1d-5a54-9a0f-7b3c2c1d9e41";

/**
 * The id of the revaluation that goes before the payment document `documentId`: a UUID of version 5 made of that id.
 * The same payment sent again names the same revaluation, so a retry never writes a second one.
 */
export function revaluationId(documentId: string): string {
  const bytes = createHash("sha1")
    .update(Buffer.from(REVALUATION_NAMESPACE.replaceAll("-", ""), "hex"))
    .update(documentId)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Revalues the debt of a client in a currency on a day, before a payment of it is written (docs/data-model.md, 6,
 * "Переоценка остатка"): the balance through that day, at the reference rate of that day, is what the debt should be
 * carried at; the document carries the difference from what it is carried at, against the exchange difference of the
 * company. Nothing is written when the two agree, and never for a debt in dollars. `without` is a line the balance
 * is counted without: that of the payment being corrected, which its reversal is about to take out.
 */
async function revalue(client: pg.PoolClient, acting: Acting, clientId: number | string, currency: string, day: string, forDocumentId: string, without?: { amountMinor: bigint; usdMinor: bigint }): Promise<void> {
  if (currency === "USD") return;
  const [total] = await accountTotals(client, acting.companyId, { account: "client_receivable", clientId, currency, through: day });
  const amount = (total?.amountMinor ?? 0n) - (without?.amountMinor ?? 0n);
  const carried = (total?.usdMinor ?? 0n) - (without?.usdMinor ?? 0n);
  if (amount === 0n && carried === 0n) return;
  let rate: string;
  try {
    rate = await rateOn(client, acting.companyId, currency, day);
  } catch (error) {
    if (error instanceof NoRateError) throw conflict("no_rate");
    throw error;
  }
  const known = await client.query<{ minor_exponent: number }>("SELECT minor_exponent FROM currencies WHERE code = $1", [currency]);
  if (!known.rows[0]) throw badRequest();
  // A balance of no amount that still carries cents is revalued too, to nothing.
  const target = amount === 0n ? 0n : usdMinorOf(amount, rate, known.rows[0].minor_exponent);
  const difference = target - carried;
  if (difference === 0n) return;
  await postDocument(client, {
    ...acting,
    id: revaluationId(forDocumentId),
    kind: "revaluation",
    docDate: day,
    lines: [
      { account: "client_receivable", currency, amountMinor: 0n, usdMinor: difference, clientId },
      { account: "fx_difference", currency: "USD", amountMinor: -difference },
    ],
  });
}

/**
 * The revaluation that goes after a payment dated before a revaluation of the same debt. That later revaluation was
 * counted from a balance the payment has now changed: left as it is, its dollars would be counted twice (the debt
 * would be paid to nothing in its currency and still be carried at dollars). By the rule of the data model a
 * revaluation is corrected by the next one on the same day: the debt is revalued once more on the day of the latest
 * such revaluation, from the balance as it is now. Its id is derived from the id of the revaluation before the
 * payment, so the same payment sent again writes nothing. Nothing is written when no later revaluation is there.
 */
async function revalueAfter(client: pg.PoolClient, acting: Acting, clientId: number | string, currency: string, day: string, forDocumentId: string): Promise<void> {
  if (currency === "USD") return;
  const later = await client.query<{ day: string | null }>(
    `SELECT to_char(max(d.doc_date), 'YYYY-MM-DD') AS day
       FROM documents d
       JOIN entry_lines l ON l.company_id = d.company_id AND l.document_id = d.id
      WHERE d.company_id = $1 AND d.kind = 'revaluation' AND d.doc_date > $4::date
        AND l.account = 'client_receivable' AND l.client_id = $2 AND l.currency_code = $3`,
    [acting.companyId, clientId, currency, day],
  );
  const laterDay = later.rows[0]?.day ?? null;
  if (laterDay !== null) await revalue(client, acting, clientId, currency, laterDay, revaluationId(forDocumentId));
}

/** Dr cash (what came) / Cr the debt of the client (what it settled); in two currencies, the exchange difference balances. */
function paymentLines(asked: Asked): LineInput[] {
  const lines: LineInput[] = [
    { account: "cash", currency: asked.receivedCurrency, amountMinor: BigInt(asked.receivedAmountMinor) },
    { account: "client_receivable", currency: asked.settledCurrency, amountMinor: -BigInt(asked.settledAmountMinor), clientId: asked.clientId },
  ];
  // The line of the journal names the client alone, never a load: which load is paid may change.
  if (asked.receivedCurrency !== asked.settledCurrency) lines.push({ account: "fx_difference", currency: "USD", balancing: true });
  return lines;
}

/**
 * The body of a payment with its settled side: the same as what came unless said. Another currency asks for both
 * the currency and the amount; one currency with two different amounts is no payment.
 */
function askedOf(body: PaymentBody): Asked {
  if (!isDay(body.docDate)) throw badRequest();
  const settledCurrency = body.settledCurrency ?? body.receivedCurrency;
  if (settledCurrency !== body.receivedCurrency && body.settledAmountMinor === undefined) throw badRequest();
  const settledAmountMinor = body.settledAmountMinor ?? body.receivedAmountMinor;
  if (settledCurrency === body.receivedCurrency && settledAmountMinor !== body.receivedAmountMinor) throw badRequest();
  return { ...body, settledCurrency, settledAmountMinor };
}

type StoredPayment = {
  id: string;
  document_id: string;
  client_id: string;
  income_type_id: string;
  received_currency: string;
  received_amount_minor: string;
  settled_currency: string;
  settled_amount_minor: string;
  doc_date: string;
  hidden_at: Date | null;
};

const STORED_SQL = `
  SELECT p.id, p.document_id, p.client_id, p.income_type_id, p.received_currency, p.received_amount_minor::text AS received_amount_minor,
         p.settled_currency, p.settled_amount_minor::text AS settled_amount_minor, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.hidden_at
    FROM payments p
    JOIN documents d ON d.company_id = p.company_id AND d.id = p.document_id
   WHERE p.company_id = $1 AND p.id = $2`;

/**
 * A payment of the company as it stands, with its client locked (and `alsoClientId`, the client a correction moves
 * it to): the first step of every request that changes a payment, so requests about one payment go one after the
 * other and its allocations can be changed (allocations.ts). The client is read before it can be locked, and a
 * correction that ran meanwhile may have moved the payment to another client: the locks are then given back and
 * taken again for the client it has now.
 */
async function lockPayment(client: pg.PoolClient, companyId: string, paymentId: string, alsoClientId?: number): Promise<StoredPayment> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const seen = await client.query<{ client_id: string }>("SELECT client_id FROM payments WHERE company_id = $1 AND id = $2", [companyId, paymentId]);
    // A payment of another company is, from here, no payment at all.
    if (!seen.rows[0]) throw notFound();
    await client.query("SAVEPOINT payment_clients");
    await lockClients(client, companyId, alsoClientId === undefined ? [seen.rows[0].client_id] : [seen.rows[0].client_id, alsoClientId]);
    const stored = await client.query<StoredPayment>(STORED_SQL, [companyId, paymentId]);
    if (stored.rows[0]!.client_id === seen.rows[0].client_id) {
      await client.query("RELEASE SAVEPOINT payment_clients");
      return stored.rows[0]!;
    }
    await client.query("ROLLBACK TO SAVEPOINT payment_clients");
  }
  // Corrected again and again while this request waited: the person looks at what the payment says now.
  throw conflict("already_hidden");
}

/**
 * See the top of this file. `not_found` for a payment that is not the company's, `already_hidden` for a cancelled one,
 * and for one that no longer points at `documentId` (a correction got in first while this request waited: the
 * document the caller named is hidden already, and the one that replaced it was not what the person asked to cancel).
 */
export async function cancelPayment(client: pg.PoolClient, acting: Acting, paymentId: string, documentId?: string): Promise<void> {
  const companyId = String(acting.companyId);
  const stored = await lockPayment(client, companyId, paymentId);
  if (stored.hidden_at !== null || (documentId !== undefined && stored.document_id !== documentId)) throw conflict("already_hidden");
  await reverseDocument(client, { ...acting, documentId: stored.document_id });
  // The rows stay and stop counting: the document they hang on is hidden. What they held of the loads is free again
  // for the other payments of the client.
  await allocate(client, companyId, stored.client_id, stored.settled_currency);
}

/** What the database refuses on its own, should a request get past the checks of the code (two requests at once). */
const CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  ...ALLOCATION_CONSTRAINTS,
  payments_pkey: conflict("id_conflict"),
  payments_company_id_key: conflict("id_conflict"),
  payments_client_currency_key: conflict("id_conflict"),
  payments_document_key: conflict("id_conflict"),
  payments_client_fkey: notFound(),
  payments_income_type_fkey: notFound(),
  payments_received_currency_fkey: badRequest(),
  payments_settled_currency_fkey: badRequest(),
  payments_same_currency_check: badRequest(),
  payments_received_amount_check: badRequest(),
  payments_settled_amount_check: badRequest(),
};

export type PaymentRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** The payments and the debts of the clients of the signed-in member's company. Every query here is bound to that company and to no other. */
export async function registerPayments(app: FastifyInstance, options: PaymentRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireCashier = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !PAYMENT_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const cashiers = { onRequest: [app.authenticate, requireCashier] };
  // An office member with a desk records too, through his desk (desks.ts); correcting and cancelling stays with the cashiers.
  const recorders = deskHolders(app, pool);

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

  /** What the pages need besides the figures: the server's "today", the day the periods are closed through, the days a client has to pay. */
  const settingsOf = async (companyId: string) => {
    const settings = await pool.query<{ closed_through: string | null; payment_due_days: number }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through, payment_due_days FROM company_settings WHERE company_id = $1", [companyId]);
    return { today: businessDay(now(), timeZone), closedThrough: settings.rows[0]?.closed_through ?? null, dueDays: settings.rows[0]?.payment_due_days ?? 30 };
  };

  // -------------------------------------------------------------------------------------------------------------
  // Debts

  type Side = { client_id: string; currency: string };
  type LoadSide = Side & { accrued: string; unpaid_loads: number; oldest: string | null; oldest_days: number | null };
  type PaymentSide = Side & { paid: string; unallocated: string };

  /** The loads that stand, summed by client and currency: what is accrued, how many are not paid in full, the oldest of those. */
  const loadSides = (companyId: string, today: string, clientId?: string) =>
    pool.query<LoadSide>(
      `SELECT l.client_id, l.currency_code AS currency, sum(l.amount_minor)::text AS accrued,
              (count(*) FILTER (WHERE p.paid_minor < l.amount_minor))::int AS unpaid_loads,
              to_char(min(l.load_date) FILTER (WHERE p.paid_minor < l.amount_minor), 'YYYY-MM-DD') AS oldest,
              ($2::date - min(l.load_date) FILTER (WHERE p.paid_minor < l.amount_minor)) AS oldest_days
         FROM live_loads l
         CROSS JOIN LATERAL (SELECT COALESCE(sum(a.amount_minor), 0) AS paid_minor FROM live_payment_allocations a WHERE a.company_id = l.company_id AND a.load_id = l.id) p
        WHERE l.company_id = $1 AND ($3::bigint IS NULL OR l.client_id = $3)
        GROUP BY l.client_id, l.currency_code`,
      [companyId, today, clientId ?? null],
    );

  /** The payments that stand, summed by client and settled currency: what they settled, and what of it closed no load. */
  const paymentSides = (companyId: string, clientId?: string) =>
    pool.query<PaymentSide>(
      `SELECT p.client_id, p.settled_currency AS currency, sum(p.settled_amount_minor)::text AS paid, sum(p.settled_amount_minor - a.allocated_minor)::text AS unallocated
         FROM live_payments p
         CROSS JOIN LATERAL (SELECT COALESCE(sum(x.amount_minor), 0) AS allocated_minor FROM live_payment_allocations x WHERE x.company_id = p.company_id AND x.payment_id = p.id) a
        WHERE p.company_id = $1 AND ($2::bigint IS NULL OR p.client_id = $2)
        GROUP BY p.client_id, p.settled_currency`,
      [companyId, clientId ?? null],
    );

  type Line = DebtFigures & { clientId: string; unpaidLoads: number; oldestUnpaidDate: string | null; oldestDays: number | null };

  /**
   * The figures by client and currency: the balance out of the journal, beside what the loads and the payments that
   * stand say. One line for every pair the journal, a load or a payment knows of.
   */
  const debtLines = async (companyId: string, today: string, clientId?: string): Promise<Line[]> => {
    const lines = new Map<string, Line>();
    const lineOf = (side: Side): Line => {
      const key = `${side.client_id}:${side.currency}`;
      let line = lines.get(key);
      if (!line) {
        line = { clientId: side.client_id, currency: side.currency, accruedMinor: "0", paidMinor: "0", balanceMinor: "0", usdMinor: "0", unallocatedMinor: "0", unpaidLoads: 0, oldestUnpaidDate: null, oldestDays: null };
        lines.set(key, line);
      }
      return line;
    };
    // The debt itself: a sum over the journal, and what the journal carries it at.
    for (const total of await accountTotalsBy(pool, companyId, { account: "client_receivable", groupBy: "client", ...(clientId === undefined ? {} : { clientId }) })) {
      if (total.key === null) continue;
      Object.assign(lineOf({ client_id: total.key, currency: total.currency }), { balanceMinor: total.amountMinor.toString(), usdMinor: total.usdMinor.toString() });
    }
    for (const side of (await loadSides(companyId, today, clientId)).rows) {
      // The age of the oldest load that is not paid in full; none when all are (and never below zero, whatever the clock says).
      Object.assign(lineOf(side), { accruedMinor: side.accrued, unpaidLoads: side.unpaid_loads, oldestUnpaidDate: side.oldest, oldestDays: side.oldest_days === null ? null : Math.max(side.oldest_days, 0) });
    }
    for (const side of (await paymentSides(companyId, clientId)).rows) Object.assign(lineOf(side), { paidMinor: side.paid, unallocatedMinor: side.unallocated });
    return [...lines.values()];
  };

  /**
   * Whether a pair is a debt to list: there is a balance, or a load not paid in full, or a payment not allocated in
   * full. A pair whose loads are all paid, whose payments are all allocated and whose balance is nothing has nothing
   * to show: a cent or two the journal may still carry on a balance of nothing (payments in parts, each rounded) is
   * no debt of anybody, and the next revaluation takes it off.
   */
  const isDebt = (line: Line): boolean => line.balanceMinor !== "0" || line.unpaidLoads > 0 || line.unallocatedMinor !== "0";

  const figuresOf = (line: Line): DebtFigures => ({
    currency: line.currency,
    accruedMinor: line.accruedMinor,
    paidMinor: line.paidMinor,
    balanceMinor: line.balanceMinor,
    usdMinor: line.usdMinor,
    unallocatedMinor: line.unallocatedMinor,
  });

  // Who owes how much and for how long: one line per client and currency. `currency` narrows the list to one
  // currency, `overdue=1` to the lines with a load unpaid for longer than the company allows. The totals are those
  // of the lines listed, in US cents at what the journal carries the debts at.
  app.get<{ Querystring: { currency?: string; overdue?: "0" | "1" } }>("/api/clients/debts", { ...cashiers, schema: { querystring: DEBTS_QUERY } }, async (request) => {
    const companyId = request.auth!.company.id;
    const settings = await settingsOf(companyId);
    const names = new Map((await pool.query<{ id: string; name: string }>("SELECT id, name FROM clients WHERE company_id = $1", [companyId])).rows.map((row) => [row.id, row.name]));
    const debts: Debt[] = (await debtLines(companyId, settings.today))
      .filter(isDebt)
      .map((line) => ({
        client: { id: idOf(line.clientId), name: names.get(line.clientId) ?? "" },
        ...figuresOf(line),
        unpaidLoads: line.unpaidLoads,
        oldestUnpaidDate: line.oldestUnpaidDate,
        oldestDays: line.oldestDays,
        overdue: line.oldestDays !== null && isOverdue(line.oldestDays, settings.dueDays),
      }))
      .filter((debt) => (request.query.currency === undefined || debt.currency === request.query.currency) && (request.query.overdue !== "1" || debt.overdue))
      // The longest unpaid first; then by name.
      .sort((a, b) => (b.oldestDays ?? -1) - (a.oldestDays ?? -1) || a.client.name.localeCompare(b.client.name, "ru") || a.client.id - b.client.id || a.currency.localeCompare(b.currency));

    const currencies = new Map<string, { balance: bigint; usd: bigint }>();
    let owed = 0n;
    let prepaid = 0n;
    for (const debt of debts) {
      const usd = BigInt(debt.usdMinor);
      if (usd > 0n) owed += usd;
      else prepaid -= usd;
      const sum = currencies.get(debt.currency) ?? { balance: 0n, usd: 0n };
      currencies.set(debt.currency, { balance: sum.balance + BigInt(debt.balanceMinor), usd: sum.usd + usd });
    }
    return {
      ...settings,
      debts,
      totals: {
        // What the clients owe and what clients have paid ahead, apart; and the two netted.
        owedUsdMinor: owed.toString(),
        prepaidUsdMinor: prepaid.toString(),
        usdMinor: (owed - prepaid).toString(),
        currencies: [...currencies.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, sum]) => ({ currency, balanceMinor: sum.balance.toString(), usdMinor: sum.usd.toString() })),
      },
    };
  });

  // The page of a client: by currency, the loads that are not paid in full (oldest first) and the payments that
  // stand (newest first), with the figures of the debt.
  app.get<{ Params: { id: string } }>("/api/clients/:id/debt", { ...cashiers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const found = await pool.query<{ id: string; name: string; is_active: boolean }>("SELECT id, name, is_active FROM clients WHERE company_id = $1 AND id = $2", [companyId, id]);
    // A client of another company is, from here, no client at all.
    if (!found.rows[0]) return reply.code(404).send({ error: "not_found" });
    const settings = await settingsOf(companyId);
    const lines = await debtLines(companyId, settings.today, id);
    const loads = await pool.query<DebtLoadRow>(`${DEBT_LOADS_SQL} AND l.client_id = $3 AND p.paid_minor < l.amount_minor ORDER BY l.load_date, l.id`, [companyId, settings.today, id]);
    const payments = await pool.query<PaymentRow>(`${PAYMENTS_SQL} AND p.client_id = $2 AND d.hidden_at IS NULL ORDER BY d.doc_date DESC, d.seq DESC`, [companyId, id]);
    // A currency is there while the client owes or is owed in it, or a payment in it stands: the dollar first.
    const codes = [...new Set([...lines.filter(isDebt).map((line) => line.currency), ...payments.rows.map((row) => row.settled_currency)])].sort((a, b) => Number(b === "USD") - Number(a === "USD") || a.localeCompare(b));
    return {
      ...settings,
      client: { id: idOf(found.rows[0].id), name: found.rows[0].name, isActive: found.rows[0].is_active },
      currencies: codes.map((currency) => ({
        ...figuresOf(lines.find((line) => line.currency === currency) ?? { clientId: id, currency, accruedMinor: "0", paidMinor: "0", balanceMinor: "0", usdMinor: "0", unallocatedMinor: "0", unpaidLoads: 0, oldestUnpaidDate: null, oldestDays: null }),
        loads: loads.rows.filter((row) => row.currency_code === currency).map((row) => toDebtLoad(row, settings.dueDays)),
        payments: payments.rows.filter((row) => row.settled_currency === currency).map(toPayment),
      })),
    };
  });

  // -------------------------------------------------------------------------------------------------------------
  // Payments

  // A payment with the loads it may be allocated to by hand: those of its client and settled currency that stand
  // and are not paid in full, and those it has a part in; with `paid=1`, the ones other payments have paid in full
  // as well (a manual allocation may take a load over from another payment). `allocatedMinor` of a load is what
  // this payment holds of it.
  app.get<{ Params: { id: string }; Querystring: { paid?: "0" | "1" } }>("/api/payments/:id", { ...cashiers, schema: { params: PAYMENT_PARAMS, querystring: PAYMENT_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const found = await pool.query<PaymentRow>(`${PAYMENTS_SQL} AND p.id = $2`, [companyId, request.params.id]);
    if (!found.rows[0]) return reply.code(404).send({ error: "not_found" });
    const payment = toPayment(found.rows[0]);
    const settings = await settingsOf(companyId);
    const held = new Map(payment.allocations.map((allocation) => [allocation.loadId, allocation.amountMinor]));
    const loads = await pool.query<DebtLoadRow>(`${DEBT_LOADS_SQL} AND l.client_id = $3 AND l.currency_code = $4 AND ($5 OR p.paid_minor < l.amount_minor OR l.id = ANY($6::uuid[])) ORDER BY l.load_date, l.id`, [
      companyId,
      settings.today,
      found.rows[0].client_id,
      payment.settledCurrency,
      request.query.paid === "1",
      [...held.keys()],
    ]);
    return { ...settings, payment, loads: loads.rows.map((row) => ({ ...toDebtLoad(row, settings.dueDays), allocatedMinor: held.get(row.id) ?? "0" })) };
  });

  app.post<{ Body: PaymentCreateBody }>("/api/payments", { ...recorders, schema: { body: PAYMENT_CREATE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.body;
    const result = await act(request, reply, async (client) => {
      const who = acting(request);
      const asked = askedOf(request.body);
      // First of all: everything about the allocations of this client goes one request after another.
      await lockClients(client, companyId, [asked.clientId]);
      // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
      const fresh = !(await documentExists(client, asked.documentId));
      if (fresh) {
        await requireActive(client, "clients", companyId, asked.clientId);
        await requireActive(client, "income_types", companyId, asked.incomeTypeId);
        await requireCurrency(client, companyId, asked.receivedCurrency);
        if (asked.settledCurrency !== asked.receivedCurrency) await requireCurrency(client, companyId, asked.settledCurrency);
        // The id of the payment is taken, by another payment: nothing is written, not even a revaluation.
        if ((await client.query("SELECT 1 FROM payments WHERE id = $1", [id])).rowCount !== 0) throw conflict("id_conflict");
        await revalue(client, who, asked.clientId, asked.settledCurrency, asked.docDate, asked.documentId);
      }
      const posted = await postDocument(client, { ...who, id: asked.documentId, kind: "client_payment", docDate: asked.docDate, lines: paymentLines(asked) });
      if (posted.created !== fresh) throw conflict("id_conflict");
      if (posted.created) {
        // The form: its own id, and the pointer at its current document.
        const inserted = await client.query(
          `INSERT INTO payments (id, company_id, document_id, client_id, income_type_id, received_amount_minor, received_currency, settled_amount_minor, settled_currency, created_at, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT DO NOTHING`,
          [id, companyId, asked.documentId, asked.clientId, asked.incomeTypeId, asked.receivedAmountMinor, asked.receivedCurrency, asked.settledAmountMinor, asked.settledCurrency, who.at, who.actor],
        );
        if (inserted.rowCount !== 1) throw conflict("id_conflict");
        // A payment dated before a revaluation of this debt: that revaluation is counted again from what the debt is now.
        await revalueAfter(client, who, asked.clientId, asked.settledCurrency, asked.docDate, asked.documentId);
        // Oldest unpaid load first; what is left is a prepayment and waits for the next load.
        await allocate(client, companyId, asked.clientId, asked.settledCurrency);
      } else {
        // The document was there: the request is the same one again only if it is a version of this very payment.
        const payment = await client.query<{ document_id: string; income_type_id: string }>("SELECT document_id, income_type_id FROM payments WHERE company_id = $1 AND id = $2", [companyId, id]);
        if (!payment.rows[0] || !(await documentVersions(client, companyId, payment.rows[0].document_id)).includes(asked.documentId)) throw conflict("id_conflict");
        // What the document does not say is compared while the payment still says what this request wrote.
        if (payment.rows[0].document_id === asked.documentId && payment.rows[0].income_type_id !== String(asked.incomeTypeId)) throw conflict("id_conflict");
      }
      return { created: posted.created, payment: await paymentOf(client, companyId, id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ payment: result.payment });
  });

  // The correction. What changes the money (the client, the day, either amount or currency) goes through the
  // journal: the old document is reversed, a new one is written, the payment is changed and pointed at it. A change
  // of the income type alone changes the row, and the history keeps what it said.
  app.put<{ Params: { id: string }; Body: PaymentBody }>("/api/payments/:id", { ...cashiers, schema: { params: PAYMENT_PARAMS, body: PAYMENT_EDIT_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const payment = await act(request, reply, async (client) => {
      const who = acting(request);
      const asked = askedOf(request.body);
      const stored = await lockPayment(client, companyId, id, asked.clientId);
      const lines = paymentLines(asked);
      const sameType = String(asked.incomeTypeId) === stored.income_type_id;

      if (stored.document_id === asked.documentId) {
        // The payment points at this document already: the same correction, asked for again. It is compared with
        // what it wrote, through the document it replaced.
        const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, asked.documentId]);
        if (!previous.rows[0] || !sameType) throw conflict("id_conflict");
        await replaceDocument(client, { ...who, documentId: previous.rows[0].id, document: { id: asked.documentId, docDate: asked.docDate, lines } });
        return paymentOf(client, companyId, id);
      }
      if (stored.hidden_at !== null) throw conflict("already_hidden");

      const sameClient = String(asked.clientId) === stored.client_id;
      // The client and the settled currency are what the allocations of the payment name.
      const sameKey = sameClient && asked.settledCurrency === stored.settled_currency;
      const money =
        !sameKey || asked.docDate !== stored.doc_date || asked.receivedCurrency !== stored.received_currency || asked.receivedAmountMinor !== stored.received_amount_minor || asked.settledAmountMinor !== stored.settled_amount_minor;
      // A payment of a closed period keeps its day: its correction is dated today by the journal, and a request
      // that asks for another day is told so instead of being half obeyed.
      const days = await correctionDays(client, { ...who, documentId: stored.document_id, docDate: asked.docDate });
      if (days.fromClosedPeriod && asked.docDate !== stored.doc_date) throw conflict("period_closed");
      // What the correction changes must be allowed now; what it leaves as it was is not asked again.
      if (!sameClient) await requireActive(client, "clients", companyId, asked.clientId);
      if (!sameType) await requireActive(client, "income_types", companyId, asked.incomeTypeId);
      if (asked.receivedCurrency !== stored.received_currency) await requireCurrency(client, companyId, asked.receivedCurrency);
      if (asked.settledCurrency !== stored.settled_currency && asked.settledCurrency !== asked.receivedCurrency) await requireCurrency(client, companyId, asked.settledCurrency);

      if (!money) {
        if (!sameType) await client.query("UPDATE payments SET income_type_id = $3 WHERE company_id = $1 AND id = $2", [companyId, id, asked.incomeTypeId]);
        return paymentOf(client, companyId, id);
      }
      // A replacement is a new document: an id that is taken is taken by something else. Said before anything is written.
      if (await documentExists(client, asked.documentId)) throw conflict("id_conflict");

      // The allocations give way first. Another client or currency: they name the old ones, all of them go. A
      // payment made smaller than what is allocated of it: they go as well, and the allocation below starts it anew.
      // The database refuses the change of the row otherwise.
      if (!sameKey || BigInt(asked.settledAmountMinor) < (await allocatedOf(client, companyId, id))) await releasePayment(client, companyId, id);

      // The debt is revalued when the new document is valued at its own day (it is not when a payment of a closed
      // period is corrected: that one keeps the rates of its day). The balance is counted without the line of the
      // payment being corrected, which the reversal takes out.
      if (days.valueDate === days.docDate) {
        const old = sameKey && stored.doc_date <= days.docDate ? (await getDocument(client, companyId, stored.document_id))?.lines.find((line) => line.account === "client_receivable") : undefined;
        await revalue(client, who, asked.clientId, asked.settledCurrency, days.docDate, asked.documentId, old);
      }
      const replaced = await replaceDocument(client, { ...who, documentId: stored.document_id, document: { id: asked.documentId, docDate: asked.docDate, lines } });
      if (!replaced.created) throw conflict("id_conflict");
      // The payment now stands before a revaluation of this debt (it was moved to an earlier day, or to a debt that
      // was revalued later): that revaluation is counted again from what the debt is now.
      if (days.valueDate === days.docDate) await revalueAfter(client, who, asked.clientId, asked.settledCurrency, days.docDate, asked.documentId);
      await client.query(
        `UPDATE payments SET document_id = $3, client_id = $4, income_type_id = $5, received_amount_minor = $6, received_currency = $7, settled_amount_minor = $8, settled_currency = $9
          WHERE company_id = $1 AND id = $2`,
        [companyId, id, asked.documentId, asked.clientId, asked.incomeTypeId, asked.receivedAmountMinor, asked.receivedCurrency, asked.settledAmountMinor, asked.settledCurrency],
      );
      // What the payment has now goes to the loads of its client; what it let go of is there for the other payments
      // of the client it had.
      await allocate(client, companyId, asked.clientId, asked.settledCurrency);
      if (!sameKey) await allocate(client, companyId, stored.client_id, stored.settled_currency);
      return paymentOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { payment };
  });

  // Cancellation: the document is reversed, and the payment stays pointing at it. That is how it is known as cancelled.
  app.post<{ Params: { id: string } }>("/api/payments/:id/cancel", { ...cashiers, schema: { params: PAYMENT_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const payment = await act(request, reply, async (client) => {
      await cancelPayment(client, acting(request), id);
      return paymentOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { payment };
  });

  // The manual redistribution: the payment ends up with exactly the pairs given. A load may get up to its whole
  // amount; what other payments held on it beyond the room left gives way, and those payments are then allocated
  // anew, automatically, over what is left. No pairs at all clears the manual allocation: the payment goes back to
  // the automatic one. With pairs, what the person left unallocated of this payment stays so for now (a prepayment).
  app.put<{ Params: { id: string }; Body: AllocationsBody }>("/api/payments/:id/allocations", { ...cashiers, schema: { params: PAYMENT_PARAMS, body: ALLOCATIONS_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const payment = await act(request, reply, async (client) => {
      const pairs = request.body.allocations.map((allocation) => ({ loadId: allocation.loadId, amountMinor: BigInt(allocation.amountMinor) }));
      // A load named twice is no allocation.
      if (new Set(pairs.map((pair) => pair.loadId)).size !== pairs.length) throw badRequest();
      const stored = await lockPayment(client, companyId, id);
      if (stored.hidden_at !== null) throw conflict("already_hidden");
      const found = await client.query<{ id: string; client_id: string; currency_code: string; amount_minor: string; hidden_at: Date | null }>(
        `SELECT l.id, l.client_id, l.currency_code, l.amount_minor::text AS amount_minor, d.hidden_at
           FROM loads l
           JOIN documents d ON d.company_id = l.company_id AND d.id = l.accrual_document_id
          WHERE l.company_id = $1 AND l.id = ANY($2::uuid[])`,
        [
          companyId,
          pairs.map((pair) => pair.loadId),
        ],
      );
      const loads = new Map(found.rows.map((row) => [row.id, row]));
      let sum = 0n;
      for (const pair of pairs) {
        const load = loads.get(pair.loadId);
        // A load of another company is, from here, no load at all.
        if (!load) throw notFound();
        if (load.hidden_at !== null) throw conflict("load_cancelled");
        if (load.client_id !== stored.client_id || load.currency_code !== stored.settled_currency) throw conflict("load_mismatch");
        if (pair.amountMinor > BigInt(load.amount_minor)) throw conflict("allocation_exceeds_load");
        sum += pair.amountMinor;
      }
      if (sum > BigInt(stored.settled_amount_minor)) throw conflict("allocation_exceeds_payment");
      await setAllocations(client, companyId, id, pairs);
      await allocate(client, companyId, stored.client_id, stored.settled_currency, pairs.length === 0 ? {} : { exceptPaymentId: id });
      return paymentOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { payment };
  });
}
