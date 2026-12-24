import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { businessDay, isDay } from "./days.js";
import { heldBy, usdOf } from "./driver-money.js";
import { exchangeRowOf, exchangesWhere, rateOfRow, toExchange, type Exchange, type ExchangeRate, type ExchangeRow } from "./exchange-view.js";
import { driverMayChange } from "./expense-view.js";
import { BEFORE_PATTERN, earliestDriverDay, pageOf, tripInTransit } from "./expenses.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireCurrency } from "./forms.js";
import { correctionDays, documentVersions, getDocument, postDocument, replaceDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { Refusal, askToCheck, badRequest, change, idOf, notFound } from "./reference.js";
import { findTrip, type TripRef } from "./trips.js";

/**
 * Currency exchanges by drivers. A driver was handed an advance in one currency, exchanged some of it and spends in
 * another: he says how much he gave and how much he got, and nothing else. The rate follows from the two amounts, and
 * what it lost (or gained) against the reference rate of the day is recorded as the exchange difference of the trip
 * he is on the road with, so the owner sees who exchanges badly; an exchange outside a trip is a cost of the company.
 * See docs/spec.md, sections 5 and 7, and docs/data-model.md, 5.5 and 6.
 *
 * One document of the journal, kind "exchange":
 *   Dr driver_wallet in the currency got, at the reference rate of the day
 *   Cr driver_wallet in the currency given, at the reference rate of the day
 *   fx_difference in dollars: the balancing line, with the trip and its truck when the driver was on the road
 * 100.00 USD given for 9 000.00 RUB at a reference rate of 95: the wallet +900000 RUB (94.74 dollars), the wallet
 * −10000 USD, the exchange difference +5.26.
 *
 * An exchange closes a balance below zero like any other: a driver who spent a currency he did not hold exchanges
 * into it afterwards.
 *
 * The driver records, corrects and cancels his own exchanges (driver.ts calls the functions here with the driver of
 * the session), by the rules of his expenses (expenses.ts): while the trip of the exchange is on the road, or for
 * three days when it was made outside a trip (409 `locked` after that); the request names the document the form
 * showed (409 `changed` when the exchange was corrected since). The owner and the admin read every exchange with its
 * actual rate beside the reference one; correcting and cancelling one is the admin's alone, at any time. An exchange
 * stays in the trip it was made in and with its driver (the database keeps both).
 *
 * THE ORDER OF THE LOCKS: the driver of the session, the row of the exchange (FOR UPDATE), the trip (FOR SHARE), then
 * the documents.
 */

const READER_ROLES: readonly Role[] = ["admin", "owner"];

/** How many exchanges a page holds unless asked, and at most. */
export const EXCHANGES_PAGE_SIZE = 50;
export const EXCHANGES_PAGE_MAX = 200;

const EXCHANGE_PROPERTIES = { documentId: UUID, docDate: DAY, fromCurrency: CURRENCY, fromAmountMinor: AMOUNT, toCurrency: CURRENCY, toAmountMinor: AMOUNT } as const;
const EXCHANGE_REQUIRED = ["documentId", "docDate", "fromCurrency", "fromAmountMinor", "toCurrency", "toAmountMinor"];
export const EXCHANGE_CREATE_BODY = { type: "object", required: ["id", ...EXCHANGE_REQUIRED], additionalProperties: false, properties: { id: UUID, ...EXCHANGE_PROPERTIES, checked: { type: "boolean" } } } as const;
/** The driver's correction names the document his form showed. */
export const EXCHANGE_EDIT_BODY = { type: "object", required: [...EXCHANGE_REQUIRED, "currentDocumentId"], additionalProperties: false, properties: { ...EXCHANGE_PROPERTIES, currentDocumentId: UUID, checked: { type: "boolean" } } } as const;
/** The admin's may: then an exchange corrected since is not corrected unseen. */
const ADMIN_EDIT_BODY = { type: "object", required: EXCHANGE_REQUIRED, additionalProperties: false, properties: { ...EXCHANGE_PROPERTIES, currentDocumentId: UUID } } as const;
const EXCHANGE_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const DIGITS = { type: "string", pattern: "^[1-9][0-9]{0,15}$" } as const;
const EXCHANGES_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { driverId: DIGITS, tripId: DIGITS, limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" }, before: { type: "string", pattern: BEFORE_PATTERN } },
} as const;

/** An exchange as a request says it. `documentId` is the id of the document the request writes: a new one for every correction. */
export type ExchangeBody = { documentId: string; docDate: string; fromCurrency: string; fromAmountMinor: string; toCurrency: string; toAmountMinor: string };
/** `checked` is sent by the driver's form that asks about unusual figures: see `checkFigures`. */
export type ExchangeCreateBody = ExchangeBody & { id: string; checked?: boolean };
export type ExchangeEditBody = ExchangeBody & { currentDocumentId?: string; checked?: boolean };
type ExchangesQuery = { driverId?: string; tripId?: string; limit?: string; before?: string };

type Queryable = pg.Pool | pg.PoolClient;

/**
 * An exchange as its driver sees it: what he gave and what he got, the rate the two amounts make beside the reference
 * rate of that day, the trip by its number, and `editable`: whether he may still correct or cancel it. `documentId` is
 * its current document: a correction or a cancellation sends it back.
 */
export type MyExchange = {
  id: string;
  documentId: string;
  docDate: string;
  trip: { id: number; number: number } | null;
  fromCurrency: string;
  fromAmountMinor: string;
  toCurrency: string;
  toAmountMinor: string;
  rate: ExchangeRate;
  editable: boolean;
  cancelled: boolean;
};

export const toMyExchange = (row: ExchangeRow, today: string): MyExchange => ({
  id: row.id,
  documentId: row.document_id,
  docDate: row.doc_date,
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  fromCurrency: row.from_currency,
  fromAmountMinor: row.from_amount_minor,
  toCurrency: row.to_currency,
  toAmountMinor: row.to_amount_minor,
  rate: rateOfRow(row),
  editable: driverMayChange({ hiddenAt: row.hidden_at, tripId: row.trip_id, tripStatus: row.trip_status, docDate: row.doc_date }, today),
  cancelled: row.hidden_at !== null,
});

/**
 * The lines of an exchange: see the top of this file. The exchange difference is the balancing line: what is left
 * of the two wallet lines, each at the reference rate (nothing is left of an exchange at exactly that rate, and the
 * journal then writes no such line).
 */
export const exchangeLines = (driverId: string | number, body: ExchangeBody, trip: { id: string | number; truckId: string | number } | null): LineInput[] => [
  { account: "driver_wallet", currency: body.toCurrency, amountMinor: BigInt(body.toAmountMinor), driverId },
  { account: "driver_wallet", currency: body.fromCurrency, amountMinor: -BigInt(body.fromAmountMinor), driverId },
  { account: "fx_difference", currency: "USD", balancing: true, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null },
];

/** What the database refuses about an exchange on its own, should a request get past the checks of the code (two requests at once). */
export const EXCHANGE_CONSTRAINTS: Record<string, Refusal> = {
  exchanges_pkey: conflict("id_conflict"),
  exchanges_company_id_key: conflict("id_conflict"),
  exchanges_document_key: conflict("id_conflict"),
  exchanges_driver_fkey: notFound(),
  exchanges_trip_fkey: notFound(),
  // A trip of another driver (its driver was changed while the request was on its way).
  exchanges_trip_driver_fkey: conflict("trip_mismatch"),
  exchanges_from_currency_fkey: badRequest(),
  exchanges_to_currency_fkey: badRequest(),
  exchanges_currencies_differ_check: badRequest(),
  exchanges_from_amount_check: badRequest(),
  exchanges_to_amount_check: badRequest(),
};

/** What a body must say before anything is read: a day the calendar has, and two different currencies. */
function checkBody(body: ExchangeBody): void {
  if (!isDay(body.docDate) || body.fromCurrency === body.toCurrency) throw badRequest();
}

/** A rate further than this from the rate of the day is asked about, per cent. */
const RATE_APART_PERCENT = 10n;

/**
 * What the driver's form asks about before an exchange is written. Only a request that carries `checked` is asked: an
 * entry kept in the phone without a connection has been made already. He cannot give more than he holds (409
 * `not_enough`; `returned` is what a correction gives back to the wallet first), and a rate more than a tenth away
 * from the rate of the day is confirmed once more (409 `check`, `rate`).
 */
async function checkFigures(client: pg.PoolClient, companyId: string, driverId: string, body: ExchangeBody & { checked?: boolean }, returned = 0n): Promise<void> {
  if (body.checked === undefined) return;
  if (BigInt(body.fromAmountMinor) > (await heldBy(client, companyId, driverId, body.fromCurrency)) + returned) throw conflict("not_enough");
  const given = await usdOf(client, companyId, body.fromCurrency, BigInt(body.fromAmountMinor), body.docDate);
  const got = await usdOf(client, companyId, body.toCurrency, BigInt(body.toAmountMinor), body.docDate);
  const apart = given > got ? given - got : got - given;
  askToCheck([apart * 100n > given * RATE_APART_PERCENT && "rate"], body.checked);
}

const rowOf = async (db: Queryable, companyId: string, id: string): Promise<ExchangeRow> => {
  const row = await exchangeRowOf(db, companyId, id);
  // The id is used by something that is not an exchange of this company.
  if (!row) throw conflict("id_conflict");
  return row;
};

/** The exchanges of a driver that stand, newest first: of one trip, or all of them. */
export async function driverExchanges(
  db: Queryable,
  companyId: string,
  driverId: string,
  today: string,
  options: { tripId?: string; limit?: number; before?: string } = {},
): Promise<{ exchanges: MyExchange[]; nextBefore: string | null }> {
  const limit = options.limit ?? EXCHANGES_PAGE_SIZE;
  const params: unknown[] = [driverId];
  const bind = (value: unknown): string => `$${params.push(value) + 1}`;
  let where = "x.driver_id = $2 AND d.hidden_at IS NULL";
  if (options.tripId !== undefined) where += ` AND x.trip_id = ${bind(options.tripId)}`;
  if (options.before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(options.before.slice(0, 10))}::date, ${bind(options.before.slice(11))}::bigint)`;
  const rows = await exchangesWhere(db, companyId, where, params, `ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`);
  const { page, nextBefore } = pageOf(rows, limit);
  return { exchanges: page.map((row) => toMyExchange(row, today)), nextBefore };
}

/**
 * The driver records an exchange in his wallet. Answers the exchange and whether this call wrote it: a request sent
 * twice is stored once. 409 `date_too_early` for a day before his trip started (or more than three days back when he
 * is not on the road); the refusals of the journal for the rest (`no_rate`, `future_date`, `period_closed`).
 */
export async function recordExchange(client: pg.PoolClient, acting: Acting, driverId: string, body: ExchangeCreateBody): Promise<{ created: boolean; exchange: MyExchange }> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  checkBody(body);

  /** The request is the same one again only if its document is a version of this very exchange of this very driver. */
  const sameAgain = async (): Promise<{ created: boolean; exchange: MyExchange }> => {
    const exchange = await client.query<{ document_id: string }>("SELECT document_id FROM exchanges WHERE company_id = $1 AND id = $2 AND driver_id = $3", [companyId, body.id, driverId]);
    if (!exchange.rows[0] || !(await documentVersions(client, companyId, exchange.rows[0].document_id)).includes(body.documentId)) throw conflict("id_conflict");
    return { created: false, exchange: toMyExchange(await rowOf(client, companyId, body.id), today) };
  };

  // A request that is here a second time is answered with what the first one wrote, whatever has changed since: the
  // trip the first time found is the trip of the document it wrote.
  const again = await getDocument(client, companyId, body.documentId);
  if (again !== null) {
    const place = again.tripId === null ? null : { id: again.tripId, truckId: again.truckId! };
    await postDocument(client, { ...acting, id: body.documentId, kind: "exchange", docDate: body.docDate, tripId: again.tripId, truckId: again.truckId, lines: exchangeLines(driverId, body, place) });
    return sameAgain();
  }

  const trip = await tripInTransit(client, companyId, driverId, true);
  await requireCurrency(client, companyId, body.fromCurrency);
  await requireCurrency(client, companyId, body.toCurrency);
  if (body.docDate < earliestDriverDay(trip, today)) throw conflict("date_too_early");
  await checkFigures(client, companyId, driverId, body);
  const posted = await postDocument(client, { ...acting, id: body.documentId, kind: "exchange", docDate: body.docDate, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null, lines: exchangeLines(driverId, body, trip) });
  // The same request, sent twice at the same moment: the other one has written it.
  if (!posted.created) return sameAgain();
  const inserted = await client.query(
    `INSERT INTO exchanges (id, company_id, document_id, driver_id, trip_id, from_currency, from_amount_minor, to_currency, to_amount_minor, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT DO NOTHING`,
    [body.id, companyId, body.documentId, driverId, trip?.id ?? null, body.fromCurrency, body.fromAmountMinor, body.toCurrency, body.toAmountMinor, acting.at, acting.actor],
  );
  // The id of the exchange is taken, by another exchange: the document just written is not kept either.
  if (inserted.rowCount !== 1) throw conflict("id_conflict");
  return { created: true, exchange: toMyExchange(await rowOf(client, companyId, body.id), today) };
}

type StoredExchange = {
  id: string;
  document_id: string;
  driver_id: string;
  trip_id: string | null;
  from_currency: string;
  from_amount_minor: string;
  to_currency: string;
  to_amount_minor: string;
  doc_date: string;
  hidden_at: Date | null;
};

/**
 * An exchange of the company with its row locked until the transaction ends, and its trip held FOR SHARE: the first
 * step of every request that changes it. With `driverId`, only an exchange of that driver: another driver's is, from
 * there, no exchange at all. The row is locked on its own and its document is read afterwards.
 */
async function lockExchange(client: pg.PoolClient, companyId: string, id: string, driverId?: string): Promise<{ stored: StoredExchange; trip: TripRef | null } | null> {
  const found = await client.query<Omit<StoredExchange, "doc_date" | "hidden_at">>(
    `SELECT id, document_id, driver_id, trip_id, from_currency, from_amount_minor::text AS from_amount_minor, to_currency, to_amount_minor::text AS to_amount_minor
       FROM exchanges
      WHERE company_id = $1 AND id = $2 AND ($3::bigint IS NULL OR driver_id = $3)
        FOR UPDATE`,
    [companyId, id, driverId ?? null],
  );
  if (!found.rows[0]) return null;
  const document = await client.query<{ doc_date: string; hidden_at: Date | null }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS doc_date, hidden_at FROM documents WHERE company_id = $1 AND id = $2", [companyId, found.rows[0].document_id]);
  const trip = found.rows[0].trip_id === null ? null : await findTrip(client, companyId, found.rows[0].trip_id, "FOR SHARE");
  return { stored: { ...found.rows[0], ...document.rows[0]! }, trip };
}

/** Who asks for a change of an exchange: its driver (held to his rules), or the admin (held to none of them). */
export type ExchangeEditor = { driverId: string } | "admin";

/** 409 `locked` unless the driver may still change the exchange: see the top of this file. */
function requireUnlocked(stored: StoredExchange, trip: TripRef | null, today: string): void {
  if (!driverMayChange({ hiddenAt: stored.hidden_at, tripId: stored.trip_id, tripStatus: trip?.status ?? null, docDate: stored.doc_date }, today)) throw conflict("locked");
}

/**
 * The correction of an exchange: the old document is reversed, a new one is written, the exchange is changed and
 * pointed at it. The driver and the trip stay as they were. A request that changes nothing writes nothing. Answers
 * the row of the exchange as it stands afterwards.
 */
export async function correctExchange(client: pg.PoolClient, acting: Acting, editor: ExchangeEditor, exchangeId: string, body: ExchangeEditBody): Promise<ExchangeRow> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  checkBody(body);
  const locked = await lockExchange(client, companyId, exchangeId, editor === "admin" ? undefined : editor.driverId);
  if (!locked) throw notFound();
  const { stored, trip } = locked;
  const lines = exchangeLines(stored.driver_id, body, trip);

  if (stored.document_id === body.documentId) {
    // The exchange points at this document already: the same correction, asked for again. It is compared with what it
    // wrote, through the document it replaced.
    const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, body.documentId]);
    if (!previous.rows[0]) throw conflict("id_conflict");
    await replaceDocument(client, { ...acting, documentId: previous.rows[0].id, document: { id: body.documentId, docDate: body.docDate, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null, lines } });
    return rowOf(client, companyId, exchangeId);
  }
  if (stored.hidden_at !== null) throw conflict("already_hidden");
  if (editor !== "admin") requireUnlocked(stored, trip, today);
  // The form showed another document: the exchange was corrected since, and is looked at again before it is changed.
  if (body.currentDocumentId !== undefined && stored.document_id !== body.currentDocumentId) throw conflict("changed");

  const dated = body.docDate !== stored.doc_date;
  // Nothing was changed: nothing is written.
  if (!dated && body.fromCurrency === stored.from_currency && body.fromAmountMinor === stored.from_amount_minor && body.toCurrency === stored.to_currency && body.toAmountMinor === stored.to_amount_minor) {
    return rowOf(client, companyId, exchangeId);
  }
  // An exchange of a closed period keeps its day: its correction is dated today by the journal, and a request that
  // asks for another day is told so instead of being half obeyed.
  const days = await correctionDays(client, { ...acting, documentId: stored.document_id, docDate: body.docDate });
  if (days.fromClosedPeriod && dated) throw conflict("period_closed");
  // What the correction changes must be allowed now; what it leaves as it was is not asked again.
  for (const currency of [body.fromCurrency, body.toCurrency]) {
    if (currency !== stored.from_currency && currency !== stored.to_currency) await requireCurrency(client, companyId, currency);
  }
  if (editor !== "admin" && dated) {
    // The day of the driver's own correction: not before the trip of the exchange started, or what a new exchange may carry.
    let floor: string;
    if (stored.trip_id !== null) {
      const started = await client.query<{ started_on: string }>("SELECT to_char(started_on, 'YYYY-MM-DD') AS started_on FROM trips WHERE company_id = $1 AND id = $2", [companyId, stored.trip_id]);
      floor = started.rows[0]!.started_on;
    } else {
      floor = earliestDriverDay(await tripInTransit(client, companyId, stored.driver_id), today);
    }
    if (body.docDate < floor) throw conflict("date_too_early");
  }
  // What he gave the first time comes back before he gives again; what he got then leaves the wallet.
  const returned = body.fromCurrency === stored.from_currency ? BigInt(stored.from_amount_minor) : body.fromCurrency === stored.to_currency ? -BigInt(stored.to_amount_minor) : 0n;
  await checkFigures(client, companyId, stored.driver_id, body, returned);
  // A replacement is a new document: an id that is taken is taken by something else. Said before anything is written.
  if (await documentExists(client, body.documentId)) throw conflict("id_conflict");
  const replaced = await replaceDocument(client, { ...acting, documentId: stored.document_id, document: { id: body.documentId, docDate: body.docDate, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null, lines } });
  if (!replaced.created) throw conflict("id_conflict");
  await client.query("UPDATE exchanges SET document_id = $3, from_currency = $4, from_amount_minor = $5, to_currency = $6, to_amount_minor = $7 WHERE company_id = $1 AND id = $2", [
    companyId,
    exchangeId,
    body.documentId,
    body.fromCurrency,
    body.fromAmountMinor,
    body.toCurrency,
    body.toAmountMinor,
  ]);
  return rowOf(client, companyId, exchangeId);
}

/**
 * The cancellation of an exchange: its document is reversed, and the exchange stays pointing at it. Asked a second
 * time for the same document it writes nothing and answers the exchange as it stands. `currentDocumentId` is the
 * document the form showed; the admin may leave it out.
 */
export async function cancelExchange(client: pg.PoolClient, acting: Acting, editor: ExchangeEditor, exchangeId: string, currentDocumentId?: string): Promise<ExchangeRow> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  const locked = await lockExchange(client, companyId, exchangeId, editor === "admin" ? undefined : editor.driverId);
  if (!locked) throw notFound();
  const { stored, trip } = locked;
  if (stored.hidden_at !== null) {
    if (currentDocumentId !== undefined && stored.document_id !== currentDocumentId) throw conflict("already_hidden");
    return rowOf(client, companyId, exchangeId);
  }
  if (editor !== "admin") requireUnlocked(stored, trip, today);
  if (currentDocumentId !== undefined && stored.document_id !== currentDocumentId) throw conflict("changed");
  await reverseDocument(client, { ...acting, documentId: stored.document_id });
  return rowOf(client, companyId, exchangeId);
}

const CONSTRAINTS: Record<string, Refusal> = { ...DOCUMENT_CONSTRAINTS, ...EXCHANGE_CONSTRAINTS };

export type ExchangeRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** The exchanges of the drivers of the signed-in member's company, for the owner and the admin. Every query here is bound to that company and to no other. */
export async function registerExchanges(app: FastifyInstance, options: ExchangeRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !READER_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const readers = { onRequest: [app.authenticate, requireReader] };
  const adminOnly = { onRequest: [app.authenticate, app.requireAdmin] };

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

  // The exchanges that stand, newest first: of one driver, of one trip. Each with the rate its two amounts make, the
  // reference rate of its day, and what it lost against that rate in US cents.
  app.get<{ Querystring: ExchangesQuery }>("/api/exchanges", { ...readers, schema: { querystring: EXCHANGES_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { driverId, tripId, before } = request.query;
    const limit = request.query.limit === undefined ? EXCHANGES_PAGE_SIZE : Number(request.query.limit);
    if ((before !== undefined && !isDay(before.slice(0, 10))) || limit > EXCHANGES_PAGE_MAX) return reply.code(400).send({ error: "bad_request" });
    const params: unknown[] = [];
    const bind = (value: unknown): string => `$${params.push(value) + 1}`;
    let where = "d.hidden_at IS NULL";
    if (driverId !== undefined) where += ` AND x.driver_id = ${bind(driverId)}`;
    if (tripId !== undefined) where += ` AND x.trip_id = ${bind(tripId)}`;
    const totals = await pool.query<{ count: number; fx_usd_minor: string }>(
      `SELECT count(*)::int AS count,
              COALESCE(sum((SELECT COALESCE(sum(l.usd_minor), 0) FROM entry_lines l WHERE l.document_id = x.document_id AND l.account = 'fx_difference')), 0)::text AS fx_usd_minor
         FROM exchanges x JOIN documents d ON d.company_id = x.company_id AND d.id = x.document_id
        WHERE x.company_id = $1 AND ${where}`,
      [companyId, ...params],
    );
    if (before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(before.slice(0, 10))}::date, ${bind(before.slice(11))}::bigint)`;
    // One more than the page: whether there is a page after it.
    const rows = await exchangesWhere(pool, companyId, where, params, `ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`);
    const { page, nextBefore } = pageOf(rows, limit);
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    return {
      // What the form of a correction needs: the last day a document may carry, and the day through which the periods are closed.
      today: businessDay(now(), timeZone),
      closedThrough: settings.rows[0]?.closed_through ?? null,
      exchanges: page.map(toExchange),
      nextBefore,
      totals: { count: totals.rows[0]!.count, fxUsdMinor: totals.rows[0]!.fx_usd_minor },
    };
  });

  // The admin corrects an exchange, whatever has become of its trip.
  app.put<{ Params: { id: string }; Body: ExchangeEditBody }>("/api/exchanges/:id", { ...adminOnly, schema: { params: EXCHANGE_PARAMS, body: ADMIN_EDIT_BODY } }, async (request, reply) => {
    const exchange = await act(request, reply, async (client): Promise<Exchange> => toExchange(await correctExchange(client, acting(request), "admin", request.params.id, request.body)));
    if (reply.sent) return reply;
    return { exchange };
  });

  // And cancels one. No body at all is a cancellation of whatever the exchange says now.
  app.post<{ Params: { id: string }; Body: { currentDocumentId?: string } }>(
    "/api/exchanges/:id/cancel",
    {
      ...adminOnly,
      preValidation: async (request) => {
        if (request.body === undefined || request.body === null) request.body = {};
      },
      schema: { params: EXCHANGE_PARAMS, body: { type: "object", additionalProperties: false, properties: { currentDocumentId: UUID } } },
    },
    async (request, reply) => {
      const exchange = await act(request, reply, async (client): Promise<Exchange> => toExchange(await cancelExchange(client, acting(request), "admin", request.params.id, request.body.currentDocumentId)));
      if (reply.sent) return reply;
      return { exchange };
    },
  );
}
