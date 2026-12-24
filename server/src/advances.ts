import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { deskHolders } from "./desk-access.js";
import type { Role } from "./accounts.js";
import { businessDay, isDay } from "./days.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireActive, requireCurrency } from "./forms.js";
import { correctionDays, documentVersions, getDocument, postDocument, replaceDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { note } from "./notify.js";
import { closeAfterTopUp, reopenAfterTopUp } from "./settlements.js";
import { ID, ID_PARAMS, Refusal, badRequest, change, idOf, notFound } from "./reference.js";
import { findTrip, requireOpenTrip, requireWritableTrip } from "./trips.js";
import { MOVEMENTS_BEFORE_PATTERN, MOVEMENTS_PAGE_MAX, emptyWallet, movementOf, walletMovements, walletsOf, type Wallet } from "./wallet.js";

/**
 * Advances to drivers, and what the owner sees of the wallets. The owner hands a driver money under report: an
 * advance. Its issue is a document of the journal (Dr advance_pending of the driver / Cr cash), and the money is in
 * the driver's wallet only once the driver has confirmed in the app that he received it: the confirmation is a second
 * document (Dr driver_wallet / Cr advance_pending) that moves the very line of the issue, with its rate and its US
 * cents, so "issued, not confirmed" ends at nothing in the currency and in dollars whatever the rate has done
 * meanwhile. Money the driver hands back is a third (kind "wallet_return": Dr cash / Cr driver_wallet), valued at the
 * reference rate of its day. See docs/spec.md, sections 4 and 7, and docs/data-model.md, 5.5 and 6.
 *
 * The owner and the admin issue, correct and cancel advances, record returns and read every wallet; taking a
 * confirmation back is the admin's alone. A driver and the office get 403 on every route of this file: the driver
 * has his own (driver.ts), which never take a driver from the request.
 *
 * An advance that is not confirmed can be corrected (the issue is reversed and written anew) and cancelled (the issue
 * is reversed). A confirmed one can be neither (409 `confirmed`): the money is in the wallet. The admin first takes
 * the confirmation back (its document is reversed, the advance waits for the driver again), and then it can be. No
 * balance stops any of this: a wallet may go below zero.
 *
 * An advance tied to a trip is one of the entries of that trip (docs/spec.md, section 10): once the driver has closed
 * the trip, correcting and cancelling it is the admin's alone, and the owner gets 409 `wrong_status`, as he does for a
 * load or an expense of that trip (trips.ts, `requireWritableTrip`). A new advance names an open trip only, whoever
 * issues it: money for a trip that is over is money for no trip. The driver's own confirmation is held by none of
 * this: what he was handed he says so, whatever has become of the trip.
 *
 * A return has no form of its own. It is a document whose wallet line names the driver; it is cancelled from the list
 * of the cash desk like any operation there, and a wrong one is cancelled and recorded anew.
 *
 * THE ORDER OF THE LOCKS: the row of the advance first (FOR UPDATE), then the driver and the trip it names (FOR
 * SHARE), then its documents. Every request about an advance takes them so, and the driver's confirmation with them,
 * so a confirmation and a cancellation that come at the same moment go one after the other.
 *
 * WHAT THE OTHER FILES USE
 *
 *   confirmAdvance(client, acting, driverId, advanceId, documentId, issueDocumentId) -> whether this call wrote the confirmation
 *     The driver's confirmation (driver.ts calls it with the driver of the session, and with the issue the driver was shown).
 *   cancelAdvance(client, acting, role, advanceId, documentId?): cancels an advance that is not confirmed, as the
 *     member with that role. The cash desk cancels the issue of an advance through it, and names the document its
 *     list showed.
 *   pendingAdvances(db, companyId, driverId): what waits for a driver's confirmation, oldest first.
 *   ADVANCE_CONSTRAINTS: what the database refuses about an advance on its own, as answers.
 */

const ADVANCE_ROLES: readonly Role[] = ["admin", "owner"];

export const ADVANCE_STATUSES = ["pending", "confirmed", "cancelled"] as const;
export type AdvanceStatus = (typeof ADVANCE_STATUSES)[number];

/** How many advances a page holds unless asked, and at most. */
export const ADVANCES_PAGE_SIZE = 50;
export const ADVANCES_PAGE_MAX = 200;

const NULLABLE_ID = { anyOf: [ID, { type: "null" }] } as const;
const ADVANCE_PROPERTIES = { documentId: UUID, driverId: ID, tripId: NULLABLE_ID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT } as const;
const ADVANCE_REQUIRED = ["documentId", "driverId", "docDate", "currency", "amountMinor"];
const ADVANCE_CREATE_BODY = { type: "object", required: ["id", ...ADVANCE_REQUIRED], additionalProperties: false, properties: { id: UUID, ...ADVANCE_PROPERTIES } } as const;
const ADVANCE_EDIT_BODY = { type: "object", required: ADVANCE_REQUIRED, additionalProperties: false, properties: ADVANCE_PROPERTIES } as const;
const ADVANCE_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const RETURN_BODY = {
  type: "object",
  required: ["documentId", "docDate", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { documentId: UUID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT },
} as const;
const PAGE_LIMIT = { type: "string", pattern: "^[1-9][0-9]{0,2}$" } as const;
const ADVANCES_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    driverId: { type: "string", pattern: "^[1-9][0-9]{0,15}$" },
    status: { type: "string", enum: ADVANCE_STATUSES },
    limit: PAGE_LIMIT,
    // Where the page before ended: "<day>:<seq>", as `nextBefore` of that page gave it.
    before: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{1,18}$" },
  },
} as const;
const WALLET_QUERY = { type: "object", additionalProperties: false, properties: { limit: PAGE_LIMIT, before: { type: "string", pattern: MOVEMENTS_BEFORE_PATTERN } } } as const;

/**
 * An advance as a request says it. `tripId` left out of a new advance: the trip the driver is on the road with, when
 * there is one; null: no trip. A correction says what the advance is to say: left out is null.
 */
type AdvanceBody = { documentId: string; driverId: number; tripId?: number | null; docDate: string; currency: string; amountMinor: string };
type AdvanceCreateBody = AdvanceBody & { id: string };
type ReturnBody = { documentId: string; docDate: string; currency: string; amountMinor: string };
type AdvancesQuery = { driverId?: string; status?: AdvanceStatus; limit?: string; before?: string };
type WalletQuery = { limit?: string; before?: string };

/**
 * An advance as the API shows it. `documentId` is its current document of issue and `docDate` the day of that
 * document; `usdMinor` what the issue is worth in US cents (the amount at the reference rate of its day: the value
 * the confirmation moves to the wallet). `status`: "pending" until the driver confirms, "confirmed" after, "cancelled"
 * when the issue was reversed. `issuedAt` and `issuedBy` are the moment the advance was first recorded and the name
 * of who recorded it; `confirmedAt` and `confirmedBy` the same of the confirmation that stands.
 */
export type Advance = {
  id: string;
  documentId: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number } | null;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  status: AdvanceStatus;
  /** The driver says he has not received it. */
  deniedAt: string | null;
  issuedAt: string;
  issuedBy: string | null;
  confirmedAt: string | null;
  confirmedBy: string | null;
  cancelledAt: string | null;
};

/**
 * A driver as the pages of the wallets show him: the card, whether a Telegram account signs in as him, his trip on the
 * road. `canConfirm`: the account linked to the card can confirm an advance now, that is, it is an active member with
 * the role "driver". False for a card nobody is linked to, and for one whose member was switched off: an advance
 * issued to such a driver waits until the admin gives him a working access.
 */
export type WalletDriver = { id: number; name: string; isActive: boolean; hasAccount: boolean; canConfirm: boolean; trip: { id: number; number: number } | null };

type Queryable = pg.Pool | pg.PoolClient;

type AdvanceRow = {
  id: string;
  issue_document_id: string;
  confirm_document_id: string | null;
  driver_id: string;
  driver_name: string;
  trip_id: string | null;
  trip_number: number | null;
  doc_date: string;
  seq: string;
  currency_code: string;
  amount_minor: string;
  usd_minor: string;
  hidden_at: Date | null;
  denied_at: Date | null;
  created_at: Date;
  created_by_name: string | null;
  confirmed_at: Date | null;
  confirmed_by_name: string | null;
};

/** The advances of a company ($1) with what their current document of issue says. */
const ADVANCES_SQL = `
  SELECT a.id, a.issue_document_id, a.confirm_document_id, a.driver_id, dr.name AS driver_name, a.trip_id, t.number AS trip_number,
         to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.seq, a.currency_code, a.amount_minor::text AS amount_minor,
         (SELECT COALESCE(sum(e.usd_minor), 0)::text FROM entry_lines e WHERE e.document_id = a.issue_document_id AND e.account = 'advance_pending') AS usd_minor,
         d.hidden_at, (to_jsonb(a) ->> 'denied_at')::timestamptz AS denied_at, a.created_at, author.name AS created_by_name, a.confirmed_at, confirmer.name AS confirmed_by_name
    FROM advances a
    JOIN documents d ON d.company_id = a.company_id AND d.id = a.issue_document_id
    JOIN drivers dr ON dr.company_id = a.company_id AND dr.id = a.driver_id
    LEFT JOIN trips t ON t.company_id = a.company_id AND t.id = a.trip_id
    LEFT JOIN memberships author ON author.company_id = a.company_id AND author.user_id = a.created_by
    LEFT JOIN memberships confirmer ON confirmer.company_id = a.company_id AND confirmer.user_id = a.confirmed_by
   WHERE a.company_id = $1`;

/** What an advance is, in a word. A cancelled one keeps pointing at its hidden issue: that is how it is known. */
const STATUS_SQL: Record<AdvanceStatus, string> = {
  pending: "d.hidden_at IS NULL AND a.confirm_document_id IS NULL",
  confirmed: "d.hidden_at IS NULL AND a.confirm_document_id IS NOT NULL",
  cancelled: "d.hidden_at IS NOT NULL",
};

const toAdvance = (row: AdvanceRow): Advance => ({
  id: row.id,
  documentId: row.issue_document_id,
  driver: { id: idOf(row.driver_id), name: row.driver_name },
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  docDate: row.doc_date,
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  usdMinor: row.usd_minor,
  status: row.hidden_at !== null ? "cancelled" : row.confirm_document_id !== null ? "confirmed" : "pending",
  deniedAt: row.denied_at?.toISOString() ?? null,
  issuedAt: row.created_at.toISOString(),
  issuedBy: row.created_by_name,
  confirmedAt: row.confirmed_at?.toISOString() ?? null,
  confirmedBy: row.confirmed_by_name,
  cancelledAt: row.hidden_at?.toISOString() ?? null,
});

/** An advance of the company; null when it has none by this id (another company's is none). */
export async function advanceOf(db: Queryable, companyId: string, id: string): Promise<Advance | null> {
  const found = await db.query<AdvanceRow>(`${ADVANCES_SQL} AND a.id = $2`, [companyId, id]);
  return found.rows[0] ? toAdvance(found.rows[0]) : null;
}

/** See the top of this file. */
export async function pendingAdvances(db: Queryable, companyId: string, driverId: string | number): Promise<Advance[]> {
  const found = await db.query<AdvanceRow>(`${ADVANCES_SQL} AND a.driver_id = $2 AND ${STATUS_SQL.pending} ORDER BY d.doc_date, d.seq`, [companyId, driverId]);
  return found.rows.map(toAdvance);
}

type StoredAdvance = {
  id: string;
  driver_id: string;
  trip_id: string | null;
  amount_minor: string;
  currency_code: string;
  issue_document_id: string;
  confirm_document_id: string | null;
  /** It pays back what the driver spent of his own. */
  settles: boolean;
  /** The day of the issue the advance points at, and whether that issue is reversed (the advance is cancelled). */
  doc_date: string;
  hidden_at: Date | null;
};

/**
 * An advance of the company with its row locked until the transaction ends: the first step of every request that
 * changes it, so the requests about one advance go one after the other. With `driverId`, only an advance of that
 * driver: another driver's is, from there, no advance at all. The row is locked on its own and its issue is read
 * afterwards: a request that waited here for another one must see the document the other one has just pointed the
 * advance at, and whether it was reversed meanwhile.
 */
export async function lockAdvance(client: pg.PoolClient, companyId: string, id: string, driverId?: string): Promise<StoredAdvance | null> {
  const found = await client.query<Omit<StoredAdvance, "doc_date" | "hidden_at">>(
    // Read through the row as JSON: a database that is still being migrated has no such column (closing.ts, roundTrips).
    `SELECT id, driver_id, trip_id, amount_minor::text AS amount_minor, currency_code, issue_document_id, confirm_document_id, COALESCE((to_jsonb(advances) ->> 'settles')::boolean, false) AS settles
       FROM advances
      WHERE company_id = $1 AND id = $2 AND ($3::bigint IS NULL OR driver_id = $3)
        FOR UPDATE`,
    [companyId, id, driverId ?? null],
  );
  if (!found.rows[0]) return null;
  const issue = await client.query<{ doc_date: string; hidden_at: Date | null }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS doc_date, hidden_at FROM documents WHERE company_id = $1 AND id = $2", [
    companyId,
    found.rows[0].issue_document_id,
  ]);
  return { ...found.rows[0], ...issue.rows[0]! };
}

/**
 * See the top of this file. `not_found` for an advance that is not the company's, `already_hidden` for a cancelled one
 * and for one that no longer points at `documentId` (a correction got in first while this request waited: the
 * document the caller named is hidden already, and the one that replaced it was not what the person asked to cancel),
 * `confirmed` for one whose money is in the wallet, `wrong_status` for one of a trip that is closed when `role` is not
 * the admin's.
 */
export async function cancelAdvance(client: pg.PoolClient, acting: Acting, role: Role, advanceId: string, documentId?: string): Promise<void> {
  const stored = await lockAdvance(client, String(acting.companyId), advanceId);
  if (!stored) throw notFound();
  if (stored.hidden_at !== null || (documentId !== undefined && stored.issue_document_id !== documentId)) throw conflict("already_hidden");
  if (stored.confirm_document_id !== null) throw conflict("confirmed");
  // An advance of a trip its driver has closed is the admin's to cancel.
  if (stored.trip_id !== null) await requireWritableTrip(client, String(acting.companyId), stored.trip_id, role);
  await reverseDocument(client, { ...acting, documentId: stored.issue_document_id });
}

/**
 * The driver `driverId` confirms that he received the advance: Dr his wallet / Cr advance_pending, dated on the
 * current business day, both lines with the rate and the US cents of the issue (the carrying value, not the rate of
 * today). Under the lock of the row of the advance. True when this call wrote the confirmation; false when the
 * advance was confirmed already, whatever `documentId` this call brought: nothing is written then, and the caller
 * answers the advance as it stands. `not_found` for an advance of another driver or company (one answer for both: a
 * driver learns nothing about what is not his), `advance_cancelled` for one whose issue was reversed, `id_conflict`
 * for an id of a document that is taken (a confirmation that was taken back is not brought back: a new one has a new id).
 *
 * `issueDocumentId` is the document of issue the driver was shown: his word is about that amount and no other. An
 * advance that was corrected since (it points at another document now) is not confirmed: `advance_changed`, and the
 * driver looks at what it says now before he confirms.
 */
export async function confirmAdvance(client: pg.PoolClient, acting: Acting, driverId: string, advanceId: string, documentId: string, issueDocumentId: string): Promise<boolean> {
  const companyId = String(acting.companyId);
  const stored = await lockAdvance(client, companyId, advanceId, driverId);
  if (!stored) throw notFound();
  if (stored.confirm_document_id !== null) return false;
  if (stored.hidden_at !== null) throw conflict("advance_cancelled");
  if (stored.issue_document_id !== issueDocumentId) throw conflict("advance_changed");
  if (await documentExists(client, documentId)) throw conflict("id_conflict");
  const issue = (await getDocument(client, companyId, stored.issue_document_id))!;
  const pending = issue.lines.find((line) => line.account === "advance_pending")!;
  const today = businessDay(acting.at, acting.timeZone);
  const value = { currency: pending.currency, unitsPerUsd: pending.unitsPerUsd, driverId };
  await postDocument(client, {
    ...acting,
    id: documentId,
    kind: "advance_confirm",
    docDate: today,
    // Valued by the day the issue was valued by: that is whose rates the lines carry.
    valueDate: issue.valueDate < today ? issue.valueDate : today,
    tripId: issue.tripId,
    truckId: issue.truckId,
    lines: [
      { account: "driver_wallet", ...value, amountMinor: pending.amountMinor, usdMinor: pending.usdMinor },
      { account: "advance_pending", ...value, amountMinor: -pending.amountMinor, usdMinor: -pending.usdMinor },
    ],
  });
  await client.query("UPDATE advances SET confirm_document_id = $3, confirmed_at = $4, confirmed_by = $5 WHERE company_id = $1 AND id = $2", [companyId, advanceId, documentId, acting.at, acting.actor]);
  if (stored.settles) await closeAfterTopUp(client, acting, driverId, advanceId);
  return true;
}

/** Dr advance_pending of the driver / Cr the cash desk, in the currency of the advance. */
const issueLines = (body: AdvanceBody): LineInput[] => [
  { account: "advance_pending", currency: body.currency, amountMinor: BigInt(body.amountMinor), driverId: body.driverId },
  { account: "cash", currency: body.currency, amountMinor: -BigInt(body.amountMinor) },
];

type Place = { id: string; truckId: string } | null;

/** A trip a new advance (or a corrected one) may name: open, and of this very driver. Locked FOR SHARE. */
const requireTripOf = async (client: pg.PoolClient, companyId: string, driverId: number, tripId: number): Promise<Place> => {
  const trip = await requireOpenTrip(client, companyId, tripId);
  if (trip.driverId !== String(driverId)) throw conflict("trip_mismatch");
  return trip;
};

/** The trip the driver is on the road with now, when there is one: what an advance that names no trip is tied to. */
const tripInTransit = async (client: pg.PoolClient, companyId: string, driverId: number): Promise<Place> => {
  const found = await client.query<{ id: string; truck_id: string }>("SELECT id, truck_id FROM trips WHERE company_id = $1 AND driver_id = $2 AND status = 'in_transit' FOR SHARE", [companyId, driverId]);
  return found.rows[0] ? { id: found.rows[0].id, truckId: found.rows[0].truck_id } : null;
};

/**
 * Hands money out: the issue of a new advance, out of the desk of who records it. The route of the owner and the office
 * calls it, and the answer to a request of a driver (money-requests.ts). True when this call wrote it, false when the
 * same request had been written before. `settles`: it pays back what the driver spent of his own, and his "received"
 * closes the wallet (settlements.ts).
 */
export async function issueAdvance(client: pg.PoolClient, who: Acting, body: AdvanceCreateBody, settles = false): Promise<boolean> {
  const companyId = String(who.companyId);
  if (!isDay(body.docDate)) throw badRequest();
  // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
  const again = await getDocument(client, companyId, body.documentId);
  let trip: Place;
  if (again !== null) {
    // The trip the first time found for an advance that names none is the trip of the document it wrote.
    if (body.tripId === undefined) trip = again.tripId === null ? null : { id: again.tripId, truckId: again.truckId! };
    else if (body.tripId === null) trip = null;
    else {
      trip = await findTrip(client, companyId, body.tripId);
      if (!trip) throw notFound();
    }
  } else {
    await requireActive(client, "drivers", companyId, body.driverId);
    await requireCurrency(client, companyId, body.currency);
    if (body.tripId === undefined) trip = await tripInTransit(client, companyId, body.driverId);
    else trip = body.tripId === null ? null : await requireTripOf(client, companyId, body.driverId, body.tripId);
  }
  const posted = await postDocument(client, { ...who, id: body.documentId, kind: "advance_issue", docDate: body.docDate, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null, lines: issueLines(body) });
  if (posted.created) {
    // The form: its own id, and the pointer at its current document of issue.
    const inserted = await client.query(
      `INSERT INTO advances (id, company_id, driver_id, trip_id, amount_minor, currency_code, issue_document_id, created_at, created_by${settles ? ", settles" : ""})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9${settles ? ", true" : ""})
       ON CONFLICT DO NOTHING`,
      [body.id, companyId, body.driverId, trip?.id ?? null, body.amountMinor, body.currency, body.documentId, who.at, who.actor],
    );
    // The id of the advance is taken, by another advance: the document just written is not kept either.
    if (inserted.rowCount !== 1) throw conflict("id_conflict");
    await note(client, who, "advance_issued", { advanceId: body.id });
  } else {
    // The document was there: the request is the same one again only if it is a version of the issue of this very advance.
    const advance = await client.query<{ issue_document_id: string }>("SELECT issue_document_id FROM advances WHERE company_id = $1 AND id = $2", [companyId, body.id]);
    if (!advance.rows[0] || !(await documentVersions(client, companyId, advance.rows[0].issue_document_id)).includes(body.documentId)) throw conflict("id_conflict");
  }
  return posted.created;
}

/**
 * What the database refuses about an advance on its own, should a request get past the checks of the code (two
 * requests at once). The other names of migration 0009 are not here on purpose: a request cannot run into them, so
 * one of them is a fault of the server and is answered as one (advances_new_check, advances_company_fixed,
 * advances_immutable, advances_origin_fixed, advances_confirmation_fixed,
 * advances_correction_only, advances_confirm_once, advances_confirm_hidden, advances_confirm_pointed,
 * advances_confirm_left, advances_issue_mirror, advances_confirm_mirror, advances_confirmed_check,
 * advances_confirmed_by_check, advances_documents_differ_check, advances_issue_kind_check, advances_confirm_kind_check,
 * advances_issue_document_fkey, advances_confirm_document_fkey, advances_confirmed_by_fkey, advances_created_by_fkey).
 */
export const ADVANCE_CONSTRAINTS: Record<string, Refusal> = {
  advances_pkey: conflict("id_conflict"),
  advances_company_id_key: conflict("id_conflict"),
  advances_issue_document_key: conflict("id_conflict"),
  advances_confirm_document_key: conflict("id_conflict"),
  advances_driver_fkey: notFound(),
  advances_trip_fkey: notFound(),
  // A trip of another driver (its driver was changed while the request was on its way).
  advances_trip_driver_fkey: conflict("trip_mismatch"),
  advances_currency_fkey: badRequest(),
  advances_amount_check: badRequest(),
  // The driver confirmed while a cancellation or a correction was on its way, and the other way round.
  advances_issue_confirmed: conflict("confirmed"),
  advances_confirmed_fixed: conflict("confirmed"),
  advances_issue_cancelled: conflict("advance_cancelled"),
};

const CONSTRAINTS: Record<string, Refusal> = { ...DOCUMENT_CONSTRAINTS, ...ADVANCE_CONSTRAINTS };

export type AdvanceRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** The advances and the wallets of the drivers of the signed-in member's company. Every query here is bound to that company and to no other. */
export async function registerAdvances(app: FastifyInstance, options: AdvanceRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireCashier = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !ADVANCE_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const cashiers = { onRequest: [app.authenticate, requireCashier] };
  // An office member with a desk records too, through his desk (desks.ts); correcting and cancelling stays with the cashiers.
  const recorders = deskHolders(app, pool);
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

  /** What the forms of the pages need: the last day a document may carry, and the day through which the periods are closed. */
  const settingsOf = async (companyId: string) => {
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    return { today: businessDay(now(), timeZone), closedThrough: settings.rows[0]?.closed_through ?? null };
  };

  const shown = async (db: Queryable, companyId: string, id: string): Promise<Advance> => {
    const advance = await advanceOf(db, companyId, id);
    // The id is used by something that is not an advance of this company.
    if (!advance) throw conflict("id_conflict");
    return advance;
  };

  // -------------------------------------------------------------------------------------------------------------
  // Advances

  // The advances that stand, newest first: of one driver, of one status ("cancelled" is the only way to see those).
  app.get<{ Querystring: AdvancesQuery }>("/api/advances", { ...cashiers, schema: { querystring: ADVANCES_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { driverId, status, before } = request.query;
    const limit = request.query.limit === undefined ? ADVANCES_PAGE_SIZE : Number(request.query.limit);
    const beforeDay = before?.slice(0, 10);
    if ((beforeDay !== undefined && !isDay(beforeDay)) || limit > ADVANCES_PAGE_MAX) return reply.code(400).send({ error: "bad_request" });

    const params: unknown[] = [companyId];
    const bind = (value: unknown): string => `$${params.push(value)}`;
    let where = ` AND ${status === undefined ? "d.hidden_at IS NULL" : STATUS_SQL[status]}`;
    if (driverId !== undefined) where += ` AND a.driver_id = ${bind(driverId)}`;
    if (before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(beforeDay)}::date, ${bind(before.slice(11))}::bigint)`;
    // One more than the page: whether there is a page after it.
    const result = await pool.query<AdvanceRow>(`${ADVANCES_SQL}${where} ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`, params);
    const page = result.rows.slice(0, limit);
    const last = page.at(-1);
    return { advances: page.map(toAdvance), nextBefore: result.rows.length > limit && last ? `${last.doc_date}:${last.seq}` : null };
  });

  app.post<{ Body: AdvanceCreateBody }>("/api/advances", { ...recorders, schema: { body: ADVANCE_CREATE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const result = await act(request, reply, async (client) => {
      const created = await issueAdvance(client, acting(request), body);
      return { created, advance: await shown(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ advance: result.advance });
  });

  // The correction of an advance that is not confirmed: the issue is reversed, a new one is written, the advance is
  // changed and pointed at it. Whatever changes (the driver, the trip, the day, the currency, the amount) goes this
  // way: the document of the journal says all of it.
  app.put<{ Params: { id: string }; Body: AdvanceBody }>("/api/advances/:id", { ...cashiers, schema: { params: ADVANCE_PARAMS, body: ADVANCE_EDIT_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const { id } = request.params;
    const advance = await act(request, reply, async (client) => {
      const who = acting(request);
      if (!isDay(body.docDate)) throw badRequest();
      const stored = await lockAdvance(client, companyId, id);
      if (!stored) throw notFound();
      const tripId = body.tripId ?? null;

      if (stored.issue_document_id === body.documentId) {
        // The advance points at this document already: the same correction, asked for again. It is compared with
        // what it wrote, through the document it replaced.
        const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, body.documentId]);
        if (!previous.rows[0]) throw conflict("id_conflict");
        const trip = tripId === null ? null : await findTrip(client, companyId, tripId);
        if (tripId !== null && !trip) throw notFound();
        await replaceDocument(client, { ...who, documentId: previous.rows[0].id, document: { id: body.documentId, docDate: body.docDate, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null, lines: issueLines(body) } });
        return shown(client, companyId, id);
      }
      if (stored.hidden_at !== null) throw conflict("already_hidden");
      // The money is in the wallet: the admin takes the confirmation back first.
      if (stored.confirm_document_id !== null) throw conflict("confirmed");
      // An advance of a trip its driver has closed is the admin's to correct (held FOR SHARE, like the trip it goes to).
      if (stored.trip_id !== null) await requireWritableTrip(client, companyId, stored.trip_id, request.auth!.role);

      const sameDriver = String(body.driverId) === stored.driver_id;
      const sameTrip = sameDriver && (tripId === null ? null : String(tripId)) === stored.trip_id;
      // Nothing was changed: nothing is written.
      if (sameTrip && body.docDate === stored.doc_date && body.currency === stored.currency_code && body.amountMinor === stored.amount_minor) return shown(client, companyId, id);

      // An advance of a closed period keeps its day: its correction is dated today by the journal, and a request
      // that asks for another day is told so instead of being half obeyed.
      const days = await correctionDays(client, { ...who, documentId: stored.issue_document_id, docDate: body.docDate });
      if (days.fromClosedPeriod && body.docDate !== stored.doc_date) throw conflict("period_closed");
      // What the correction changes must be allowed now; what it leaves as it was is not asked again.
      if (!sameDriver) await requireActive(client, "drivers", companyId, body.driverId);
      if (body.currency !== stored.currency_code) await requireCurrency(client, companyId, body.currency);
      let trip: Place = null;
      if (tripId !== null) {
        trip = sameTrip ? await findTrip(client, companyId, tripId) : await requireTripOf(client, companyId, body.driverId, tripId);
        if (!trip) throw notFound();
      }
      // A replacement is a new document: an id that is taken is taken by something else. Said before anything is written.
      if (await documentExists(client, body.documentId)) throw conflict("id_conflict");
      const replaced = await replaceDocument(client, {
        ...who,
        documentId: stored.issue_document_id,
        document: { id: body.documentId, docDate: body.docDate, tripId: trip?.id ?? null, truckId: trip?.truckId ?? null, lines: issueLines(body) },
      });
      if (!replaced.created) throw conflict("id_conflict");
      await client.query("UPDATE advances SET issue_document_id = $3, driver_id = $4, trip_id = $5, amount_minor = $6, currency_code = $7, denied_at = NULL WHERE company_id = $1 AND id = $2", [
        companyId,
        id,
        body.documentId,
        body.driverId,
        trip?.id ?? null,
        body.amountMinor,
        body.currency,
      ]);
      return shown(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { advance };
  });

  // Cancellation, only while the advance is not confirmed: the issue is reversed, and the advance stays pointing at
  // it. That is how it is known as cancelled.
  app.post<{ Params: { id: string } }>("/api/advances/:id/cancel", { ...cashiers, schema: { params: ADVANCE_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const advance = await act(request, reply, async (client) => {
      await cancelAdvance(client, acting(request), request.auth!.role, id);
      return shown(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { advance };
  });

  // The admin takes a confirmation back: its document is reversed, and the advance waits for the driver again (so a
  // mistaken issue can then be corrected or cancelled). The wallet goes down by the advance, below zero if the money
  // is spent already: that is allowed, and it is what the books then say.
  app.post<{ Params: { id: string } }>("/api/advances/:id/unconfirm", { ...adminOnly, schema: { params: ADVANCE_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const advance = await act(request, reply, async (client) => {
      const stored = await lockAdvance(client, companyId, id);
      if (!stored) throw notFound();
      if (stored.confirm_document_id === null) throw conflict("not_confirmed");
      // The advance lets go of the confirmation first; the database then lets the confirmation be reversed, and
      // checks at commit that it was.
      await client.query("UPDATE advances SET confirm_document_id = NULL, confirmed_at = NULL, confirmed_by = NULL WHERE company_id = $1 AND id = $2", [companyId, id]);
      if (stored.settles) await reopenAfterTopUp(client, acting(request), id);
      await reverseDocument(client, { ...acting(request), documentId: stored.confirm_document_id });
      return shown(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { advance };
  });

  // -------------------------------------------------------------------------------------------------------------
  // Wallets

  type DriverRow = { id: string; name: string; is_active: boolean; has_account: boolean; can_confirm: boolean; trip_id: string | null; trip_number: number | null };

  /** The cards of the drivers of a company ($1), each with the trip it is on the road with. */
  const DRIVERS_SQL = `
    SELECT d.id, d.name, d.is_active, d.user_id IS NOT NULL AS has_account, COALESCE(m.is_active AND m.role = 'driver', false) AS can_confirm,
           t.id AS trip_id, t.number AS trip_number
      FROM drivers d
      LEFT JOIN memberships m ON m.company_id = d.company_id AND m.user_id = d.user_id
      LEFT JOIN trips t ON t.company_id = d.company_id AND t.driver_id = d.id AND t.status = 'in_transit'
     WHERE d.company_id = $1`;

  const toDriver = (row: DriverRow): WalletDriver => ({
    id: idOf(row.id),
    name: row.name,
    isActive: row.is_active,
    hasAccount: row.has_account,
    canConfirm: row.can_confirm,
    trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  });

  // Every driver with the money on his hands: the cards in use, and any other that still holds or awaits something.
  // The totals are those of the drivers listed, in US cents: what the wallets are worth at today's reference rates,
  // and what the journal carries the advances that wait for a confirmation at.
  app.get("/api/drivers/wallets", cashiers, async (request) => {
    const companyId = request.auth!.company.id;
    const settings = await settingsOf(companyId);
    const cards = await pool.query<DriverRow>(`${DRIVERS_SQL} ORDER BY d.is_active DESC, lower(d.name), d.id`, [companyId]);
    const wallets = await walletsOf(pool, companyId, settings.today);
    const holds = (wallet: Wallet | undefined): wallet is Wallet => wallet !== undefined && (wallet.balances.length > 0 || wallet.pending.length > 0);
    const drivers = cards.rows
      .filter((card) => card.is_active || holds(wallets.get(card.id)))
      .map((card) => ({ driver: toDriver(card), wallet: wallets.get(card.id) ?? emptyWallet() }));
    let net = 0n;
    let pending = 0n;
    for (const item of drivers) {
      net += BigInt(item.wallet.netUsdMinor);
      pending += BigInt(item.wallet.pendingUsdMinor);
    }
    return { ...settings, drivers, totals: { netUsdMinor: net.toString(), pendingUsdMinor: pending.toString() } };
  });

  // The page of a driver: the wallet, the advances that wait for his confirmation (oldest first) and what moved in
  // the wallet (newest first; `before` asks for the page after).
  app.get<{ Params: { id: string }; Querystring: WalletQuery }>("/api/drivers/:id/wallet", { ...cashiers, schema: { params: ID_PARAMS, querystring: WALLET_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((limit !== undefined && limit > MOVEMENTS_PAGE_MAX) || (request.query.before !== undefined && !isDay(request.query.before.slice(0, 10)))) return reply.code(400).send({ error: "bad_request" });
    const card = await pool.query<DriverRow>(`${DRIVERS_SQL} AND d.id = $2`, [companyId, id]);
    // A driver of another company is, from here, no driver at all.
    if (!card.rows[0]) return reply.code(404).send({ error: "not_found" });
    const settings = await settingsOf(companyId);
    return {
      ...settings,
      driver: toDriver(card.rows[0]),
      wallet: (await walletsOf(pool, companyId, settings.today, id)).get(id) ?? emptyWallet(),
      advances: await pendingAdvances(pool, companyId, id),
      ...(await walletMovements(pool, companyId, id, { limit, before: request.query.before })),
    };
  });

  // The driver handed money back: Dr the cash desk / Cr his wallet, at the reference rate of the day. Any driver of
  // the company, in use or not (one who has left still brings back what he held), and whatever the wallet holds: it
  // may go below zero.
  app.post<{ Params: { id: string }; Body: ReturnBody }>("/api/drivers/:id/returns", { ...recorders, schema: { params: ID_PARAMS, body: RETURN_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const { id } = request.params;
    const result = await act(request, reply, async (client) => {
      if (!isDay(body.docDate)) throw badRequest();
      const card = await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, id]);
      if (card.rowCount !== 1) throw notFound();
      // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
      if (!(await documentExists(client, body.documentId))) await requireCurrency(client, companyId, body.currency);
      const amount = BigInt(body.amountMinor);
      const posted = await postDocument(client, {
        ...acting(request),
        id: body.documentId,
        kind: "wallet_return",
        docDate: body.docDate,
        lines: [
          { account: "cash", currency: body.currency, amountMinor: amount },
          { account: "driver_wallet", currency: body.currency, amountMinor: -amount, driverId: id },
        ],
      });
      return { created: posted.created, movement: (await movementOf(client, companyId, id, body.documentId))! };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ movement: result.movement });
  });
}
