import { randomUUID } from "node:crypto";
import type pg from "pg";
import { openDay, requireOwnersCash } from "./coupons.js";
import { businessDay, isDay } from "./days.js";
import { withTransaction } from "./db.js";
import { conflict, requireCurrency } from "./forms.js";
import { postDocument, reverseDocument, type Acting } from "./journal.js";
import { askToCheck, badRequest, notFound } from "./reference.js";

/**
 * The insurance and the inspection of a truck: renewed, and paid for, in one go (docs/spec.md, section 31;
 * docs/data-model.md, 5.4 and 5.5; migration 0033).
 *
 *   truck_paper         the money leaves the cash of the owner the day it is paid   Dr prepaid_cost / Cr cash
 *   truck_paper_month   a part of it becomes a cost of the truck                    Dr expense / Cr prepaid_cost
 *
 * WHEN IT IS A COST. An insurance is a cost of the term it buys and not of the day it was paid: from the day after the
 * old one ends (from the day of the payment when that one is over), in equal parts, one a calendar month: the first on
 * the first day of the term, the others on the first of the months after it. An inspection is one part, of the day it
 * was paid. The parts are written down with the payment; each becomes a cost when its day comes: those that have come
 * at once, the others by the daily check (`writePaperMonths`, called by notifications.ts).
 *
 * THE ORDER OF THE LOCKS: the truck, the paper, the documents.
 */

export type PaperKind = "insurance" | "inspection";
export type PaperBody = { id?: string; kind: PaperKind; until: string; day?: string; currency?: string; amountMinor?: string; checked?: boolean };
export type PaperPart = { startsOn: string; usd: bigint };

/** A sum below this, in US cents, is asked about. */
const TINY_CENTS = 1000n;
/** The same paper of the same truck paid for within this many days is asked about. */
const TWIN_DAYS = 60;
const DAYS_IN_MONTH = 30.44;
const DAY_MS = 86_400_000;

const nextDay = (day: string): string => new Date(Date.parse(day) + DAY_MS).toISOString().slice(0, 10);

/** The first day of the term a paper buys: the day after the one that stands ends, or the day it is paid. */
export const termStart = (was: string | null, paidOn: string): string => (was !== null && was >= paidOn ? nextDay(was) : paidOn);

/** The parts a sum becomes a cost by. The cents that do not divide go to the first ones, one each. */
export function partsOf(kind: PaperKind, from: string, until: string, usd: bigint): PaperPart[] {
  const count = kind === "inspection" ? 1 : Math.max(1, Math.round((Date.parse(until) - Date.parse(from)) / DAY_MS / DAYS_IN_MONTH));
  const [year, month] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
  const each = usd / BigInt(count);
  const extra = usd % BigInt(count);
  return Array.from({ length: count }, (_, index) => ({
    startsOn: index === 0 ? from : new Date(Date.UTC(year, month - 1 + index, 1)).toISOString().slice(0, 10),
    usd: each + (BigInt(index) < extra ? 1n : 0n),
  }));
}

const CATEGORY = { insurance: ["Страховка", "Sugʻurta"], inspection: ["Техосмотр", "Texkoʻrik"] } as const;

/** The category a paper is a cost of: the one marked so, else the company's own of that name, else a new one. */
async function paperCategory(client: pg.PoolClient, acting: Acting, kind: PaperKind): Promise<string> {
  const companyId = String(acting.companyId);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('paper_category', $1::bigint))", [companyId]);
  const marked = (await client.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND paper = $2", [companyId, kind])).rows[0];
  if (marked) return marked.id;
  const [nameRu, nameUz] = CATEGORY[kind];
  const named = (
    await client.query<{ id: string }>(
      `UPDATE expense_categories SET paper = $2 WHERE company_id = $1 AND id = (
         SELECT id FROM expense_categories WHERE company_id = $1 AND lower(btrim(name_ru)) = lower($3) AND scope_truck AND system_code IS NULL ORDER BY is_active DESC, (parent_id IS NULL) DESC, id LIMIT 1) RETURNING id`,
      [companyId, kind, nameRu],
    )
  ).rows[0];
  if (named) return named.id;
  return (
    await client.query<{ id: string }>(
      `INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof, paper, created_at, created_by)
       VALUES ($1, $2, $3, false, true, false, true, false, 'none', $4, $5, $6) RETURNING id`,
      [companyId, nameRu, nameUz, kind, acting.at, acting.actor],
    )
  ).rows[0]!.id;
}

/** Writes the parts of a paper whose day has come. Answers how many. The paper is locked by the caller. */
async function writeParts(client: pg.PoolClient, acting: Acting, paper: { id: string; kind: PaperKind; truckId: string }): Promise<number> {
  const today = businessDay(acting.at, acting.timeZone);
  const due = await client.query<{ number: number; starts_on: string; usd: string }>(
    "SELECT number, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, usd_minor::text AS usd FROM truck_paper_parts WHERE company_id = $1 AND paper_id = $2 AND document_id IS NULL AND starts_on <= $3::date ORDER BY number FOR UPDATE",
    [acting.companyId, paper.id, today],
  );
  if (due.rows.length === 0) return 0;
  const categoryId = await paperCategory(client, acting, paper.kind);
  const place = { truckId: paper.truckId, categoryId };
  for (const part of due.rows) {
    const documentId = randomUUID();
    await postDocument(client, {
      ...acting,
      id: documentId,
      kind: "truck_paper_month",
      docDate: await openDay(client, acting, part.starts_on),
      truckId: paper.truckId,
      lines: [
        { account: "expense", currency: "USD", amountMinor: part.usd, ...place },
        { account: "prepaid_cost", currency: "USD", amountMinor: -BigInt(part.usd), ...place },
      ],
    });
    await client.query("UPDATE truck_paper_parts SET document_id = $4, doc_kind = 'truck_paper_month' WHERE company_id = $1 AND paper_id = $2 AND number = $3", [acting.companyId, paper.id, part.number, documentId]);
  }
  return due.rows.length;
}

const COLUMN = { insurance: "insurance_until", inspection: "inspection_until" } as const;

/**
 * Renews a paper of a truck, and writes what was paid for it when a sum is given. The same id again changes nothing.
 * 409 `paper_date`: a renewal goes forward, past today and past the day that stands. 409 `check` names what is asked
 * once more: `unpaid` (no sum), `tiny`, `twin`.
 */
export async function renewPaper(client: pg.PoolClient, acting: Acting, truckId: string, body: PaperBody): Promise<void> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  const { kind, until, amountMinor, currency } = body;
  const id = body.id ?? randomUUID();
  const column = COLUMN[kind];
  const truck = (await client.query<{ was: string | null }>(`SELECT to_char(${column}, 'YYYY-MM-DD') AS was FROM trucks WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, truckId])).rows[0];
  if (!truck) throw notFound();
  const before = (await client.query<{ company_id: string; truck_id: string }>("SELECT company_id, truck_id FROM truck_papers WHERE id = $1", [id])).rows[0];
  if (before) {
    if (before.company_id !== companyId || before.truck_id !== String(truckId)) throw conflict("id_conflict");
    return;
  }
  const paid = amountMinor !== undefined;
  if (paid !== (currency !== undefined) || !isDay(until) || until > `${Number(today.slice(0, 4)) + 10}-12-31`) throw badRequest();
  if (truck.was === until && !paid) return;
  if (until <= today || (truck.was !== null && until <= truck.was)) throw conflict("paper_date");
  let day = today;
  if (body.day !== undefined) {
    if (!isDay(body.day)) throw badRequest();
    if (body.day > today) throw conflict("future_date");
    day = body.day;
  }

  let documentId: string | null = null;
  let usd = 0n;
  if (paid) {
    const amount = BigInt(amountMinor);
    await requireCurrency(client, companyId, currency!);
    await requireOwnersCash(client, companyId, currency!, amount);
    documentId = randomUUID();
    const posted = await postDocument(client, {
      ...acting,
      id: documentId,
      kind: "truck_paper",
      docDate: day,
      truckId,
      lines: [
        { account: "cash", currency: currency!, amountMinor: -amount },
        { account: "prepaid_cost", currency: "USD", balancing: true, truckId, categoryId: await paperCategory(client, acting, kind) },
      ],
    });
    usd = posted.document.lines.find((line) => line.account === "prepaid_cost")?.usdMinor ?? 0n;
  }
  // An id is of the form that shows what is asked; without one (a page opened before the update) nothing can be.
  if (body.id !== undefined) {
    const twin =
      paid &&
      (await client.query("SELECT 1 FROM truck_papers p JOIN documents d ON d.company_id = p.company_id AND d.id = p.document_id WHERE p.company_id = $1 AND p.truck_id = $2 AND p.kind = $3 AND p.cancelled_at IS NULL AND d.doc_date > $4::date - $5::int LIMIT 1", [companyId, truckId, kind, day, TWIN_DAYS])).rowCount === 1;
    askToCheck([!paid && "unpaid", paid && usd < TINY_CENTS && "tiny", twin && "twin"], body.checked);
  }
  const parts = paid ? partsOf(kind, termStart(truck.was, day), until, usd) : [];
  if (parts.some((part) => part.usd === 0n)) throw badRequest();

  await client.query(
    `INSERT INTO truck_papers (id, company_id, truck_id, kind, was_until, valid_until, document_id, doc_kind, amount_minor, currency_code, usd_minor, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [id, companyId, truckId, kind, truck.was, until, documentId, paid ? "truck_paper" : null, amountMinor ?? null, currency ?? null, paid ? usd.toString() : null, acting.at, acting.actor],
  );
  for (const [index, part] of parts.entries()) {
    await client.query("INSERT INTO truck_paper_parts (paper_id, number, company_id, starts_on, usd_minor) VALUES ($1, $2, $3, $4, $5)", [id, index + 1, companyId, part.startsOn, part.usd.toString()]);
  }
  await client.query(`UPDATE trucks SET ${column} = $3 WHERE company_id = $1 AND id = $2`, [companyId, truckId, until]);
  await writeParts(client, acting, { id, kind, truckId: String(truckId) });
}

/** Cancels, from the list of the cash desk, a paper that was paid: the money is back, no part is a cost, and the day that stood before stands again. */
export async function cancelPaper(client: pg.PoolClient, acting: Acting, documentId: string): Promise<void> {
  const companyId = String(acting.companyId);
  const about = (await client.query<{ truck_id: string }>("SELECT truck_id FROM truck_papers WHERE company_id = $1 AND document_id = $2", [companyId, documentId])).rows[0];
  if (!about) throw notFound();
  await client.query("SELECT 1 FROM trucks WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, about.truck_id]);
  const paper = (
    await client.query<{ id: string; kind: PaperKind; was: string | null; until: string; cancelled: boolean }>(
      "SELECT id, kind, to_char(was_until, 'YYYY-MM-DD') AS was, to_char(valid_until, 'YYYY-MM-DD') AS until, cancelled_at IS NOT NULL AS cancelled FROM truck_papers WHERE company_id = $1 AND document_id = $2 FOR UPDATE",
      [companyId, documentId],
    )
  ).rows[0]!;
  if (paper.cancelled) throw conflict("already_hidden");
  await client.query("UPDATE truck_papers SET cancelled_at = $3, cancelled_by = $4 WHERE company_id = $1 AND id = $2", [companyId, paper.id, acting.at, acting.actor]);
  const written = await client.query<{ document_id: string }>("SELECT document_id FROM truck_paper_parts WHERE company_id = $1 AND paper_id = $2 AND document_id IS NOT NULL ORDER BY number DESC", [companyId, paper.id]);
  for (const part of written.rows) await reverseDocument(client, { ...acting, documentId: part.document_id });
  await reverseDocument(client, { ...acting, documentId });
  // A day that was moved again since stays.
  const column = COLUMN[paper.kind];
  await client.query(`UPDATE trucks SET ${column} = $3 WHERE company_id = $1 AND id = $2 AND ${column} = $4`, [companyId, about.truck_id, paper.was, paper.until]);
}

/**
 * The daily check (notifications.ts): makes a cost, for every company, of the parts whose day has come. A paper is one
 * transaction, so one that cannot be written does not hold the others; it is tried again, and the failure is the
 * answer. Run again it finds nothing.
 */
export async function writePaperMonths(pool: pg.Pool, at: Date, timeZone: string): Promise<number> {
  // A database that is being updated may not have the tables yet.
  if ((await pool.query<{ there: boolean }>("SELECT to_regclass('truck_papers') IS NOT NULL AS there")).rows[0]!.there === false) return 0;
  const due = await pool.query<{ id: string; company_id: string }>(
    `SELECT p.id, p.company_id FROM truck_papers p
      WHERE p.cancelled_at IS NULL AND EXISTS (SELECT 1 FROM truck_paper_parts x WHERE x.company_id = p.company_id AND x.paper_id = p.id AND x.document_id IS NULL AND x.starts_on <= $1::date)
      ORDER BY p.company_id, p.created_at, p.id`,
    [businessDay(at, timeZone)],
  );
  let written = 0;
  let failure: unknown = null;
  for (const item of due.rows) {
    try {
      written += await withTransaction(pool, null, async (client) => {
        const paper = (await client.query<{ kind: PaperKind; truck_id: string }>("SELECT kind, truck_id FROM truck_papers WHERE company_id = $1 AND id = $2 AND cancelled_at IS NULL FOR UPDATE", [item.company_id, item.id])).rows[0];
        return paper ? writeParts(client, { companyId: item.company_id, actor: null, at, timeZone }, { id: item.id, kind: paper.kind, truckId: paper.truck_id }) : 0;
      });
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== null) throw failure;
  return written;
}
