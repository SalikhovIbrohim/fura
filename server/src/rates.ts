import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { DAY_PATTERN, businessDay, isDay } from "./days.js";
import { withTransaction } from "./db.js";
import { Refusal, badRequest, change, referenceGuards } from "./reference.js";

/**
 * Reference exchange rates: how many units of a currency one US dollar buys on a day. Every day each currency of a
 * company has one; it is suggested from the official rate of the Central Bank of Uzbekistan, and the admin may
 * correct it. Everything later is valued by `rateOn`. See docs/spec.md, section 5, and docs/data-model.md, 5.2.
 *
 * Rates are decimal strings from the bank's answer to the database and to the API: nothing here is ever a
 * JavaScript floating-point number.
 */

/** Digits after the point of a rate: `rates.units_per_usd` is numeric(20, 8). */
export const RATE_DECIMALS = 8;
/** Digits before the point that numeric(20, 8) holds. */
const RATE_WHOLE_DIGITS = 12;

/** How long the bank is waited for. */
export const BANK_TIMEOUT_MS = 10_000;
/** The most of an answer of the bank that is read. Its list of some seventy currencies is about 25 KB. */
export const BANK_BODY_LIMIT = 1024 * 1024;
/** Rates read from the bank longer ago than this are shown as stale. */
export const STALE_AFTER_MS = 36 * 60 * 60 * 1000;
/** The background refresh: shortly after the server starts, and then every three hours. */
export const REFRESH_FIRST_AFTER_MS = 5_000;
export const REFRESH_EVERY_MS = 3 * 60 * 60 * 1000;

export type FetchLike = typeof fetch;
type Queryable = pg.Pool | pg.PoolClient;

// ---------------------------------------------------------------------------------------------------------------
// Exact decimals

/** A decimal number that is not negative, exactly: `digits` / 10^`scale`. */
export type Decimal = { digits: bigint; scale: number };

/** The number a plain decimal text stands for ("145.41", "10", "0.06"); null for anything else (a sign, an exponent, words). */
export function parseDecimal(text: string): Decimal | null {
  const match = /^(\d{1,30})(?:\.(\d{1,30}))?$/.exec(text);
  if (!match) return null;
  const fraction = match[2] ?? "";
  return { digits: BigInt(match[1]! + fraction), scale: fraction.length };
}

const multiply = (a: Decimal, b: Decimal): Decimal => ({ digits: a.digits * b.digits, scale: a.scale + b.scale });

/**
 * `a` / `b` with `places` digits after the point, the last of them rounded half up, as a whole number of
 * 10^-`places` (divide(1, 3, 2) is 33n). `b` is not zero.
 */
export function divide(a: Decimal, b: Decimal, places: number): bigint {
  // a/b = (a.digits * 10^b.scale) / (b.digits * 10^a.scale); both sides are whole numbers.
  const numerator = a.digits * 10n ** BigInt(b.scale + places);
  const denominator = b.digits * 10n ** BigInt(a.scale);
  return (2n * numerator + denominator) / (2n * denominator);
}

/** A whole number of 10^-`places` as a decimal text with exactly `places` digits after the point. */
export function formatScaled(value: bigint, places: number): string {
  const text = value.toString().padStart(places + 1, "0");
  return places === 0 ? text : `${text.slice(0, -places)}.${text.slice(-places)}`;
}

/** A rate that fits the column: more than zero, at most twelve digits before the point. */
const fitsRate = (scaled: bigint): boolean => scaled > 0n && scaled < 10n ** BigInt(RATE_WHOLE_DIGITS + RATE_DECIMALS);

/**
 * A rate as the API takes it from a person: a plain decimal text that is more than zero, with at most eight digits
 * after the point and twelve before it. Null for anything else.
 */
export function parseRate(text: string): string | null {
  const match = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) return null;
  const scaled = BigInt(match[1]! + (match[2] ?? "").padEnd(RATE_DECIMALS, "0"));
  return scaled > 0n ? formatScaled(scaled, RATE_DECIMALS) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// The bank's feed

export type BankErrorCode =
  /** The request did not get through: no network, a refused connection, a broken answer. */
  | "unreachable"
  | "timeout"
  /** The server is closing and gave the request up. */
  | "aborted"
  | "bad_status"
  /** The answer is far larger than the bank's list: it is not read to its end. */
  | "too_large"
  | "not_json"
  /** JSON, but not the list of currencies the bank publishes. */
  | "bad_shape"
  /** An empty list: the bank has no rates for that day. */
  | "no_data"
  /** The list has no US dollar, and every rate is counted through it. */
  | "no_usd"
  /** The rates, or some of them, are dated later than the day asked for. */
  | "wrong_day"
  /** The day asked for is not a day. */
  | "bad_day";

/** The bank's rates could not be read. The code says why; it goes to the log and to `rate_fetches.last_error`. */
export class BankError extends Error {
  constructor(readonly code: BankErrorCode) {
    super(`The bank's rates could not be read: ${code}`);
    this.name = "BankError";
  }
}

/** The rates the bank gave for a day. */
export type BankRates = {
  /** The day that was asked for. */
  day: string;
  /** The day the bank dates its answer: earlier than `day` on a weekend or a holiday, when it repeats the last one. */
  publishedOn: string;
  /** Units per US dollar by currency code, each with eight digits after the point. UZS is among them, USD is not. */
  unitsPerUsd: ReadonlyMap<string, string>;
};

export const bankUrl = (day: string): string => `https://cbu.uz/ru/arkhiv-kursov-valyut/json/all/${day}/`;

/** "26.11.2026" as "2026-11-26"; null when it is not a date. */
function bankDay(text: string): string | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
  if (!match) return null;
  const day = `${match[3]}-${match[2]}-${match[1]}`;
  return isDay(day) ? day : null;
}

/**
 * The rates to the dollar out of the bank's answer: a JSON array of objects like
 * {"Ccy": "RUB", "Nominal": "1", "Rate": "145.41", "Date": "26.11.2026"}, where Rate is how many soums buy Nominal
 * units of the currency, both decimal strings. So a dollar is Rate(USD) / Nominal(USD) soums, and of a currency X it
 * buys (Rate(USD) / Nominal(USD)) / (Rate(X) / Nominal(X)) units. Counted exactly and rounded half up at the eighth
 * digit after the point. A currency the bank prices at zero, or whose rate does not fit the column, is left out.
 */
export function parseBankRates(day: string, body: unknown): BankRates {
  if (!Array.isArray(body)) throw new BankError("bad_shape");
  if (body.length === 0) throw new BankError("no_data");

  const quotes = new Map<string, { perUnitTop: Decimal; perUnitBottom: Decimal; publishedOn: string }>();
  for (const item of body as unknown[]) {
    if (typeof item !== "object" || item === null) throw new BankError("bad_shape");
    const { Ccy: code, Nominal: nominalText, Rate: rateText, Date: dateText } = item as Record<string, unknown>;
    if (typeof code !== "string" || !/^[A-Z]{3}$/.test(code) || quotes.has(code)) throw new BankError("bad_shape");
    if (typeof nominalText !== "string" || typeof rateText !== "string" || typeof dateText !== "string") throw new BankError("bad_shape");
    const nominal = parseDecimal(nominalText);
    const rate = parseDecimal(rateText);
    const publishedOn = bankDay(dateText);
    if (nominal === null || rate === null || publishedOn === null) throw new BankError("bad_shape");
    // The bank answers a day it has no rates of yet with the last ones it published, never with later ones. Every
    // line is looked at, not the dollar's alone: a rate of a later day is not the rate of the day asked for.
    if (publishedOn > day) throw new BankError("wrong_day");
    // Soums for one unit of the currency are perUnitTop / perUnitBottom.
    quotes.set(code, { perUnitTop: rate, perUnitBottom: nominal, publishedOn });
  }

  const usd = quotes.get("USD");
  if (!usd) throw new BankError("no_usd");
  if (usd.perUnitTop.digits === 0n || usd.perUnitBottom.digits === 0n) throw new BankError("bad_shape");

  const unitsPerUsd = new Map<string, string>();
  const put = (code: string, top: Decimal, bottom: Decimal) => {
    if (bottom.digits === 0n) return;
    const scaled = divide(top, bottom, RATE_DECIMALS);
    if (fitsRate(scaled)) unitsPerUsd.set(code, formatScaled(scaled, RATE_DECIMALS));
  };
  for (const [code, quote] of quotes) {
    // (Rate(USD) / Nominal(USD)) / (Rate(X) / Nominal(X)) = (Rate(USD) * Nominal(X)) / (Nominal(USD) * Rate(X)).
    if (code !== "USD" && code !== "UZS") put(code, multiply(usd.perUnitTop, quote.perUnitBottom), multiply(usd.perUnitBottom, quote.perUnitTop));
  }
  // The soum is what the bank counts everything in: it is not on its own list.
  put("UZS", usd.perUnitTop, usd.perUnitBottom);
  return { day, publishedOn: usd.publishedOn, unitsPerUsd };
}

/**
 * The body of an answer as text, read piece by piece and given up (the rest is not read, nor kept) once it is
 * longer than `limit` bytes: whatever stands in the bank's place may answer without end, and all of it would
 * otherwise sit in memory.
 */
async function readBody(response: Response, limit: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const pieces: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // Not waited for: whatever is slow to let go of the answer does not hold this up.
      void reader.cancel().catch(() => {});
      throw new BankError("too_large");
    }
    pieces.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(pieces));
}

/**
 * Reads the bank's rates of a day. Waits ten seconds at most (the wait covers the body too, and holds even when
 * `fetchImpl` does not listen to its signal) and reads a megabyte of the answer at most; `signal` gives the request
 * up from outside. Throws a `BankError` for anything that is not a clean answer.
 */
export async function fetchBankRates(
  day: string,
  fetchImpl: FetchLike = fetch,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<BankRates> {
  // The bank answers a date it cannot read with today's rates: never ask it for one.
  if (!isDay(day)) throw new BankError("bad_day");
  if (options.signal?.aborted) throw new BankError("aborted");

  const controller = new AbortController();
  let giveUp!: (error: BankError) => void;
  const gaveUp = new Promise<never>((_resolve, reject) => {
    giveUp = (error) => {
      controller.abort();
      reject(error);
    };
  });
  const timer = setTimeout(() => giveUp(new BankError("timeout")), options.timeoutMs ?? BANK_TIMEOUT_MS);
  const onAbort = () => giveUp(new BankError("aborted"));
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const read = async (): Promise<{ status: number; text: string }> => {
    try {
      const response = await fetchImpl(bankUrl(day), { headers: { accept: "application/json" }, signal: controller.signal });
      return { status: response.status, text: await readBody(response, BANK_BODY_LIMIT) };
    } catch (error) {
      if (error instanceof BankError) throw error;
      throw new BankError("unreachable");
    }
  };

  let answer: { status: number; text: string };
  try {
    answer = await Promise.race([read(), gaveUp]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
  if (answer.status !== 200) throw new BankError("bad_status");
  let body: unknown;
  try {
    body = JSON.parse(answer.text);
  } catch {
    throw new BankError("not_json");
  }
  return parseBankRates(day, body);
}

// ---------------------------------------------------------------------------------------------------------------
// The rate of a day

/** There is no rate of the currency on the day or on any day before it. */
export class NoRateError extends Error {
  readonly code = "no_rate";
  constructor(
    readonly currency: string,
    readonly day: string,
  ) {
    super(`no_rate: ${currency} has no reference rate on ${day} or before it`);
    this.name = "NoRateError";
  }
}

/**
 * The reference rate of a currency of the company on a day: units of the currency per US dollar, as a decimal
 * string ("12650.00000000"). The rate of that day, or of the nearest earlier day that has one. The dollar is "1" by
 * definition and has no rows. Throws `NoRateError` (code "no_rate") when there is no rate that early.
 *
 * Pass the client of the transaction the rate is used in, so the document and its rate are read as one.
 */
export async function rateOn(client: Queryable, companyId: string | number, currency: string, day: string): Promise<string> {
  if (!isDay(day)) throw new RangeError(`"${day}" is not a day`);
  if (currency === "USD") return "1";
  const result = await client.query<{ units_per_usd: string }>(
    `SELECT units_per_usd::text AS units_per_usd
       FROM rates
      WHERE company_id = $1 AND currency_code = $2 AND day <= $3::date
      ORDER BY day DESC
      LIMIT 1`,
    [companyId, currency, day],
  );
  const row = result.rows[0];
  if (!row) throw new NoRateError(currency, day);
  return row.units_per_usd;
}

export type RateSource = "cbu" | "manual";

/** A currency with the rate in force on the day asked for; the three are null while the currency has no rate that early. */
export type EffectiveRate = { currency: string; unitsPerUsd: string | null; day: string | null; source: RateSource | null };

/** A row of `rates` as the API shows it. */
export type Rate = { currency: string; unitsPerUsd: string; day: string; source: RateSource };

/** What GET /api/rates answers. */
export type RatesBody = { day: string; stale: boolean; lastFetchedAt: string | null; rates: EffectiveRate[] };

type RateRow = { currency: string; units_per_usd: string | null; day: string | null; source: RateSource | null };

/**
 * The rate in force on a day for every currency the company works with, the dollar aside: the soum first, then by
 * code. Each rate comes with the day it is of, that day or the nearest earlier one.
 */
export async function effectiveRates(db: Queryable, companyId: string | number, day: string): Promise<EffectiveRate[]> {
  const result = await db.query<RateRow>(
    `SELECT cc.currency_code AS currency, r.units_per_usd::text AS units_per_usd, to_char(r.day, 'YYYY-MM-DD') AS day, r.source
       FROM company_currencies cc
       LEFT JOIN LATERAL (
              SELECT units_per_usd, day, source
                FROM rates
               WHERE company_id = cc.company_id AND currency_code = cc.currency_code AND day <= $2::date
               ORDER BY day DESC
               LIMIT 1
            ) r ON true
      WHERE cc.company_id = $1 AND cc.is_active AND cc.currency_code <> 'USD'
      ORDER BY (cc.currency_code = 'UZS') DESC, cc.currency_code`,
    [companyId, day],
  );
  return result.rows.map((row) => ({ currency: row.currency, unitsPerUsd: row.units_per_usd, day: row.day, source: row.source }));
}

/** The answer of GET /api/rates for a day, as of the moment `at`. */
export async function ratesBody(db: Queryable, companyId: string | number, day: string, at: Date): Promise<RatesBody> {
  const fetched = await db.query<{ last_fetched_at: Date | null }>("SELECT last_fetched_at FROM rate_fetches WHERE company_id = $1", [companyId]);
  const lastFetchedAt = fetched.rows[0]?.last_fetched_at ?? null;
  return {
    day,
    stale: lastFetchedAt === null || at.getTime() - lastFetchedAt.getTime() > STALE_AFTER_MS,
    lastFetchedAt: lastFetchedAt?.toISOString() ?? null,
    rates: await effectiveRates(db, companyId, day),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Storing

const RATE_COLUMNS = "currency_code AS currency, units_per_usd::text AS units_per_usd, to_char(day, 'YYYY-MM-DD') AS day, source";

/**
 * Sets the rate of one currency on one day, by hand ("manual") or back to the bank's ("cbu"), as `actor` at `at`.
 * A row that says the same already is left alone, so nothing is added to its history.
 */
async function putRate(
  client: pg.PoolClient,
  input: { companyId: string | number; currency: string; day: string; unitsPerUsd: string; source: RateSource; actor: string | number | null; at: Date },
): Promise<Rate> {
  await client.query(
    `INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, created_at, created_by, updated_at, updated_by)
     VALUES ($1, $2, $3::date, $4::numeric, $5, $6, $7, $6, $7)
     ON CONFLICT (company_id, currency_code, day) DO UPDATE
        SET units_per_usd = EXCLUDED.units_per_usd, source = EXCLUDED.source, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
      WHERE rates.units_per_usd <> EXCLUDED.units_per_usd OR rates.source <> EXCLUDED.source`,
    [input.companyId, input.currency, input.day, input.unitsPerUsd, input.source, input.at, input.actor],
  );
  const row = await client.query<{ currency: string; units_per_usd: string; day: string; source: RateSource }>(
    `SELECT ${RATE_COLUMNS} FROM rates WHERE company_id = $1 AND currency_code = $2 AND day = $3::date`,
    [input.companyId, input.currency, input.day],
  );
  const rate = row.rows[0]!;
  return { currency: rate.currency, unitsPerUsd: rate.units_per_usd, day: rate.day, source: rate.source };
}

/** What a refresh did: the currencies whose rate of the day is the bank's now, and those the bank gave no rate for. */
export type RefreshResult = { day: string; publishedOn: string; stored: string[]; missing: string[] };

/**
 * Stores the bank's rates as the rates of `day` for every currency the company works with, the dollar aside, in one
 * transaction as `actor` (null is the system). A rate set by hand stays; a bank's rate that is there already and
 * says the same is not touched, so doing this again changes nothing. Marks the company as read from the bank at `at`.
 */
export async function storeBankRates(
  pool: pg.Pool,
  companyId: string | number,
  bank: BankRates,
  at: Date,
  actor: string | number | null = null,
): Promise<RefreshResult> {
  return withTransaction(pool, actor, async (client) => {
    const wanted = await client.query<{ currency_code: string }>(
      "SELECT currency_code FROM company_currencies WHERE company_id = $1 AND is_active AND currency_code <> 'USD' ORDER BY currency_code",
      [companyId],
    );
    const codes = wanted.rows.map((row) => row.currency_code);
    const stored = codes.filter((code) => bank.unitsPerUsd.has(code));
    const missing = codes.filter((code) => !bank.unitsPerUsd.has(code));
    if (stored.length > 0) {
      await client.query(
        `INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, created_at, created_by, updated_at, updated_by)
         SELECT $1, given.code, $2::date, given.rate::numeric, 'cbu', $5, $6, $5, $6
           FROM unnest($3::text[], $4::text[]) AS given (code, rate)
          ORDER BY given.code
         ON CONFLICT (company_id, currency_code, day) DO UPDATE
            SET units_per_usd = EXCLUDED.units_per_usd, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
          WHERE rates.source = 'cbu' AND rates.units_per_usd <> EXCLUDED.units_per_usd`,
        [companyId, bank.day, stored, stored.map((code) => bank.unitsPerUsd.get(code)!), at, actor],
      );
    }
    await client.query(
      `INSERT INTO rate_fetches (company_id, last_fetched_at) VALUES ($1, $2)
       ON CONFLICT (company_id) DO UPDATE SET last_fetched_at = EXCLUDED.last_fetched_at`,
      [companyId, at],
    );
    // Read, but not all of it: the banner stays calm, and the note says which currency the bank left out.
    if (missing.length > 0) await noteFailure(client, companyId, `missing:${missing.join(",")}`, at);
    return { day: bank.day, publishedOn: bank.publishedOn, stored, missing };
  });
}

/** Remembers that the rates of the company could not be read, and why. */
async function noteFailure(db: Queryable, companyId: string | number, reason: string, at: Date): Promise<void> {
  await db.query(
    `INSERT INTO rate_fetches (company_id, last_error, last_error_at) VALUES ($1, $2, $3)
     ON CONFLICT (company_id) DO UPDATE SET last_error = EXCLUDED.last_error, last_error_at = EXCLUDED.last_error_at`,
    [companyId, reason, at],
  );
}

/** Why a refresh failed, as it is kept and logged: the bank's code, or that it was something of our own. */
const reasonOf = (error: unknown): string => (error instanceof BankError ? error.code : "internal");

/**
 * Reads the bank's rates of `day` and stores them for the company (see `storeBankRates`): source "cbu", never over
 * a rate set by hand, and the same again when repeated. `now` is the moment it happens, by the application's clock;
 * `actor` is the admin who asked, null for the system. When the bank cannot be read, that is remembered for the
 * company and the `BankError` is thrown on.
 */
export async function refreshCompanyRates(
  pool: pg.Pool,
  companyId: string | number,
  day: string,
  fetchImpl: FetchLike,
  now: Date,
  actor: string | number | null = null,
): Promise<RefreshResult> {
  let bank: BankRates;
  try {
    bank = await fetchBankRates(day, fetchImpl);
  } catch (error) {
    await noteFailure(pool, companyId, reasonOf(error), now);
    throw error;
  }
  return storeBankRates(pool, companyId, bank, now, actor);
}

/**
 * The same for every company, with one request to the bank. Throws the `BankError` when the bank cannot be read
 * (remembered for every company first). A company whose rates then fail to store does not stop the others: the
 * failures are counted and their reasons returned.
 */
export async function refreshAllRates(
  pool: pg.Pool,
  day: string,
  fetchImpl: FetchLike,
  now: Date,
  options: { signal?: AbortSignal } = {},
): Promise<{ companies: number; failed: Array<{ companyId: string; reason: string }> }> {
  const companies = (await pool.query<{ id: string }>("SELECT id FROM companies ORDER BY id")).rows.map((row) => row.id);
  if (companies.length === 0) return { companies: 0, failed: [] };
  let bank: BankRates;
  try {
    bank = await fetchBankRates(day, fetchImpl, { signal: options.signal });
  } catch (error) {
    // A server that is closing has not learnt anything about the bank.
    if (!(error instanceof BankError && error.code === "aborted")) {
      for (const companyId of companies) await noteFailure(pool, companyId, reasonOf(error), now);
    }
    throw error;
  }
  const failed: Array<{ companyId: string; reason: string }> = [];
  for (const companyId of companies) {
    try {
      await storeBankRates(pool, companyId, bank, now);
    } catch (error) {
      failed.push({ companyId, reason: (error as Error).message });
    }
  }
  return { companies: companies.length, failed };
}

// ---------------------------------------------------------------------------------------------------------------
// The background refresh

type RefreshLog = { warn(details: object, message: string): void };

export type RatesRefreshOptions = {
  pool: pg.Pool;
  fetchImpl: FetchLike;
  now: () => Date;
  timeZone: string;
  log: RefreshLog;
  firstAfterMs?: number;
  everyMs?: number;
};

/**
 * Keeps today's rates of every company fresh: a first refresh shortly after the start, then one every three hours.
 * A failure is one line in the log, and the next turn tries again; nothing here can stop the server. The timers do
 * not keep the process alive. `stop` ends it for good: no further turn starts, and one that is under way gives its
 * request up and is waited for.
 */
export function startRatesRefresh(options: RatesRefreshOptions): { stop(): Promise<void> } {
  const { pool, fetchImpl, now, timeZone, log } = options;
  const closing = new AbortController();
  let running: Promise<void> | null = null;

  const turn = async (): Promise<void> => {
    try {
      const at = now();
      const result = await refreshAllRates(pool, businessDay(at, timeZone), fetchImpl, at, { signal: closing.signal });
      for (const failure of result.failed) {
        log.warn({ companyId: failure.companyId, reason: failure.reason }, "Rates: the bank's rates were read but not stored for a company");
      }
    } catch (error) {
      if (closing.signal.aborted) return;
      // The reason alone: a stack trace of a bank that did not answer tells nobody anything.
      log.warn({ reason: error instanceof BankError ? error.code : String((error as Error)?.message ?? error) }, "Rates: the bank's rates were not refreshed");
    }
  };
  const run = () => {
    // A turn that outlasts the wait for the next one is not doubled.
    if (closing.signal.aborted || running !== null) return;
    running = turn().finally(() => {
      running = null;
    });
  };

  const first = setTimeout(run, options.firstAfterMs ?? REFRESH_FIRST_AFTER_MS);
  const every = setInterval(run, options.everyMs ?? REFRESH_EVERY_MS);
  first.unref();
  every.unref();

  return {
    async stop() {
      clearTimeout(first);
      clearInterval(every);
      closing.abort();
      await running;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The API

const DAY = { type: "string", pattern: DAY_PATTERN } as const;
const CURRENCY = { type: "string", pattern: "^[A-Z]{3}$" } as const;

const RATES_QUERY = { type: "object", properties: { day: DAY } } as const;

const SET_BODY = {
  type: "object",
  required: ["currency", "day", "unitsPerUsd"],
  additionalProperties: false,
  // A decimal string, never a JSON number: a number would have been through floating point already.
  properties: { currency: CURRENCY, day: DAY, unitsPerUsd: { type: "string", minLength: 1, maxLength: 32 } },
} as const;

const RESET_BODY = {
  type: "object",
  required: ["currency", "day"],
  additionalProperties: false,
  properties: { currency: CURRENCY, day: DAY },
} as const;

/** What the database refuses on its own, should a request get past the checks of the code. */
const RATE_CONSTRAINTS: Record<string, Refusal> = {
  rates_currency_fkey: badRequest(),
  rates_not_usd_check: badRequest(),
  rates_units_per_usd_check: badRequest(),
};

export type RatesRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string; fetchImpl: FetchLike };

/** The rates of the signed-in member's company. Every query here is bound to that company and to no other. */
export async function registerRates(app: FastifyInstance, options: RatesRoutesOptions) {
  const { pool, now, timeZone, fetchImpl } = options;
  const { readers, writers } = referenceGuards(app);

  const badRequestAnswer = { error: "bad_request" } as const;
  const bankUnavailable = { error: "bank_unavailable" } as const;

  /** A day a rate may be set on: a real one, and not after today. */
  const dayAllowed = (day: string, at: Date): boolean => isDay(day) && day <= businessDay(at, timeZone);
  /** A currency a rate may be set for: one the company works with now, and not the dollar. */
  const currencyAllowed = async (db: Queryable, companyId: string, currency: string, lock = ""): Promise<boolean> => {
    if (currency === "USD") return false;
    const found = await db.query<{ is_active: boolean }>(`SELECT is_active FROM company_currencies WHERE company_id = $1 AND currency_code = $2 ${lock}`, [
      companyId,
      currency,
    ]);
    return found.rows[0]?.is_active === true;
  };
  /**
   * Writes one rate as the admin of the request, in a transaction whose history names them. The currency is looked
   * at again there, under a lock: it is the same row when the rate is written.
   */
  const write = (request: FastifyRequest, reply: FastifyReply, input: { currency: string; day: string; unitsPerUsd: string; source: RateSource; at: Date }) => {
    const auth = request.auth!;
    return change(
      pool,
      request,
      reply,
      async (client) => {
        if (!(await currencyAllowed(client, auth.company.id, input.currency, "FOR SHARE"))) throw badRequest();
        return putRate(client, { ...input, companyId: auth.company.id, actor: auth.user.id });
      },
      RATE_CONSTRAINTS,
    );
  };

  app.get<{ Querystring: { day?: string } }>("/api/rates", { ...readers, schema: { querystring: RATES_QUERY } }, async (request, reply) => {
    const at = now();
    const day = request.query.day ?? businessDay(at, timeZone);
    if (!isDay(day)) return reply.code(400).send(badRequestAnswer);
    return ratesBody(pool, request.auth!.company.id, day, at);
  });

  app.put<{ Body: { currency: string; day: string; unitsPerUsd: string } }>("/api/rates", { ...writers, schema: { body: SET_BODY } }, async (request, reply) => {
    const { currency, day } = request.body;
    const at = now();
    const unitsPerUsd = parseRate(request.body.unitsPerUsd);
    if (unitsPerUsd === null || !dayAllowed(day, at)) return reply.code(400).send(badRequestAnswer);
    const rate = await write(request, reply, { currency, day, unitsPerUsd, source: "manual", at });
    if (reply.sent) return reply;
    return { rate };
  });

  // Back to the bank's rate of that day. There is no DELETE: a day that had a rate keeps one.
  app.post<{ Body: { currency: string; day: string } }>("/api/rates/reset", { ...writers, schema: { body: RESET_BODY } }, async (request, reply) => {
    const { currency, day } = request.body;
    const at = now();
    // Checked before the bank is asked: a request that could never be granted costs it nothing.
    if (!dayAllowed(day, at) || !(await currencyAllowed(pool, request.auth!.company.id, currency))) return reply.code(400).send(badRequestAnswer);
    let bank: BankRates;
    try {
      // No transaction is open while the bank is waited for.
      bank = await fetchBankRates(day, fetchImpl);
    } catch (error) {
      if (!(error instanceof BankError)) throw error;
      request.log.warn({ reason: error.code }, "Rates: the bank's rates were not read");
      return reply.code(502).send(bankUnavailable);
    }
    const unitsPerUsd = bank.unitsPerUsd.get(currency);
    // The bank answered, but has no rate of this currency.
    if (unitsPerUsd === undefined) return reply.code(502).send(bankUnavailable);
    const rate = await write(request, reply, { currency, day, unitsPerUsd, source: "cbu", at });
    if (reply.sent) return reply;
    return { rate };
  });

  app.post("/api/rates/refresh", writers, async (request, reply) => {
    const auth = request.auth!;
    const at = now();
    const day = businessDay(at, timeZone);
    try {
      await refreshCompanyRates(pool, auth.company.id, day, fetchImpl, at, auth.user.id);
    } catch (error) {
      if (!(error instanceof BankError)) throw error;
      request.log.warn({ reason: error.code }, "Rates: the bank's rates were not read");
      return reply.code(502).send(bankUnavailable);
    }
    return ratesBody(pool, auth.company.id, day, at);
  });
}
