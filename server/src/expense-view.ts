import type pg from "pg";
import type { SystemCode } from "./categories.js";
import { daysBefore } from "./days.js";
import { idOf } from "./reference.js";
import type { Country } from "./notes.js";

/**
 * An expense as the API shows it, from the cash desk or from a driver's wallet: the one way an expense is read,
 * whoever asks (the page of a trip, the owner's list of expenses, the driver's own list). It reads and nothing else,
 * and depends on no file of routes, so every one of them can use it. See docs/data-model.md, 5.5.
 *
 *   expensesWhere(db, companyId, where, params, tail?) -> ExpenseRow[]
 *     The expenses of a company that a condition picks, each with its current document, its category, who paid, what
 *     it is tied to and its fuel details. `where` is SQL over the aliases below, its parameters numbered from $2.
 *   toExpense(row) -> Expense: the row as the owner and the admin see it.
 *   driverMayChange(row, today): whether the driver who paid may still correct or cancel it.
 */

export const PROOF_STATUSES = ["not_required", "waiting", "received"] as const;
export type ProofStatus = (typeof PROOF_STATUSES)[number];

export type ExpenseScope = "trip" | "truck" | "company";

type Named = { id: number; nameRu: string; nameUz: string };

/** The litres (in thousandths, a decimal string like every amount) and the odometer of a fuel expense. */
export type Fuel = { litersMilli: string; odometerKm: number };

/**
 * An expense that the owner and the admin read. `documentId` is its current document and `docDate` the day of it;
 * `usdMinor` what it is worth in US cents at the reference rate of its day. `paidFrom` says whose money it was: the
 * cash desk's, or the wallet of `driver`. `scope` says what it is tied to: a trip (with its truck), a truck alone, or
 * the company. `proofStatus`: "waiting" while the category asks for a proof that has not come. `fuel` is there on an
 * expense whose category asks for the fuel fields. `hiddenAt` is filled on a cancelled one.
 */
export type Expense = {
  id: string;
  documentId: string;
  docDate: string;
  category: Named & { parent: Named | null; systemCode: SystemCode | null };
  paidFrom: "cash" | "wallet";
  driver: { id: number; name: string } | null;
  scope: ExpenseScope;
  trip: { id: number; number: number } | null;
  truck: { id: number; plate: string } | null;
  loadId: string | null;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  proofStatus: ProofStatus;
  /** How many files were sent as its proof (docs/data-model.md, 5.6: they hang on the expense, whatever was corrected). */
  proofCount: number;
  fuel: Fuel | null;
  /** Where the driver was, and what he wrote. */
  country: Country | null;
  note: string | null;
  createdAt: string;
  createdBy: string | null;
  hiddenAt: string | null;
};

type Queryable = pg.Pool | pg.PoolClient;

export type ExpenseRow = {
  id: string;
  document_id: string;
  doc_date: string;
  seq: string;
  hidden_at: Date | null;
  category_id: string;
  name_ru: string;
  name_uz: string;
  system_code: SystemCode | null;
  has_fuel_fields: boolean;
  has_load_field: boolean;
  parent_id: string | null;
  parent_name_ru: string | null;
  parent_name_uz: string | null;
  paid_from: "cash" | "wallet";
  driver_id: string | null;
  driver_name: string | null;
  scope: ExpenseScope;
  trip_id: string | null;
  trip_number: number | null;
  trip_status: string | null;
  truck_id: string | null;
  plate: string | null;
  load_id: string | null;
  currency_code: string;
  amount_minor: string;
  usd_minor: string;
  proof_status: ProofStatus;
  /** What the category of the expense asks for now: "none", "photo", "photo_or_video". */
  proof: "none" | "photo" | "photo_or_video";
  proof_count: number;
  /** The message of the bot that asked the driver for the proof; null while the bot has not reached him. */
  bot_prompt_message_id: string | null;
  country: Country | null;
  note: string | null;
  note_required: boolean;
  liters_milli: string | null;
  odometer_km: number | null;
  created_at: Date;
  created_by_name: string | null;
};

/**
 * The expenses of a company ($1): `e` the form, `d` its current document, `c` its category and `p` the category that
 * one is a subcategory of, `dr` the driver whose wallet paid, `t` the trip, `k` the truck, `f` the fuel details.
 */
const EXPENSES_SQL = `
  SELECT e.id, e.document_id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.seq, d.hidden_at,
         e.category_id, c.name_ru, c.name_uz, c.system_code, c.has_fuel_fields, c.has_load_field,
         c.parent_id, p.name_ru AS parent_name_ru, p.name_uz AS parent_name_uz,
         e.paid_from, e.driver_id, dr.name AS driver_name, e.scope, e.trip_id, t.number AS trip_number, t.status AS trip_status,
         e.truck_id, k.plate, e.load_id, e.currency_code, e.amount_minor::text AS amount_minor,
         (SELECT COALESCE(sum(x.usd_minor), 0)::text FROM entry_lines x WHERE x.document_id = e.document_id AND x.account = 'expense') AS usd_minor,
         e.proof_status, c.proof, e.bot_prompt_message_id,
         to_jsonb(e) ->> 'country' AS country, to_jsonb(e) ->> 'note' AS note, COALESCE((to_jsonb(c) ->> 'note_required')::boolean, false) AS note_required,
         (SELECT count(*)::int FROM attachments a WHERE a.company_id = e.company_id AND a.expense_id = e.id) AS proof_count,
         f.liters_milli::text AS liters_milli, f.odometer_km,
         e.created_at, author.name AS created_by_name
    FROM expenses e
    JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
    JOIN expense_categories c ON c.company_id = e.company_id AND c.id = e.category_id
    LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
    LEFT JOIN drivers dr ON dr.company_id = e.company_id AND dr.id = e.driver_id
    LEFT JOIN trips t ON t.company_id = e.company_id AND t.id = e.trip_id
    LEFT JOIN trucks k ON k.company_id = e.company_id AND k.id = e.truck_id
    LEFT JOIN fuel_details f ON f.company_id = e.company_id AND f.expense_id = e.id
    LEFT JOIN memberships author ON author.company_id = e.company_id AND author.user_id = e.created_by
   WHERE e.company_id = $1`;

/** See the top of this file. `tail` is what follows the condition: the order, the limit. */
export async function expensesWhere(db: Queryable, companyId: string, where: string, params: readonly unknown[] = [], tail = ""): Promise<ExpenseRow[]> {
  return (await db.query<ExpenseRow>(`${EXPENSES_SQL}${where === "" ? "" : ` AND ${where}`} ${tail}`, [companyId, ...params])).rows;
}

/** The expenses of a trip that stand, in the order they happened: what the page of the trip lists. */
export const tripExpenses = (db: Queryable, companyId: string, tripId: string | number): Promise<ExpenseRow[]> =>
  expensesWhere(db, companyId, "e.trip_id = $2 AND d.hidden_at IS NULL", [tripId], "ORDER BY d.doc_date, d.seq");

/** An expense of the company by its id, standing or cancelled; undefined when the company has none. */
export const expenseRowOf = async (db: Queryable, companyId: string, id: string): Promise<ExpenseRow | undefined> => (await expensesWhere(db, companyId, "e.id = $2", [id]))[0];

/**
 * The fuel details that count: those of an expense whose category asks for the fuel fields now. The row of an
 * expense that was moved to another category stays in the table as history and is not shown.
 */
export const fuelOf = (row: Pick<ExpenseRow, "has_fuel_fields" | "liters_milli" | "odometer_km">): Fuel | null =>
  row.has_fuel_fields && row.liters_milli !== null && row.odometer_km !== null ? { litersMilli: row.liters_milli, odometerKm: row.odometer_km } : null;

export const categoryOf = (row: ExpenseRow): Expense["category"] => ({
  id: idOf(row.category_id),
  nameRu: row.name_ru,
  nameUz: row.name_uz,
  parent: row.parent_id === null ? null : { id: idOf(row.parent_id), nameRu: row.parent_name_ru!, nameUz: row.parent_name_uz! },
  systemCode: row.system_code,
});

export const toExpense = (row: ExpenseRow): Expense => ({
  id: row.id,
  documentId: row.document_id,
  docDate: row.doc_date,
  category: categoryOf(row),
  paidFrom: row.paid_from,
  driver: row.driver_id === null ? null : { id: idOf(row.driver_id), name: row.driver_name! },
  scope: row.scope,
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  truck: row.truck_id === null ? null : { id: idOf(row.truck_id), plate: row.plate! },
  loadId: row.load_id,
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  usdMinor: row.usd_minor,
  proofStatus: row.proof_status,
  proofCount: row.proof_count,
  fuel: fuelOf(row),
  country: row.country,
  note: row.note,
  createdAt: row.created_at.toISOString(),
  createdBy: row.created_by_name,
  hiddenAt: row.hidden_at?.toISOString() ?? null,
});

/** For how many days a driver may still correct or cancel what he recorded outside a trip, counted from its day. */
export const DRIVER_EDIT_DAYS = 3;

/**
 * Whether a driver may still correct or cancel a form of his own (an expense, an exchange) that stands: one made in
 * a trip, while that trip is on the road; one made outside a trip, while its day is one of the last three before
 * today (or today). After that it is the admin's to correct (docs/spec.md, section 10).
 */
export const driverMayChange = (form: { hiddenAt: Date | null; tripId: string | null; tripStatus: string | null; docDate: string }, today: string): boolean => {
  if (form.hiddenAt !== null) return false;
  return form.tripId !== null ? form.tripStatus === "in_transit" : form.docDate >= daysBefore(today, DRIVER_EDIT_DAYS);
};
