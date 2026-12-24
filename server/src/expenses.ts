import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { lockClients } from "./allocations.js";
import type { DriverMode, Proof, SystemCode } from "./categories.js";
import { DAY_PATTERN, businessDay, daysBefore, isDay } from "./days.js";
import { DRIVER_EDIT_DAYS, categoryOf, driverMayChange, expenseRowOf, expensesWhere, fuelOf, toExpense, type Expense, type ExpenseRow, type ExpenseScope, type Fuel, type ProofStatus } from "./expense-view.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireCurrency, ODOMETER } from "./forms.js";
import { correctionDays, documentVersions, getDocument, postDocument, replaceDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { noteOf, type Country } from "./notes.js";
import { heldBy } from "./driver-money.js";
import type { Proofs } from "./proofs.js";
import { ID, ID_PARAMS, Refusal, askToCheck, badRequest, change, idOf, notFound } from "./reference.js";
import { findTrip, requireLiveLoad, type TripRef } from "./trips.js";

/**
 * Expenses paid from a driver's wallet, and what every expense has in common whoever recorded it. The driver records
 * what he spent on his phone: a category from the lists, a currency and an amount, and for fuel the litres and the
 * odometer. The expense lands in his current trip by itself: where an expense goes is decided here, by the settings
 * of its category and by whether the driver is on the road, never by the request. It is one document of the journal
 * (kind "driver_expense": Dr expense, with the category, what it is tied to and who paid / Cr driver_wallet of the
 * driver), in the currency paid, valued at the reference rate of its day. A wallet that does not hold the currency
 * goes below zero, which is allowed. See docs/spec.md, sections 7 to 11, and docs/data-model.md, 5.5.
 *
 * This file has the rules and the writes of a wallet expense, and the routes of the owner and the admin that read
 * expenses (GET /api/expenses). The driver's own routes are in driver.ts, which calls the functions here with the
 * driver of the session; the admin corrects and cancels a wallet expense through the routes of the cash desk
 * (cash.ts), which use the same rules.
 *
 * WHERE A DRIVER'S EXPENSE GOES (`placeOf`)
 *
 *   The category has `scope_trip` and the driver is on the road: his trip (with its truck).
 *   Otherwise it has `scope_truck` and he is on the road: the truck of that trip, the trip not named.
 *   Otherwise it has `scope_company`: the company.
 *   Otherwise: 409 `no_trip` (the category needs a trip, or the truck of one, and there is none).
 *
 * WHO MAY CHANGE A WALLET EXPENSE, AND UNTIL WHEN
 *
 *   The driver who paid: while the trip of the expense is on the road; an expense outside a trip, while its day is
 *   one of the last three (DRIVER_EDIT_DAYS). After that: 409 `locked`. Another driver's expense is no expense at
 *   all (404). The request names the document the form showed (`currentDocumentId`); an expense corrected since is
 *   not corrected or cancelled unseen (409 `changed`).
 *   The admin: always, through the routes of the cash desk (cash.ts). The owner: never. He reads what a driver
 *   entered and corrects only what he entered himself (docs/spec.md, section 10): 403 `forbidden` (`requireWalletEditor`).
 *   Nobody changes who paid: a wallet expense stays the expense of that driver's wallet (the database keeps it:
 *   expenses_paid_from_fixed, expenses_driver_fixed).
 *
 * THE DAY OF A DRIVER'S EXPENSE
 *
 *   Not after today and not in a closed period (the journal). Not before the trip started, for a driver on the road;
 *   not more than three days back for one who is not (`earliestDriverDay`): 409 `date_too_early`.
 *
 * THE ORDER OF THE LOCKS: the driver of the session (wallet.ts), the row of the expense (FOR UPDATE), the clients of
 * the loads when a commission moves from one load to another, the trip (FOR SHARE), then the documents.
 */

const READER_ROLES: readonly Role[] = ["admin", "owner"];

/** How many expenses a page holds unless asked, and at most. */
export const EXPENSES_PAGE_SIZE = 50;
export const EXPENSES_PAGE_MAX = 200;

/** How far back a driver who is not on the road may date what he records, in days before today. */
export const DRIVER_BACKDATE_DAYS = 3;

/** Thousandths of a litre as a decimal string, above zero: up to 999 999.999 litres. */
export const LITERS = { type: "string", pattern: "^[1-9][0-9]{0,8}$" } as const;

type Queryable = pg.Pool | pg.PoolClient;

// ---------------------------------------------------------------------------------------------------------------
// The driver's trip, the category, and where the expense goes

/** The trip a driver is on the road with, as his forms need it. */
export type DriverTrip = { id: string; number: number; truckId: string; plate: string; startedOn: string; odometerStartKm: number | null };

/**
 * The trip the driver is on the road with (there is one at most), or null. `lock`: its row is held FOR SHARE until
 * the transaction ends, so the closing of the trip waits for a form that is being written against it.
 */
export async function tripInTransit(db: Queryable, companyId: string, driverId: string | number, lock = false): Promise<DriverTrip | null> {
  const found = await db.query<{ id: string; number: number; truck_id: string; plate: string; started_on: string; odometer_start_km: number | null }>(
    `SELECT t.id, t.number, t.truck_id, k.plate, to_char(t.started_on, 'YYYY-MM-DD') AS started_on, t.odometer_start_km
       FROM trips t JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
      WHERE t.company_id = $1 AND t.driver_id = $2 AND t.status = 'in_transit'${lock ? " FOR SHARE OF t" : ""}`,
    [companyId, driverId],
  );
  const trip = found.rows[0];
  return trip ? { id: trip.id, number: trip.number, truckId: trip.truck_id, plate: trip.plate, startedOn: trip.started_on, odometerStartKm: trip.odometer_start_km } : null;
}

/** The earliest day a driver may date an expense or an exchange he records now: see the top of this file. */
export const earliestDriverDay = (trip: Pick<DriverTrip, "startedOn"> | null, today: string): string => (trip ? trip.startedOn : daysBefore(today, DRIVER_BACKDATE_DAYS));

/** What a category says about an expense of it. */
export type CategoryRule = {
  id: string;
  isActive: boolean;
  /** Null: a category; otherwise whether the category this one is a subcategory of is in use. */
  parentActive: boolean | null;
  allowDriver: boolean;
  allowOwner: boolean;
  scopeTrip: boolean;
  scopeTruck: boolean;
  scopeCompany: boolean;
  proof: Proof;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  /** How a driver enters it (docs/spec.md, section 17): from his wallet, by a request, as a debt to an intermediary. */
  driverMode: DriverMode;
  systemCode: SystemCode | null;
  /** Where it is offered to a driver (empty: everywhere), and whether he must say what for (docs/spec.md, section 22). */
  countries: Country[];
  noteRequired: boolean;
  /** It has subcategories in use: an expense goes to one of them, not to it. */
  hasSubcategories: boolean;
};

/** The rule of a category of the company, or null. `lock`: its row is held FOR SHARE until the transaction ends. */
export async function categoryRule(db: Queryable, companyId: string, categoryId: number | string, lock = false): Promise<CategoryRule | null> {
  const found = await db.query<{
    id: string;
    is_active: boolean;
    parent_active: boolean | null;
    allow_driver: boolean;
    allow_owner: boolean;
    scope_trip: boolean;
    scope_truck: boolean;
    scope_company: boolean;
    proof: Proof;
    has_fuel_fields: boolean;
    has_load_field: boolean;
    driver_mode: DriverMode;
    system_code: SystemCode | null;
    countries: Country[];
    note_required: boolean;
    has_subcategories: boolean;
  }>(
    `SELECT c.id, c.is_active, p.is_active AS parent_active, c.allow_driver, c.allow_owner, c.scope_trip, c.scope_truck, c.scope_company,
            c.proof, c.has_fuel_fields, c.has_load_field, COALESCE(to_jsonb(c) ->> 'driver_mode', 'wallet') AS driver_mode, c.system_code,
            ARRAY(SELECT jsonb_array_elements_text(COALESCE(to_jsonb(c) -> 'countries', '[]'::jsonb))) AS countries, COALESCE((to_jsonb(c) ->> 'note_required')::boolean, false) AS note_required,
            EXISTS (SELECT 1 FROM expense_categories s WHERE s.company_id = c.company_id AND s.parent_id = c.id AND s.is_active) AS has_subcategories
       FROM expense_categories c
       LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
      WHERE c.company_id = $1 AND c.id = $2${lock ? " FOR SHARE OF c" : ""}`,
    [companyId, categoryId],
  );
  const row = found.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    isActive: row.is_active,
    parentActive: row.parent_active,
    allowDriver: row.allow_driver,
    allowOwner: row.allow_owner,
    scopeTrip: row.scope_trip,
    scopeTruck: row.scope_truck,
    scopeCompany: row.scope_company,
    proof: row.proof,
    hasFuelFields: row.has_fuel_fields,
    hasLoadField: row.has_load_field,
    driverMode: row.driver_mode,
    systemCode: row.system_code,
    countries: row.countries,
    noteRequired: row.note_required,
    hasSubcategories: row.has_subcategories,
  };
}

/**
 * Whether a category is one a driver may pick now in a form of that mode (his own expense, a request, a debt to an
 * intermediary): in use (with the category above it), a leaf, his to pick, entered that way, and not the salary.
 */
export const driverMayPick = (rule: CategoryRule, mode: DriverMode = "wallet"): boolean =>
  rule.isActive && rule.parentActive !== false && rule.allowDriver && !rule.hasSubcategories && rule.systemCode !== "salary" && rule.systemCode !== "expired_coupons" && rule.driverMode === mode;

/**
 * A category a driver records an expense in, with its row held until the transaction ends. 404 for a category of
 * another company, 409 `inactive` for one that is switched off, 409 `category_not_allowed` for one he may not pick.
 */
export async function requireDriverCategory(client: pg.PoolClient, companyId: string, categoryId: number, mode: DriverMode = "wallet"): Promise<CategoryRule> {
  const rule = await categoryRule(client, companyId, categoryId, true);
  if (!rule) throw notFound();
  if (!rule.isActive || rule.parentActive === false) throw conflict("inactive");
  if (!driverMayPick(rule, mode)) throw conflict("category_not_allowed");
  return rule;
}

/** What an expense is tied to. */
export type Place = { scope: ExpenseScope; tripId: string | null; truckId: string | null };

/** Where a driver's expense of a category goes: see the top of this file. Null when the category needs a trip and there is none. */
export function placeOf(rule: Pick<CategoryRule, "scopeTrip" | "scopeTruck" | "scopeCompany">, trip: Pick<DriverTrip, "id" | "truckId"> | null): Place | null {
  if (rule.scopeTrip && trip) return { scope: "trip", tripId: trip.id, truckId: trip.truckId };
  if (rule.scopeTruck && trip) return { scope: "truck", tripId: null, truckId: trip.truckId };
  if (rule.scopeCompany) return { scope: "company", tripId: null, truckId: null };
  return null;
}

/** The proof status a new expense of a category starts with: it waits when the category asks for a proof. */
export const proofFor = (proof: Proof): ProofStatus => (proof === "none" ? "not_required" : "waiting");

/**
 * The proof status of an expense moved to another category: a proof that came stays; otherwise the expense waits for
 * one exactly when its new category asks for it.
 */
export const proofAfterMove = (current: ProofStatus, proof: Proof): ProofStatus => (current === "received" ? current : proofFor(proof));

/**
 * The message of the bot an expense keeps after a correction (SQL for `bot_prompt_message_id`, where $11 is the new
 * proof status): none once no proof is asked for, so an expense that comes to wait again is asked for anew.
 */
export const PROMPT_AFTER_MOVE = "CASE WHEN $11 = 'not_required' THEN NULL ELSE bot_prompt_message_id END";

// ---------------------------------------------------------------------------------------------------------------
// The lines, the fuel details and the row

/** Dr expense (the category; the trip and the truck, the truck alone, or neither; the load; who paid) / Cr the wallet of the driver. */
export const walletExpenseLines = (input: { currency: string; amountMinor: string; categoryId: number | string; driverId: number | string }, place: { tripId: string | number | null; truckId: string | number | null; loadId: string | null }): LineInput[] => [
  { account: "expense", currency: input.currency, amountMinor: BigInt(input.amountMinor), categoryId: input.categoryId, tripId: place.tripId, truckId: place.truckId, loadId: place.loadId, driverId: input.driverId },
  { account: "driver_wallet", currency: input.currency, amountMinor: -BigInt(input.amountMinor), driverId: input.driverId },
];

/** The fuel fields of a request: both or neither; one without the other is a bad request. */
export function fuelOfBody(body: { litersMilli?: string; odometerKm?: number }): Fuel | null {
  if ((body.litersMilli === undefined) !== (body.odometerKm === undefined)) throw badRequest();
  return body.litersMilli === undefined ? null : { litersMilli: body.litersMilli, odometerKm: body.odometerKm! };
}

/** The fuel details an expense has in the table, whatever its category says now; null when it has none. */
export async function storedFuel(db: Queryable, companyId: string, expenseId: string): Promise<Fuel | null> {
  const found = await db.query<{ liters_milli: string; odometer_km: number }>("SELECT liters_milli::text AS liters_milli, odometer_km FROM fuel_details WHERE company_id = $1 AND expense_id = $2", [companyId, expenseId]);
  return found.rows[0] ? { litersMilli: found.rows[0].liters_milli, odometerKm: found.rows[0].odometer_km } : null;
}

/** Writes the fuel details of an expense: the row when there is none, the new figures over the old ones otherwise (the history keeps those). */
export async function saveFuel(client: pg.PoolClient, acting: Acting, expenseId: string, fuel: Fuel): Promise<void> {
  await client.query(
    `INSERT INTO fuel_details (expense_id, company_id, liters_milli, odometer_km, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (expense_id) DO UPDATE SET liters_milli = EXCLUDED.liters_milli, odometer_km = EXCLUDED.odometer_km`,
    [expenseId, acting.companyId, fuel.litersMilli, fuel.odometerKm, acting.at, acting.actor],
  );
}

/** An expense as its row says it, with the day of its current document and whether that document is reversed. */
export type StoredExpense = {
  id: string;
  document_id: string;
  category_id: string;
  paid_from: "cash" | "wallet";
  driver_id: string | null;
  scope: ExpenseScope;
  trip_id: string | null;
  truck_id: string | null;
  load_id: string | null;
  amount_minor: string;
  currency_code: string;
  proof_status: ProofStatus;
  doc_date: string;
  hidden_at: Date | null;
};

/**
 * An expense of the company with its row locked until the transaction ends: the first step of every request that
 * changes it. With `driverId`, only an expense that driver paid from his wallet: any other is, from there, no expense
 * at all. The row is locked on its own and its document is read afterwards: a request that waited here for another
 * one must see the document the other one has just pointed the expense at.
 */
export async function lockExpense(client: pg.PoolClient, companyId: string, id: string, driverId?: string): Promise<StoredExpense | null> {
  const found = await client.query<Omit<StoredExpense, "doc_date" | "hidden_at">>(
    `SELECT id, document_id, category_id, paid_from, driver_id, scope, trip_id, truck_id, load_id, amount_minor::text AS amount_minor, currency_code, proof_status
       FROM expenses
      WHERE company_id = $1 AND id = $2 AND ($3::bigint IS NULL OR (paid_from = 'wallet' AND driver_id = $3))
        FOR UPDATE`,
    [companyId, id, driverId ?? null],
  );
  if (!found.rows[0]) return null;
  const document = await client.query<{ doc_date: string; hidden_at: Date | null }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS doc_date, hidden_at FROM documents WHERE company_id = $1 AND id = $2", [companyId, found.rows[0].document_id]);
  return { ...found.rows[0], ...document.rows[0]! };
}

/**
 * Who, besides its driver, corrects or cancels an expense a driver paid from his wallet: the admin alone. The owner
 * reads it and changes nothing of it (403 `forbidden`), whatever has become of its trip: see the top of this file.
 */
export function requireWalletEditor(role: Role): void {
  if (role !== "admin") throw new Refusal(403, "forbidden");
}

/**
 * The trip of a wallet expense that the admin corrects or cancels, held FOR SHARE, in whatever state it is: the admin
 * always may. 404 when the company has no such trip.
 */
export async function requireWalletTrip(client: pg.PoolClient, companyId: string, tripId: number | string): Promise<TripRef> {
  const trip = await findTrip(client, companyId, tripId, "FOR SHARE");
  if (!trip) throw notFound();
  return trip;
}

/** What the database refuses about an expense on its own, should a request get past the checks of the code (two requests at once). */
export const EXPENSE_CONSTRAINTS: Record<string, Refusal> = {
  expenses_pkey: conflict("id_conflict"),
  expenses_company_id_key: conflict("id_conflict"),
  expenses_document_key: conflict("id_conflict"),
  expenses_category_active: conflict("inactive"),
  expenses_category_leaf: conflict("category_not_allowed"),
  expenses_category_salary: conflict("category_not_allowed"),
  expenses_category_fkey: notFound(),
  expenses_truck_fkey: notFound(),
  expenses_trip_fkey: notFound(),
  expenses_trip_truck_fkey: notFound(),
  expenses_load_fkey: notFound(),
  // A load of another trip is, for this expense, no load at all.
  expenses_load_trip_fkey: notFound(),
  expenses_currency_fkey: badRequest(),
  // A trip of another driver (its driver was changed while the request was on its way).
  expenses_trip_driver_fkey: conflict("trip_mismatch"),
  // The category stopped asking for the fuel fields while the request was on its way.
  fuel_details_category_check: badRequest(),
  fuel_details_liters_check: badRequest(),
  fuel_details_odometer_check: badRequest(),
};

// ---------------------------------------------------------------------------------------------------------------
// The driver's own expenses

/**
 * An expense as its driver sees it: what he bought, when, for how much, where it went (`trip` is the trip by the
 * number people know it by, `truckPlate` the truck), whether a proof is awaited, the fuel fields, and `editable`:
 * whether he may still correct or cancel it. `documentId` is its current document: a correction or a cancellation
 * sends it back, so he changes what he was shown.
 */
export type MyExpense = {
  id: string;
  documentId: string;
  docDate: string;
  category: Expense["category"];
  scope: ExpenseScope;
  trip: { id: number; number: number } | null;
  truckPlate: string | null;
  loadId: string | null;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  proofStatus: ProofStatus;
  /** What its category asks for as a proof now, and how many files he has sent. */
  proof: Proof;
  proofCount: number;
  /** The bot has told him what to send (false while it could not: he has not started the bot). */
  botPrompted: boolean;
  fuel: Fuel | null;
  /** What the form of its category asks for now: the fuel fields, a load. */
  hasFuelFields: boolean;
  hasLoadField: boolean;
  /** Where he was, and what he wrote. */
  country: Country | null;
  note: string | null;
  noteRequired: boolean;
  editable: boolean;
  cancelled: boolean;
};

export const toMyExpense = (row: ExpenseRow, today: string): MyExpense => ({
  id: row.id,
  documentId: row.document_id,
  docDate: row.doc_date,
  category: categoryOf(row),
  scope: row.scope,
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  truckPlate: row.plate,
  loadId: row.load_id,
  currency: row.currency_code,
  amountMinor: row.amount_minor,
  usdMinor: row.usd_minor,
  proofStatus: row.proof_status,
  proof: row.proof,
  proofCount: row.proof_count,
  botPrompted: row.bot_prompt_message_id !== null,
  fuel: fuelOf(row),
  hasFuelFields: row.has_fuel_fields,
  hasLoadField: row.has_load_field,
  country: row.country,
  note: row.note,
  noteRequired: row.note_required,
  editable: driverMayChange({ hiddenAt: row.hidden_at, tripId: row.trip_id, tripStatus: row.trip_status, docDate: row.doc_date }, today),
  cancelled: row.hidden_at !== null,
});

/** Where a page of a list ended: "<day>:<seq of the document>", as `nextBefore` gave it. */
export const BEFORE_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{1,18}$";

/** A page of rows that carry the day and the `seq` of a document, newest first: the rows, and where the page after it starts. */
export function pageOf<Row extends { doc_date: string; seq: string }>(rows: Row[], limit: number): { page: Row[]; nextBefore: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { page, nextBefore: rows.length > limit && last ? `${last.doc_date}:${last.seq}` : null };
}

/** The expenses a driver paid from his wallet that stand, newest first: of one trip, or all of them. */
export async function driverExpenses(
  db: Queryable,
  companyId: string,
  driverId: string,
  today: string,
  options: { tripId?: string; limit?: number; before?: string } = {},
): Promise<{ expenses: MyExpense[]; nextBefore: string | null }> {
  const limit = options.limit ?? EXPENSES_PAGE_SIZE;
  const params: unknown[] = [driverId];
  const bind = (value: unknown): string => `$${params.push(value) + 1}`;
  let where = "e.paid_from = 'wallet' AND e.driver_id = $2 AND d.hidden_at IS NULL";
  if (options.tripId !== undefined) where += ` AND e.trip_id = ${bind(options.tripId)}`;
  if (options.before !== undefined) where += ` AND (d.doc_date, d.seq) < (${bind(options.before.slice(0, 10))}::date, ${bind(options.before.slice(11))}::bigint)`;
  const rows = await expensesWhere(db, companyId, where, params, `ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`);
  const { page, nextBefore } = pageOf(rows, limit);
  return { expenses: page.map((row) => toMyExpense(row, today)), nextBefore };
}

/** A new expense as the driver's form sends it. `id` is the id of the expense, `documentId` of the document it writes. */
export type DriverExpenseBody = {
  id: string;
  documentId: string;
  categoryId: number;
  docDate: string;
  currency: string;
  amountMinor: string;
  litersMilli?: string;
  odometerKm?: number;
  loadId?: string | null;
  /** Where he was, and what he wrote. */
  country?: Country;
  note?: string;
  /**
   * Sent by the forms that ask about unusual amounts: false at first, true once he has looked. A request without it
   * (an entry kept in the phone without a connection, an older form) is not asked about.
   */
  checked?: boolean;
};

/** A correction: the same fields without the id of the expense, with the document the form showed as the current one. */
export type DriverExpenseEdit = Omit<DriverExpenseBody, "id"> & { currentDocumentId: string };

/** The fuel fields are there exactly when the category asks for them; anything else is a bad request. */
function requireFuel(rule: CategoryRule, body: { litersMilli?: string; odometerKm?: number }): Fuel | null {
  const fuel = fuelOfBody(body);
  if (rule.hasFuelFields !== (fuel !== null)) throw badRequest();
  return fuel;
}

const shownTo = async (db: Queryable, companyId: string, id: string, today: string): Promise<MyExpense> => {
  const row = await expenseRowOf(db, companyId, id);
  // The id is used by something that is not an expense of this company.
  if (!row) throw conflict("id_conflict");
  return toMyExpense(row, today);
};

/**
 * The driver records an expense from his wallet: see the top of this file. `driver` is the driver of the session.
 * Answers the expense and whether this call wrote it: a request sent twice is stored once. `mode` is how its category
 * is entered: his own expenses are of mode 'wallet', the payment of what the owner has agreed to of the mode of the request.
 */
export async function recordDriverExpense(client: pg.PoolClient, acting: Acting, driverId: string, body: DriverExpenseBody, mode: DriverMode = "wallet"): Promise<{ created: boolean; expense: MyExpense }> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  if (!isDay(body.docDate)) throw badRequest();
  const loadId = body.loadId ?? null;
  const input = { currency: body.currency, amountMinor: body.amountMinor, categoryId: body.categoryId, driverId };

  /** The request is the same one again only if its document is a version of this very expense of this very driver. */
  const sameAgain = async (): Promise<{ created: boolean; expense: MyExpense }> => {
    const expense = await client.query<{ document_id: string }>("SELECT document_id FROM expenses WHERE company_id = $1 AND id = $2 AND paid_from = 'wallet' AND driver_id = $3", [companyId, body.id, driverId]);
    if (!expense.rows[0] || !(await documentVersions(client, companyId, expense.rows[0].document_id)).includes(body.documentId)) throw conflict("id_conflict");
    return { created: false, expense: await shownTo(client, companyId, body.id, today) };
  };

  // A request that is here a second time is answered with what the first one wrote, whatever has changed since: the
  // place the first time found for the expense is the place its document names.
  const again = await getDocument(client, companyId, body.documentId);
  if (again !== null) {
    const spent = again.lines.find((line) => line.account === "expense");
    await postDocument(client, { ...acting, id: body.documentId, kind: "driver_expense", docDate: body.docDate, tripId: again.tripId, truckId: again.truckId, lines: walletExpenseLines(input, { tripId: spent?.tripId ?? null, truckId: spent?.truckId ?? null, loadId }) });
    return sameAgain();
  }

  const trip = await tripInTransit(client, companyId, driverId, true);
  const rule = await requireDriverCategory(client, companyId, body.categoryId, mode);
  const place = placeOf(rule, trip);
  if (!place) throw conflict("no_trip");
  await requireCurrency(client, companyId, body.currency);
  const fuel = requireFuel(rule, body);
  // A load exactly when the expense is of a trip and its category asks for one: a load of that trip that stands.
  if ((place.scope === "trip" && rule.hasLoadField) !== (loadId !== null)) throw badRequest();
  if (loadId !== null) await requireLiveLoad(client, companyId, place.tripId!, loadId);
  if (body.docDate < earliestDriverDay(trip, today)) throw conflict("date_too_early");
  const note = noteOf(body.note, rule.noteRequired && body.checked !== undefined);
  if (body.checked !== undefined) askToCheck([BigInt(body.amountMinor) > (await heldBy(client, companyId, driverId, body.currency)) && "overdraft"], body.checked);

  const posted = await postDocument(client, { ...acting, id: body.documentId, kind: "driver_expense", docDate: body.docDate, tripId: place.tripId, truckId: place.truckId, lines: walletExpenseLines(input, { ...place, loadId }) });
  // The same request, sent twice at the same moment: the other one has written it.
  if (!posted.created) return sameAgain();
  const inserted = await client.query(
    `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, trip_id, truck_id, load_id, amount_minor, currency_code, proof_status, created_at, created_by)
     VALUES ($1, $2, $3, 'driver_expense', $4, 'wallet', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT DO NOTHING`,
    [body.id, companyId, body.documentId, body.categoryId, driverId, place.scope, place.tripId, place.truckId, loadId, body.amountMinor, body.currency, proofFor(rule.proof), acting.at, acting.actor],
  );
  // The id of the expense is taken, by another expense: the document just written is not kept either.
  if (inserted.rowCount !== 1) throw conflict("id_conflict");
  if (fuel !== null) await saveFuel(client, acting, body.id, fuel);
  if (body.country !== undefined || note !== null) await client.query("UPDATE expenses SET country = $3, note = $4 WHERE company_id = $1 AND id = $2", [companyId, body.id, body.country ?? null, note]);
  return { created: true, expense: await shownTo(client, companyId, body.id, today) };
}

/** The expense of this driver with its row locked, and its trip held FOR SHARE; 404 when it is not an expense he paid. */
async function lockOwnExpense(client: pg.PoolClient, companyId: string, driverId: string, expenseId: string): Promise<{ stored: StoredExpense; trip: TripRef | null }> {
  const stored = await lockExpense(client, companyId, expenseId, driverId);
  if (!stored) throw notFound();
  const trip = stored.trip_id === null ? null : await findTrip(client, companyId, stored.trip_id, "FOR SHARE");
  return { stored, trip };
}

/** 409 `locked` unless the driver may still change the expense: see the top of this file. */
function requireUnlocked(stored: StoredExpense, trip: TripRef | null, today: string): void {
  if (!driverMayChange({ hiddenAt: stored.hidden_at, tripId: stored.trip_id, tripStatus: trip?.status ?? null, docDate: stored.doc_date }, today)) throw conflict("locked");
}

/**
 * The driver corrects his own expense: the old document is reversed, a new one is written, the expense is changed and
 * pointed at it. The fuel details stay with the expense (the figures change when the request says other ones). An
 * expense that keeps its category keeps its place; moved to another category, its place is decided anew, as for a
 * new expense. A request that changes nothing writes nothing.
 */
export async function correctDriverExpense(client: pg.PoolClient, acting: Acting, driverId: string, expenseId: string, body: DriverExpenseEdit): Promise<MyExpense> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  if (!isDay(body.docDate)) throw badRequest();
  const loadId = body.loadId ?? null;
  const input = { currency: body.currency, amountMinor: body.amountMinor, categoryId: body.categoryId, driverId };
  const { stored, trip } = await lockOwnExpense(client, companyId, driverId, expenseId);

  if (stored.document_id === body.documentId) {
    // The expense points at this document already: the same correction, asked for again. It is compared with what it
    // wrote, through the document it replaced.
    const previous = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, body.documentId]);
    if (!previous.rows[0]) throw conflict("id_conflict");
    await replaceDocument(client, { ...acting, documentId: previous.rows[0].id, document: { id: body.documentId, docDate: body.docDate, tripId: stored.trip_id, truckId: stored.truck_id, lines: walletExpenseLines(input, { tripId: stored.trip_id, truckId: stored.truck_id, loadId }) } });
    return shownTo(client, companyId, expenseId, today);
  }
  if (stored.hidden_at !== null) throw conflict("already_hidden");
  requireUnlocked(stored, trip, today);
  // The form showed another document: the expense was corrected since, and is looked at again before it is changed.
  if (stored.document_id !== body.currentDocumentId) throw conflict("changed");

  // A commission moved from one load to another holds the new load and waits for the old one: the clients of both
  // are locked first, as everything else that holds two loads does (cash.ts, allocations.ts).
  if (stored.load_id !== null && loadId !== null && loadId !== stored.load_id) {
    const owners = await client.query<{ client_id: string }>("SELECT client_id FROM loads WHERE company_id = $1 AND id = ANY($2::uuid[])", [companyId, [stored.load_id, loadId]]);
    await lockClients(
      client,
      companyId,
      owners.rows.map((row) => row.client_id),
    );
  }

  const sameCategory = String(body.categoryId) === stored.category_id;
  let place: Place = { scope: stored.scope, tripId: stored.trip_id, truckId: stored.truck_id };
  let rule: CategoryRule;
  // The trip whose start the day is held against: the trip of the expense, or the one the driver is on the road with.
  let road: Pick<DriverTrip, "id" | "truckId" | "startedOn"> | null;
  if (stored.trip_id !== null) {
    const started = await client.query<{ started_on: string }>("SELECT to_char(started_on, 'YYYY-MM-DD') AS started_on FROM trips WHERE company_id = $1 AND id = $2", [companyId, stored.trip_id]);
    road = { id: stored.trip_id, truckId: stored.truck_id!, startedOn: started.rows[0]!.started_on };
  } else {
    road = await tripInTransit(client, companyId, driverId, true);
  }
  if (sameCategory) {
    // What the correction leaves as it was is not asked again: an expense keeps a category that was switched off since.
    const kept = await categoryRule(client, companyId, body.categoryId);
    if (!kept) throw notFound();
    rule = kept;
  } else {
    // What paid a request of his stays what he asked for: the wrong one is cancelled, and the request waits again.
    if (await paidRequestOf(client, companyId, expenseId)) throw conflict("category_not_allowed");
    rule = await requireDriverCategory(client, companyId, body.categoryId);
    const moved = placeOf(rule, road);
    if (!moved) throw conflict("no_trip");
    place = moved;
  }
  if (body.currency !== stored.currency_code) await requireCurrency(client, companyId, body.currency);
  const fuel = requireFuel(rule, body);
  if ((place.scope === "trip" && rule.hasLoadField) !== (loadId !== null)) throw badRequest();
  if (loadId !== null && (loadId !== stored.load_id || !sameCategory)) await requireLiveLoad(client, companyId, place.tripId!, loadId);

  const dated = body.docDate !== stored.doc_date;
  // An expense of a closed period keeps its day: its correction is dated today by the journal, and a request that
  // asks for another day is told so instead of being half obeyed.
  const days = await correctionDays(client, { ...acting, documentId: stored.document_id, docDate: body.docDate });
  if (days.fromClosedPeriod && dated) throw conflict("period_closed");
  // The day: never before the trip the expense is of; a day that is moved, not before what a new expense may carry.
  if (place.tripId !== null && road !== null && body.docDate < road.startedOn) throw conflict("date_too_early");
  if (place.tripId === null && dated && body.docDate < earliestDriverDay(road, today)) throw conflict("date_too_early");

  const money = dated || !sameCategory || body.currency !== stored.currency_code || body.amountMinor !== stored.amount_minor || loadId !== stored.load_id;
  if (money) {
    // A replacement is a new document: an id that is taken is taken by something else. Said before anything is written.
    if (await documentExists(client, body.documentId)) throw conflict("id_conflict");
    const replaced = await replaceDocument(client, {
      ...acting,
      documentId: stored.document_id,
      document: { id: body.documentId, docDate: body.docDate, tripId: place.tripId, truckId: place.truckId, lines: walletExpenseLines(input, { ...place, loadId }) },
    });
    if (!replaced.created) throw conflict("id_conflict");
    // The form keeps its id: the fuel details and the files hang on it, not on the document.
    await client.query(
      `UPDATE expenses SET document_id = $3, category_id = $4, scope = $5, trip_id = $6, truck_id = $7, load_id = $8, amount_minor = $9, currency_code = $10, proof_status = $11,
              bot_prompt_message_id = ${PROMPT_AFTER_MOVE}
        WHERE company_id = $1 AND id = $2`,
      [companyId, expenseId, body.documentId, body.categoryId, place.scope, place.tripId, place.truckId, loadId, body.amountMinor, body.currency, sameCategory ? stored.proof_status : proofAfterMove(stored.proof_status, rule.proof)],
    );
  }
  if (fuel !== null) await saveFuel(client, acting, expenseId, fuel);
  // The words are the entry's as well; a form that knows nothing of them leaves them as they are.
  if (body.note !== undefined || body.country !== undefined) {
    const note = noteOf(body.note, rule.noteRequired);
    await client.query("UPDATE expenses SET country = COALESCE($3, country), note = $4 WHERE company_id = $1 AND id = $2 AND (country, note) IS DISTINCT FROM (COALESCE($3, country), $4)", [companyId, expenseId, body.country ?? null, note]);
  }
  return shownTo(client, companyId, expenseId, today);
}

/**
 * The driver cancels his own expense: its document is reversed, and the expense stays pointing at it. Asked a second
 * time for the same document it writes nothing and answers the expense as it stands.
 */
export async function cancelDriverExpense(client: pg.PoolClient, acting: Acting, driverId: string, expenseId: string, currentDocumentId: string): Promise<MyExpense> {
  const companyId = String(acting.companyId);
  const today = businessDay(acting.at, acting.timeZone);
  const { stored, trip } = await lockOwnExpense(client, companyId, driverId, expenseId);
  if (stored.hidden_at !== null) {
    if (stored.document_id !== currentDocumentId) throw conflict("already_hidden");
    return shownTo(client, companyId, expenseId, today);
  }
  requireUnlocked(stored, trip, today);
  if (stored.document_id !== currentDocumentId) throw conflict("changed");
  await reverseDocument(client, { ...acting, documentId: stored.document_id });
  await releasePaidRequest(client, companyId, expenseId);
  return shownTo(client, companyId, expenseId, today);
}

/** The request for payment an expense of a wallet paid (requests.ts), or null. */
async function paidRequestOf(client: pg.PoolClient, companyId: string, expenseId: string): Promise<{ id: string; owed: boolean } | null> {
  // A database that is being updated may have no requests yet.
  if ((await client.query<{ there: boolean }>("SELECT to_regclass('payment_requests') IS NOT NULL AS there")).rows[0]!.there === false) return null;
  const found = await client.query<{ id: string; supplier_id: string | null; status: string }>(
    "SELECT r.id, r.supplier_id, t.status FROM payment_requests r JOIN trips t ON t.company_id = r.company_id AND t.id = r.trip_id WHERE r.company_id = $1 AND r.expense_id = $2 FOR UPDATE OF r",
    [companyId, expenseId],
  );
  return found.rows[0] ? { id: found.rows[0].id, owed: found.rows[0].supplier_id !== null || found.rows[0].status === "in_transit" } : null;
}

/** An expense that paid a request is cancelled: the request waits to be paid again, or, its trip over, is closed. A debt to an intermediary is a debt whatever has become of the trip. */
export async function releasePaidRequest(client: pg.PoolClient, companyId: string, expenseId: string): Promise<void> {
  const request = await paidRequestOf(client, companyId, expenseId);
  if (request) await client.query("UPDATE payment_requests SET status = $3, expense_id = NULL WHERE company_id = $1 AND id = $2", [companyId, request.id, request.owed ? "approved" : "cancelled"]);
}

// ---------------------------------------------------------------------------------------------------------------
// The expense a driver forgot

/**
 * The admin records an expense a driver paid from his wallet and forgot to enter: on a trip of that driver that is on
 * the road, closed by him or confirmed (after the closing the driver's own form no longer lands on the trip, and the
 * cash desk did not pay). The same entry as the driver's own (Dr expense of the trip, with who paid / Cr his wallet),
 * written by the admin (`created_by`), with the proof status its category asks for: the bot then asks the driver for
 * the proof, as for an expense he entered himself. The request names the trip; the driver is the driver of that trip
 * and the truck its truck. The category: in use, a leaf, tied to trips, not the salary; whether a driver may pick it
 * in his own form is not asked. The day: not before the trip started, not after today, not in a closed period.
 * 404 for a trip of another company, 409 `wrong_status` for one that has not left yet. Sent twice, stored once.
 *
 * The order of the locks is the one of the driver's own forms: the row of the driver (FOR SHARE: a confirmation of a
 * trip of his, which revalues the wallet, waits), then the trip (FOR SHARE).
 */
export async function recordForgottenExpense(client: pg.PoolClient, acting: Acting, tripId: string, body: DriverExpenseBody): Promise<{ created: boolean; expense: Expense }> {
  const companyId = String(acting.companyId);
  if (!isDay(body.docDate)) throw badRequest();
  const loadId = body.loadId ?? null;
  const seen = await findTrip(client, companyId, tripId);
  if (!seen) throw notFound();
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR SHARE", [companyId, seen.driverId]);
  const trip = (await findTrip(client, companyId, tripId, "FOR SHARE"))!;
  const lines = walletExpenseLines({ currency: body.currency, amountMinor: body.amountMinor, categoryId: body.categoryId, driverId: trip.driverId }, { tripId: trip.id, truckId: trip.truckId, loadId });
  const document = { ...acting, id: body.documentId, kind: "driver_expense" as const, docDate: body.docDate, tripId: trip.id, truckId: trip.truckId, lines };

  /** The request is the same one again only if its document is a version of this very expense of this very trip. */
  const sameAgain = async (): Promise<{ created: boolean; expense: Expense }> => {
    const expense = await client.query<{ document_id: string }>("SELECT document_id FROM expenses WHERE company_id = $1 AND id = $2 AND paid_from = 'wallet' AND driver_id = $3", [companyId, body.id, trip.driverId]);
    if (!expense.rows[0] || !(await documentVersions(client, companyId, expense.rows[0].document_id)).includes(body.documentId)) throw conflict("id_conflict");
    return { created: false, expense: toExpense((await expenseRowOf(client, companyId, body.id))!) };
  };
  // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
  if ((await getDocument(client, companyId, body.documentId)) !== null) {
    await postDocument(client, document);
    return sameAgain();
  }

  if (trip.status === "created") throw conflict("wrong_status");
  const rule = await categoryRule(client, companyId, body.categoryId, true);
  if (!rule) throw notFound();
  if (!rule.isActive || rule.parentActive === false) throw conflict("inactive");
  if (rule.systemCode === "salary" || rule.hasSubcategories || !rule.scopeTrip) throw conflict("category_not_allowed");
  await requireCurrency(client, companyId, body.currency);
  const fuel = requireFuel(rule, body);
  if (rule.hasLoadField !== (loadId !== null)) throw badRequest();
  if (loadId !== null) await requireLiveLoad(client, companyId, trip.id, loadId);
  const started = await client.query<{ started_on: string }>("SELECT to_char(started_on, 'YYYY-MM-DD') AS started_on FROM trips WHERE company_id = $1 AND id = $2", [companyId, trip.id]);
  if (body.docDate < started.rows[0]!.started_on) throw conflict("date_too_early");

  const posted = await postDocument(client, document);
  if (!posted.created) return sameAgain();
  const inserted = await client.query(
    `INSERT INTO expenses (id, company_id, document_id, doc_kind, category_id, paid_from, driver_id, scope, trip_id, truck_id, load_id, amount_minor, currency_code, proof_status, created_at, created_by)
     VALUES ($1, $2, $3, 'driver_expense', $4, 'wallet', $5, 'trip', $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT DO NOTHING`,
    [body.id, companyId, body.documentId, body.categoryId, trip.driverId, trip.id, trip.truckId, loadId, body.amountMinor, body.currency, proofFor(rule.proof), acting.at, acting.actor],
  );
  // The id of the expense is taken, by another expense: the document just written is not kept either.
  if (inserted.rowCount !== 1) throw conflict("id_conflict");
  if (fuel !== null) await saveFuel(client, acting, body.id, fuel);
  return { created: true, expense: toExpense((await expenseRowOf(client, companyId, body.id))!) };
}

// ---------------------------------------------------------------------------------------------------------------
// What the driver's forms offer

type OptionCategory = {
  id: number;
  nameRu: string;
  nameUz: string;
  /** Where an expense of it would go now: the server decides, the form only says it. */
  scope: ExpenseScope;
  proof: Proof;
  hasFuelFields: boolean;
  hasLoadField: boolean;
  /** The countries it is offered in (none named: all of them); the form leaves the others out. */
  countries: Country[];
  noteRequired: boolean;
};

/**
 * What the driver may pick: a category that is his to pick and has a place now, with nothing under it, or a category
 * with the subcategories of it that are so.
 */
export type DriverCategoryOption = (OptionCategory & { subcategories: [] }) | { id: number; nameRu: string; nameUz: string; subcategories: OptionCategory[] };

/** The categories a driver may record an expense in now, in the order of the reference list: see `placeOf`. */
export async function driverCategories(db: Queryable, companyId: string, trip: Pick<DriverTrip, "id" | "truckId"> | null, mode: DriverMode = "wallet"): Promise<DriverCategoryOption[]> {
  const rows = await db.query<{
    id: string;
    parent_id: string | null;
    name_ru: string;
    name_uz: string;
    allow_driver: boolean;
    scope_trip: boolean;
    scope_truck: boolean;
    scope_company: boolean;
    proof: Proof;
    has_fuel_fields: boolean;
    has_load_field: boolean;
    driver_mode: DriverMode;
    system_code: string | null;
    countries: Country[];
    note_required: boolean;
  }>(
    `SELECT id, parent_id, name_ru, name_uz, allow_driver, scope_trip, scope_truck, scope_company, proof, has_fuel_fields, has_load_field,
            COALESCE(to_jsonb(c) ->> 'driver_mode', 'wallet') AS driver_mode, system_code,
            ARRAY(SELECT jsonb_array_elements_text(COALESCE(to_jsonb(c) -> 'countries', '[]'::jsonb))) AS countries, COALESCE((to_jsonb(c) ->> 'note_required')::boolean, false) AS note_required
       FROM expense_categories c
      WHERE company_id = $1 AND is_active
      ORDER BY (system_code IS NOT NULL), id`,
    [companyId],
  );
  type Row = (typeof rows.rows)[number];
  const leaf = (row: Row): OptionCategory | null => {
    const place = placeOf({ scopeTrip: row.scope_trip, scopeTruck: row.scope_truck, scopeCompany: row.scope_company }, trip);
    if (!row.allow_driver || row.system_code === "salary" || row.driver_mode !== mode || !place) return null;
    return { id: idOf(row.id), nameRu: row.name_ru, nameUz: row.name_uz, scope: place.scope, proof: row.proof, hasFuelFields: row.has_fuel_fields, hasLoadField: row.has_load_field, countries: row.countries, noteRequired: row.note_required };
  };
  const options: DriverCategoryOption[] = [];
  for (const category of rows.rows.filter((row) => row.parent_id === null)) {
    const children = rows.rows.filter((row) => row.parent_id === category.id);
    if (children.length === 0) {
      const own = leaf(category);
      if (own) options.push({ ...own, subcategories: [] });
      continue;
    }
    // A category with subcategories in use: an expense goes to one of them.
    const subcategories = children.map(leaf).filter((item): item is OptionCategory => item !== null);
    if (subcategories.length > 0) options.push({ id: idOf(category.id), nameRu: category.name_ru, nameUz: category.name_uz, subcategories });
  }
  return options;
}

/** A load of the driver's trip as his form offers it: the route and the client, and no money (income is not his to see). */
export type DriverLoad = { id: string; client: string; fromCity: { nameRu: string; nameUz: string }; toCity: { nameRu: string; nameUz: string } };

/** The loads of a trip that stand, oldest first, as the driver's form offers them. */
export async function driverLoads(db: Queryable, companyId: string, tripId: string): Promise<DriverLoad[]> {
  const rows = await db.query<{ id: string; client: string; from_ru: string; from_uz: string; to_ru: string; to_uz: string }>(
    `SELECT l.id, c.name AS client, f.name_ru AS from_ru, f.name_uz AS from_uz, t.name_ru AS to_ru, t.name_uz AS to_uz
       FROM live_loads l
       JOIN clients c ON c.company_id = l.company_id AND c.id = l.client_id
       JOIN cities f ON f.company_id = l.company_id AND f.id = l.from_city_id
       JOIN cities t ON t.company_id = l.company_id AND t.id = l.to_city_id
      WHERE l.company_id = $1 AND l.trip_id = $2
      ORDER BY l.load_date, l.created_at, l.id`,
    [companyId, tripId],
  );
  return rows.rows.map((row) => ({ id: row.id, client: row.client, fromCity: { nameRu: row.from_ru, nameUz: row.from_uz }, toCity: { nameRu: row.to_ru, nameUz: row.to_uz } }));
}

// ---------------------------------------------------------------------------------------------------------------
// The routes of the owner and the admin

const DIGITS = { type: "string", pattern: "^[1-9][0-9]{0,15}$" } as const;
const DAY_TEXT = { type: "string", pattern: DAY_PATTERN } as const;
const EXPENSES_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    driverId: DIGITS,
    tripId: DIGITS,
    truckId: DIGITS,
    categoryId: DIGITS,
    from: DAY_TEXT,
    to: DAY_TEXT,
    paidFrom: { type: "string", enum: ["cash", "wallet"] },
    // The expenses in the system category "other", which the admin moves to where they belong.
    other: { type: "string", enum: ["0", "1"] },
    limit: { type: "string", pattern: "^[1-9][0-9]{0,2}$" },
    before: { type: "string", pattern: BEFORE_PATTERN },
  },
} as const;

type ExpensesQuery = { driverId?: string; tripId?: string; truckId?: string; categoryId?: string; from?: string; to?: string; paidFrom?: "cash" | "wallet"; other?: "0" | "1"; limit?: string; before?: string };

const FORGOTTEN_BODY = {
  type: "object",
  required: ["id", "documentId", "categoryId", "docDate", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { id: UUID, documentId: UUID, categoryId: ID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT, litersMilli: LITERS, odometerKm: ODOMETER, loadId: { anyOf: [UUID, { type: "null" }] } },
} as const;

export type ExpenseRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string; proofs: Proofs };

/** The expenses of the signed-in member's company, for the owner and the admin. Every query here is bound to that company and to no other. */
export async function registerExpenses(app: FastifyInstance, options: ExpenseRoutesOptions) {
  const { pool, now, timeZone, proofs } = options;

  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !READER_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const readers = { onRequest: [app.authenticate, requireReader] };

  // The admin records an expense a driver forgot, on a trip of his that is on the road, closed or confirmed: see
  // `recordForgottenExpense`. When its category asks for a proof, the bot asks the driver, after the transaction.
  app.post<{ Params: { id: string }; Body: DriverExpenseBody }>("/api/trips/:id/driver-expenses", { onRequest: [app.authenticate, app.requireAdmin], schema: { params: ID_PARAMS, body: FORGOTTEN_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const acting: Acting = { companyId, actor: request.auth!.user.id, at: now(), timeZone };
    const result = await change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          return await recordForgottenExpense(client, acting, request.params.id, request.body);
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      { ...DOCUMENT_CONSTRAINTS, ...EXPENSE_CONSTRAINTS },
    );
    if (reply.sent || !result) return reply;
    let expense = result.expense;
    if (expense.proofStatus === "waiting") {
      await proofs.prompt(companyId, expense.id);
      const row = await expenseRowOf(pool, companyId, expense.id);
      if (row) expense = toExpense(row);
    }
    return reply.code(result.created ? 201 : 200).send({ expense });
  });

  // The expenses that stand, newest first: of one driver (who paid from his wallet), of a trip, of a truck (those of
  // its trips among them), of a category (with its subcategories), of a period, from the cash desk or from wallets.
  // `totals` are those of every expense the filter picks, not of the page alone. With `other=1`, for the admin alone:
  // the expenses that wait in the category "other" for their right place.
  app.get<{ Querystring: ExpensesQuery }>("/api/expenses", { ...readers, schema: { querystring: EXPENSES_QUERY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { driverId, tripId, truckId, categoryId, from, to, paidFrom, before } = request.query;
    const limit = request.query.limit === undefined ? EXPENSES_PAGE_SIZE : Number(request.query.limit);
    const beforeDay = before?.slice(0, 10);
    if ([from, to, beforeDay].some((day) => day !== undefined && !isDay(day)) || limit > EXPENSES_PAGE_MAX) return reply.code(400).send({ error: "bad_request" });
    const other = request.query.other === "1";
    if (other && request.auth!.role !== "admin") return reply.code(403).send({ error: "forbidden" });

    const params: unknown[] = [];
    const bind = (value: unknown): string => `$${params.push(value) + 1}`;
    let where = "d.hidden_at IS NULL";
    if (driverId !== undefined) where += ` AND e.driver_id = ${bind(driverId)}`;
    if (tripId !== undefined) where += ` AND e.trip_id = ${bind(tripId)}`;
    if (truckId !== undefined) where += ` AND e.truck_id = ${bind(truckId)}`;
    if (categoryId !== undefined) {
      const category = bind(categoryId);
      where += ` AND (e.category_id = ${category} OR c.parent_id = ${category})`;
    }
    if (from !== undefined) where += ` AND d.doc_date >= ${bind(from)}::date`;
    if (to !== undefined) where += ` AND d.doc_date <= ${bind(to)}::date`;
    if (paidFrom !== undefined) where += ` AND e.paid_from = ${bind(paidFrom)}`;
    if (other) where += " AND c.system_code = 'other'";

    const totals = await pool.query<{ count: number; usd_minor: string }>(
      `SELECT count(*)::int AS count,
              COALESCE(sum((SELECT COALESCE(sum(x.usd_minor), 0) FROM entry_lines x WHERE x.document_id = e.document_id AND x.account = 'expense')), 0)::text AS usd_minor
         FROM expenses e
         JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
         JOIN expense_categories c ON c.company_id = e.company_id AND c.id = e.category_id
        WHERE e.company_id = $1 AND ${where}`,
      [companyId, ...params],
    );
    let paged = where;
    if (before !== undefined) paged += ` AND (d.doc_date, d.seq) < (${bind(beforeDay)}::date, ${bind(before.slice(11))}::bigint)`;
    // One more than the page: whether there is a page after it.
    const rows = await expensesWhere(pool, companyId, paged, params, `ORDER BY d.doc_date DESC, d.seq DESC LIMIT ${bind(limit + 1)}`);
    const { page, nextBefore } = pageOf(rows, limit);
    const settings = await pool.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
    return {
      // What the form of a correction needs: the last day a document may carry, and the day through which the periods are closed.
      today: businessDay(now(), timeZone),
      closedThrough: settings.rows[0]?.closed_through ?? null,
      expenses: page.map(toExpense),
      nextBefore,
      totals: { count: totals.rows[0]!.count, usdMinor: totals.rows[0]!.usd_minor },
    };
  });
}

export { DRIVER_EDIT_DAYS };
