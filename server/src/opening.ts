import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { ALLOCATION_CONSTRAINTS, allocate, lockClients, paidOf } from "./allocations.js";
import { businessDay, isDay } from "./days.js";
import { AMOUNT, CURRENCY, DAY, DOCUMENT_CONSTRAINTS, UUID, conflict, documentExists, journalRefusal, requireActive, requireCurrency } from "./forms.js";
import { documentVersions, lockPeriod, postDocument, replaceDocument, reverseDocument, type Acting, type LineInput } from "./journal.js";
import { ID, badRequest, change, notFound } from "./reference.js";

/**
 * The opening balances: what the books start from on the launch day (docs/spec.md, section 15; docs/data-model.md,
 * sections 5.3 and 5.4). History is not carried over from the old file, so the admin enters what there was on that
 * day: the cash desk by currency, the money every driver held, what every client owed.
 *
 *   the cash desk          Dr cash / Cr owner_equity                          POST /api/cash/opening (cash.ts)
 *   a driver's wallet      Dr driver_wallet (the driver) / Cr owner_equity    POST /api/opening/wallets
 *   a client's debt        Dr client_receivable (the client, the load) / Cr owner_equity
 *                          with a load of kind "opening" and no trip          POST /api/opening/debts
 *
 * Every one is a document of kind "opening_balance" dated on the launch day (`docDate`), valued at the reference rate
 * of that day. None has a line of income or of expense (the database refuses one: migration 0014), so nothing of it
 * reaches the profit of a trip, of a truck or of the company. A debt is a line per debt with the day it arose
 * (`loadDate`, not after the launch day): its age and the overdue check count from that day, and the payments of the
 * client close the opening debts with his other loads, oldest first. What a client had paid ahead is not an opening
 * balance: it is a payment (POST /api/payments), which stays unallocated until a load comes.
 *
 * CORRECTING ONE. An opening balance is corrected (PUT) and cancelled (POST .../cancel) through the journal like any
 * document, UNTIL THE FIRST OPERATION WITH IT (409 `opening_in_use` after it):
 *   the cash desk in a currency   another document that stands (not an opening balance) has moved money of that
 *                                 currency in or out of the desk;
 *   a wallet in a currency        another document that stands has moved money of that currency in or out of the
 *                                 wallet of that driver;
 *   a debt                        a payment that stands is allocated to it, in part or in full.
 * A document that was cancelled is no operation, and a revaluation moves no money. After the first operation the
 * balance is history other figures were counted from; what is wrong then is set right by an ordinary operation (a
 * contribution or a withdrawal of the owner, a return from the wallet, a payment).
 *
 * THE LOCKS. A wallet: the row of the driver (FOR NO KEY UPDATE, which the forms of the wallet wait for). The desk:
 * the row of the settings (FOR UPDATE: every document on its way in waits for it). A debt: the client, then the load.
 *
 * Only the admin is let into any of it. Every query is bound to the company of the session.
 */

const WALLET_BODY = {
  type: "object",
  required: ["id", "docDate", "driverId", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { id: UUID, docDate: DAY, driverId: ID, currency: CURRENCY, amountMinor: AMOUNT },
} as const;
const WALLET_EDIT_BODY = {
  type: "object",
  required: ["documentId", "docDate", "driverId", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { documentId: UUID, docDate: DAY, driverId: ID, currency: CURRENCY, amountMinor: AMOUNT },
} as const;
const CASH_EDIT_BODY = {
  type: "object",
  required: ["documentId", "docDate", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { documentId: UUID, docDate: DAY, currency: CURRENCY, amountMinor: AMOUNT },
} as const;
const DEBT_PROPERTIES = { documentId: UUID, docDate: DAY, loadDate: DAY, currency: CURRENCY, amountMinor: AMOUNT } as const;
const DEBT_BODY = {
  type: "object",
  required: ["id", "documentId", "docDate", "clientId", "loadDate", "currency", "amountMinor"],
  additionalProperties: false,
  properties: { ...DEBT_PROPERTIES, id: UUID, clientId: ID },
} as const;
const DEBT_EDIT_BODY = { type: "object", required: ["documentId", "docDate", "loadDate", "currency", "amountMinor"], additionalProperties: false, properties: DEBT_PROPERTIES } as const;
const UUID_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

type WalletBody = { id: string; docDate: string; driverId: number; currency: string; amountMinor: string };
type WalletEditBody = Omit<WalletBody, "id"> & { documentId: string };
type CashEditBody = { documentId: string; docDate: string; currency: string; amountMinor: string };
type DebtEditBody = { documentId: string; docDate: string; loadDate: string; currency: string; amountMinor: string };
type DebtBody = DebtEditBody & { id: string; clientId: number };

type Queryable = pg.Pool | pg.PoolClient;

/** Whether a document that stands, other than an opening balance, has moved money of a currency through the desk or through a driver's wallet. */
async function balanceInUse(db: Queryable, companyId: string, account: "cash" | "driver_wallet", currency: string, driverId: string | number | null): Promise<boolean> {
  const used = await db.query(
    `SELECT 1
       FROM entry_lines l
       JOIN documents d ON d.id = l.document_id
      WHERE l.company_id = $1 AND l.account = $2 AND l.currency_code = $3 AND l.amount_minor <> 0
        AND ($4::bigint IS NULL OR l.driver_id = $4)
        AND d.hidden_at IS NULL AND d.kind NOT IN ('opening_balance', 'reversal')
      LIMIT 1`,
    [companyId, account, currency, driverId],
  );
  return used.rowCount !== 0;
}

/**
 * Before an opening balance of the cash desk in `currency` is corrected or cancelled: the desk is held still (the
 * row of the settings, which every document on its way in waits for), and the balance must not have been used.
 * Called by the cancellation of the cash desk (cash.ts) too, so the rule is one whichever screen asks.
 */
export async function requireOpeningCashFree(client: pg.PoolClient, companyId: string, currency: string): Promise<void> {
  await client.query("SELECT 1 FROM company_settings WHERE company_id = $1 FOR UPDATE", [companyId]);
  if (await balanceInUse(client, companyId, "cash", currency, null)) throw conflict("opening_in_use");
}

/** An opening balance as the launch screen lists it. `inUse`: it can no longer be corrected or cancelled. */
export type OpeningCash = { documentId: string; docDate: string; currency: string; amountMinor: string; usdMinor: string; inUse: boolean; createdAt: string; createdBy: string | null };
export type OpeningWallet = OpeningCash & { driver: { id: number; name: string } };
export type OpeningDebt = OpeningCash & { id: string; client: { id: number; name: string }; loadDate: string; paidMinor: string };
type CurrencyTotal = { currency: string; amountMinor: string; usdMinor: string };
type GroupTotal = { usdMinor: string; currencies: CurrencyTotal[] };
export type OpeningOverview = {
  today: string;
  closedThrough: string | null;
  /** The day of the earliest opening balance that stands: what the forms offer as the launch day. Null while there is none. */
  launchDate: string | null;
  cash: OpeningCash[];
  wallets: OpeningWallet[];
  debts: OpeningDebt[];
  totals: { cash: GroupTotal; wallets: GroupTotal; debts: GroupTotal; usdMinor: string };
};

type OpeningRow = {
  id: string;
  doc_date: string;
  account: "cash" | "driver_wallet" | "client_receivable";
  currency: string;
  amount_minor: string;
  usd_minor: string;
  driver_id: string | null;
  driver_name: string | null;
  client_id: string | null;
  client_name: string | null;
  load_id: string | null;
  load_date: string | null;
  paid_minor: string;
  created_at: Date;
  created_by_name: string | null;
};

/** The opening balances of a company that stand ($1), each with its debit line; of one document with `AND d.id = $2`. */
const OPENING_SQL = `
  SELECT d.id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, l.account, l.currency_code AS currency, l.amount_minor::text AS amount_minor, l.usd_minor::text AS usd_minor,
         l.driver_id, dr.name AS driver_name, l.client_id, cl.name AS client_name, l.load_id, to_char(lo.load_date, 'YYYY-MM-DD') AS load_date,
         COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.company_id = d.company_id AND a.load_id = l.load_id), 0)::text AS paid_minor,
         d.created_at, author.name AS created_by_name
    FROM documents d
    JOIN entry_lines l ON l.company_id = d.company_id AND l.document_id = d.id AND l.account IN ('cash', 'driver_wallet', 'client_receivable')
    LEFT JOIN drivers dr ON dr.company_id = d.company_id AND dr.id = l.driver_id
    LEFT JOIN clients cl ON cl.company_id = d.company_id AND cl.id = l.client_id
    LEFT JOIN loads lo ON lo.company_id = d.company_id AND lo.id = l.load_id
    LEFT JOIN memberships author ON author.company_id = d.company_id AND author.user_id = d.created_by
   WHERE d.company_id = $1 AND d.kind = 'opening_balance' AND d.hidden_at IS NULL`;

async function openingRows(db: Queryable, companyId: string, documentId?: string): Promise<{ cash: OpeningCash[]; wallets: OpeningWallet[]; debts: OpeningDebt[] }> {
  const rows = await db.query<OpeningRow>(`${OPENING_SQL}${documentId === undefined ? "" : " AND d.id = $2"} ORDER BY d.doc_date, d.seq, l.id`, documentId === undefined ? [companyId] : [companyId, documentId]);
  const used = await db.query<{ account: string; driver_id: string | null; currency: string }>(
    `SELECT DISTINCT l.account, l.driver_id::text AS driver_id, l.currency_code AS currency
       FROM entry_lines l
       JOIN documents d ON d.id = l.document_id
      WHERE l.company_id = $1 AND l.account IN ('cash', 'driver_wallet') AND l.amount_minor <> 0
        AND d.hidden_at IS NULL AND d.kind NOT IN ('opening_balance', 'reversal')`,
    [companyId],
  );
  const inUse = new Set(used.rows.map((row) => `${row.account}:${row.driver_id ?? ""}:${row.currency}`));
  const [cash, wallets, debts]: [OpeningCash[], OpeningWallet[], OpeningDebt[]] = [[], [], []];
  for (const row of rows.rows) {
    const base = { documentId: row.id, docDate: row.doc_date, currency: row.currency, amountMinor: row.amount_minor, usdMinor: row.usd_minor, createdAt: row.created_at.toISOString(), createdBy: row.created_by_name };
    if (row.account === "cash") cash.push({ ...base, inUse: inUse.has(`cash::${row.currency}`) });
    else if (row.account === "driver_wallet") wallets.push({ ...base, inUse: inUse.has(`driver_wallet:${row.driver_id}:${row.currency}`), driver: { id: Number(row.driver_id), name: row.driver_name ?? "" } });
    else if (row.load_id !== null) debts.push({ ...base, id: row.load_id, inUse: row.paid_minor !== "0", client: { id: Number(row.client_id), name: row.client_name ?? "" }, loadDate: row.load_date ?? row.doc_date, paidMinor: row.paid_minor });
  }
  return { cash, wallets, debts };
}

function totalOf(rows: readonly OpeningCash[]): GroupTotal {
  const byCurrency = new Map<string, { amount: bigint; usd: bigint }>();
  let usd = 0n;
  for (const row of rows) {
    const sum = byCurrency.get(row.currency) ?? { amount: 0n, usd: 0n };
    byCurrency.set(row.currency, { amount: sum.amount + BigInt(row.amountMinor), usd: sum.usd + BigInt(row.usdMinor) });
    usd += BigInt(row.usdMinor);
  }
  const currencies = [...byCurrency].sort(([a], [b]) => (a === "USD" ? -1 : b === "USD" ? 1 : a.localeCompare(b))).map(([currency, sum]) => ({ currency, amountMinor: sum.amount.toString(), usdMinor: sum.usd.toString() }));
  return { usdMinor: usd.toString(), currencies };
}

export async function openingOverview(db: Queryable, companyId: string, today: string): Promise<OpeningOverview> {
  const { cash, wallets, debts } = await openingRows(db, companyId);
  const settings = await db.query<{ closed_through: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM company_settings WHERE company_id = $1", [companyId]);
  const days = [...cash, ...wallets, ...debts].map((row) => row.docDate).sort();
  const totals = { cash: totalOf(cash), wallets: totalOf(wallets), debts: totalOf(debts) };
  return {
    today,
    closedThrough: settings.rows[0]?.closed_through ?? null,
    launchDate: days[0] ?? null,
    cash,
    wallets,
    debts,
    totals: { ...totals, usdMinor: (BigInt(totals.cash.usdMinor) + BigInt(totals.wallets.usdMinor) + BigInt(totals.debts.usdMinor)).toString() },
  };
}

export type OpeningRoutesOptions = { pool: pg.Pool; now: () => Date; timeZone: string };

export async function registerOpening(app: FastifyInstance, options: OpeningRoutesOptions) {
  const { pool, now, timeZone } = options;
  const adminOnly = { onRequest: [app.authenticate, app.requireAdmin] };
  const acting = (request: FastifyRequest): Acting => ({ companyId: request.auth!.company.id, actor: request.auth!.user.id, at: now(), timeZone });
  const act = <Result>(request: FastifyRequest, reply: FastifyReply, work: (client: pg.PoolClient) => Promise<Result>) =>
    change(
      pool,
      request,
      reply,
      async (client) => {
        try {
          return await work(client);
        } catch (error) {
          throw journalRefusal(error);
        }
      },
      { ...DOCUMENT_CONSTRAINTS, ...ALLOCATION_CONSTRAINTS, loads_pkey: conflict("id_conflict"), loads_accrual_document_key: conflict("id_conflict") },
    );

  app.get("/api/opening", adminOnly, async (request) => openingOverview(pool, request.auth!.company.id, businessDay(now(), timeZone)));

  // -------------------------------------------------------------------------------------------------------------
  // The cash desk and the wallets: a document with no form of its own, known by its id

  /** Dr the desk or the wallet / Cr the capital of the owner: the debit first. */
  const balanceLines = (currency: string, amountMinor: string, driverId: number | string | null): LineInput[] => [
    driverId === null ? { account: "cash", currency, amountMinor: BigInt(amountMinor) } : { account: "driver_wallet", currency, amountMinor: BigInt(amountMinor), driverId },
    { account: "owner_equity", currency, amountMinor: -BigInt(amountMinor) },
  ];

  type Stored = { account: "cash" | "driver_wallet"; currency: string; amountMinor: string; driverId: string | null; docDate: string; hidden: boolean; replacedBy: string | null };

  /** The opening balance of the desk (`account` "cash") or of a wallet by the id of its document, standing or not; 404 when the company has no such one. */
  const storedBalance = async (client: pg.PoolClient, companyId: string, id: string, account: "cash" | "driver_wallet"): Promise<Stored> => {
    const found = await client.query<{ currency: string; amount_minor: string; driver_id: string | null; doc_date: string; hidden_at: Date | null; replaced_by_document_id: string | null }>(
      `SELECT l.currency_code AS currency, l.amount_minor::text AS amount_minor, l.driver_id, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.hidden_at, d.replaced_by_document_id
         FROM documents d
         JOIN entry_lines l ON l.company_id = d.company_id AND l.document_id = d.id AND l.account = $3
        WHERE d.company_id = $1 AND d.id = $2 AND d.kind = 'opening_balance'
        ORDER BY l.id LIMIT 1`,
      [companyId, id, account],
    );
    const row = found.rows[0];
    if (!row) throw notFound();
    return { account, currency: row.currency, amountMinor: row.amount_minor, driverId: row.driver_id, docDate: row.doc_date, hidden: row.hidden_at !== null, replacedBy: row.replaced_by_document_id };
  };

  /** Holds the balance still and refuses when it has been used: the row of the driver for a wallet, the settings for the desk. */
  const requireFree = async (client: pg.PoolClient, companyId: string, stored: Stored): Promise<void> => {
    if (stored.account === "cash") return requireOpeningCashFree(client, companyId, stored.currency);
    await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [companyId, stored.driverId]);
    if (await balanceInUse(client, companyId, "driver_wallet", stored.currency, stored.driverId)) throw conflict("opening_in_use");
  };

  const walletOf = async (client: pg.PoolClient, companyId: string, id: string): Promise<OpeningWallet | null> => (await openingRows(client, companyId, id)).wallets[0] ?? null;
  const cashOf = async (client: pg.PoolClient, companyId: string, id: string): Promise<OpeningCash | null> => (await openingRows(client, companyId, id)).cash[0] ?? null;

  app.post<{ Body: WalletBody }>("/api/opening/wallets", { ...adminOnly, schema: { body: WALLET_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const result = await act(request, reply, async (client) => {
      if (!isDay(body.docDate)) throw badRequest();
      // A request that is here a second time is answered with what the first one wrote, whatever has changed since.
      if (!(await documentExists(client, body.id))) {
        await requireActive(client, "drivers", companyId, body.driverId);
        await requireCurrency(client, companyId, body.currency);
      }
      const posted = await postDocument(client, { ...acting(request), id: body.id, kind: "opening_balance", docDate: body.docDate, lines: balanceLines(body.currency, body.amountMinor, body.driverId) });
      return { created: posted.created, wallet: await walletOf(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ wallet: result.wallet });
  });

  /** The correction of an opening balance of the desk or of a wallet: the document is replaced through the journal. */
  const correct = async (client: pg.PoolClient, request: FastifyRequest, account: "cash" | "driver_wallet", id: string, body: CashEditBody & { driverId?: number }): Promise<string> => {
    const companyId = request.auth!.company.id;
    if (!isDay(body.docDate)) throw badRequest();
    const stored = await storedBalance(client, companyId, id, account);
    // Asked a second time (the answer to the first was lost): the journal compares it with what the first one wrote.
    const again = stored.replacedBy === body.documentId;
    if (!again) {
      if (stored.hidden) throw conflict("already_hidden");
      await requireFree(client, companyId, stored);
      const driverId = account === "cash" ? null : String(body.driverId);
      // What the correction changes must be allowed now: another driver is one money may be handed to, another
      // currency one the company works with. (The balance it moves to may have operations of its own: so may the
      // balance a new opening balance is entered for.)
      if (body.currency !== stored.currency || driverId !== stored.driverId) {
        if (driverId !== null && driverId !== stored.driverId) {
          await requireActive(client, "drivers", companyId, driverId);
          await client.query("SELECT 1 FROM drivers WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [companyId, driverId]);
        }
        if (body.currency !== stored.currency) await requireCurrency(client, companyId, body.currency);
      }
      // A balance of a closed period keeps its day: its correction lands on today whatever day is asked for.
      const closedThrough = await lockPeriod(client, companyId);
      if (body.docDate !== stored.docDate && closedThrough !== null && stored.docDate <= closedThrough) throw conflict("period_closed");
    }
    await replaceDocument(client, { ...acting(request), documentId: id, document: { id: body.documentId, docDate: body.docDate, lines: balanceLines(body.currency, body.amountMinor, account === "cash" ? null : body.driverId!) } });
    return body.documentId;
  };

  const cancel = async (client: pg.PoolClient, request: FastifyRequest, account: "cash" | "driver_wallet", id: string): Promise<void> => {
    const companyId = request.auth!.company.id;
    const stored = await storedBalance(client, companyId, id, account);
    if (stored.hidden) throw conflict("already_hidden");
    await requireFree(client, companyId, stored);
    await reverseDocument(client, { ...acting(request), documentId: id });
  };

  app.put<{ Params: { id: string }; Body: WalletEditBody }>("/api/opening/wallets/:id", { ...adminOnly, schema: { params: UUID_PARAMS, body: WALLET_EDIT_BODY } }, async (request, reply) => {
    const wallet = await act(request, reply, async (client) => walletOf(client, request.auth!.company.id, await correct(client, request, "driver_wallet", request.params.id, request.body)));
    if (reply.sent) return reply;
    return { wallet };
  });

  app.post<{ Params: { id: string } }>("/api/opening/wallets/:id/cancel", { ...adminOnly, schema: { params: UUID_PARAMS } }, async (request, reply) => {
    await act(request, reply, (client) => cancel(client, request, "driver_wallet", request.params.id));
    if (reply.sent) return reply;
    return { cancelled: true };
  });

  app.put<{ Params: { id: string }; Body: CashEditBody }>("/api/opening/cash/:id", { ...adminOnly, schema: { params: UUID_PARAMS, body: CASH_EDIT_BODY } }, async (request, reply) => {
    const cash = await act(request, reply, async (client) => cashOf(client, request.auth!.company.id, await correct(client, request, "cash", request.params.id, request.body)));
    if (reply.sent) return reply;
    return { cash };
  });

  app.post<{ Params: { id: string } }>("/api/opening/cash/:id/cancel", { ...adminOnly, schema: { params: UUID_PARAMS } }, async (request, reply) => {
    await act(request, reply, (client) => cancel(client, request, "cash", request.params.id));
    if (reply.sent) return reply;
    return { cancelled: true };
  });

  // -------------------------------------------------------------------------------------------------------------
  // The debts of the clients: a load of kind "opening", which is the form the document belongs to

  /** Dr the debt of the client (the load) / Cr the capital of the owner. No line of income: an old debt is no income of any trip. */
  const debtLines = (loadId: string, clientId: number | string, body: DebtEditBody): LineInput[] => [
    { account: "client_receivable", currency: body.currency, amountMinor: BigInt(body.amountMinor), clientId, loadId },
    { account: "owner_equity", currency: body.currency, amountMinor: -BigInt(body.amountMinor) },
  ];

  /** The debt arose on a day the calendar has, not after the launch day it is entered on. */
  const requireDays = (body: DebtEditBody): void => {
    if (!isDay(body.docDate) || !isDay(body.loadDate) || body.loadDate > body.docDate) throw badRequest();
  };

  const debtOf = async (client: pg.PoolClient, companyId: string, loadId: string): Promise<OpeningDebt | null> => {
    const load = await client.query<{ accrual_document_id: string }>("SELECT accrual_document_id FROM loads WHERE company_id = $1 AND id = $2 AND kind = 'opening'", [companyId, loadId]);
    return load.rows[0] ? ((await openingRows(client, companyId, load.rows[0].accrual_document_id)).debts[0] ?? null) : null;
  };

  app.post<{ Body: DebtBody }>("/api/opening/debts", { ...adminOnly, schema: { body: DEBT_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const result = await act(request, reply, async (client) => {
      const who = acting(request);
      requireDays(body);
      // First of all (allocations.ts): the debt may take what its client has paid ahead.
      await lockClients(client, companyId, [body.clientId]);
      const existed = await documentExists(client, body.documentId);
      let inserted = false;
      if (!existed) {
        await requireCurrency(client, companyId, body.currency);
        await requireActive(client, "clients", companyId, body.clientId);
        // The load first: the line of the debt names it. Its pointer at the document is checked at commit.
        const row = await client.query(
          `INSERT INTO loads (id, company_id, kind, client_id, load_date, amount_minor, currency_code, accrual_document_id, accrual_kind, created_at, created_by)
           VALUES ($1, $2, 'opening', $3, $4::date, $5, $6, $7, 'opening_balance', $8, $9)
           ON CONFLICT DO NOTHING`,
          [body.id, companyId, body.clientId, body.loadDate, body.amountMinor, body.currency, body.documentId, who.at, who.actor],
        );
        inserted = row.rowCount === 1;
        if (!inserted && !(await documentExists(client, body.documentId))) throw conflict("id_conflict");
      }
      const posted = await postDocument(client, { ...who, id: body.documentId, kind: "opening_balance", docDate: body.docDate, lines: debtLines(body.id, body.clientId, body) });
      if (posted.created !== inserted) throw conflict("id_conflict");
      if (!posted.created) {
        // The document was there: the request is the same one again only if it is a version of the accrual of this very debt.
        const load = await client.query<{ accrual_document_id: string }>("SELECT accrual_document_id FROM loads WHERE company_id = $1 AND id = $2 AND kind = 'opening'", [companyId, body.id]);
        if (!load.rows[0] || !(await documentVersions(client, companyId, load.rows[0].accrual_document_id)).includes(body.documentId)) throw conflict("id_conflict");
      } else {
        // What the client has paid ahead in this currency closes the debt, with his other loads, oldest first.
        await allocate(client, companyId, body.clientId, body.currency);
      }
      return { created: posted.created, debt: await debtOf(client, companyId, body.id) };
    });
    if (reply.sent || !result) return reply;
    return reply.code(result.created ? 201 : 200).send({ debt: result.debt });
  });

  type StoredDebt = { client_id: string; load_date: string; amount_minor: string; currency_code: string; accrual_document_id: string; doc_date: string; hidden_at: Date | null };

  /** An opening debt of the company, its client and then its row locked; 404 for a load of a trip, which is not corrected here. */
  const lockDebt = async (client: pg.PoolClient, companyId: string, id: string): Promise<StoredDebt> => {
    const owner = await client.query<{ client_id: string }>("SELECT client_id FROM loads WHERE company_id = $1 AND id = $2 AND kind = 'opening'", [companyId, id]);
    if (!owner.rows[0]) throw notFound();
    await lockClients(client, companyId, [owner.rows[0].client_id]);
    const found = await client.query<Omit<StoredDebt, "doc_date" | "hidden_at">>(
      `SELECT client_id, to_char(load_date, 'YYYY-MM-DD') AS load_date, amount_minor::text AS amount_minor, currency_code, accrual_document_id
         FROM loads WHERE company_id = $1 AND id = $2 AND kind = 'opening' FOR UPDATE`,
      [companyId, id],
    );
    if (!found.rows[0]) throw notFound();
    const accrual = await client.query<{ doc_date: string; hidden_at: Date | null }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS doc_date, hidden_at FROM documents WHERE company_id = $1 AND id = $2", [companyId, found.rows[0].accrual_document_id]);
    return { ...found.rows[0], ...accrual.rows[0]! };
  };

  app.put<{ Params: { id: string }; Body: DebtEditBody }>("/api/opening/debts/:id", { ...adminOnly, schema: { params: UUID_PARAMS, body: DEBT_EDIT_BODY } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const body = request.body;
    const { id } = request.params;
    const debt = await act(request, reply, async (client) => {
      requireDays(body);
      const stored = await lockDebt(client, companyId, id);
      const same = body.amountMinor === stored.amount_minor && body.currency === stored.currency_code;
      // The debt points at this document already: the same correction, asked for again.
      if (stored.accrual_document_id === body.documentId) {
        if (!same || body.loadDate !== stored.load_date) throw conflict("id_conflict");
        return debtOf(client, companyId, id);
      }
      if (stored.hidden_at !== null) throw conflict("already_hidden");
      if ((await paidOf(client, companyId, id)) > 0n) throw conflict("opening_in_use");
      const dated = body.docDate !== stored.doc_date;
      if (same && !dated) {
        // The day the debt arose alone: the row changes, the journal does not, and the history keeps what it said.
        if (body.loadDate !== stored.load_date) await client.query("UPDATE loads SET load_date = $3::date WHERE company_id = $1 AND id = $2", [companyId, id, body.loadDate]);
        return debtOf(client, companyId, id);
      }
      // A debt entered in a period that is closed since keeps its day in the journal.
      const closedThrough = await lockPeriod(client, companyId);
      if (dated && closedThrough !== null && stored.doc_date <= closedThrough) throw conflict("period_closed");
      if (body.currency !== stored.currency_code) await requireCurrency(client, companyId, body.currency);
      await replaceDocument(client, { ...acting(request), documentId: stored.accrual_document_id, document: { id: body.documentId, docDate: body.docDate, lines: debtLines(id, stored.client_id, body) } });
      await client.query("UPDATE loads SET accrual_document_id = $3, load_date = $4::date, amount_minor = $5, currency_code = $6 WHERE company_id = $1 AND id = $2", [companyId, id, body.documentId, body.loadDate, body.amountMinor, body.currency]);
      // What the client has paid ahead in the currency the debt now is closes it.
      await allocate(client, companyId, stored.client_id, body.currency);
      return debtOf(client, companyId, id);
    });
    if (reply.sent) return reply;
    return { debt };
  });

  app.post<{ Params: { id: string } }>("/api/opening/debts/:id/cancel", { ...adminOnly, schema: { params: UUID_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const { id } = request.params;
    await act(request, reply, async (client) => {
      const stored = await lockDebt(client, companyId, id);
      if (stored.hidden_at !== null) throw conflict("already_hidden");
      if ((await paidOf(client, companyId, id)) > 0n) throw conflict("opening_in_use");
      await reverseDocument(client, { ...acting(request), documentId: stored.accrual_document_id });
    });
    if (reply.sent) return reply;
    return { cancelled: true };
  });
}
