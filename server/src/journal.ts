import { randomUUID } from "node:crypto";
import type pg from "pg";
import { businessDay, isDay } from "./days.js";
import { noteWalletChange } from "./notify.js";
import { NoRateError, parseDecimal, parseRate, rateOn } from "./rates.js";

/**
 * The journal: the one double-entry ledger every balance of the product is computed from. Every form that moves
 * money (a cash operation, a load, a payment, an advance, an expense, an exchange, a salary, a revaluation) posts
 * through this module and through nothing else. See docs/spec.md, section 4, and docs/data-model.md, 5.4 and 6.
 *
 * HOW TO USE IT
 *
 * Everything here runs inside the caller's transaction (`withTransaction` in db.ts): pass its client. A form and
 * its document are written together, and the database checks the document when that transaction commits.
 *
 *   postDocument(client, { companyId, id, kind, docDate, lines, actor, at, timeZone, valueDate?, tripId?, truckId?, mirror? })
 *     -> { document, created }
 *     Writes a document and its lines, and the mirror rows of the event "created". `id` is the UUID the client
 *     made. Posting an id that is there already writes nothing: the same content answers the document that is
 *     there (`created: false`), any other content is `id_conflict`.
 *
 *   reverseDocument(client, { companyId, documentId, actor, at, timeZone }) -> { original, reversal }
 *     Cancels a document: writes its reversal (the same lines with the signs turned, the same rates and
 *     dimensions), which hides it, and the mirror rows of the event "hidden". The reversal carries the date of the
 *     original while that date is in an open period, and the current business day otherwise.
 *
 *   replaceDocument(client, { companyId, documentId, document: { id, docDate, lines, ... }, actor, at, timeZone })
 *     -> { original, reversal, document, created }
 *     The correction: reverses `documentId`, posts `document` and marks the old one as replaced by it. The caller
 *     then updates its form and moves the form's pointer to `document.id`. A correction of a document of a closed
 *     period is dated on the current business day, whatever `docDate` says. Asked twice with the same new id and
 *     content, it answers what the first time wrote (`created: false`).
 *
 * THE DAY OF THE RATES
 *
 * A document has two days. `docDate` is the day of the operation: the accounts and the periods go by it. `valueDate`
 * is the day whose reference rates value it, never later than `docDate`, and the same day unless said. They part
 * when a document of a closed period is corrected: the new document is dated today and keeps the value date of the
 * one it corrects, as the reversal does, so what the correction left as it was is worth what it was and only what it
 * changed shows in the current period. A correction inherits the value date whenever it leaves the date of the
 * operation as it is, or the old document is of a closed period, however long the chain of corrections; a
 * correction that moves the operation to another day of an open period is valued at that day.
 *
 *   correctionDays(client, { companyId, documentId, docDate, at, timeZone }) -> { docDate, valueDate, fromClosedPeriod }
 *     The two days `replaceDocument` would give the corrected document, by the rule below, without writing anything:
 *     for a form that has something to do before its correction is written (a payment revalues the debt of its client
 *     on the day whose rates will value the new document).
 *
 *   lockPeriod(client, companyId) -> the day through which the periods are closed, or null
 *     For a form with a rule of its own about a closed period (a load of a closed period keeps its day). The row of
 *     the settings is held FOR SHARE until the transaction ends, as every write of the journal holds it.
 *
 * THE OWNERS ARE TOLD OF AN OVERDRAWN WALLET FROM HERE. Every document the three functions above write is shown to
 * `noteWalletChange` (notify.ts) in the same transaction: when it took money out of a driver's wallet and left the
 * wallet worth less than nothing, a row of `notifications` is written for the owners. Nothing is sent from here.
 * Two kinds are never shown to it (`isQuiet`): a revaluation, which moves no money, and an opening balance with its
 * correction and its cancellation, which is the books being entered and not money a driver spent.
 *
 *   getDocument, documentVersions: reading a document, and the chain of its versions.
 *   accountTotals, cashBalances: the sums every balance is: by account, dimensions and period, per currency.
 *   accountTotalsBy: the same sums split by one dimension (every driver's wallet, every client's debt) in one query.
 *   tripTotals: what a trip earned, spent, paid its driver and lost on exchanges, and its profit, for many trips at once.
 *
 * A LINE
 *
 *   { account, currency, amountMinor, driverId?, clientId?, tripId?, truckId?, loadId?, categoryId?,
 *     unitsPerUsd?, usdMinor?, balancing? }
 *
 * `amountMinor` is signed (a debit is plus, a credit is minus), in minor units of the currency, a BigInt or a
 * decimal string; never a JavaScript number. How its value in US cents is found:
 *   - by default: the reference rate of the document's value date (`rateOn`), divided exactly and rounded half up (half
 *     away from zero, so a debit and a credit of one amount cancel);
 *   - `unitsPerUsd` given: by that rate instead (a transfer at the carrying value copies the rate of the document
 *     that brought the money in);
 *   - `usdMinor` given as well: that value, which must be the amount at that rate within one cent. A line with
 *     `amountMinor` 0 (a revaluation) needs it: it carries cents alone;
 *   - `balancing: true` (at most one line): the remainder that makes the document sum to zero. In dollars the
 *     amount is that remainder too (leave `amountMinor` out; the line is dropped when nothing remains). In another
 *     currency the remainder must be the amount at the rate within one cent.
 *
 * ERRORS
 *
 * Every refusal is a `JournalError` with a machine code; `journalStatus` gives the HTTP status a route answers
 * it with. A refusal means nothing of the call was kept: roll the transaction back (some refusals come from the
 * database, and the transaction is then dead anyway).
 *
 *   409  no_rate          a currency has no reference rate on the document's value date or before it
 *   409  period_closed    the date is in a closed period
 *   409  future_date      the date is after the current business day
 *   409  id_conflict      the id is taken by a document with another content (or of another company)
 *   409  duplicate        the id is free, but the document is a second one where the database lets one stand (a
 *                         second live accrual of the salary of a trip); `constraint` names the unique set it broke
 *   409  already_hidden   the document is reversed already
 *   409  not_reversible   a reversal or a revaluation is never reversed
 *   404  not_found        no such document in this company
 *   400  unbalanced       the lines do not sum to zero in US cents
 *   400  bad_dimensions   a line has a dimension its account forbids, lacks one it requires, names a row that is
 *                         not this company's, or names two rows that do not belong together (a trip and a truck that
 *                         is not its truck, a load and a trip or a client that is not its own)
 *   400  bad_currency     a currency the company does not work with
 *   400  bad_amount       an amount or a rate that is no number, does not fit, is zero outside a revaluation, is
 *                         worth less than half a cent, or disagrees with the cents given for it
 *   400  bad_document     anything else that is no document: the id, the kind, the date, fewer than two lines
 *
 * A reversal may also be refused by a rule of the form a document belongs to, which the database keeps on `documents`
 * itself: the issue of an advance is not reversed while its confirmation stands (advances_issue_confirmed), nor a
 * confirmation an advance still points at (advances_confirm_pointed). Those are not refusals of the journal: they
 * pass through as the database raised them, and the form answers them (ADVANCE_CONSTRAINTS in advances.ts).
 */

export const ACCOUNTS = [
  "cash",
  "advance_pending",
  "driver_wallet",
  "client_receivable",
  "driver_payable",
  "income",
  "expense",
  "fx_difference",
  "owner_equity",
  "coupon_stock",
  "tank_stock",
  "supplier_payable",
  "prepaid_cost",
] as const;
export type Account = (typeof ACCOUNTS)[number];

export const DOCUMENT_KINDS = [
  "load_accrual",
  "client_payment",
  "advance_issue",
  "advance_confirm",
  "exchange",
  "driver_expense",
  "wallet_return",
  "cash_expense",
  "salary_accrual",
  "salary_payout",
  "salary_offset",
  "revaluation",
  "owner_contribution",
  "owner_withdrawal",
  "opening_balance",
  "diesel_sale",
  "coupon_purchase",
  "coupon_use",
  "coupon_expired",
  "wallet_setoff",
  "wallet_difference",
  "tank_opening",
  "tank_arrival",
  "tank_fill",
  "tank_measure",
  "supplier_payment",
  "truck_paper",
  "truck_paper_month",
  "reversal",
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** The channels every document is mirrored to. The rows are only written here; the tickets of the channels send. */
export const MIRROR_CHANNELS = ["telegram", "sheets"] as const;

export type JournalErrorCode =
  | "no_rate"
  | "period_closed"
  | "future_date"
  | "id_conflict"
  | "duplicate"
  | "already_hidden"
  | "not_reversible"
  | "not_found"
  | "unbalanced"
  | "bad_dimensions"
  | "bad_currency"
  | "bad_amount"
  | "bad_document";

/**
 * A refusal of the journal. `code` is for the route to answer with; `detail` is for the log and for tests;
 * `constraint` is there on a `duplicate`: the unique set of the database the document would have broken.
 */
export class JournalError extends Error {
  constructor(
    readonly code: JournalErrorCode,
    readonly detail = "",
    readonly constraint?: string,
  ) {
    super(detail === "" ? code : `${code}: ${detail}`);
    this.name = "JournalError";
  }
}

const STATUS: Record<JournalErrorCode, number> = {
  no_rate: 409,
  period_closed: 409,
  future_date: 409,
  id_conflict: 409,
  duplicate: 409,
  already_hidden: 409,
  not_reversible: 409,
  not_found: 404,
  unbalanced: 400,
  bad_dimensions: 400,
  bad_currency: 400,
  bad_amount: 400,
  bad_document: 400,
};

/** The HTTP status a route answers a refusal of the journal with. */
export const journalStatus = (code: JournalErrorCode): number => STATUS[code];

type Queryable = pg.Pool | pg.PoolClient;
/** An id of a row: PostgreSQL's bigint as text, or a small number. */
export type Id = string | number;

const DIMENSIONS = ["driverId", "clientId", "tripId", "truckId", "loadId", "categoryId"] as const;
type Dimension = (typeof DIMENSIONS)[number];

/** The dimensions of a line. Each is the id of a row of the company, or absent. `loadId` is a UUID. */
export type Dimensions = {
  driverId?: Id | null;
  clientId?: Id | null;
  tripId?: Id | null;
  truckId?: Id | null;
  loadId?: string | null;
  categoryId?: Id | null;
};

/** A line as a caller asks for it. See "A LINE" at the top of this file. */
export type LineInput = Dimensions & {
  account: Account;
  currency: string;
  /** Signed minor units. May be left out only on a balancing line in dollars. */
  amountMinor?: bigint | string;
  /** The rate of the line instead of the reference rate of the day: units of the currency per US dollar. */
  unitsPerUsd?: string;
  /** The value in US cents, signed, instead of the amount divided by the rate. Needs nothing else in dollars; in another currency it is checked against the rate. */
  usdMinor?: bigint | string;
  /** The line whose cents are the remainder of the document. */
  balancing?: boolean;
};

/** Who writes, when, and in which time zone "today" is counted. */
export type Acting = {
  companyId: Id;
  /** The member who acts (`created_by`); null is the system. */
  actor: Id | null;
  /** The moment, by the application's clock: `created_at` of what is written, and what "today" is taken from. */
  at: Date;
  /** The time zone of the installation (`timeZone` of the app). */
  timeZone: string;
};

/** What a document is made of, without who writes it. */
export type DocumentContent = {
  /** The UUID the client made. */
  id: string;
  /** Any kind but "reversal": a reversal is written by `reverseDocument` alone. */
  kind: Exclude<DocumentKind, "reversal">;
  /** "YYYY-MM-DD": not after the current business day, not in a closed period. */
  docDate: string;
  /** "YYYY-MM-DD": the day whose reference rates value the lines; not after `docDate`, and `docDate` unless said. */
  valueDate?: string;
  /** What the document is about, for the mirror. A trip never comes without its truck. */
  tripId?: Id | null;
  truckId?: Id | null;
  lines: readonly LineInput[];
  /** The comment of the owner: a dividend and a contribution alone carry one (migration 0031). */
  note?: string | null;
  /** False: no mirror rows for this document (and so none when it is hidden). True unless said. */
  mirror?: boolean;
  /** False: a wallet this document leaves below zero is no news (a settlement tells the owners itself). True unless said. */
  tellOverdrawn?: boolean;
};

export type DocumentInput = Acting & DocumentContent;

export type PostedLine = {
  id: string;
  account: Account;
  currency: string;
  amountMinor: bigint;
  /** As the database keeps it: eight digits after the point ("12650.50000000", "1.00000000"). */
  unitsPerUsd: string;
  usdMinor: bigint;
  driverId: string | null;
  clientId: string | null;
  tripId: string | null;
  truckId: string | null;
  loadId: string | null;
  categoryId: string | null;
};

/** A document as it stands in the journal, with its lines in the order they were posted. */
export type PostedDocument = {
  id: string;
  companyId: string;
  /** The order of writing, as text: a bigint. */
  seq: string;
  kind: DocumentKind;
  docDate: string;
  /** The day whose reference rates value the document: see "THE DAY OF THE RATES" at the top of this file. */
  valueDate: string;
  tripId: string | null;
  truckId: string | null;
  reversesDocumentId: string | null;
  replacedByDocumentId: string | null;
  hiddenAt: Date | null;
  hiddenBy: string | null;
  createdAt: Date;
  createdBy: string | null;
  lines: PostedLine[];
};

// ---------------------------------------------------------------------------------------------------------------
// Exact arithmetic

const INT64_MAX = 9223372036854775807n;
/** The nil UUID is what a client that failed to make an id sends: under it, different operations would pass for one sent twice. */
export const UUID_PATTERN = "^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const UUID = new RegExp(UUID_PATTERN);

/** Whether the text is a UUID as the journal takes one: lower case, with the hyphens, and not the nil UUID (all zeros). */
export const isUuid = (text: string): boolean => UUID.test(text);

const abs = (value: bigint): bigint => (value < 0n ? -value : value);

/** A whole number of minor units out of a BigInt or a decimal string; null when it is neither, or does not fit a bigint column. */
function toMinor(value: unknown): bigint | null {
  let minor: bigint;
  if (typeof value === "bigint") minor = value;
  else if (typeof value === "string" && /^-?\d{1,19}$/.test(value)) minor = BigInt(value);
  else return null;
  return abs(minor) <= INT64_MAX ? minor : null;
}

/** A rate as a whole number of 10^-8, out of the text of a rate ("12650.5", "12650.50000000", "1"). */
function rateScaled(rate: string): bigint {
  const decimal = parseDecimal(rate);
  if (decimal === null || decimal.scale > 8) throw new JournalError("bad_amount", `"${rate}" is not a rate`);
  return decimal.digits * 10n ** BigInt(8 - decimal.scale);
}

/**
 * An amount of a currency in US cents at a rate, exactly: amount / 10^exponent / rate * 100, rounded half up on the
 * magnitude (half away from zero), so +x and -x are worth +y and -y.
 *
 *   usdMinorOf(100_000_000n, "12650.5", 2) is 7905n: 1 000 000.00 UZS at 12 650.5 is 79.048... dollars
 *   usdMinorOf(3333n, "95.37", 2) is 35n: 33.33 RUB at 95.37 is 0.3494... dollars
 */
export function usdMinorOf(amountMinor: bigint, unitsPerUsd: string, minorExponent: number): bigint {
  const rate = rateScaled(unitsPerUsd);
  if (rate <= 0n) throw new JournalError("bad_amount", `"${unitsPerUsd}" is not a rate`);
  // amount * 100 / (10^exponent * rate), with the rate as a whole number of 10^-8.
  const numerator = abs(amountMinor) * 100n * 10n ** 8n;
  const denominator = rate * 10n ** BigInt(minorExponent);
  const cents = (2n * numerator + denominator) / (2n * denominator);
  return amountMinor < 0n ? -cents : cents;
}

/** Whether the cents are the amount at the rate within one cent: what the database asks of every line (entry_lines_usd_check). */
export function agrees(amountMinor: bigint, unitsPerUsd: string, usdMinor: bigint, minorExponent: number): boolean {
  const slack = rateScaled(unitsPerUsd) * 10n ** BigInt(minorExponent);
  return abs(usdMinor * slack - amountMinor * 100n * 10n ** 8n) <= slack;
}

// ---------------------------------------------------------------------------------------------------------------
// What a caller asked for, checked before anything is read or written

type AskedLine = {
  account: Account;
  currency: string;
  dimensions: Record<Dimension, string | null>;
  /** Null: a balancing line in dollars, whose amount is its cents. */
  amount: bigint | null;
  /** The rate given, as the database would show it; null: the reference rate of the day. */
  rate: string | null;
  usd: bigint | null;
  balancing: boolean;
};

type Asked = {
  id: string;
  kind: DocumentKind;
  docDate: string;
  /** As the caller gave it, or the date of the document; a correction puts the day its rule says here. */
  valueDate: string;
  tripId: string | null;
  truckId: string | null;
  /** The comment of the owner, on the kinds that carry one. */
  note: string | null;
  lines: AskedLine[];
};

const idText = (value: Id | string | null | undefined): string | null => (value === null || value === undefined ? null : String(value));

/** The table of accounts of docs/data-model.md, 5.4: what a line of each account must name and may name. Everything else stays empty. */
const ACCOUNT_DIMENSIONS: Record<Account, { required: readonly Dimension[]; optional: readonly Dimension[] }> = {
  cash: { required: [], optional: [] },
  owner_equity: { required: [], optional: [] },
  coupon_stock: { required: [], optional: [] },
  tank_stock: { required: [], optional: [] },
  supplier_payable: { required: [], optional: [] },
  prepaid_cost: { required: ["truckId", "categoryId"], optional: [] },
  advance_pending: { required: ["driverId"], optional: [] },
  driver_wallet: { required: ["driverId"], optional: [] },
  client_receivable: { required: ["clientId"], optional: ["loadId"] },
  driver_payable: { required: ["driverId"], optional: ["tripId"] },
  income: { required: ["tripId", "truckId"], optional: ["loadId"] },
  expense: { required: ["categoryId"], optional: ["tripId", "truckId", "driverId", "loadId"] },
  fx_difference: { required: [], optional: ["tripId", "truckId"] },
};

const TANK_KINDS: readonly DocumentKind[] = ["tank_opening", "tank_arrival", "tank_fill", "tank_measure"];

/** What is wrong with the dimensions of a line of this account in a document of this kind; null when nothing is. */
function dimensionsProblem(kind: DocumentKind, account: Account, dimensions: Record<Dimension, string | null>): string | null {
  const rule = ACCOUNT_DIMENSIONS[account];
  for (const name of DIMENSIONS) {
    const filled = dimensions[name] !== null;
    if (rule.required.includes(name) && !filled) return `${account} needs ${name}`;
    if (filled && !rule.required.includes(name) && !rule.optional.includes(name)) return `${account} takes no ${name}`;
  }
  if (account === "expense" || account === "fx_difference" || account === "income") {
    if (dimensions.tripId !== null && dimensions.truckId === null) return `${account}: a trip comes with its truck`;
  }
  if (account === "expense" && dimensions.loadId !== null && dimensions.tripId === null) return "expense: a load comes with its trip";
  if (account === "fx_difference" && dimensions.truckId !== null && dimensions.tripId === null) return "fx_difference: a truck comes with its trip";
  if (account === "client_receivable" && dimensions.loadId !== null && kind !== "load_accrual" && kind !== "opening_balance") {
    return "client_receivable names a load only where the load is accrued";
  }
  // Income of no load is the sale of diesel, and the sale of diesel is income of no load (migration 0018).
  // So is what a driver brought above what he held (migration 0027, settlements.ts).
  if (account === "income" && (kind === "diesel_sale" || kind === "wallet_difference") !== (dimensions.loadId === null)) return "income names its load, except in a sale of diesel and in a settlement";
  // The stock of coupons moves with coupons alone (migration 0025, coupons.ts).
  if (account === "coupon_stock" && kind !== "coupon_purchase" && kind !== "coupon_use" && kind !== "coupon_expired") return `coupon_stock is not moved by ${kind}`;
  // So does the diesel of the tank, and what is owed for it (migration 0032, tank.ts).
  if (account === "tank_stock" && !TANK_KINDS.includes(kind)) return `tank_stock is not moved by ${kind}`;
  if (account === "supplier_payable" && kind !== "tank_arrival" && kind !== "supplier_payment") return `supplier_payable is not moved by ${kind}`;
  // And what is paid ahead for a paper of a truck (migration 0033, papers.ts).
  if (account === "prepaid_cost" && kind !== "truck_paper" && kind !== "truck_paper_month") return `prepaid_cost is not moved by ${kind}`;
  if (dimensions.loadId !== null && !isUuid(dimensions.loadId)) return "loadId is not a UUID";
  for (const name of DIMENSIONS) {
    if (name !== "loadId" && dimensions[name] !== null && !/^[1-9]\d{0,18}$/.test(dimensions[name])) return `${name} is not an id`;
  }
  return null;
}

/** The content of a document as asked for, in one shape, or the refusal of what is no document at all. */
function ask(content: Omit<DocumentContent, "kind">, kind: DocumentKind): Asked {
  if (typeof content.id !== "string" || !isUuid(content.id)) throw new JournalError("bad_document", "the id is not a UUID");
  if (!(DOCUMENT_KINDS as readonly string[]).includes(kind) || kind === "reversal") throw new JournalError("bad_document", `"${kind}" is not a kind to post`);
  if (typeof content.docDate !== "string" || !isDay(content.docDate)) throw new JournalError("bad_document", `"${content.docDate}" is not a day`);
  const valueDate = content.valueDate ?? content.docDate;
  if (typeof valueDate !== "string" || !isDay(valueDate)) throw new JournalError("bad_document", `"${valueDate}" is not a day`);
  if (valueDate > content.docDate) throw new JournalError("bad_document", `the value date ${valueDate} is after the date of the document, ${content.docDate}`);
  const tripId = idText(content.tripId);
  const truckId = idText(content.truckId);
  if (tripId !== null && truckId === null) throw new JournalError("bad_dimensions", "a trip comes with its truck");
  if (!Array.isArray(content.lines) || content.lines.length < 2) throw new JournalError("bad_document", "a document has at least two lines");
  if (content.lines.filter((line) => line.balancing === true).length > 1) throw new JournalError("bad_document", "a document has one balancing line at most");

  const lines = content.lines.map((line, index): AskedLine => {
    const where = `line ${index + 1}`;
    if (!(ACCOUNTS as readonly string[]).includes(line.account)) throw new JournalError("bad_document", `${where}: "${line.account}" is not an account`);
    if (typeof line.currency !== "string" || !/^[A-Z]{3}$/.test(line.currency)) throw new JournalError("bad_currency", `${where}: "${line.currency}" is not a currency`);
    const dimensions = Object.fromEntries(DIMENSIONS.map((name) => [name, idText(line[name])])) as Record<Dimension, string | null>;
    const problem = dimensionsProblem(kind, line.account, dimensions);
    if (problem !== null) throw new JournalError("bad_dimensions", `${where}: ${problem}`);

    const balancing = line.balancing === true;
    const usd = line.currency === "USD";
    let amount: bigint | null = null;
    if (line.amountMinor !== undefined) {
      amount = toMinor(line.amountMinor);
      if (amount === null) throw new JournalError("bad_amount", `${where}: the amount is not a whole number of minor units`);
    } else if (!(balancing && usd)) {
      throw new JournalError("bad_amount", `${where}: the amount is missing`);
    }
    let cents: bigint | null = null;
    if (line.usdMinor !== undefined) {
      cents = toMinor(line.usdMinor);
      if (cents === null || cents === 0n) throw new JournalError("bad_amount", `${where}: the US cents are not a whole number other than zero`);
      if (balancing) throw new JournalError("bad_document", `${where}: a balancing line is not given its cents`);
    }
    let rate: string | null = null;
    if (line.unitsPerUsd !== undefined) {
      rate = typeof line.unitsPerUsd === "string" ? parseRate(line.unitsPerUsd) : null;
      if (rate === null) throw new JournalError("bad_amount", `${where}: "${line.unitsPerUsd}" is not a rate`);
    }
    if (usd) {
      // A dollar is worth itself: nothing else can be said about it.
      if (rate !== null && rateScaled(rate) !== 10n ** 8n) throw new JournalError("bad_amount", `${where}: the rate of the dollar is 1`);
      if (cents !== null && cents !== amount) throw new JournalError("bad_amount", `${where}: a dollar line is worth its amount`);
      if (amount === 0n) throw new JournalError("bad_amount", `${where}: the amount is zero`);
      rate = null;
    } else if (amount === 0n) {
      if (kind !== "revaluation") throw new JournalError("bad_amount", `${where}: the amount is zero, and this is no revaluation`);
      if (cents === null && !balancing) throw new JournalError("bad_amount", `${where}: a line without an amount needs its US cents`);
    }
    return { account: line.account, currency: line.currency, dimensions, amount, rate, usd: cents, balancing };
  });
  return { id: content.id, kind, docDate: content.docDate, valueDate, tripId, truckId, note: content.note ?? null, lines };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

type DocumentRow = {
  id: string;
  company_id: string;
  seq: string;
  kind: DocumentKind;
  doc_date: string;
  value_date: string;
  trip_id: string | null;
  truck_id: string | null;
  reverses_document_id: string | null;
  replaced_by_document_id: string | null;
  hidden_at: Date | null;
  hidden_by: string | null;
  created_at: Date;
  created_by: string | null;
};

type LineRow = {
  id: string;
  account: Account;
  currency_code: string;
  amount_minor: string;
  units_per_usd: string;
  usd_minor: string;
  driver_id: string | null;
  client_id: string | null;
  trip_id: string | null;
  truck_id: string | null;
  load_id: string | null;
  category_id: string | null;
};

// The date as text: `pg` would make a JavaScript Date of it, in the time zone of the machine.
const DOCUMENT_COLUMNS = `id, company_id, seq, kind, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, to_char(value_date, 'YYYY-MM-DD') AS value_date, trip_id, truck_id,
  reverses_document_id, replaced_by_document_id, hidden_at, hidden_by, created_at, created_by`;
const LINE_COLUMNS = `id, account, currency_code, amount_minor, units_per_usd::text AS units_per_usd, usd_minor,
  driver_id, client_id, trip_id, truck_id, load_id, category_id`;

async function withLines(db: Queryable, row: DocumentRow): Promise<PostedDocument> {
  const lines = await db.query<LineRow>(`SELECT ${LINE_COLUMNS} FROM entry_lines WHERE document_id = $1 ORDER BY id`, [row.id]);
  return {
    id: row.id,
    companyId: row.company_id,
    seq: row.seq,
    kind: row.kind,
    docDate: row.doc_date,
    valueDate: row.value_date,
    tripId: row.trip_id,
    truckId: row.truck_id,
    reversesDocumentId: row.reverses_document_id,
    replacedByDocumentId: row.replaced_by_document_id,
    hiddenAt: row.hidden_at,
    hiddenBy: row.hidden_by,
    createdAt: row.created_at,
    createdBy: row.created_by,
    lines: lines.rows.map((line) => ({
      id: line.id,
      account: line.account,
      currency: line.currency_code,
      amountMinor: BigInt(line.amount_minor),
      unitsPerUsd: line.units_per_usd,
      usdMinor: BigInt(line.usd_minor),
      driverId: line.driver_id,
      clientId: line.client_id,
      tripId: line.trip_id,
      truckId: line.truck_id,
      loadId: line.load_id,
      categoryId: line.category_id,
    })),
  };
}

/** A document of the company with its lines; null when the company has none by this id (another company's is none). */
export async function getDocument(db: Queryable, companyId: Id, id: string): Promise<PostedDocument | null> {
  if (!isUuid(id)) return null;
  const found = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return found.rows[0] ? withLines(db, found.rows[0]) : null;
}

/** The document by this id whatever company it is of: the id is taken for everybody once it is used. */
async function findAnywhere(db: Queryable, id: string): Promise<PostedDocument | null> {
  const found = await db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE id = $1`, [id]);
  return found.rows[0] ? withLines(db, found.rows[0]) : null;
}

/**
 * The versions of a document, oldest first: the ids of the chain a correction builds (each version replaced by the
 * next), found from any of its members. The reversals are not versions and are not in it. Empty when the company has
 * no document by this id.
 */
export async function documentVersions(db: Queryable, companyId: Id, id: string): Promise<string[]> {
  if (!isUuid(id)) return [];
  const chain = await db.query<{ id: string }>(
    `WITH RECURSIVE earlier AS (
       SELECT d.id, d.seq FROM documents d WHERE d.company_id = $1 AND d.id = $2
       UNION
       SELECT p.id, p.seq FROM earlier e JOIN documents p ON p.company_id = $1 AND p.replaced_by_document_id = e.id
     ), later AS (
       SELECT d.id, d.seq, d.replaced_by_document_id FROM documents d WHERE d.company_id = $1 AND d.id = $2
       UNION
       SELECT n.id, n.seq, n.replaced_by_document_id FROM later l JOIN documents n ON n.company_id = $1 AND n.id = l.replaced_by_document_id
     )
     SELECT id FROM (SELECT id, seq FROM earlier UNION SELECT id, seq FROM later) AS chain ORDER BY seq`,
    [companyId, id],
  );
  return chain.rows.map((row) => row.id);
}

// ---------------------------------------------------------------------------------------------------------------
// The same request again

/** A line as the database keeps it, for the comparison with one that was asked for. */
const sameDimensions = (stored: PostedLine, asked: AskedLine): boolean => DIMENSIONS.every((name) => stored[name] === asked.dimensions[name]);

function sameLine(stored: PostedLine, asked: AskedLine): boolean {
  if (stored.account !== asked.account || stored.currency !== asked.currency || !sameDimensions(stored, asked)) return false;
  if (asked.amount !== null && stored.amountMinor !== asked.amount) return false;
  if (asked.usd !== null && stored.usdMinor !== asked.usd) return false;
  if (asked.rate !== null && rateScaled(stored.unitsPerUsd) !== rateScaled(asked.rate)) return false;
  return true;
}

/**
 * Whether the document that is there is what is asked for again. What the caller said is compared: the kind, the
 * date, the value date, the trip and truck, and of every line the account, the currency, the dimensions, the amount,
 * and the rate and cents where they were given. What the journal worked out itself (the rate of the day, the cents)
 * is not: the same request sent again is the same request even if a rate was corrected in between. `orValueDate` is
 * a second value date that is as good as the one asked for (see the repeat of a correction).
 */
function matches(stored: PostedDocument, asked: Asked, options: { anyDate?: boolean; orValueDate?: string } = {}): boolean {
  if (stored.kind !== asked.kind || stored.tripId !== asked.tripId || stored.truckId !== asked.truckId) return false;
  if (!options.anyDate && stored.docDate !== asked.docDate) return false;
  if (stored.valueDate !== asked.valueDate && stored.valueDate !== options.orValueDate) return false;
  let lines = asked.lines;
  if (stored.lines.length === lines.length - 1) {
    // A balancing line in dollars with nothing left to balance was not written.
    lines = lines.filter((line) => !(line.balancing && line.currency === "USD"));
  }
  return stored.lines.length === lines.length && lines.every((line, index) => sameLine(stored.lines[index]!, line));
}

function again(stored: PostedDocument, companyId: Id, asked: Asked): PostResult {
  if (stored.companyId !== String(companyId) || !matches(stored, asked)) {
    throw new JournalError("id_conflict", `document ${asked.id} is there with another content`);
  }
  return { document: stored, created: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Writing

/** What the database refuses on its own, as the journal's refusals. Anything else is a fault and is thrown on. */
const CONSTRAINTS: Record<string, JournalErrorCode> = {
  documents_period_closed: "period_closed",
  documents_reverses_key: "already_hidden",
  documents_reversal_once: "already_hidden",
  documents_reversal_target: "not_reversible",
  documents_truck_fkey: "bad_dimensions",
  documents_trip_truck_check: "bad_dimensions",
  // A trip that is not the company's, or a truck that is not the trip's (migration 0007).
  documents_trip_fkey: "bad_dimensions",
  documents_trip_truck_fkey: "bad_dimensions",
  entry_lines_dimensions_check: "bad_dimensions",
  entry_lines_load_accrual_check: "bad_dimensions",
  entry_lines_trip_truck_check: "bad_dimensions",
  entry_lines_load_trip_check: "bad_dimensions",
  entry_lines_driver_fkey: "bad_dimensions",
  entry_lines_client_fkey: "bad_dimensions",
  entry_lines_truck_fkey: "bad_dimensions",
  entry_lines_category_fkey: "bad_dimensions",
  // A trip or a load that is not the company's; a truck that is not the trip's; a trip or a client that is not the load's.
  entry_lines_trip_fkey: "bad_dimensions",
  entry_lines_load_fkey: "bad_dimensions",
  entry_lines_trip_truck_fkey: "bad_dimensions",
  entry_lines_load_trip_fkey: "bad_dimensions",
  entry_lines_load_client_fkey: "bad_dimensions",
  entry_lines_currency_fkey: "bad_currency",
};

async function guarded<Result>(work: () => Promise<Result>): Promise<Result> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof JournalError) throw error;
    const constraint = (error as { constraint?: unknown }).constraint;
    const code = typeof constraint === "string" ? CONSTRAINTS[constraint] : undefined;
    if (code === undefined) throw error;
    throw new JournalError(code, (error as Error).message);
  }
}

/**
 * The day through which the company's periods are closed (null: none is), with the row of the settings locked FOR
 * SHARE until the transaction ends, as the trigger of `documents` locks it: a period that is being closed by another
 * transaction is waited for, and one cannot be closed under a document on its way in.
 */
export async function lockPeriod(client: pg.PoolClient, companyId: Id): Promise<string | null> {
  const settings = await client.query<{ closed_through: string | null }>(
    "SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1 FOR SHARE",
    [companyId],
  );
  if (settings.rowCount !== 1) throw new JournalError("not_found", `company ${companyId} has no settings`);
  return settings.rows[0]!.closed_through;
}

const isClosed = (day: string, closedThrough: string | null): boolean => closedThrough !== null && day <= closedThrough;

type ValuedLine = AskedLine & { amountMinor: bigint; unitsPerUsd: string; usdMinor: bigint };

/** The lines with their rates and cents: the reference rate of the value date where none was given, the remainder on the balancing line. */
async function value(client: pg.PoolClient, companyId: Id, asked: Asked): Promise<ValuedLine[]> {
  const codes = [...new Set(asked.lines.map((line) => line.currency))];
  const known = await client.query<{ code: string; minor_exponent: number }>(
    `SELECT cc.currency_code AS code, c.minor_exponent
       FROM company_currencies cc JOIN currencies c ON c.code = cc.currency_code
      WHERE cc.company_id = $1 AND cc.currency_code = ANY($2::text[])`,
    [companyId, codes],
  );
  const exponents = new Map(known.rows.map((row) => [row.code, row.minor_exponent]));
  const dayRates = new Map<string, string>();
  const rateOf = async (line: AskedLine): Promise<string> => {
    if (line.currency === "USD") return "1";
    if (line.rate !== null) return line.rate;
    let rate = dayRates.get(line.currency);
    if (rate === undefined) {
      try {
        rate = await rateOn(client, companyId, line.currency, asked.valueDate);
      } catch (error) {
        if (error instanceof NoRateError) throw new JournalError("no_rate", error.message);
        throw error;
      }
      dayRates.set(line.currency, rate);
    }
    return rate;
  };

  const valued: Array<ValuedLine | { pending: AskedLine; unitsPerUsd: string }> = [];
  let sum = 0n;
  for (const [index, line] of asked.lines.entries()) {
    const where = `line ${index + 1}`;
    const exponent = exponents.get(line.currency);
    if (exponent === undefined) throw new JournalError("bad_currency", `${where}: the company does not work with ${line.currency}`);
    const unitsPerUsd = await rateOf(line);
    if (line.balancing) {
      valued.push({ pending: line, unitsPerUsd });
      continue;
    }
    const amountMinor = line.amount!;
    let usdMinor: bigint;
    if (line.usd !== null) {
      usdMinor = line.usd;
      // The amount at the rate, within a cent; a line without an amount carries its cents alone.
      if (amountMinor !== 0n && !agrees(amountMinor, unitsPerUsd, usdMinor, exponent)) {
        throw new JournalError("bad_amount", `${where}: ${usdMinor} US cents are not ${amountMinor} ${line.currency} at ${unitsPerUsd}`);
      }
    } else {
      // A dollar is worth itself, whatever is said of its exponent.
      usdMinor = line.currency === "USD" ? amountMinor : usdMinorOf(amountMinor, unitsPerUsd, exponent);
      if (usdMinor === 0n) throw new JournalError("bad_amount", `${where}: ${amountMinor} minor units of ${line.currency} are worth less than half a cent`);
    }
    if (abs(usdMinor) > INT64_MAX) throw new JournalError("bad_amount", `${where}: the amount is too large`);
    sum += usdMinor;
    valued.push({ ...line, amountMinor, unitsPerUsd, usdMinor });
  }

  const lines: ValuedLine[] = [];
  for (const [index, item] of valued.entries()) {
    if (!("pending" in item)) {
      lines.push(item);
      continue;
    }
    const where = `line ${index + 1}`;
    const line = item.pending;
    const remainder = -sum;
    if (line.currency === "USD") {
      if (line.amount !== null && line.amount !== remainder) {
        throw new JournalError("unbalanced", `${where}: ${remainder} US cents remain, the line says ${line.amount}`);
      }
      // Nothing left to balance: there is no such line (a line of no cents cannot be).
      if (remainder !== 0n) lines.push({ ...line, amountMinor: remainder, unitsPerUsd: item.unitsPerUsd, usdMinor: remainder });
    } else {
      const amountMinor = line.amount!;
      if (remainder === 0n || (amountMinor !== 0n && !agrees(amountMinor, item.unitsPerUsd, remainder, exponents.get(line.currency)!))) {
        throw new JournalError("unbalanced", `${where}: ${remainder} US cents remain, which is not ${amountMinor} ${line.currency} at ${item.unitsPerUsd}`);
      }
      lines.push({ ...line, amountMinor, unitsPerUsd: item.unitsPerUsd, usdMinor: remainder });
    }
    sum += remainder;
  }
  if (sum !== 0n) throw new JournalError("unbalanced", `the lines sum to ${sum} US cents`);
  if (lines.length < 2) throw new JournalError("bad_document", "a document has at least two lines");
  return lines;
}

const MIRROR_SQL = `INSERT INTO outbox_messages (company_id, channel, event, document_id, next_try_at, created_at, created_by)
   SELECT $1, channel, 'created', $2, $3, $3, $4 FROM unnest($5::text[]) AS channel`;

export type PostResult = {
  document: PostedDocument;
  /** False: the document was there already, with the same content, and nothing was written. */
  created: boolean;
};

const DOCUMENT_SQL = `INSERT INTO documents (id, company_id, kind, doc_date, value_date, trip_id, truck_id, created_at, created_by)
   VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8, $9)`;
const DOCUMENT_NOTE_SQL = `INSERT INTO documents (id, company_id, kind, doc_date, value_date, trip_id, truck_id, created_at, created_by, note)
   VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8, $9, $10)`;

/** The unique sets of `documents` the id of a document stands in. */
const ID_CONSTRAINTS: readonly string[] = ["documents_pkey", "documents_company_id_key", "documents_kind_key"];

/** Writes what was asked for, once the id is known to be free and the date to be allowed. */
async function write(client: pg.PoolClient, acting: Acting, asked: Asked, mirror: boolean): Promise<PostResult> {
  const lines = await value(client, acting.companyId, asked);
  return guarded(async () => {
    const document = [asked.id, acting.companyId, asked.kind, asked.docDate, asked.valueDate, asked.tripId, asked.truckId, acting.at, acting.actor];
    // No index is named after ON CONFLICT: the id stands in three unique sets of the table (alone, with the company,
    // with the company and the kind), and two inserts of one id at the same moment may meet on any of them. Named,
    // only the first would be a quiet "nothing to do"; the others would be an error.
    // The column is named only when there is something to write into it.
    const sql = asked.note === null ? DOCUMENT_SQL : DOCUMENT_NOTE_SQL;
    if (asked.note !== null) document.push(asked.note);
    const inserted = await client.query(`${sql} ON CONFLICT DO NOTHING`, document);
    if (inserted.rowCount !== 1) {
      // The same id was posted by a request that ran beside this one and has now committed.
      const other = await findAnywhere(client, asked.id);
      if (other !== null) return again(other, acting.companyId, asked);
      // The id is free: the row met another unique set of the table (one live accrual of the salary per trip), which
      // ON CONFLICT kept quiet about as well. The same INSERT without it says which one; a savepoint keeps the
      // caller's transaction alive to be answered.
      await client.query("SAVEPOINT journal_document");
      try {
        await client.query(sql, document);
        // What stood in the way is gone (hidden by a request that ran beside this one): the document is written.
        await client.query("RELEASE SAVEPOINT journal_document");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT journal_document");
        const failure = error as { code?: string; constraint?: string };
        if (failure.code !== "23505" || failure.constraint === undefined) throw error;
        if (ID_CONSTRAINTS.includes(failure.constraint)) {
          const taken = await findAnywhere(client, asked.id);
          if (taken !== null) return again(taken, acting.companyId, asked);
          throw new JournalError("id_conflict", `document ${asked.id} could not be written`);
        }
        throw new JournalError("duplicate", `document ${asked.id} is a second one in ${failure.constraint}`, failure.constraint);
      }
    }
    await client.query(
      `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor,
                                driver_id, client_id, trip_id, truck_id, load_id, category_id)
       SELECT $1, $2, l.account, l.currency, l.amount, l.rate, l.usd, l.driver_id, l.client_id, l.trip_id, l.truck_id, l.load_id, l.category_id
         FROM unnest($3::text[], $4::text[], $5::bigint[], $6::numeric[], $7::bigint[],
                     $8::bigint[], $9::bigint[], $10::bigint[], $11::bigint[], $12::uuid[], $13::bigint[])
              WITH ORDINALITY AS l (account, currency, amount, rate, usd, driver_id, client_id, trip_id, truck_id, load_id, category_id, position)
        ORDER BY l.position`,
      [
        acting.companyId,
        asked.id,
        lines.map((line) => line.account),
        lines.map((line) => line.currency),
        lines.map((line) => line.amountMinor.toString()),
        lines.map((line) => line.unitsPerUsd),
        lines.map((line) => line.usdMinor.toString()),
        lines.map((line) => line.dimensions.driverId),
        lines.map((line) => line.dimensions.clientId),
        lines.map((line) => line.dimensions.tripId),
        lines.map((line) => line.dimensions.truckId),
        lines.map((line) => line.dimensions.loadId),
        lines.map((line) => line.dimensions.categoryId),
      ],
    );
    if (mirror) await client.query(MIRROR_SQL, [acting.companyId, asked.id, acting.at, acting.actor, [...MIRROR_CHANNELS]]);
    return { document: (await getDocument(client, acting.companyId, asked.id))!, created: true };
  });
}

/**
 * Posts a document: see the top of this file. Inside the caller's transaction; the database checks the balance when
 * that transaction commits.
 */
export async function postDocument(client: pg.PoolClient, input: DocumentInput): Promise<PostResult> {
  const asked = ask(input, input.kind);
  const existing = await findAnywhere(client, asked.id);
  if (existing !== null) return again(existing, input.companyId, asked);
  const closedThrough = await lockPeriod(client, input.companyId);
  if (asked.docDate > businessDay(input.at, input.timeZone)) throw new JournalError("future_date", `${asked.docDate} is after today`);
  if (isClosed(asked.docDate, closedThrough)) throw new JournalError("period_closed", `${asked.docDate} is in a period closed through ${closedThrough}`);
  const posted = await write(client, input, asked, input.mirror !== false);
  if (posted.created && input.tellOverdrawn !== false && !isQuiet(posted.document.kind)) await noteWalletChange(client, input, posted.document);
  return posted;
}

/**
 * The kinds that never tell the owners of an overdrawn wallet: a revaluation moves no money, and an opening balance
 * (its correction, its cancellation) is the books being entered, not money a driver spent.
 */
const isQuiet = (kind: DocumentKind): boolean => kind === "revaluation" || kind === "opening_balance";

export type ReverseInput = Acting & { documentId: string };
export type ReverseResult = { original: PostedDocument; reversal: PostedDocument };

/** The document to cancel, locked until the transaction ends, or the refusal of what cannot be cancelled. */
async function lockForReversal(client: pg.PoolClient, companyId: Id, documentId: string): Promise<PostedDocument> {
  if (typeof documentId !== "string" || !isUuid(documentId)) throw new JournalError("not_found", "the id is not a UUID");
  const found = await client.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, documentId]);
  if (!found.rows[0]) throw new JournalError("not_found", `no document ${documentId} in company ${companyId}`);
  const original = await withLines(client, found.rows[0]);
  if (original.kind === "reversal" || original.kind === "revaluation") throw new JournalError("not_reversible", `document ${documentId} is a ${original.kind}`);
  return original;
}

/** Writes the reversal of a document that is locked and not hidden. */
async function reverse(client: pg.PoolClient, acting: Acting, original: PostedDocument, closedThrough: string | null): Promise<ReverseResult> {
  let docDate = original.docDate;
  if (isClosed(docDate, closedThrough)) {
    // The figures of a closed period stay as they are: the correction lands in the current one.
    docDate = businessDay(acting.at, acting.timeZone);
    if (isClosed(docDate, closedThrough)) throw new JournalError("period_closed", `today, ${docDate}, is in a period closed through ${closedThrough}`);
  }
  const id = randomUUID();
  return guarded(async () => {
    await client.query(
      `INSERT INTO documents (id, company_id, kind, doc_date, value_date, trip_id, truck_id, reverses_document_id, created_at, created_by)
       VALUES ($1, $2, 'reversal', $3::date, $4::date, $5, $6, $7, $8, $9)`,
      // The value date of the original, with its rates: the two are one valuation.
      [id, acting.companyId, docDate, original.valueDate, original.tripId, original.truckId, original.id, acting.at, acting.actor],
    );
    // The lines of the original with the signs turned: the same rates, so it is cancelled to the cent.
    await client.query(
      `INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor,
                                driver_id, client_id, trip_id, truck_id, load_id, category_id)
       SELECT company_id, $2, account, currency_code, -amount_minor, units_per_usd, -usd_minor,
              driver_id, client_id, trip_id, truck_id, load_id, category_id
         FROM entry_lines
        WHERE company_id = $1 AND document_id = $3
        ORDER BY id`,
      [acting.companyId, id, original.id],
    );
    // To every channel that was told of the document, and to no other.
    await client.query(
      `INSERT INTO outbox_messages (company_id, channel, event, document_id, next_try_at, created_at, created_by)
       SELECT company_id, channel, 'hidden', document_id, $3, $3, $4
         FROM outbox_messages
        WHERE company_id = $1 AND document_id = $2 AND event = 'created'
        ORDER BY id`,
      [acting.companyId, original.id, acting.at, acting.actor],
    );
    return {
      original: (await getDocument(client, acting.companyId, original.id))!,
      reversal: (await getDocument(client, acting.companyId, id))!,
    };
  });
}

/** Cancels a document: see the top of this file. */
export async function reverseDocument(client: pg.PoolClient, input: ReverseInput): Promise<ReverseResult> {
  const closedThrough = await lockPeriod(client, input.companyId);
  const original = await lockForReversal(client, input.companyId, input.documentId);
  if (original.hiddenAt !== null) throw new JournalError("already_hidden", `document ${original.id} is reversed already`);
  const reversed = await reverse(client, input, original, closedThrough);
  // The reversal carries the lines of the original with the signs turned: a confirmation taken back takes money out of a wallet.
  if (!isQuiet(original.kind)) await noteWalletChange(client, input, reversed.reversal);
  return reversed;
}

export type ReplaceInput = Acting & {
  /** The document to correct. */
  documentId: string;
  /** The corrected one. Its kind is that of the old document unless said; its value date is not the caller's to say. */
  document: Omit<DocumentContent, "kind" | "valueDate"> & { kind?: DocumentContent["kind"] };
};
export type ReplaceResult = ReverseResult & PostResult;

/** The days of a corrected document: see `correctionDays`. */
export type CorrectionDays = {
  /** The day the corrected document is dated: the day asked for, or today when the document corrected is of a closed period. */
  docDate: string;
  /** The day whose reference rates value it. */
  valueDate: string;
  /** The document corrected is of a closed period: its correction lands on today, whatever day is asked for. */
  fromClosedPeriod: boolean;
};

/**
 * The day of the rates of a correction. It keeps that of the document it corrects while the operation stays on its
 * day, and always when that day is in a closed period (the new document is then dated today, and what the correction
 * left as it was must be worth what it was). Moved to another day of an open period, the operation is valued at that
 * day. So a chain of corrections, however long, is valued at the day the operation happened.
 */
function daysOfCorrection(original: { docDate: string; valueDate: string }, docDate: string, closedThrough: string | null, today: string): CorrectionDays & { moved: boolean } {
  const fromClosedPeriod = isClosed(original.docDate, closedThrough);
  const moved = docDate !== original.docDate;
  return { docDate: fromClosedPeriod ? today : docDate, valueDate: fromClosedPeriod || !moved ? original.valueDate : docDate, fromClosedPeriod, moved };
}

/**
 * The days `replaceDocument` would give a correction of `documentId` asked for the day `docDate`: see the top of this
 * file. Reads, and holds the period as every write of the journal does (FOR SHARE), so the answer is the one the
 * correction that follows in the same transaction goes by. `not_found` when the company has no such document.
 */
export async function correctionDays(client: pg.PoolClient, input: Acting & { documentId: string; docDate: string }): Promise<CorrectionDays> {
  const closedThrough = await lockPeriod(client, input.companyId);
  const original = await getDocument(client, input.companyId, input.documentId);
  if (original === null) throw new JournalError("not_found", `no document ${input.documentId} in company ${input.companyId}`);
  const { docDate, valueDate, fromClosedPeriod } = daysOfCorrection(original, input.docDate, closedThrough, businessDay(input.at, input.timeZone));
  return { docDate, valueDate, fromClosedPeriod };
}

/** Corrects a document: see the top of this file. */
export async function replaceDocument(client: pg.PoolClient, input: ReplaceInput): Promise<ReplaceResult> {
  const closedThrough = await lockPeriod(client, input.companyId);
  const original = await lockForReversal(client, input.companyId, input.documentId);
  const asked = ask({ ...input.document, valueDate: undefined }, input.document.kind ?? original.kind);
  if (asked.id === original.id) throw new JournalError("id_conflict", "a document is not replaced by itself");
  const today = businessDay(input.at, input.timeZone);
  // The day of the rates: the rule of `daysOfCorrection`.
  const { fromClosedPeriod, moved, valueDate } = daysOfCorrection(original, asked.docDate, closedThrough, today);
  asked.valueDate = valueDate;

  if (original.hiddenAt !== null) {
    // Asked a second time (the answer to the first was lost): what the first time wrote is the answer. The period
    // may have been closed since: the first time then went by the rule of an open period, for the value date as for the date.
    const replacement = original.replacedByDocumentId === asked.id ? await getDocument(client, input.companyId, asked.id) : null;
    if (replacement === null) throw new JournalError("already_hidden", `document ${original.id} is reversed already`);
    if (!matches(replacement, asked, { anyDate: fromClosedPeriod, orValueDate: fromClosedPeriod && moved ? asked.docDate : undefined })) {
      throw new JournalError("id_conflict", `document ${asked.id} is there with another content`);
    }
    const reversal = await client.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND reverses_document_id = $2", [input.companyId, original.id]);
    return { original, reversal: (await getDocument(client, input.companyId, reversal.rows[0]!.id))!, document: replacement, created: false };
  }

  // A replacement is a new document: an id that is taken is taken by something else.
  if ((await findAnywhere(client, asked.id)) !== null) throw new JournalError("id_conflict", `document ${asked.id} is there already`);
  if (fromClosedPeriod) asked.docDate = today;
  if (asked.docDate > today) throw new JournalError("future_date", `${asked.docDate} is after today`);
  if (isClosed(asked.docDate, closedThrough)) throw new JournalError("period_closed", `${asked.docDate} is in a period closed through ${closedThrough}`);

  const { reversal } = await reverse(client, input, original, closedThrough);
  const posted = await write(client, input, asked, input.document.mirror !== false);
  if (!posted.created) throw new JournalError("id_conflict", `document ${asked.id} is there already`);
  await guarded(() => client.query("UPDATE documents SET replaced_by_document_id = $3 WHERE company_id = $1 AND id = $2", [input.companyId, original.id, asked.id]));
  // One step for the wallets: the new version against the one it replaced.
  if (!isQuiet(original.kind)) await noteWalletChange(client, input, posted.document, original);
  return { original: (await getDocument(client, input.companyId, original.id))!, reversal, document: posted.document, created: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Balances

/** The sum of the lines of one currency: the amount in its minor units and the value in US cents, both signed. */
export type Totals = { currency: string; amountMinor: bigint; usdMinor: bigint };

/**
 * Which lines to sum. A dimension that is given narrows the sum to the lines that name that row; given as null, to
 * the lines that name none; left out, it is not looked at. `from` and `through` are days of the documents, inclusive.
 */
export type TotalsFilter = Dimensions & {
  account: Account | readonly Account[];
  currency?: string;
  from?: string;
  through?: string;
};

const DIMENSION_COLUMNS: Record<Dimension, string> = {
  driverId: "driver_id",
  clientId: "client_id",
  tripId: "trip_id",
  truckId: "truck_id",
  loadId: "load_id",
  categoryId: "category_id",
};

/**
 * The sums of the journal over the lines the filter picks, one per currency, in the order of the codes. Every
 * figure of docs/data-model.md, "Откуда берутся цифры", is one of these: the cash desk is {account: "cash"}, a
 * driver's wallet {account: "driver_wallet", driverId}, the profit of a trip minus the cents of {account: ["income",
 * "expense", "fx_difference"], tripId}. No filter on hidden documents is needed, or wanted: a hidden document and its
 * reversal sum to zero.
 */
export async function accountTotals(db: Queryable, companyId: Id, filter: TotalsFilter): Promise<Totals[]> {
  const { from, where, params } = linesOf(companyId, filter);
  const result = await db.query<{ currency: string; amount_minor: string; usd_minor: string }>(
    `SELECT l.currency_code AS currency, sum(l.amount_minor)::text AS amount_minor, sum(l.usd_minor)::text AS usd_minor
       FROM ${from}
      WHERE ${where}
      GROUP BY l.currency_code
      ORDER BY l.currency_code`,
    params,
  );
  return result.rows.map((row) => ({ currency: row.currency, amountMinor: BigInt(row.amount_minor), usdMinor: BigInt(row.usd_minor) }));
}

/** The lines a filter picks, as the FROM and the WHERE of a query over `entry_lines l`, with its parameters. */
function linesOf(companyId: Id, filter: TotalsFilter): { from: string; where: string; params: unknown[] } {
  const params: unknown[] = [companyId, typeof filter.account === "string" ? [filter.account] : [...filter.account]];
  const where = ["l.company_id = $1", "l.account = ANY($2::text[])"];
  const bind = (value: unknown): string => `$${params.push(value)}`;
  if (filter.currency !== undefined) where.push(`l.currency_code = ${bind(filter.currency)}`);
  for (const name of DIMENSIONS) {
    const wanted = filter[name];
    if (wanted === undefined) continue;
    where.push(wanted === null ? `l.${DIMENSION_COLUMNS[name]} IS NULL` : `l.${DIMENSION_COLUMNS[name]} = ${bind(String(wanted))}`);
  }
  const dated = filter.from !== undefined || filter.through !== undefined;
  if (filter.from !== undefined) where.push(`d.doc_date >= ${bind(filter.from)}::date`);
  if (filter.through !== undefined) where.push(`d.doc_date <= ${bind(filter.through)}::date`);
  return { from: `entry_lines l${dated ? " JOIN documents d ON d.id = l.document_id" : ""}`, where: where.join(" AND "), params };
}

/** The dimension the sums are split by. */
export type TotalsGroup = "driver" | "client" | "trip" | "truck" | "load" | "category";

const GROUP_COLUMNS: Record<TotalsGroup, string> = {
  driver: "driver_id",
  client: "client_id",
  trip: "trip_id",
  truck: "truck_id",
  load: "load_id",
  category: "category_id",
};

/** The sum of the lines of one currency that name one row of the dimension; `key` null: the lines that name none. */
export type GroupedTotals = Totals & { key: string | null };

/**
 * The sums of `accountTotals`, split by one dimension: one row per row of the dimension and currency, in the order
 * of the ids and then of the codes (the lines that name no row of the dimension come last, under `key` null). All
 * the wallets are {account: "driver_wallet", groupBy: "driver"}, all the debts of the clients {account:
 * "client_receivable", groupBy: "client"}, the balances a revaluation works from the same with `through`. The rest
 * of the filter narrows the lines as it does in `accountTotals`. A row whose lines sum to zero is still a row: the
 * dimension has moved, and a revaluation looks at a balance of no amount that still carries cents.
 */
export async function accountTotalsBy(db: Queryable, companyId: Id, filter: TotalsFilter & { groupBy: TotalsGroup }): Promise<GroupedTotals[]> {
  const column = GROUP_COLUMNS[filter.groupBy];
  if (column === undefined) throw new JournalError("bad_dimensions", `"${String(filter.groupBy)}" is not a dimension to group by`);
  const { from, where, params } = linesOf(companyId, filter);
  const result = await db.query<{ key: string | null; currency: string; amount_minor: string; usd_minor: string }>(
    `SELECT l.${column}::text AS key, l.currency_code AS currency, sum(l.amount_minor)::text AS amount_minor, sum(l.usd_minor)::text AS usd_minor
       FROM ${from}
      WHERE ${where}
      GROUP BY l.${column}, l.currency_code
      ORDER BY l.${column} NULLS LAST, l.currency_code`,
    params,
  );
  return result.rows.map((row) => ({ key: row.key, currency: row.currency, amountMinor: BigInt(row.amount_minor), usdMinor: BigInt(row.usd_minor) }));
}

/**
 * The cash desk: for every currency that ever moved through it, what is in it (the sum of the amounts) and what that
 * is carried at in US cents (the sum of the cents, not the amount at today's rate: the two meet at a revaluation).
 */
export const cashBalances = (db: Queryable, companyId: Id): Promise<Totals[]> => accountTotals(db, companyId, { account: "cash" });

/**
 * The figures of a trip, in US cents, all from the journal (docs/data-model.md, "Откуда берутся цифры"). `income` is
 * what its loads accrued; `expenses` what was spent on it, the driver's salary apart; `salary` the salary accrued for
 * it (the expense lines of the system category "salary"); `fx` what the driver's exchanges lost against the reference
 * rate (a gain is below zero). `profit` is income minus the other three: minus the sum of every line of the accounts
 * income, expense and fx_difference that names the trip.
 */
export type TripTotals = { incomeUsdMinor: bigint; expensesUsdMinor: bigint; salaryUsdMinor: bigint; fxUsdMinor: bigint; profitUsdMinor: bigint };

/**
 * The figures of the trips named, by the id of the trip (as text). A trip nothing was posted against yet has zeros.
 * No filter on hidden documents: a hidden document and its reversal sum to zero in every dimension.
 */
export async function tripTotals(db: Queryable, companyId: Id, tripIds: readonly Id[]): Promise<Map<string, TripTotals>> {
  const totals = new Map<string, TripTotals>(
    tripIds.map((id) => [String(id), { incomeUsdMinor: 0n, expensesUsdMinor: 0n, salaryUsdMinor: 0n, fxUsdMinor: 0n, profitUsdMinor: 0n }]),
  );
  if (totals.size === 0) return totals;
  const result = await db.query<{ trip_id: string; income: string; expenses: string; salary: string; fx: string }>(
    `SELECT l.trip_id,
            COALESCE(-sum(l.usd_minor) FILTER (WHERE l.account = 'income'), 0)::text AS income,
            COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND c.system_code IS DISTINCT FROM 'salary'), 0)::text AS expenses,
            COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND c.system_code = 'salary'), 0)::text AS salary,
            COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'fx_difference'), 0)::text AS fx
       FROM entry_lines l
       LEFT JOIN expense_categories c ON c.company_id = l.company_id AND c.id = l.category_id
      WHERE l.company_id = $1 AND l.trip_id = ANY($2::bigint[]) AND l.account IN ('income', 'expense', 'fx_difference')
      GROUP BY l.trip_id`,
    [companyId, [...totals.keys()]],
  );
  for (const row of result.rows) {
    const [income, expenses, salary, fx] = [BigInt(row.income), BigInt(row.expenses), BigInt(row.salary), BigInt(row.fx)];
    totals.set(row.trip_id, { incomeUsdMinor: income, expensesUsdMinor: expenses, salaryUsdMinor: salary, fxUsdMinor: fx, profitUsdMinor: income - expenses - salary - fx });
  }
  return totals;
}
