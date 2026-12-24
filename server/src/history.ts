import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "./accounts.js";
import { documentVersions, isUuid, type DocumentKind } from "./journal.js";
import { monthEndDocumentId } from "./month-end.js";
import { Refusal } from "./reference.js";
import { requireDriver, sessionDriver } from "./wallet.js";

/**
 * The history of an entry: what it was when it was recorded, what every correction changed, and how it ended. One
 * route for every kind of entry, and one shape for the screen that shows it. See docs/spec.md, section 10, and
 * docs/data-model.md, 5.4 ("Правка и отмена").
 *
 *   GET /api/history/:entity/:id        the owner and the admin, any entry of their company
 *   GET /api/me/history/:entity/:id     a driver, his own expense or exchange (another's is 404, as if it were not there)
 *
 *   entity         id                    what it is
 *   expense        the id of the expense from the cash desk or from a wallet
 *   load           the id of the load
 *   payment        the id of the payment
 *   advance        the id of the advance  with the driver's confirmation and its lifting
 *   exchange       the id of the exchange
 *   salary         the id of the TRIP    the salary of the trip: as it was set, changed at the confirmation, accrued,
 *                                        corrected; with the odometer and the steps of the trip
 *   cash-document  the id of a document  any version of it. A document that is a version of a form (an expense, a
 *                                        payment, an advance, a load, an exchange, the salary of a trip) answers the
 *                                        history of that form; one that has no form (a contribution, a return from a
 *                                        wallet, a payout or an offset of a salary) answers its own versions.
 *
 * WHERE THE HISTORY COMES FROM
 *
 * Two records, and nothing kept for the purpose. What concerns money is the chain of documents a correction builds in
 * the journal (each version hidden and replaced by the next). What does not (the cities and the day of a load, the
 * litres and the odometer of a fuel expense, the type of an income, the salary and the odometer of a trip before it
 * is confirmed, the proof of an expense, the confirmation of an advance) is in `audit_log`, which the generic trigger
 * writes for every change of the row of the form. The row of a form also records each move of its pointer to a new
 * document, so the audit log of the form gives the one order of everything: the rows of one transaction (they carry
 * one moment) are one step.
 *
 * A STEP
 *
 *   { type, at, by, before, after, document? }
 *     type      "created": the entry as it was first recorded (`before` is null, `after` everything readable of it)
 *               "corrected": a new version of the document (`before` and `after` are the two versions, whole)
 *               "changed": a change that wrote no document (`before` and `after` hold the fields that changed)
 *               "cancelled": the entry was cancelled (`before` and `after` are null)
 *     at, by    the moment, and the name of who did it (null: the system)
 *     document  on "created", "corrected" and "cancelled": { id, kind, docDate, valueDate, hiddenAt, hiddenBy, replacedBy }
 *
 * The fields are names and amounts, never ids: the screen turns two of them into words ("сумма 500 000,00 → 700 000,00").
 */

export const HISTORY_ENTITIES = ["expense", "load", "payment", "advance", "exchange", "salary", "cash-document"] as const;
export type HistoryEntity = (typeof HISTORY_ENTITIES)[number];
/** What a driver may ask the history of: the forms he records himself. */
export const DRIVER_HISTORY_ENTITIES = ["expense", "exchange"] as const;

type Named = { nameRu: string; nameUz: string };
type Money = { currency: string; amountMinor: string };

/** What is readable of an entry at one moment. Every field is there only when the entry has it. */
export type HistoryFields = {
  docDate?: string;
  amount?: Money;
  /** A payment: what came into the cash desk, and what debt it closed. */
  received?: Money;
  settled?: Money;
  /** An exchange: what the driver gave, and what he got. */
  given?: Money;
  got?: Money;
  category?: Named & { parent: Named | null };
  driver?: string;
  client?: string;
  /** The number of the trip, and the plate of the truck. */
  trip?: number;
  truck?: string;
  fromCity?: Named;
  toCity?: Named;
  loadDate?: string;
  /** Thousandths of a litre. */
  litersMilli?: string;
  odometerKm?: number;
  incomeType?: Named;
  /** The salary of a trip, in US cents. */
  salaryMinor?: string;
  odometerStartKm?: number | null;
  odometerEndKm?: number | null;
  status?: string;
  proof?: string;
  confirmed?: boolean;
};

export type HistoryDocument = { id: string; kind: DocumentKind; docDate: string; valueDate: string; hiddenAt: string | null; hiddenBy: string | null; replacedBy: string | null };

export type HistoryStep = {
  type: "created" | "corrected" | "changed" | "cancelled";
  at: string;
  by: string | null;
  before: HistoryFields | null;
  after: HistoryFields | null;
  document: HistoryDocument | null;
};

export type History = { entity: HistoryEntity; id: string; cancelled: boolean; steps: HistoryStep[] };

type Queryable = pg.Pool | pg.PoolClient;

// ---------------------------------------------------------------------------------------------------------------
// The documents

type LineJson = {
  account: string;
  currency: string;
  amount: string;
  /** The value of the line in US cents, signed, and the rate it was valued at: what the mirrors show beside the amount. */
  usd: string;
  rate: string;
  driver: string | null;
  client: string | null;
  trip: number | null;
  truck: string | null;
  category: (Named & { parent: Named | null }) | null;
};

type DocumentRow = {
  id: string;
  seq: string;
  kind: DocumentKind;
  doc_date: string;
  value_date: string;
  trip_number: number | null;
  plate: string | null;
  created_at: Date;
  created_by_name: string | null;
  hidden_at: Date | null;
  hidden_by_name: string | null;
  replaced_by_document_id: string | null;
  lines: LineJson[] | null;
};

/** Documents of a company ($1) by their ids ($2), each with its lines as names: the driver, the client, the trip, the truck, the category. */
const DOCUMENTS_SQL = `
  SELECT d.id, d.seq, d.kind, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, to_char(d.value_date, 'YYYY-MM-DD') AS value_date,
         t.number AS trip_number, k.plate, d.created_at, author.name AS created_by_name, d.hidden_at, hider.name AS hidden_by_name,
         d.replaced_by_document_id,
         (SELECT json_agg(json_build_object(
                   'account', l.account, 'currency', l.currency_code, 'amount', l.amount_minor::text,
                   'usd', l.usd_minor::text, 'rate', l.units_per_usd::text,
                   'driver', dr.name, 'client', cl.name, 'trip', lt.number, 'truck', lk.plate,
                   'category', CASE WHEN c.id IS NULL THEN NULL ELSE json_build_object('nameRu', c.name_ru, 'nameUz', c.name_uz,
                                 'parent', CASE WHEN p.id IS NULL THEN NULL ELSE json_build_object('nameRu', p.name_ru, 'nameUz', p.name_uz) END) END
                 ) ORDER BY l.id)
            FROM entry_lines l
            LEFT JOIN drivers dr ON dr.company_id = l.company_id AND dr.id = l.driver_id
            LEFT JOIN clients cl ON cl.company_id = l.company_id AND cl.id = l.client_id
            LEFT JOIN trips lt ON lt.company_id = l.company_id AND lt.id = l.trip_id
            LEFT JOIN trucks lk ON lk.company_id = l.company_id AND lk.id = l.truck_id
            LEFT JOIN expense_categories c ON c.company_id = l.company_id AND c.id = l.category_id
            LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
           WHERE l.document_id = d.id) AS lines
    FROM documents d
    LEFT JOIN trips t ON t.company_id = d.company_id AND t.id = d.trip_id
    LEFT JOIN trucks k ON k.company_id = d.company_id AND k.id = d.truck_id
    LEFT JOIN memberships author ON author.company_id = d.company_id AND author.user_id = d.created_by
    LEFT JOIN memberships hider ON hider.company_id = d.company_id AND hider.user_id = d.hidden_by
   WHERE d.company_id = $1 AND d.id = ANY($2::uuid[])
   ORDER BY d.seq`;

const abs = (amount: string): string => (amount.startsWith("-") ? amount.slice(1) : amount);
const moneyOf = (line: LineJson): Money => ({ currency: line.currency, amountMinor: abs(line.amount) });

/** What a document says, in the words of its kind: which line carries the amount, and whose it is. */
function fieldsOfDocument(row: DocumentRow): HistoryFields {
  const lines = row.lines ?? [];
  const line = (account: string) => lines.find((item) => item.account === account);
  const fields: HistoryFields = { docDate: row.doc_date };
  const put = <Key extends keyof HistoryFields>(key: Key, value: HistoryFields[Key] | null | undefined) => {
    if (value !== null && value !== undefined) fields[key] = value;
  };
  const [cash, wallet, pending, payable, debt, spent] = [line("cash"), line("driver_wallet"), line("advance_pending"), line("driver_payable"), line("client_receivable"), line("expense")];
  switch (row.kind) {
    case "driver_expense":
    case "cash_expense":
      if (spent) {
        fields.amount = moneyOf(spent);
        put("category", spent.category);
        put("trip", spent.trip);
        put("truck", spent.truck);
        put("driver", spent.driver);
      }
      break;
    case "load_accrual":
    case "opening_balance":
      if (debt) {
        fields.amount = moneyOf(debt);
        put("client", debt.client);
        put("trip", row.trip_number);
        put("truck", row.plate);
      } else if (wallet) {
        // The money a driver held on the day the books began.
        fields.amount = moneyOf(wallet);
        put("driver", wallet.driver);
      } else if (cash) fields.amount = moneyOf(cash);
      break;
    case "client_payment":
      if (cash) fields.received = moneyOf(cash);
      if (debt) {
        fields.settled = moneyOf(debt);
        put("client", debt.client);
      }
      break;
    case "advance_issue":
      if (pending) {
        fields.amount = moneyOf(pending);
        put("driver", pending.driver);
      }
      put("trip", row.trip_number);
      break;
    case "exchange": {
      const [gave, got] = [lines.find((item) => item.account === "driver_wallet" && item.amount.startsWith("-")), lines.find((item) => item.account === "driver_wallet" && !item.amount.startsWith("-"))];
      if (gave) fields.given = moneyOf(gave);
      if (got) fields.got = moneyOf(got);
      put("driver", (gave ?? got)?.driver);
      put("trip", row.trip_number);
      break;
    }
    case "salary_accrual":
      if (payable) {
        fields.amount = moneyOf(payable);
        put("driver", payable.driver);
      }
      put("trip", row.trip_number);
      break;
    case "salary_payout":
    case "salary_offset":
    case "wallet_return":
    case "wallet_setoff":
    case "wallet_difference":
    case "advance_confirm": {
      const paid = row.kind === "salary_payout" || row.kind === "wallet_return" ? cash : wallet;
      if (paid) fields.amount = moneyOf(paid);
      put("driver", (payable ?? wallet ?? pending)?.driver);
      if (row.kind === "wallet_difference") put("category", spent?.category);
      break;
    }
    case "owner_contribution":
    case "owner_withdrawal":
      if (cash) fields.amount = moneyOf(cash);
      break;
    case "diesel_sale":
      if (cash) fields.amount = moneyOf(cash);
      put("trip", row.trip_number);
      put("truck", row.plate);
      break;
    case "coupon_purchase":
    case "coupon_use":
    case "coupon_expired": {
      // Coupons of several sheets, a pair of lines for each: their sum, in dollars when the sheets were paid in different currencies.
      const stock = lines.filter((item) => item.account === "coupon_stock");
      const sum = (values: string[]) => abs(values.reduce((total, value) => total + BigInt(value), 0n).toString());
      const currency = stock[0]?.currency;
      if (currency !== undefined) fields.amount = stock.every((item) => item.currency === currency) ? { currency, amountMinor: sum(stock.map((item) => item.amount)) } : { currency: "USD", amountMinor: sum(stock.map((item) => item.usd)) };
      put("category", spent?.category);
      put("trip", row.trip_number);
      put("truck", row.plate);
      break;
    }
    case "tank_opening":
    case "tank_arrival":
    case "tank_fill":
    case "tank_measure":
    case "supplier_payment": {
      // What was bought or paid in its own currency; what moved inside the company in dollars.
      const bought = lines.find((item) => item.account === "cash" || item.account === "supplier_payable" || item.account === "owner_equity");
      const moved = bought ?? lines.find((item) => item.account === "tank_stock");
      if (moved) fields.amount = moneyOf(moved);
      put("category", spent?.category);
      put("trip", row.trip_number);
      put("truck", row.plate);
      break;
    }
    case "truck_paper":
    case "truck_paper_month": {
      const moved = lines.find((item) => item.account === "cash") ?? spent;
      if (moved) fields.amount = moneyOf(moved);
      put("category", (spent ?? lines.find((item) => item.account === "prepaid_cost"))?.category);
      put("truck", row.plate);
      break;
    }
    default:
      break;
  }
  return fields;
}

const documentOf = (row: DocumentRow): HistoryDocument => ({
  id: row.id,
  kind: row.kind,
  docDate: row.doc_date,
  valueDate: row.value_date,
  hiddenAt: row.hidden_at?.toISOString() ?? null,
  hiddenBy: row.hidden_by_name,
  replacedBy: row.replaced_by_document_id,
});

async function documentsById(db: Queryable, companyId: string, ids: readonly string[]): Promise<DocumentRow[]> {
  if (ids.length === 0) return [];
  return (await db.query<DocumentRow>(DOCUMENTS_SQL, [companyId, [...ids]])).rows;
}

/**
 * A document as the mirrors tell it (telegram-group.ts, sheet-mirror.ts): the same readable fields the history shows
 * (`fields`), with who wrote and who cancelled it, and beside them what only the mirrors need: `usdMinor`, what the
 * document moved in US cents (what the line that carries its amount is worth: of an expense its amount, of an
 * exchange what was given, of a payment the money that came in, whatever exchange difference it booked beside it; of
 * a revaluation, which moves no money, what the revalued balances gained, below zero when they lost), and of
 * the line that carries the amount its `rate` (units of the currency per dollar; null when the document has no such
 * line, as a revaluation has none).
 */
export type ReadableDocument = {
  id: string;
  seq: string;
  kind: DocumentKind;
  docDate: string;
  createdAt: Date;
  createdBy: string | null;
  hiddenAt: Date | null;
  hiddenBy: string | null;
  replacedBy: string | null;
  /** The number of the trip and the plate of the truck the document is about, whatever its kind; null when it names none. */
  trip: number | null;
  truck: string | null;
  fields: HistoryFields;
  usdMinor: string;
  rate: string | null;
  /**
   * Of a revaluation of more than the wallet of one driver or the debt of one client (the end of a month, a repeat of
   * it): what each kind of balance gained in US cents, below zero when it lost, and how many balances of the kind it
   * touched. `scope` says which run wrote it: the one that closes a month ("month_end"), a revaluation of a closed
   * day once more ("repeat": valued on `valueDate`, dated later), or any other ("balances").
   */
  revalued?: { scope: "month_end" | "repeat" | "balances"; valueDate: string; cash: BalanceGain; wallets: BalanceGain; debts: BalanceGain };
};

export type BalanceGain = { usdMinor: string; count: number };

/** The line that carries the amount of a document, by its kind: the one `fieldsOfDocument` reads the amount from. */
function amountLine(row: DocumentRow): LineJson | undefined {
  const lines = row.lines ?? [];
  const line = (account: string) => lines.find((item) => item.account === account);
  switch (row.kind) {
    case "driver_expense":
    case "cash_expense":
      return line("expense");
    case "load_accrual":
    case "opening_balance":
      return line("client_receivable") ?? line("driver_wallet") ?? line("cash");
    case "advance_issue":
      return line("advance_pending");
    case "exchange":
      return lines.find((item) => item.account === "driver_wallet" && item.amount.startsWith("-"));
    case "salary_accrual":
      return line("driver_payable");
    case "salary_offset":
    case "wallet_setoff":
    case "wallet_difference":
    case "advance_confirm":
      return line("driver_wallet");
    case "client_payment":
    case "salary_payout":
    case "wallet_return":
    case "owner_contribution":
    case "owner_withdrawal":
    case "diesel_sale":
    case "coupon_purchase":
    case "supplier_payment":
    case "truck_paper":
      return line("cash");
    case "truck_paper_month":
      return line("prepaid_cost");
    case "tank_opening":
    case "tank_arrival":
    case "tank_fill":
    case "tank_measure":
      return line("cash") ?? line("supplier_payable") ?? line("owner_equity") ?? line("tank_stock");
    // Of one sheet the line says the rate it was bought at; of several no one line speaks for all.
    case "coupon_use":
    case "coupon_expired":
      return lines.filter((item) => item.account === "coupon_stock").length === 1 ? line("coupon_stock") : undefined;
    default:
      return undefined;
  }
}

/** Documents of a company by their ids, as the mirrors tell them, in the order they were written. See `ReadableDocument`. */
export async function readableDocuments(db: Queryable, companyId: string, ids: readonly string[]): Promise<ReadableDocument[]> {
  return (await documentsById(db, companyId, ids)).map((row) => {
    const debits = (row.lines ?? []).reduce((sum, line) => (line.usd.startsWith("-") ? sum : sum + BigInt(line.usd)), 0n);
    const fields = fieldsOfDocument(row);
    // A revaluation has no amount: the driver whose wallet it revalued is all there is to name.
    let revalued: ReadableDocument["revalued"];
    if (row.kind === "revaluation") {
      const lines = row.lines ?? [];
      const of = (account: string) => lines.filter((line) => line.account === account);
      const [cash, wallets, debts] = [of("cash"), of("driver_wallet"), of("client_receivable")];
      const parties = new Set([...wallets.map((line) => `d:${line.driver}`), ...debts.map((line) => `c:${line.client}`)]);
      if (cash.length === 0 && parties.size <= 1) {
        // The wallet of one driver (a trip was confirmed) or the debt of one client (he paid): he is all there is to name.
        if (wallets[0]?.driver) fields.driver = wallets[0].driver;
        if (debts[0]?.client) fields.client = debts[0].client;
      } else {
        // The balances of the company at once: nobody is named, the three kinds are summed.
        const gain = (revaluedLines: LineJson[]): BalanceGain => ({ usdMinor: revaluedLines.reduce((sum, line) => sum + BigInt(line.usd), 0n).toString(), count: revaluedLines.length });
        const scope = row.id === monthEndDocumentId(companyId, row.doc_date) ? "month_end" : row.value_date < row.doc_date ? "repeat" : "balances";
        revalued = { scope, valueDate: row.value_date, cash: gain(cash), wallets: gain(wallets), debts: gain(debts) };
      }
    }
    // Of a revaluation the figure is what the revalued balances gained, with its sign (below zero: they lost): the
    // exchange difference of the company turned round. The sum of its debits would add a gain in one currency to a
    // loss in another, and tell a loss from a gain by nothing.
    const carrying = amountLine(row);
    const abs = (value: bigint) => (value < 0n ? -value : value);
    // The money of the document is worth what its own line says. The sum of the debits is that too, except when the
    // document also books an exchange difference on the debit side (a payment that closes more debt than the money
    // is worth): the difference is not money that came in.
    const moved =
      row.kind === "revaluation" ? -(row.lines ?? []).reduce((sum, line) => (line.account === "fx_difference" ? sum + BigInt(line.usd) : sum), 0n) : carrying ? abs(BigInt(carrying.usd)) : debits;
    return {
      id: row.id,
      seq: row.seq,
      kind: row.kind,
      docDate: row.doc_date,
      createdAt: row.created_at,
      createdBy: row.created_by_name,
      hiddenAt: row.hidden_at,
      hiddenBy: row.hidden_by_name,
      replacedBy: row.replaced_by_document_id,
      trip: row.trip_number ?? fields.trip ?? null,
      truck: row.plate ?? fields.truck ?? null,
      fields,
      usdMinor: moved.toString(),
      rate: carrying?.rate ?? null,
      ...(revalued ? { revalued } : {}),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The forms

type Json = Record<string, unknown>;

/** The names the rows of a form point at by id: cities and types of income. */
type Names = { cities: Map<string, Named>; incomeTypes: Map<string, Named> };

/** How the history of a kind of form is read from the audit log of its row. */
type FormSpec = {
  table: string;
  /** The column that points at the current document. */
  pointer: string;
  /** What is readable of a row of the form besides its document: the fields no document carries. */
  fields(row: Json, names: Names): HistoryFields;
  /** What of its document is told, when not everything: the accrual of a salary adds only its amount to what the trip says. */
  ofDocument?(fields: HistoryFields): HistoryFields;
  /** Another table whose rows hang on the form under the same id, with what is readable of them. */
  detail?: { table: string; fields(row: Json): HistoryFields };
};

const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);
const textOf = (value: unknown): string | undefined => (typeof value === "string" || typeof value === "number" ? String(value) : undefined);

const FORMS: Record<Exclude<HistoryEntity, "cash-document">, FormSpec> = {
  expense: {
    table: "expenses",
    pointer: "document_id",
    fields: (row) => (typeof row.proof_status === "string" ? { proof: row.proof_status } : {}),
    detail: {
      table: "fuel_details",
      fields: (row) => ({ ...(textOf(row.liters_milli) === undefined ? {} : { litersMilli: textOf(row.liters_milli)! }), ...(typeof row.odometer_km === "number" ? { odometerKm: row.odometer_km } : {}) }),
    },
  },
  load: {
    table: "loads",
    pointer: "accrual_document_id",
    fields: (row, names) => {
      const [from, to] = [names.cities.get(String(row.from_city_id)), names.cities.get(String(row.to_city_id))];
      return { ...(from ? { fromCity: from } : {}), ...(to ? { toCity: to } : {}), ...(typeof row.load_date === "string" ? { loadDate: row.load_date } : {}) };
    },
  },
  payment: {
    table: "payments",
    pointer: "document_id",
    fields: (row, names) => {
      const type = names.incomeTypes.get(String(row.income_type_id));
      return type ? { incomeType: type } : {};
    },
  },
  advance: { table: "advances", pointer: "issue_document_id", fields: (row) => ({ confirmed: row.confirm_document_id !== null && row.confirm_document_id !== undefined }) },
  exchange: { table: "exchanges", pointer: "document_id", fields: () => ({}) },
  salary: {
    table: "trips",
    pointer: "salary_document_id",
    ofDocument: (fields) => (fields.amount ? { amount: fields.amount } : {}),
    fields: (row) => ({
      ...(textOf(row.salary_minor) === undefined ? {} : { salaryMinor: textOf(row.salary_minor)! }),
      odometerStartKm: numberOrNull(row.odometer_start_km),
      odometerEndKm: numberOrNull(row.odometer_end_km),
      ...(typeof row.status === "string" ? { status: row.status } : {}),
    }),
  },
};

type AuditRow = { id: string; table_name: string; at: Date; user_name: string | null; before: Json | null; after: Json | null };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The fields of `after` that differ from `before`, each side with its own value of them. */
function changed(before: HistoryFields, after: HistoryFields): { before: HistoryFields; after: HistoryFields } | null {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !same((before as Json)[key], (after as Json)[key])) as Array<keyof HistoryFields>;
  if (keys.length === 0) return null;
  const pick = (fields: HistoryFields): HistoryFields => Object.fromEntries(keys.filter((key) => fields[key] !== undefined).map((key) => [key, fields[key]])) as HistoryFields;
  return { before: pick(before), after: pick(after) };
}

/** The versions of a document as steps, by the journal alone: for a document no form points at. */
function stepsOfChain(documents: readonly DocumentRow[]): { steps: HistoryStep[]; cancelled: boolean } {
  const steps: HistoryStep[] = [];
  let before: HistoryFields | null = null;
  for (const row of documents) {
    const after = fieldsOfDocument(row);
    steps.push({ type: before === null ? "created" : "corrected", at: row.created_at.toISOString(), by: row.created_by_name, before, after, document: documentOf(row) });
    before = after;
  }
  const last = documents.at(-1);
  const cancelled = last !== undefined && last.hidden_at !== null && last.replaced_by_document_id === null;
  if (cancelled) steps.push({ type: "cancelled", at: last.hidden_at!.toISOString(), by: last.hidden_by_name, before: null, after: null, document: documentOf(last) });
  return { steps, cancelled };
}

/** The history of a form: see the top of this file. `documentIds` are every document the form has pointed at. */
async function historyOfForm(db: Queryable, companyId: string, spec: FormSpec, rowId: string, documentIds: readonly string[]): Promise<{ steps: HistoryStep[]; cancelled: boolean }> {
  const documents = await documentsById(db, companyId, documentIds);
  const byId = new Map(documents.map((row) => [row.id, row]));
  const tables = [spec.table, ...(spec.detail ? [spec.detail.table] : [])];
  const audit = await db.query<AuditRow>(
    `SELECT a.id, a.table_name, a.at, who.name AS user_name, a.before, a.after
       FROM audit_log a
       LEFT JOIN memberships who ON who.company_id = a.company_id AND who.user_id = a.user_id
      WHERE a.company_id = $1 AND a.table_name = ANY($2::text[]) AND a.row_id = $3
      ORDER BY a.id`,
    [companyId, tables, rowId],
  );

  // The names behind the ids the rows carried, at any time.
  const idsOf = (column: string) => [...new Set(audit.rows.flatMap((row) => [row.before?.[column], row.after?.[column]]).filter((value) => value !== null && value !== undefined).map(String))];
  const named = async (table: "cities" | "income_types", ids: string[]): Promise<Map<string, Named>> => {
    if (ids.length === 0) return new Map();
    const rows = await db.query<{ id: string; name_ru: string; name_uz: string }>(`SELECT id, name_ru, name_uz FROM ${table} WHERE company_id = $1 AND id = ANY($2::bigint[])`, [companyId, ids]);
    return new Map(rows.rows.map((row) => [row.id, { nameRu: row.name_ru, nameUz: row.name_uz }]));
  };
  const names: Names = { cities: await named("cities", [...idsOf("from_city_id"), ...idsOf("to_city_id")]), incomeTypes: await named("income_types", idsOf("income_type_id")) };

  const steps: HistoryStep[] = [];
  const shown = new Set<string>();
  /** What the row of the form (and of its detail) says now, and what its current document says. */
  let row: HistoryFields = {};
  let document: HistoryFields = {};
  let recorded = false;
  // The rows of one transaction carry one moment: they are one step.
  for (let index = 0; index < audit.rows.length; ) {
    const group: AuditRow[] = [];
    const at = audit.rows[index]!.at.getTime();
    while (index < audit.rows.length && audit.rows[index]!.at.getTime() === at) group.push(audit.rows[index++]!);
    const first = group[0]!;
    const rowBefore = { ...row };
    type Move = { from: string | null; to: string | null };
    let pointed = null as Move | null;
    for (const entry of group) {
      if (entry.after === null) continue;
      if (entry.table_name === spec.table) {
        row = { ...row, ...spec.fields(entry.after, names) };
        const [from, to] = [(entry.before?.[spec.pointer] as string | null | undefined) ?? null, (entry.after[spec.pointer] as string | null | undefined) ?? null];
        if (from !== to) pointed = { from: pointed === null ? from : pointed.from, to };
      } else if (spec.detail) {
        row = { ...row, ...spec.detail.fields(entry.after) };
      }
    }
    const version = pointed?.to ? byId.get(pointed.to) : undefined;
    if (version) {
      const before: HistoryFields | null = recorded ? { ...document, ...rowBefore } : null;
      document = spec.ofDocument ? spec.ofDocument(fieldsOfDocument(version)) : fieldsOfDocument(version);
      shown.add(version.id);
      // A form that had no document until now (the salary of a trip, accrued at its confirmation) was recorded
      // before: its first document is a step of its history, not its beginning.
      steps.push({ type: recorded || steps.length > 0 ? "corrected" : "created", at: version.created_at.toISOString(), by: version.created_by_name, before: before ?? (steps.length > 0 ? rowBefore : null), after: { ...document, ...row }, document: documentOf(version) });
      recorded = true;
      continue;
    }
    const difference = changed(rowBefore, row);
    if (difference) steps.push({ type: steps.length === 0 ? "created" : "changed", at: first.at.toISOString(), by: first.user_name, before: steps.length === 0 ? null : difference.before, after: difference.after, document: null });
    // The form let go of its document without a new one: the salary of a trip corrected to nothing.
    if (pointed && pointed.to === null && pointed.from !== null) {
      const left = byId.get(pointed.from);
      if (left) steps.push({ type: "cancelled", at: (left.hidden_at ?? first.at).toISOString(), by: left.hidden_by_name ?? first.user_name, before: null, after: null, document: documentOf(left) });
      document = {};
      recorded = false;
    }
  }

  // A version the audit log does not account for (a row written past the trigger): the journal alone is told.
  if (documents.some((item) => !shown.has(item.id)) && spec.table !== "trips") return stepsOfChain(documents);

  const current = documents.at(-1);
  const cancelled = spec.table !== "trips" && current !== undefined && current.hidden_at !== null && current.replaced_by_document_id === null;
  if (cancelled) steps.push({ type: "cancelled", at: current.hidden_at!.toISOString(), by: current.hidden_by_name, before: null, after: null, document: documentOf(current) });
  return { steps, cancelled };
}

/**
 * The history of an entry of the company; null when the company has no such entry. With `driverId`, only an expense
 * that driver paid from his wallet or an exchange he made: anything else is, from there, nothing at all.
 */
export async function historyOf(db: Queryable, companyId: string, entity: HistoryEntity, id: string, driverId?: string): Promise<History | null> {
  const numeric = /^[1-9][0-9]{0,15}$/.test(id);
  if (entity === "salary" ? !numeric : !isUuid(id)) return null;
  const answer = (found: { steps: HistoryStep[]; cancelled: boolean }, as: HistoryEntity = entity, of: string = id): History => ({ entity: as, id: of, ...found });
  /** The current document of a form, by its id; undefined when the company has no such form. */
  const pointerOf = async (as: Exclude<HistoryEntity, "cash-document" | "salary">, of: string): Promise<string | undefined> => {
    const spec = FORMS[as];
    const owner = driverId === undefined ? "" : as === "expense" ? " AND paid_from = 'wallet' AND driver_id = $3" : " AND driver_id = $3";
    const found = await db.query<{ pointer: string }>(`SELECT ${spec.pointer} AS pointer FROM ${spec.table} WHERE company_id = $1 AND id = $2${owner}`, driverId === undefined ? [companyId, of] : [companyId, of, driverId]);
    return found.rows[0]?.pointer;
  };

  if (entity === "salary") {
    const trip = await db.query("SELECT 1 FROM trips WHERE company_id = $1 AND id = $2", [companyId, id]);
    if (trip.rowCount !== 1) return null;
    const accruals = await db.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND trip_id = $2 AND kind = 'salary_accrual' ORDER BY seq", [companyId, id]);
    const found = await historyOfForm(
      db,
      companyId,
      FORMS.salary,
      id,
      accruals.rows.map((row) => row.id),
    );
    return answer(found);
  }
  if (entity !== "cash-document") {
    const pointer = await pointerOf(entity, id);
    if (pointer === undefined) return null;
    return answer(await historyOfForm(db, companyId, FORMS[entity], id, await documentVersions(db, companyId, pointer)));
  }

  // A document: its versions, found from any of them. A reversal is a version of nothing.
  const chain = await documentVersions(db, companyId, id);
  if (chain.length === 0) return null;
  const documents = await documentsById(db, companyId, chain);
  if (!documents.some((row) => row.id === id && row.kind !== "reversal")) return null;
  // The form the newest version belongs to, when there is one: its history says more than the documents alone.
  const last = chain.at(-1)!;
  for (const as of ["expense", "payment", "advance", "load", "exchange"] as const) {
    const spec = FORMS[as];
    const form = await db.query<{ id: string }>(`SELECT id FROM ${spec.table} WHERE company_id = $1 AND ${spec.pointer} = $2`, [companyId, last]);
    if (form.rows[0]) return answer(await historyOfForm(db, companyId, spec, form.rows[0].id, chain), as, form.rows[0].id);
  }
  if (documents[0]!.kind === "salary_accrual") {
    const trip = await db.query<{ trip_id: string | null }>("SELECT trip_id FROM documents WHERE company_id = $1 AND id = $2", [companyId, last]);
    if (trip.rows[0]?.trip_id) return historyOf(db, companyId, "salary", trip.rows[0].trip_id);
  }
  return answer(stepsOfChain(documents));
}

// ---------------------------------------------------------------------------------------------------------------
// The routes

const READER_ROLES: readonly Role[] = ["admin", "owner"];
const ID_TEXT = { type: "string", minLength: 1, maxLength: 40 } as const;
const HISTORY_PARAMS = { type: "object", required: ["entity", "id"], properties: { entity: { type: "string", enum: HISTORY_ENTITIES }, id: ID_TEXT } } as const;
const MY_HISTORY_PARAMS = { type: "object", required: ["entity", "id"], properties: { entity: { type: "string", enum: DRIVER_HISTORY_ENTITIES }, id: ID_TEXT } } as const;

export type HistoryRoutesOptions = { pool: pg.Pool };

export async function registerHistory(app: FastifyInstance, options: HistoryRoutesOptions) {
  const { pool } = options;

  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !READER_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };

  // The history of any entry of the company, for the owner and the admin.
  app.get<{ Params: { entity: HistoryEntity; id: string } }>("/api/history/:entity/:id", { onRequest: [app.authenticate, requireReader], schema: { params: HISTORY_PARAMS } }, async (request, reply) => {
    const history = await historyOf(pool, request.auth!.company.id, request.params.entity, request.params.id);
    if (!history) return reply.code(404).send({ error: "not_found" });
    return history;
  });

  // The history of an expense or an exchange of the driver's own. Another driver's, one of another company and one
  // that does not exist are one and the same 404.
  app.get<{ Params: { entity: (typeof DRIVER_HISTORY_ENTITIES)[number]; id: string } }>("/api/me/history/:entity/:id", { onRequest: [app.authenticate, requireDriver], schema: { params: MY_HISTORY_PARAMS } }, async (request, reply) => {
    let driverId: string;
    try {
      driverId = (await sessionDriver(pool, request.auth)).id;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return reply.code(error.status).send({ error: error.code });
    }
    const history = await historyOf(pool, request.auth!.company.id, request.params.entity, request.params.id, driverId);
    if (!history) return reply.code(404).send({ error: "not_found" });
    return history;
  });
}
