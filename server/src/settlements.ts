import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pendingClaimOf } from "./driver-money.js";
import { businessDay } from "./days.js";
import { conflict, requireCurrency } from "./forms.js";
import { postDocument, reverseDocument, usdMinorOf, type Acting, type DocumentKind, type LineInput } from "./journal.js";
import { note } from "./notify.js";
import { NoRateError, rateOn } from "./rates.js";
import { Refusal, badRequest, idOf, notFound } from "./reference.js";

/**
 * The settlement with a driver at the end of a trip (docs/spec.md, section 25; docs/data-model.md, 5.4 and 5.5;
 * migration 0027). The routes are in settlement-routes.ts.
 *
 * WHAT HE OWES (`standingOf`). What is left in his wallet. A minus in one currency is first closed by what is left of
 * another at the reference rate of the day, dollars first (`setOff`): −10 100 RUB and 140 USD is 40 USD to hand over,
 * so the money goes one way only. What is left after that is handed over (above zero) or paid back to him (below).
 *
 * MONEY FOR THE NEXT TRIP. A driver may be handed money for the next trip, and spend it there, before the trip he came
 * back from is confirmed. Once a settlement stands and he has the next trip, an advance issued or confirmed after it,
 * and whatever he enters on a trip that was still open then, are not what he owes for the last one. When that next
 * trip is closed in its turn, everything in the wallet is to be settled again.
 *
 * WHAT DOES NOT ADD UP. A rest worth less than a dollar goes to the exchange difference by itself. More waits for the
 * owner (`needs_decision`), who puts it on the trip or on the salary; until then the trip is not confirmed. What he
 * decides about is what the wallet shows then, so an expense corrected meanwhile is taken into account.
 *
 * THE ORDER OF THE LOCKS: the driver (FOR NO KEY UPDATE: every form that moves his wallet holds that row FOR SHARE),
 * then the settlement, then the documents.
 */

type Queryable = pg.Pool | pg.PoolClient;

export type Money = { currency: string; amountMinor: string };
/** Amounts by currency, none of them zero. */
export type Amounts = Map<string, bigint>;

/** A rest worth less than this (a dollar) is an exchange difference and asks nobody. */
export const SMALL_USD_MINOR = 100n;

const abs = (value: bigint): bigint => (value < 0n ? -value : value);
const dollarFirst = (a: string, b: string): number => Number(b === "USD") - Number(a === "USD") || a.localeCompare(b);

export const moneyOf = (amounts: Amounts): Money[] => [...amounts].sort(([a], [b]) => dollarFirst(a, b)).map(([currency, amount]) => ({ currency, amountMinor: amount.toString() }));

/** Amounts of a request: every currency once. */
export function amountsOf(list: readonly Money[]): Amounts {
  const amounts: Amounts = new Map(list.map((item) => [item.currency, BigInt(item.amountMinor)]));
  if (amounts.size !== list.length) throw badRequest();
  return amounts;
}

const same = (a: Amounts, b: Amounts): boolean => a.size === b.size && [...a].every(([currency, amount]) => b.get(currency) === amount);

/** The reference rates of one day, for amounts in any currency of the company. */
export class DayRates {
  private constructor(private readonly rates: Map<string, { unitsPerUsd: string; exponent: number }>) {}

  static async of(db: Queryable, companyId: string, day: string, currencies: Iterable<string>): Promise<DayRates> {
    const codes = [...new Set(currencies)];
    const known = await db.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies WHERE code = ANY($1::text[])", [codes]);
    const rates = new Map<string, { unitsPerUsd: string; exponent: number }>();
    for (const { code, minor_exponent: exponent } of known.rows) {
      try {
        rates.set(code, { unitsPerUsd: code === "USD" ? "1" : await rateOn(db, companyId, code, day), exponent });
      } catch (error) {
        if (!(error instanceof NoRateError)) throw error;
      }
    }
    return new DayRates(rates);
  }

  has(currency: string): boolean {
    return this.rates.has(currency);
  }

  private get(currency: string): { unitsPerUsd: string; exponent: number } {
    const rate = this.rates.get(currency);
    if (!rate) throw conflict("no_rate");
    return rate;
  }

  perUsd(currency: string): string {
    return this.get(currency).unitsPerUsd;
  }

  toUsd(currency: string, amount: bigint): bigint {
    const { unitsPerUsd, exponent } = this.get(currency);
    return currency === "USD" ? amount : usdMinorOf(amount, unitsPerUsd, exponent);
  }

  /** US cents (above zero) in a currency: whole units of it, because nobody hands over tiyins. Dollars keep their cents. */
  fromUsd(currency: string, cents: bigint): bigint {
    if (currency === "USD") return cents;
    const { unitsPerUsd, exponent } = this.get(currency);
    const [whole, fraction = ""] = unitsPerUsd.split(".");
    const rate = BigInt(whole! + fraction.padEnd(8, "0").slice(0, 8));
    const divisor = 100n * 10n ** 8n;
    return ((2n * cents * rate + divisor) / (2n * divisor)) * 10n ** BigInt(exponent);
  }

  total(amounts: Amounts): bigint {
    return [...amounts].reduce((sum, [currency, amount]) => sum + this.toUsd(currency, amount), 0n);
  }

  /** Without what is worth less than half a cent: the journal takes no such line. */
  worth(amounts: Amounts): Amounts {
    return new Map([...amounts].filter(([currency, amount]) => amount !== 0n && this.toUsd(currency, amount) !== 0n));
  }
}

/** Closes every minus by what is left of the other currencies, dollars first: see the top of this file. */
export function setOff(amounts: Amounts, rates: DayRates): Amounts {
  const left = new Map(amounts);
  for (const short of [...left.keys()].filter((currency) => left.get(currency)! < 0n).sort(dollarFirst)) {
    const over = [...left.keys()].filter((currency) => left.get(currency)! > 0n).sort((a, b) => Number(b === "USD") - Number(a === "USD") || Number(rates.toUsd(b, left.get(b)!) - rates.toUsd(a, left.get(a)!)));
    for (const currency of over) {
      const need = rates.toUsd(short, -left.get(short)!);
      if (need <= 0n) break;
      const held = left.get(currency)!;
      const have = rates.toUsd(currency, held);
      if (have >= need) {
        const give = rates.fromUsd(currency, need);
        left.set(currency, held - (give < held ? give : held));
        left.set(short, 0n);
      } else {
        const got = rates.fromUsd(short, have);
        left.set(currency, 0n);
        left.set(short, got < -left.get(short)! ? left.get(short)! + got : 0n);
      }
    }
  }
  return rates.worth(left);
}

// ---------------------------------------------------------------------------------------------------------------
// Where the settlement with a driver stands

type LastSettlement = { id: string; through_seq: string; created_at: Date; trip_id: string | null; waits: boolean; decision: string | null };

export type Standing = {
  /** What is in the wallet and belongs to the settlement, as it is. */
  wallet: Amounts;
  /** The same after the set-off. Above zero he hands it over, below zero he is paid. */
  due: Amounts;
  /** Money handed to him waits for his "received". */
  pending: boolean;
  /** He is back from a trip that is not confirmed, or has no trip at all. */
  back: boolean;
  /** The trip he is back from: the last one closed. */
  trip: { id: string; number: number; truckId: string } | null;
  /** The difference that waits for the owner, when one does. */
  waiting: { settlementId: string; wallet: Amounts } | null;
  rates: DayRates;
};

/** The sum of an account of a driver by currency; with `since`, without the money of the next trip (see the top of this file). */
async function balances(db: Queryable, companyId: string, driverId: string, account: "driver_wallet" | "advance_pending", since: LastSettlement | null): Promise<Amounts> {
  const rows = await db.query<{ currency: string; amount: string }>(
    `SELECT l.currency_code AS currency, sum(l.amount_minor)::text AS amount
       FROM entry_lines l
       JOIN documents d ON d.id = l.document_id
       LEFT JOIN documents r ON r.id = d.reverses_document_id
       LEFT JOIN trips t ON t.company_id = d.company_id AND t.id = COALESCE(r.trip_id, d.trip_id)
      WHERE l.company_id = $1 AND l.driver_id = $2 AND l.account = $3
        AND ($4::bigint IS NULL OR COALESCE(r.seq, d.seq) <= $4::bigint
             OR NOT (COALESCE(r.kind, d.kind) IN ('advance_issue', 'advance_confirm') OR (t.id IS NOT NULL AND (t.closed_at IS NULL OR t.closed_at > $5::timestamptz))))
      GROUP BY l.currency_code HAVING sum(l.amount_minor) <> 0`,
    [companyId, driverId, account, since?.through_seq ?? null, since?.created_at ?? null],
  );
  return new Map(rows.rows.map((row) => [row.currency, BigInt(row.amount)]));
}

export async function standingOf(db: Queryable, companyId: string, driverId: string, today: string): Promise<Standing> {
  // A database that has no settlements yet (it is being updated): nobody has been settled with.
  const there = (await db.query<{ there: boolean }>("SELECT to_regclass('settlements') IS NOT NULL AS there")).rows[0]!.there;
  const last =
    !there ? null : (
      await db.query<LastSettlement>(
        `SELECT id, through_seq::text AS through_seq, created_at, trip_id, decision, needs_decision AND decision IS NULL AS waits
           FROM settlements WHERE company_id = $1 AND driver_id = $2 AND cancelled_at IS NULL ORDER BY through_seq DESC LIMIT 1`,
        [companyId, driverId],
      )
    ).rows[0] ?? null;
  const trips = (
    await db.query<{ open: boolean; closed: boolean; closed_since: boolean }>(
      `SELECT COALESCE(bool_or(status IN ('created', 'in_transit')), false) AS open, COALESCE(bool_or(status = 'closed_by_driver'), false) AS closed,
              COALESCE(bool_or(closed_at > $3::timestamptz), false) AS closed_since
         FROM trips WHERE company_id = $1 AND driver_id = $2`,
      [companyId, driverId, last?.created_at ?? null],
    )
  ).rows[0]!;
  const trip = (
    await db.query<{ id: string; number: number; truck_id: string }>(
      "SELECT id, number, truck_id FROM trips WHERE company_id = $1 AND driver_id = $2 AND status IN ('closed_by_driver', 'confirmed') ORDER BY (status = 'closed_by_driver') DESC, number DESC LIMIT 1",
      [companyId, driverId],
    )
  ).rows[0];
  const since = last !== null && trips.open && !trips.closed_since ? last : null;
  const [held, own, pending] = [await balances(db, companyId, driverId, "driver_wallet", since), last?.waits ? await balances(db, companyId, driverId, "driver_wallet", last) : null, await balances(db, companyId, driverId, "advance_pending", since)];
  const rates = await DayRates.of(db, companyId, today, ["USD", ...held.keys(), ...(own?.keys() ?? [])]);
  const wallet = rates.worth(held);
  const difference = own && rates.worth(own);
  return {
    wallet,
    due: setOff(wallet, rates),
    pending: pending.size > 0,
    back: trips.closed || !trips.open,
    trip: trip ? { id: trip.id, number: trip.number, truckId: trip.truck_id } : null,
    // A correction may have made it even: then there is nothing to decide.
    waiting: difference && difference.size > 0 ? { settlementId: last!.id, wallet: difference } : null,
    rates,
  };
}

/** Holds the driver: his wallet does not move until the transaction ends. 404 for a driver of another company. */
export async function lockDriver(client: pg.PoolClient, companyId: string, driverId: string | number): Promise<void> {
  const found = await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [companyId, driverId]);
  if (found.rowCount !== 1) throw notFound();
}

/** What a settlement of either kind asks for: he is back, nothing of his waits, and the wallet is what the screen showed. */
export async function requireReady(client: pg.PoolClient, companyId: string, driverId: string, today: string, seen: readonly Money[]): Promise<Standing> {
  const standing = await standingOf(client, companyId, driverId, today);
  if (standing.waiting) throw conflict("difference_waits");
  if (!standing.back) throw conflict("wrong_status");
  if (await pendingClaimOf(client, companyId, driverId)) throw conflict("claim_pending");
  if (standing.pending) throw conflict("advance_pending");
  if (!same(standing.wallet, amountsOf(seen))) throw conflict("wallet_changed");
  if (standing.due.size === 0 && standing.wallet.size === 0) throw conflict("nothing_to_settle");
  return standing;
}

// ---------------------------------------------------------------------------------------------------------------
// What a settlement writes

type Written = { documentId: string; kind: "wallet_return" | "wallet_setoff" | "wallet_difference" };
type Place = { id: string; truckId: string } | null;

async function post(client: pg.PoolClient, acting: Acting, kind: Written["kind"], place: Place, lines: LineInput[]): Promise<Written> {
  const documentId = randomUUID();
  // What the wallet comes to on the way is nobody's overspending: the owner is told of the settlement itself.
  await postDocument(client, { ...acting, id: documentId, kind: kind satisfies DocumentKind, docDate: businessDay(acting.at, acting.timeZone), tripId: place?.id ?? null, truckId: place?.truckId ?? null, tellOverdrawn: false, lines });
  return { documentId, kind };
}

/** The document that brings the wallet from one state to another without any money: the set-off and the small rest. Null when they are the same. */
async function postSetOff(client: pg.PoolClient, acting: Acting, place: Place, driverId: string, from: Amounts, to: Amounts, rates: DayRates): Promise<Written | null> {
  const moves = rates.worth(new Map([...new Set([...from.keys(), ...to.keys()])].map((currency) => [currency, (to.get(currency) ?? 0n) - (from.get(currency) ?? 0n)])));
  if (moves.size === 0) return null;
  return post(client, acting, "wallet_setoff", place, [
    ...moneyOf(moves).map((move): LineInput => ({ account: "driver_wallet", currency: move.currency, amountMinor: move.amountMinor, driverId })),
    // What the rates of whole units leave over: cents, of the company.
    { account: "fx_difference", currency: "USD", balancing: true },
  ]);
}

async function store(client: pg.PoolClient, acting: Acting, row: { id: string; driverId: string; trip: Place; throughSeq: string; needsDecision: boolean; advanceId?: string }, written: readonly (Written | null)[]): Promise<void> {
  await client.query(
    `INSERT INTO settlements (id, company_id, driver_id, trip_id, through_seq, needs_decision, advance_id, created_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [row.id, acting.companyId, row.driverId, row.trip?.id ?? null, row.throughSeq, row.needsDecision, row.advanceId ?? null, acting.at, acting.actor],
  );
  await link(client, acting, row.id, written);
}

async function link(client: pg.PoolClient, acting: Acting, settlementId: string, written: readonly (Written | null)[]): Promise<void> {
  for (const document of written) {
    if (document) await client.query("INSERT INTO settlement_documents (document_id, company_id, settlement_id, doc_kind) VALUES ($1, $2, $3, $4)", [document.documentId, acting.companyId, settlementId, document.kind]);
  }
}

/** The last document of the company's journal: what is written later is after the settlement. */
const lastSeq = async (client: pg.PoolClient, companyId: string): Promise<string> => (await client.query<{ seq: string }>("SELECT COALESCE(max(seq), 0)::text AS seq FROM documents WHERE company_id = $1", [companyId])).rows[0]!.seq;

export type TakeBody = { id: string; driverId: number; wallet: Money[]; received?: Money[] };

/**
 * The money is on the table: what was brought goes to the desk of who takes it, the set-off is written, and a
 * difference worth a dollar or more waits for the owner. Without `received` he brought exactly what was due. True
 * when this call wrote it; the same id again is answered with what stands.
 */
export async function takeRest(client: pg.PoolClient, acting: Acting, body: TakeBody): Promise<boolean> {
  const companyId = String(acting.companyId);
  const driverId = String(body.driverId);
  await lockDriver(client, companyId, driverId);
  const again = await client.query<{ company_id: string; driver_id: string }>("SELECT company_id, driver_id FROM settlements WHERE id = $1", [body.id]);
  if (again.rows[0]) {
    if (again.rows[0].company_id !== companyId || again.rows[0].driver_id !== driverId) throw conflict("id_conflict");
    return false;
  }
  const { wallet, due, trip, rates: known } = await requireReady(client, companyId, driverId, businessDay(acting.at, acting.timeZone), body.wallet);
  const expected: Amounts = new Map([...due].filter(([, amount]) => amount > 0n));
  // He is owed, not owing: that is a payment to him (settlement-routes.ts, top-ups).
  if (due.size > 0 && expected.size === 0) throw conflict("nothing_to_settle");
  const received = body.received === undefined ? expected : amountsOf(body.received);
  if (body.received !== undefined) for (const currency of received.keys()) await requireCurrency(client, companyId, currency);
  const rates = [...received.keys()].every((currency) => known.has(currency)) ? known : await DayRates.of(client, companyId, businessDay(acting.at, acting.timeZone), ["USD", ...wallet.keys(), ...received.keys()]);

  const left: Amounts = new Map(wallet);
  for (const [currency, amount] of received) left.set(currency, (left.get(currency) ?? 0n) - amount);
  let rest = setOff(left, rates);
  if (abs(rates.total(rest)) < SMALL_USD_MINOR) rest = new Map();

  const throughSeq = await lastSeq(client, companyId);
  const written: (Written | null)[] = [];
  for (const { currency, amountMinor } of moneyOf(received)) {
    written.push(
      await post(client, acting, "wallet_return", trip, [
        { account: "cash", currency, amountMinor },
        { account: "driver_wallet", currency, amountMinor: -BigInt(amountMinor), driverId },
      ]),
    );
  }
  written.push(await postSetOff(client, acting, trip, driverId, left, rest, rates));
  await store(client, acting, { id: body.id, driverId, trip, throughSeq, needsDecision: rest.size > 0 }, written);
  if (received.size > 0) await note(client, acting, "settlement_taken", { settlementId: body.id });
  if (rest.size > 0) await note(client, acting, "settlement_difference", { settlementId: body.id });
  return true;
}

/**
 * The driver has confirmed the money that pays him back (advances.ts): the wallet is closed, in whatever currency he
 * was paid. When it does not come out even (an entry was corrected meanwhile), nothing is written and he is settled
 * with again.
 */
export async function closeAfterTopUp(client: pg.PoolClient, acting: Acting, driverId: string, advanceId: string): Promise<void> {
  const companyId = String(acting.companyId);
  await lockDriver(client, companyId, driverId);
  const { wallet, due, trip, rates, waiting } = await standingOf(client, companyId, driverId, businessDay(acting.at, acting.timeZone));
  if (waiting || abs(rates.total(due)) >= SMALL_USD_MINOR) return;
  const throughSeq = await lastSeq(client, companyId);
  const written = await postSetOff(client, acting, trip, driverId, wallet, new Map(), rates);
  await store(client, acting, { id: randomUUID(), driverId, trip, throughSeq, needsDecision: false, advanceId }, [written]);
}

/** The category of what a driver did not bring back: made the first time a company needs it. */
async function shortageCategory(client: pg.PoolClient, acting: Acting): Promise<string> {
  await client.query(
    `INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof, system_code, created_at, created_by)
     VALUES ($1, 'Недостача', 'Kamomad', false, false, true, false, false, 'none', 'shortage', $2, $3)
     ON CONFLICT ON CONSTRAINT expense_categories_system_code_key DO NOTHING`,
    [acting.companyId, acting.at, acting.actor],
  );
  return (await client.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'shortage'", [acting.companyId])).rows[0]!.id;
}

type StoredSettlement = { id: string; driver_id: string; trip_id: string | null; trip_number: number | null; truck_id: string | null; needs_decision: boolean; decision: "trip" | "salary" | null; cancelled_at: Date | null; created_at: Date; created_by: string | null; advance_id: string | null; confirmed_at: Date | null };

/** A settlement, held with its driver. 404 for one of another company. */
async function lockSettlement(client: pg.PoolClient, companyId: string, id: string): Promise<StoredSettlement> {
  const driver = await client.query<{ driver_id: string }>("SELECT driver_id FROM settlements WHERE company_id = $1 AND id = $2", [companyId, id]);
  if (!driver.rows[0]) throw notFound();
  await lockDriver(client, companyId, driver.rows[0].driver_id);
  return (
    await client.query<StoredSettlement>(
      `SELECT s.id, s.driver_id, s.trip_id, t.number AS trip_number, t.truck_id, s.needs_decision, s.decision, s.cancelled_at, s.created_at, s.created_by, s.advance_id, t.confirmed_at
         FROM settlements s LEFT JOIN trips t ON t.company_id = s.company_id AND t.id = s.trip_id
        WHERE s.company_id = $1 AND s.id = $2 FOR UPDATE OF s`,
      [companyId, id],
    )
  ).rows[0]!;
}

/** The owner says where a difference goes: on the trip, or on the salary. Decided once; the same decision again writes nothing. */
export async function decideDifference(client: pg.PoolClient, acting: Acting, id: string, body: { decision: "trip" | "salary"; wallet: Money[] }): Promise<void> {
  const companyId = String(acting.companyId);
  const stored = await lockSettlement(client, companyId, id);
  if (stored.decision !== null && stored.decision === body.decision) return;
  if (stored.decision !== null) throw conflict("already_decided");
  if (!stored.needs_decision || stored.cancelled_at !== null) throw conflict("wrong_status");
  const { waiting, rates } = await standingOf(client, companyId, stored.driver_id, businessDay(acting.at, acting.timeZone));
  if (waiting?.settlementId !== id || !same(waiting.wallet, amountsOf(body.wallet))) throw conflict("wallet_changed");
  const place: Place = stored.trip_id === null ? null : { id: stored.trip_id, truckId: stored.truck_id! };
  if (body.decision === "trip" && !place) throw conflict("no_trip");

  const difference = setOff(waiting.wallet, rates);
  const written: (Written | null)[] = [await postSetOff(client, acting, place, stored.driver_id, waiting.wallet, difference, rates)];
  for (const { currency, amountMinor } of moneyOf(difference)) {
    const amount = BigInt(amountMinor);
    const other: LineInput =
      body.decision === "salary"
        ? { account: "driver_payable", currency: "USD", balancing: true, driverId: stored.driver_id }
        : amount > 0n
          ? { account: "expense", currency: "USD", balancing: true, categoryId: await shortageCategory(client, acting), tripId: place!.id, truckId: place!.truckId }
          : { account: "income", currency: "USD", balancing: true, tripId: place!.id, truckId: place!.truckId };
    written.push(await post(client, acting, "wallet_difference", place, [other, { account: "driver_wallet", currency, amountMinor: -amount, driverId: stored.driver_id }]));
  }
  await client.query("UPDATE settlements SET decision = $3, decided_at = $4, decided_by = $5 WHERE company_id = $1 AND id = $2", [companyId, id, body.decision, acting.at, acting.actor]);
  await link(client, acting, id, written);
}

/** Takes back everything a settlement wrote, the decision of the owner with it. */
async function undo(client: pg.PoolClient, acting: Acting, id: string): Promise<void> {
  const documents = await client.query<{ document_id: string }>(
    "SELECT sd.document_id FROM settlement_documents sd JOIN documents d ON d.id = sd.document_id WHERE sd.company_id = $1 AND sd.settlement_id = $2 ORDER BY d.seq DESC",
    [acting.companyId, id],
  );
  for (const { document_id: documentId } of documents.rows) await reverseDocument(client, { ...acting, documentId });
  await client.query("UPDATE settlements SET cancelled_at = $3, cancelled_by = $4 WHERE company_id = $1 AND id = $2", [acting.companyId, id, acting.at, acting.actor]);
}

/**
 * The money was not taken after all (or the sums were wrong): everything is reversed, the money is in the wallet and
 * the driver is told. By who took it, the owner or the admin, until the trip is confirmed. Cancelled already: nothing.
 */
export async function cancelSettlement(client: pg.PoolClient, acting: Acting, id: string, keeper: boolean): Promise<void> {
  const companyId = String(acting.companyId);
  const stored = await lockSettlement(client, companyId, id);
  if (!keeper && stored.created_by !== String(acting.actor)) throw new Refusal(403, "forbidden");
  if (stored.cancelled_at !== null) return;
  if (stored.confirmed_at !== null && stored.confirmed_at >= stored.created_at) throw conflict("already_confirmed");
  // What was paid back to him and confirmed by him is an advance: the admin takes its confirmation back.
  if (stored.advance_id !== null) throw conflict("wrong_status");
  const later = await client.query("SELECT 1 FROM settlements o JOIN settlements s ON s.company_id = o.company_id AND s.driver_id = o.driver_id AND o.through_seq > s.through_seq WHERE s.company_id = $1 AND s.id = $2 AND o.cancelled_at IS NULL LIMIT 1", [companyId, id]);
  if (later.rowCount !== 0) throw conflict("wrong_status");
  await undo(client, acting, id);
  await note(client, acting, "settlement_cancelled", { settlementId: id });
}

/** The confirmation of an advance is taken back (advances.ts): what it closed is open again. */
export async function reopenAfterTopUp(client: pg.PoolClient, acting: Acting, advanceId: string): Promise<void> {
  const found = await client.query<{ id: string }>("SELECT id FROM settlements WHERE company_id = $1 AND advance_id = $2 AND cancelled_at IS NULL", [acting.companyId, advanceId]);
  if (found.rows[0]) await undo(client, acting, found.rows[0].id);
}

/** Whether the company works in rounds from Tashkent to Tashkent (company_settings.round_trips). */
export async function roundTrips(db: Queryable, companyId: string | number): Promise<boolean> {
  // Read through the row as JSON: a server started against a database that is still being migrated (the tests of the
  // migrations do it) finds no such column, and that is a company that does not work in rounds yet.
  return (await db.query<{ round_trips: boolean | null }>("SELECT (to_jsonb(s) ->> 'round_trips')::boolean AS round_trips FROM company_settings s WHERE company_id = $1", [companyId])).rows[0]?.round_trips ?? false;
}

/** Before a trip is confirmed: nothing of the driver's is left to settle. `whole`: the company works in rounds, and the wallet has to be empty. */
export async function requireSettled(client: pg.PoolClient, companyId: string, driverId: string, today: string, whole: boolean): Promise<void> {
  const standing = await standingOf(client, companyId, driverId, today);
  if (standing.waiting) throw conflict("difference_waits");
  if (whole && (standing.wallet.size > 0 || standing.pending)) throw conflict("wallet_not_settled");
}

// ---------------------------------------------------------------------------------------------------------------
// What the screens show

/** The next step of a driver who is back, as his card of the finished trip says it. */
export type DriverStep = {
  step: "give" | "paid" | "receive" | "decision" | "done";
  /** What he hands over or is paid, or by how much it did not add up: amounts above zero. */
  money: Money[];
  /** Of a difference: he brought less than he held. */
  less: boolean;
  /** Whom he hands it to, when there is one person who does it. */
  person: string | null;
};

const positive = (amounts: Amounts): Money[] => moneyOf(new Map([...amounts].map(([currency, amount]) => [currency, abs(amount)])));

/** Who takes and hands out money: the only member of the office with a desk, or the only owner when there is no such desk. */
async function giverOf(db: Queryable, companyId: string): Promise<string | null> {
  // A database that is still being updated may have no desks yet.
  const desks = (await db.query<{ there: boolean }>("SELECT to_regclass('cash_desks') IS NOT NULL AS there")).rows[0]!.there;
  const office = !desks ? { rows: [] } : await db.query<{ name: string }>("SELECT m.name FROM cash_desks c JOIN memberships m ON m.company_id = c.company_id AND m.user_id = c.user_id WHERE c.company_id = $1 AND c.is_active AND m.is_active AND m.role = 'office'", [companyId]);
  const people = office.rows.length > 0 ? office.rows : (await db.query<{ name: string }>("SELECT name FROM memberships WHERE company_id = $1 AND role = 'owner' AND is_active", [companyId])).rows;
  return people.length === 1 ? people[0]!.name : null;
}

export async function driverStep(db: Queryable, companyId: string, driverId: string, today: string): Promise<DriverStep> {
  const { waiting, pending, due, rates } = await standingOf(db, companyId, driverId, today);
  const person = await giverOf(db, companyId);
  if (waiting) {
    const difference = setOff(waiting.wallet, rates);
    return { step: "decision", money: positive(difference), less: rates.total(difference) > 0n, person };
  }
  if (pending) return { step: "receive", money: [], less: false, person };
  if (due.size === 0) return { step: "done", money: [], less: false, person };
  const plus: Amounts = new Map([...due].filter(([, amount]) => amount > 0n));
  return plus.size > 0 ? { step: "give", money: moneyOf(plus), less: false, person } : { step: "paid", money: positive(due), less: false, person };
}

type Party = { driver: { id: number; name: string }; trip: { id: number; number: number } | null };
export type SettlementTask = Party & { kind: "take" | "topup"; wallet: Money[]; money: Money[]; /** Of a payment to him: the whole of it in each currency in use. */ topUps: Money[] };
export type SettlementDifference = Party & { settlementId: string; wallet: Money[]; money: Money[]; less: boolean };
export type TakenSettlement = Party & { id: string; received: Money[]; takenAt: string; takenBy: string | null; mine: boolean };

/** `rates`: units of each currency in use per dollar today, for the difference a form shows while the sums are typed. */
export type SettlementBoard = { rates: { currency: string; unitsPerUsd: string }[]; tasks: SettlementTask[]; differences: SettlementDifference[]; taken: TakenSettlement[] };

/** Everything about settlements that somebody has to act on, and what was taken and can still be cancelled. */
export async function settlementBoard(db: Queryable, companyId: string, today: string, viewer: string): Promise<SettlementBoard> {
  const drivers = await db.query<{ id: string; name: string }>(
    `SELECT d.id, d.name FROM drivers d
      WHERE d.company_id = $1 AND d.id IN (SELECT l.driver_id FROM entry_lines l WHERE l.company_id = $1 AND l.account = 'driver_wallet' GROUP BY l.driver_id, l.currency_code HAVING sum(l.amount_minor) <> 0)
      ORDER BY lower(d.name), d.id`,
    [companyId],
  );
  const codes = (await db.query<{ currency_code: string }>("SELECT currency_code FROM company_currencies WHERE company_id = $1 AND is_active", [companyId])).rows.map((row) => row.currency_code).sort(dollarFirst);
  const every = await DayRates.of(db, companyId, today, ["USD", ...codes]);
  const [tasks, differences]: [SettlementTask[], SettlementDifference[]] = [[], []];
  for (const row of drivers.rows) {
    const standing = await standingOf(db, companyId, row.id, today);
    const party: Party = { driver: { id: idOf(row.id), name: row.name }, trip: standing.trip ? { id: idOf(standing.trip.id), number: standing.trip.number } : null };
    if (standing.waiting) {
      const difference = setOff(standing.waiting.wallet, standing.rates);
      differences.push({ ...party, settlementId: standing.waiting.settlementId, wallet: moneyOf(standing.waiting.wallet), money: positive(difference), less: standing.rates.total(difference) > 0n });
    } else if (standing.back && !standing.pending && standing.wallet.size > 0) {
      const plus: Amounts = new Map([...standing.due].filter(([, amount]) => amount > 0n));
      const take = plus.size > 0 || standing.due.size === 0;
      tasks.push({ ...party, kind: take ? "take" : "topup", wallet: moneyOf(standing.wallet), money: take ? moneyOf(plus) : positive(standing.due), topUps: take ? [] : codes.filter((code) => every.has(code)).map((code) => ({ currency: code, amountMinor: topUpIn(standing, code, every).toString() })) });
    }
  }
  const taken = await db.query<{ id: string; driver_id: string; driver: string; trip_id: string | null; number: number | null; created_at: Date; created_by: string | null; author: string | null; received: Money[] | null }>(
    `SELECT s.id, s.driver_id, d.name AS driver, s.trip_id, t.number, s.created_at, s.created_by, m.name AS author,
            (SELECT jsonb_agg(jsonb_build_object('currency', l.currency_code, 'amountMinor', l.amount_minor::text) ORDER BY (l.currency_code = 'USD') DESC, l.currency_code)
               FROM settlement_documents sd JOIN entry_lines l ON l.document_id = sd.document_id AND l.account = 'cash' WHERE sd.company_id = s.company_id AND sd.settlement_id = s.id) AS received
       FROM settlements s
       JOIN drivers d ON d.company_id = s.company_id AND d.id = s.driver_id
       LEFT JOIN trips t ON t.company_id = s.company_id AND t.id = s.trip_id
       LEFT JOIN memberships m ON m.company_id = s.company_id AND m.user_id = s.created_by
      WHERE s.company_id = $1 AND s.cancelled_at IS NULL AND s.advance_id IS NULL AND (t.confirmed_at IS NULL OR t.confirmed_at < s.created_at)
        AND NOT EXISTS (SELECT 1 FROM settlements o WHERE o.company_id = s.company_id AND o.driver_id = s.driver_id AND o.cancelled_at IS NULL AND o.through_seq > s.through_seq)
      ORDER BY s.created_at DESC, s.id LIMIT 30`,
    [companyId],
  );
  return {
    rates: codes.filter((code) => every.has(code)).map((currency) => ({ currency, unitsPerUsd: every.perUsd(currency) })),
    tasks,
    differences,
    taken: taken.rows.map((row) => ({
      id: row.id,
      driver: { id: idOf(row.driver_id), name: row.driver },
      trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.number! },
      received: row.received ?? [],
      takenAt: row.created_at.toISOString(),
      takenBy: row.author,
      mine: row.created_by === viewer,
    })),
  };
}

/** What a driver who spent his own is paid, all of it in one currency: exactly his minus in the currency of the minus, else by the rate of the day. */
export function topUpIn(standing: Pick<Standing, "due">, currency: string, rates: DayRates): bigint {
  if (standing.due.size === 1 && standing.due.has(currency)) return -standing.due.get(currency)!;
  return rates.fromUsd(currency, -rates.total(standing.due));
}
