import type pg from "pg";
import { businessDay } from "./days.js";
import { usdOf } from "./driver-money.js";
import { conflict } from "./forms.js";
import type { Acting } from "./journal.js";
import { NAME, badRequest, cleanName, insertRow } from "./reference.js";

/**
 * What the owner types on the form of a load instead of picking it (docs/spec.md, section 28): a town, a client who is
 * not on the list yet, and the dispatcher who found the load with his commission.
 *
 * TOWNS. The owner of the product asked for the towns of a load to be typed (23.12.2026), with the known ones offered.
 * The reference list stays the only place a town lives in: a name it knows, in Russian or in Uzbek and whatever its
 * letters are, is that town (switched off, it is in use again); one it does not know becomes a row of it, with the
 * same name in both languages until the admin gives it another. A client typed in is the same, except that a name the
 * list has already is refused (409 `duplicate`): two clients with one name are for the admin to tell apart.
 *
 * DISPATCHERS. A dispatcher is somebody the company owes, a row of `suppliers`, known by his phone or else by his
 * name. His commission is a record of an intermediary (requests.ts) that names the load: a debt until it is paid, an
 * expense of the trip with that load afterwards. It is always in dollars.
 */

export const TOWN = { ...NAME, maxLength: 60 } as const;
export const FEE = { type: "string", pattern: "^(0|[1-9][0-9]{0,10})$" } as const;
export const DISPATCHER = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string", maxLength: 40 }, phone: { type: "string", pattern: "^\\+?[0-9 ()-]{7,24}$" }, feeMinor: FEE },
    },
  ],
} as const;

export type DispatcherInput = { name?: string; phone?: string; feeMinor?: string };

/** One request at a time looks for a name of a company and adds it: two would both add it. */
export const holdNames = (client: pg.PoolClient, companyId: string, list: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`names:${list}:${companyId}`]);

const capital = (name: string): string => name.charAt(0).toLocaleUpperCase("ru") + name.slice(1);

/** The town by this name: see the top of this file. Answers its id. */
export async function townByName(client: pg.PoolClient, who: Acting, typed: string): Promise<number> {
  const companyId = String(who.companyId);
  const name = capital(cleanName(typed));
  if (name.length < 2) throw badRequest();
  await holdNames(client, companyId, "cities");
  const found = (await client.query<{ id: string; is_active: boolean }>("SELECT id, is_active FROM cities WHERE company_id = $1 AND (lower(name_ru) = lower($2) OR lower(name_uz) = lower($2)) ORDER BY is_active DESC, id LIMIT 1", [companyId, name])).rows[0];
  if (!found) return Number(await insertRow(client, "cities", companyId, String(who.actor), { name_ru: name, name_uz: name }));
  if (!found.is_active) await client.query("UPDATE cities SET is_active = true WHERE company_id = $1 AND id = $2", [companyId, found.id]);
  return Number(found.id);
}

/** A client added from the form: see the top of this file. Answers its id. */
export async function newClient(client: pg.PoolClient, who: Acting, typed: string): Promise<number> {
  const companyId = String(who.companyId);
  const name = cleanName(typed);
  if (name.length < 2) throw badRequest();
  await holdNames(client, companyId, "clients");
  if ((await client.query("SELECT 1 FROM clients WHERE company_id = $1 AND lower(name) = lower($2) LIMIT 1", [companyId, name])).rowCount !== 0) throw conflict("duplicate");
  return Number(await insertRow(client, "clients", companyId, String(who.actor), { name }));
}

const digits = (phone: string): string => phone.replace(/\D/g, "");

/** The dispatcher of a load, found or added. Answers his id; null when the load has none. */
export async function dispatcherOf(client: pg.PoolClient, who: Acting, input: DispatcherInput | null): Promise<number | null> {
  if (input === null) return null;
  const companyId = String(who.companyId);
  const phone = input.phone === undefined ? null : `${input.phone.trim().startsWith("+") ? "+" : ""}${digits(input.phone)}`;
  const typed = input.name?.trim() ?? "";
  if (typed === "" && phone === null) throw badRequest();
  if (phone !== null && digits(phone).length < 7) throw badRequest();
  const name = typed === "" ? phone! : cleanName(typed);
  await holdNames(client, companyId, "suppliers");
  // By the phone first: one person may be written down under two names. The name says who it is when there is no phone to go by.
  const found = (
    await client.query<{ id: string; phone: string | null }>(
      `SELECT id, phone FROM suppliers
        WHERE company_id = $1 AND (($2 <> '' AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $2) OR (lower(name) = lower($3) AND ($2 = '' OR phone IS NULL)))
        ORDER BY ($2 <> '' AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $2) DESC, is_active DESC, id LIMIT 1`,
      [companyId, phone === null ? "" : digits(phone), name],
    )
  ).rows[0];
  if (!found) return Number(await insertRow(client, "suppliers", companyId, String(who.actor), { name, phone, is_dispatcher: true }));
  if (found.phone === null && phone !== null) await client.query("UPDATE suppliers SET phone = $3 WHERE company_id = $1 AND id = $2", [companyId, found.id, phone]);
  return Number(found.id);
}

type Fee = { id: string; status: "pending" | "approved" | "paid"; supplier_id: string; amount_minor: string };

/** The commission of a load that counts, its row locked. */
const feeOf = async (client: pg.PoolClient, companyId: string, loadId: string): Promise<Fee | null> =>
  (await client.query<Fee>("SELECT id, status, supplier_id, amount_minor::text AS amount_minor FROM payment_requests WHERE company_id = $1 AND load_id = $2 AND status IN ('pending', 'approved', 'paid') FOR UPDATE", [companyId, loadId])).rows[0] ?? null;

/** The load is off: nobody is owed for finding it. A commission that is paid stops the caller (409 `fee_paid`). */
export async function dropFee(client: pg.PoolClient, who: Acting, loadId: string): Promise<void> {
  const companyId = String(who.companyId);
  const fee = await feeOf(client, companyId, loadId);
  if (fee === null) return;
  if (fee.status === "paid") throw conflict("fee_paid");
  await client.query("UPDATE payment_requests SET status = 'cancelled', decided_at = $3, decided_by = $4 WHERE company_id = $1 AND id = $2", [companyId, fee.id, who.at, who.actor]);
}

/**
 * Makes the debt to the dispatcher of a load what the form says: the same one stays, another takes its place. A paid
 * one is not changed (409 `fee_paid`): its payment is cancelled first. The commission is below what the load brings
 * (409 `fee_too_large`), and the company has a category for it (409 `no_fee_category`).
 */
export async function setFee(client: pg.PoolClient, who: Acting, load: { id: string; tripId: string; currency: string; amountMinor: string }, dispatcherId: number | null, feeMinor: string): Promise<void> {
  const companyId = String(who.companyId);
  const amount = dispatcherId === null ? "0" : feeMinor;
  if (amount !== "0" && BigInt(amount) >= (await usdOf(client, companyId, load.currency, BigInt(load.amountMinor), businessDay(who.at, who.timeZone)))) throw conflict("fee_too_large");
  const fee = await feeOf(client, companyId, load.id);
  if (fee !== null && fee.supplier_id === String(dispatcherId) && fee.amount_minor === amount) return;
  if (fee === null && amount === "0") return;
  await dropFee(client, who, load.id);
  if (amount === "0") return;
  const category = (
    await client.query<{ id: string; is_active: boolean }>(
      `SELECT c.id, c.is_active AND COALESCE(p.is_active, true) AS is_active FROM expense_categories c LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
        WHERE c.company_id = $1 AND c.has_load_field AND c.scope_trip AND COALESCE(p.is_active, true)
          AND NOT EXISTS (SELECT 1 FROM expense_categories s WHERE s.company_id = c.company_id AND s.parent_id = c.id AND s.is_active)
        ORDER BY c.is_active DESC, c.id LIMIT 1`,
      [companyId],
    )
  ).rows[0];
  if (!category) throw conflict("no_fee_category");
  // Switched off while nobody was paid for finding loads: the owner writes a commission, so it is needed again. Not in the lists of the drivers.
  if (!category.is_active) await client.query("UPDATE expense_categories SET is_active = true, allow_driver = false, allow_owner = true WHERE company_id = $1 AND id = $2", [companyId, category.id]);
  await client.query(
    `INSERT INTO payment_requests (id, company_id, driver_id, trip_id, truck_id, category_id, supplier_id, load_id, currency_code, amount_minor, created_at, created_by)
     SELECT gen_random_uuid(), t.company_id, t.driver_id, t.id, t.truck_id, $3, $4, $5, 'USD', $6, $7, $8 FROM trips t WHERE t.company_id = $1 AND t.id = $2`,
    [companyId, load.tripId, category.id, dispatcherId, load.id, amount, who.at, who.actor],
  );
}
