import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { businessDay, isDay } from "./days.js";
import { heldBy, usdOf } from "./driver-money.js";
import { LITERS, categoryRule, driverCategories, recordDriverExpense, requireDriverCategory, saveFuel, toMyExpense, tripInTransit, type DriverCategoryOption, type MyExpense } from "./expenses.js";
import { expenseRowOf } from "./expense-view.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireActive, requireCurrency, ODOMETER } from "./forms.js";
import { postDocument, type Acting } from "./journal.js";
import { askForShortfall, dropShortfall } from "./money-requests.js";
import { note } from "./notify.js";
import { Refusal, askToCheck, badRequest, change, notFound } from "./reference.js";
import { ODOMETER_JUMP_KM, lastOdometer } from "./road.js";
import { payArrival, tankDebts, type TankDebt } from "./tank.js";
import { requireDriver, sessionDriver, type SessionDriver } from "./wallet.js";

/**
 * Requests for payment (docs/spec.md, section 17; docs/data-model.md, 5.5, `payment_requests`). For a category whose
 * `driver_mode` is 'request' (the fuel, the crossing of Kazakhstan) the driver does not pay from his wallet: he asks.
 * The owner approves or refuses; an approved request says how much to transfer and in what currency; once the owner
 * has transferred it he says "paid", and that writes an expense of the trip paid from the cash desk (an ordinary
 * `cash_expense` with its row in `expenses` and, for a category with the fuel fields, its litres and odometer). From
 * then on it is an expense of the desk like any other: the owner corrects and cancels it in the cash desk.
 *
 * THE DRIVER (his session; 403 for anybody else)
 *   GET  /api/me/request-options            the categories he may ask for on the trip he is on the road with
 *   GET  /api/me/payment-requests           his requests, newest first (the last 50)
 *   POST /api/me/payment-requests           { id, categoryId, currency, amountMinor, litersMilli?, odometerKm? }
 *     On the trip he is on the road with (409 `no_trip`), in a category of mode 'request' tied to trips (409
 *     `category_not_allowed`); the litres and the odometer exactly when the category has the fuel fields (400). The
 *     same id sent again answers the request as it stands.
 *   POST /api/me/payment-requests/:id/cancel   a request of his that is not paid yet (409 `wrong_status`).
 *   POST /api/me/payment-requests/:id/pay      { documentId, expenseId, amountMinor, litersMilli?, checked? }
 *     approved -> paid from his own wallet (driver.ts has the route; docs/spec.md, section 20).
 *
 * THE OWNER AND THE ADMIN
 *   GET  /api/payment-requests?status=pending|approved|rejected|cancelled|paid   (default: pending and approved)
 *   POST /api/payment-requests/:id/approve   pending -> approved
 *   POST /api/payment-requests/:id/reject    pending or approved -> rejected
 *   POST /api/payment-requests/:id/pay       { documentId, expenseId, docDate, currency?, amountMinor?, litersMilli? }
 *     approved -> paid: the expense of the desk, for the amount and currency asked unless the owner says what he
 *     really paid. The same documentId again on a paid request answers it as it stands.
 *   A step from the wrong status is 409 `wrong_status`.
 *
 * INTERMEDIARIES (the passage through Uzbekistan; migration 0017)
 *   A category of mode 'supplier' is not asked for: an intermediary paid on the way, and the driver writes it down
 *   with POST /api/me/payment-requests and a `supplierId` (an active intermediary of the list; the category must be of
 *   mode 'supplier', and a `supplierId` on any other category is 409 `category_not_allowed`). The record stays
 *   'pending': the debt to that intermediary. GET /api/me/request-options lists these categories under
 *   `supplierCategories` and the intermediaries under `suppliers`.
 *   GET  /api/supplier-debts                 the owner: per intermediary, the records not paid yet and their sums
 *                                            and, under `tank`, the diesel of the tank bought on credit (tank.ts)
 *   POST /api/suppliers/:id/pay              { docDate, items: [{ requestId, documentId, expenseId }], tank?: [{ moveId, documentId }] }
 *     The owner pays the intermediary at once for the records he names (each pending, of that intermediary): each
 *     becomes an expense of its trip paid from the cash desk, as `pay` above, in one transaction.
 *   The ordinary list (GET /api/payment-requests) leaves the records of intermediaries out.
 *   The commission of a dispatcher (migration 0030, load-parts.ts) is such a record with its load. The driver is not
 *   shown it, and is not offered a dispatcher as an intermediary.
 */

export const REQUEST_STATUSES = ["pending", "approved", "rejected", "cancelled", "paid"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

const DECIDERS: readonly Role[] = ["admin", "owner"];

/** A request as the API shows it. Amounts are decimal strings of minor units. */
export type PaymentRequest = {
  id: string;
  status: RequestStatus;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  category: { id: number; nameRu: string; nameUz: string };
  /** The intermediary the record is owed to; null on an ordinary request. */
  supplier: { id: number; name: string } | null;
  currency: string;
  amountMinor: string;
  litersMilli: string | null;
  odometerKm: number | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  /** The expense of the desk that paid it, and what it says now (null while not paid). */
  expenseId: string | null;
};

type RequestRow = {
  id: string;
  status: RequestStatus;
  driver_id: string;
  driver_name: string;
  trip_id: string;
  trip_number: number;
  plate: string;
  category_id: string;
  name_ru: string;
  name_uz: string;
  supplier_id: string | null;
  supplier_name: string | null;
  currency_code: string;
  amount_minor: string;
  liters_milli: string | null;
  odometer_km: number | null;
  created_at: Date;
  decided_at: Date | null;
  decided_by_name: string | null;
  expense_id: string | null;
};

const REQUESTS_SQL = `
  SELECT r.id, r.status, r.driver_id, dr.name AS driver_name, r.trip_id, t.number AS trip_number, k.plate,
         r.category_id, c.name_ru, c.name_uz, s.id AS supplier_id, s.name AS supplier_name, r.currency_code, r.amount_minor::text AS amount_minor,
         r.liters_milli::text AS liters_milli, r.odometer_km, r.created_at, r.decided_at, m.name AS decided_by_name, r.expense_id
    FROM payment_requests r
    JOIN drivers dr ON dr.company_id = r.company_id AND dr.id = r.driver_id
    JOIN trips t ON t.company_id = r.company_id AND t.id = r.trip_id
    JOIN trucks k ON k.company_id = r.company_id AND k.id = r.truck_id
    JOIN expense_categories c ON c.company_id = r.company_id AND c.id = r.category_id
    LEFT JOIN suppliers s ON s.company_id = r.company_id AND s.id = (to_jsonb(r) ->> 'supplier_id')::bigint
    LEFT JOIN memberships m ON m.company_id = r.company_id AND m.user_id = r.decided_by
   WHERE r.company_id = $1`;

const toRequest = (row: RequestRow): PaymentRequest => ({
  id: row.id,
  status: row.status,
  driver: { id: Number(row.driver_id), name: row.driver_name },
  trip: { id: Number(row.trip_id), number: row.trip_number, truckPlate: row.plate },
  category: { id: Number(row.category_id), nameRu: row.name_ru, nameUz: row.name_uz },
  supplier: row.supplier_id === null ? null : { id: Number(row.supplier_id), name: row.supplier_name! },
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  litersMilli: row.liters_milli,
  odometerKm: row.odometer_km,
  createdAt: row.created_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  decidedBy: row.decided_by_name,
  expenseId: row.expense_id,
});

type Queryable = pg.Pool | pg.PoolClient;

async function requestOf(db: Queryable, companyId: string, id: string): Promise<PaymentRequest | null> {
  const row = (await db.query<RequestRow>(`${REQUESTS_SQL} AND r.id = $2`, [companyId, id])).rows[0];
  return row ? toRequest(row) : null;
}

const CREATE_BODY = {
  type: "object",
  required: ["id", "categoryId", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { id: UUID, categoryId: { type: "integer", minimum: 1 }, supplierId: { type: "integer", minimum: 1 }, currency: CURRENCY, amountMinor: AMOUNT, litersMilli: LITERS, odometerKm: ODOMETER, checked: { type: "boolean" } },
} as const;
const PAY_BODY = {
  type: "object",
  required: ["documentId", "expenseId", "docDate"],
  additionalProperties: false,
  properties: { documentId: UUID, expenseId: UUID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT, litersMilli: LITERS },
} as const;
const UUID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const LIST_QUERY = { type: "object", additionalProperties: false, properties: { status: { type: "string", enum: REQUEST_STATUSES } } } as const;

type CreateBody = { id: string; categoryId: number; supplierId?: number; currency: string; amountMinor: string; litersMilli?: string; odometerKm?: number; checked?: boolean };
type PayBody = { documentId: string; expenseId: string; docDate: string; currency?: string; amountMinor?: string; litersMilli?: string };

export const REQUEST_CONSTRAINTS: Record<string, Refusal> = {
  payment_requests_status_step: conflict("wrong_status"),
  payment_requests_immutable: conflict("wrong_status"),
  payment_requests_pkey: conflict("id_conflict"),
};
const CONSTRAINTS: Record<string, Refusal> = { ...DOCUMENT_CONSTRAINTS, ...REQUEST_CONSTRAINTS };

/** A litre dearer than this (three dollars) is asked about, US cents. */
const LITER_USD_MINOR = 300n;
/** More than this is asked about when nobody has said what the tanks of the truck hold. */
const TANKS_UNKNOWN_LITERS = 1_500;
/** What was paid further than this from what the owner agreed to is asked about, per cent. */
const PAID_APART_PERCENT = 20n;

/** Whether the litres are more than the tanks of the truck hold. */
export async function aboveTanks(client: Queryable, companyId: string, truckId: string, litersMilli: string): Promise<boolean> {
  const truck = await client.query<{ tank_liters: number | null }>("SELECT tank_liters FROM trucks WHERE company_id = $1 AND id = $2", [companyId, truckId]);
  return BigInt(litersMilli) > BigInt(truck.rows[0]?.tank_liters ?? TANKS_UNKNOWN_LITERS) * 1000n;
}

/**
 * What the driver's form asks about before a request is written; only a request that carries `checked` is asked (an
 * entry kept in the phone without a connection has been made already). An odometer below the last one of the trip is
 * no reading of it (409 `odometer_below`); the rest is confirmed once more (409 `check`): more litres than the tanks
 * hold (`liters`), a litre above three dollars (`price`), a jump of the odometer (`odometer`), a second crossing on
 * the same trip (`again`).
 */
async function checkRequest(client: pg.PoolClient, acting: Acting, trip: { id: string; truckId: string }, body: CreateBody): Promise<void> {
  if (body.checked === undefined) return;
  const companyId = String(acting.companyId);
  if (body.litersMilli === undefined || body.odometerKm === undefined) {
    const before = await client.query("SELECT 1 FROM payment_requests WHERE company_id = $1 AND trip_id = $2 AND category_id = $3 AND status NOT IN ('rejected', 'cancelled') LIMIT 1", [companyId, trip.id, body.categoryId]);
    askToCheck([before.rowCount !== 0 && "again"], body.checked);
    return;
  }
  const last = await lastOdometer(client, companyId, trip.id);
  if (body.odometerKm < last) throw conflict("odometer_below");
  const usd = await usdOf(client, companyId, body.currency, BigInt(body.amountMinor), businessDay(acting.at, acting.timeZone));
  askToCheck(
    [
      (await aboveTanks(client, companyId, trip.truckId, body.litersMilli)) && "liters",
      usd * 1000n > LITER_USD_MINOR * BigInt(body.litersMilli) && "price",
      last > 0 && body.odometerKm - last > ODOMETER_JUMP_KM && "odometer",
    ],
    body.checked,
  );
}

/** The driver asks: see the top of this file. Answers the request and whether this call wrote it. */
export async function createRequest(client: pg.PoolClient, acting: Acting, driver: SessionDriver, body: CreateBody): Promise<{ created: boolean; request: PaymentRequest }> {
  const companyId = String(acting.companyId);
  const existing = await client.query<{ driver_id: string }>("SELECT driver_id FROM payment_requests WHERE id = $1", [body.id]);
  if (existing.rows[0]) {
    if (existing.rows[0].driver_id !== String(driver.id)) throw conflict("id_conflict");
    return { created: false, request: (await requestOf(client, companyId, body.id))! };
  }
  const trip = await tripInTransit(client, companyId, driver.id, true);
  if (!trip) throw conflict("no_trip");
  const rule = await requireDriverCategory(client, companyId, body.categoryId, body.supplierId === undefined ? "request" : "supplier");
  if (!rule.scopeTrip) throw conflict("category_not_allowed");
  if (body.supplierId !== undefined) await requireActive(client, "suppliers", companyId, body.supplierId);
  const fuel = body.litersMilli !== undefined || body.odometerKm !== undefined;
  if (rule.hasFuelFields !== (body.litersMilli !== undefined && body.odometerKm !== undefined) || (!rule.hasFuelFields && fuel)) throw badRequest();
  await requireCurrency(client, companyId, body.currency);
  await checkRequest(client, acting, trip, body);
  await client.query(
    `INSERT INTO payment_requests (id, company_id, driver_id, trip_id, truck_id, category_id, supplier_id, currency_code, amount_minor, liters_milli, odometer_km, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [body.id, companyId, driver.id, trip.id, trip.truckId, body.categoryId, body.supplierId ?? null, body.currency, body.amountMinor, body.litersMilli ?? null, body.odometerKm ?? null, acting.at, acting.actor],
  );
  // A record of an intermediary is a debt: it waits for nobody's word.
  if (body.supplierId === undefined) await note(client, acting, "request_new", { paymentRequestId: body.id });
  return { created: true, request: (await requestOf(client, companyId, body.id))! };
}

type Locked = { id: string; status: RequestStatus; driver_id: string; trip_id: string; truck_id: string; category_id: string; supplier_id: string | null; load_id: string | null; currency_code: string; amount_minor: string; liters_milli: string | null; odometer_km: number | null; expense_id: string | null };

async function lockRequest(client: pg.PoolClient, companyId: string, id: string): Promise<Locked> {
  const found = await client.query<Locked>(
    "SELECT id, status, driver_id, trip_id, truck_id, category_id, supplier_id, load_id, currency_code, amount_minor::text AS amount_minor, liters_milli::text AS liters_milli, odometer_km, expense_id FROM payment_requests WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, id],
  );
  if (!found.rows[0]) throw notFound();
  return found.rows[0];
}

/** A step of the decision: pending -> approved, pending | approved -> rejected, pending -> cancelled (the driver). Asked again in the status it leads to, it answers quietly. */
async function step(client: pg.PoolClient, acting: Acting, id: string, to: "approved" | "rejected" | "cancelled", from: readonly RequestStatus[], driverId?: string): Promise<PaymentRequest> {
  const companyId = String(acting.companyId);
  // The driver before the request: what his wallet lacks is weighed below, one approval after the other.
  await client.query("SELECT 1 FROM drivers d JOIN payment_requests r ON r.company_id = d.company_id AND r.driver_id = d.id WHERE r.company_id = $1 AND r.id = $2 FOR NO KEY UPDATE OF d", [companyId, id]);
  const locked = await lockRequest(client, companyId, id);
  if (driverId !== undefined && locked.driver_id !== driverId) throw notFound();
  if (locked.status !== to) {
    if (!from.includes(locked.status)) throw conflict("wrong_status");
    await client.query("UPDATE payment_requests SET status = $3, decided_at = $4, decided_by = $5 WHERE company_id = $1 AND id = $2", [companyId, id, to, acting.at, acting.actor]);
    // The driver pays himself; what an intermediary paid takes nothing from his wallet.
    if (to !== "approved") await dropShortfall(client, acting, id);
    else if (locked.supplier_id === null) await askForShortfall(client, acting, { id, driverId: locked.driver_id, tripId: locked.trip_id, categoryId: locked.category_id, currency: locked.currency_code, amountMinor: locked.amount_minor });
    if (to !== "cancelled" && locked.supplier_id === null) await note(client, acting, to === "approved" ? "request_approved" : "request_rejected", { paymentRequestId: id });
  }
  return (await requestOf(client, companyId, id))!;
}

export type DriverPayBody = { documentId: string; expenseId: string; amountMinor: string; litersMilli?: string; checked?: boolean };

/**
 * The driver has paid what the owner agreed to: an expense of the trip from his wallet, today, in the currency asked,
 * for the amount and the litres he says. 409 `check`: more litres than the tanks hold (`liters`), an amount more than
 * a fifth away from the one agreed (`amount`), more than he holds (`overdraft`).
 */
export async function payOwnRequest(client: pg.PoolClient, acting: Acting, driverId: string, id: string, body: DriverPayBody): Promise<{ created: boolean; request: PaymentRequest; expense: MyExpense }> {
  const companyId = String(acting.companyId);
  const locked = await lockRequest(client, companyId, id);
  if (locked.driver_id !== driverId || locked.supplier_id !== null) throw notFound();
  const today = businessDay(acting.at, acting.timeZone);
  if (locked.status === "paid") {
    // The same "I paid" again (its answer was lost): it names the expense the first one wrote.
    if (locked.expense_id !== body.expenseId) throw conflict("wrong_status");
    const row = await expenseRowOf(client, companyId, body.expenseId);
    if (row?.driver_id !== driverId) throw conflict("wrong_status");
    return { created: false, request: (await requestOf(client, companyId, id))!, expense: toMyExpense(row, today) };
  }
  if (locked.status !== "approved") throw conflict("wrong_status");
  const trip = await tripInTransit(client, companyId, driverId, true);
  if (trip?.id !== locked.trip_id) throw conflict("no_trip");
  const rule = await categoryRule(client, companyId, locked.category_id, true);
  const liters = body.litersMilli ?? locked.liters_milli;
  const amount = BigInt(body.amountMinor);
  const agreed = BigInt(locked.amount_minor);
  askToCheck(
    [
      liters !== null && (await aboveTanks(client, companyId, locked.truck_id, liters)) && "liters",
      (amount > agreed ? amount - agreed : agreed - amount) * 100n > agreed * PAID_APART_PERCENT && "amount",
      amount > (await heldBy(client, companyId, driverId, locked.currency_code)) && "overdraft",
    ],
    body.checked,
  );
  const { created, expense } = await recordDriverExpense(
    client,
    acting,
    driverId,
    {
      id: body.expenseId,
      documentId: body.documentId,
      categoryId: Number(locked.category_id),
      docDate: today,
      currency: locked.currency_code,
      amountMinor: body.amountMinor,
      ...(rule!.hasFuelFields && liters !== null && locked.odometer_km !== null ? { litersMilli: liters, odometerKm: locked.odometer_km } : {}),
    },
    rule!.driverMode,
  );
  if (!created) throw conflict("id_conflict");
  await client.query("UPDATE payment_requests SET status = 'paid', expense_id = $3 WHERE company_id = $1 AND id = $2", [companyId, id, body.expenseId]);
  // Paid without what was asked for it: money that nobody has handed out yet is not needed any more.
  await dropShortfall(client, acting, id);
  return { created: true, request: (await requestOf(client, companyId, id))!, expense };
}

/** The trip is over: what was asked for on it and not paid is off (closing.ts). The debts to intermediaries stay. */
export async function endPaymentRequests(client: pg.PoolClient, acting: Acting, tripId: string): Promise<void> {
  if ((await client.query<{ there: boolean }>("SELECT to_regclass('money_requests') IS NOT NULL AS there")).rows[0]!.there === false) return;
  await client.query("UPDATE payment_requests SET status = 'cancelled', decided_at = $3, decided_by = $4 WHERE company_id = $1 AND trip_id = $2 AND supplier_id IS NULL AND status IN ('pending', 'approved')", [acting.companyId, tripId, acting.at, acting.actor]);
}

/** The owner says the request is paid: the expense of the desk is written. See the top of this file. */
export async function payRequest(client: pg.PoolClient, acting: Acting, id: string, body: PayBody): Promise<{ created: boolean; request: PaymentRequest }> {
  const companyId = String(acting.companyId);
  if (!isDay(body.docDate) || body.docDate > businessDay(acting.at, acting.timeZone)) throw badRequest();
  const locked = await lockRequest(client, companyId, id);
  if (locked.status === "paid") {
    // The same "paid" again (its answer was lost): it names the expense the first one wrote.
    if (locked.expense_id !== body.expenseId) throw conflict("wrong_status");
    return { created: false, request: (await requestOf(client, companyId, id))! };
  }
  if (locked.status !== "approved") throw conflict("wrong_status");
  if (await documentExists(client, body.documentId)) throw conflict("id_conflict");
  const currency = body.currency ?? locked.currency_code;
  const amountMinor = body.amountMinor ?? locked.amount_minor;
  await requireCurrency(client, companyId, currency);
  // Dr expense (the category; the trip and its truck) / Cr the cash desk. Nobody's wallet: the owner paid himself.
  await postDocument(client, {
    ...acting,
    id: body.documentId,
    kind: "cash_expense",
    docDate: body.docDate,
    tripId: locked.trip_id,
    truckId: locked.truck_id,
    lines: [
      { account: "expense", currency, amountMinor: BigInt(amountMinor), categoryId: locked.category_id, tripId: locked.trip_id, truckId: locked.truck_id, ...(locked.load_id !== null && { loadId: locked.load_id }) },
      { account: "cash", currency, amountMinor: -BigInt(amountMinor) },
    ],
  });
  const inserted = await client.query(
    `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, scope, trip_id, truck_id, load_id, amount_minor, currency_code, created_at, created_by)
     VALUES ($1, $2, $3, 'cash_expense', $4, 'cash', 'trip', $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT DO NOTHING`,
    [body.expenseId, companyId, body.documentId, locked.category_id, locked.trip_id, locked.truck_id, locked.load_id, amountMinor, currency, acting.at, acting.actor],
  );
  if (inserted.rowCount !== 1) throw conflict("id_conflict");
  const liters = body.litersMilli ?? locked.liters_milli;
  if (liters !== null && locked.odometer_km !== null) await saveFuel(client, acting, body.expenseId, { litersMilli: liters, odometerKm: locked.odometer_km });
  await client.query("UPDATE payment_requests SET status = 'paid', expense_id = $3, decided_at = $4, decided_by = $5 WHERE company_id = $1 AND id = $2", [companyId, id, body.expenseId, acting.at, acting.actor]);
  return { created: true, request: (await requestOf(client, companyId, id))! };
}

/** The debts to one intermediary: the records not paid yet, and their sums per currency. */
export type SupplierDebt = { supplier: { id: number; name: string }; totals: { currency: string; amountMinor: string }[]; records: PaymentRequest[]; tank: TankDebt[] };

function owe(debt: SupplierDebt, { currency, amountMinor }: { currency: string; amountMinor: string }): void {
  const total = debt.totals.find((item) => item.currency === currency);
  if (total) total.amountMinor = String(BigInt(total.amountMinor) + BigInt(amountMinor));
  else debt.totals.push({ currency, amountMinor });
}

export async function supplierDebts(db: Queryable, companyId: string): Promise<SupplierDebt[]> {
  const rows = (await db.query<RequestRow>(`${REQUESTS_SQL} AND s.id IS NOT NULL AND r.status IN ('pending', 'approved') ORDER BY lower(s.name), s.id, r.created_at, r.id`, [companyId])).rows;
  const debts = new Map<string, SupplierDebt>();
  for (const row of rows) {
    const record = toRequest(row);
    let debt = debts.get(row.supplier_id!);
    if (!debt) debts.set(row.supplier_id!, (debt = { supplier: record.supplier!, totals: [], records: [], tank: [] }));
    debt.records.push(record);
    owe(debt, record);
  }
  // What is owed for the diesel of the tank stands beside it (tank.ts).
  for (const item of await tankDebts(db, companyId)) {
    const key = String(item.supplier.id);
    let debt = debts.get(key);
    if (!debt) debts.set(key, (debt = { supplier: item.supplier, totals: [], records: [], tank: [] }));
    debt.tank.push(item);
    owe(debt, item);
  }
  return [...debts.values()].sort((a, b) => a.supplier.name.localeCompare(b.supplier.name, "ru"));
}

type SupplierPayBody = { docDate: string; items: { requestId: string; documentId: string; expenseId: string }[]; tank?: { moveId: string; documentId: string }[] };

/** The owner pays an intermediary at once: see the top of this file. A record already paid by the same expense answers quietly. */
export async function paySupplier(client: pg.PoolClient, acting: Acting, supplierId: string, body: SupplierPayBody): Promise<PaymentRequest[]> {
  const companyId = String(acting.companyId);
  const found = await client.query("SELECT 1 FROM suppliers WHERE company_id = $1 AND id = $2", [companyId, supplierId]);
  if (found.rowCount !== 1) throw notFound();
  const arrivals = [...(body.tank ?? [])].sort((a, b) => (a.moveId < b.moveId ? -1 : 1));
  if (body.items.length + arrivals.length === 0 || new Set(arrivals.map((item) => item.moveId)).size !== arrivals.length) throw badRequest();
  for (const item of arrivals) await payArrival(client, acting, supplierId, body.docDate, item);
  const ids = body.items.map((item) => item.requestId);
  if (new Set(ids).size !== ids.length) throw badRequest();
  // In the order of the ids, so two payments of the same records wait for each other instead of locking each other.
  const items = [...body.items].sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  const paid: PaymentRequest[] = [];
  for (const item of items) {
    const locked = await client.query<{ supplier_id: string | null; status: RequestStatus }>(
      "SELECT supplier_id::text AS supplier_id, status FROM payment_requests WHERE company_id = $1 AND id = $2 FOR UPDATE",
      [companyId, item.requestId],
    );
    const row = locked.rows[0];
    if (!row || row.supplier_id !== supplierId) throw notFound();
    if (row.status === "pending") await step(client, acting, item.requestId, "approved", ["pending"]);
    paid.push((await payRequest(client, acting, item.requestId, { documentId: item.documentId, expenseId: item.expenseId, docDate: body.docDate })).request);
  }
  return paid;
}

const SUPPLIER_PAY_BODY = {
  type: "object",
  required: ["docDate", "items"],
  additionalProperties: false,
  properties: {
    docDate: DAY,
    items: {
      type: "array",
      maxItems: 200,
      items: { type: "object", required: ["requestId", "documentId", "expenseId"], additionalProperties: false, properties: { requestId: UUID, documentId: UUID, expenseId: UUID } },
    },
    tank: { type: "array", maxItems: 200, items: { type: "object", required: ["moveId", "documentId"], additionalProperties: false, properties: { moveId: UUID, documentId: UUID } } },
  },
} as const;
const ID_PARAMS = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,17}$" } } } as const;

export type RequestRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

export async function registerRequests(app: FastifyInstance, options: RequestRoutesOptions) {
  const { pool, now, timeZone } = options;
  const requireDecider = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !DECIDERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const deciders = { onRequest: [app.authenticate, requireDecider] };
  const drivers = { onRequest: [app.authenticate, requireDriver] };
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
  /** The driver of the session for a route that only reads; null when the refusal was sent. */
  const driverOf = async (request: FastifyRequest, reply: FastifyReply): Promise<SessionDriver | null> => {
    try {
      return await sessionDriver(pool, request.auth);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await reply.code(error.status).send({ error: error.code });
      return null;
    }
  };

  app.get("/api/me/request-options", drivers, async (request, reply) => {
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const companyId = request.auth!.company.id;
    const trip = await tripInTransit(pool, companyId, driver.id);
    const categories: DriverCategoryOption[] = trip ? (await driverCategories(pool, companyId, trip, "request")).filter((item) => item.subcategories.length > 0 || ("scope" in item && item.scope === "trip")) : [];
    const tripLeaf = (item: DriverCategoryOption) => item.subcategories.length > 0 || ("scope" in item && item.scope === "trip");
    const supplierCategories: DriverCategoryOption[] = trip ? (await driverCategories(pool, companyId, trip, "supplier")).filter(tripLeaf) : [];
    const suppliers = trip
      ? (await pool.query<{ id: string; name: string }>("SELECT id, name FROM suppliers WHERE company_id = $1 AND is_active AND NOT is_dispatcher AND NOT is_fuel ORDER BY lower(name), id", [companyId])).rows.map((row) => ({ id: Number(row.id), name: row.name }))
      : [];
    return { trip: trip ? { id: Number(trip.id), number: trip.number, truckPlate: trip.plate } : null, categories, supplierCategories, suppliers };
  });

  app.get("/api/me/payment-requests", drivers, async (request, reply) => {
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const rows = await pool.query<RequestRow>(`${REQUESTS_SQL} AND r.driver_id = $2 AND r.load_id IS NULL ORDER BY r.created_at DESC, r.id LIMIT 50`, [request.auth!.company.id, driver.id]);
    return { requests: rows.rows.map(toRequest) };
  });

  app.post<{ Body: CreateBody }>("/api/me/payment-requests", { ...drivers, schema: { body: CREATE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => createRequest(client, acting(request), await sessionDriver(client, request.auth, { lock: true }), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request });
  });

  app.post<{ Params: { id: string } }>("/api/me/payment-requests/:id/cancel", { ...drivers, schema: { params: UUID_PARAMS } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => {
      const driver = await sessionDriver(client, request.auth, { lock: true });
      return step(client, acting(request), request.params.id, "cancelled", ["pending", "approved"], String(driver.id));
    });
    if (reply.sent || !result) return reply;
    return { request: result };
  });

  app.get<{ Querystring: { status?: RequestStatus } }>("/api/payment-requests", { ...deciders, schema: { querystring: LIST_QUERY } }, async (request) => {
    const statuses = request.query.status === undefined ? ["pending", "approved"] : [request.query.status];
    const rows = await pool.query<RequestRow>(`${REQUESTS_SQL} AND s.id IS NULL AND r.status = ANY($2::text[]) ORDER BY r.created_at DESC, r.id LIMIT 200`, [request.auth!.company.id, statuses]);
    return { requests: rows.rows.map(toRequest) };
  });

  for (const [path, to, from] of [
    ["approve", "approved", ["pending"]],
    ["reject", "rejected", ["pending", "approved"]],
  ] as const) {
    app.post<{ Params: { id: string } }>(`/api/payment-requests/:id/${path}`, { ...deciders, schema: { params: UUID_PARAMS } }, async (request, reply) => {
      const result = await act(request, reply, (client) => step(client, acting(request), request.params.id, to, from));
      if (reply.sent || !result) return reply;
      return { request: result };
    });
  }

  app.get("/api/supplier-debts", deciders, async (request) => ({ debts: await supplierDebts(pool, request.auth!.company.id) }));

  app.post<{ Params: { id: string }; Body: SupplierPayBody }>("/api/suppliers/:id/pay", { ...deciders, schema: { params: ID_PARAMS, body: SUPPLIER_PAY_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client) => paySupplier(client, acting(request), request.params.id, request.body));
    if (reply.sent || !result) return reply;
    return { requests: result };
  });

  app.post<{ Params: { id: string }; Body: PayBody }>("/api/payment-requests/:id/pay", { ...deciders, schema: { params: UUID_PARAMS, body: PAY_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client) => payRequest(client, acting(request), request.params.id, request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request });
  });
}
