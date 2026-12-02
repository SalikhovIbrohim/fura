import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { AuthContext } from "./auth.js";
import { conflict } from "./forms.js";
import { accountTotalsBy, usdMinorOf, type DocumentKind, type GroupedTotals } from "./journal.js";
import { NoRateError, rateOn } from "./rates.js";
import { Refusal, idOf } from "./reference.js";

/**
 * The driver's wallet: the money a driver holds under report, a balance in every currency. It is a sum over the
 * journal (the lines of the account driver_wallet that name the driver) and is kept nowhere; what was issued and
 * waits for the driver's confirmation is the same sum over advance_pending. See docs/spec.md, section 7, and
 * docs/data-model.md, 5.4 ("Откуда берутся цифры") and 5.5.
 *
 * This file is what every screen of a driver, and every screen about a driver, reads the wallet through. It has no
 * routes of its own: advances.ts (the owner and the admin) and driver.ts (the driver) have them.
 *
 * WHO THE DRIVER OF A SESSION IS
 *
 *   sessionDriver(db, auth, { lock? }) -> { id, name, isActive }
 *     THE one way from a session to a driver: the card (`drivers`) linked to the membership of the session
 *     (`drivers.user_id`). Every route of a driver calls it and takes the driver from nowhere else: never from the
 *     path, the query or the body of a request. It refuses with 403 `forbidden` a session that is not an active
 *     member with the role "driver" (read here again, not taken from what the request was let in with), and with 409
 *     `no_driver_card` a driver nobody has linked a card to (the web app shows that as a calm explanation). A card
 *     that is switched off is still the driver's own: he sees what he holds and confirms what he was handed.
 *     `lock: true`, inside the transaction of a route that writes: the membership and the card are held FOR SHARE
 *     until the transaction ends, so a change of the role, a closing of the access or an unlinking of the card that
 *     runs beside the request waits for it, and one that got there first is seen.
 *
 *   requireDriver: the onRequest hook of a driver's route (after `authenticate`): 403 unless the role is "driver".
 *
 * WHAT A WALLET IS, AS THE API SHOWS IT
 *
 *   walletsOf(db, companyId, today, driverId?) -> Map<driver id, Wallet>
 *     Every wallet of the company in two queries of the journal (`accountTotalsBy`), or one driver's. A driver the
 *     journal has no line for is not in the map: `emptyWallet()` is what he has.
 *
 *   walletMovements(db, companyId, driverId, { limit?, before? }) -> { movements, nextBefore }
 *     What went into the wallet and out of it, newest first: the lines of driver_wallet of the documents that stand,
 *     each with its document. Which lines there are is read from the journal and from nothing else, so a new kind of
 *     document that moves a wallet (a salary offset) shows here the day it is posted, without a change to this file:
 *     the web app only needs a name for its kind. A movement made by a form says which one (the expense with its
 *     category, the exchange), so a screen can open it.
 */

type Queryable = pg.Pool | pg.PoolClient;

/** The driver a session acts as: the card linked to its membership. */
export type SessionDriver = { id: string; name: string; isActive: boolean };

/** See the top of this file. */
export async function sessionDriver(db: Queryable, auth: AuthContext | null, options: { lock?: boolean } = {}): Promise<SessionDriver> {
  if (!auth) throw new Refusal(403, "forbidden");
  const lock = options.lock ? " FOR SHARE" : "";
  // The membership as it is now, not as the request found it: the role may have changed since, the access closed.
  const member = await db.query("SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2 AND role = 'driver' AND is_active" + lock, [auth.company.id, auth.user.id]);
  if (member.rowCount !== 1) throw new Refusal(403, "forbidden");
  const card = await db.query<{ id: string; name: string; is_active: boolean }>("SELECT id, name, is_active FROM drivers WHERE company_id = $1 AND user_id = $2" + lock, [auth.company.id, auth.user.id]);
  if (!card.rows[0]) throw conflict("no_driver_card");
  return { id: card.rows[0].id, name: card.rows[0].name, isActive: card.rows[0].is_active };
}

/** The onRequest hook of a driver's route, after `authenticate`: nobody but a driver gets past it. */
export async function requireDriver(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.auth?.role !== "driver") {
    return reply.code(403).send({ error: "forbidden" });
  }
}

/**
 * A wallet in one currency. `amountMinor` is what the driver holds, `usdMinor` what the journal carries it at in US
 * cents (each movement at the rate of its document), `todayUsdMinor` what it is worth at today's reference rate.
 * `negative`: the driver spent or returned more of this currency than he had, which is allowed (he closes it with an
 * exchange).
 */
export type WalletBalance = { currency: string; amountMinor: string; usdMinor: string; todayUsdMinor: string; negative: boolean };

/** What was issued to the driver in one currency and waits for his confirmation, with what the journal carries it at. */
export type WalletPending = { currency: string; amountMinor: string; usdMinor: string };

/**
 * The wallet of a driver. `balances` are the currencies he holds something of (or owes something of), the dollar
 * first; `pending` the currencies something waits for his confirmation in. `carryingUsdMinor` is the sum of the
 * journal's US cents over the whole wallet (a figure of the journal: a currency whose amount is back at nothing may
 * still carry a cent or two there until the wallet is revalued). `netUsdMinor` is what the wallet is worth at today's
 * reference rates: a figure for the screen, worked out when it is asked for and written nowhere. `overdrawn`: that
 * figure is below zero, the company owes the driver (docs/data-model.md, 5.4, "Перерасход водителя").
 */
export type Wallet = {
  balances: WalletBalance[];
  pending: WalletPending[];
  netUsdMinor: string;
  carryingUsdMinor: string;
  pendingUsdMinor: string;
  overdrawn: boolean;
};

export const emptyWallet = (): Wallet => ({ balances: [], pending: [], netUsdMinor: "0", carryingUsdMinor: "0", pendingUsdMinor: "0", overdrawn: false });

/** The dollar first, then by the code. */
const byCurrency = (a: { currency: string }, b: { currency: string }): number => Number(b.currency === "USD") - Number(a.currency === "USD") || a.currency.localeCompare(b.currency);

/** See the top of this file. `today` is the business day whose reference rates give `netUsdMinor`. */
export async function walletsOf(db: Queryable, companyId: string, today: string, driverId?: string | number): Promise<Map<string, Wallet>> {
  const one = driverId === undefined ? {} : { driverId };
  const held = await accountTotalsBy(db, companyId, { account: "driver_wallet", groupBy: "driver", ...one });
  const waiting = await accountTotalsBy(db, companyId, { account: "advance_pending", groupBy: "driver", ...one });

  const codes = [...new Set(held.map((total) => total.currency))];
  const known = await db.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies WHERE code = ANY($1::text[])", [codes]);
  const exponents = new Map(known.rows.map((row) => [row.code, row.minor_exponent]));
  // Today's reference rate of every currency a wallet holds: `rateOn`, once per currency.
  const rates = new Map<string, string | null>();
  for (const code of codes) {
    try {
      rates.set(code, await rateOn(db, companyId, code, today));
    } catch (error) {
      if (!(error instanceof NoRateError)) throw error;
      rates.set(code, null);
    }
  }
  /**
   * A balance at today's rate. The journal posts nothing in a currency that has no rate on the day or before it, so a
   * balance always has one; should one be missing all the same, the balance counts at what the journal carries it at.
   */
  const todayUsd = (total: GroupedTotals): bigint => {
    const rate = rates.get(total.currency);
    const exponent = exponents.get(total.currency);
    if (total.currency === "USD") return total.amountMinor;
    return rate == null || exponent === undefined ? total.usdMinor : usdMinorOf(total.amountMinor, rate, exponent);
  };

  const wallets = new Map<string, Wallet & { net: bigint; carrying: bigint; waiting: bigint }>();
  const walletOf = (key: string) => {
    let wallet = wallets.get(key);
    if (!wallet) {
      wallet = { ...emptyWallet(), net: 0n, carrying: 0n, waiting: 0n };
      wallets.set(key, wallet);
    }
    return wallet;
  };
  for (const total of held) {
    if (total.key === null) continue;
    const wallet = walletOf(total.key);
    wallet.carrying += total.usdMinor;
    // A currency that is back at nothing is not held: what the journal still carries on it waits for a revaluation.
    if (total.amountMinor === 0n) continue;
    const worth = todayUsd(total);
    wallet.net += worth;
    wallet.balances.push({ currency: total.currency, amountMinor: total.amountMinor.toString(), usdMinor: total.usdMinor.toString(), todayUsdMinor: worth.toString(), negative: total.amountMinor < 0n });
  }
  for (const total of waiting) {
    if (total.key === null || total.amountMinor === 0n) continue;
    const wallet = walletOf(total.key);
    wallet.waiting += total.usdMinor;
    wallet.pending.push({ currency: total.currency, amountMinor: total.amountMinor.toString(), usdMinor: total.usdMinor.toString() });
  }
  return new Map(
    [...wallets].map(([key, { net, carrying, waiting: pendingUsd, ...wallet }]) => [
      key,
      {
        ...wallet,
        balances: wallet.balances.sort(byCurrency),
        pending: wallet.pending.sort(byCurrency),
        netUsdMinor: net.toString(),
        carryingUsdMinor: carrying.toString(),
        pendingUsdMinor: pendingUsd.toString(),
        overdrawn: net < 0n,
      },
    ]),
  );
}

/** The wallet of one driver. */
export async function walletOf(db: Queryable, companyId: string, today: string, driverId: string | number): Promise<Wallet> {
  return (await walletsOf(db, companyId, today, driverId)).get(String(driverId)) ?? emptyWallet();
}

/** How many movements a page holds unless asked, and at most. */
export const MOVEMENTS_PAGE_SIZE = 30;
export const MOVEMENTS_PAGE_MAX = 200;

/** Where a page of movements ended: "<day>:<seq of the document>:<id of the line>", as `nextBefore` gave it. */
export const MOVEMENTS_BEFORE_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{1,18}:[0-9]{1,18}$";

/**
 * A movement of a wallet: one line of driver_wallet of a document that stands. `amountMinor` and `usdMinor` are what
 * it did to the wallet, signed: plus for money in (an advance confirmed, the currency a driver got in an exchange),
 * minus for money out (a return to the cash desk, an expense, the currency he gave in an exchange). `kind` is the kind
 * of the document, `trip` the trip the document is about, `createdBy` the name of who recorded it (null: the system).
 * `expenseId` and `category` are there on the movement of an expense, `exchangeId` on the two movements of an exchange.
 */
export type WalletMovement = {
  documentId: string;
  kind: DocumentKind;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  trip: { id: number; number: number } | null;
  expenseId: string | null;
  category: { nameRu: string; nameUz: string; parent: { nameRu: string; nameUz: string } | null } | null;
  exchangeId: string | null;
  createdAt: string;
  createdBy: string | null;
};

type MovementRow = {
  line_id: string;
  document_id: string;
  seq: string;
  kind: DocumentKind;
  doc_date: string;
  currency: string;
  amount_minor: string;
  usd_minor: string;
  trip_id: string | null;
  trip_number: number | null;
  expense_id: string | null;
  category_ru: string | null;
  category_uz: string | null;
  parent_ru: string | null;
  parent_uz: string | null;
  exchange_id: string | null;
  created_at: Date;
  created_by_name: string | null;
};

/** The lines of the wallet of a driver ($2) of a company ($1), each with its document. */
const WALLET_LINES_SQL = `
  SELECT l.id AS line_id, d.id AS document_id, d.seq, d.kind, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
         l.currency_code AS currency, l.amount_minor::text AS amount_minor, l.usd_minor::text AS usd_minor,
         d.trip_id, t.number AS trip_number,
         e.id AS expense_id, c.name_ru AS category_ru, c.name_uz AS category_uz, p.name_ru AS parent_ru, p.name_uz AS parent_uz,
         x.id AS exchange_id, d.created_at, author.name AS created_by_name
    FROM entry_lines l
    JOIN documents d ON d.company_id = l.company_id AND d.id = l.document_id
    LEFT JOIN trips t ON t.company_id = d.company_id AND t.id = d.trip_id
    LEFT JOIN expenses e ON e.company_id = d.company_id AND e.document_id = d.id
    LEFT JOIN expense_categories c ON c.company_id = e.company_id AND c.id = e.category_id
    LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
    LEFT JOIN exchanges x ON x.company_id = d.company_id AND x.document_id = d.id
    LEFT JOIN memberships author ON author.company_id = d.company_id AND author.user_id = d.created_by
   WHERE l.company_id = $1 AND l.account = 'driver_wallet' AND l.driver_id = $2`;

/**
 * Those of them that are movements of money: of documents that stand (a cancelled document and its reversal are a
 * pair that came to nothing), with an amount (a revaluation carries cents alone).
 */
const MOVEMENTS_SQL = `${WALLET_LINES_SQL} AND l.amount_minor <> 0 AND d.hidden_at IS NULL AND d.kind <> 'reversal'`;

const toMovement = (row: MovementRow): WalletMovement => ({
  documentId: row.document_id,
  kind: row.kind,
  docDate: row.doc_date,
  currency: row.currency,
  amountMinor: row.amount_minor,
  usdMinor: row.usd_minor,
  trip: row.trip_id === null ? null : { id: idOf(row.trip_id), number: row.trip_number! },
  expenseId: row.expense_id,
  category: row.expense_id === null ? null : { nameRu: row.category_ru!, nameUz: row.category_uz!, parent: row.parent_ru === null ? null : { nameRu: row.parent_ru, nameUz: row.parent_uz! } },
  exchangeId: row.exchange_id,
  createdAt: row.created_at.toISOString(),
  createdBy: row.created_by_name,
});

/** See the top of this file. `before` is `nextBefore` of the page before; `nextBefore` is null on the last page. */
export async function walletMovements(
  db: Queryable,
  companyId: string,
  driverId: string | number,
  options: { limit?: number; before?: string } = {},
): Promise<{ movements: WalletMovement[]; nextBefore: string | null }> {
  const limit = options.limit ?? MOVEMENTS_PAGE_SIZE;
  const params: unknown[] = [companyId, driverId];
  let where = "";
  if (options.before !== undefined) {
    const [day, seq, line] = options.before.split(":");
    params.push(day, seq, line);
    where = " AND (d.doc_date, d.seq, l.id) < ($3::date, $4::bigint, $5::bigint)";
  }
  // One more than the page: whether there is a page after it.
  params.push(limit + 1);
  const result = await db.query<MovementRow>(`${MOVEMENTS_SQL}${where} ORDER BY d.doc_date DESC, d.seq DESC, l.id DESC LIMIT $${params.length}`, params);
  const page = result.rows.slice(0, limit);
  const last = page.at(-1);
  return { movements: page.map(toMovement), nextBefore: result.rows.length > limit && last ? `${last.doc_date}:${last.seq}:${last.line_id}` : null };
}

/** The movement a document made in the wallet of a driver (its first line there); null when it made none. */
export async function movementOf(db: Queryable, companyId: string, driverId: string | number, documentId: string): Promise<WalletMovement | null> {
  const result = await db.query<MovementRow>(`${WALLET_LINES_SQL} AND d.id = $3 ORDER BY l.id LIMIT 1`, [companyId, driverId, documentId]);
  return result.rows[0] ? toMovement(result.rows[0]) : null;
}
