import { randomUUID } from "node:crypto";
import type pg from "pg";

/** What the journal tests share: rows written straight into the tables, and what the database answers to them. */

export const FOREIGN_KEY = "23503";
export const UNIQUE = "23505";
export const CHECK = "23514";
export const NOT_NULL = "23502";

export type Refused = { code: string | undefined; constraint: string | undefined };
export const ACCEPTED: Refused = { code: "accepted", constraint: undefined };

type Db = pg.Pool | pg.PoolClient;

const refusalOf = (error: unknown): Refused => ({ code: (error as { code?: string }).code, constraint: (error as { constraint?: string }).constraint });

/** What the database answers to one statement on its own (a transaction of one statement): the refusal, or ACCEPTED. */
export async function rejected(db: Db, sql: string, params: unknown[] = []): Promise<Refused> {
  try {
    await db.query(sql, params);
  } catch (error) {
    return refusalOf(error);
  }
  return ACCEPTED;
}

/**
 * Runs `work` in one transaction of its own connection and commits. The refusal of the database, wherever it came
 * (at a statement, or at the commit, where the deferred checks of the journal run), or ACCEPTED.
 */
export async function attempt(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<unknown>): Promise<Refused> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await work(client);
    await client.query("COMMIT");
    return ACCEPTED;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    return refusalOf(error);
  } finally {
    client.release();
  }
}

/**
 * What one statement is answered inside a transaction that goes on afterwards (a savepoint is put before it and
 * taken back when it is refused).
 */
export async function refusedInside(client: pg.PoolClient, sql: string, params: unknown[] = []): Promise<Refused> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT attempt");
    return ACCEPTED;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return refusalOf(error);
  }
}

export const uuid = (): string => randomUUID();

export type Dimensions = Partial<Record<"driver_id" | "client_id" | "trip_id" | "truck_id" | "load_id" | "category_id", string | number | null>>;

/** A document written straight into the table. `extra` are further columns by name. */
export function insertDocument(db: Db, companyId: number | string, id: string, kind = "owner_contribution", docDate = "2026-11-20", extra: Record<string, unknown> = {}) {
  const columns = ["id", "company_id", "kind", "doc_date", ...Object.keys(extra)];
  return db.query(`INSERT INTO documents (${columns.join(", ")}) VALUES (${columns.map((_name, index) => `$${index + 1}`).join(", ")})`, [id, companyId, kind, docDate, ...Object.values(extra)]);
}

export const LINE_SQL = `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor,
                                                  driver_id, client_id, trip_id, truck_id, load_id, category_id)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`;

export const lineParams = (
  companyId: number | string,
  documentId: string,
  account: string,
  currency: string,
  amountMinor: number | string,
  unitsPerUsd: number | string,
  usdMinor: number | string,
  dimensions: Dimensions = {},
): unknown[] => [
  companyId,
  documentId,
  account,
  currency,
  amountMinor,
  unitsPerUsd,
  usdMinor,
  dimensions.driver_id ?? null,
  dimensions.client_id ?? null,
  dimensions.trip_id ?? null,
  dimensions.truck_id ?? null,
  dimensions.load_id ?? null,
  dimensions.category_id ?? null,
];

/** A line written straight into the table. */
export function insertLine(
  db: Db,
  companyId: number | string,
  documentId: string,
  account: string,
  currency: string,
  amountMinor: number | string,
  unitsPerUsd: number | string,
  usdMinor: number | string,
  dimensions: Dimensions = {},
) {
  return db.query(LINE_SQL, lineParams(companyId, documentId, account, currency, amountMinor, unitsPerUsd, usdMinor, dimensions));
}

/** A whole document that the journal accepts: 100.00 dollars into the cash desk from the owner's capital. */
export async function insertPair(db: Db, companyId: number | string, id: string, kind = "owner_contribution", docDate = "2026-11-20", extra: Record<string, unknown> = {}): Promise<void> {
  await insertDocument(db, companyId, id, kind, docDate, extra);
  await insertLine(db, companyId, id, "cash", "USD", 10000, 1, 10000);
  await insertLine(db, companyId, id, "owner_equity", "USD", -10000, 1, -10000);
}

/** The reversal of a document, as the server writes it: the document of kind "reversal" and the lines with the signs turned. */
export async function insertReversal(db: Db, companyId: number | string, originalId: string, id: string, docDate: string, extra: Record<string, unknown> = {}): Promise<void> {
  // The value date of the target, as the server copies it: a reversal with another one is refused.
  const target = await db.query<{ value_date: string }>("SELECT to_char(value_date, 'YYYY-MM-DD') AS value_date FROM documents WHERE id = $1", [originalId]);
  await insertDocument(db, companyId, id, "reversal", docDate, { reverses_document_id: originalId, value_date: target.rows[0]?.value_date ?? docDate, ...extra });
  await db.query(
    `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id)
     SELECT company_id, $1, account, currency_code, -amount_minor, units_per_usd, -usd_minor, driver_id, client_id, trip_id, truck_id, load_id, category_id
       FROM entry_lines WHERE document_id = $2 ORDER BY id`,
    [id, originalId],
  );
}

/** A trip written straight into the table: "created", numbered after the last one of its company unless said. Returns its id. */
export async function insertTrip(db: Db, companyId: number | string, truckId: number | string, driverId: number | string, extra: Record<string, unknown> = {}): Promise<number> {
  const names = Object.keys(extra);
  const number = names.includes("number") ? "" : ", number";
  const result = await db.query<{ id: string }>(
    `INSERT INTO trips (company_id, truck_id, driver_id${number}${names.map((name) => `, ${name}`).join("")})
     VALUES ($1, $2, $3${number === "" ? "" : ", (SELECT COALESCE(max(number), 0) + 1 FROM trips WHERE company_id = $1)"}${names.map((_name, index) => `, $${index + 4}`).join("")})
     RETURNING id`,
    [companyId, truckId, driverId, ...Object.values(extra)],
  );
  return Number(result.rows[0]!.id);
}

/** A trip that is on its way: written "created", as every trip is, and started. */
export async function insertTripInTransit(db: Db, companyId: number | string, truckId: number | string, driverId: number | string): Promise<number> {
  const id = await insertTrip(db, companyId, truckId, driverId);
  await db.query("UPDATE trips SET status = 'in_transit', started_on = '2026-11-20' WHERE id = $1", [id]);
  return id;
}

/** Two cities of a company, for the route of a load. */
export async function insertCities(db: Db, companyId: number | string): Promise<[number, number]> {
  const city = async (ru: string, uz: string) => Number((await db.query<{ id: string }>("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [companyId, ru, uz])).rows[0]!.id);
  return [await city("Ташкент", "Toshkent"), await city("Москва", "Moskva")];
}

export const LOAD_SQL = `INSERT INTO loads (id, company_id, kind, trip_id, client_id, from_city_id, to_city_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;

export type LoadSpec = {
  id?: string;
  documentId?: string;
  /** The trip of the load; none for the debt of a client on the day the books began (kind "opening"). */
  tripId: number | null;
  clientId: number;
  cities?: readonly [number, number];
  day?: string;
  amount?: number;
};

/**
 * A load with its accrual, written straight into the tables: the row, the document and its two lines (Dr the debt of
 * the client / Cr the income of the trip, or the owner's capital for an opening debt), in dollars. The pointer of the
 * load is checked at commit, so `db` is a connection inside a transaction (or use `committedLoad`).
 */
export async function insertLoad(db: Db, companyId: number | string, spec: LoadSpec): Promise<{ id: string; documentId: string }> {
  const id = spec.id ?? uuid();
  const documentId = spec.documentId ?? uuid();
  const amount = spec.amount ?? 10000;
  const day = spec.day ?? "2026-11-20";
  const trip = spec.tripId === null ? null : (await db.query<{ truck_id: string }>("SELECT truck_id FROM trips WHERE id = $1", [spec.tripId])).rows[0]!;
  const kind = trip ? "load_accrual" : "opening_balance";
  await db.query(LOAD_SQL, [id, companyId, trip ? "trip" : "opening", spec.tripId, spec.clientId, spec.cities?.[0] ?? null, spec.cities?.[1] ?? null, day, amount, "USD", documentId, kind]);
  await insertDocument(db, companyId, documentId, kind, day, trip ? { trip_id: spec.tripId, truck_id: trip.truck_id } : {});
  await insertLine(db, companyId, documentId, "client_receivable", "USD", amount, 1, amount, { client_id: spec.clientId, load_id: id });
  if (trip) await insertLine(db, companyId, documentId, "income", "USD", -amount, 1, -amount, { load_id: id, trip_id: spec.tripId, truck_id: trip.truck_id });
  else await insertLine(db, companyId, documentId, "owner_equity", "USD", -amount, 1, -amount);
  return { id, documentId };
}

/** `insertLoad` in a transaction of its own, committed. */
export async function committedLoad(pool: pg.Pool, companyId: number | string, spec: LoadSpec): Promise<{ id: string; documentId: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const load = await insertLoad(client, companyId, spec);
    await client.query("COMMIT");
    return load;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
