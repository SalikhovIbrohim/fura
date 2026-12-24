import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { fuelCategory, requireOwnersCash } from "./coupons.js";
import { businessDay, isDay } from "./days.js";
import { LITERS } from "./expenses.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, journalRefusal, requireActive, requireCurrency } from "./forms.js";
import { postDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { holdNames } from "./load-parts.js";
import { sniffImage } from "./proofs.js";
import { NoRateError, rateOn } from "./rates.js";
import { ID, askToCheck, badRequest, change, cleanName, idOf, insertRow, notFound } from "./reference.js";
import { aboveTanks } from "./requests.js";
import { requireWritableTrip } from "./trips.js";

/**
 * The tank of the company (docs/spec.md, section 30; docs/data-model.md, 5.4 and 5.5; migration 0032).
 *
 *   opening    the litres that were there when the books began, once, by the admin    Dr tank_stock / Cr owner_equity
 *   arrival    bought: from the cash of the owner, or owed to the supplier           Dr tank_stock / Cr cash | supplier_payable
 *   fill       into a truck, never without a photo: the expense of its trip          Dr expense / Cr tank_stock
 *   measure    what is there in fact; what is missing is a loss of the company       Dr expense / Cr tank_stock, or back
 *
 * WHAT A LITRE COSTS is the average: the dollars in the tank divided by its litres. An arrival changes it, a fill and a
 * measure do not. What goes out takes its part of the dollars, and the last litre takes what is left of them. The cents
 * of a move never change after: its cancellation gives back exactly what it took.
 *
 * THE OWNER AND THE ADMIN (403 for anybody else)
 *   GET  /api/tank                      the litres, what they are worth, the moves (newest first, the last MOVES_SHOWN), what the forms need
 *   GET  /api/tank/moves/:id/photo      the photo of a fill
 *   POST /api/tank/opening              { id, day, litersMilli, currency, amountMinor }   the admin; 409 `tank_started` once anything stands
 *   POST /api/tank/arrivals             { id, day, supplierId | supplierName, litersMilli, currency, amountMinor, onCredit, checked? }
 *   POST /api/tank/fills                { id, day, truckId, tripId, litersMilli, photo, checked? }   `photo` is the picture in base64
 *     409 `tank_short` when the tank holds less.
 *   POST /api/tank/measures             { id, litersMilli, checked? }   what is there now, today
 *   POST /api/tank/moves/:id/cancel     409 `tank_spent` when what came has gone already, `tank_paid` when its debt is paid
 *   The same id sent again answers what is there. 409 `check` names what is asked once more: `twin` (the same within
 *   three days), `price`, `much`, `tanks` (more than the tanks of the truck hold), `difference`.
 *
 * THE DEBT for an arrival is paid with the other debts of the supplier (requests.ts: `payArrival`), whole.
 *
 * THE ORDER OF THE LOCKS: the tank of the company, then the trip, the move, the documents.
 */

type Queryable = pg.Pool | pg.PoolClient;

const KEEPERS: readonly Role[] = ["admin", "owner"];
/** Below this the owner is reminded to fill the tank up. */
export const TANK_LOW_MILLI = 500_000n;
const MOVES_SHOWN = 200;
const TWIN_DAYS = 3;
/** A litre outside of this, in US cents, is asked about. */
const PRICE_LOW = 15n;
const PRICE_HIGH = 300n;
/** An arrival is "usual" up to this, or up to the largest there was. */
const USUAL_ARRIVAL_MILLI = 3_000_000n;
/** A measure may be this far from the books without a question: litres, or a part of the tank. */
const DIFFERENCE_MILLI = 50_000n;
const DIFFERENCE_PERCENT = 3n;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024;

const abs = (value: bigint): bigint => (value < 0n ? -value : value);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export type TankKind = "opening" | "arrival" | "fill" | "measure";
/** A move as the API shows it. The litres and the cents are signed: into the tank is plus. A cancelled one keeps what it said. */
export type TankMove = {
  id: string;
  kind: TankKind;
  day: string;
  litersMilli: string;
  usdMinor: string;
  truck: { id: number; plate: string } | null;
  trip: { id: number; number: number; driver: string; status: string } | null;
  supplier: { id: number; name: string } | null;
  amount: { currency: string; amountMinor: string } | null;
  onCredit: boolean;
  paidOn: string | null;
  bookLitersMilli: string | null;
  createdBy: string | null;
  cancelledAt: string | null;
};

type MoveRow = {
  id: string;
  kind: TankKind;
  day: string;
  liters: string;
  usd: string;
  truck_id: string | null;
  plate: string | null;
  trip_id: string | null;
  trip_number: number | null;
  trip_status: string | null;
  driver: string | null;
  supplier_id: string | null;
  supplier_name: string | null;
  amount_minor: string | null;
  currency_code: string | null;
  on_credit: boolean;
  paid_on: string | null;
  book: string | null;
  created_by_name: string | null;
  cancelled_at: Date | null;
};

const MOVES_SQL = `
  SELECT m.id, m.kind, to_char(m.moved_on, 'YYYY-MM-DD') AS day, m.liters_milli::text AS liters, m.usd_minor::text AS usd, m.truck_id, k.plate, m.trip_id, t.number AS trip_number, t.status AS trip_status,
         dr.name AS driver, m.supplier_id, s.name AS supplier_name, m.amount_minor::text AS amount_minor, m.currency_code, m.on_credit, to_char(p.doc_date, 'YYYY-MM-DD') AS paid_on,
         m.book_liters_milli::text AS book, a.name AS created_by_name, m.cancelled_at
    FROM tank_moves m
    LEFT JOIN trucks k ON k.company_id = m.company_id AND k.id = m.truck_id
    LEFT JOIN trips t ON t.company_id = m.company_id AND t.id = m.trip_id
    LEFT JOIN drivers dr ON dr.company_id = t.company_id AND dr.id = t.driver_id
    LEFT JOIN suppliers s ON s.company_id = m.company_id AND s.id = m.supplier_id
    LEFT JOIN documents p ON p.company_id = m.company_id AND p.id = m.payment_document_id
    LEFT JOIN memberships a ON a.company_id = m.company_id AND a.user_id = m.created_by
   WHERE m.company_id = $1`;

const toMove = (row: MoveRow): TankMove => ({
  id: row.id,
  kind: row.kind,
  day: row.day,
  litersMilli: row.liters,
  usdMinor: row.usd,
  truck: row.truck_id === null ? null : { id: idOf(row.truck_id), plate: row.plate! },
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number!, driver: row.driver!, status: row.trip_status! },
  supplier: row.supplier_id === null ? null : { id: idOf(row.supplier_id), name: row.supplier_name! },
  amount: row.amount_minor === null ? null : { currency: row.currency_code!, amountMinor: row.amount_minor },
  onCredit: row.on_credit,
  paidOn: row.paid_on,
  bookLitersMilli: row.book,
  createdBy: row.created_by_name,
  cancelledAt: row.cancelled_at?.toISOString() ?? null,
});

type TankLevel = { liters: bigint; usd: bigint; used: boolean };

/** What the tank holds and what it is worth. `used`: something stands in its book, so a company without a tank is not reminded of one. */
export async function tankLevel(db: Queryable, companyId: string): Promise<TankLevel> {
  // A database that is being updated may not have the table yet.
  if (!(await db.query<{ there: boolean }>("SELECT to_regclass('tank_moves') IS NOT NULL AS there")).rows[0]!.there) return { liters: 0n, usd: 0n, used: false };
  const row = (
    await db.query<{ liters: string; usd: string; count: number }>(
      "SELECT COALESCE(sum(liters_milli), 0)::text AS liters, COALESCE(sum(usd_minor), 0)::text AS usd, count(*)::int AS count FROM tank_moves WHERE company_id = $1 AND cancelled_at IS NULL",
      [companyId],
    )
  ).rows[0]!;
  return { liters: BigInt(row.liters), usd: BigInt(row.usd), used: row.count > 0 };
}

/** One change of a tank at a time: the average is counted from what the one before has left. */
async function holdTank(client: pg.PoolClient, companyId: string): Promise<TankLevel> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('tank', $1::bigint))", [companyId]);
  return tankLevel(client, companyId);
}

/** The cents that go with litres out of the tank, at its average, half a cent up; all of them with the last litre. */
export const centsOf = (level: Pick<TankLevel, "liters" | "usd">, liters: bigint): bigint => (level.liters === 0n ? 0n : liters === level.liters ? level.usd : (level.usd * liters * 2n + level.liters) / (level.liters * 2n));

async function moveOf(db: Queryable, companyId: string, id: string): Promise<TankMove> {
  const row = (await db.query<MoveRow>(`${MOVES_SQL} AND m.id = $2`, [companyId, id])).rows[0];
  if (!row) throw notFound();
  return toMove(row);
}

/** The move this id has already written, of this very kind; null when the id is free. */
async function written(client: pg.PoolClient, companyId: string, id: string, kind: TankKind): Promise<TankMove | null> {
  const found = (await client.query<{ company_id: string; kind: string }>("SELECT company_id, kind FROM tank_moves WHERE id = $1", [id])).rows[0];
  if (!found) return null;
  if (found.company_id !== companyId || found.kind !== kind) throw conflict("id_conflict");
  return moveOf(client, companyId, id);
}

type NewMove = {
  id: string;
  kind: TankKind;
  day: string;
  liters: bigint;
  usd: bigint;
  documentId: string | null;
  truckId?: number | undefined;
  tripId?: number | null | undefined;
  supplierId?: number | undefined;
  amount?: { currency: string; amountMinor: string } | undefined;
  onCredit?: boolean | undefined;
  book?: bigint | undefined;
};

async function writeMove(client: pg.PoolClient, acting: Acting, move: NewMove): Promise<void> {
  await client.query(
    `INSERT INTO tank_moves (id, company_id, kind, document_id, doc_kind, moved_on, liters_milli, usd_minor, truck_id, trip_id, supplier_id, amount_minor, currency_code, on_credit, book_liters_milli, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      move.id,
      acting.companyId,
      move.kind,
      move.documentId,
      move.documentId === null ? null : `tank_${move.kind}`,
      move.day,
      move.liters.toString(),
      move.usd.toString(),
      move.truckId ?? null,
      move.tripId ?? null,
      move.supplierId ?? null,
      move.amount?.amountMinor ?? null,
      move.amount?.currency ?? null,
      move.onCredit ?? false,
      move.book?.toString() ?? null,
      acting.at,
      acting.actor,
    ],
  );
}

/** Puts what was paid, or is owed, into the stock: the other line says where it came from. Answers the document and its cents. */
async function intoStock(client: pg.PoolClient, acting: Acting, kind: "tank_opening" | "tank_arrival", day: string, from: LineInput): Promise<{ documentId: string; usd: bigint }> {
  const documentId = randomUUID();
  const posted = await postDocument(client, { ...acting, id: documentId, kind, docDate: day, lines: [from, { account: "tank_stock", currency: "USD", balancing: true }] });
  const usd = posted.document.lines.find((line) => line.account === "tank_stock")?.usdMinor ?? 0n;
  return { documentId, usd };
}

const dayOf = (acting: Acting, day: string): string => {
  if (!isDay(day)) throw badRequest();
  if (day > businessDay(acting.at, acting.timeZone)) throw conflict("future_date");
  return day;
};

/** Whether a move like this one stands within three days of it. */
const twinOf = async (client: pg.PoolClient, companyId: string, day: string, liters: bigint, column: "truck_id" | "supplier_id", id: number): Promise<boolean> =>
  (await client.query(`SELECT 1 FROM tank_moves WHERE company_id = $1 AND cancelled_at IS NULL AND liters_milli = $2 AND ${column} = $3 AND moved_on BETWEEN $4::date - $5::int AND $4::date + $5::int LIMIT 1`, [companyId, liters.toString(), id, day, TWIN_DAYS])).rowCount === 1;

type OpeningBody = { id: string; day: string; litersMilli: string; currency: string; amountMinor: string };

async function open(client: pg.PoolClient, acting: Acting, body: OpeningBody): Promise<TankMove> {
  const companyId = String(acting.companyId);
  const level = await holdTank(client, companyId);
  const before = await written(client, companyId, body.id, "opening");
  if (before) return before;
  if (level.used) throw conflict("tank_started");
  const day = dayOf(acting, body.day);
  await requireCurrency(client, companyId, body.currency);
  const { documentId, usd } = await intoStock(client, acting, "tank_opening", day, { account: "owner_equity", currency: body.currency, amountMinor: -BigInt(body.amountMinor) });
  await writeMove(client, acting, { id: body.id, kind: "opening", day, liters: BigInt(body.litersMilli), usd, documentId, amount: body });
  return moveOf(client, companyId, body.id);
}

type ArrivalBody = { id: string; day: string; supplierId?: number; supplierName?: string; litersMilli: string; currency: string; amountMinor: string; onCredit: boolean; checked?: boolean };

/** The supplier by the list, or by a name typed in the form: one of that name that is there is the one meant. */
async function supplierOf(client: pg.PoolClient, acting: Acting, body: Pick<ArrivalBody, "supplierId" | "supplierName">): Promise<number> {
  const companyId = String(acting.companyId);
  if ((body.supplierId === undefined) === (body.supplierName === undefined)) throw badRequest();
  if (body.supplierId !== undefined) {
    await requireActive(client, "suppliers", companyId, body.supplierId);
    return body.supplierId;
  }
  const name = cleanName(body.supplierName!);
  await holdNames(client, companyId, "suppliers");
  const found = (await client.query<{ id: string }>("SELECT id FROM suppliers WHERE company_id = $1 AND lower(name) = lower($2) AND is_active ORDER BY is_fuel DESC, id LIMIT 1", [companyId, name])).rows[0];
  return Number(found?.id ?? (await insertRow(client, "suppliers", companyId, String(acting.actor), { name, is_fuel: true })));
}

async function arrive(client: pg.PoolClient, acting: Acting, body: ArrivalBody): Promise<TankMove> {
  const companyId = String(acting.companyId);
  await holdTank(client, companyId);
  const before = await written(client, companyId, body.id, "arrival");
  if (before) return before;
  const day = dayOf(acting, body.day);
  await requireCurrency(client, companyId, body.currency);
  const supplierId = await supplierOf(client, acting, body);
  const amount = BigInt(body.amountMinor);
  const liters = BigInt(body.litersMilli);
  if (!body.onCredit) await requireOwnersCash(client, companyId, body.currency, amount);
  const { documentId, usd } = await intoStock(client, acting, "tank_arrival", day, { account: body.onCredit ? "supplier_payable" : "cash", currency: body.currency, amountMinor: -amount });
  const largest = BigInt((await client.query<{ liters: string }>("SELECT COALESCE(max(liters_milli), 0)::text AS liters FROM tank_moves WHERE company_id = $1 AND kind = 'arrival' AND cancelled_at IS NULL", [companyId])).rows[0]!.liters);
  askToCheck(
    [
      (await twinOf(client, companyId, day, liters, "supplier_id", supplierId)) && "twin",
      (usd * 1000n < PRICE_LOW * liters || usd * 1000n > PRICE_HIGH * liters) && "price",
      liters > 2n * max(largest, USUAL_ARRIVAL_MILLI) && "much",
    ],
    body.checked,
  );
  await writeMove(client, acting, { id: body.id, kind: "arrival", day, liters, usd, documentId, supplierId, amount: body, onCredit: body.onCredit });
  return moveOf(client, companyId, body.id);
}

type FillBody = { id: string; day: string; truckId: number; tripId: number | null; litersMilli: string; photo: string; checked?: boolean };

async function fill(client: pg.PoolClient, acting: Acting, role: Role, body: FillBody): Promise<TankMove> {
  const companyId = String(acting.companyId);
  const level = await holdTank(client, companyId);
  const before = await written(client, companyId, body.id, "fill");
  if (before) return before;
  const day = dayOf(acting, body.day);
  const bytes = Buffer.from(body.photo, "base64");
  const image = sniffImage(bytes);
  if (image === null || bytes.length > MAX_PHOTO_BYTES) throw badRequest();
  await requireActive(client, "trucks", companyId, body.truckId);
  if (body.tripId !== null && (await requireWritableTrip(client, companyId, body.tripId, role)).truckId !== String(body.truckId)) throw badRequest();
  const liters = BigInt(body.litersMilli);
  if (liters > level.liters) throw conflict("tank_short");
  askToCheck([(await twinOf(client, companyId, day, -liters, "truck_id", body.truckId)) && "twin", (await aboveTanks(client, companyId, String(body.truckId), body.litersMilli)) && "tanks"], body.checked);
  const usd = centsOf(level, liters);
  let documentId: string | null = null;
  if (usd > 0n) {
    documentId = randomUUID();
    const categoryId = await fuelCategory(client, companyId);
    await postDocument(client, {
      ...acting,
      id: documentId,
      kind: "tank_fill",
      docDate: day,
      tripId: body.tripId,
      truckId: body.truckId,
      lines: [
        { account: "expense", currency: "USD", amountMinor: usd, categoryId, tripId: body.tripId, truckId: body.truckId },
        { account: "tank_stock", currency: "USD", amountMinor: -usd },
      ],
    });
  }
  await writeMove(client, acting, { id: body.id, kind: "fill", day, liters: -liters, usd: -usd, documentId, truckId: body.truckId, tripId: body.tripId });
  await client.query("INSERT INTO tank_photos (move_id, company_id, mime_type, bytes) VALUES ($1, $2, $3, $4)", [body.id, companyId, image.mimeType, bytes]);
  return moveOf(client, companyId, body.id);
}

/** The category of what a measure did not find: made the first time a company needs it. */
async function shortageCategory(client: pg.PoolClient, acting: Acting): Promise<string> {
  await client.query(
    `INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof, system_code, created_at, created_by)
     VALUES ($1, 'Недостача солярки', 'Solyarka kamomadi', false, false, false, false, true, 'none', 'fuel_shortage', $2, $3)
     ON CONFLICT ON CONSTRAINT expense_categories_system_code_key DO NOTHING`,
    [acting.companyId, acting.at, acting.actor],
  );
  return (await client.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'fuel_shortage'", [acting.companyId])).rows[0]!.id;
}

type MeasureBody = { id: string; litersMilli: string; checked?: boolean };

async function measure(client: pg.PoolClient, acting: Acting, body: MeasureBody): Promise<TankMove> {
  const companyId = String(acting.companyId);
  const level = await holdTank(client, companyId);
  const before = await written(client, companyId, body.id, "measure");
  if (before) return before;
  const difference = BigInt(body.litersMilli) - level.liters;
  // Litres nobody has a price for are bought, or were there when the books began: a measure does not make them up.
  if (level.liters === 0n && difference > 0n) throw conflict("tank_empty");
  askToCheck([abs(difference) > max(DIFFERENCE_MILLI, (level.liters * DIFFERENCE_PERCENT) / 100n) && "difference"], body.checked);
  const cents = centsOf(level, abs(difference));
  const usd = difference < 0n ? -cents : cents;
  const day = businessDay(acting.at, acting.timeZone);
  let documentId: string | null = null;
  if (usd !== 0n) {
    documentId = randomUUID();
    const categoryId = await shortageCategory(client, acting);
    await postDocument(client, {
      ...acting,
      id: documentId,
      kind: "tank_measure",
      docDate: day,
      lines: [
        { account: "expense", currency: "USD", amountMinor: -usd, categoryId },
        { account: "tank_stock", currency: "USD", amountMinor: usd },
      ],
    });
  }
  await writeMove(client, acting, { id: body.id, kind: "measure", day, liters: difference, usd, documentId, book: level.liters });
  return moveOf(client, companyId, body.id);
}

/** Takes a move back, with its document and with what it owed. Cancelled already: 409 `already_hidden`. */
async function cancelMove(client: pg.PoolClient, acting: Acting, role: Role, id: string): Promise<TankMove> {
  const companyId = String(acting.companyId);
  const level = await holdTank(client, companyId);
  const move = (
    await client.query<{ kind: TankKind; trip_id: string | null; document_id: string | null; payment_document_id: string | null; liters: string; usd: string; cancelled: boolean }>(
      "SELECT kind, trip_id, document_id, payment_document_id, liters_milli::text AS liters, usd_minor::text AS usd, cancelled_at IS NOT NULL AS cancelled FROM tank_moves WHERE company_id = $1 AND id = $2 FOR UPDATE",
      [companyId, id],
    )
  ).rows[0];
  if (!move) throw notFound();
  if (move.cancelled) throw conflict("already_hidden");
  if (move.kind === "opening" && role !== "admin") throw conflict("wrong_status");
  if (move.trip_id !== null) await requireWritableTrip(client, companyId, move.trip_id, role);
  if (move.payment_document_id !== null) throw conflict("tank_paid");
  const [liters, usd] = [level.liters - BigInt(move.liters), level.usd - BigInt(move.usd)];
  if (liters < 0n || usd < 0n || (liters === 0n && usd !== 0n)) throw conflict("tank_spent");
  await client.query("UPDATE tank_moves SET cancelled_at = $3, cancelled_by = $4 WHERE company_id = $1 AND id = $2", [companyId, id, acting.at, acting.actor]);
  if (move.document_id !== null) await reverseDocument(client, { ...acting, documentId: move.document_id });
  return moveOf(client, companyId, id);
}

/** Cancels, from the list of the cash desk, a purchase for cash or the payment of a debt: the diesel goes, or the debt is owed again. */
export async function cancelTankDocument(client: pg.PoolClient, acting: Acting, role: Role, documentId: string): Promise<void> {
  const companyId = String(acting.companyId);
  await holdTank(client, companyId);
  const move = (await client.query<{ id: string; paid: boolean }>("SELECT id, payment_document_id IS NOT DISTINCT FROM $2 AS paid FROM tank_moves WHERE company_id = $1 AND $2 IN (document_id, payment_document_id) FOR UPDATE", [companyId, documentId])).rows[0];
  if (!move) {
    // A payment that is cancelled is of no debt any more.
    throw conflict("already_hidden");
  }
  if (!move.paid) return void (await cancelMove(client, acting, role, move.id));
  await client.query("UPDATE tank_moves SET payment_document_id = NULL, payment_kind = NULL WHERE company_id = $1 AND id = $2", [companyId, move.id]);
  await reverseDocument(client, { ...acting, documentId });
}

export type TankDebt = { id: string; supplier: { id: number; name: string }; day: string; litersMilli: string; currency: string; amountMinor: string };

/** What is owed for the diesel of the tank, the oldest first. */
export async function tankDebts(db: Queryable, companyId: string): Promise<TankDebt[]> {
  if (!(await db.query<{ there: boolean }>("SELECT to_regclass('tank_moves') IS NOT NULL AS there")).rows[0]!.there) return [];
  const rows = await db.query<MoveRow>(`${MOVES_SQL} AND m.on_credit AND m.payment_document_id IS NULL AND m.cancelled_at IS NULL ORDER BY m.moved_on, m.created_at, m.id`, [companyId]);
  return rows.rows.map((row) => ({ id: row.id, supplier: { id: idOf(row.supplier_id!), name: row.supplier_name! }, day: row.day, litersMilli: row.liters, currency: row.currency_code!, amountMinor: row.amount_minor! }));
}

/** Pays the debt for one arrival from the cash of the owner. The same document again changes nothing. */
export async function payArrival(client: pg.PoolClient, acting: Acting, supplierId: string, day: string, item: { moveId: string; documentId: string }): Promise<void> {
  const companyId = String(acting.companyId);
  await holdTank(client, companyId);
  const move = (
    await client.query<{ supplier_id: string | null; on_credit: boolean; cancelled: boolean; document_id: string; payment_document_id: string | null }>(
      "SELECT supplier_id, on_credit, cancelled_at IS NOT NULL AS cancelled, document_id, payment_document_id FROM tank_moves WHERE company_id = $1 AND id = $2 FOR UPDATE",
      [companyId, item.moveId],
    )
  ).rows[0];
  if (!move || move.supplier_id !== supplierId || !move.on_credit) throw notFound();
  if (move.payment_document_id === item.documentId) return;
  if (move.cancelled || move.payment_document_id !== null) throw conflict("wrong_status");
  const debt = (
    await client.query<{ currency_code: string; amount: string; usd: string; rate: string }>(
      "SELECT currency_code, (-amount_minor)::text AS amount, (-usd_minor)::text AS usd, units_per_usd::text AS rate FROM entry_lines WHERE document_id = $1 AND account = 'supplier_payable'",
      [move.document_id],
    )
  ).rows[0]!;
  await postDocument(client, {
    ...acting,
    id: item.documentId,
    kind: "supplier_payment",
    docDate: dayOf(acting, day),
    lines: [
      { account: "supplier_payable", currency: debt.currency_code, amountMinor: debt.amount, usdMinor: debt.usd, unitsPerUsd: debt.rate },
      { account: "cash", currency: debt.currency_code, amountMinor: -BigInt(debt.amount) },
      { account: "fx_difference", currency: "USD", balancing: true },
    ],
  });
  await client.query("UPDATE tank_moves SET payment_document_id = $3, payment_kind = 'supplier_payment' WHERE company_id = $1 AND id = $2", [companyId, item.moveId, item.documentId]);
}

/** What the forms of the tank need: the trucks with the trips they may be filled on, the suppliers. */
async function options(db: Queryable, companyId: string, role: Role) {
  const trucks = await db.query<{ id: string; plate: string; trip_id: string | null; number: number | null; driver: string | null; status: string | null }>(
    `SELECT k.id, k.plate, t.id AS trip_id, t.number, d.name AS driver, t.status
       FROM trucks k
       LEFT JOIN trips t ON t.company_id = k.company_id AND t.truck_id = k.id AND t.status = ANY($2::text[])
       LEFT JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
      WHERE k.company_id = $1 AND k.is_active
      ORDER BY upper(k.plate), k.id, (t.status = 'in_transit') DESC, t.number DESC`,
    [companyId, role === "admin" ? ["created", "in_transit", "closed_by_driver"] : ["created", "in_transit"]],
  );
  const byTruck = new Map<string, { id: number; plate: string; trips: { id: number; number: number; driver: string; status: string }[] }>();
  for (const row of trucks.rows) {
    let truck = byTruck.get(row.id);
    if (!truck) byTruck.set(row.id, (truck = { id: idOf(row.id), plate: row.plate, trips: [] }));
    if (row.trip_id !== null) truck.trips.push({ id: idOf(row.trip_id), number: row.number!, driver: row.driver!, status: row.status! });
  }
  const suppliers = await db.query<{ id: string; name: string }>(
    `SELECT s.id, s.name FROM suppliers s
      WHERE s.company_id = $1 AND s.is_active AND (s.is_fuel OR EXISTS (SELECT 1 FROM tank_moves m WHERE m.company_id = s.company_id AND m.supplier_id = s.id))
      ORDER BY lower(s.name), s.id`,
    [companyId],
  );
  return { trucks: [...byTruck.values()], suppliers: suppliers.rows.map((row) => ({ id: idOf(row.id), name: row.name })) };
}

const CONSTRAINTS = {
  ...DOCUMENT_CONSTRAINTS,
  tank_moves_pkey: conflict("id_conflict"),
  tank_moves_opening_key: conflict("tank_started"),
  tank_moves_not_enough: conflict("tank_short"),
};

const MOVE = { id: UUID, day: DAY, litersMilli: LITERS } as const;
const CHECKED = { type: "boolean" } as const;
const OPENING_BODY = { type: "object", required: ["id", "day", "litersMilli", "currency", "amountMinor"], additionalProperties: false, properties: { ...MOVE, currency: CURRENCY, amountMinor: AMOUNT } } as const;
const ARRIVAL_BODY = {
  type: "object",
  required: ["id", "day", "litersMilli", "currency", "amountMinor", "onCredit"],
  additionalProperties: false,
  properties: { ...MOVE, supplierId: ID, supplierName: { type: "string", maxLength: 200 }, currency: CURRENCY, amountMinor: AMOUNT, onCredit: { type: "boolean" }, checked: CHECKED },
} as const;
const FILL_BODY = {
  type: "object",
  required: ["id", "day", "truckId", "tripId", "litersMilli", "photo"],
  additionalProperties: false,
  properties: { ...MOVE, truckId: ID, tripId: { anyOf: [ID, { type: "null" }] }, photo: { type: "string", minLength: 16, pattern: "^[A-Za-z0-9+/]+={0,2}$" }, checked: CHECKED },
} as const;
const MEASURE_BODY = { type: "object", required: ["id", "litersMilli"], additionalProperties: false, properties: { id: UUID, litersMilli: { type: "string", pattern: "^(0|[1-9][0-9]{0,11})$" }, checked: CHECKED } } as const;
const ID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

export async function registerTank(app: FastifyInstance, { pool, now, timeZone }: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const requireKeeper = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !KEEPERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const keepers = { onRequest: [app.authenticate, requireKeeper] };
  const act = async (request: FastifyRequest, reply: FastifyReply, work: (client: pg.PoolClient, acting: Acting, role: Role) => Promise<TankMove>) => {
    const auth = request.auth!;
    const move = await change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          return await work(client, { companyId: auth.company.id, actor: auth.user.id, at: now(), timeZone }, auth.role);
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      CONSTRAINTS,
    );
    if (reply.sent) return reply;
    return { move };
  };

  app.get("/api/tank", keepers, async (request) => {
    const companyId = request.auth!.company.id;
    const today = businessDay(now(), timeZone);
    const level = await tankLevel(pool, companyId);
    const moves = await pool.query<MoveRow>(`${MOVES_SQL} ORDER BY m.moved_on DESC, m.created_at DESC, m.id LIMIT ${MOVES_SHOWN}`, [companyId]);
    let uzsPerUsd: string | null = null;
    try {
      uzsPerUsd = await rateOn(pool, companyId, "UZS", today);
    } catch (error) {
      if (!(error instanceof NoRateError)) throw error;
    }
    return {
      today,
      closedThrough: (await pool.query<{ day: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS day FROM company_settings WHERE company_id = $1", [companyId])).rows[0]?.day ?? null,
      litersMilli: level.liters.toString(),
      usdMinor: level.usd.toString(),
      low: level.used && level.liters < TANK_LOW_MILLI,
      used: level.used,
      uzsPerUsd,
      moves: moves.rows.map(toMove),
      ...(await options(pool, companyId, request.auth!.role)),
    };
  });

  app.get<{ Params: { id: string } }>("/api/tank/moves/:id/photo", { ...keepers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const photo = (await pool.query<{ mime_type: string; bytes: Buffer }>("SELECT mime_type, bytes FROM tank_photos WHERE company_id = $1 AND move_id = $2", [request.auth!.company.id, request.params.id])).rows[0];
    if (!photo) return reply.code(404).send({ error: "not_found" });
    return reply.header("Content-Type", photo.mime_type).header("Content-Disposition", "inline").header("X-Content-Type-Options", "nosniff").send(photo.bytes);
  });

  app.post<{ Body: OpeningBody }>("/api/tank/opening", { ...keepers, schema: { body: OPENING_BODY } }, (request, reply) => {
    if (request.auth!.role !== "admin") return reply.code(403).send({ error: "forbidden" });
    return act(request, reply, (client, acting) => open(client, acting, request.body));
  });
  app.post<{ Body: ArrivalBody }>("/api/tank/arrivals", { ...keepers, schema: { body: ARRIVAL_BODY } }, (request, reply) => act(request, reply, (client, acting) => arrive(client, acting, request.body)));
  // The picture in base64 is a third larger than its bytes.
  app.post<{ Body: FillBody }>("/api/tank/fills", { ...keepers, bodyLimit: Math.ceil((MAX_PHOTO_BYTES * 4) / 3) + 4096, schema: { body: FILL_BODY } }, (request, reply) => act(request, reply, (client, acting, role) => fill(client, acting, role, request.body)));
  app.post<{ Body: MeasureBody }>("/api/tank/measures", { ...keepers, schema: { body: MEASURE_BODY } }, (request, reply) => act(request, reply, (client, acting) => measure(client, acting, request.body)));
  app.post<{ Params: { id: string } }>("/api/tank/moves/:id/cancel", { ...keepers, schema: { params: ID_PARAMS } }, (request, reply) => act(request, reply, (client, acting, role) => cancelMove(client, acting, role, request.params.id)));
}
