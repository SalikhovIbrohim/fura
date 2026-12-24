import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { businessDay, isDay } from "./days.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireCurrency } from "./forms.js";
import { JournalError, MIRROR_CHANNELS, accountTotalsBy, documentVersions, getDocument, postDocument, replaceDocument, reverseDocument, usdMinorOf, type Acting, type LineInput, type PostedDocument } from "./journal.js";
import { endCoupons } from "./coupons.js";
import { endMoneyRequests } from "./money-requests.js";
import { note, noteTripClosed } from "./notify.js";
import { endPaymentRequests } from "./requests.js";
import { requireArrival } from "./road.js";
import { pendingClaimOf } from "./driver-money.js";
import { driverStep, requireSettled } from "./settlements.js";
import { NoRateError, rateOn } from "./rates.js";
import { ID_PARAMS, MAX_MINOR, Refusal, badRequest, change, idOf, notFound } from "./reference.js";
import { ODOMETER, SALARY, TRIP_NUMBER_MAX, tripOf, type TripStatus } from "./trips.js";

/**
 * The end of a trip, and the driver's salary. The driver presses "close the trip" and says the odometer; the owner
 * looks at what the trip holds and confirms it. The confirmation accrues the salary of the trip and revalues the
 * wallet of its driver; the salary is then paid from the cash desk or offset with what the driver still holds. See
 * docs/spec.md, sections 5 to 7 and 10, and docs/data-model.md, 5.3, 5.4 and 6 ("Зарплата", "Переоценка остатка").
 *
 * THE STEPS OF A TRIP (trips.ts takes it from "created" to "in_transit")
 *
 *   in_transit -> closed_by_driver   `closeOwnTrip` (the driver of the session: driver.ts) and POST /api/trips/:id/close
 *     (the owner or the admin, for a driver who cannot: the phone is lost). The odometer at the end is asked, and is
 *     not below the one at the start; a trip whose start is still empty is not closed (409 `odometer_start_missing`:
 *     the start is entered first). `closed_by` says who did it. Nothing is posted: the event "trip_closed" goes to
 *     the queue of the mirrors with the trip, and a notification for every owner to `notifications`, in the same
 *     transaction. The trip no longer counts as the one in transit, so the driver and the truck can leave on a new
 *     trip at once.
 *
 *   closed_by_driver -> confirmed    POST /api/trips/:id/confirm (the owner or the admin), ONE transaction:
 *     1. `salaryMinor` of the request, when given, replaces the salary of the trip: the owner may change it as he confirms.
 *     2. The salary is accrued, unless it is nothing: a document of kind "salary_accrual" dated on the business day,
 *        about the trip and its truck: Dr expense (the system category "salary"; the trip and its truck; no driver:
 *        nobody paid it from a wallet) / Cr driver_payable (the driver; the trip), both in dollars. The trip points
 *        at it. A salary of nothing writes no document and leaves the pointer empty.
 *     3. The wallet of the driver is revalued (`revalueWallet`).
 *     Expenses that still wait for a proof and advances the driver has not confirmed do not stop it: the page of
 *     the trip shows both (docs/spec.md, section 9; an advance that waits is money that is not in the wallet yet).
 *
 * ASKED TWICE. The row of the trip is locked for every step, so two requests go one after the other, and the second
 * finds the trip where the first left it. A confirmation of a trip that is confirmed already answers the trip as it
 * stands (200) when it can be the request that confirmed it: it names the accrual the trip points at (or an earlier
 * version of it) and asks for no other salary than that accrual carries, or the trip has no accrual and the request
 * asks for no salary. Any other is 409 `already_confirmed`: other ids, and the same ids with another salary (the
 * answer was lost and the owner changed the salary before he pressed again). The database would refuse a second
 * accrual on its own (one accrual that stands per trip: the journal answers `duplicate`), and that too is answered
 * `already_confirmed`.
 *
 * THE REVALUATION OF A WALLET (`revalueWallet`)
 *
 *   One document of kind "revaluation" dated on the business day. For every currency of the wallet but the dollar:
 *   the balance through that day at the reference rate of that day (`rateOn`: the rate of the day, or of the nearest
 *   earlier one) is what the journal should carry it at; a line of driver_wallet with no amount carries the
 *   difference from what it does carry, and the exchange difference of the company balances the document (no trip:
 *   the revaluation of a balance belongs to the company, docs/data-model.md, 5.4). A currency the driver holds
 *   nothing of any more, but which still carries cents, is revalued to nothing. No document when nothing differs. A
 *   revaluation is never reversed; a wrong one is corrected by the next.
 *
 * THE SALARY TO PAY is a balance of the journal: minus the sum of the US cents of driver_payable of the driver, in
 * dollars always. What takes it down:
 *   a payout from the cash desk  POST /api/drivers/:id/salary/payouts   kind "salary_payout": Dr driver_payable / Cr cash
 *   an offset with the wallet    POST /api/drivers/:id/salary/offsets   kind "salary_offset": Dr driver_payable / Cr driver_wallet
 * in any currency of the company, valued at the reference rate of its day; the line of driver_payable is the balancing
 * one (2 560 000.00 UZS at 12 800 pays 200.00). Neither is held to what is owed: paid above it, the balance goes below
 * zero and the driver owes the company, which the next accrual takes off. Neither has a form of its own: a wrong one
 * is cancelled and recorded anew. A payout is cancelled from the list of the cash desk (cash.ts), an offset by its
 * own route here.
 *
 * THE SALARY OF A CONFIRMED TRIP is corrected by the admin alone: PUT /api/trips/:id/salary. The accrual is replaced
 * through the journal and the trip pointed at the new document; corrected to nothing, the accrual is reversed and the
 * pointer emptied; corrected from nothing, a new accrual is written. The status of the trip does not depend on any
 * of it.
 *
 * THE ORDER OF THE LOCKS. The confirmation: the row of the driver (FOR NO KEY UPDATE: his wallet is about to be
 * revalued, and what his own forms, a return and an offset do to it waits, as they hold that row FOR SHARE), then the
 * row of the trip (FOR UPDATE), then the documents. Every form that names a driver and a trip takes them in that
 * order. Closing, and the correction of a salary: the row of the trip (FOR UPDATE), which waits for every form that
 * is being written against the trip (they hold it FOR SHARE).
 */

const CASH_ROLES: readonly Role[] = ["admin", "owner"];

/** How many entries of a salary a page holds unless asked, and at most. */
export const SALARY_PAGE_SIZE = 50;
export const SALARY_PAGE_MAX = 200;
/** How many of his trips a driver is shown unless asked, and at most. */
export const MY_TRIPS_PAGE_SIZE = 20;
export const MY_TRIPS_PAGE_MAX = 100;

/** The driver's: with `noLocation` the end has no place (road.ts), and `checked` says he has looked at what was asked about. */
export const DRIVER_CLOSE_BODY = {
  type: "object",
  required: ["odometerEndKm"],
  additionalProperties: false,
  properties: { odometerEndKm: ODOMETER, noLocation: { type: "boolean" }, checked: { type: "boolean" } },
} as const;
export type DriverCloseBody = { odometerEndKm: number; noLocation?: boolean; checked?: boolean };
export const CLOSE_BODY = { type: "object", required: ["odometerEndKm"], additionalProperties: false, properties: { odometerEndKm: ODOMETER } } as const;
// The ids of the two documents the confirmation may write, made by the client: pressed twice, confirmed once.
const CONFIRM_BODY = {
  type: "object",
  required: ["salaryDocumentId", "revaluationDocumentId"],
  additionalProperties: false,
  properties: { salaryDocumentId: UUID, revaluationDocumentId: UUID, salaryMinor: SALARY },
} as const;
const SALARY_BODY = { type: "object", required: ["salaryMinor", "documentId"], additionalProperties: false, properties: { salaryMinor: SALARY, documentId: UUID } } as const;
const PAYMENT_BODY = {
  type: "object",
  required: ["documentId", "docDate", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { documentId: UUID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT },
} as const;
const OFFSET_PARAMS = { type: "object", required: ["id", "documentId"], properties: { id: ID_PARAMS.properties.id, documentId: UUID } } as const;
export const SALARY_BEFORE_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{1,18}$";
export const SALARY_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" }, before: { type: "string", pattern: SALARY_BEFORE_PATTERN } },
} as const;

type ConfirmBody = { salaryDocumentId: string; revaluationDocumentId: string; salaryMinor?: string };
type SalaryBody = { salaryMinor: string; documentId: string };
type PaymentBody = { documentId: string; docDate: string; currency: string; amountMinor: string };

type Queryable = pg.Pool | pg.PoolClient;

/** A salary of a body as the column takes it; one above what the reference lists take is no salary. */
function salaryOfBody(text: string): string {
  if (BigInt(text) > BigInt(MAX_MINOR)) throw badRequest();
  return text;
}

// ---------------------------------------------------------------------------------------------------------------
// Closing

type OnTheRoad = { id: string; odometer_start_km: number | null };

/** Closes a trip that is on the road, its row locked by the caller: see the top of this file. */
async function close(client: pg.PoolClient, acting: Acting, trip: OnTheRoad, odometerEndKm: number): Promise<void> {
  // The distance of the trip is the one figure nobody can enter afterwards: both readings, or the trip stays open.
  if (trip.odometer_start_km === null) throw conflict("odometer_start_missing");
  if (odometerEndKm < trip.odometer_start_km) throw conflict("odometer_below_start");
  await client.query("UPDATE trips SET status = 'closed_by_driver', closed_at = $3, closed_by = $4, odometer_end_km = $5 WHERE company_id = $1 AND id = $2", [acting.companyId, trip.id, acting.at, acting.actor, odometerEndKm]);
  // Closing posts no document, so the mirrors are told of the trip itself.
  await client.query(
    `INSERT INTO outbox_messages (company_id, channel, event, trip_id, next_try_at, created_at, created_by)
     SELECT $1, channel, 'trip_closed', $2, $3, $3, $4 FROM unnest($5::text[]) AS channel`,
    [acting.companyId, trip.id, acting.at, acting.actor, [...MIRROR_CHANNELS]],
  );
  // The owners are told that the trip waits for them: a row each, delivered by the worker after the commit (notify.ts).
  await noteTripClosed(client, acting, trip.id);
  await endMoneyRequests(client, acting, trip.id);
  await endPaymentRequests(client, acting, trip.id);
  await endCoupons(client, acting, trip.id);
  await openNextTrip(client, acting, trip.id);
  // The office is told when he is back with money to hand over.
  const driver = await client.query<{ driver_id: string }>("SELECT driver_id FROM trips WHERE company_id = $1 AND id = $2", [acting.companyId, trip.id]);
  const { step } = await driverStep(client, String(acting.companyId), driver.rows[0]!.driver_id, businessDay(acting.at, acting.timeZone));
  if (step === "give") await note(client, acting, "rest_to_take", { tripId: trip.id });
}

/** Whether the company works in rounds from Tashkent to Tashkent (company_settings.round_trips). */
export async function roundTrips(db: Queryable, companyId: string | number): Promise<boolean> {
  // Read through the row as JSON: a server started against a database that is still being migrated (the tests of the
  // migrations do it) finds no such column, and that is a company that does not work in rounds yet.
  return (await db.query<{ round_trips: boolean | null }>("SELECT (to_jsonb(s) ->> 'round_trips')::boolean AS round_trips FROM company_settings s WHERE company_id = $1", [companyId])).rows[0]?.round_trips ?? false;
}

/**
 * The trip after this one (docs/spec.md, section 17): a trip ends in Tashkent, and the next one is opened at once for
 * the same truck and driver, "created", with no salary, when the company works in rounds (company_settings.round_trips). It goes on the road when the driver enters the odometer as he
 * leaves Tashkent (driver.ts, POST /api/me/trip/start) or when the owner starts it. Not opened when the truck or the
 * driver already has a trip that is "created": the owner has planned the next round himself.
 */
async function openNextTrip(client: pg.PoolClient, acting: Acting, tripId: string): Promise<void> {
  if (!(await roundTrips(client, acting.companyId))) return;
  await client.query(
    `INSERT INTO trips (company_id, created_by, number, truck_id, driver_id, salary_minor)
     SELECT t.company_id, $3, (SELECT COALESCE(max(number), 0) + 1 FROM trips WHERE company_id = $1), t.truck_id, t.driver_id, 0
       FROM trips t
      WHERE t.company_id = $1 AND t.id = $2
        AND (SELECT COALESCE(max(number), 0) + 1 FROM trips WHERE company_id = $1) <= $4
        AND NOT EXISTS (SELECT 1 FROM trips o WHERE o.company_id = $1 AND o.status = 'created' AND (o.truck_id = t.truck_id OR o.driver_id = t.driver_id))`,
    [acting.companyId, tripId, acting.actor, TRIP_NUMBER_MAX],
  );
}

/**
 * The driver closes the trip he is on the road with. `driverId` is the driver of the session (driver.ts). Answers
 * the id of the trip. 409 `no_trip` when he has none on the road: closed a second time, there is nothing to close.
 */
export async function closeOwnTrip(client: pg.PoolClient, acting: Acting, driverId: string, body: DriverCloseBody): Promise<string> {
  // The row of the trip, locked: the forms that are being written against it are waited for, and a second closing
  // that waited here finds no trip on the road.
  const found = await client.query<OnTheRoad>("SELECT id, odometer_start_km FROM trips WHERE company_id = $1 AND driver_id = $2 AND status = 'in_transit' FOR UPDATE", [acting.companyId, driverId]);
  const trip = found.rows[0];
  if (!trip) throw conflict("no_trip");
  if (trip.odometer_start_km === null) throw conflict("odometer_start_missing");
  await close(client, acting, trip, await requireArrival(client, acting, { id: trip.id, startKm: trip.odometer_start_km }, driverId, body));
  return trip.id;
}

/**
 * The owner or the admin closes a trip for its driver. 404 for a trip that is not the company's, 409 `wrong_status`
 * for one that is not on the road; except that the same request sent again (the same member, the same odometer, the
 * trip still waiting for its confirmation) is answered quietly with the trip as it stands.
 */
export async function closeTripFor(client: pg.PoolClient, acting: Acting, tripId: string, odometerEndKm: number): Promise<void> {
  const found = await client.query<OnTheRoad & { status: TripStatus; odometer_end_km: number | null; closed_by: string | null }>("SELECT id, status, odometer_start_km, odometer_end_km, closed_by FROM trips WHERE company_id = $1 AND id = $2 FOR UPDATE", [acting.companyId, tripId]);
  const trip = found.rows[0];
  if (!trip) throw notFound();
  // The same request again (its answer was lost on the way): the trip stands closed by this very member with this
  // very reading, and nothing is written or told to the mirrors a second time.
  if (trip.status === "closed_by_driver" && trip.odometer_end_km === odometerEndKm && acting.actor !== null && trip.closed_by === String(acting.actor)) return;
  if (trip.status !== "in_transit") throw conflict("wrong_status");
  await close(client, acting, trip, odometerEndKm);
}

// ---------------------------------------------------------------------------------------------------------------
// The revaluation of a wallet

/**
 * Revalues the wallet of a driver on a day: see the top of this file. `documentId` is the id the document gets.
 * Answers the document, or null when there was nothing to correct. The caller holds the row of the driver, so what
 * the balance is read as is what it is when the document is written.
 */
export async function revalueWallet(client: pg.PoolClient, acting: Acting, driverId: string | number, documentId: string, day: string): Promise<PostedDocument | null> {
  // Every currency that ever moved in the wallet, with a row even when its lines sum to nothing: a balance of no
  // amount may still carry cents. By the documents dated on that day or before it.
  const balances = (await accountTotalsBy(client, acting.companyId, { account: "driver_wallet", driverId, groupBy: "driver", through: day })).filter((balance) => balance.currency !== "USD");
  if (balances.length === 0) return null;
  const known = await client.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies WHERE code = ANY($1::text[])", [balances.map((balance) => balance.currency)]);
  const exponents = new Map(known.rows.map((row) => [row.code, row.minor_exponent]));
  const lines: LineInput[] = [];
  for (const balance of balances) {
    let target = 0n;
    if (balance.amountMinor !== 0n) {
      let rate: string;
      try {
        rate = await rateOn(client, acting.companyId, balance.currency, day);
      } catch (error) {
        if (error instanceof NoRateError) throw conflict("no_rate");
        throw error;
      }
      target = usdMinorOf(balance.amountMinor, rate, exponents.get(balance.currency)!);
    }
    const difference = target - balance.usdMinor;
    // The line has no amount: it carries the cents alone, at the rate of the day (the journal puts it there).
    if (difference !== 0n) lines.push({ account: "driver_wallet", currency: balance.currency, amountMinor: 0n, usdMinor: difference, driverId });
  }
  if (lines.length === 0) return null;
  // The exchange difference of the company is what is left of the lines of the wallet (nothing, when they cancel).
  const posted = await postDocument(client, { ...acting, id: documentId, kind: "revaluation", docDate: day, lines: [...lines, { account: "fx_difference", currency: "USD", balancing: true }] });
  return posted.document;
}

// ---------------------------------------------------------------------------------------------------------------
// The accrual of the salary, and the confirmation

type SalaryTrip = { id: string; truckId: string; driverId: string };

/** Dr expense (the salary; the trip and its truck) / Cr the salary to pay (the driver; the trip), in dollars. */
const accrualLines = (trip: SalaryTrip, categoryId: string, salaryMinor: string): LineInput[] => [
  { account: "expense", currency: "USD", amountMinor: BigInt(salaryMinor), categoryId, tripId: trip.id, truckId: trip.truckId },
  { account: "driver_payable", currency: "USD", amountMinor: -BigInt(salaryMinor), driverId: trip.driverId, tripId: trip.id },
];

/** The category the system accrues salaries in: every company has one, and it cannot be switched off. */
async function salaryCategory(client: pg.PoolClient, companyId: string): Promise<string> {
  const found = await client.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'salary'", [companyId]);
  if (!found.rows[0]) throw new Error(`Company ${companyId} has no expense category for salaries`);
  return found.rows[0].id;
}

/** Writes the accrual of the salary of a trip: a new document, dated on `docDate`. A second one that stands is `already_confirmed`. */
async function accrue(client: pg.PoolClient, acting: Acting, trip: SalaryTrip, salaryMinor: string, documentId: string, docDate: string): Promise<void> {
  const companyId = String(acting.companyId);
  // A new document: an id that is taken is taken by something else. Said before anything is written.
  if (await documentExists(client, documentId)) throw conflict("id_conflict");
  try {
    await postDocument(client, { ...acting, id: documentId, kind: "salary_accrual", docDate, tripId: trip.id, truckId: trip.truckId, lines: accrualLines(trip, await salaryCategory(client, companyId), salaryMinor) });
  } catch (error) {
    // One accrual that stands per trip: the database keeps it whatever got past the lock of the trip.
    if (error instanceof JournalError && error.code === "duplicate" && error.constraint === "documents_salary_trip_key") throw conflict("already_confirmed");
    throw error;
  }
}

type LockedTrip = { id: string; status: TripStatus; truck_id: string; driver_id: string; salary_minor: string; salary_document_id: string | null };

const LOCK_TRIP_SQL = "SELECT id, status, truck_id, driver_id, salary_minor::text AS salary_minor, salary_document_id FROM trips WHERE company_id = $1 AND id = $2 FOR UPDATE";

/** What a confirmation did: whether this call confirmed the trip, and the documents the confirmation wrote (null: none was needed). */
export type Confirmation = { confirmed: boolean; salaryDocumentId: string | null; revaluationDocumentId: string | null };

/** The owner confirms a trip its driver has closed: see the top of this file. */
export async function confirmTrip(client: pg.PoolClient, acting: Acting, tripId: string, body: ConfirmBody): Promise<Confirmation> {
  const companyId = String(acting.companyId);
  if (body.salaryDocumentId === body.revaluationDocumentId) throw badRequest();
  const asked = body.salaryMinor === undefined ? null : salaryOfBody(body.salaryMinor);

  // Before any lock: who drives the trip (that is fixed once it has left "created") and whether there is anything
  // to confirm. A trip that is still open is answered here, so nothing is held for it.
  const seen = await client.query<{ driver_id: string; status: TripStatus }>("SELECT driver_id, status FROM trips WHERE company_id = $1 AND id = $2", [companyId, tripId]);
  if (!seen.rows[0]) throw notFound();
  if (seen.rows[0].status === "created" || seen.rows[0].status === "in_transit") throw conflict("wrong_status");
  // The driver first: his wallet is revalued below, and nothing may move in it meanwhile. His own forms, a return of
  // money and an offset hold this row FOR SHARE and are waited for; a second confirmation of a trip of his waits here.
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [companyId, seen.rows[0].driver_id]);
  const trip = (await client.query<LockedTrip>(LOCK_TRIP_SQL, [companyId, tripId])).rows[0]!;

  if (trip.status === "confirmed") {
    // Asked again. The same request, when it can be the one that confirmed the trip: it is answered with what stands.
    let same: boolean;
    if (trip.salary_document_id === null) same = asked === null || BigInt(asked) === 0n;
    else {
      same = (await documentVersions(client, companyId, trip.salary_document_id)).includes(body.salaryDocumentId);
      // The accrual it names, with another salary than that accrual carries: not the request that wrote it. (The
      // answer was lost, the owner changed the salary and pressed again: he is told that the trip is confirmed, not
      // shown a trip with the first salary as though the second had been taken.)
      if (same && asked !== null) {
        const accrued = (await getDocument(client, companyId, body.salaryDocumentId))?.lines.find((line) => line.account === "driver_payable");
        same = accrued !== undefined && -accrued.amountMinor === BigInt(asked);
      }
    }
    if (!same) throw conflict("already_confirmed");
    const revaluation = await getDocument(client, companyId, body.revaluationDocumentId);
    return { confirmed: false, salaryDocumentId: trip.salary_document_id, revaluationDocumentId: revaluation?.kind === "revaluation" ? revaluation.id : null };
  }

  // A record of money the driver says he received still waits: whether it is in his wallet is not known yet.
  if (await pendingClaimOf(client, companyId, trip.driver_id)) throw conflict("claim_pending");
  const today = businessDay(acting.at, acting.timeZone);
  // In rounds the driver has handed everything back first; a difference the owner has not decided about stops any trip.
  await requireSettled(client, companyId, trip.driver_id, today, await roundTrips(client, companyId));
  const salaryMinor = asked ?? trip.salary_minor;
  if (await documentExists(client, body.revaluationDocumentId)) throw conflict("id_conflict");
  let salaryDocumentId: string | null = null;
  if (BigInt(salaryMinor) > 0n) {
    await accrue(client, acting, { id: trip.id, truckId: trip.truck_id, driverId: trip.driver_id }, salaryMinor, body.salaryDocumentId, today);
    salaryDocumentId = body.salaryDocumentId;
  }
  await client.query("UPDATE trips SET status = 'confirmed', confirmed_at = $3, confirmed_by = $4, salary_minor = $5, salary_document_id = $6, salary_kind = $7 WHERE company_id = $1 AND id = $2", [
    companyId,
    trip.id,
    acting.at,
    acting.actor,
    salaryMinor,
    salaryDocumentId,
    salaryDocumentId === null ? null : "salary_accrual",
  ]);
  const revaluation = await revalueWallet(client, acting, trip.driver_id, body.revaluationDocumentId, today);
  await note(client, acting, "trip_confirmed", { tripId: trip.id });
  return { confirmed: true, salaryDocumentId, revaluationDocumentId: revaluation?.id ?? null };
}

/**
 * The admin corrects the salary of a confirmed trip: see the top of this file. `documentId` is the id of the accrual
 * the correction writes (none is written when the salary goes to nothing). Asked again with the same id and the same
 * salary it writes nothing; a request that changes nothing writes nothing either.
 */
export async function correctSalary(client: pg.PoolClient, acting: Acting, tripId: string, body: SalaryBody): Promise<void> {
  const companyId = String(acting.companyId);
  const salaryMinor = salaryOfBody(body.salaryMinor);
  const trip = (await client.query<LockedTrip>(LOCK_TRIP_SQL, [companyId, tripId])).rows[0];
  if (!trip) throw notFound();
  // Until the trip is confirmed nothing is accrued: its salary is a field of the trip (PATCH /api/trips/:id).
  if (trip.status !== "confirmed") throw conflict("wrong_status");
  const place = { id: trip.id, truckId: trip.truck_id, driverId: trip.driver_id };
  const pointer = async (documentId: string | null) =>
    client.query("UPDATE trips SET salary_minor = $3, salary_document_id = $4, salary_kind = $5 WHERE company_id = $1 AND id = $2", [companyId, trip.id, salaryMinor, documentId, documentId === null ? null : "salary_accrual"]);

  if (trip.salary_document_id === body.documentId) {
    // The trip points at this document already: the same correction, asked for again.
    if (trip.salary_minor !== salaryMinor) throw conflict("id_conflict");
    return;
  }
  if (BigInt(salaryMinor) === 0n) {
    // To nothing: the accrual is reversed and the trip lets go of it.
    if (trip.salary_document_id !== null) await reverseDocument(client, { ...acting, documentId: trip.salary_document_id });
    if (trip.salary_document_id !== null || trip.salary_minor !== salaryMinor) await pointer(null);
    return;
  }
  if (trip.salary_document_id === null) {
    // From nothing: a new accrual, on the business day.
    await accrue(client, acting, place, salaryMinor, body.documentId, businessDay(acting.at, acting.timeZone));
    await pointer(body.documentId);
    return;
  }
  if (trip.salary_minor === salaryMinor) return;
  if (await documentExists(client, body.documentId)) throw conflict("id_conflict");
  // The accrual keeps its day: only the amount is corrected (one of a closed period is dated today by the journal).
  const current = (await getDocument(client, companyId, trip.salary_document_id))!;
  const replaced = await replaceDocument(client, {
    ...acting,
    documentId: trip.salary_document_id,
    document: { id: body.documentId, docDate: current.docDate, tripId: trip.id, truckId: trip.truck_id, lines: accrualLines(place, await salaryCategory(client, companyId), salaryMinor) },
  });
  if (!replaced.created) throw conflict("id_conflict");
  await pointer(body.documentId);
}

// ---------------------------------------------------------------------------------------------------------------
// The salary of a driver, as the API shows it

/**
 * The salary of a driver in US cents, all from the journal. `accruedUsdMinor` is what the accruals that stand say,
 * `paidUsdMinor` what was paid from the cash desk and offset with the wallet, `payableUsdMinor` what is left to pay:
 * minus the sum of the lines of driver_payable that name him. Below zero it is what the driver owes the company (he
 * was paid above what was accrued, or a salary was corrected below what was paid); the next accrual takes it off.
 */
export type Salary = { accruedUsdMinor: string; paidUsdMinor: string; payableUsdMinor: string };

export const noSalary = (): Salary => ({ accruedUsdMinor: "0", paidUsdMinor: "0", payableUsdMinor: "0" });

/** The salaries of the drivers of a company by the id of the driver (as text), or of one driver. A driver nothing was ever accrued to or paid is not in the map. */
export async function salariesOf(db: Queryable, companyId: string, driverId?: string | number): Promise<Map<string, Salary>> {
  // An accrual and its reversal come to nothing together, so no filter on hidden documents is needed: a reversal is
  // counted with the kind of what it reverses.
  const result = await db.query<{ driver_id: string; accrued: string; payable: string }>(
    `SELECT l.driver_id,
            COALESCE(-sum(l.usd_minor) FILTER (WHERE COALESCE(target.kind, d.kind) = 'salary_accrual'), 0)::text AS accrued,
            (-sum(l.usd_minor))::text AS payable
       FROM entry_lines l
       JOIN documents d ON d.id = l.document_id
       LEFT JOIN documents target ON target.id = d.reverses_document_id
      WHERE l.company_id = $1 AND l.account = 'driver_payable' AND ($2::bigint IS NULL OR l.driver_id = $2)
      GROUP BY l.driver_id`,
    [companyId, driverId ?? null],
  );
  return new Map(
    result.rows.map((row) => [row.driver_id, { accruedUsdMinor: row.accrued, paidUsdMinor: (BigInt(row.accrued) - BigInt(row.payable)).toString(), payableUsdMinor: row.payable }]),
  );
}

/** The salary of one driver. */
export async function salaryOf(db: Queryable, companyId: string, driverId: string | number): Promise<Salary> {
  return (await salariesOf(db, companyId, driverId)).get(String(driverId)) ?? noSalary();
}

/** `wallet_difference`: what a driver did not bring back, or brought above it, that the owner put on his salary (settlements.ts). */
export type SalaryKind = "salary_accrual" | "salary_payout" | "salary_offset" | "wallet_difference";
const SALARY_KINDS: readonly SalaryKind[] = ["salary_accrual", "salary_payout", "salary_offset", "wallet_difference"];

/**
 * An entry of the salary of a driver: a document that stands. `usdMinor` is what it did to the salary to pay, signed
 * US cents: plus for an accrual, minus for a payout and an offset. `currency` and `amountMinor` are the money that
 * left the cash desk or the wallet (above zero; null on an accrual), `trip` the trip an accrual is for. `createdBy`
 * is the name of who recorded it (null: the system).
 */
export type SalaryEntry = {
  documentId: string;
  kind: SalaryKind;
  docDate: string;
  usdMinor: string;
  currency: string | null;
  amountMinor: string | null;
  trip: { id: number; number: number; truckPlate: string } | null;
  createdAt: string;
  createdBy: string | null;
  /** The entry was cancelled: only on the answer to a payout or an offset sent again after its cancellation (the lists hold what stands). */
  cancelled: boolean;
};

type EntryRow = {
  id: string;
  seq: string;
  kind: SalaryKind;
  doc_date: string;
  usd_minor: string;
  currency: string | null;
  amount_minor: string | null;
  trip_id: string | null;
  trip_number: number | null;
  plate: string | null;
  created_at: Date;
  created_by_name: string | null;
  hidden_at: Date | null;
};

/** The documents of the salary of a driver ($2) of a company ($1), of the kinds $3: each with its line of the salary to pay and with what it paid. */
const ENTRIES_SQL = `
  SELECT d.id, d.seq, d.kind, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, (-owed.usd_minor)::text AS usd_minor,
         paid.currency, (-paid.amount_minor)::text AS amount_minor,
         d.trip_id, t.number AS trip_number, k.plate, d.created_at, author.name AS created_by_name, d.hidden_at
    FROM documents d
    JOIN LATERAL (
           SELECT sum(l.usd_minor) AS usd_minor FROM entry_lines l
            WHERE l.document_id = d.id AND l.account = 'driver_payable' AND l.driver_id = $2
           HAVING count(*) > 0
         ) owed ON true
    LEFT JOIN LATERAL (
           SELECT l.currency_code AS currency, sum(l.amount_minor) AS amount_minor FROM entry_lines l
            WHERE l.document_id = d.id AND l.account IN ('cash', 'driver_wallet')
            GROUP BY l.currency_code ORDER BY l.currency_code LIMIT 1
         ) paid ON true
    LEFT JOIN trips t ON t.company_id = d.company_id AND t.id = d.trip_id
    LEFT JOIN trucks k ON k.company_id = d.company_id AND k.id = d.truck_id
    LEFT JOIN memberships author ON author.company_id = d.company_id AND author.user_id = d.created_by
   WHERE d.company_id = $1 AND d.kind = ANY($3::text[])`;

const toEntry = (row: EntryRow): SalaryEntry => ({
  documentId: row.id,
  kind: row.kind,
  docDate: row.doc_date,
  usdMinor: row.usd_minor,
  currency: row.currency,
  amountMinor: row.amount_minor,
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number!, truckPlate: row.plate! },
  createdAt: row.created_at.toISOString(),
  createdBy: row.created_by_name,
  cancelled: row.hidden_at !== null,
});

/**
 * The entries of the salary of a driver that stand, newest first: the accruals by trip, the payouts and the offsets.
 * `before` is `nextBefore` of the page before; `nextBefore` is null on the last page.
 */
export async function salaryEntries(db: Queryable, companyId: string, driverId: string | number, options: { limit?: number; before?: string } = {}): Promise<{ entries: SalaryEntry[]; nextBefore: string | null }> {
  const limit = options.limit ?? SALARY_PAGE_SIZE;
  const params: unknown[] = [companyId, driverId, [...SALARY_KINDS]];
  const bind = (value: unknown): string => `$${params.push(value)}`;
  let where = " AND d.hidden_at IS NULL";
  if (options.before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(options.before.slice(0, 10))}::date, ${bind(options.before.slice(11))}::bigint)`;
  // One more than the page: whether there is a page after it.
  const result = await db.query<EntryRow>(`${ENTRIES_SQL}${where} ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`, params);
  const page = result.rows.slice(0, limit);
  const last = page.at(-1);
  return { entries: page.map(toEntry), nextBefore: result.rows.length > limit && last ? `${last.doc_date}:${last.seq}` : null };
}

/** The entry a document is in the salary of a driver, standing or cancelled; null when it is none of his, or not of these kinds. */
async function entryOf(db: Queryable, companyId: string, driverId: string | number, documentId: string, kinds: readonly SalaryKind[] = SALARY_KINDS): Promise<SalaryEntry | null> {
  const result = await db.query<EntryRow>(`${ENTRIES_SQL} AND d.id = $4`, [companyId, driverId, [...kinds], documentId]);
  return result.rows[0] ? toEntry(result.rows[0]) : null;
}

/**
 * A trip as its driver sees it in the list of his own: the number, the truck, the days, where it stands, the odometer.
 * `salaryMinor` is the salary accrued for it, US cents out of the journal, once the trip is confirmed (null before).
 * `expensesCount` and `expensesUsdMinor` are what he himself paid from his wallet on the trip, `exchangesCount` the
 * exchanges he made on it. No income, no profit, no expense of the cash desk: those are not his to see.
 */
export type MyTripSummary = {
  id: number;
  number: number;
  truckPlate: string;
  status: TripStatus;
  startedOn: string | null;
  closedAt: string | null;
  confirmedAt: string | null;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
  salaryMinor: string | null;
  expensesCount: number;
  expensesUsdMinor: string;
  exchangesCount: number;
};

type MyTripRow = {
  id: string;
  number: number;
  plate: string;
  status: TripStatus;
  started_on: string | null;
  closed_at: Date | null;
  confirmed_at: Date | null;
  odometer_start_km: number | null;
  odometer_end_km: number | null;
  salary_minor: string | null;
  expenses_count: number;
  expenses_usd_minor: string;
  exchanges_count: number;
};

const MY_TRIPS_SQL = `
  SELECT t.id, t.number, k.plate, t.status, to_char(t.started_on, 'YYYY-MM-DD') AS started_on, t.closed_at, t.confirmed_at,
         t.odometer_start_km, t.odometer_end_km,
         CASE WHEN t.status = 'confirmed' THEN
           (SELECT COALESCE(-sum(l.usd_minor), 0)::text FROM entry_lines l WHERE l.company_id = t.company_id AND l.trip_id = t.id AND l.account = 'driver_payable')
         END AS salary_minor,
         (SELECT count(*)::int FROM expenses e JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
           WHERE e.company_id = t.company_id AND e.trip_id = t.id AND e.paid_from = 'wallet' AND e.driver_id = t.driver_id AND d.hidden_at IS NULL) AS expenses_count,
         (SELECT COALESCE(sum(l.usd_minor), 0)::text FROM entry_lines l
           WHERE l.company_id = t.company_id AND l.trip_id = t.id AND l.account = 'expense' AND l.driver_id = t.driver_id) AS expenses_usd_minor,
         (SELECT count(*)::int FROM exchanges x JOIN documents d ON d.company_id = x.company_id AND d.id = x.document_id
           WHERE x.company_id = t.company_id AND x.trip_id = t.id AND d.hidden_at IS NULL) AS exchanges_count
    FROM trips t
    JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
   WHERE t.company_id = $1 AND t.driver_id = $2`;

const toMyTrip = (row: MyTripRow): MyTripSummary => ({
  id: idOf(row.id),
  number: row.number,
  truckPlate: row.plate,
  status: row.status,
  startedOn: row.started_on,
  closedAt: row.closed_at?.toISOString() ?? null,
  confirmedAt: row.confirmed_at?.toISOString() ?? null,
  odometerStartKm: row.odometer_start_km,
  odometerEndKm: row.odometer_end_km,
  salaryMinor: row.salary_minor,
  expensesCount: row.expenses_count,
  expensesUsdMinor: row.expenses_usd_minor,
  exchangesCount: row.exchanges_count,
});

/** The trips of a driver, newest first. */
export async function driverTrips(db: Queryable, companyId: string, driverId: string, limit = MY_TRIPS_PAGE_SIZE): Promise<MyTripSummary[]> {
  return (await db.query<MyTripRow>(`${MY_TRIPS_SQL} ORDER BY t.id DESC LIMIT $3`, [companyId, driverId, limit])).rows.map(toMyTrip);
}

/** One trip of a driver; null when it is not a trip of his. */
export async function driverTrip(db: Queryable, companyId: string, driverId: string, tripId: string): Promise<MyTripSummary | null> {
  const found = await db.query<MyTripRow>(`${MY_TRIPS_SQL} AND t.id = $3`, [companyId, driverId, tripId]);
  return found.rows[0] ? toMyTrip(found.rows[0]) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// The routes of the owner and the admin

/** What the database refuses on its own about a trip that is being closed or confirmed, should a request get past the checks of the code. */
export const CLOSING_CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  trips_status_step: conflict("wrong_status"),
  // The odometer at the end below the one at the start (the start was raised while the request was on its way).
  trips_odometer_check: conflict("odometer_below_start"),
  trips_salary_document_key: conflict("id_conflict"),
};

export type ClosingRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

/** Closing and confirming the trips of the signed-in member's company, and the salaries of its drivers. Every query here is bound to that company and to no other. */
export async function registerClosing(app: FastifyInstance, options: ClosingRoutesOptions) {
  const { pool, now, timeZone } = options;

  const requireCashier = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !CASH_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const cashiers = { onRequest: [app.authenticate, requireCashier] };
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
      CLOSING_CONSTRAINTS,
    );

  /** What the forms of the pages need: the last day a document may carry, and the day through which the periods are closed. */
  const settingsOf = async (companyId: string) => {
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    return { today: businessDay(now(), timeZone), closedThrough: settings.rows[0]?.closed_through ?? null };
  };

  // -------------------------------------------------------------------------------------------------------------
  // The trip

  // The owner or the admin closes a trip for its driver, who cannot (the phone is lost): in_transit -> closed_by_driver.
  app.post<{ Params: { id: string }; Body: { odometerEndKm: number } }>("/api/trips/:id/close", { ...cashiers, schema: { params: ID_PARAMS, body: CLOSE_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const trip = await act(request, reply, async (client) => {
      await closeTripFor(client, acting(request), id, request.body.odometerEndKm);
      return (await tripOf(client, companyId, id))!;
    });
    if (reply.sent) return reply;
    return { trip };
  });

  // The owner confirms: closed_by_driver -> confirmed, the salary accrued and the wallet of the driver revalued, in
  // one transaction. Asked again by the same request it answers the trip as it stands.
  app.post<{ Params: { id: string }; Body: ConfirmBody }>("/api/trips/:id/confirm", { ...cashiers, schema: { params: ID_PARAMS, body: CONFIRM_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const result = await act(request, reply, async (client) => {
      const confirmation = await confirmTrip(client, acting(request), id, request.body);
      return { confirmation, trip: (await tripOf(client, companyId, id))! };
    });
    if (reply.sent || !result) return reply;
    return { trip: result.trip, salaryDocumentId: result.confirmation.salaryDocumentId, revaluationDocumentId: result.confirmation.revaluationDocumentId };
  });

  // The admin corrects the salary of a confirmed trip.
  app.put<{ Params: { id: string }; Body: SalaryBody }>("/api/trips/:id/salary", { ...adminOnly, schema: { params: ID_PARAMS, body: SALARY_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const trip = await act(request, reply, async (client) => {
      await correctSalary(client, acting(request), id, request.body);
      return (await tripOf(client, companyId, id))!;
    });
    if (reply.sent) return reply;
    return { trip };
  });

  // -------------------------------------------------------------------------------------------------------------
  // The salaries

  type DriverRow = { id: string; name: string; is_active: boolean };

  // Every driver with his salary: the cards in use, and any other something was ever accrued to or paid. The total
  // is what is left to pay to all of them together (what a driver owes takes it down).
  app.get("/api/drivers/salaries", cashiers, async (request) => {
    const companyId = request.auth!.company.id;
    const cards = await pool.query<DriverRow>("SELECT id, name, is_active FROM drivers WHERE company_id = $1 ORDER BY is_active DESC, lower(name), id", [companyId]);
    const salaries = await salariesOf(pool, companyId);
    const drivers = cards.rows.filter((card) => card.is_active || salaries.has(card.id)).map((card) => ({ driver: { id: idOf(card.id), name: card.name, isActive: card.is_active }, salary: salaries.get(card.id) ?? noSalary() }));
    const payable = drivers.reduce((sum, item) => sum + BigInt(item.salary.payableUsdMinor), 0n);
    return { ...(await settingsOf(companyId)), drivers, totals: { payableUsdMinor: payable.toString() } };
  });

  // The salary of a driver: what was accrued, what was paid, what is left, and the entries behind the figures
  // (newest first; `before` asks for the page after).
  app.get<{ Params: { id: string }; Querystring: { limit?: string; before?: string } }>("/api/drivers/:id/salary", { ...cashiers, schema: { params: ID_PARAMS, querystring: SALARY_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
    if ((limit !== undefined && limit > SALARY_PAGE_MAX) || (request.query.before !== undefined && !isDay(request.query.before.slice(0, 10)))) return reply.code(400).send({ error: "bad_request" });
    const card = await pool.query<DriverRow>("SELECT id, name, is_active FROM drivers WHERE company_id = $1 AND id = $2", [companyId, id]);
    // A driver of another company is, from here, no driver at all.
    if (!card.rows[0]) return reply.code(404).send({ error: "not_found" });
    return {
      ...(await settingsOf(companyId)),
      driver: { id: idOf(card.rows[0].id), name: card.rows[0].name, isActive: card.rows[0].is_active },
      salary: await salaryOf(pool, companyId, id),
      ...(await salaryEntries(pool, companyId, id, { limit, before: request.query.before })),
    };
  });

  /**
   * A payout from the cash desk, or an offset with the wallet of the driver: Dr the salary to pay, in dollars, the
   * balancing line / Cr what paid it, in its currency at the reference rate of the day. Any driver of the company, in
   * use or not (one who has left is still paid), and whatever is owed to him: the balance may go below zero.
   */
  const pay = (path: string, kind: "salary_payout" | "salary_offset") =>
    app.post<{ Params: { id: string }; Body: PaymentBody }>(path, { ...cashiers, schema: { params: ID_PARAMS, body: PAYMENT_BODY } }, async (request, reply) => {
      const companyId = request.auth!.company.id;
      const body = request.body;
      const { id } = request.params;
      const result = await act(request, reply, async (client) => {
        if (!isDay(body.docDate)) throw badRequest();
        // Held until the document is written: a confirmation of a trip of his, which revalues the wallet, waits.
        const card = await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, id]);
        if (card.rowCount !== 1) throw notFound();
        // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
        if (!(await documentExists(client, body.documentId))) await requireCurrency(client, companyId, body.currency);
        const amount = BigInt(body.amountMinor);
        const from: LineInput = kind === "salary_payout" ? { account: "cash", currency: body.currency, amountMinor: -amount } : { account: "driver_wallet", currency: body.currency, amountMinor: -amount, driverId: id };
        const posted = await postDocument(client, { ...acting(request), id: body.documentId, kind, docDate: body.docDate, lines: [{ account: "driver_payable", currency: "USD", balancing: true, driverId: id }, from] });
        return { created: posted.created, entry: (await entryOf(client, companyId, id, body.documentId))!, salary: await salaryOf(client, companyId, id) };
      });
      if (reply.sent || !result) return reply;
      return reply.code(result.created ? 201 : 200).send({ entry: result.entry, salary: result.salary });
    });

  pay("/api/drivers/:id/salary/payouts", "salary_payout");
  pay("/api/drivers/:id/salary/offsets", "salary_offset");

  // An offset is cancelled here (it is no operation of the cash desk, whose list cancels a payout): the document is
  // reversed, the money is back in the wallet and the salary is owed again. A wrong one is cancelled and recorded anew.
  app.post<{ Params: { id: string; documentId: string } }>("/api/drivers/:id/salary/offsets/:documentId/cancel", { ...cashiers, schema: { params: OFFSET_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id, documentId } = request.params;
    const salary = await act(request, reply, async (client) => {
      const card = await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, id]);
      if (card.rowCount !== 1) throw notFound();
      // Only an offset of this very driver: anything else is, from here, no document at all.
      const offset = await entryOf(client, companyId, id, documentId, ["salary_offset"]);
      if (!offset) throw notFound();
      await reverseDocument(client, { ...acting(request), documentId });
      return salaryOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { salary };
  });
}
