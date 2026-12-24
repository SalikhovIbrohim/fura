import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { businessDay, daysBefore, isDay } from "./days.js";
import { withTransaction } from "./db.js";
import { deskTotals } from "./desks.js";
import { LITERS, tripInTransit } from "./expenses.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, journalRefusal, requireCurrency, ODOMETER } from "./forms.js";
import { agrees, cashBalances, lockPeriod, postDocument, replaceDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { divide, formatScaled } from "./rates.js";
import { note } from "./notify.js";
import { ID, Refusal, askToCheck, badRequest, change, idOf, notFound } from "./reference.js";
import { aboveTanks } from "./requests.js";
import { ODOMETER_JUMP_KM, lastOdometer } from "./road.js";
import { requireDriver, sessionDriver, type SessionDriver } from "./wallet.js";

/**
 * Diesel by coupons with a QR code (docs/spec.md, section 23; docs/data-model.md, 5.4 and 5.5).
 *
 *   the owner buys a sheet          a stock, not an expense: Dr coupon_stock / Cr cash
 *   the driver asks for litres      pending       no entry
 *   the owner agrees, or gives      approved      no entry: the coupons that expire first are the driver's
 *   the driver says "filled up"                   the expense of his trip at what the coupons cost; his wallet untouched
 *   a coupon expires unused                       an expense of the company, category "expired coupons"
 *
 * THE CODE OF A COUPON IS MONEY. It stands in `coupon_codes` alone and leaves the server in one answer: GET
 * /api/me/coupons, to the driver who holds the coupon, while it can be used. The owner's lists show its last four signs.
 * No refusal, log line, history row or mirror names a code: where a code turns out to be known, the answer says how
 * many are, not which.
 *
 * THE OWNER AND THE ADMIN (403 for anybody else)
 *   POST  /api/coupon-purchases/check-codes   { codes } -> { fresh, known }: before the form is filled
 *   POST  /api/coupon-purchases               { id, codes, amountMinor, currency, litersMilli?, validUntil?, deskId?, checked? }
 *     Dated today. Codes the company has are left out: 409 `check` with `known`, or `already_loaded` when it has them all;
 *     `price`: a litre outside PRICE_LOW..PRICE_HIGH.
 *   GET   /api/coupon-purchases, /:id         the purchases; one with its coupons
 *   PATCH /api/coupon-purchases/:id           { validUntil }: of all its coupons, those handed out too
 *   GET   /api/coupons                        the stock: free, with drivers, expired
 *   GET   /api/coupon-fills                   what was filled up
 *   GET   /api/coupon-requests                what waits for the owner
 *   POST  /api/coupon-requests                { id, driverId, litersMilli, checked? }: hands out without being asked
 *   POST  /api/coupon-requests/:id/approve | /reject
 * THE DRIVER (his session; 403 for anybody else)
 *   GET   /api/me/coupons                     his coupons WITH the codes
 *   POST  /api/me/coupons/seen                he has opened them
 *   GET   /api/me/coupon-requests             what the form needs, his requests and his fills of the trip
 *   POST  /api/me/coupon-requests             { id, litersMilli, checked? }: rounded up to whole coupons
 *   POST  /api/me/coupon-requests/:id/cancel  while it is pending
 *   POST  /api/me/coupon-fills                { id, couponIds, odometerKm, happenedAt?, checked? }
 *   POST  /api/me/coupon-fills/:id/cancel     while the trip is on the road
 *
 * EXPIRY. On its last day a coupon still works; from the next day it is in no list a person sees, whether the daily check
 * (`expireCoupons`, called by notifications.ts) has written it off or not. A "filled up" that waited in a phone
 * without a connection is judged by the day it happened: the write-off is taken back for its coupons.
 *
 * WHAT A COUPON COSTS is the purchase divided by the number of coupons, in the currency and in cents; the last one takes
 * the remainder. The cents never change after: the entries of a fill or a write-off carry them as they are.
 *
 * THE ORDER OF THE LOCKS: the driver, the trip, the request, the purchase, the coupons by id, the documents.
 */

type Queryable = pg.Pool | pg.PoolClient;

const OWNERS: readonly Role[] = ["admin", "owner"];
const DEFAULT_LITERS_MILLI = 50_000n;
/** A new sheet is taken for this many days after today unless the owner says otherwise. */
const VALID_DAYS = 3;
const MAX_CODES = 200;
/** More than this is no request for one truck. */
const MAX_COUPONS = 100;
/** A litre outside of this, in US cents, is asked about. */
const PRICE_LOW = 15n;
const PRICE_HIGH = 300n;
/** What the buttons offer when the driver has no habits, and in place of the tanks nobody measured. */
const USUAL_LITERS = [400, 600, 200, 800];
const TANKS_UNKNOWN_LITERS = 800;
const PAGE_SIZE = 50;

const plain = (value: bigint | string): string => value.toString();
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

// ---------------------------------------------------------------------------------------------------------------
// The money of coupons

/** A coupon with what the journal needs of its purchase. */
type Priced = { currency: string; exponent: number; rate: string; purchaseId: string; amount: bigint; usd: bigint };

/** What entries need of a coupon: its cost and the rate its purchase was made at. */
const PRICED_SQL = `
  SELECT c.id, c.purchase_id, c.amount_minor::text AS amount_minor, c.usd_minor::text AS usd_minor, p.currency_code, cur.minor_exponent, l.units_per_usd::text AS units_per_usd
    FROM coupons c
    JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id
    JOIN currencies cur ON cur.code = p.currency_code
    JOIN entry_lines l ON l.document_id = p.document_id AND l.account = 'coupon_stock'
   WHERE c.company_id = $1 AND c.id = ANY($2::bigint[]) ORDER BY p.bought_on, c.purchase_id, c.id`;

async function priced(client: pg.PoolClient, companyId: string, ids: readonly string[]): Promise<Priced[]> {
  const rows = await client.query<{ purchase_id: string; amount_minor: string; usd_minor: string; currency_code: string; minor_exponent: number; units_per_usd: string }>(PRICED_SQL, [companyId, ids]);
  return rows.rows.map((row) => ({ currency: row.currency_code, exponent: row.minor_exponent, rate: row.units_per_usd, purchaseId: row.purchase_id, amount: BigInt(row.amount_minor), usd: BigInt(row.usd_minor) }));
}

/** The rate a part of a purchase is written at: that of the purchase, or, where the division moved it by more than a cent, what the part itself says. */
function rateOfPart(part: Priced): string {
  if (agrees(part.amount, part.rate, part.usd, part.exponent)) return part.rate;
  return formatScaled(divide({ digits: part.amount * 100n, scale: 0 }, { digits: part.usd * 10n ** BigInt(part.exponent), scale: 0 }, 8), 8);
}

/** Out of the stock into an expense: a pair of lines for every purchase the coupons are of. */
function outOfStock(coupons: readonly Priced[], expense: { categoryId: string; tripId?: string; truckId?: string }): LineInput[] {
  const parts = new Map<string, Priced>();
  for (const coupon of coupons) {
    const part = parts.get(coupon.purchaseId);
    if (part) {
      part.amount += coupon.amount;
      part.usd += coupon.usd;
    } else parts.set(coupon.purchaseId, { ...coupon });
  }
  return [...parts.values()].flatMap((part) => {
    const unitsPerUsd = rateOfPart(part);
    return [
      { account: "expense" as const, currency: part.currency, amountMinor: part.amount, usdMinor: part.usd, unitsPerUsd, ...expense },
      { account: "coupon_stock" as const, currency: part.currency, amountMinor: -part.amount, usdMinor: -part.usd, unitsPerUsd },
    ];
  });
}

/** The day a document about `day` is dated: that day, or today when the period it is in is closed. */
export async function openDay(client: pg.PoolClient, acting: Acting, day: string): Promise<string> {
  const closed = await lockPeriod(client, acting.companyId);
  return closed !== null && day <= closed ? businessDay(acting.at, acting.timeZone) : day;
}

/** The category of the diesel: one of a trip that asks for litres; of several, the one drivers ask the owner about. */
export async function fuelCategory(client: pg.PoolClient, companyId: string): Promise<string> {
  const found = await client.query<{ id: string }>(
    `SELECT c.id FROM expense_categories c LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
      WHERE c.company_id = $1 AND c.is_active AND COALESCE(p.is_active, true) AND c.has_fuel_fields AND c.scope_trip AND c.system_code IS NULL
        AND NOT EXISTS (SELECT 1 FROM expense_categories s WHERE s.company_id = c.company_id AND s.parent_id = c.id AND s.is_active)
      ORDER BY (c.driver_mode = 'request') DESC, c.id LIMIT 1 FOR SHARE OF c`,
    [companyId],
  );
  if (!found.rows[0]) throw conflict("no_fuel_category");
  return found.rows[0].id;
}

/** The category of what expired: made the first time a company needs it. */
async function expiredCategory(client: pg.PoolClient, acting: Acting): Promise<string> {
  await client.query(
    `INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof, system_code, created_at, created_by)
     VALUES ($1, 'Просроченные талоны', 'Muddati oʻtgan talonlar', false, false, false, false, true, 'none', 'expired_coupons', $2, $3)
     ON CONFLICT ON CONSTRAINT expense_categories_system_code_key DO NOTHING`,
    [acting.companyId, acting.at, acting.actor],
  );
  return (await client.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'expired_coupons'", [acting.companyId])).rows[0]!.id;
}

// ---------------------------------------------------------------------------------------------------------------
// The purchase

type PurchaseBody = { id: string; codes: string[]; amountMinor: string; currency: string; litersMilli?: string; validUntil?: string; deskId?: number | null; checked?: boolean };

export type CouponPurchase = {
  id: string;
  boughtOn: string;
  validUntil: string;
  expired: boolean;
  litersMilli: string;
  couponCount: number;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  desk: { id: number; name: string } | null;
  createdBy: string | null;
  createdAt: string;
  /** Its coupons by what has become of them: they add up to `couponCount`. */
  free: number;
  withDrivers: number;
  used: number;
  expiredCount: number;
};

type PurchaseRow = {
  id: string;
  bought_on: string;
  valid_until: string;
  liters_milli: string;
  coupon_count: number;
  currency_code: string;
  amount_minor: string;
  usd_minor: string;
  desk_id: string | null;
  desk_name: string | null;
  created_by_name: string | null;
  created_at: Date;
  free: number;
  held: number;
  used: number;
  expired_count: number;
};

/** $1 the company, $2 today. */
const PURCHASES_SQL = `
  SELECT p.id, to_char(p.bought_on, 'YYYY-MM-DD') AS bought_on, to_char(p.valid_until, 'YYYY-MM-DD') AS valid_until, p.liters_milli::text AS liters_milli, p.coupon_count,
         p.currency_code, p.amount_minor::text AS amount_minor, s.usd_minor::text AS usd_minor, k.id AS desk_id, k.name AS desk_name, m.name AS created_by_name, p.created_at,
         s.free, s.held, s.used, s.expired_count
    FROM coupon_purchases p
    CROSS JOIN LATERAL (
      SELECT sum(c.usd_minor) AS usd_minor,
             count(*) FILTER (WHERE c.fill_id IS NOT NULL)::int AS used,
             count(*) FILTER (WHERE c.fill_id IS NULL AND (c.write_off_document_id IS NOT NULL OR p.valid_until < $2::date))::int AS expired_count,
             count(*) FILTER (WHERE c.fill_id IS NULL AND c.write_off_document_id IS NULL AND p.valid_until >= $2::date AND c.driver_id IS NULL)::int AS free,
             count(*) FILTER (WHERE c.fill_id IS NULL AND c.write_off_document_id IS NULL AND p.valid_until >= $2::date AND c.driver_id IS NOT NULL)::int AS held
        FROM coupons c WHERE c.company_id = p.company_id AND c.purchase_id = p.id) s
    LEFT JOIN desk_documents dd ON dd.company_id = p.company_id AND dd.document_id = p.document_id
    LEFT JOIN cash_desks k ON k.company_id = dd.company_id AND k.id = dd.cash_desk_id
    LEFT JOIN memberships m ON m.company_id = p.company_id AND m.user_id = p.created_by
   WHERE p.company_id = $1`;

const toPurchase = (row: PurchaseRow, today: string): CouponPurchase => ({
  id: row.id,
  boughtOn: row.bought_on,
  validUntil: row.valid_until,
  expired: row.valid_until < today,
  litersMilli: row.liters_milli,
  couponCount: row.coupon_count,
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  usdMinor: row.usd_minor,
  desk: row.desk_id === null ? null : { id: idOf(row.desk_id), name: row.desk_name! },
  createdBy: row.created_by_name,
  createdAt: row.created_at.toISOString(),
  free: row.free,
  withDrivers: row.held,
  used: row.used,
  expiredCount: row.expired_count,
});

async function purchaseOf(db: Queryable, companyId: string, id: string, today: string): Promise<CouponPurchase> {
  const row = (await db.query<PurchaseRow>(`${PURCHASES_SQL} AND p.id = $3`, [companyId, today, id])).rows[0];
  if (!row) throw notFound();
  return toPurchase(row, today);
}

/** The codes of a sheet as they are kept, each once, in the order they came. */
function cleanCodes(codes: readonly string[]): string[] {
  const clean = [...new Set(codes.map((code) => code.trim()))];
  if (clean.some((code) => code.length < 6 || code.includes("\0") || Buffer.from(code, "utf8").toString("utf8") !== code)) throw badRequest();
  return clean;
}

async function freshCodes(db: Queryable, companyId: string, codes: readonly string[]): Promise<string[]> {
  const known = new Set((await db.query<{ code: string }>("SELECT code FROM coupon_codes WHERE company_id = $1 AND code = ANY($2::text[])", [companyId, codes])).rows.map((row) => row.code));
  return codes.filter((code) => !known.has(code));
}

/** The desk of the owner (the cash of the company minus the desks of the office) has the money. The database holds only the desks of the office to this. */
export async function requireOwnersCash(client: pg.PoolClient, companyId: string, currency: string, amount: bigint): Promise<void> {
  // Two purchases at once are weighed one after the other.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('coupon_purchase', $1::bigint))", [companyId]);
  let held = (await cashBalances(client, companyId)).find((total) => total.currency === currency)?.amountMinor ?? 0n;
  for (const desk of (await deskTotals(client, companyId)).values()) held -= desk.get(currency) ?? 0n;
  if (held < amount) throw conflict("not_enough");
}

async function buy(client: pg.PoolClient, acting: Acting, body: PurchaseBody): Promise<{ created: boolean; purchase: CouponPurchase }> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  const existing = (await client.query<{ company_id: string }>("SELECT company_id FROM coupon_purchases WHERE id = $1", [body.id])).rows[0];
  if (existing) {
    if (existing.company_id !== companyId) throw conflict("id_conflict");
    return { created: false, purchase: await purchaseOf(client, companyId, body.id, today) };
  }
  const liters = body.litersMilli === undefined ? DEFAULT_LITERS_MILLI : BigInt(body.litersMilli);
  const validUntil = body.validUntil ?? daysBefore(today, -VALID_DAYS);
  if (!isDay(validUntil)) throw badRequest();
  if (validUntil < today) throw conflict("expired");
  await requireCurrency(client, companyId, body.currency);
  const all = cleanCodes(body.codes);
  const codes = await freshCodes(client, companyId, all);
  if (codes.length === 0) throw conflict("already_loaded");
  const count = BigInt(codes.length);
  const amount = BigInt(body.amountMinor);
  // Every coupon is worth something, in the currency and in cents.
  if (amount < count) throw badRequest();
  const deskId = body.deskId ?? null;
  if (deskId !== null) {
    const desk = (await client.query<{ is_active: boolean }>("SELECT is_active FROM cash_desks WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, deskId])).rows[0];
    if (!desk) throw notFound();
    if (!desk.is_active) throw conflict("inactive");
  } else await requireOwnersCash(client, companyId, body.currency, amount);

  const documentId = randomUUID();
  const posted = await postDocument(client, {
    ...acting,
    id: documentId,
    kind: "coupon_purchase",
    docDate: today,
    lines: [
      { account: "coupon_stock", currency: body.currency, amountMinor: amount },
      { account: "cash", currency: body.currency, amountMinor: -amount },
    ],
  });
  const usd = posted.document.lines.find((line) => line.account === "coupon_stock")!.usdMinor;
  if (usd < count) throw badRequest();
  const totalLiters = count * liters;
  const price = usd * 1000n < PRICE_LOW * totalLiters || usd * 1000n > PRICE_HIGH * totalLiters;
  const known = all.length - codes.length;
  const checks = [known > 0 && "known", price && "price"].filter((item) => item !== false);
  if (checks.length > 0 && body.checked !== true) throw new Refusal(409, "check", { checks, known, fresh: codes.length });

  if (deskId !== null) await client.query("INSERT INTO desk_documents (document_id, company_id, cash_desk_id) VALUES ($1, $2, $3)", [documentId, companyId, deskId]);
  await client.query(
    `INSERT INTO coupon_purchases (id, company_id, document_id, bought_on, liters_milli, coupon_count, amount_minor, currency_code, valid_until, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [body.id, companyId, documentId, today, plain(liters), codes.length, plain(amount), body.currency, validUntil, acting.at, acting.actor],
  );
  const coupons = await client.query<{ id: string; number: number }>(
    `INSERT INTO coupons (company_id, purchase_id, number, amount_minor, usd_minor, created_at, created_by)
     SELECT $1, $2, n, CASE WHEN n = $3 THEN $4::bigint ELSE $5::bigint END, CASE WHEN n = $3 THEN $6::bigint ELSE $7::bigint END, $8, $9 FROM generate_series(1, $3::int) AS n
     RETURNING id, number`,
    [companyId, body.id, codes.length, plain(amount - (amount / count) * (count - 1n)), plain(amount / count), plain(usd - (usd / count) * (count - 1n)), plain(usd / count), acting.at, acting.actor],
  );
  const idOfNumber = new Map(coupons.rows.map((row) => [row.number, row.id]));
  // In the order of the codes, so that the same sheet sent twice at once waits and does not lock itself up; and with no
  // error for a code that is there: PostgreSQL would quote it.
  const written = await client.query(
    `INSERT INTO coupon_codes (coupon_id, company_id, code)
     SELECT u.id, $1, u.code FROM unnest($2::bigint[], $3::text[]) AS u (id, code) ORDER BY u.code
     ON CONFLICT DO NOTHING`,
    [companyId, codes.map((_, index) => idOfNumber.get(index + 1)!), codes],
  );
  if (written.rowCount !== codes.length) throw conflict("already_loaded");
  return { created: true, purchase: await purchaseOf(client, companyId, body.id, today) };
}

/**
 * Another last day for a whole purchase. Brought back from the past, its coupons that expired unused are free again and
 * what was written off is taken back; moved into the past, they are written off at once.
 */
async function changeLastDay(client: pg.PoolClient, acting: Acting, id: string, validUntil: string): Promise<CouponPurchase> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  if (!isDay(validUntil)) throw badRequest();
  const purchase = (
    await client.query<{ bought_on: string; valid_until: string }>(
      "SELECT to_char(bought_on, 'YYYY-MM-DD') AS bought_on, to_char(valid_until, 'YYYY-MM-DD') AS valid_until FROM coupon_purchases WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE",
      [companyId, id],
    )
  ).rows[0];
  if (!purchase) throw notFound();
  if (validUntil < purchase.bought_on) throw badRequest();
  if (validUntil !== purchase.valid_until) {
    await client.query("UPDATE coupon_purchases SET valid_until = $3 WHERE company_id = $1 AND id = $2", [companyId, id, validUntil]);
    if (validUntil < today) await writeOff(client, acting, id, validUntil);
    else if (purchase.valid_until < today) {
      const back = await client.query<{ id: string; document_id: string | null }>(
        "SELECT id, write_off_document_id AS document_id FROM coupons WHERE company_id = $1 AND purchase_id = $2 AND fill_id IS NULL ORDER BY id FOR UPDATE",
        [companyId, id],
      );
      await client.query(
        "UPDATE coupons SET request_id = NULL, driver_id = NULL, trip_id = NULL, given_at = NULL, seen_at = NULL, write_off_document_id = NULL, write_off_kind = NULL WHERE company_id = $1 AND id = ANY($2::bigint[])",
        [companyId, back.rows.map((row) => row.id)],
      );
      for (const documentId of new Set(back.rows.map((row) => row.document_id))) if (documentId !== null) await reverseDocument(client, { ...acting, documentId });
    }
  }
  return purchaseOf(client, companyId, id, today);
}

/** Writes off what is left of a purchase whose last day has passed: one document. Answers how many coupons. The purchase is locked by the caller. */
async function writeOff(client: pg.PoolClient, acting: Acting, purchaseId: string, validUntil: string): Promise<number> {
  const companyId = String(acting.companyId);
  const left = (
    await client.query<{ id: string }>("SELECT id FROM coupons WHERE company_id = $1 AND purchase_id = $2 AND fill_id IS NULL AND write_off_document_id IS NULL ORDER BY id FOR UPDATE", [companyId, purchaseId])
  ).rows.map((row) => row.id);
  if (left.length === 0) return 0;
  const documentId = randomUUID();
  const categoryId = await expiredCategory(client, acting);
  await postDocument(client, { ...acting, id: documentId, kind: "coupon_expired", docDate: await openDay(client, acting, daysBefore(validUntil, -1)), lines: outOfStock(await priced(client, companyId, left), { categoryId }) });
  await client.query("UPDATE coupons SET write_off_document_id = $3, write_off_kind = 'coupon_expired' WHERE company_id = $1 AND id = ANY($2::bigint[])", [companyId, left, documentId]);
  return left.length;
}

/**
 * The daily check (notifications.ts): writes off, for every company, the coupons whose last day has passed. A purchase
 * is one transaction, so one that cannot be written off does not hold the others; it is tried again, and the failure
 * is the answer. Run again it finds nothing.
 */
export async function expireCoupons(pool: pg.Pool, at: Date, timeZone: string): Promise<number> {
  // A database that is being updated may not have the tables yet.
  if ((await pool.query<{ there: boolean }>("SELECT to_regclass('coupons') IS NOT NULL AS there")).rows[0]!.there === false) return 0;
  const today = businessDay(at, timeZone);
  const due = await pool.query<{ id: string; company_id: string }>(
    `SELECT p.id, p.company_id FROM coupon_purchases p
      WHERE p.valid_until < $1::date AND EXISTS (SELECT 1 FROM coupons c WHERE c.company_id = p.company_id AND c.purchase_id = p.id AND c.fill_id IS NULL AND c.write_off_document_id IS NULL)
      ORDER BY p.company_id, p.valid_until, p.id`,
    [today],
  );
  let written = 0;
  let failure: unknown = null;
  for (const purchase of due.rows) {
    try {
      written += await withTransaction(pool, null, async (client) => {
        // As it is now: the owner may have moved the day.
        const now = (
          await client.query<{ valid_until: string }>("SELECT to_char(valid_until, 'YYYY-MM-DD') AS valid_until FROM coupon_purchases WHERE company_id = $1 AND id = $2 AND valid_until < $3::date FOR NO KEY UPDATE", [purchase.company_id, purchase.id, today])
        ).rows[0];
        return now ? writeOff(client, { companyId: purchase.company_id, actor: null, at, timeZone }, purchase.id, now.valid_until) : 0;
      });
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== null) throw failure;
  return written;
}

/** The coupons of a purchase for the owner: the last four signs of the code, whose it is, what became of it. */
export type OwnerCoupon = {
  id: number;
  number: number;
  tail: string;
  state: "free" | "given" | "used" | "expired";
  driver: string | null;
  tripNumber: number | null;
  givenAt: string | null;
  usedAt: string | null;
};

async function couponsOfPurchase(db: Queryable, companyId: string, id: string, today: string): Promise<OwnerCoupon[]> {
  const rows = await db.query<{ id: string; number: number; tail: string; state: OwnerCoupon["state"]; driver: string | null; trip_number: number | null; given_at: Date | null; happened_at: Date | null }>(
    `SELECT c.id, c.number, right(k.code, 4) AS tail, d.name AS driver, t.number AS trip_number, c.given_at, f.happened_at,
            CASE WHEN c.fill_id IS NOT NULL THEN 'used' WHEN c.write_off_document_id IS NOT NULL OR p.valid_until < $3::date THEN 'expired' WHEN c.driver_id IS NOT NULL THEN 'given' ELSE 'free' END AS state
       FROM coupons c JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id
       JOIN coupon_codes k ON k.company_id = c.company_id AND k.coupon_id = c.id
       LEFT JOIN drivers d ON d.company_id = c.company_id AND d.id = c.driver_id
       LEFT JOIN trips t ON t.company_id = c.company_id AND t.id = c.trip_id
       LEFT JOIN coupon_fills f ON f.company_id = c.company_id AND f.id = c.fill_id
      WHERE c.company_id = $1 AND c.purchase_id = $2 ORDER BY c.number`,
    [companyId, id, today],
  );
  return rows.rows.map((row) => ({
    id: idOf(row.id),
    number: row.number,
    tail: row.tail,
    state: row.state,
    driver: row.driver,
    tripNumber: row.trip_number,
    givenAt: row.given_at?.toISOString() ?? null,
    usedAt: row.happened_at?.toISOString() ?? null,
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// The stock

/** What can still be used: the coupon is called `c`, its purchase `p`, today is $2. */
const LIVE = "c.company_id = $1 AND c.fill_id IS NULL AND c.write_off_document_id IS NULL AND p.valid_until >= $2::date";
const COUPONS_FROM = "coupons c JOIN coupon_purchases p ON p.company_id = c.company_id AND p.id = c.purchase_id";

/** The litres of a coupon the driver counts in: of the free one that goes first, else of the last sheet bought. */
async function couponLiters(db: Queryable, companyId: string, today: string): Promise<bigint> {
  const found = await db.query<{ liters: string | null }>(
    `SELECT COALESCE((SELECT p.liters_milli FROM ${COUPONS_FROM} WHERE ${LIVE} AND c.driver_id IS NULL ORDER BY p.valid_until, c.id LIMIT 1),
                     (SELECT liters_milli FROM coupon_purchases WHERE company_id = $1 ORDER BY created_at DESC, id LIMIT 1))::text AS liters`,
    [companyId, today],
  );
  return found.rows[0]!.liters === null ? DEFAULT_LITERS_MILLI : BigInt(found.rows[0]!.liters);
}

/** The free coupons in the order they are handed out: the litres of each. */
const freeLiters = async (db: Queryable, companyId: string, today: string): Promise<bigint[]> =>
  (await db.query<{ liters: string }>(`SELECT p.liters_milli::text AS liters FROM ${COUPONS_FROM} WHERE ${LIVE} AND c.driver_id IS NULL ORDER BY p.valid_until, c.id`, [companyId, today])).rows.map((row) => BigInt(row.liters));

/** How many litres of a request the free coupons do not cover. Never more is handed out than was asked. */
const lackingLiters = (free: readonly bigint[], liters: bigint): bigint => free.reduce((left, size) => (size <= left ? left - size : left), liters);

export type HeldCoupons = { count: number; litersMilli: string; nearestUntil: string | null };
const noCoupons = (): HeldCoupons => ({ count: 0, litersMilli: "0", nearestUntil: null });

/** What the drivers of the company hold and can still use, by driver. */
async function heldCoupons(db: Queryable, companyId: string, today: string): Promise<Map<string, HeldCoupons>> {
  const rows = await db.query<{ driver_id: string; count: number; liters: string; until: string }>(
    `SELECT c.driver_id, count(*)::int AS count, sum(p.liters_milli)::text AS liters, to_char(min(p.valid_until), 'YYYY-MM-DD') AS until FROM ${COUPONS_FROM} WHERE ${LIVE} AND c.driver_id IS NOT NULL GROUP BY c.driver_id`,
    [companyId, today],
  );
  return new Map(rows.rows.map((row) => [row.driver_id, { count: row.count, litersMilli: row.liters, nearestUntil: row.until }]));
}

async function stockOf(db: Queryable, companyId: string, today: string) {
  const free = await db.query<{ until: string; count: number; liters: string; usd: string }>(
    `SELECT to_char(p.valid_until, 'YYYY-MM-DD') AS until, count(*)::int AS count, sum(p.liters_milli)::text AS liters, sum(c.usd_minor)::text AS usd FROM ${COUPONS_FROM} WHERE ${LIVE} AND c.driver_id IS NULL GROUP BY p.valid_until ORDER BY p.valid_until`,
    [companyId, today],
  );
  const held = await db.query<{ driver_id: string; name: string; trip_id: string; trip_number: number; plate: string; count: number; liters: string; usd: string; until: string }>(
    `SELECT c.driver_id, d.name, c.trip_id, t.number AS trip_number, k.plate, count(*)::int AS count, sum(p.liters_milli)::text AS liters, sum(c.usd_minor)::text AS usd, to_char(min(p.valid_until), 'YYYY-MM-DD') AS until
       FROM ${COUPONS_FROM} JOIN drivers d ON d.company_id = c.company_id AND d.id = c.driver_id
       JOIN trips t ON t.company_id = c.company_id AND t.id = c.trip_id JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
      WHERE ${LIVE} GROUP BY c.driver_id, d.name, c.trip_id, t.number, k.plate ORDER BY min(p.valid_until), lower(d.name), c.driver_id, c.trip_id`,
    [companyId, today],
  );
  const gone = await db.query<{ count: number; liters: string; usd: string }>(
    `SELECT count(*)::int AS count, COALESCE(sum(p.liters_milli), 0)::text AS liters, COALESCE(sum(c.usd_minor), 0)::text AS usd FROM ${COUPONS_FROM}
      WHERE c.company_id = $1 AND c.fill_id IS NULL AND (c.write_off_document_id IS NOT NULL OR p.valid_until < $2::date)`,
    [companyId, today],
  );
  const sum = (values: string[]) => plain(values.reduce((total, value) => total + BigInt(value), 0n));
  return {
    today,
    couponLitersMilli: plain(await couponLiters(db, companyId, today)),
    free: {
      count: free.rows.reduce((total, row) => total + row.count, 0),
      litersMilli: sum(free.rows.map((row) => row.liters)),
      usdMinor: sum(free.rows.map((row) => row.usd)),
      nearestUntil: free.rows[0]?.until ?? null,
      byDate: free.rows.map((row) => ({ validUntil: row.until, count: row.count, litersMilli: row.liters })),
    },
    drivers: held.rows.map((row) => ({
      driver: { id: idOf(row.driver_id), name: row.name },
      trip: { id: idOf(row.trip_id), number: row.trip_number, truckPlate: row.plate },
      count: row.count,
      litersMilli: row.liters,
      usdMinor: row.usd,
      nearestUntil: row.until,
    })),
    expired: { count: gone.rows[0]!.count, litersMilli: gone.rows[0]!.liters, usdMinor: gone.rows[0]!.usd },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The requests

export type CouponRequest = {
  id: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  /** Handed out by the owner without being asked. */
  byOwner: boolean;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  litersMilli: string;
  /** How many were handed out; null until it is approved. */
  couponCount: number | null;
  createdAt: string;
  decidedAt: string | null;
};

type RequestRow = {
  id: string;
  status: CouponRequest["status"];
  by_owner: boolean;
  driver_id: string;
  driver_name: string;
  trip_id: string;
  trip_number: number;
  plate: string;
  tank_liters: number | null;
  truck_id: string;
  liters_milli: string;
  coupon_count: number | null;
  created_at: Date;
  decided_at: Date | null;
};

const REQUESTS_SQL = `
  SELECT r.id, r.status, r.by_owner, r.driver_id, d.name AS driver_name, r.trip_id, t.number AS trip_number, k.plate, k.tank_liters, t.truck_id,
         r.liters_milli::text AS liters_milli, r.coupon_count, r.created_at, r.decided_at
    FROM coupon_requests r
    JOIN drivers d ON d.company_id = r.company_id AND d.id = r.driver_id
    JOIN trips t ON t.company_id = r.company_id AND t.id = r.trip_id
    JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
   WHERE r.company_id = $1`;

const toRequest = (row: RequestRow): CouponRequest => ({
  id: row.id,
  status: row.status,
  byOwner: row.by_owner,
  driver: { id: idOf(row.driver_id), name: row.driver_name },
  trip: { id: idOf(row.trip_id), number: row.trip_number, truckPlate: row.plate },
  litersMilli: row.liters_milli,
  couponCount: row.coupon_count,
  createdAt: row.created_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
});

async function requestOf(db: Queryable, companyId: string, id: string): Promise<CouponRequest> {
  const row = (await db.query<RequestRow>(`${REQUESTS_SQL} AND r.id = $2`, [companyId, id])).rows[0];
  if (!row) throw conflict("id_conflict");
  return toRequest(row);
}

/** The litres asked for, up to whole coupons. */
function wholeCoupons(litersMilli: string, size: bigint): bigint {
  const count = ceilDiv(BigInt(litersMilli), size);
  if (count > BigInt(MAX_COUPONS)) throw badRequest();
  return count * size;
}

type RequestBody = { id: string; litersMilli: string; checked?: boolean };

async function askForCoupons(client: pg.PoolClient, acting: Acting, driver: SessionDriver, body: RequestBody): Promise<{ created: boolean; request: CouponRequest }> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  const existing = (await client.query<{ company_id: string; driver_id: string }>("SELECT company_id, driver_id FROM coupon_requests WHERE id = $1", [body.id])).rows[0];
  if (existing) {
    if (existing.company_id !== companyId || existing.driver_id !== driver.id) throw conflict("id_conflict");
    return { created: false, request: await requestOf(client, companyId, body.id) };
  }
  // Held, so that its end waits for this request.
  const trip = await tripInTransit(client, companyId, driver.id, true);
  if (!trip) throw conflict("no_trip");
  const liters = wholeCoupons(body.litersMilli, await couponLiters(client, companyId, today));
  const waits = await client.query("SELECT 1 FROM coupon_requests WHERE company_id = $1 AND driver_id = $2 AND status = 'pending' LIMIT 1", [companyId, driver.id]);
  askToCheck([(await heldCoupons(client, companyId, today)).has(driver.id) && "held", waits.rowCount !== 0 && "waiting", (await aboveTanks(client, companyId, trip.truckId, plain(liters))) && "liters"], body.checked);
  await client.query("INSERT INTO coupon_requests (id, company_id, driver_id, trip_id, liters_milli, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)", [body.id, companyId, driver.id, trip.id, plain(liters), acting.at, acting.actor]);
  await note(client, acting, "request_new", { couponRequestId: body.id });
  return { created: true, request: await requestOf(client, companyId, body.id) };
}

/**
 * The free coupons for these litres, those that expire first, locked for whoever takes them. One that another
 * approval has just taken is passed over, not waited for: two approvals at once never hand out one coupon twice.
 */
async function pick(client: pg.PoolClient, companyId: string, liters: bigint, today: string): Promise<string[]> {
  const taken: string[] = [];
  let left = liters;
  while (left > 0n) {
    const next = (
      await client.query<{ id: string; liters: string }>(
        `SELECT c.id, p.liters_milli::text AS liters FROM ${COUPONS_FROM}
          WHERE ${LIVE} AND c.driver_id IS NULL AND p.liters_milli <= $3 AND c.id <> ALL($4::bigint[]) ORDER BY p.valid_until, c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
        [companyId, today, plain(left), taken],
      )
    ).rows[0];
    if (!next) {
      const free = await freeLiters(client, companyId, today);
      throw new Refusal(409, "not_enough_coupons", { missing: Number(ceilDiv(left, await couponLiters(client, companyId, today))), missingLitersMilli: plain(left), freeLitersMilli: plain(free.reduce((sum, size) => sum + size, 0n)) });
    }
    taken.push(next.id);
    left -= BigInt(next.liters);
  }
  return taken;
}

const give = (client: pg.PoolClient, acting: Acting, coupons: readonly string[], request: { id: string; driverId: string; tripId: string }) =>
  client.query("UPDATE coupons SET request_id = $3, driver_id = $4, trip_id = $5, given_at = $6 WHERE company_id = $1 AND id = ANY($2::bigint[])", [acting.companyId, coupons, request.id, request.driverId, request.tripId, acting.at]);

/** The owner hands coupons out without being asked: an approved request that says so. */
async function handOut(client: pg.PoolClient, acting: Acting, body: RequestBody & { driverId: number }): Promise<{ created: boolean; request: CouponRequest }> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  const existing = (await client.query<{ company_id: string; driver_id: string; by_owner: boolean }>("SELECT company_id, driver_id, by_owner FROM coupon_requests WHERE id = $1", [body.id])).rows[0];
  if (existing) {
    if (existing.company_id !== companyId || !existing.by_owner || existing.driver_id !== String(body.driverId)) throw conflict("id_conflict");
    return { created: false, request: await requestOf(client, companyId, body.id) };
  }
  const driver = (await client.query<{ id: string }>("SELECT id FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, body.driverId])).rows[0];
  if (!driver) throw notFound();
  const trip = await tripInTransit(client, companyId, driver.id, true);
  if (!trip) throw conflict("no_trip");
  const liters = wholeCoupons(body.litersMilli, await couponLiters(client, companyId, today));
  askToCheck([(await heldCoupons(client, companyId, today)).has(driver.id) && "held", (await aboveTanks(client, companyId, trip.truckId, plain(liters))) && "liters"], body.checked);
  const coupons = await pick(client, companyId, liters, today);
  await client.query(
    `INSERT INTO coupon_requests (id, company_id, driver_id, trip_id, by_owner, liters_milli, status, coupon_count, decided_at, decided_by, created_at, created_by)
     VALUES ($1, $2, $3, $4, true, $5, 'approved', $6, $7, $8, $7, $8)`,
    [body.id, companyId, driver.id, trip.id, plain(liters), coupons.length, acting.at, acting.actor],
  );
  await give(client, acting, coupons, { id: body.id, driverId: driver.id, tripId: trip.id });
  await note(client, acting, "request_approved", { couponRequestId: body.id });
  return { created: true, request: await requestOf(client, companyId, body.id) };
}

/** The owner's word, or the driver's change of mind. A second press of the same button answers as the first. */
async function decide(client: pg.PoolClient, acting: Acting, id: string, to: "approved" | "rejected" | "cancelled", driverId?: string): Promise<CouponRequest> {
  const companyId = String(acting.companyId);
  const whose = (await client.query<{ driver_id: string; trip_id: string }>("SELECT driver_id, trip_id FROM coupon_requests WHERE company_id = $1 AND id = $2", [companyId, id])).rows[0];
  if (!whose || (driverId !== undefined && whose.driver_id !== driverId)) throw notFound();
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, whose.driver_id]);
  // The end of the trip cancels its requests: it waits for this one, or this one finds it cancelled.
  await client.query("SELECT 1 FROM trips WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, whose.trip_id]);
  const locked = (await client.query<{ status: CouponRequest["status"]; liters_milli: string }>("SELECT status, liters_milli::text AS liters_milli FROM coupon_requests WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, id])).rows[0]!;
  if (locked.status !== to) {
    if (locked.status !== "pending") throw conflict("wrong_status");
    const coupons = to === "approved" ? await pick(client, companyId, BigInt(locked.liters_milli), businessDay(acting.at, acting.timeZone)) : [];
    await client.query("UPDATE coupon_requests SET status = $3, coupon_count = $4, decided_at = $5, decided_by = $6 WHERE company_id = $1 AND id = $2", [companyId, id, to, to === "approved" ? coupons.length : null, acting.at, acting.actor]);
    if (to === "approved") await give(client, acting, coupons, { id, driverId: whose.driver_id, tripId: whose.trip_id });
    if (to !== "cancelled") await note(client, acting, to === "approved" ? "request_approved" : "request_rejected", { couponRequestId: id });
  }
  return requestOf(client, companyId, id);
}

/** The trip is over (closing.ts): what waited is cancelled, and coupons that were not used are the owner's again. */
export async function endCoupons(client: pg.PoolClient, acting: Acting, tripId: string): Promise<void> {
  // A database that is being updated may not have the tables yet.
  if ((await client.query<{ there: boolean }>("SELECT to_regclass('coupons') IS NOT NULL AS there")).rows[0]!.there === false) return;
  await client.query("UPDATE coupon_requests SET status = 'cancelled', decided_at = $3, decided_by = $4 WHERE company_id = $1 AND trip_id = $2 AND status = 'pending'", [acting.companyId, tripId, acting.at, acting.actor]);
  const back = await client.query<{ id: string }>("SELECT id FROM coupons WHERE company_id = $1 AND trip_id = $2 AND fill_id IS NULL AND write_off_document_id IS NULL ORDER BY id FOR UPDATE", [acting.companyId, tripId]);
  await client.query("UPDATE coupons SET request_id = NULL, driver_id = NULL, trip_id = NULL, given_at = NULL, seen_at = NULL WHERE company_id = $1 AND id = ANY($2::bigint[])", [acting.companyId, back.rows.map((row) => row.id)]);
}

/**
 * The four buttons of the driver's form, in whole coupons and never above the tanks: full tanks always; what he usually
 * asks for (two times or more in his last 20 requests, coupons and money alike, three amounts at most); the rest from
 * the usual amounts. `suggested` stands in the form at once: his most frequent amount, else 400 litres.
 */
export async function quickLiters(db: Queryable, companyId: string, driverId: string, size: bigint, tankLiters: number | null): Promise<{ quick: string[]; suggested: string }> {
  const past = await db.query<{ liters: string }>(
    `SELECT liters_milli::text AS liters FROM (
       SELECT liters_milli, created_at FROM coupon_requests WHERE company_id = $1 AND driver_id = $2 AND NOT by_owner AND status NOT IN ('rejected', 'cancelled')
       UNION ALL
       SELECT liters_milli, created_at FROM payment_requests WHERE company_id = $1 AND driver_id = $2 AND liters_milli IS NOT NULL AND status NOT IN ('rejected', 'cancelled')
     ) asked ORDER BY created_at DESC LIMIT 20`,
    [companyId, driverId],
  );
  const top = BigInt(tankLiters ?? TANKS_UNKNOWN_LITERS) * 1000n;
  const times = new Map<bigint, number>();
  for (const row of past.rows) {
    const liters = ceilDiv(BigInt(row.liters), size) * size;
    if (liters <= top) times.set(liters, (times.get(liters) ?? 0) + 1);
  }
  const habits = [...times].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([liters]) => liters);
  const full = (top / size) * size;
  const offered = [full, ...habits, ...USUAL_LITERS.map((liters) => BigInt(liters) * 1000n)].filter((liters) => liters > 0n && liters % size === 0n && liters <= top);
  const quick = [...new Set(offered)].slice(0, 4).sort((a, b) => (a < b ? -1 : 1));
  const suggested = habits[0] ?? quick.find((liters) => liters === 400_000n) ?? quick[0] ?? size;
  return { quick: quick.map(plain), suggested: plain(suggested) };
}

// ---------------------------------------------------------------------------------------------------------------
// Filling up

export type CouponFill = {
  id: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number; truckPlate: string };
  couponCount: number;
  litersMilli: string;
  usdMinor: string;
  odometerKm: number;
  happenedAt: string;
  cancelledAt: string | null;
};

type FillRow = {
  id: string;
  driver_id: string;
  driver_name: string;
  trip_id: string;
  trip_number: number;
  plate: string;
  coupon_count: number;
  liters_milli: string;
  usd_minor: string;
  odometer_km: number;
  happened_at: Date;
  cancelled_at: Date | null;
};

const FILLS_SQL = `
  SELECT f.id, f.driver_id, d.name AS driver_name, f.trip_id, t.number AS trip_number, k.plate, f.coupon_count, f.liters_milli::text AS liters_milli,
         (SELECT sum(l.usd_minor) FROM entry_lines l WHERE l.document_id = f.document_id AND l.account = 'expense')::text AS usd_minor, f.odometer_km, f.happened_at, f.cancelled_at
    FROM coupon_fills f
    JOIN drivers d ON d.company_id = f.company_id AND d.id = f.driver_id
    JOIN trips t ON t.company_id = f.company_id AND t.id = f.trip_id
    JOIN trucks k ON k.company_id = f.company_id AND k.id = f.truck_id
   WHERE f.company_id = $1`;

const toFill = (row: FillRow): CouponFill => ({
  id: row.id,
  driver: { id: idOf(row.driver_id), name: row.driver_name },
  trip: { id: idOf(row.trip_id), number: row.trip_number, truckPlate: row.plate },
  couponCount: row.coupon_count,
  litersMilli: row.liters_milli,
  usdMinor: row.usd_minor,
  odometerKm: row.odometer_km,
  happenedAt: row.happened_at.toISOString(),
  cancelledAt: row.cancelled_at?.toISOString() ?? null,
});

async function fillOf(db: Queryable, companyId: string, id: string): Promise<CouponFill> {
  const row = (await db.query<FillRow>(`${FILLS_SQL} AND f.id = $2`, [companyId, id])).rows[0];
  if (!row) throw conflict("id_conflict");
  return toFill(row);
}

type FillBody = { id: string; couponIds: number[]; odometerKm: number; happenedAt?: string; checked?: boolean };
type HeldCoupon = { id: string; liters_milli: string; valid_until: string; given_at: Date; fill_id: string | null; write_off_document_id: string | null };

async function fillUp(client: pg.PoolClient, acting: Acting, driver: SessionDriver, body: FillBody): Promise<{ created: boolean; fill: CouponFill }> {
  const companyId = String(acting.companyId);
  const existing = (await client.query<{ company_id: string; driver_id: string }>("SELECT company_id, driver_id FROM coupon_fills WHERE id = $1", [body.id])).rows[0];
  if (existing) {
    if (existing.company_id !== companyId || existing.driver_id !== driver.id) throw conflict("id_conflict");
    return { created: false, fill: await fillOf(client, companyId, body.id) };
  }
  const trip = await tripInTransit(client, companyId, driver.id, true);
  if (!trip) throw conflict("no_trip");
  const coupons = (
    await client.query<HeldCoupon>(
      `SELECT c.id, p.liters_milli::text AS liters_milli, to_char(p.valid_until, 'YYYY-MM-DD') AS valid_until, c.given_at, c.fill_id, c.write_off_document_id
         FROM ${COUPONS_FROM} WHERE c.company_id = $1 AND c.driver_id = $2 AND c.trip_id = $3 AND c.id = ANY($4::bigint[]) ORDER BY c.id FOR UPDATE OF c`,
      [companyId, driver.id, trip.id, body.couponIds],
    )
  ).rows;
  // One that is not his is, from here, no coupon at all.
  if (coupons.length !== body.couponIds.length) throw notFound();
  if (coupons.some((coupon) => coupon.fill_id !== null)) throw conflict("coupon_used");
  // One kept in the phone says when it was: not before he had the coupons, and not after now.
  const given = coupons.reduce((latest, coupon) => (coupon.given_at > latest ? coupon.given_at : latest), coupons[0]!.given_at);
  const said = body.happenedAt === undefined ? acting.at : new Date(body.happenedAt);
  const happenedAt = said > acting.at ? acting.at : said < given ? given : said;
  const day = businessDay(happenedAt, acting.timeZone);
  if (coupons.some((coupon) => coupon.valid_until < day)) throw conflict("coupon_expired");
  const last = await lastOdometer(client, companyId, trip.id);
  if (body.odometerKm < last) throw conflict("odometer_below");
  const liters = coupons.reduce((sum, coupon) => sum + BigInt(coupon.liters_milli), 0n);
  askToCheck([last > 0 && body.odometerKm - last > ODOMETER_JUMP_KM && "odometer", (await aboveTanks(client, companyId, trip.truckId, plain(liters))) && "liters"], body.checked);

  const ids = coupons.map((coupon) => coupon.id);
  const documentId = randomUUID();
  await postDocument(client, {
    ...acting,
    id: documentId,
    kind: "coupon_use",
    docDate: await openDay(client, acting, day),
    tripId: trip.id,
    truckId: trip.truckId,
    lines: outOfStock(await priced(client, companyId, ids), { categoryId: await fuelCategory(client, companyId), tripId: trip.id, truckId: trip.truckId }),
  });
  await client.query(
    `INSERT INTO coupon_fills (id, company_id, document_id, driver_id, trip_id, truck_id, coupon_count, liters_milli, odometer_km, happened_at, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [body.id, companyId, documentId, driver.id, trip.id, trip.truckId, ids.length, plain(liters), body.odometerKm, happenedAt, acting.at, acting.actor],
  );
  await client.query("UPDATE coupons SET fill_id = $3, write_off_document_id = NULL, write_off_kind = NULL WHERE company_id = $1 AND id = ANY($2::bigint[])", [companyId, ids, body.id]);
  for (const writtenOff of new Set(coupons.map((coupon) => coupon.write_off_document_id))) if (writtenOff !== null) await writeOffLess(client, acting, writtenOff);
  return { created: true, fill: await fillOf(client, companyId, body.id) };
}

/** Some coupons of a write-off turned out to be used in time: it is written anew for the rest, or taken back when there is no rest. */
async function writeOffLess(client: pg.PoolClient, acting: Acting, documentId: string): Promise<void> {
  const companyId = String(acting.companyId);
  const rest = (await client.query<{ id: string }>("SELECT id FROM coupons WHERE company_id = $1 AND write_off_document_id = $2 ORDER BY id FOR UPDATE", [companyId, documentId])).rows.map((row) => row.id);
  if (rest.length === 0) {
    await reverseDocument(client, { ...acting, documentId });
    return;
  }
  const docDate = (await client.query<{ day: string }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE company_id = $1 AND id = $2", [companyId, documentId])).rows[0]!.day;
  const id = randomUUID();
  await replaceDocument(client, { ...acting, documentId, document: { id, docDate, lines: outOfStock(await priced(client, companyId, rest), { categoryId: await expiredCategory(client, acting) }) } });
  await client.query("UPDATE coupons SET write_off_document_id = $3 WHERE company_id = $1 AND id = ANY($2::bigint[])", [companyId, rest, id]);
}

/** The driver takes his "filled up" back: the coupons are his again. While the trip is on the road. */
async function cancelFill(client: pg.PoolClient, acting: Acting, driver: SessionDriver, id: string): Promise<CouponFill> {
  const companyId = String(acting.companyId);
  const found = (await client.query<{ trip_id: string }>("SELECT trip_id FROM coupon_fills WHERE company_id = $1 AND id = $2 AND driver_id = $3", [companyId, id, driver.id])).rows[0];
  if (!found) throw notFound();
  const trip = (await client.query<{ status: string }>("SELECT status FROM trips WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, found.trip_id])).rows[0]!;
  const fill = (await client.query<{ document_id: string; cancelled_at: Date | null }>("SELECT document_id, cancelled_at FROM coupon_fills WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, id])).rows[0]!;
  if (fill.cancelled_at === null) {
    if (trip.status !== "in_transit") throw conflict("locked");
    const ids = (await client.query<{ id: string }>("SELECT id FROM coupons WHERE company_id = $1 AND fill_id = $2 ORDER BY id FOR UPDATE", [companyId, id])).rows.map((row) => row.id);
    await client.query("UPDATE coupon_fills SET cancelled_at = $3, cancelled_by = $4 WHERE company_id = $1 AND id = $2", [companyId, id, acting.at, acting.actor]);
    await client.query("UPDATE coupons SET fill_id = NULL WHERE company_id = $1 AND id = ANY($2::bigint[])", [companyId, ids]);
    await reverseDocument(client, { ...acting, documentId: fill.document_id });
  }
  return fillOf(client, companyId, id);
}

// ---------------------------------------------------------------------------------------------------------------
// What the driver sees

/** A coupon in the hands of its driver. `code` is what the QR is drawn from, and is never shown as text. */
export type MyCoupon = { id: number; litersMilli: string; validUntil: string; code: string; isNew: boolean };

async function myCoupons(db: Queryable, companyId: string, driverId: string, today: string): Promise<MyCoupon[]> {
  const rows = await db.query<{ id: string; liters: string; until: string; code: string; is_new: boolean }>(
    `SELECT c.id, p.liters_milli::text AS liters, to_char(p.valid_until, 'YYYY-MM-DD') AS until, k.code, c.seen_at IS NULL AS is_new
       FROM ${COUPONS_FROM} JOIN coupon_codes k ON k.company_id = c.company_id AND k.coupon_id = c.id
      WHERE ${LIVE} AND c.driver_id = $3 ORDER BY p.valid_until, c.id`,
    [companyId, today, driverId],
  );
  return rows.rows.map((row) => ({ id: idOf(row.id), litersMilli: row.liters, validUntil: row.until, code: row.code, isNew: row.is_new }));
}

async function myRequests(db: Queryable, companyId: string, driver: SessionDriver, today: string) {
  const trip = await tripInTransit(db, companyId, driver.id);
  const tankLiters = trip ? ((await db.query<{ tank_liters: number | null }>("SELECT tank_liters FROM trucks WHERE company_id = $1 AND id = $2", [companyId, trip.truckId])).rows[0]?.tank_liters ?? null) : null;
  const size = await couponLiters(db, companyId, today);
  const { quick, suggested } = await quickLiters(db, companyId, driver.id, size, tankLiters);
  const requests = await db.query<RequestRow>(`${REQUESTS_SQL} AND r.driver_id = $2 ORDER BY r.created_at DESC, r.id LIMIT 50`, [companyId, driver.id]);
  const fills = await db.query<FillRow>(`${FILLS_SQL} AND f.driver_id = $2 ORDER BY f.happened_at DESC, f.id LIMIT 50`, [companyId, driver.id]);
  return {
    today,
    trip: trip ? { id: idOf(trip.id), number: trip.number, truckPlate: trip.plate } : null,
    couponLitersMilli: plain(size),
    quickLitersMilli: quick,
    suggestedLitersMilli: suggested,
    tankLiters,
    lastOdometerKm: trip ? await lastOdometer(db, companyId, trip.id) : 0,
    held: (await heldCoupons(db, companyId, today)).get(driver.id) ?? noCoupons(),
    requests: requests.rows.map(toRequest),
    fills: fills.rows.map(toFill),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The routes

const CODES = { type: "array", minItems: 1, maxItems: MAX_CODES, items: { type: "string", minLength: 6, maxLength: 500 } } as const;
const CHECK_CODES_BODY = { type: "object", required: ["codes"], additionalProperties: false, properties: { codes: CODES } } as const;
const PURCHASE_BODY = {
  type: "object",
  required: ["id", "codes", "amountMinor", "currency"],
  additionalProperties: false,
  properties: { id: UUID, codes: CODES, amountMinor: AMOUNT, currency: CURRENCY, litersMilli: LITERS, validUntil: DAY, deskId: { anyOf: [ID, { type: "null" }] }, checked: { type: "boolean" } },
} as const;
const LAST_DAY_BODY = { type: "object", required: ["validUntil"], additionalProperties: false, properties: { validUntil: DAY } } as const;
const REQUEST_BODY = { type: "object", required: ["id", "litersMilli"], additionalProperties: false, properties: { id: UUID, litersMilli: LITERS, checked: { type: "boolean" } } } as const;
const HAND_OUT_BODY = { type: "object", required: ["id", "driverId", "litersMilli"], additionalProperties: false, properties: { ...REQUEST_BODY.properties, driverId: ID } } as const;
const FILL_BODY = {
  type: "object",
  required: ["id", "couponIds", "odometerKm"],
  additionalProperties: false,
  properties: { id: UUID, couponIds: { type: "array", minItems: 1, maxItems: MAX_COUPONS, uniqueItems: true, items: ID }, odometerKm: ODOMETER, happenedAt: { type: "string", format: "date-time" }, checked: { type: "boolean" } },
} as const;
const PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;
const PAGE_QUERY = { type: "object", additionalProperties: false, properties: { limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" }, offset: { type: "string", pattern: "^[0-9]{1,6}$" } } } as const;
type PageQuery = { limit?: string; offset?: string };
const pageOf = (query: PageQuery) => ({ limit: Math.min(Number(query.limit ?? PAGE_SIZE), 200), offset: Number(query.offset ?? 0) });

/** What the database refuses on its own when two requests come at once. */
const CONSTRAINTS: Record<string, Refusal> = {
  ...DOCUMENT_CONSTRAINTS,
  coupon_purchases_pkey: conflict("id_conflict"),
  coupon_requests_pkey: conflict("id_conflict"),
  coupon_fills_pkey: conflict("id_conflict"),
  coupon_codes_code_key: conflict("already_loaded"),
  coupon_requests_status_step: conflict("wrong_status"),
  coupons_used_once: conflict("coupon_used"),
};

export async function registerCoupons(app: FastifyInstance, options: { pool: pg.Pool; now: () => Date; timeZone: string }) {
  const { pool, now, timeZone } = options;
  const drivers = { onRequest: [app.authenticate, requireDriver] };
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !OWNERS.includes(request.auth.role)) return reply.code(403).send({ error: "forbidden" });
  };
  const owners = { onRequest: [app.authenticate, requireOwner] };
  const today = () => businessDay(now(), timeZone);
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
  /** What a route reads: a refusal inside becomes the answer. */
  const read = async <Result>(reply: FastifyReply, work: () => Promise<Result>) => {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code, ...error.details });
    }
  };

  // The owner and the admin: the purchases.
  app.post<{ Body: { codes: string[] } }>("/api/coupon-purchases/check-codes", { ...owners, schema: { body: CHECK_CODES_BODY } }, (request, reply) =>
    read(reply, async () => {
      const codes = cleanCodes(request.body.codes);
      const fresh = (await freshCodes(pool, request.auth!.company.id, codes)).length;
      return { fresh, known: codes.length - fresh };
    }),
  );

  app.post<{ Body: PurchaseBody }>("/api/coupon-purchases", { ...owners, schema: { body: PURCHASE_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client) => buy(client, acting(request), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ purchase: result.purchase });
  });

  app.get<{ Querystring: PageQuery }>("/api/coupon-purchases", { ...owners, schema: { querystring: PAGE_QUERY } }, async (request) => {
    const companyId = request.auth!.company.id;
    const { limit, offset } = pageOf(request.query);
    const day = today();
    const rows = await pool.query<PurchaseRow>(`${PURCHASES_SQL} ORDER BY p.created_at DESC, p.id LIMIT $3 OFFSET $4`, [companyId, day, limit, offset]);
    const total = (await pool.query<{ total: number }>("SELECT count(*)::int AS total FROM coupon_purchases WHERE company_id = $1", [companyId])).rows[0]!.total;
    return { purchases: rows.rows.map((row) => toPurchase(row, day)), total };
  });

  app.get<{ Params: { id: string } }>("/api/coupon-purchases/:id", { ...owners, schema: { params: PARAMS } }, (request, reply) =>
    read(reply, async () => {
      const companyId = request.auth!.company.id;
      const day = today();
      return { purchase: { ...(await purchaseOf(pool, companyId, request.params.id, day)), coupons: await couponsOfPurchase(pool, companyId, request.params.id, day) } };
    }),
  );

  app.patch<{ Params: { id: string }; Body: { validUntil: string } }>("/api/coupon-purchases/:id", { ...owners, schema: { params: PARAMS, body: LAST_DAY_BODY } }, async (request, reply) => {
    const purchase = await act(request, reply, (client) => changeLastDay(client, acting(request), request.params.id, request.body.validUntil));
    if (reply.sent || !purchase) return reply;
    return { purchase };
  });

  app.get("/api/coupons", owners, (request) => stockOf(pool, request.auth!.company.id, today()));

  app.get<{ Querystring: PageQuery }>("/api/coupon-fills", { ...owners, schema: { querystring: PAGE_QUERY } }, async (request) => {
    const companyId = request.auth!.company.id;
    const { limit, offset } = pageOf(request.query);
    const rows = await pool.query<FillRow>(`${FILLS_SQL} ORDER BY f.happened_at DESC, f.id LIMIT $2 OFFSET $3`, [companyId, limit, offset]);
    const total = (await pool.query<{ total: number }>("SELECT count(*)::int AS total FROM coupon_fills WHERE company_id = $1", [companyId])).rows[0]!.total;
    return { fills: rows.rows.map(toFill), total };
  });

  // The owner and the admin: the requests.
  app.get("/api/coupon-requests", owners, async (request) => {
    const companyId = request.auth!.company.id;
    const day = today();
    const rows = await pool.query<RequestRow>(`${REQUESTS_SQL} AND r.status = 'pending' ORDER BY r.created_at, r.id LIMIT 200`, [companyId]);
    const [free, size, held] = [await freeLiters(pool, companyId, day), await couponLiters(pool, companyId, day), await heldCoupons(pool, companyId, day)];
    const requests = [];
    for (const row of rows.rows) {
      requests.push({
        ...toRequest(row),
        // Each request against all that is free, as if it were the only one.
        missing: Number(ceilDiv(lackingLiters(free, BigInt(row.liters_milli)), size)),
        held: held.get(row.driver_id) ?? noCoupons(),
        tankLiters: row.tank_liters,
        aboveTanks: await aboveTanks(pool, companyId, row.truck_id, row.liters_milli),
      });
    }
    return { requests, couponLitersMilli: plain(size), freeCount: free.length, freeLitersMilli: plain(free.reduce((sum, liters) => sum + liters, 0n)) };
  });

  app.post<{ Body: RequestBody & { driverId: number } }>("/api/coupon-requests", { ...owners, schema: { body: HAND_OUT_BODY } }, async (request, reply) => {
    const result = await act(request, reply, (client) => handOut(client, acting(request), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request });
  });

  for (const [path, to] of [
    ["approve", "approved"],
    ["reject", "rejected"],
  ] as const) {
    app.post<{ Params: { id: string } }>(`/api/coupon-requests/:id/${path}`, { ...owners, schema: { params: PARAMS } }, async (request, reply) => {
      const result = await act(request, reply, (client) => decide(client, acting(request), request.params.id, to));
      if (reply.sent || !result) return reply;
      return { request: result };
    });
  }

  // The driver.
  app.get("/api/me/coupons", drivers, (request, reply) =>
    read(reply, async () => {
      const driver = await sessionDriver(pool, request.auth);
      const day = today();
      // Codes: nothing between the server and the phone keeps this answer.
      reply.header("cache-control", "no-store");
      return { today: day, coupons: await myCoupons(pool, request.auth!.company.id, driver.id, day) };
    }),
  );

  app.post("/api/me/coupons/seen", drivers, async (request, reply) => {
    const seen = await act(request, reply, async (client) => {
      const driver = await sessionDriver(client, request.auth, { lock: true });
      const mine = await client.query<{ id: string }>("SELECT id FROM coupons WHERE company_id = $1 AND driver_id = $2 AND seen_at IS NULL AND fill_id IS NULL AND write_off_document_id IS NULL ORDER BY id FOR UPDATE", [request.auth!.company.id, driver.id]);
      await client.query("UPDATE coupons SET seen_at = $3 WHERE company_id = $1 AND id = ANY($2::bigint[])", [request.auth!.company.id, mine.rows.map((row) => row.id), now()]);
      return { seen: mine.rows.length };
    });
    if (reply.sent || !seen) return reply;
    return seen;
  });

  app.get("/api/me/coupon-requests", drivers, (request, reply) => read(reply, async () => myRequests(pool, request.auth!.company.id, await sessionDriver(pool, request.auth), today())));

  app.post<{ Body: RequestBody }>("/api/me/coupon-requests", { ...drivers, schema: { body: REQUEST_BODY } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => askForCoupons(client, acting(request), await sessionDriver(client, request.auth, { lock: true }), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ request: result.request });
  });

  app.post<{ Params: { id: string } }>("/api/me/coupon-requests/:id/cancel", { ...drivers, schema: { params: PARAMS } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => decide(client, acting(request), request.params.id, "cancelled", (await sessionDriver(client, request.auth, { lock: true })).id));
    if (reply.sent || !result) return reply;
    return { request: result };
  });

  app.post<{ Body: FillBody }>("/api/me/coupon-fills", { ...drivers, schema: { body: FILL_BODY } }, async (request, reply) => {
    const result = await act(request, reply, async (client) => fillUp(client, acting(request), await sessionDriver(client, request.auth, { lock: true }), request.body));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ fill: result.fill });
  });

  app.post<{ Params: { id: string } }>("/api/me/coupon-fills/:id/cancel", { ...drivers, schema: { params: PARAMS } }, async (request, reply) => {
    const fill = await act(request, reply, async (client) => cancelFill(client, acting(request), await sessionDriver(client, request.auth, { lock: true }), request.params.id));
    if (reply.sent || !fill) return reply;
    return { fill };
  });
}
