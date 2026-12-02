import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { businessDay, isDay } from "./days.js";
import { withTransaction } from "./db.js";
import { DAY, UUID, conflict, journalRefusal } from "./forms.js";
import { JournalError, getDocument, postDocument, usdMinorOf, type Acting, type Id, type LineInput } from "./journal.js";
import { BankError, NoRateError, fetchBankRates, rateOn, type BankRates, type FetchLike } from "./rates.js";
import { Refusal } from "./reference.js";

/**
 * The end of a month (docs/spec.md, sections 5 and 10; docs/data-model.md, sections 5.4 and 6).
 *
 * WHAT A RUN DOES. On the last day of a month, D, every balance that is kept in a currency other than the dollar is
 * brought to what it is worth at the reference rate of D: the cash desk by currency, the wallet of every driver by
 * currency, the debt of every client by currency. The arithmetic is the one of `revalueWallet` (closing.ts) and of
 * `revalue` (payments.ts): the balance through D (the lines of the documents dated D or earlier) at the rate is the
 * target, the line carries the target minus what the journal carries the balance at, and a balance of no amount that
 * still carries cents is brought to nothing. All of it is ONE document of kind "revaluation" dated D, balanced by
 * the exchange difference of the company; its id is made of the company and the day (`monthEndDocumentId`), so a run
 * can never write it twice. In the same transaction `company_settings.closed_through` becomes D. A month in which
 * nothing differs has no document and is closed all the same.
 *
 * THE RATE is the rate of D itself, not of an earlier day: a month is not closed at a stale rate. When a currency
 * that has a balance has no rate of D, the bank is asked for the rates of D (it answers for past days too) and what
 * it gives is stored for the currencies that lack one, never over a rate that is there. Still none: nothing is
 * written, the month stays open, and the next turn tries again. A balance of no amount needs no rate of D. An
 * installation that is told not to go to the bank (RATES_AUTO_REFRESH=0: it may have no way out to it) does not go
 * there for a month-end either, by itself or by the admin's hand: the month waits for the rate the admin types.
 *
 * WHEN. The month that is next is the one after `closed_through`, or, while nothing was ever closed, the month of
 * the earliest document of the company that stands (a company with no documents has nothing to close; a document
 * that was cancelled and its reversal do not count: an opening balance typed with a wrong year and taken back must
 * not make a month of ten years ago the next one for ever). A day belongs to its
 * month until it is over: the drivers date their forms "today", and a period closed in the afternoon would refuse
 * what they do in the evening. And what belongs to a month is not all entered by its last midnight: a driver types
 * the expenses of the road days later, the office enters the payment of the 30th on the 2nd, and a closed month
 * never opens again. So the run that goes by itself (`createMonthEnd().tick`, the timer of the server) closes D on
 * the first turn after N WHOLE DAYS have passed since D in the time zone of the installation (the days of grace:
 * MONTH_CLOSE_GRACE_DAYS, 5 unless said, 0 to 27; `autoCloseDay`): on the day D + N + 1 or later, dated D, at the
 * rate of D, which is the late run described below ("NOTHING IS COUNTED TWICE"). Until then the month is open as it
 * was on its last day: a document dated in it is taken like any other. A server that was down then does it at its
 * next start, the same way; several months that were missed are closed one after another, oldest first, each in a
 * transaction of its own and each only once its own days of grace have passed. The admin may close D by hand from
 * the morning of D on (POST /api/month-end/run), days of grace or not.
 *
 * Two things the automatic run leaves to the admin. A month that had ended before the first document of the company
 * was ever written: those are books that are being entered after the fact (the opening balances of a launch day in
 * the past), and closing the month ten minutes after the first of them would refuse the rest. And a month that had
 * ended before the server of this company learned to close months at all (`company_settings.auto_close_since`, set
 * for the companies that were there when migration 0014 was applied): the first start after that update would
 * otherwise close, twenty seconds in and for ever, every month the company has lived through, before anyone could
 * enter the opening balances that came with the same update or look at what the closing would write.
 *
 * NOTHING IS COUNTED TWICE. A run that comes late may find a revaluation of a wallet or of a debt dated after D (a
 * trip was confirmed, a client paid): that one was counted from a balance the month-end line now changes. As
 * `revalueAfter` (payments.ts) does for a payment dated before a revaluation, the balance is revalued once more on
 * the day of the latest such revaluation, from the balance as it now is (one document per such day, its id made of
 * the company and both days). The locks: the drivers and the clients of the company (FOR NO KEY UPDATE, in that
 * order, as the forms take them), then the row of the settings FOR UPDATE, which every document on its way in waits
 * for. A deadlock with a form that took its rows another way round is tried again.
 *
 * A WRONG RATE. A revaluation is never reversed, and `closed_through` only moves forward, so nothing can be dated D
 * once D is closed. While the month after D is still running the admin may revalue D again (POST
 * /api/month-end/repeat) after correcting the rate of D: a "revaluation" dated today, valued on D (`value_date`), that
 * brings every balance of D to the corrected rate: the balance as it was valued through D (the lines dated D or
 * earlier, and the earlier repeats) against the amount of D at the rate D has now. A balance that an ordinary
 * revaluation has touched after D is left alone: that one counted from the whole balance and has absorbed the error
 * already. The figures of the closed month do not move; the correction is a document of the current month. Once the
 * month after D has ended, its own month-end run is what corrects (it counts from the balance, too).
 */

const NAMESPACE = "3d2a1f6c-8b47-5e0d-9c3a-51f0e2a7b6d4";

function uuidV5(name: string): string {
  const bytes = createHash("sha1").update(Buffer.from(NAMESPACE.replaceAll("-", ""), "hex")).update(name).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The id of the revaluation that closes the month ending on `day` for a company: the same for every run. */
export const monthEndDocumentId = (companyId: Id, day: string): string => uuidV5(`${companyId}:${day}`);
/** The id of the revaluation on `laterDay` that follows a month-end revaluation of `day` written after it. */
const followUpDocumentId = (companyId: Id, day: string, laterDay: string): string => uuidV5(`${companyId}:${day}:after:${laterDay}`);

/** The last day of the month a day is in. */
export function lastDayOfMonth(day: string): string {
  const [year, month] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month!, 0)).toISOString().slice(0, 10);
}

/** The day after a day. */
export function dayAfter(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! + 1)).toISOString().slice(0, 10);
}

/**
 * The first day the run that goes by itself closes the month ending on `day`: the day after `graceDays` whole days
 * have passed since `day` (with no days of grace, the day after `day`).
 */
export function autoCloseDay(day: string, graceDays: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! + graceDays + 1)).toISOString().slice(0, 10);
}

type Queryable = pg.Pool | pg.PoolClient;

export type BalanceKind = "cash" | "wallet" | "debt";
const KIND_OF: Record<string, BalanceKind> = { cash: "cash", driver_wallet: "wallet", client_receivable: "debt" };
const ACCOUNT_OF = { cash: "cash", wallet: "driver_wallet", debt: "client_receivable" } as const;

/** A balance a month-end run looks at: the cash desk, a wallet (`partyId` is the driver) or a debt (the client), in one currency. */
type Balance = { kind: BalanceKind; partyId: string | null; currency: string; amountMinor: bigint; usdMinor: bigint };
/** The same with what it should be carried at: null where the rate is missing. */
type Revalued = Balance & { unitsPerUsd: string | null; targetUsdMinor: bigint | null; differenceUsdMinor: bigint | null };

const keyOf = (balance: Pick<Balance, "kind" | "partyId" | "currency">): string => `${balance.kind}:${balance.partyId ?? ""}:${balance.currency}`;

/**
 * Every balance of the company in a currency other than the dollar, by the documents dated `day` or earlier: the
 * desk first, then the wallets by driver, then the debts by client. A balance whose lines sum to nothing is still a
 * row. `valued`: with the repeats of the revaluation of `day` (revaluations valued on `day` or earlier and dated
 * later), which is the balance as it is valued through `day`.
 */
async function balancesThrough(db: Queryable, companyId: Id, day: string, valued = false): Promise<Balance[]> {
  const result = await db.query<{ account: string; party_id: string | null; currency: string; amount_minor: string; usd_minor: string }>(
    `SELECT account, party::text AS party_id, currency, amount_minor, usd_minor
       FROM (SELECT l.account, CASE l.account WHEN 'driver_wallet' THEN l.driver_id WHEN 'client_receivable' THEN l.client_id END AS party,
                    l.currency_code AS currency, sum(l.amount_minor)::text AS amount_minor, sum(l.usd_minor)::text AS usd_minor
               FROM entry_lines l
               JOIN documents d ON d.id = l.document_id
              WHERE l.company_id = $1 AND l.account IN ('cash', 'driver_wallet', 'client_receivable') AND l.currency_code <> 'USD'
                AND (d.doc_date <= $2::date OR ($3 AND d.kind = 'revaluation' AND d.value_date <= $2::date))
              GROUP BY 1, 2, 3) b
      ORDER BY array_position(ARRAY['cash', 'driver_wallet', 'client_receivable'], account), party NULLS FIRST, currency`,
    [companyId, day, valued],
  );
  return result.rows.map((row) => ({ kind: KIND_OF[row.account]!, partyId: row.party_id, currency: row.currency, amountMinor: BigInt(row.amount_minor), usdMinor: BigInt(row.usd_minor) }));
}

/** The reference rates a company has of a day itself, by currency. */
async function ratesOfDay(db: Queryable, companyId: Id, day: string): Promise<Map<string, string>> {
  const rates = await db.query<{ currency_code: string; units_per_usd: string }>("SELECT currency_code, units_per_usd::text AS units_per_usd FROM rates WHERE company_id = $1 AND day = $2::date", [companyId, day]);
  return new Map(rates.rows.map((row) => [row.currency_code, row.units_per_usd]));
}

async function rateOrNull(db: Queryable, companyId: Id, currency: string, day: string): Promise<string | null> {
  try {
    return await rateOn(db, companyId, currency, day);
  } catch (error) {
    if (error instanceof NoRateError) return null;
    throw error;
  }
}

/**
 * The balances with what each should be carried at on `day`. `exact`: at the rate of `day` itself (a month is closed
 * at no other); without it, at the rate in force on `day` (the rate of the day or of the nearest earlier one: what a
 * preview of a month that is still running goes by). A balance of no amount is worth nothing at any rate. `missing`
 * are the currencies that have an amount and no rate.
 */
async function revalue(db: Queryable, companyId: Id, balances: readonly Balance[], day: string, exact: boolean): Promise<{ balances: Revalued[]; missing: string[] }> {
  const currencies = [...new Set(balances.map((balance) => balance.currency))];
  const known = await db.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies WHERE code = ANY($1::text[])", [currencies]);
  const exponents = new Map(known.rows.map((row) => [row.code, row.minor_exponent]));
  const ofDay = await ratesOfDay(db, companyId, day);
  const rates = new Map<string, string | null>();
  for (const currency of currencies) rates.set(currency, ofDay.get(currency) ?? (exact ? null : await rateOrNull(db, companyId, currency, day)));
  const missing = new Set<string>();
  const revalued = balances.map((balance): Revalued => {
    const unitsPerUsd = rates.get(balance.currency) ?? null;
    if (balance.amountMinor === 0n) return { ...balance, unitsPerUsd, targetUsdMinor: 0n, differenceUsdMinor: -balance.usdMinor };
    if (unitsPerUsd === null) {
      missing.add(balance.currency);
      return { ...balance, unitsPerUsd, targetUsdMinor: null, differenceUsdMinor: null };
    }
    const target = usdMinorOf(balance.amountMinor, unitsPerUsd, exponents.get(balance.currency) ?? 2);
    return { ...balance, unitsPerUsd, targetUsdMinor: target, differenceUsdMinor: target - balance.usdMinor };
  });
  return { balances: revalued, missing: [...missing].sort() };
}

/** The lines of a revaluation: one per balance that differs, with no amount, and the exchange difference of the company for the rest. */
function linesOf(balances: readonly Revalued[]): LineInput[] {
  const lines: LineInput[] = [];
  for (const balance of balances) {
    if (balance.differenceUsdMinor === null || balance.differenceUsdMinor === 0n) continue;
    lines.push({
      account: ACCOUNT_OF[balance.kind],
      currency: balance.currency,
      amountMinor: 0n,
      usdMinor: balance.differenceUsdMinor,
      // The rate of the day, which the line says beside its cents; a balance brought to nothing with no rate of the
      // day takes the one in force (the journal puts it there).
      ...(balance.unitsPerUsd === null ? {} : { unitsPerUsd: balance.unitsPerUsd }),
      ...(balance.kind === "wallet" ? { driverId: balance.partyId } : balance.kind === "debt" ? { clientId: balance.partyId } : {}),
    });
  }
  return lines.length === 0 ? [] : [...lines, { account: "fx_difference", currency: "USD", balancing: true }];
}

/** Where the periods of a company stand. */
type Period = {
  closedThrough: string | null;
  /** The last day of the month that is closed next; null while the company has no documents and nothing closed. */
  day: string | null;
  /** The business day the first document of the company was written on; null while it has none. */
  firstWrittenDay: string | null;
  /** The business day the server began to close the months of this company by itself; null: from the start. */
  autoSinceDay: string | null;
};

/** Whether the run that goes by itself leaves the month ending on `day` to the admin: see "WHEN" at the top of this file. */
function leftToAdmin(period: Period, day: string): boolean {
  return period.firstWrittenDay === null || period.firstWrittenDay > day || (period.autoSinceDay !== null && period.autoSinceDay > day);
}

async function periodOf(db: Queryable, companyId: Id, timeZone: string, lock = false): Promise<Period> {
  const settings = await db.query<{ closed_through: string | null; auto_close_since: Date | null }>(
    `SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through, auto_close_since FROM company_settings WHERE company_id = $1${lock ? " FOR UPDATE" : ""}`,
    [companyId],
  );
  if (!settings.rows[0]) throw new Refusal(404, "not_found");
  // The documents that stand. One that was cancelled and its reversal are dated the same day while nothing is closed
  // (and this is only read while nothing is closed), so leaving both out changes no balance of any day.
  const first = await db.query<{ first_day: string | null; first_written: Date | null }>(
    "SELECT to_char(min(doc_date), 'YYYY-MM-DD') AS first_day, min(created_at) AS first_written FROM documents WHERE company_id = $1 AND hidden_at IS NULL AND kind <> 'reversal'",
    [companyId],
  );
  const closedThrough = settings.rows[0].closed_through;
  const firstDay = first.rows[0]?.first_day ?? null;
  const day = closedThrough !== null ? lastDayOfMonth(dayAfter(closedThrough)) : firstDay !== null ? lastDayOfMonth(firstDay) : null;
  const firstWritten = first.rows[0]?.first_written ?? null;
  const autoSince = settings.rows[0].auto_close_since;
  return { closedThrough, day, firstWrittenDay: firstWritten === null ? null : businessDay(firstWritten, timeZone), autoSinceDay: autoSince === null ? null : businessDay(autoSince, timeZone) };
}

/** Holds every wallet and every debt of the company still: see "NOTHING IS COUNTED TWICE" at the top of this file. */
async function lockBalances(client: pg.PoolClient, companyId: Id): Promise<void> {
  await client.query("SELECT 1 FROM drivers WHERE company_id = $1 ORDER BY id FOR NO KEY UPDATE", [companyId]);
  await client.query("SELECT 1 FROM clients WHERE company_id = $1 ORDER BY id FOR NO KEY UPDATE", [companyId]);
}

const DEADLOCK = "40P01";

/** A transaction that is run again when PostgreSQL gave it up to end a deadlock. */
async function retried<Result>(pool: pg.Pool, actor: Id | null, work: (client: pg.PoolClient) => Promise<Result>): Promise<Result> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTransaction(pool, actor, work);
    } catch (error) {
      if ((error as { code?: string }).code !== DEADLOCK || attempt >= 5) throw error;
    }
  }
}

/** What a run did. */
export type RunOutcome =
  /** The month ending on `day` is closed now; `documentId` is its revaluation, null when nothing differed. */
  | { status: "closed"; day: string; documentId: string | null }
  /** Nothing to do: no documents yet, or (`day`) the month is still running. */
  | { status: "not_due"; day: string | null }
  /** A currency that has a balance has no rate of `day`: nothing was written. */
  | { status: "no_rate"; day: string; currencies: string[] }
  /** The month had ended before the books of the company were first written, or before the server began to close its months: it waits for the admin. */
  | { status: "waits_for_admin"; day: string }
  /** The month has ended and its days of grace have not: the run that goes by itself closes it from `autoFrom` on. */
  | { status: "in_grace"; day: string; autoFrom: string };

export type RunOptions = {
  now: Date;
  timeZone: string;
  /** The admin who runs it by hand; null: the run that goes by itself. */
  actor: Id | null;
  fetchImpl: FetchLike;
  /** `false`: the bank is never asked for a rate that is missing (RATES_AUTO_REFRESH=0): the month waits for the admin's rate. */
  askBank?: boolean;
  /** The days of grace of the run that goes by itself (none unless said); a run by hand does not wait for them. */
  graceDays?: number;
  /** The day the admin was shown: a run by hand closes that month or none (409 `stale`). */
  expectDay?: string;
  /** The bank's rates of days already asked for in this turn, so several companies cost one request. */
  bank?: Map<string, BankRates | null>;
};

/** Stores the bank's rates of `day` for the currencies named, never over a rate that is there. */
async function storeMissingRates(pool: pg.Pool, companyId: Id, day: string, currencies: readonly string[], options: RunOptions): Promise<void> {
  const cache = options.bank ?? new Map<string, BankRates | null>();
  if (!cache.has(day)) {
    try {
      cache.set(day, await fetchBankRates(day, options.fetchImpl));
    } catch (error) {
      if (!(error instanceof BankError)) throw error;
      cache.set(day, null);
    }
  }
  const bank = cache.get(day);
  if (!bank) return;
  const given = currencies.filter((currency) => bank.unitsPerUsd.has(currency));
  if (given.length === 0) return;
  await withTransaction(pool, options.actor, (client) =>
    client.query(
      `INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, created_at, created_by, updated_at, updated_by)
       SELECT $1, given.code, $2::date, given.rate::numeric, 'cbu', $5, $6, $5, $6
         FROM unnest($3::text[], $4::text[]) AS given (code, rate)
         JOIN company_currencies cc ON cc.company_id = $1 AND cc.currency_code = given.code
        ORDER BY given.code
       ON CONFLICT (company_id, currency_code, day) DO NOTHING`,
      [companyId, day, given, given.map((currency) => bank.unitsPerUsd.get(currency)!), options.now, options.actor],
    ),
  );
}

/**
 * Closes the month that is next for a company, if it is time: see the top of this file. Never throws for what a
 * later turn can mend (a rate that is not there yet); a run by hand that names another month than the next one is
 * refused with 409 `stale`, unless that month is closed already (then that is the answer).
 */
export async function closeMonth(pool: pg.Pool, companyId: Id, options: RunOptions): Promise<RunOutcome> {
  const today = businessDay(options.now, options.timeZone);
  const automatic = options.actor === null;
  const seen = await periodOf(pool, companyId, options.timeZone);
  if (options.expectDay !== undefined && options.expectDay !== seen.day) {
    // The month the admin names is closed already (a second click, a second window): that is what he asked for.
    if (seen.closedThrough !== null && options.expectDay <= seen.closedThrough) return { status: "closed", day: options.expectDay, documentId: (await getDocument(pool, companyId, monthEndDocumentId(companyId, options.expectDay)))?.id ?? null };
    throw conflict("stale");
  }
  if (seen.day === null) return { status: "not_due", day: null };
  const day = seen.day;
  // By itself only once the day is over; by hand from the morning of the day itself.
  if (automatic ? today <= day : today < day) return { status: "not_due", day };
  if (automatic && leftToAdmin(seen, day)) return { status: "waits_for_admin", day };
  // By itself only once the days of grace have passed too: until then the month is open, and nothing is asked of the bank.
  const autoFrom = autoCloseDay(day, options.graceDays ?? 0);
  if (automatic && today < autoFrom) return { status: "in_grace", day, autoFrom };

  // The rate of the day, for every currency that needs one: asked of the bank when it is not there.
  const lacking = (await revalue(pool, companyId, await balancesThrough(pool, companyId, day), day, true)).missing;
  if (lacking.length > 0 && options.askBank !== false) await storeMissingRates(pool, companyId, day, lacking, options);

  const acting: Acting = { companyId, actor: options.actor, at: options.now, timeZone: options.timeZone };
  try {
    return await retried(pool, options.actor, async (client): Promise<RunOutcome> => {
      await lockBalances(client, companyId);
      // Every document on its way in is waited for here, and none comes in until this transaction ends.
      const period = await periodOf(client, companyId, options.timeZone, true);
      // Another run closed it while this one waited: there is nothing left to do, and nothing is written twice.
      if (period.closedThrough !== null && period.closedThrough >= day) return { status: "closed", day, documentId: (await getDocument(client, companyId, monthEndDocumentId(companyId, day)))?.id ?? null };
      const { balances, missing } = await revalue(client, companyId, await balancesThrough(client, companyId, day), day, true);
      if (missing.length > 0) return { status: "no_rate", day, currencies: missing };
      const lines = linesOf(balances);
      let documentId: string | null = null;
      if (lines.length > 0) {
        documentId = monthEndDocumentId(companyId, day);
        await postDocument(client, { ...acting, id: documentId, kind: "revaluation", docDate: day, lines });
        await followUp(client, acting, day, balances);
      }
      await client.query("UPDATE company_settings SET closed_through = $2::date WHERE company_id = $1", [companyId, day]);
      return { status: "closed", day, documentId };
    });
  } catch (error) {
    // A balance brought to nothing in a currency that has no rate at all: the journal cannot say what a line is worth.
    if (error instanceof JournalError && error.code === "no_rate") return { status: "no_rate", day, currencies: [] };
    throw error;
  }
}

/**
 * The balances a month-end line has just changed that were revalued after `day` already are revalued once more, on
 * the day of the latest such revaluation, at the rate in force on it: see "NOTHING IS COUNTED TWICE".
 */
async function followUp(client: pg.PoolClient, acting: Acting, day: string, written: readonly Revalued[]): Promise<void> {
  const changed = new Set(written.filter((balance) => balance.differenceUsdMinor !== null && balance.differenceUsdMinor !== 0n).map(keyOf));
  const later = await client.query<{ account: string; party_id: string | null; currency: string; day: string }>(
    `SELECT l.account, CASE l.account WHEN 'driver_wallet' THEN l.driver_id WHEN 'client_receivable' THEN l.client_id END::text AS party_id,
            l.currency_code AS currency, to_char(max(d.doc_date), 'YYYY-MM-DD') AS day
       FROM documents d
       JOIN entry_lines l ON l.company_id = d.company_id AND l.document_id = d.id
      WHERE d.company_id = $1 AND d.kind = 'revaluation' AND d.doc_date > $2::date
        AND l.account IN ('cash', 'driver_wallet', 'client_receivable') AND l.currency_code <> 'USD'
      GROUP BY 1, 2, 3`,
    [acting.companyId, day],
  );
  const byDay = new Map<string, Set<string>>();
  for (const row of later.rows) {
    const key = keyOf({ kind: KIND_OF[row.account]!, partyId: row.party_id, currency: row.currency });
    if (!changed.has(key)) continue;
    if (!byDay.has(row.day)) byDay.set(row.day, new Set());
    byDay.get(row.day)!.add(key);
  }
  for (const laterDay of [...byDay.keys()].sort()) {
    const keys = byDay.get(laterDay)!;
    const balances = (await balancesThrough(client, acting.companyId, laterDay)).filter((balance) => keys.has(keyOf(balance)));
    const lines = linesOf((await revalue(client, acting.companyId, balances, laterDay, false)).balances);
    if (lines.length > 0) await postDocument(client, { ...acting, id: followUpDocumentId(acting.companyId, day, laterDay), kind: "revaluation", docDate: laterDay, lines });
  }
}

/**
 * Revalues the last closed day again: see "A WRONG RATE" at the top of this file. `id` is the id of the document,
 * made by the client. Answers the id of the document that stands for this request, or null when nothing differs.
 */
export async function repeatMonthEnd(pool: pg.Pool, companyId: Id, input: { id: string; day: string; actor: Id; now: Date; timeZone: string }): Promise<{ documentId: string | null; created: boolean }> {
  const today = businessDay(input.now, input.timeZone);
  const acting: Acting = { companyId, actor: input.actor, at: input.now, timeZone: input.timeZone };
  return retried(pool, input.actor, async (client) => {
    // The same request once more: what the first one wrote.
    const existing = await getDocument(client, companyId, input.id);
    if (existing !== null) {
      if (existing.kind !== "revaluation" || existing.valueDate !== input.day || existing.docDate === existing.valueDate) throw conflict("id_conflict");
      return { documentId: existing.id, created: false };
    }
    await lockBalances(client, companyId);
    const period = await periodOf(client, companyId, input.timeZone, true);
    if (period.closedThrough !== input.day) throw conflict(period.closedThrough !== null && input.day < period.closedThrough ? "already_closed" : "stale");
    // On the day it was closed nothing more can be dated; once the next month has ended, its own run corrects.
    if (today <= input.day) throw conflict("period_closed");
    if (period.day !== null && today > period.day) throw conflict("month_due");
    // The balances an ordinary revaluation has touched since: it counted from the whole balance.
    const touched = await client.query<{ account: string; party_id: string | null; currency: string }>(
      `SELECT DISTINCT l.account, CASE l.account WHEN 'driver_wallet' THEN l.driver_id WHEN 'client_receivable' THEN l.client_id END::text AS party_id, l.currency_code AS currency
         FROM documents d
         JOIN entry_lines l ON l.company_id = d.company_id AND l.document_id = d.id
        WHERE d.company_id = $1 AND d.kind = 'revaluation' AND d.doc_date > $2::date AND d.value_date > $2::date
          AND l.account IN ('cash', 'driver_wallet', 'client_receivable') AND l.currency_code <> 'USD'`,
      [companyId, input.day],
    );
    const skipped = new Set(touched.rows.map((row) => keyOf({ kind: KIND_OF[row.account]!, partyId: row.party_id, currency: row.currency })));
    const open = (await balancesThrough(client, companyId, input.day, true)).filter((balance) => !skipped.has(keyOf(balance)));
    const { balances, missing } = await revalue(client, companyId, open, input.day, true);
    if (missing.length > 0) throw conflict("no_rate");
    const lines = linesOf(balances);
    if (lines.length === 0) return { documentId: null, created: false };
    try {
      await postDocument(client, { ...acting, id: input.id, kind: "revaluation", docDate: today, valueDate: input.day, lines });
    } catch (error) {
      throw journalRefusal(error);
    }
    return { documentId: input.id, created: true };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// What the admin is shown

type Party = { id: number; name: string };
export type MonthEndLine = {
  kind: BalanceKind;
  driver: Party | null;
  client: Party | null;
  currency: string;
  /** What the balance holds, and what the journal carries it at in US cents. Null on a line of a document: it says the difference alone. */
  amountMinor: string | null;
  usdMinor: string | null;
  /** The rate it is brought to, and what it is then worth; null while the rate of the day is missing. */
  unitsPerUsd: string | null;
  targetUsdMinor: string | null;
  /** Target minus carried: above zero when the balance gains. */
  differenceUsdMinor: string | null;
};

async function namesOf(db: Queryable, companyId: Id, table: "drivers" | "clients", ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db.query<{ id: string; name: string }>(`SELECT id::text AS id, name FROM ${table} WHERE company_id = $1 AND id = ANY($2::bigint[])`, [companyId, [...new Set(ids)]]);
  return new Map(rows.rows.map((row) => [row.id, row.name]));
}

type LineSource = { kind: BalanceKind; partyId: string | null; currency: string; amountMinor: bigint | null; usdMinor: bigint | null; unitsPerUsd: string | null; targetUsdMinor: bigint | null; differenceUsdMinor: bigint | null };

async function describe(db: Queryable, companyId: Id, sources: readonly LineSource[]): Promise<MonthEndLine[]> {
  const ids = (kind: BalanceKind) => sources.filter((source) => source.kind === kind && source.partyId !== null).map((source) => source.partyId!);
  const [drivers, clients] = [await namesOf(db, companyId, "drivers", ids("wallet")), await namesOf(db, companyId, "clients", ids("debt"))];
  const party = (names: Map<string, string>, id: string | null): Party | null => (id === null ? null : { id: Number(id), name: names.get(id) ?? "" });
  const text = (value: bigint | null): string | null => (value === null ? null : value.toString());
  return sources.map((source) => ({
    kind: source.kind,
    driver: source.kind === "wallet" ? party(drivers, source.partyId) : null,
    client: source.kind === "debt" ? party(clients, source.partyId) : null,
    currency: source.currency,
    amountMinor: text(source.amountMinor),
    usdMinor: text(source.usdMinor),
    unitsPerUsd: source.unitsPerUsd,
    targetUsdMinor: text(source.targetUsdMinor),
    differenceUsdMinor: text(source.differenceUsdMinor),
  }));
}

const sumOf = (lines: readonly MonthEndLine[]): string => lines.reduce((sum, line) => sum + BigInt(line.differenceUsdMinor ?? "0"), 0n).toString();

/** A revaluation as the screen of the closing shows it: its lines, and what the balances gained in all. */
export type MonthEndDocument = { id: string; docDate: string; valueDate: string; createdAt: string; createdBy: string | null; lines: MonthEndLine[]; totalUsdMinor: string };

async function documentOf(db: Queryable, companyId: Id, id: string): Promise<MonthEndDocument | null> {
  const document = await getDocument(db, companyId, id);
  if (document === null) return null;
  const sources = document.lines
    .filter((line) => line.account in KIND_OF)
    .map((line): LineSource => ({ kind: KIND_OF[line.account]!, partyId: line.driverId ?? line.clientId, currency: line.currency, amountMinor: null, usdMinor: null, unitsPerUsd: line.unitsPerUsd, targetUsdMinor: null, differenceUsdMinor: line.usdMinor }));
  const author = document.createdBy === null ? null : ((await db.query<{ name: string }>("SELECT name FROM memberships WHERE company_id = $1 AND user_id = $2", [companyId, document.createdBy])).rows[0]?.name ?? null);
  const lines = await describe(db, companyId, sources);
  return { id: document.id, docDate: document.docDate, valueDate: document.valueDate, createdAt: document.createdAt.toISOString(), createdBy: author, lines, totalUsdMinor: sumOf(lines) };
}

/**
 * What the owner and the admin read in the settings: today, the day the periods are closed through, and the month
 * that is next with the day the server closes it by itself (`autoCloseOn`; null when it will not: the server does
 * not close months by itself, or this one waits for the admin).
 */
export type PeriodStatus = { today: string; closedThrough: string | null; next: { day: string; due: boolean; autoCloseOn: string | null } | null };

export async function periodStatus(db: Queryable, companyId: Id, now: Date, timeZone: string, auto: boolean, graceDays = 0): Promise<PeriodStatus> {
  const today = businessDay(now, timeZone);
  const period = await periodOf(db, companyId, timeZone);
  const day = period.day;
  return { today, closedThrough: period.closedThrough, next: day === null ? null : { day, due: today > day, autoCloseOn: auto && !leftToAdmin(period, day) ? autoCloseDay(day, graceDays) : null } };
}

export type MonthEndStatus = {
  today: string;
  closedThrough: string | null;
  /** Whether the server closes months by itself (MONTH_CLOSE_AUTO). */
  auto: boolean;
  /** How many whole days after the last day of a month the server waits before it closes it by itself (MONTH_CLOSE_GRACE_DAYS). */
  graceDays: number;
  /** The month that is closed next; null while the company has no documents. */
  next: {
    /** Its last day: the day of the revaluation. */
    day: string;
    /** The first day the run that goes by itself closes it: the day after the days of grace. */
    autoFrom: string;
    /** The month has ended. */
    due: boolean;
    /** The admin may close it now. */
    canRun: boolean;
    /**
     * Why the run that goes by itself does not close a month that has ended: its days of grace have not passed (it
     * closes on `autoFrom`), the rate of the day is missing, the month waits for the admin (see the top of the file),
     * or the server does not close months by itself.
     */
    waitsFor: "grace" | "no_rate" | "admin" | "auto_off" | null;
    /** The currencies that have a balance and no rate of the day (once the day has come). */
    missingRates: string[];
    /** What the run would write: the balances as of `asOf` (the day of the month-end, or today while the month runs) at the rate of that day. */
    preview: { asOf: string; provisional: boolean; lines: MonthEndLine[]; totalUsdMinor: string };
  } | null;
  /** The last closing: when and by whom (null: by itself), its revaluation (null when nothing differed), and the repeats of it. */
  last: { day: string; closedAt: string | null; closedBy: string | null; byItself: boolean; document: MonthEndDocument | null; repeats: MonthEndDocument[] } | null;
  /** The admin may revalue the last closed day again now. */
  canRepeat: boolean;
};

export async function monthEndStatus(db: Queryable, companyId: Id, now: Date, timeZone: string, auto: boolean, graceDays = 0): Promise<MonthEndStatus> {
  const today = businessDay(now, timeZone);
  const period = await periodOf(db, companyId, timeZone);
  let next: MonthEndStatus["next"] = null;
  if (period.day !== null) {
    const day = period.day;
    const reached = today >= day;
    const asOf = reached ? day : today;
    const { balances, missing } = await revalue(db, companyId, await balancesThrough(db, companyId, asOf), asOf, reached);
    const shown = balances.filter((balance) => balance.amountMinor !== 0n || balance.usdMinor !== 0n);
    const lines = await describe(db, companyId, shown);
    const due = today > day;
    const autoFrom = autoCloseDay(day, graceDays);
    const byHand = leftToAdmin(period, day);
    // The days of grace are said only of a month the server will close by itself; a rate that is missing meanwhile is on the list beside.
    const waitsFor = !due ? null : auto && !byHand && today < autoFrom ? "grace" : missing.length > 0 ? "no_rate" : byHand ? "admin" : auto ? null : "auto_off";
    next = { day, autoFrom, due, canRun: reached, waitsFor, missingRates: reached ? missing : [], preview: { asOf, provisional: !reached, lines, totalUsdMinor: sumOf(lines) } };
  }
  let last: MonthEndStatus["last"] = null;
  if (period.closedThrough !== null) {
    const day = period.closedThrough;
    const closed = await db.query<{ at: Date; user_id: string | null; name: string | null }>(
      `SELECT a.at, a.user_id, m.name
         FROM audit_log a
         LEFT JOIN memberships m ON m.company_id = a.company_id AND m.user_id = a.user_id
        WHERE a.company_id = $1 AND a.table_name = 'company_settings' AND a.after->>'closed_through' = $2 AND a.before->>'closed_through' IS DISTINCT FROM $2
        ORDER BY a.id DESC LIMIT 1`,
      [companyId, day],
    );
    const repeats = await db.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND kind = 'revaluation' AND value_date = $2::date AND doc_date > $2::date ORDER BY seq", [companyId, day]);
    const documents: MonthEndDocument[] = [];
    for (const row of repeats.rows) documents.push((await documentOf(db, companyId, row.id))!);
    last = {
      day,
      closedAt: closed.rows[0]?.at.toISOString() ?? null,
      closedBy: closed.rows[0]?.name ?? null,
      byItself: closed.rows[0] !== undefined && closed.rows[0].user_id === null,
      document: await documentOf(db, companyId, monthEndDocumentId(companyId, day)),
      repeats: documents,
    };
  }
  const canRepeat = period.closedThrough !== null && today > period.closedThrough && (period.day === null || today <= period.day);
  return { today, closedThrough: period.closedThrough, auto, graceDays, next, last, canRepeat };
}

// ---------------------------------------------------------------------------------------------------------------
// The run that goes by itself

type MonthEndLog = { info(details: object, message: string): void; warn(details: object, message: string): void; error(details: object, message: string): void };

export const MONTH_END_FIRST_AFTER_MS = 20_000;
export const MONTH_END_EVERY_MS = 10 * 60 * 1000;
/** A company is never behind by more months than this in one turn: a guard against a loop, not a limit anyone meets. */
const MONTHS_PER_TURN = 600;

export type MonthEndOptions = {
  pool: pg.Pool;
  now: () => Date;
  timeZone: string;
  fetchImpl: FetchLike;
  log: MonthEndLog;
  /** `false`: never ask the bank for a missing rate. */
  askBank?: boolean;
  /** How many whole days pass after the last day of a month before it is closed by itself; none unless said. */
  graceDays?: number;
};
export type TickResult = Array<{ companyId: string; outcomes: RunOutcome[] }>;
export type MonthEnd = {
  /** One turn: every company, every month that is due, oldest first. What a test calls instead of waiting for the timer. */
  tick(): Promise<TickResult>;
  /** Whether the timer runs. */
  readonly running: boolean;
  /** The days of grace this run waits after the last day of a month. */
  readonly graceDays: number;
  start(options?: { firstAfterMs?: number; everyMs?: number }): void;
  stop(): Promise<void>;
};

export function createMonthEnd(options: MonthEndOptions): MonthEnd {
  const { pool, now, timeZone, fetchImpl, log, askBank } = options;
  const graceDays = options.graceDays ?? 0;
  let turn: Promise<TickResult> | null = null;
  let timers: Array<NodeJS.Timeout> = [];
  let stopped = false;
  /**
   * What was last said about a company in the log, so a month that waits is one line and not one every ten minutes.
   * A month that waits for a rate is said again every business day it still waits: nobody is told of it otherwise,
   * and a line a day is what a person who reads the log of the server will not miss.
   */
  const said = new Map<string, string>();

  const run = async (): Promise<TickResult> => {
    const results: TickResult = [];
    const bank = new Map<string, BankRates | null>();
    const companies = (await pool.query<{ id: string }>("SELECT id FROM companies ORDER BY id")).rows.map((row) => row.id);
    for (const companyId of companies) {
      const outcomes: RunOutcome[] = [];
      try {
        for (let months = 0; months < MONTHS_PER_TURN && !stopped; months++) {
          const outcome = await closeMonth(pool, companyId, { now: now(), timeZone, actor: null, fetchImpl, askBank, graceDays, bank });
          outcomes.push(outcome);
          if (outcome.status !== "closed") break;
          log.info({ companyId, day: outcome.day, documentId: outcome.documentId }, "Month end: the month is closed");
        }
        const lastOutcome = outcomes.at(-1);
        const waiting =
          lastOutcome && (lastOutcome.status === "no_rate" || lastOutcome.status === "waits_for_admin")
            ? `${lastOutcome.status}:${lastOutcome.day}:${lastOutcome.status === "no_rate" ? `${lastOutcome.currencies.join(",")}:${businessDay(now(), timeZone)}` : ""}`
            : "";
        if (waiting !== "" && said.get(companyId) !== waiting) {
          if (lastOutcome!.status === "no_rate") log.warn({ companyId, day: lastOutcome!.day, currencies: lastOutcome!.currencies }, "Month end: no reference rate of the day, the month stays open until there is one");
          else log.warn({ companyId, day: lastOutcome!.day }, "Month end: the month ended before the books were started or before this server closed months, it waits for the admin to close it");
        }
        said.set(companyId, waiting);
      } catch (error) {
        // One company's trouble does not stop the others, and the next turn tries again.
        log.error({ companyId, reason: String((error as Error)?.message ?? error) }, "Month end: the run failed");
      }
      results.push({ companyId, outcomes });
    }
    return results;
  };

  const tick = (): Promise<TickResult> => {
    // A turn that outlasts the wait for the next one is not doubled: whoever asks meanwhile gets the one under way.
    if (turn === null) {
      turn = run().finally(() => {
        turn = null;
      });
    }
    return turn;
  };

  return {
    tick,
    get running() {
      return timers.length > 0;
    },
    graceDays,
    start(waits = {}) {
      if (timers.length > 0 || stopped) return;
      const quietly = () => {
        if (!stopped) tick().catch((error) => log.error({ reason: String((error as Error)?.message ?? error) }, "Month end: the turn failed"));
      };
      timers = [setTimeout(quietly, waits.firstAfterMs ?? MONTH_END_FIRST_AFTER_MS), setInterval(quietly, waits.everyMs ?? MONTH_END_EVERY_MS)];
      for (const timer of timers) timer.unref();
    },
    async stop() {
      stopped = true;
      clearTimeout(timers[0]);
      clearInterval(timers[1]);
      timers = [];
      await turn?.catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The API

const RUN_BODY = { type: "object", required: ["day"], additionalProperties: false, properties: { day: DAY } } as const;
const REPEAT_BODY = { type: "object", required: ["id", "day"], additionalProperties: false, properties: { id: UUID, day: DAY } } as const;

export type MonthEndRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string; fetchImpl: FetchLike; monthEnd: MonthEnd; /** `false`: never ask the bank for a missing rate. */ askBank?: boolean };

/**
 * The closing of the month as the admin sees and runs it, and the day the periods are closed through for the owner:
 *
 *   GET  /api/month-end          the admin: where the periods stand, what the next run will do, what the last one did
 *   POST /api/month-end/run      the admin: closes the month ending on `day`, which must be the one that is next
 *   POST /api/month-end/repeat   the admin: revalues the last closed day again (after the rate of it was corrected)
 *   GET  /api/period             the admin and the owner: today, the day the periods are closed through, and the day
 *                                the server closes the next month by itself
 *
 * Every query is bound to the company of the session.
 */
export async function registerMonthEnd(app: FastifyInstance, options: MonthEndRoutesOptions) {
  const { pool, now, timeZone, fetchImpl, monthEnd, askBank } = options;
  const adminOnly = { onRequest: [app.authenticate, app.requireAdmin] };
  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || (request.auth.role !== "admin" && request.auth.role !== "owner")) return reply.code(403).send({ error: "forbidden" });
  };
  const status = (companyId: string) => monthEndStatus(pool, companyId, now(), timeZone, monthEnd.running, monthEnd.graceDays);
  /** A refusal becomes the answer `{"error": code}`; anything else is the server's own fault. */
  const answered = async <Result>(reply: FastifyReply, work: () => Promise<Result>): Promise<Result | undefined> => {
    try {
      return await work();
    } catch (error) {
      const refusal = journalRefusal(error);
      if (!(refusal instanceof Refusal)) throw error;
      await reply.code(refusal.status).send({ error: refusal.code });
      return undefined;
    }
  };

  app.get("/api/month-end", adminOnly, async (request) => status(request.auth!.company.id));

  app.get("/api/period", { onRequest: [app.authenticate, requireReader] }, async (request) => periodStatus(pool, request.auth!.company.id, now(), timeZone, monthEnd.running, monthEnd.graceDays));

  app.post<{ Body: { day: string } }>("/api/month-end/run", { ...adminOnly, schema: { body: RUN_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { day } = request.body;
    if (!isDay(day)) return reply.code(400).send({ error: "bad_request" });
    const outcome = await answered(reply, () => closeMonth(pool, companyId, { now: now(), timeZone, actor: request.auth!.user.id, fetchImpl, askBank, expectDay: day }));
    if (reply.sent || !outcome) return reply;
    if (outcome.status === "not_due") return reply.code(409).send({ error: "not_due" });
    // Which currencies lack the rate is on the screen of the closing (`next.missingRates`).
    if (outcome.status === "no_rate") return reply.code(409).send({ error: "no_rate" });
    return { outcome, status: await status(companyId) };
  });

  app.post<{ Body: { id: string; day: string } }>("/api/month-end/repeat", { ...adminOnly, schema: { body: REPEAT_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id, day } = request.body;
    if (!isDay(day)) return reply.code(400).send({ error: "bad_request" });
    const result = await answered(reply, () => repeatMonthEnd(pool, companyId, { id, day, actor: request.auth!.user.id, now: now(), timeZone }));
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ documentId: result.documentId, status: await status(companyId) });
  });
}
