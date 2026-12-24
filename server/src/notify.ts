import type pg from "pg";
import { businessDay } from "./days.js";
import { usdMinorOf, type Acting, type Id, type PostedDocument } from "./journal.js";
import { NoRateError, rateOn } from "./rates.js";

/**
 * What an owner is told privately, written down where it happens (ticket 18; docs/data-model.md, 5.6). The rows of
 * `notifications` are written INSIDE the transaction of the event: cheap inserts, nothing sent. The worker of the
 * queue delivers them after the commit (notifications.ts), so an event that is rolled back tells nobody anything, and
 * a Telegram out of reach never delays or fails the request.
 *
 *   noteTripClosed(client, acting, tripId)
 *     A driver closed a trip (or somebody closed it for him), and it waits for its confirmation. Called by closing.ts.
 *
 *   noteWalletChange(client, acting, written, replaced?)
 *     Called by the journal for every document it writes (journal.ts: a new document, a correction, a reversal), so no
 *     form that moves a wallet, now or later, can forget it. When the document took money out of a driver's wallet
 *     and the wallet is worth less than nothing after it, the owners are told, once for that document. "Worth" is
 *     the figure the screens show (`netUsdMinor` of wallet.ts): every currency the driver holds at today's reference
 *     rate, summed in US cents. A minus in one currency with a wallet worth more than nothing does not count. A
 *     correction is weighed as one step: the new version against the one it replaced.
 *     DEFINED: every document that lowers the worth of the wallet and leaves it below zero is told, not only the one
 *     that crosses zero: a driver who goes on spending beyond what he was handed is news each time. A document that
 *     raises the wallet (an advance confirmed, an expense cancelled or corrected down) tells nothing, though the
 *     wallet may still be below zero after it.
 *
 * WHO IS TOLD: every active member with the role "owner" who has not switched the kind off
 * (`notification_settings`; no row means everything is on), except the member who did it himself. One event tells a
 * person once: the partial unique indexes of `notifications` keep that, and the inserts step over what is there.
 *
 * A NOTIFICATION NEVER COSTS THE EVENT. The two functions the forms call run inside a savepoint of the transaction of
 * the event. Should the writing of a notification fail (a fault of this file, a rule of the database it did not
 * foresee), the savepoint is rolled back and the event goes on and commits whole, without the notification: an expense
 * of a driver on the road is not refused because an owner could not be told of it. The failure is said on the
 * standard error of the process (a warning with the code SAFAR_NOTIFY), never to the person who made the entry.
 *
 *   note(client, acting, kind, subject)
 *     A step of a request, of money handed out or of an odometer (docs/spec.md, section 24), told to those it waits
 *     for or answers: the owners, the driver, the office members with an open desk (NOTE_AUDIENCE). A driver whose card
 *     has no account is told nothing: there is nobody to write to.
 *
 * This file is a leaf on purpose: the journal imports it, so it imports nothing that imports the forms.
 */

type SwitchedKind = "trip_closed" | "wallet_overdrawn" | "payment_overdue";
/** What a note is about: exactly one of these. */
export type NoteSubject = { tripId: Id } | { advanceId: string } | { paymentRequestId: string } | { moneyRequestId: string } | { couponRequestId: string } | { settlementId: string };
/** Who a note goes to. `giver`: the owners, and the person who handed the money out. */
type Audience = "owners" | "driver" | "office" | "giver";
/** The kinds a step of the work writes (docs/spec.md, section 24): nobody switches them off, each asks for something or answers. */
export const NOTE_AUDIENCE = {
  request_new: "owners",
  odometer_check: "owners",
  request_approved: "driver",
  request_rejected: "driver",
  advance_issued: "driver",
  trip_ready: "driver",
  trip_confirmed: "driver",
  odometer_wrong: "driver",
  money_to_give: "office",
  advance_denied: "giver",
  rest_to_take: "office",
  settlement_difference: "owners",
  settlement_taken: "driver",
  settlement_cancelled: "driver",
} as const satisfies Record<string, Audience>;
export type NoteKind = keyof typeof NOTE_AUDIENCE;
export type NotificationKind = SwitchedKind | NoteKind;

/** The column of `notification_settings` that switches a kind. Written in the code, never taken from a request. */
const SWITCH: Record<SwitchedKind, string> = { trip_closed: "trip_closed", wallet_overdrawn: "wallet_overdrawn", payment_overdue: "payment_overdue" };

type Queryable = pg.Pool | pg.PoolClient;

/** Writes a notification of a kind about a subject for every owner who wants it; answers how many rows were written. */
async function tellOwners(db: Queryable, input: { companyId: Id; kind: SwitchedKind; tripId?: Id | null; documentId?: string | null; loadId?: string | null; at: Date; actor: Id | null }): Promise<number> {
  const written = await db.query(
    `INSERT INTO notifications (company_id, user_id, kind, trip_id, document_id, load_id, next_try_at, created_at, created_by)
     SELECT m.company_id, m.user_id, $2, $3, $4, $5, $6, $6, $7
       FROM memberships m
       LEFT JOIN notification_settings s ON s.company_id = m.company_id AND s.user_id = m.user_id
      WHERE m.company_id = $1 AND m.role = 'owner' AND m.is_active
        AND COALESCE(s.${SWITCH[input.kind]}, true)
        AND m.user_id IS DISTINCT FROM $7::bigint
      ORDER BY m.user_id
     ON CONFLICT DO NOTHING`,
    [input.companyId, input.kind, input.tripId ?? null, input.documentId ?? null, input.loadId ?? null, input.at, input.actor],
  );
  return written.rowCount ?? 0;
}

/**
 * Runs the writing of a notification apart from the event it is about: inside a savepoint, so that a failure undoes
 * what the notification wrote and nothing else, and the transaction of the event goes on. See the top of this file.
 */
async function apart(client: pg.PoolClient, what: string, work: () => Promise<void>): Promise<void> {
  await client.query("SAVEPOINT safar_notify");
  try {
    await work();
  } catch (error) {
    // When this fails too the connection is gone, and with it the event: that is not the notification's doing.
    await client.query("ROLLBACK TO SAVEPOINT safar_notify");
    await client.query("RELEASE SAVEPOINT safar_notify");
    process.emitWarning(`A notification (${what}) could not be written; the entry it is about was recorded without it: ${error instanceof Error ? error.message : "unknown"}`, { code: "SAFAR_NOTIFY" });
    return;
  }
  await client.query("RELEASE SAVEPOINT safar_notify");
}

/** See the top of this file. */
export async function noteTripClosed(client: pg.PoolClient, acting: Acting, tripId: Id): Promise<void> {
  await apart(client, "trip_closed", async () => {
    await tellOwners(client, { companyId: acting.companyId, kind: "trip_closed", tripId, at: acting.at, actor: acting.actor });
  });
}

/** The members a note goes to, as a condition on `m`. `driver` is the query of the driver of the subject ($4). */
const REACHES: Record<Audience, (driver: string) => string> = {
  owners: () => "m.role = 'owner'",
  driver: (driver) => `m.role = 'driver' AND m.user_id = (SELECT dr.user_id FROM drivers dr WHERE dr.company_id = m.company_id AND dr.id = (${driver}))`,
  office: () => "m.role = 'office' AND EXISTS (SELECT 1 FROM cash_desks c WHERE c.company_id = m.company_id AND c.user_id = m.user_id AND c.is_active)",
  giver: () => "(m.role = 'owner' OR (m.role IN ('admin', 'office') AND m.user_id = (SELECT a.created_by FROM advances a WHERE a.company_id = m.company_id AND a.id = $4)))",
};
const SUBJECT = {
  tripId: { column: "trip_id", table: "trips" },
  advanceId: { column: "advance_id", table: "advances" },
  paymentRequestId: { column: "payment_request_id", table: "payment_requests" },
  moneyRequestId: { column: "money_request_id", table: "money_requests" },
  couponRequestId: { column: "coupon_request_id", table: "coupon_requests" },
  settlementId: { column: "settlement_id", table: "settlements" },
} as const;

/** See the top of this file. */
export async function note(client: pg.PoolClient, acting: Acting, kind: NoteKind, subject: NoteSubject): Promise<void> {
  const [[name, id]] = Object.entries(subject) as [[keyof typeof SUBJECT, Id]];
  const { column, table } = SUBJECT[name];
  await apart(client, kind, async () => {
    await client.query(
      `INSERT INTO notifications (company_id, user_id, kind, ${column}, next_try_at, created_at, created_by)
       SELECT m.company_id, m.user_id, $2, $4, $3, $3, $5
         FROM memberships m
        WHERE m.company_id = $1 AND m.is_active AND m.user_id IS DISTINCT FROM $5::bigint
          AND ${REACHES[NOTE_AUDIENCE[kind]](`SELECT x.driver_id FROM ${table} x WHERE x.company_id = m.company_id AND x.id = $4`)}
        ORDER BY m.user_id
       ON CONFLICT DO NOTHING`,
      [acting.companyId, kind, acting.at, id, acting.actor],
    );
  });
}

/** The balances of a driver's wallet by currency: the amounts, and what the journal carries them at. `throughSeq`: only the documents written up to that one. */
async function walletBalances(db: Queryable, companyId: Id, driverId: Id, throughSeq?: string): Promise<Array<{ currency: string; amountMinor: bigint; usdMinor: bigint }>> {
  const rows = await db.query<{ currency: string; amount_minor: string; usd_minor: string }>(
    `SELECT l.currency_code AS currency, sum(l.amount_minor)::text AS amount_minor, sum(l.usd_minor)::text AS usd_minor
       FROM entry_lines l
       ${throughSeq === undefined ? "" : "JOIN documents d ON d.id = l.document_id"}
      WHERE l.company_id = $1 AND l.account = 'driver_wallet' AND l.driver_id = $2${throughSeq === undefined ? "" : " AND d.seq <= $3"}
      GROUP BY l.currency_code`,
    throughSeq === undefined ? [companyId, driverId] : [companyId, driverId, throughSeq],
  );
  return rows.rows.map((row) => ({ currency: row.currency, amountMinor: BigInt(row.amount_minor), usdMinor: BigInt(row.usd_minor) }));
}

/** Values amounts of currencies in US cents at the reference rates of a day, as wallet.ts does for `netUsdMinor`. */
async function valuer(db: Queryable, companyId: Id, day: string, currencies: readonly string[]): Promise<(currency: string, amountMinor: bigint, carriedUsdMinor: bigint) => bigint> {
  const codes = [...new Set(currencies)].filter((code) => code !== "USD");
  const known = codes.length === 0 ? [] : (await db.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies WHERE code = ANY($1::text[])", [codes])).rows;
  const exponents = new Map(known.map((row) => [row.code, row.minor_exponent]));
  const rates = new Map<string, string | null>();
  for (const code of codes) {
    try {
      rates.set(code, await rateOn(db, companyId, code, day));
    } catch (error) {
      if (!(error instanceof NoRateError)) throw error;
      rates.set(code, null);
    }
  }
  return (currency, amountMinor, carriedUsdMinor) => {
    if (currency === "USD") return amountMinor;
    if (amountMinor === 0n) return 0n;
    const rate = rates.get(currency);
    const exponent = exponents.get(currency);
    // No rate that early (the journal posts nothing in such a currency): what the journal carries it at.
    return rate == null || exponent === undefined ? carriedUsdMinor : usdMinorOf(amountMinor, rate, exponent);
  };
}

/**
 * What the wallet of a driver is worth in US cents at the reference rates of `day`: the figure `walletsOf` shows as
 * `netUsdMinor`. With `throughSeq`, as it stood right after the document of that seq was written.
 */
export async function walletNetUsd(db: Queryable, companyId: Id, driverId: Id, day: string, throughSeq?: string): Promise<bigint> {
  const balances = await walletBalances(db, companyId, driverId, throughSeq);
  const value = await valuer(
    db,
    companyId,
    day,
    balances.map((balance) => balance.currency),
  );
  return balances.reduce((sum, balance) => sum + value(balance.currency, balance.amountMinor, balance.usdMinor), 0n);
}

/** What a document did to the wallets: per driver and currency, the amounts its lines of driver_wallet carry. */
function walletMoves(document: PostedDocument, sign: 1n | -1n, into: Map<string, Map<string, bigint>>): void {
  for (const line of document.lines) {
    if (line.account !== "driver_wallet" || line.driverId === null || line.amountMinor === 0n) continue;
    let ofDriver = into.get(line.driverId);
    if (!ofDriver) into.set(line.driverId, (ofDriver = new Map()));
    ofDriver.set(line.currency, (ofDriver.get(line.currency) ?? 0n) + sign * line.amountMinor);
  }
}

/** See the top of this file. `replaced`: the version `written` corrects, whose lines the same transaction has reversed. */
export async function noteWalletChange(client: pg.PoolClient, acting: Acting, written: PostedDocument, replaced?: PostedDocument): Promise<void> {
  const moves = new Map<string, Map<string, bigint>>();
  walletMoves(written, 1n, moves);
  if (replaced) walletMoves(replaced, -1n, moves);
  // A document that moved no wallet (most of them) costs nothing here: no query, no savepoint.
  if (moves.size === 0) return;
  const today = businessDay(acting.at, acting.timeZone);
  await apart(client, "wallet_overdrawn", async () => {
    for (const [driverId, byCurrency] of moves) {
      // Nothing left of the step in any currency: the wallet is where it was.
      if ([...byCurrency.values()].every((amount) => amount === 0n)) continue;
      const balances = await walletBalances(client, acting.companyId, driverId);
      const value = await valuer(client, acting.companyId, today, [...balances.map((balance) => balance.currency), ...byCurrency.keys()]);
      // The step itself at today's rates: a currency without a rate cannot have moved (the journal would have refused it).
      const step = [...byCurrency].reduce((sum, [currency, amount]) => sum + value(currency, amount, 0n), 0n);
      if (step >= 0n) continue;
      const net = balances.reduce((sum, balance) => sum + value(balance.currency, balance.amountMinor, balance.usdMinor), 0n);
      if (net >= 0n) continue;
      await tellOwners(client, { companyId: acting.companyId, kind: "wallet_overdrawn", documentId: written.id, at: acting.at, actor: acting.actor });
      // One row per person and document, whichever of its drivers it is about.
      return;
    }
  });
}

/**
 * The loads a client has not paid for longer than the company allows, told to the owners: a load that stands (of a
 * trip, or a debt of the day the books began), with something of it unpaid by the payments that stand, whose day is
 * more than `payment_due_days` days before `today`. Once per load and person, however often it is run. Of one company,
 * or of all (`companyId` null). Answers how many notifications were written.
 */
export async function noteOverdueLoads(db: Queryable, companyId: Id | null, today: string, at: Date): Promise<number> {
  const written = await db.query(
    `INSERT INTO notifications (company_id, user_id, kind, load_id, next_try_at, created_at)
     SELECT l.company_id, m.user_id, 'payment_overdue', l.id, $3, $3
       FROM live_loads l
       JOIN company_settings cs ON cs.company_id = l.company_id
       JOIN memberships m ON m.company_id = l.company_id AND m.role = 'owner' AND m.is_active
       LEFT JOIN notification_settings s ON s.company_id = m.company_id AND s.user_id = m.user_id
      WHERE ($1::bigint IS NULL OR l.company_id = $1)
        AND ($2::date - l.load_date) > cs.payment_due_days
        AND l.amount_minor > COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.company_id = l.company_id AND a.load_id = l.id), 0)
        AND COALESCE(s.payment_overdue, true)
      ORDER BY l.load_date, l.id, m.user_id
     ON CONFLICT DO NOTHING`,
    [companyId, today, at],
  );
  return written.rowCount ?? 0;
}
