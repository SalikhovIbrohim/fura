import type pg from "pg";
import { divide, parseDecimal } from "./rates.js";
import { idOf } from "./reference.js";

/**
 * An exchange as the API shows it: a driver gave one currency and got another, inside his wallet. It reads and
 * nothing else, and depends on no file of routes: the page of a trip, the owner's list and the driver's own list all
 * read an exchange through it. See docs/data-model.md, 5.5 and 6.
 *
 * Every figure here is exact: amounts are whole minor units, rates decimal strings, and the two rates of an exchange
 * are divisions of whole numbers rounded half up. Nothing is a JavaScript number with a fraction.
 */

/** Digits after the point of a rate of an exchange: enough to tell 12 698.41 from 12 698.42 and 0.0105 from 0.0106. */
export const RATE_PLACES = 4;

/**
 * The rate of an exchange, said as people say it: "1 `base` = `actual` `quote`" as the two amounts make it, and
 * "1 `base` = `reference` `quote`" by the reference rates the document was valued by. The dollar is the base when it
 * is one of the two; otherwise the side with the smaller amount, so the rate reads as a number above one.
 */
export type ExchangeRate = { base: string; quote: string; actual: string; reference: string };

/**
 * An exchange that the owner and the admin read. `documentId` is its current document and `docDate` the day of it.
 * `fromUsdMinor` and `toUsdMinor` are what was given and what was got in US cents at the reference rates of that day,
 * and `fxUsdMinor` the difference between them: what the exchange lost against the reference rate (above zero), or
 * gained (below). It is a cost of `trip` when the driver was on the road, of the company otherwise. `hiddenAt` is
 * filled on a cancelled one.
 */
export type Exchange = {
  id: string;
  documentId: string;
  docDate: string;
  driver: { id: number; name: string };
  trip: { id: number; number: number } | null;
  fromCurrency: string;
  fromAmountMinor: string;
  toCurrency: string;
  toAmountMinor: string;
  fromUsdMinor: string;
  toUsdMinor: string;
  fxUsdMinor: string;
  rate: ExchangeRate;
  createdAt: string;
  createdBy: string | null;
  hiddenAt: string | null;
};

type Queryable = pg.Pool | pg.PoolClient;

export type ExchangeRow = {
  id: string;
  document_id: string;
  doc_date: string;
  seq: string;
  hidden_at: Date | null;
  driver_id: string;
  driver_name: string;
  trip_id: string | null;
  trip_number: number | null;
  trip_status: string | null;
  from_currency: string;
  from_amount_minor: string;
  from_exponent: number;
  from_rate: string;
  from_usd_minor: string;
  to_currency: string;
  to_amount_minor: string;
  to_exponent: number;
  to_rate: string;
  to_usd_minor: string;
  fx_usd_minor: string;
  created_at: Date;
  created_by_name: string | null;
};

/**
 * The exchanges of a company ($1): `x` the form, `d` its current document, `dr` the driver, `t` the trip. The rates
 * and the US cents are those of the two wallet lines of the document itself: what it was valued by.
 */
const EXCHANGES_SQL = `
  SELECT x.id, x.document_id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.seq, d.hidden_at,
         x.driver_id, dr.name AS driver_name, x.trip_id, t.number AS trip_number, t.status AS trip_status,
         x.from_currency, x.from_amount_minor::text AS from_amount_minor, fc.minor_exponent AS from_exponent,
         given.units_per_usd::text AS from_rate, (-given.usd_minor)::text AS from_usd_minor,
         x.to_currency, x.to_amount_minor::text AS to_amount_minor, tc.minor_exponent AS to_exponent,
         got.units_per_usd::text AS to_rate, got.usd_minor::text AS to_usd_minor,
         (SELECT COALESCE(sum(l.usd_minor), 0)::text FROM entry_lines l WHERE l.document_id = x.document_id AND l.account = 'fx_difference') AS fx_usd_minor,
         x.created_at, author.name AS created_by_name
    FROM exchanges x
    JOIN documents d ON d.company_id = x.company_id AND d.id = x.document_id
    JOIN drivers dr ON dr.company_id = x.company_id AND dr.id = x.driver_id
    JOIN currencies fc ON fc.code = x.from_currency
    JOIN currencies tc ON tc.code = x.to_currency
    JOIN LATERAL (
           SELECT l.units_per_usd, l.usd_minor FROM entry_lines l
            WHERE l.document_id = x.document_id AND l.account = 'driver_wallet' AND l.amount_minor < 0 ORDER BY l.id LIMIT 1
         ) given ON true
    JOIN LATERAL (
           SELECT l.units_per_usd, l.usd_minor FROM entry_lines l
            WHERE l.document_id = x.document_id AND l.account = 'driver_wallet' AND l.amount_minor > 0 ORDER BY l.id LIMIT 1
         ) got ON true
    LEFT JOIN trips t ON t.company_id = x.company_id AND t.id = x.trip_id
    LEFT JOIN memberships author ON author.company_id = x.company_id AND author.user_id = x.created_by
   WHERE x.company_id = $1`;

/** The exchanges a condition picks; `where` is SQL over the aliases above, its parameters numbered from $2. */
export async function exchangesWhere(db: Queryable, companyId: string, where: string, params: readonly unknown[] = [], tail = ""): Promise<ExchangeRow[]> {
  return (await db.query<ExchangeRow>(`${EXCHANGES_SQL}${where === "" ? "" : ` AND ${where}`} ${tail}`, [companyId, ...params])).rows;
}

/** The exchanges of a trip that stand, in the order they happened: what the page of the trip lists. */
export const tripExchanges = (db: Queryable, companyId: string, tripId: string | number): Promise<ExchangeRow[]> =>
  exchangesWhere(db, companyId, "x.trip_id = $2 AND d.hidden_at IS NULL", [tripId], "ORDER BY d.doc_date, d.seq");

export const exchangeRowOf = async (db: Queryable, companyId: string, id: string): Promise<ExchangeRow | undefined> => (await exchangesWhere(db, companyId, "x.id = $2", [id]))[0];

/** A whole number over a whole number with `places` digits after the point, rounded half up, as a decimal string. */
function ratio(numerator: bigint, denominator: bigint, places: number): string {
  const scaled = divide({ digits: numerator, scale: 0 }, { digits: denominator, scale: 0 }, places);
  const digits = scaled.toString().padStart(places + 1, "0");
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** One side of an exchange: the currency, its amount in minor units, its digits after the point and its reference rate. */
export type ExchangeSide = { currency: string; amountMinor: bigint; exponent: number; unitsPerUsd: string };

/**
 * The rate of an exchange: see `ExchangeRate`. The amounts are brought to units of one size first (minor units of a
 * currency with as many digits as the longer of the two), so a currency without cents and one with them compare as
 * they should. The reference rate of the pair is the rate of the quote over the rate of the base (units per dollar).
 */
export function exchangeRate(given: ExchangeSide, got: ExchangeSide): ExchangeRate {
  const givenUnits = given.amountMinor * 10n ** BigInt(got.exponent);
  const gotUnits = got.amountMinor * 10n ** BigInt(given.exponent);
  const givenIsBase = given.currency === "USD" || (got.currency !== "USD" && givenUnits <= gotUnits);
  const [base, quote] = givenIsBase ? [given, got] : [got, given];
  const [baseUnits, quoteUnits] = givenIsBase ? [givenUnits, gotUnits] : [gotUnits, givenUnits];
  const [baseRate, quoteRate] = [parseDecimal(base.unitsPerUsd)!, parseDecimal(quote.unitsPerUsd)!];
  const reference = divide(quoteRate, baseRate, RATE_PLACES).toString().padStart(RATE_PLACES + 1, "0");
  return {
    base: base.currency,
    quote: quote.currency,
    actual: ratio(quoteUnits, baseUnits, RATE_PLACES),
    reference: `${reference.slice(0, -RATE_PLACES)}.${reference.slice(-RATE_PLACES)}`,
  };
}

export const rateOfRow = (row: ExchangeRow): ExchangeRate =>
  exchangeRate(
    { currency: row.from_currency, amountMinor: BigInt(row.from_amount_minor), exponent: row.from_exponent, unitsPerUsd: row.from_rate },
    { currency: row.to_currency, amountMinor: BigInt(row.to_amount_minor), exponent: row.to_exponent, unitsPerUsd: row.to_rate },
  );

export const toExchange = (row: ExchangeRow): Exchange => ({
  id: row.id,
  documentId: row.document_id,
  docDate: row.doc_date,
  driver: { id: idOf(row.driver_id), name: row.driver_name },
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  fromCurrency: row.from_currency,
  fromAmountMinor: row.from_amount_minor,
  toCurrency: row.to_currency,
  toAmountMinor: row.to_amount_minor,
  fromUsdMinor: row.from_usd_minor,
  toUsdMinor: row.to_usd_minor,
  fxUsdMinor: row.fx_usd_minor,
  rate: rateOfRow(row),
  createdAt: row.created_at.toISOString(),
  createdBy: row.created_by_name,
  hiddenAt: row.hidden_at?.toISOString() ?? null,
});
