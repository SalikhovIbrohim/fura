import type { MonthEndStatus, RunOutcome } from "../../src/month-end.js";
import type { OpeningCash, OpeningDebt, OpeningOverview, OpeningWallet } from "../../src/opening.js";
import { noonOf, type Company, type Driver } from "./advances.js";
import { get, postJson, putJson } from "./http.js";
import { uuid } from "./journal.js";
import { mirrorsKit } from "./mirrors.js";
import type { TestApp } from "./test-app.js";

/**
 * What the tests of the closing of the month and of the opening balances share, on top of the kit of the mirrors: the
 * clock by days, the calls of the two screens of the admin, and what the journal carries each balance at.
 */

export { noonOf };
export type { Company, Driver, MonthEndStatus, OpeningOverview, RunOutcome };

export type WalletBody = { id: string; docDate: string; driverId: number; currency: string; amountMinor: string };
export type DebtBody = { id: string; documentId: string; docDate: string; clientId: number; loadDate: string; currency: string; amountMinor: string };
export type RevaluationLine = { account: string; currency: string; amount: string; rate: string; usd: string; driver: number | null; client: number | null };
export type Ran = { outcome: RunOutcome; status: MonthEndStatus };
export type Repeated = { documentId: string | null; status: MonthEndStatus };

/** The last moment of a day in Tashkent, and the first of the next: 18:59:59.999 and 19:00 by the clock of the world. */
export const lastMomentOf = (day: string): Date => new Date(`${day}T18:59:59.999Z`);
export const firstMomentAfter = (day: string): Date => new Date(`${day}T19:00:00.000Z`);

export function monthEndKit(app: TestApp) {
  const kit = mirrorsKit(app);
  const { ok } = kit;

  /** Noon of a day: what "today" is from now on. */
  const at = (day: string): void => app.setNow(noonOf(day));

  const status = async (company: Company, cookie = company.admin): Promise<MonthEndStatus> => ok(await get(app, "/api/month-end", cookie));
  const postRun = (cookie: string | undefined, day: unknown) => postJson(app, "/api/month-end/run", { day }, cookie);
  const run = async (company: Company, day: string): Promise<Ran> => ok(await postRun(company.admin, day));
  const postRepeat = (cookie: string | undefined, day: unknown, id: string = uuid()) => postJson(app, "/api/month-end/repeat", { id, day }, cookie);
  const period = async (cookie: string): Promise<{ today: string; closedThrough: string | null }> => ok(await get(app, "/api/period", cookie));
  /** One turn of the run that goes by itself; what it did for one company. */
  const tick = async (company: Company): Promise<RunOutcome[]> => (await app.monthEnd.tick()).find((result) => Number(result.companyId) === company.id)?.outcomes ?? [];

  const closedThrough = async (companyId: number): Promise<string | null> =>
    (await app.query<{ day: string | null }>("SELECT to_char(closed_through, 'YYYY-MM-DD') AS day FROM company_settings WHERE company_id = $1", [companyId]))[0]!.day;

  /** The lines of a document with the driver and the client each names, in the order they were posted. */
  const revaluationLines = (documentId: string) =>
    app.query<RevaluationLine>(
      `SELECT account, currency_code AS currency, amount_minor::text AS amount, units_per_usd::text AS rate, usd_minor::text AS usd, driver_id::int AS driver, client_id::int AS client
         FROM entry_lines WHERE document_id = $1 ORDER BY id`,
      [documentId],
    );

  /** The revaluations of a company as [id, day, value day, author], oldest first. */
  const revaluationRows = (companyId: number) =>
    app.query<{ id: string; day: string; valued: string; by: number | null }>(
      "SELECT id, to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued, created_by::int AS by FROM documents WHERE company_id = $1 AND kind = 'revaluation' ORDER BY seq",
      [companyId],
    );

  /**
   * What the journal carries every balance of a company at, the dollar aside: "cash:UZS", "wallet:<driver>:RUB",
   * "debt:<client>:UZS" each as [amount, US cents]. `through`: by the documents dated that day or earlier.
   */
  const carried = async (companyId: number, through?: string): Promise<Record<string, [string, string]>> => {
    const rows = await app.query<{ key: string; amount: string; usd: string }>(
      `SELECT CASE l.account WHEN 'cash' THEN 'cash:' WHEN 'driver_wallet' THEN 'wallet:' || l.driver_id || ':' ELSE 'debt:' || l.client_id || ':' END || l.currency_code AS key,
              sum(l.amount_minor)::text AS amount, sum(l.usd_minor)::text AS usd
         FROM entry_lines l JOIN documents d ON d.id = l.document_id
        WHERE l.company_id = $1 AND l.account IN ('cash', 'driver_wallet', 'client_receivable') AND l.currency_code <> 'USD' AND ($2::date IS NULL OR d.doc_date <= $2::date)
        GROUP BY 1 ORDER BY 1`,
      [companyId, through ?? null],
    );
    return Object.fromEntries(rows.map((row) => [row.key, [row.amount, row.usd]]));
  };

  /** The sums of every account of a company by the documents dated in a span of days, in US cents: the figures of a period. */
  const figures = async (companyId: number, from: string, through: string): Promise<Record<string, string>> => {
    const rows = await app.query<{ account: string; usd: string }>(
      `SELECT l.account, sum(l.usd_minor)::text AS usd
         FROM entry_lines l JOIN documents d ON d.id = l.document_id
        WHERE l.company_id = $1 AND d.doc_date BETWEEN $2::date AND $3::date
        GROUP BY l.account ORDER BY l.account`,
      [companyId, from, through],
    );
    return Object.fromEntries(rows.map((row) => [row.account, row.usd]));
  };

  /** Money of the owner into the cash desk on a day. */
  const contribute = (company: Company, day: string, currency: string, amountMinor: string) => kit.cashMove(company, "contributions", { docDate: day, currency, amountMinor });
  /** An advance handed to a driver from the desk on a day, which he confirms: the money is in his wallet. */
  const hand = (company: Company, driver: Driver, day: string, currency: string, amountMinor: string) => kit.issued(company, driver, { docDate: day, currency, amountMinor });

  // The opening balances
  const opening = async (company: Company, cookie = company.admin): Promise<OpeningOverview> => ok(await get(app, "/api/opening", cookie));
  const walletBody = (driverId: number, changes: Partial<WalletBody> = {}): WalletBody => ({ id: uuid(), docDate: "2026-10-01", driverId, currency: "USD", amountMinor: "10000", ...changes });
  const postWallet = (cookie: string | undefined, body: object) => postJson(app, "/api/opening/wallets", body, cookie);
  const putWallet = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/opening/wallets/${id}`, body, cookie);
  const cancelWallet = (cookie: string | undefined, id: string) => postJson(app, `/api/opening/wallets/${id}/cancel`, undefined, cookie);
  const openWallet = async (company: Company, driverId: number, changes: Partial<WalletBody> = {}): Promise<WalletBody> => {
    const body = walletBody(driverId, changes);
    await ok<{ wallet: OpeningWallet }>(await postWallet(company.admin, body), 201);
    return body;
  };
  const debtBody = (clientId: number, changes: Partial<DebtBody> = {}): DebtBody => ({ id: uuid(), documentId: uuid(), docDate: "2026-10-01", clientId, loadDate: "2026-10-01", currency: "USD", amountMinor: "100000", ...changes });
  const postDebt = (cookie: string | undefined, body: object) => postJson(app, "/api/opening/debts", body, cookie);
  const putDebt = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/opening/debts/${id}`, body, cookie);
  const cancelDebt = (cookie: string | undefined, id: string) => postJson(app, `/api/opening/debts/${id}/cancel`, undefined, cookie);
  const openDebt = async (company: Company, clientId: number, changes: Partial<DebtBody> = {}): Promise<DebtBody> => {
    const body = debtBody(clientId, changes);
    await ok<{ debt: OpeningDebt }>(await postDebt(company.admin, body), 201);
    return body;
  };
  /** The opening balance of the cash desk, entered through the form of the desk. */
  const openCash = async (company: Company, day: string, currency: string, amountMinor: string, cookie = company.admin): Promise<{ id: string; docDate: string; currency: string; amountMinor: string }> => {
    const body = { id: uuid(), docDate: day, currency, amountMinor };
    await ok(await postJson(app, "/api/cash/opening", body, cookie), 201);
    return body;
  };
  const putCash = (cookie: string | undefined, id: string, body: object) => putJson(app, `/api/opening/cash/${id}`, body, cookie);
  const cancelCash = (cookie: string | undefined, id: string) => postJson(app, `/api/opening/cash/${id}/cancel`, undefined, cookie);

  return {
    ...kit,
    at,
    status,
    postRun,
    run,
    postRepeat,
    period,
    tick,
    closedThrough,
    revaluationLines,
    revaluationRows,
    carried,
    figures,
    contribute,
    hand,
    opening,
    walletBody,
    postWallet,
    putWallet,
    cancelWallet,
    openWallet,
    debtBody,
    postDebt,
    putDebt,
    cancelDebt,
    openDebt,
    openCash,
    putCash,
    cancelCash,
  };
}

export type { OpeningCash, OpeningDebt, OpeningWallet };
