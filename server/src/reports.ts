import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { SystemCode } from "./categories.js";
import { LANGS, type Lang } from "./accounts.js";
import type { AuthContext } from "./auth.js";
import { businessDay, daysBefore, isDay } from "./days.js";
import { DAY } from "./forms.js";
import { accountTotalsBy, cashBalances, type GroupedTotals } from "./journal.js";
import { lastDayOfMonth, periodStatus, type MonthEnd, type PeriodStatus } from "./month-end.js";
import { isOverdue } from "./payments.js";
import { ID, ID_PARAMS, Refusal, badRequest, idOf, notFound } from "./reference.js";
import { REPORTS, exportFileNames, reportSheets, spanOf, type ReportData, type ReportName } from "./report-sheets.js";
import { xlsx } from "./xlsx.js";

/**
 * The five reports of the owner, and each of them as an Excel file (docs/spec.md, section 12; docs/data-model.md,
 * "Откуда берутся цифры" and "Отчёты").
 *
 *   GET  /api/reports/summary                 the desk by currency, the money the drivers hold, what the clients owe,
 *                                             the profit of this month and of the one before, the closed period
 *   GET  /api/reports/trucks?from&to          the profit of every truck over the days, and the company's own block
 *   GET  /api/reports/trips?from&to           the trips that earned or spent over the days
 *   GET  /api/reports/trips/:id?from&to       one of them, down to its loads, expenses, salary and exchanges
 *   GET  /api/reports/expenses?from&to[&truckId][&driverId]   the expenses by category and subcategory
 *   GET  /api/reports/debts                   what every client owes today: accrued, paid, left, and how old
 *   GET  /api/reports/export/:report?...[&lang][&ticket]      any of the five as an .xlsx file
 *   POST /api/reports/export-links            a link to such a file that needs no cookie, good for ten minutes
 *
 * WHO. The owner and the admin; a driver and the office get 403. Every query is bound to the company of the session.
 *
 * WHERE THE FIGURES COME FROM. Every one is a sum of `entry_lines`, in US cents (`usd_minor`); an amount in its own
 * currency is given where a row is of one currency. The sums do not look at whether a document is hidden: a hidden
 * document and its reversal cancel each other in every dimension. A period is days of the documents (`doc_date`), both
 * ends inside. A correction of a document of a closed month is dated today (journal.ts), so the figures of a closed
 * month are never changed by anything done later. Opening balances and revaluations post nothing to income or to
 * expense; a revaluation's exchange difference names no truck, so it is the company's.
 *
 * THE PERIOD is `from` and `to`, both real days, `from` not after `to` (else `bad_period`), and no longer than
 * PERIOD_MAX_DAYS (else `period_too_long`): five years, more than the books of a fleet are read by at once, and a
 * bound on what one request may make the database sum.
 *
 * THE LIST UNDER A TRIP names what makes its figures of the period, line by line, so it sums to them exactly: a
 * document and its reversal that both fall in the period are left out (together they are nothing); a reversal that
 * falls in the period while what it cancels is of an earlier, closed month is a row of its own, with the sign turned;
 * and a document of the period that was corrected in a later month stays, as the closed month knew it.
 *
 * THE FILES. The same figures, made by report-sheets.ts and xlsx.ts. A file is a plain GET, so that a browser, and
 * Telegram's own downloader, can fetch it. Telegram downloads outside the Mini App's web view, where there is no
 * session cookie: the web app first asks for a link (POST, checked by the Origin like every write), and the link
 * carries a ticket: `<session>.<expiry>.<HMAC-SHA256>`, keyed by the hash of the session's token (which never leaves
 * the server) over the session, the expiry, the report and every parameter. It lets its bearer read that one file
 * with those parameters for ten minutes, while the session lives and its member is active, with the role checked
 * again. Nothing is stored for it. The ticket never reaches the log (paths.ts).
 *
 * A FILE IS MADE ONE AT A TIME (`oneAtATime`), a batch of rows at a time (xlsx.ts), so the server keeps answering
 * everybody else, and the file of the trips lists no more than EXPORT_ROWS_MAX lines (else `report_too_large`, said
 * already when the link is asked for).
 */

export type Period = { from: string; to: string };

/** The longest period a report takes: five years, with their leap days. */
export const PERIOD_MAX_DAYS = 1827;

/** For how long a link to a file is good. */
export const TICKET_TTL_MS = 10 * 60 * 1000;

/**
 * The most lines the file of the trips lists under them (its second sheet): beyond it the file is refused
 * (`report_too_large`) and the person picks a shorter period. It is the one file that grows with the journal, and its
 * rows are all in memory while it is made: two hundred thousand of them are about half a gigabyte for a second or two.
 */
export const EXPORT_ROWS_MAX = 200_000;

/** What tasks are run through. */
export type Queue = <Result>(task: () => Promise<Result>) => Promise<Result>;

/**
 * Runs what it is given one after another, in the order it came: the next starts when the one before has ended, well
 * or badly. The files of the reports are made through it, so that however many are asked for at once the server
 * holds the rows of one.
 */
export function oneAtATime(): Queue {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = last.then(task);
    last = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** A sum of one currency: the amount in its minor units and what the journal carries it at in US cents. */
export type Money = { currency: string; amountMinor: string; usdMinor: string };

/** The profit of a span of days, in US cents: income, minus what the trucks cost, what the company cost, and the two exchange differences. */
export type PeriodProfit = Period & {
  incomeUsdMinor: string;
  /** Every expense that names a truck: of its trips, the salaries, and outside trips. */
  truckExpensesUsdMinor: string;
  companyExpensesUsdMinor: string;
  /** What the drivers' exchanges on trips lost against the reference rate (a gain is below zero). */
  tripFxUsdMinor: string;
  /** The company's: payments in another currency, and every revaluation. */
  companyFxUsdMinor: string;
  profitUsdMinor: string;
};

export type SummaryReport = {
  today: string;
  period: { closedThrough: string | null; next: PeriodStatus["next"] };
  cash: { balances: Money[]; usdMinor: string };
  /** What each driver holds, and what was handed to him and he has not confirmed yet. */
  drivers: {
    rows: Array<{ driver: { id: number; name: string }; balances: Money[]; usdMinor: string; pending: Money[]; pendingUsdMinor: string }>;
    usdMinor: string;
    pendingUsdMinor: string;
  };
  /** What each client owes (below zero: has paid ahead). `owed` and `prepaid` sum the lines of each sign apart. */
  debts: { rows: Array<{ client: { id: number; name: string }; balances: Money[]; usdMinor: string }>; owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string };
  profit: { month: PeriodProfit; previous: PeriodProfit };
  /** The desk, the drivers (held and not confirmed) and the debts of the clients together. */
  totalUsdMinor: string;
};

export type TruckFigures = {
  incomeUsdMinor: string;
  /** The expenses of its trips, the salaries apart. */
  tripExpensesUsdMinor: string;
  salaryUsdMinor: string;
  fxUsdMinor: string;
  /** The expenses tied to the truck outside any trip. */
  truckExpensesUsdMinor: string;
  profitUsdMinor: string;
};

export type TrucksReport = Period & {
  trucks: Array<{ truck: { id: number; plate: string; isActive: boolean } } & TruckFigures>;
  totals: TruckFigures;
  /** What names no truck: the expenses of the company and its exchange difference. */
  company: { expensesUsdMinor: string; fxUsdMinor: string };
  /** The profit of the trucks minus the block of the company: the profit of the company over the days. */
  profitUsdMinor: string;
};

export type TripFigures = { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string; profitUsdMinor: string };
export type ReportTrip = { trip: { id: number; number: number; startedOn: string | null }; truck: { id: number; plate: string }; driver: { id: number; name: string } } & TripFigures;
export type TripsReport = Period & { trips: ReportTrip[]; totals: TripFigures };

type Names = { nameRu: string; nameUz: string };

/**
 * A line under a trip. `kind`: a load (income), an expense, the salary, or the exchange difference of an exchange.
 * `correctionOf` is filled on a reversal: the day of the document it cancels (see the top of this file). The amounts
 * read the way the report does: a load's is what it earned, an expense's what it cost, so a reversal's are below zero.
 */
export type TripRow = {
  tripId: number;
  tripNumber: number;
  date: string;
  kind: "load" | "expense" | "salary" | "exchange";
  correctionOf: string | null;
  category: (Names & { parent: Names | null }) | null;
  /** The driver whose wallet paid the expense; null when the desk did. */
  paidBy: { id: number; name: string } | null;
  load: { client: string; fromCity: Names | null; toCity: Names | null } | null;
  exchange: { fromCurrency: string; fromAmountMinor: string; toCurrency: string; toAmountMinor: string } | null;
  currency: string;
  amountMinor: string;
  incomeUsdMinor: string;
  expenseUsdMinor: string;
};

export type TripRowsReport = Period & { trip: ReportTrip; rows: TripRow[] };

export type ExpenseSums = { usdMinor: string; amounts: Money[] };
export type ExpensesReport = Period & {
  truck: { id: number; plate: string } | null;
  driver: { id: number; name: string } | null;
  categories: Array<
    { category: { id: number; systemCode: SystemCode | null } & Names } & ExpenseSums & {
        /** Empty for a category without subcategories. `category` null: what was spent on the category itself, before it got subcategories. */
        subcategories: Array<{ category: ({ id: number } & Names) | null } & ExpenseSums>;
      }
  >;
  totals: ExpenseSums;
};

/**
 * What a client owes in one currency. From the journal: `accruedMinor` (loads and opening debts), `paidMinor` (what
 * payments settled), `balanceMinor` = accrued - paid (below zero: paid ahead), and the same in US cents, where
 * `revaluationUsdMinor` is what revaluations added: accruedUsd - paidUsd + revaluationUsd = usd, to the cent. From
 * the allocations: `unpaidMinor` is what is left of the loads, `prepaidMinor` what of the payments closed no load,
 * so balance = unpaid - prepaid; the age of what is unpaid is counted from the day of each load.
 */
export type DebtRow = {
  currency: string;
  accruedMinor: string;
  paidMinor: string;
  balanceMinor: string;
  usdMinor: string;
  accruedUsdMinor: string;
  paidUsdMinor: string;
  revaluationUsdMinor: string;
  unpaidMinor: string;
  prepaidMinor: string;
  unpaidLoads: number;
  oldestUnpaidDate: string | null;
  oldestDays: number | null;
  aging: { upTo30Minor: string; upTo60Minor: string; upTo90Minor: string; olderMinor: string };
  overdueMinor: string;
  overdue: boolean;
};

export type DebtsReport = {
  today: string;
  dueDays: number;
  clients: Array<{ client: { id: number; name: string }; usdMinor: string; rows: DebtRow[] }>;
  totals: { owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string; currencies: Array<{ currency: string; balanceMinor: string; usdMinor: string }> };
};

type Queryable = pg.Pool | pg.PoolClient;

/** The dollar first, then by the code. */
const byCurrency = (a: { currency: string }, b: { currency: string }): number => Number(b.currency === "USD") - Number(a.currency === "USD") || a.currency.localeCompare(b.currency);
const byName = (a: string, b: string): number => a.localeCompare(b, "ru");
const sum = (values: Iterable<string | bigint>): bigint => {
  let total = 0n;
  for (const value of values) total += BigInt(value);
  return total;
};
const moneyOf = (total: { currency: string; amountMinor: bigint; usdMinor: bigint }): Money => ({ currency: total.currency, amountMinor: total.amountMinor.toString(), usdMinor: total.usdMinor.toString() });
const moves = (total: { amountMinor: bigint; usdMinor: bigint }): boolean => total.amountMinor !== 0n || total.usdMinor !== 0n;

/**
 * The reads of a report, one after another: a report goes through one connection, inside one snapshot (`snapshot`),
 * so its figures agree with each other whatever is being written meanwhile.
 */
async function inTurn<Results extends unknown[]>(...reads: { [Index in keyof Results]: () => Promise<Results[Index]> }): Promise<Results> {
  const results: unknown[] = [];
  for (const read of reads) results.push(await read());
  return results as Results;
}

/** Runs `work` in a transaction that only reads and sees the database as it was at one moment. */
export async function snapshot<Result>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<Result>): Promise<Result> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** The diesel the owner sold out of the trucks over a period (docs/spec.md, section 17): litres and income per truck. */
export type DieselReport = { from: string; to: string; trucks: { truck: { id: number; plate: string }; litersMilli: string; incomeUsdMinor: string }[]; litersMilli: string; incomeUsdMinor: string };

export async function dieselReport(db: Queryable, companyId: string, period: Period): Promise<DieselReport> {
  // A cancelled sale is one whose document is hidden: it counts for nothing.
  const rows = await db.query<{ truck_id: string; plate: string; liters: string; usd: string }>(
    `SELECT s.truck_id::text AS truck_id, k.plate, sum(s.liters_milli)::text AS liters,
            COALESCE(-sum((SELECT sum(l.usd_minor) FROM entry_lines l WHERE l.document_id = d.id AND l.account = 'income')), 0)::text AS usd
       FROM diesel_sales s
       JOIN documents d ON d.company_id = s.company_id AND d.id = s.document_id AND d.hidden_at IS NULL
       JOIN trucks k ON k.company_id = s.company_id AND k.id = s.truck_id
      WHERE s.company_id = $1 AND d.doc_date BETWEEN $2::date AND $3::date
      GROUP BY s.truck_id, k.plate
      ORDER BY k.plate, s.truck_id`,
    [companyId, period.from, period.to],
  );
  const trucks = rows.rows.map((row) => ({ truck: { id: Number(row.truck_id), plate: row.plate }, litersMilli: row.liters, incomeUsdMinor: row.usd }));
  return {
    ...period,
    trucks,
    litersMilli: trucks.reduce((sum, row) => sum + BigInt(row.litersMilli), 0n).toString(),
    incomeUsdMinor: trucks.reduce((sum, row) => sum + BigInt(row.incomeUsdMinor), 0n).toString(),
  };
}

/** The period a request asks for, or the refusal of what is none. */
export function periodOf(from: unknown, to: unknown): Period {
  if (typeof from !== "string" || typeof to !== "string" || !isDay(from) || !isDay(to)) throw badRequest();
  if (from > to) throw new Refusal(400, "bad_period");
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > PERIOD_MAX_DAYS) throw new Refusal(400, "period_too_long");
  return { from, to };
}

// ---------------------------------------------------------------------------------------------------------------
// The summary

/** The lines of income, of expense and of exchange difference of the documents of a span of days. */
export const PROFIT_LINES = `
    FROM entry_lines l
    JOIN documents d ON d.id = l.document_id
    LEFT JOIN expense_categories c ON c.company_id = l.company_id AND c.id = l.category_id
   WHERE l.company_id = $1 AND d.company_id = $1 AND l.account IN ('income', 'expense', 'fx_difference')
     AND d.doc_date BETWEEN $2::date AND $3::date`;

type ProfitRow = { month: string; income: string; truck_expenses: string; company_expenses: string; trip_fx: string; company_fx: string };

const profitOf = (period: Period, row: ProfitRow | undefined): PeriodProfit => {
  const [income, trucks, company, tripFx, companyFx] = [row?.income ?? "0", row?.truck_expenses ?? "0", row?.company_expenses ?? "0", row?.trip_fx ?? "0", row?.company_fx ?? "0"].map(BigInt) as [bigint, bigint, bigint, bigint, bigint];
  return {
    ...period,
    incomeUsdMinor: income.toString(),
    truckExpensesUsdMinor: trucks.toString(),
    companyExpensesUsdMinor: company.toString(),
    tripFxUsdMinor: tripFx.toString(),
    companyFxUsdMinor: companyFx.toString(),
    profitUsdMinor: (income - trucks - company - tripFx - companyFx).toString(),
  };
};

/** The balances of an account by the rows of a dimension that hold anything, with the names of those rows. */
function grouped(totals: GroupedTotals[]): Map<string, { balances: Money[]; usd: bigint }> {
  const groups = new Map<string, { balances: Money[]; usd: bigint }>();
  for (const total of totals) {
    if (total.key === null || !moves(total)) continue;
    const group = groups.get(total.key) ?? { balances: [], usd: 0n };
    group.balances.push(moneyOf(total));
    group.usd += total.usdMinor;
    groups.set(total.key, group);
  }
  for (const group of groups.values()) group.balances.sort(byCurrency);
  return groups;
}

export async function summaryReport(db: Queryable, companyId: string, at: { now: Date; timeZone: string; auto: boolean; graceDays: number }): Promise<SummaryReport> {
  const status = await periodStatus(db, companyId, at.now, at.timeZone, at.auto, at.graceDays);
  const today = status.today;
  const month: Period = { from: `${today.slice(0, 8)}01`, to: lastDayOfMonth(today) };
  const previousLast = daysBefore(month.from, 1);
  const previous: Period = { from: `${previousLast.slice(0, 8)}01`, to: previousLast };

  const [cash, held, waiting, owed, drivers, clients, profits] = await inTurn(
    () => cashBalances(db, companyId),
    () => accountTotalsBy(db, companyId, { account: "driver_wallet", groupBy: "driver" }),
    () => accountTotalsBy(db, companyId, { account: "advance_pending", groupBy: "driver" }),
    () => accountTotalsBy(db, companyId, { account: "client_receivable", groupBy: "client" }),
    () => db.query<{ id: string; name: string }>("SELECT id, name FROM drivers WHERE company_id = $1", [companyId]),
    () => db.query<{ id: string; name: string }>("SELECT id, name FROM clients WHERE company_id = $1", [companyId]),
    () => db.query<ProfitRow>(
      `SELECT to_char(d.doc_date, 'YYYY-MM') AS month,
              COALESCE(-sum(l.usd_minor) FILTER (WHERE l.account = 'income'), 0)::text AS income,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND l.truck_id IS NOT NULL), 0)::text AS truck_expenses,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND l.truck_id IS NULL), 0)::text AS company_expenses,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'fx_difference' AND l.truck_id IS NOT NULL), 0)::text AS trip_fx,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'fx_difference' AND l.truck_id IS NULL), 0)::text AS company_fx
         ${PROFIT_LINES}
        GROUP BY 1`,
      [companyId, previous.from, month.to],
    ),
  );

  const cashBalancesNow = cash.filter(moves).map(moneyOf).sort(byCurrency);
  const cashUsd = sum(cashBalancesNow.map((balance) => balance.usdMinor));

  const driverNames = new Map(drivers.rows.map((row) => [row.id, row.name]));
  const [wallets, pending] = [grouped(held), grouped(waiting)];
  const driverRows = [...new Set([...wallets.keys(), ...pending.keys()])]
    .map((id) => ({
      driver: { id: idOf(id), name: driverNames.get(id) ?? "" },
      balances: wallets.get(id)?.balances ?? [],
      usdMinor: (wallets.get(id)?.usd ?? 0n).toString(),
      pending: pending.get(id)?.balances ?? [],
      pendingUsdMinor: (pending.get(id)?.usd ?? 0n).toString(),
    }))
    .sort((a, b) => byName(a.driver.name, b.driver.name) || a.driver.id - b.driver.id);
  const walletsUsd = sum(driverRows.map((row) => row.usdMinor));
  const pendingUsd = sum(driverRows.map((row) => row.pendingUsdMinor));

  const clientNames = new Map(clients.rows.map((row) => [row.id, row.name]));
  const debts = grouped(owed);
  const debtRows = [...debts]
    .map(([id, group]) => ({ client: { id: idOf(id), name: clientNames.get(id) ?? "" }, balances: group.balances, usdMinor: group.usd.toString() }))
    .sort((a, b) => byName(a.client.name, b.client.name) || a.client.id - b.client.id);
  let [owedUsd, prepaidUsd] = [0n, 0n];
  for (const row of debtRows) {
    for (const balance of row.balances) {
      const usd = BigInt(balance.usdMinor);
      if (usd > 0n) owedUsd += usd;
      else prepaidUsd -= usd;
    }
  }

  const byMonth = new Map(profits.rows.map((row) => [row.month, row]));
  return {
    today,
    period: { closedThrough: status.closedThrough, next: status.next },
    cash: { balances: cashBalancesNow, usdMinor: cashUsd.toString() },
    drivers: { rows: driverRows, usdMinor: walletsUsd.toString(), pendingUsdMinor: pendingUsd.toString() },
    debts: { rows: debtRows, owedUsdMinor: owedUsd.toString(), prepaidUsdMinor: prepaidUsd.toString(), usdMinor: (owedUsd - prepaidUsd).toString() },
    profit: { month: profitOf(month, byMonth.get(month.from.slice(0, 7))), previous: profitOf(previous, byMonth.get(previous.from.slice(0, 7))) },
    totalUsdMinor: (cashUsd + walletsUsd + pendingUsd + owedUsd - prepaidUsd).toString(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The profit of the trucks

const truckFigures = (income: bigint, tripExpenses: bigint, salary: bigint, fx: bigint, truckExpenses: bigint): TruckFigures => ({
  incomeUsdMinor: income.toString(),
  tripExpensesUsdMinor: tripExpenses.toString(),
  salaryUsdMinor: salary.toString(),
  fxUsdMinor: fx.toString(),
  truckExpensesUsdMinor: truckExpenses.toString(),
  profitUsdMinor: (income - tripExpenses - salary - fx - truckExpenses).toString(),
});

export async function trucksReport(db: Queryable, companyId: string, period: Period): Promise<TrucksReport> {
  const [sums, trucks] = await inTurn(
    () => db.query<{ truck_id: string | null; income: string; trip_expenses: string; salary: string; truck_expenses: string; fx: string }>(
      `SELECT l.truck_id::text AS truck_id,
              COALESCE(-sum(l.usd_minor) FILTER (WHERE l.account = 'income'), 0)::text AS income,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND l.trip_id IS NOT NULL AND c.system_code IS DISTINCT FROM 'salary'), 0)::text AS trip_expenses,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND c.system_code = 'salary'), 0)::text AS salary,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND l.trip_id IS NULL AND c.system_code IS DISTINCT FROM 'salary'), 0)::text AS truck_expenses,
              COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'fx_difference'), 0)::text AS fx
         ${PROFIT_LINES}
        GROUP BY l.truck_id`,
      [companyId, period.from, period.to],
    ),
    () => db.query<{ id: string; plate: string; is_active: boolean }>("SELECT id, plate, is_active FROM trucks WHERE company_id = $1", [companyId]),
  );
  const byTruck = new Map(sums.rows.map((row) => [row.truck_id, row]));
  const rows: TrucksReport["trucks"] = [];
  const totals = { income: 0n, tripExpenses: 0n, salary: 0n, fx: 0n, truckExpenses: 0n };
  for (const truck of trucks.rows) {
    const row = byTruck.get(truck.id);
    const [income, tripExpenses, salary, fx, truckExpenses] = [row?.income ?? "0", row?.trip_expenses ?? "0", row?.salary ?? "0", row?.fx ?? "0", row?.truck_expenses ?? "0"].map(BigInt) as [bigint, bigint, bigint, bigint, bigint];
    const quiet = income === 0n && tripExpenses === 0n && salary === 0n && fx === 0n && truckExpenses === 0n;
    // A truck that is not used any more is a row only while it has figures in the period.
    if (quiet && !truck.is_active) continue;
    rows.push({ truck: { id: idOf(truck.id), plate: truck.plate, isActive: truck.is_active }, ...truckFigures(income, tripExpenses, salary, fx, truckExpenses) });
    totals.income += income;
    totals.tripExpenses += tripExpenses;
    totals.salary += salary;
    totals.fx += fx;
    totals.truckExpenses += truckExpenses;
  }
  rows.sort((a, b) => byName(a.truck.plate, b.truck.plate) || a.truck.id - b.truck.id);
  // What names no truck is the company's. The journal posts no income without a truck, and a salary names its trip.
  const own = byTruck.get(null);
  const companyExpenses = sum([own?.trip_expenses ?? "0", own?.salary ?? "0", own?.truck_expenses ?? "0"]) - BigInt(own?.income ?? "0");
  const companyFx = BigInt(own?.fx ?? "0");
  const figures = truckFigures(totals.income, totals.tripExpenses, totals.salary, totals.fx, totals.truckExpenses);
  return {
    ...period,
    trucks: rows,
    totals: figures,
    company: { expensesUsdMinor: companyExpenses.toString(), fxUsdMinor: companyFx.toString() },
    profitUsdMinor: (BigInt(figures.profitUsdMinor) - companyExpenses - companyFx).toString(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The trips

type TripSumRow = { trip_id: string; number: number; started_on: string | null; truck_id: string; plate: string; driver_id: string; driver_name: string; income: string; expenses: string; salary: string; fx: string };

const tripFigures = (income: bigint, expenses: bigint, salary: bigint, fx: bigint): TripFigures => ({
  incomeUsdMinor: income.toString(),
  expensesUsdMinor: expenses.toString(),
  salaryUsdMinor: salary.toString(),
  fxUsdMinor: fx.toString(),
  profitUsdMinor: (income - expenses - salary - fx).toString(),
});

const toReportTrip = (row: TripSumRow): ReportTrip => ({
  trip: { id: idOf(row.trip_id), number: row.number, startedOn: row.started_on },
  truck: { id: idOf(row.truck_id), plate: row.plate },
  driver: { id: idOf(row.driver_id), name: row.driver_name },
  ...tripFigures(BigInt(row.income), BigInt(row.expenses), BigInt(row.salary), BigInt(row.fx)),
});

/** The figures of the trips over a span of days ($2, $3): of all that have any, or of the one named ($4). */
const tripSums = (one: boolean): string => `
  WITH sums AS (
    SELECT l.trip_id,
           COALESCE(-sum(l.usd_minor) FILTER (WHERE l.account = 'income'), 0) AS income,
           COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND c.system_code IS DISTINCT FROM 'salary'), 0) AS expenses,
           COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND c.system_code = 'salary'), 0) AS salary,
           COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'fx_difference'), 0) AS fx
      ${PROFIT_LINES} AND ${one ? "l.trip_id = $4" : "l.trip_id IS NOT NULL"}
     GROUP BY l.trip_id
  )
  SELECT t.id::text AS trip_id, t.number, to_char(t.started_on, 'YYYY-MM-DD') AS started_on, t.truck_id::text AS truck_id, k.plate, t.driver_id::text AS driver_id, dr.name AS driver_name,
         COALESCE(s.income, 0)::text AS income, COALESCE(s.expenses, 0)::text AS expenses, COALESCE(s.salary, 0)::text AS salary, COALESCE(s.fx, 0)::text AS fx
    FROM trips t
    JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
    JOIN drivers dr ON dr.company_id = t.company_id AND dr.id = t.driver_id
    ${one ? "LEFT JOIN" : "JOIN"} sums s ON s.trip_id = t.id
   WHERE t.company_id = $1 AND ${one ? "t.id = $4" : "(s.income <> 0 OR s.expenses <> 0 OR s.salary <> 0 OR s.fx <> 0)"}
   ORDER BY t.number DESC, t.id DESC`;

export async function tripsReport(db: Queryable, companyId: string, period: Period): Promise<TripsReport> {
  const found = await db.query<TripSumRow>(tripSums(false), [companyId, period.from, period.to]);
  const trips = found.rows.map(toReportTrip);
  const total = (field: keyof TripFigures): bigint => sum(trips.map((trip) => trip[field]));
  return { ...period, trips, totals: tripFigures(total("incomeUsdMinor"), total("expensesUsdMinor"), total("salaryUsdMinor"), total("fxUsdMinor")) };
}

type TripLineRow = {
  trip_id: string;
  trip_number: number;
  doc_date: string;
  reversal: boolean;
  original_date: string | null;
  account: "income" | "expense" | "fx_difference";
  currency_code: string;
  amount_minor: string;
  usd_minor: string;
  system_code: string | null;
  name_ru: string | null;
  name_uz: string | null;
  parent_ru: string | null;
  parent_uz: string | null;
  driver_id: string | null;
  driver_name: string | null;
  client_name: string | null;
  from_ru: string | null;
  from_uz: string | null;
  to_ru: string | null;
  to_uz: string | null;
  wallet_lines: Array<{ currency: string; amountMinor: string }> | null;
};

/** The lines under trips, each with its document, its trip, and what it reverses or is reversed by. */
const tripLinesSource = `
    FROM entry_lines l
    JOIN documents d ON d.id = l.document_id
    JOIN trips t ON t.company_id = l.company_id AND t.id = l.trip_id
    LEFT JOIN documents o ON o.id = d.reverses_document_id
    LEFT JOIN documents r ON r.reverses_document_id = d.id`;

const tripLinesFilter = (one: boolean): string => `
   WHERE l.company_id = $1 AND d.company_id = $1 AND l.account IN ('income', 'expense', 'fx_difference')
     AND ${one ? "l.trip_id = $4" : "l.trip_id IS NOT NULL"}
     AND d.doc_date BETWEEN $2::date AND $3::date
     -- A document and its reversal of the same period are nothing together: neither is a row.
     AND NOT (r.id IS NOT NULL AND r.doc_date BETWEEN $2::date AND $3::date)
     AND NOT (o.id IS NOT NULL AND o.doc_date BETWEEN $2::date AND $3::date)`;

/**
 * The lines under the trips of a span of days ($2, $3): of every trip, or of the one named ($4). One query: see "THE
 * LIST UNDER A TRIP" at the top of this file for which documents are in it.
 */
const tripLines = (one: boolean): string => `
  SELECT l.trip_id::text AS trip_id, t.number AS trip_number, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
         d.kind = 'reversal' AS reversal, to_char(o.doc_date, 'YYYY-MM-DD') AS original_date,
         l.account, l.currency_code, l.amount_minor::text AS amount_minor, l.usd_minor::text AS usd_minor,
         c.system_code, c.name_ru, c.name_uz, p.name_ru AS parent_ru, p.name_uz AS parent_uz,
         l.driver_id::text AS driver_id, dr.name AS driver_name,
         cl.name AS client_name, f.name_ru AS from_ru, f.name_uz AS from_uz, g.name_ru AS to_ru, g.name_uz AS to_uz,
         CASE WHEN l.account = 'fx_difference' THEN (
           SELECT jsonb_agg(jsonb_build_object('currency', w.currency_code, 'amountMinor', w.amount_minor::text) ORDER BY w.id)
             FROM entry_lines w WHERE w.document_id = l.document_id AND w.account = 'driver_wallet'
         ) END AS wallet_lines
    ${tripLinesSource}
    LEFT JOIN expense_categories c ON c.company_id = l.company_id AND c.id = l.category_id
    LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
    LEFT JOIN drivers dr ON dr.company_id = l.company_id AND dr.id = l.driver_id
    LEFT JOIN loads ld ON ld.company_id = l.company_id AND ld.id = l.load_id AND l.account = 'income'
    LEFT JOIN clients cl ON cl.company_id = ld.company_id AND cl.id = ld.client_id
    LEFT JOIN cities f ON f.company_id = ld.company_id AND f.id = ld.from_city_id
    LEFT JOIN cities g ON g.company_id = ld.company_id AND g.id = ld.to_city_id
   ${tripLinesFilter(one)}
   ORDER BY t.number DESC, t.id DESC, d.doc_date, d.seq, l.id`;

/** How many lines the trips of a span of days ($2, $3) have under them: the rows of the second sheet of their file. */
const tripLinesCount = `SELECT count(*)::int AS lines ${tripLinesSource} ${tripLinesFilter(false)}`;

const namesOf = (ru: string | null, uz: string | null): Names | null => (ru === null || uz === null ? null : { nameRu: ru, nameUz: uz });

function toTripRow(row: TripLineRow): TripRow {
  const [amount, usd] = [BigInt(row.amount_minor), BigInt(row.usd_minor)];
  const kind: TripRow["kind"] = row.account === "income" ? "load" : row.account === "fx_difference" ? "exchange" : row.system_code === "salary" ? "salary" : "expense";
  // What left the wallet and what came into it: on a reversal the signs are turned, so the sides are read the other way round.
  const sides = row.wallet_lines ?? [];
  const gave = sides.find((side) => (BigInt(side.amountMinor) < 0n) !== row.reversal);
  const got = sides.find((side) => (BigInt(side.amountMinor) > 0n) !== row.reversal);
  const abs = (value: string): string => value.replace(/^-/, "");
  return {
    tripId: idOf(row.trip_id),
    tripNumber: row.trip_number,
    date: row.doc_date,
    kind,
    correctionOf: row.reversal ? row.original_date : null,
    category: kind === "expense" || kind === "salary" ? { ...namesOf(row.name_ru, row.name_uz)!, parent: namesOf(row.parent_ru, row.parent_uz) } : null,
    paidBy: kind === "expense" && row.driver_id !== null ? { id: idOf(row.driver_id), name: row.driver_name ?? "" } : null,
    load: kind === "load" ? { client: row.client_name ?? "", fromCity: namesOf(row.from_ru, row.from_uz), toCity: namesOf(row.to_ru, row.to_uz) } : null,
    exchange: kind === "exchange" && gave && got ? { fromCurrency: gave.currency, fromAmountMinor: abs(gave.amountMinor), toCurrency: got.currency, toAmountMinor: abs(got.amountMinor) } : null,
    currency: row.currency_code,
    // An income line is a credit: what the load earned is its amount with the sign turned.
    amountMinor: (kind === "load" ? -amount : amount).toString(),
    incomeUsdMinor: (kind === "load" ? -usd : 0n).toString(),
    expenseUsdMinor: (kind === "load" ? 0n : usd).toString(),
  };
}

/** How many lines `tripRows` would give for the period, without reading them. */
export async function tripRowsCount(db: Queryable, companyId: string, period: Period): Promise<number> {
  return (await db.query<{ lines: number }>(tripLinesCount, [companyId, period.from, period.to])).rows[0]?.lines ?? 0;
}

/** The lines under every trip of the period: the second sheet of the file of the trips. */
export async function tripRows(db: Queryable, companyId: string, period: Period): Promise<TripRow[]> {
  return (await db.query<TripLineRow>(tripLines(false), [companyId, period.from, period.to])).rows.map(toTripRow);
}

/** One trip over the period, with its lines; null when the company has no such trip. */
export async function tripRowsReport(db: Queryable, companyId: string, period: Period, tripId: string): Promise<TripRowsReport | null> {
  const found = await db.query<TripSumRow>(tripSums(true), [companyId, period.from, period.to, tripId]);
  const lines = await db.query<TripLineRow>(tripLines(true), [companyId, period.from, period.to, tripId]);
  if (!found.rows[0]) return null;
  return { ...period, trip: toReportTrip(found.rows[0]), rows: lines.rows.map(toTripRow) };
}

// ---------------------------------------------------------------------------------------------------------------
// The expenses by category

export type ExpenseFilter = { truck: { id: number; plate: string } | null; driver: { id: number; name: string } | null };

/** The truck and the driver a request filters by: rows of this company, or the refusal `not_found`. */
export async function expenseFilter(db: Queryable, companyId: string, truckId: string | undefined, driverId: string | undefined): Promise<ExpenseFilter> {
  const truck = truckId === undefined ? null : await db.query<{ id: string; plate: string }>("SELECT id, plate FROM trucks WHERE company_id = $1 AND id = $2", [companyId, truckId]);
  const driver = driverId === undefined ? null : await db.query<{ id: string; name: string }>("SELECT id, name FROM drivers WHERE company_id = $1 AND id = $2", [companyId, driverId]);
  if ((truck !== null && !truck.rows[0]) || (driver !== null && !driver.rows[0])) throw notFound();
  return {
    truck: truck === null ? null : { id: idOf(truck.rows[0]!.id), plate: truck.rows[0]!.plate },
    driver: driver === null ? null : { id: idOf(driver.rows[0]!.id), name: driver.rows[0]!.name },
  };
}

class Sums {
  private readonly byCurrencyCode = new Map<string, { amount: bigint; usd: bigint }>();
  usd = 0n;
  add(currency: string, amount: bigint, usd: bigint): void {
    const held = this.byCurrencyCode.get(currency) ?? { amount: 0n, usd: 0n };
    this.byCurrencyCode.set(currency, { amount: held.amount + amount, usd: held.usd + usd });
    this.usd += usd;
  }
  figures(): ExpenseSums {
    return {
      usdMinor: this.usd.toString(),
      amounts: [...this.byCurrencyCode].map(([currency, held]) => ({ currency, amountMinor: held.amount.toString(), usdMinor: held.usd.toString() })).sort(byCurrency),
    };
  }
}

export async function expensesReport(db: Queryable, companyId: string, period: Period, filter: ExpenseFilter): Promise<ExpensesReport> {
  const [sums, categories] = await inTurn(
    () => db.query<{ category_id: string; currency: string; amount: string; usd: string }>(
      `SELECT l.category_id::text AS category_id, l.currency_code AS currency, sum(l.amount_minor)::text AS amount, sum(l.usd_minor)::text AS usd
         FROM entry_lines l
         JOIN documents d ON d.id = l.document_id
        WHERE l.company_id = $1 AND d.company_id = $1 AND l.account = 'expense' AND d.doc_date BETWEEN $2::date AND $3::date
          AND ($4::bigint IS NULL OR l.truck_id = $4::bigint) AND ($5::bigint IS NULL OR l.driver_id = $5::bigint)
        GROUP BY l.category_id, l.currency_code
       HAVING sum(l.amount_minor) <> 0 OR sum(l.usd_minor) <> 0`,
      [companyId, period.from, period.to, filter.truck?.id ?? null, filter.driver?.id ?? null],
    ),
    () => db.query<{ id: string; parent_id: string | null; name_ru: string; name_uz: string; system_code: SystemCode | null }>("SELECT id, parent_id, name_ru, name_uz, system_code FROM expense_categories WHERE company_id = $1", [companyId]),
  );
  const known = new Map(categories.rows.map((row) => [row.id, row]));
  const parents = new Set(categories.rows.map((row) => row.parent_id).filter((id): id is string => id !== null));

  type Group = { sums: Sums; own: Sums; subs: Map<string, Sums> };
  const groups = new Map<string, Group>();
  const total = new Sums();
  for (const row of sums.rows) {
    const category = known.get(row.category_id);
    if (!category) continue;
    const top = category.parent_id ?? category.id;
    const group = groups.get(top) ?? { sums: new Sums(), own: new Sums(), subs: new Map<string, Sums>() };
    groups.set(top, group);
    const [amount, usd] = [BigInt(row.amount), BigInt(row.usd)];
    group.sums.add(row.currency, amount, usd);
    total.add(row.currency, amount, usd);
    if (category.parent_id === null) {
      group.own.add(row.currency, amount, usd);
    } else {
      const sub = group.subs.get(category.id) ?? new Sums();
      group.subs.set(category.id, sub);
      sub.add(row.currency, amount, usd);
    }
  }
  const named = (id: string) => ({ id: idOf(id), nameRu: known.get(id)!.name_ru, nameUz: known.get(id)!.name_uz });
  /** The larger first; then by the name. */
  const order = (a: { usd: bigint; name: string }, b: { usd: bigint; name: string }): number => (a.usd === b.usd ? byName(a.name, b.name) : a.usd > b.usd ? -1 : 1);
  const list = [...groups]
    .sort(([a, groupA], [b, groupB]) => order({ usd: groupA.sums.usd, name: known.get(a)!.name_ru }, { usd: groupB.sums.usd, name: known.get(b)!.name_ru }))
    .map(([id, group]) => {
      const subcategories: ExpensesReport["categories"][number]["subcategories"] = [...group.subs]
        .sort(([a, sumsA], [b, sumsB]) => order({ usd: sumsA.usd, name: known.get(a)!.name_ru }, { usd: sumsB.usd, name: known.get(b)!.name_ru }))
        .map(([subId, subSums]) => ({ category: named(subId), ...subSums.figures() }));
      // A category that has subcategories and was spent on itself (before it got them): the line "without a subcategory".
      const own = group.own.figures();
      if (parents.has(id) && own.amounts.length > 0) subcategories.push({ category: null, ...own });
      return { category: { ...named(id), systemCode: known.get(id)!.system_code }, ...group.sums.figures(), subcategories };
    });
  return { ...period, truck: filter.truck, driver: filter.driver, categories: list, totals: total.figures() };
}

// ---------------------------------------------------------------------------------------------------------------
// The debts of the clients

export async function debtsReport(db: Queryable, companyId: string, today: string): Promise<DebtsReport> {
  const [journal, loads, payments, clients, settings] = await inTurn(
    // The journal: what was accrued, what was paid, and what is carried. A reversal counts with the kind of what it cancels.
    () => db.query<{ client_id: string; currency: string; balance: string; usd: string; accrued: string; accrued_usd: string; paid: string; paid_usd: string }>(
      `SELECT l.client_id::text AS client_id, l.currency_code AS currency, sum(l.amount_minor)::text AS balance, sum(l.usd_minor)::text AS usd,
              COALESCE(sum(l.amount_minor) FILTER (WHERE COALESCE(o.kind, d.kind) IN ('load_accrual', 'opening_balance')), 0)::text AS accrued,
              COALESCE(sum(l.usd_minor) FILTER (WHERE COALESCE(o.kind, d.kind) IN ('load_accrual', 'opening_balance')), 0)::text AS accrued_usd,
              COALESCE(-sum(l.amount_minor) FILTER (WHERE COALESCE(o.kind, d.kind) = 'client_payment'), 0)::text AS paid,
              COALESCE(-sum(l.usd_minor) FILTER (WHERE COALESCE(o.kind, d.kind) = 'client_payment'), 0)::text AS paid_usd
         FROM entry_lines l
         JOIN documents d ON d.id = l.document_id
         LEFT JOIN documents o ON o.id = d.reverses_document_id
        WHERE l.company_id = $1 AND l.account = 'client_receivable'
        GROUP BY l.client_id, l.currency_code`,
      [companyId],
    ),
    // The loads that stand, with what the payments that stand closed of each: what is unpaid, and how old it is on the day $2.
    () => db.query<{ client_id: string; currency: string; unpaid: string; unpaid_loads: number; oldest: string | null; oldest_days: number | null; age30: string; age60: string; age90: string; older: string; overdue: string }>(
      `SELECT x.client_id::text AS client_id, x.currency_code AS currency, sum(x.left_minor)::text AS unpaid,
              (count(*) FILTER (WHERE x.left_minor > 0))::int AS unpaid_loads,
              to_char(min(x.load_date) FILTER (WHERE x.left_minor > 0), 'YYYY-MM-DD') AS oldest,
              max(x.days) FILTER (WHERE x.left_minor > 0) AS oldest_days,
              COALESCE(sum(x.left_minor) FILTER (WHERE x.days <= 30), 0)::text AS age30,
              COALESCE(sum(x.left_minor) FILTER (WHERE x.days BETWEEN 31 AND 60), 0)::text AS age60,
              COALESCE(sum(x.left_minor) FILTER (WHERE x.days BETWEEN 61 AND 90), 0)::text AS age90,
              COALESCE(sum(x.left_minor) FILTER (WHERE x.days > 90), 0)::text AS older,
              COALESCE(sum(x.left_minor) FILTER (WHERE x.days > (SELECT s.payment_due_days FROM company_settings s WHERE s.company_id = $1)), 0)::text AS overdue
         FROM (
           SELECT l.client_id, l.currency_code, l.load_date, l.amount_minor - COALESCE(a.paid_minor, 0) AS left_minor, GREATEST($2::date - l.load_date, 0) AS days
             FROM live_loads l
             LEFT JOIN (SELECT load_id, sum(amount_minor) AS paid_minor FROM live_payment_allocations WHERE company_id = $1 GROUP BY load_id) a ON a.load_id = l.id
            WHERE l.company_id = $1
         ) x
        GROUP BY x.client_id, x.currency_code`,
      [companyId, today],
    ),
    // The payments that stand, with what of each closed no load: the prepayment.
    () => db.query<{ client_id: string; currency: string; prepaid: string }>(
      `SELECT p.client_id::text AS client_id, p.settled_currency AS currency, sum(p.settled_amount_minor - COALESCE(a.allocated_minor, 0))::text AS prepaid
         FROM live_payments p
         LEFT JOIN (SELECT payment_id, sum(amount_minor) AS allocated_minor FROM live_payment_allocations WHERE company_id = $1 GROUP BY payment_id) a ON a.payment_id = p.id
        WHERE p.company_id = $1
        GROUP BY p.client_id, p.settled_currency`,
      [companyId],
    ),
    () => db.query<{ id: string; name: string }>("SELECT id, name FROM clients WHERE company_id = $1", [companyId]),
    () => db.query<{ payment_due_days: number }>("SELECT payment_due_days FROM company_settings WHERE company_id = $1", [companyId]),
  );
  const dueDays = settings.rows[0]?.payment_due_days ?? 30;
  const keyOf = (row: { client_id: string; currency: string }): string => `${row.client_id}:${row.currency}`;
  const loadSide = new Map(loads.rows.map((row) => [keyOf(row), row]));
  const paymentSide = new Map(payments.rows.map((row) => [keyOf(row), row]));
  const names = new Map(clients.rows.map((row) => [row.id, row.name]));

  const byClient = new Map<string, DebtRow[]>();
  for (const row of journal.rows) {
    const load = loadSide.get(keyOf(row));
    const prepaid = paymentSide.get(keyOf(row))?.prepaid ?? "0";
    const unpaid = load?.unpaid ?? "0";
    // A line that carries nothing and has nothing open is no line: the client is settled in this currency.
    if (row.balance === "0" && row.usd === "0" && unpaid === "0" && prepaid === "0") continue;
    const rows = byClient.get(row.client_id) ?? [];
    byClient.set(row.client_id, rows);
    rows.push({
      currency: row.currency,
      accruedMinor: row.accrued,
      paidMinor: row.paid,
      balanceMinor: row.balance,
      usdMinor: row.usd,
      accruedUsdMinor: row.accrued_usd,
      paidUsdMinor: row.paid_usd,
      revaluationUsdMinor: (BigInt(row.usd) - BigInt(row.accrued_usd) + BigInt(row.paid_usd)).toString(),
      unpaidMinor: unpaid,
      prepaidMinor: prepaid,
      unpaidLoads: load?.unpaid_loads ?? 0,
      oldestUnpaidDate: load?.oldest ?? null,
      oldestDays: load?.oldest_days ?? null,
      aging: { upTo30Minor: load?.age30 ?? "0", upTo60Minor: load?.age60 ?? "0", upTo90Minor: load?.age90 ?? "0", olderMinor: load?.older ?? "0" },
      // What is unpaid of the loads the client has owed for longer than the company gives a client to pay.
      overdueMinor: load?.overdue ?? "0",
      overdue: load?.oldest_days != null && isOverdue(load.oldest_days, dueDays),
    });
  }
  const list = [...byClient]
    .map(([id, rows]) => ({ client: { id: idOf(id), name: names.get(id) ?? "" }, usdMinor: sum(rows.map((row) => row.usdMinor)).toString(), rows: rows.sort(byCurrency) }))
    // The largest debt first; then by the name.
    .sort((a, b) => (a.usdMinor === b.usdMinor ? byName(a.client.name, b.client.name) || a.client.id - b.client.id : BigInt(a.usdMinor) > BigInt(b.usdMinor) ? -1 : 1));

  const currencies = new Map<string, { balance: bigint; usd: bigint }>();
  let [owed, prepaid] = [0n, 0n];
  for (const client of list) {
    for (const row of client.rows) {
      const usd = BigInt(row.usdMinor);
      if (usd > 0n) owed += usd;
      else prepaid -= usd;
      const held = currencies.get(row.currency) ?? { balance: 0n, usd: 0n };
      currencies.set(row.currency, { balance: held.balance + BigInt(row.balanceMinor), usd: held.usd + usd });
    }
  }
  return {
    today,
    dueDays,
    clients: list,
    totals: {
      owedUsdMinor: owed.toString(),
      prepaidUsdMinor: prepaid.toString(),
      usdMinor: (owed - prepaid).toString(),
      currencies: [...currencies].map(([currency, held]) => ({ currency, balanceMinor: held.balance.toString(), usdMinor: held.usd.toString() })).sort(byCurrency),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The routes

export type ReportsOptions = {
  pool: pg.Pool;
  now: () => Date;
  timeZone: string;
  monthEnd: MonthEnd;
  /** EXPORT_ROWS_MAX unless a test says less. */
  exportRowsMax?: number;
  /** What the files are made through: a queue of its own (`oneAtATime`) unless a test watches it. */
  exportQueue?: Queue;
};

const NUMBER = { type: "string", pattern: "^[1-9][0-9]{0,15}$" } as const;
const NO_QUERY = { type: "object", additionalProperties: false, properties: {} } as const;
const PERIOD_QUERY = { type: "object", required: ["from", "to"], additionalProperties: false, properties: { from: DAY, to: DAY } } as const;
const EXPENSES_QUERY = { type: "object", required: ["from", "to"], additionalProperties: false, properties: { from: DAY, to: DAY, truckId: NUMBER, driverId: NUMBER } } as const;
const LANG = { type: "string", enum: LANGS } as const;
/**
 * `<session>.<expiry in seconds>.<HMAC-SHA256 in base64url>`. The 32 bytes of the signature are 43 characters, the
 * last of which carries four bits and two that are always zero: only the sixteen characters with those two bits zero
 * end a ticket, so a signature has one spelling (a decoder would take four).
 */
const TICKET_PATTERN = "^[1-9][0-9]{0,17}\\.[1-9][0-9]{0,11}\\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$";
const TICKET = new RegExp(TICKET_PATTERN);
const EXPORT_PARAMS = { type: "object", required: ["report"], properties: { report: { type: "string", enum: REPORTS } } } as const;
const EXPORT_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { from: DAY, to: DAY, truckId: NUMBER, driverId: NUMBER, lang: LANG, ticket: { type: "string", pattern: TICKET_PATTERN } },
} as const;
const LINK_BODY = {
  type: "object",
  required: ["report"],
  additionalProperties: false,
  properties: { report: { type: "string", enum: REPORTS }, from: DAY, to: DAY, truckId: ID, driverId: ID, lang: LANG },
} as const;

/** What a file is asked by: the report and what narrows it, as the texts a query carries. */
type Asked = { report: ReportName; from?: string; to?: string; truckId?: string; driverId?: string };
type ExportQuery = Omit<Asked, "report"> & { lang?: Lang; ticket?: string };
type LinkBody = { report: ReportName; from?: string; to?: string; truckId?: number; driverId?: number; lang?: Lang };

/** What the ticket of a link signs besides the session and the expiry: the report and every parameter, in a fixed order. */
const signedText = (asked: Asked, lang: string): string =>
  [asked.report, `from=${asked.from ?? ""}`, `to=${asked.to ?? ""}`, `truckId=${asked.truckId ?? ""}`, `driverId=${asked.driverId ?? ""}`, `lang=${lang}`].join("\n");

const macOf = (tokenHash: string, sessionId: string, expires: number, signed: string): Buffer => createHmac("sha256", tokenHash).update(`safar-report-v1\n${sessionId}\n${expires}\n${signed}`).digest();

type SessionRow = { session_id: string; token_hash: string; user_id: string; user_name: string; lang: Lang; company_id: string; company_name: string; app_name: string; role: AuthContext["role"] };

export async function registerReports(app: FastifyInstance, options: ReportsOptions) {
  const { pool, now, timeZone, monthEnd } = options;
  const exportRowsMax = options.exportRowsMax ?? EXPORT_ROWS_MAX;
  const oneFileAtATime = options.exportQueue ?? oneAtATime();
  /** The file of the trips is refused when it would list more lines than a file may. */
  const requireFits = async (db: Queryable, companyId: string, period: Period): Promise<void> => {
    if ((await tripRowsCount(db, companyId, period)) > exportRowsMax) throw new Refusal(400, "report_too_large");
  };
  /** The owner and the admin read the reports; a driver and the office do not. */
  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || (request.auth.role !== "admin" && request.auth.role !== "owner")) return reply.code(403).send({ error: "forbidden" });
  };
  const readers = { onRequest: [app.authenticate, requireReader] };

  /** A refusal becomes the answer `{"error": code}`; anything else is the server's own fault. */
  const answered = async <Result>(reply: FastifyReply, work: () => Promise<Result>): Promise<Result | undefined> => {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await reply.code(error.status).send({ error: error.code });
      return undefined;
    }
  };

  /** A live session of an active member, by its id, with the hash of its token: what a ticket is checked against. */
  const sessionOf = async (sessionId: string): Promise<SessionRow | undefined> =>
    (
      await pool.query<SessionRow>(
        `SELECT s.id::text AS session_id, s.token_hash, u.id AS user_id, m.name AS user_name, u.lang,
                c.id AS company_id, c.name AS company_name, cs.app_name, m.role
           FROM sessions s
           JOIN memberships m ON m.company_id = s.company_id AND m.user_id = s.user_id
           JOIN users u ON u.id = s.user_id
           JOIN companies c ON c.id = s.company_id
           JOIN company_settings cs ON cs.company_id = s.company_id
          WHERE s.id = $1 AND s.expires_at > $2 AND m.is_active`,
        [sessionId, now()],
      )
    ).rows[0];

  /**
   * Who asks for a file: the bearer of a ticket (see the top of this file), or the session of the cookie as
   * everywhere. A ticket that is no ticket, has run out, was signed for another file or belongs to a session that is
   * gone is nobody: 401, whatever cookie came with it.
   */
  const authenticateExport = async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as Record<string, unknown>;
    if (query.ticket === undefined) return app.authenticate(request, reply);
    const refuse = () => reply.code(401).send({ error: "unauthorized" });
    const { ticket } = query;
    if (typeof ticket !== "string" || !TICKET.test(ticket)) return refuse();
    const [sessionId, expiry, mac] = ticket.split(".") as [string, string, string];
    const expires = Number(expiry);
    if (expires * 1000 <= now().getTime()) return refuse();
    const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
    const report = (request.params as { report?: unknown }).report;
    if (typeof report !== "string") return refuse();
    const session = await sessionOf(sessionId);
    if (!session) return refuse();
    const asked = { report: report as ReportName, from: text(query.from), to: text(query.to), truckId: text(query.truckId), driverId: text(query.driverId) };
    const expected = macOf(session.token_hash, session.session_id, expires, signedText(asked, text(query.lang) ?? ""));
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refuse();
    request.auth = {
      sessionId: session.session_id,
      user: { id: session.user_id, name: session.user_name, lang: session.lang },
      company: { id: session.company_id, name: session.company_name, appName: session.app_name },
      role: session.role,
      canSwitchRole: false,
    };
    // Telegram for the web fetches the file from its own page; it carries no cookie, the ticket is all it has.
    reply.header("Access-Control-Allow-Origin", "https://web.telegram.org");
  };

  /** What is asked, checked: a period where the report has one, and nothing a report does not take. */
  const checked = (asked: Asked): { period: Period | null } => {
    const periodic = asked.report === "trucks" || asked.report === "trips" || asked.report === "expenses";
    if (!periodic && (asked.from !== undefined || asked.to !== undefined)) throw badRequest();
    if (asked.report !== "expenses" && (asked.truckId !== undefined || asked.driverId !== undefined)) throw badRequest();
    return { period: periodic ? periodOf(asked.from, asked.to) : null };
  };

  /** The figures of a report, read in one snapshot. */
  const read = (companyId: string, asked: Asked): Promise<ReportData> => {
    const { period } = checked(asked);
    return snapshot(pool, async (db): Promise<ReportData> => {
      switch (asked.report) {
        case "summary":
          return { report: "summary", data: await summaryReport(db, companyId, { now: now(), timeZone, auto: monthEnd.running, graceDays: monthEnd.graceDays }) };
        case "trucks":
          return { report: "trucks", data: await trucksReport(db, companyId, period!) };
        case "trips":
          await requireFits(db, companyId, period!);
          return { report: "trips", data: await tripsReport(db, companyId, period!), rows: await tripRows(db, companyId, period!) };
        case "expenses":
          return { report: "expenses", data: await expensesReport(db, companyId, period!, await expenseFilter(db, companyId, asked.truckId, asked.driverId)) };
        case "debts":
          return { report: "debts", data: await debtsReport(db, companyId, businessDay(now(), timeZone)) };
      }
    });
  };

  app.get("/api/reports/summary", { ...readers, schema: { querystring: NO_QUERY } }, async (request, reply) => {
    const report = await answered(reply, () => read(request.auth!.company.id, { report: "summary" }));
    return report ? report.data : reply;
  });

  app.get<{ Querystring: Period }>("/api/reports/trucks", { ...readers, schema: { querystring: PERIOD_QUERY } }, async (request, reply) => {
    const report = await answered(reply, () => read(request.auth!.company.id, { report: "trucks", ...request.query }));
    return report ? report.data : reply;
  });

  app.get<{ Querystring: Period }>("/api/reports/diesel", { ...readers, schema: { querystring: PERIOD_QUERY } }, async (request, reply) => {
    const report = await answered(reply, async () => dieselReport(pool, request.auth!.company.id, periodOf(request.query.from, request.query.to)));
    return report ?? reply;
  });

  app.get<{ Querystring: Period }>("/api/reports/trips", { ...readers, schema: { querystring: PERIOD_QUERY } }, async (request, reply) => {
    const { from, to } = request.query;
    const report = await answered(reply, async () => {
      const period = periodOf(from, to);
      return snapshot(pool, (db) => tripsReport(db, request.auth!.company.id, period));
    });
    return report ?? reply;
  });

  app.get<{ Params: { id: string }; Querystring: Period }>("/api/reports/trips/:id", { ...readers, schema: { params: ID_PARAMS, querystring: PERIOD_QUERY } }, async (request, reply) => {
    const { from, to } = request.query;
    const report = await answered(reply, async () => {
      const period = periodOf(from, to);
      const found = await snapshot(pool, (db) => tripRowsReport(db, request.auth!.company.id, period, request.params.id));
      if (found === null) throw notFound();
      return found;
    });
    return report ?? reply;
  });

  app.get<{ Querystring: Period & { truckId?: string; driverId?: string } }>("/api/reports/expenses", { ...readers, schema: { querystring: EXPENSES_QUERY } }, async (request, reply) => {
    const report = await answered(reply, () => read(request.auth!.company.id, { report: "expenses", ...request.query }));
    return report ? report.data : reply;
  });

  app.get("/api/reports/debts", { ...readers, schema: { querystring: NO_QUERY } }, async (request, reply) => {
    const report = await answered(reply, () => read(request.auth!.company.id, { report: "debts" }));
    return report ? report.data : reply;
  });

  // The file of a report. A plain GET that answers an attachment: a browser opens it as a link, Telegram's own
  // downloader fetches it by its address. The name is given twice, as RFC 6266 has it: in plain ASCII for whoever
  // reads nothing else, and in the reader's language (RFC 5987) for everybody who does.
  app.get<{ Params: { report: ReportName }; Querystring: ExportQuery }>(
    "/api/reports/export/:report",
    { onRequest: [authenticateExport, requireReader], schema: { params: EXPORT_PARAMS, querystring: EXPORT_QUERY } },
    async (request, reply) => {
      const auth = request.auth!;
      const { lang: askedLang, ticket: _ticket, ...narrowing } = request.query;
      const lang = askedLang ?? auth.user.lang;
      const file = await answered(reply, () =>
        oneFileAtATime(async () => {
          const report = await read(auth.company.id, { report: request.params.report, ...narrowing });
          const exponents = await pool.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies");
          const decimals = new Map(exponents.rows.map((row) => [row.code, row.minor_exponent]));
          const at = now();
          const sheets = reportSheets(report, { lang, companyName: auth.company.name, generatedAt: at, timeZone, decimals: (currency) => decimals.get(currency) ?? 2 });
          return { body: await xlsx(sheets, at), names: exportFileNames(report.report, lang, spanOf(report)) };
        }),
      );
      if (!file) return reply;
      return reply
        .header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        .header("Content-Disposition", `attachment; filename="${file.names.ascii}"; filename*=UTF-8''${encodeRFC5987(file.names.localized)}`)
        .header("X-Content-Type-Options", "nosniff")
        .send(file.body);
    },
  );

  // A link to the file of a report that needs no cookie: see the top of this file. Nothing is written, but it is a
  // POST: it hands out a way in, so it goes through the Origin check of every write.
  app.post<{ Body: LinkBody }>("/api/reports/export-links", { ...readers, schema: { body: LINK_BODY } }, async (request, reply) => {
    const auth = request.auth!;
    const body = request.body;
    const asked: Asked = { report: body.report, from: body.from, to: body.to, truckId: body.truckId?.toString(), driverId: body.driverId?.toString() };
    const lang = body.lang ?? auth.user.lang;
    const link = await answered(reply, async () => {
      const { period } = checked(asked);
      // What the file would refuse is refused here, where the web app can still say why.
      if (asked.report === "expenses") await expenseFilter(pool, auth.company.id, asked.truckId, asked.driverId);
      if (asked.report === "trips") await requireFits(pool, auth.company.id, period!);
      const session = await sessionOf(auth.sessionId);
      if (!session) throw new Refusal(401, "unauthorized");
      const expires = Math.floor((now().getTime() + TICKET_TTL_MS) / 1000);
      const ticket = `${session.session_id}.${expires}.${macOf(session.token_hash, session.session_id, expires, signedText(asked, lang)).toString("base64url")}`;
      const query = new URLSearchParams();
      for (const name of ["from", "to", "truckId", "driverId"] as const) if (asked[name] !== undefined) query.set(name, asked[name]);
      query.set("lang", lang);
      query.set("ticket", ticket);
      const span = period ?? { day: businessDay(now(), timeZone) };
      return { url: `/api/reports/export/${asked.report}?${query.toString()}`, fileName: exportFileNames(asked.report, lang, span).localized, expiresAt: new Date(expires * 1000).toISOString() };
    });
    return link ?? reply;
  });
}

/** A text as RFC 5987 writes it in a header: UTF-8, every byte outside its "attr-char" set percent-encoded. */
export function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}
