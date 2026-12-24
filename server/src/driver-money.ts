import type pg from "pg";
import { conflict } from "./forms.js";
import { usdMinorOf } from "./journal.js";
import { NoRateError, rateOn } from "./rates.js";

/** Figures the driver's requests are weighed by: what he holds, and what an amount is worth in dollars today. */

type Queryable = pg.Pool | pg.PoolClient;

/** What a driver holds in one currency, in minor units (below zero when he spent more than he held). */
export async function heldBy(db: Queryable, companyId: string, driverId: string, currency: string): Promise<bigint> {
  const found = await db.query<{ held: string }>(
    "SELECT COALESCE(sum(amount_minor), 0)::text AS held FROM entry_lines WHERE company_id = $1 AND account = 'driver_wallet' AND driver_id = $2 AND currency_code = $3",
    [companyId, driverId, currency],
  );
  return BigInt(found.rows[0]!.held);
}

/** An amount in US cents at the reference rate of a day. 409 `no_rate` when the currency has none that early. */
export async function usdOf(db: Queryable, companyId: string, currency: string, amountMinor: bigint, day: string): Promise<bigint> {
  if (currency === "USD") return amountMinor;
  const exponent = (await db.query<{ minor_exponent: number }>("SELECT minor_exponent FROM currencies WHERE code = $1", [currency])).rows[0]!.minor_exponent;
  try {
    return usdMinorOf(amountMinor, await rateOn(db, companyId, currency, day), exponent);
  } catch (error) {
    if (error instanceof NoRateError) throw conflict("no_rate");
    throw error;
  }
}
