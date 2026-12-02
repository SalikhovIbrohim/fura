import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver, type MonthEndStatus } from "./helpers/month-end.js";
import { paymentsKit } from "./helpers/payments.js";
import { cents } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The closing of the month and the opening balances under a long random run of everything the people of a company
 * do, over four months: the books started with opening balances of the desk, of every wallet and of clients (and
 * more of them entered, corrected and cancelled along the way), money in and out of the desk, expenses, advances and
 * returns, the drivers' own expenses, debts of clients and their payments in one currency or two, trips confirmed
 * (which revalues a wallet), corrections and cancellations of documents of the running month and of months long
 * closed, a rate of a closed day corrected and the day revalued again. The months are closed the three ways they can be: by the timer on time, by the timer days late (a server
 * that was down, with documents written meanwhile), by the admin's hand on the last day.
 *
 * What must hold, whatever was done and in whatever order:
 *   * right after a month is closed on its day D, every balance in a currency other than the dollar (the desk, each
 *     wallet, each debt) is carried through D at exactly its amount at the rate of D, by an arithmetic of the test's
 *     own (`cents`), and a balance of no amount at nothing;
 *   * the figures of a closed month (the sum of every account over the documents dated in it, and every balance
 *     through its last day) never change again, whatever is corrected, cancelled or revalued afterwards;
 *   * every document balances and the journal sums to nothing; the debts agree with the loads and the payments;
 *   * the day the periods are closed through only moves forward, a month at a time;
 *   * after a closed day is revalued again at a corrected rate, every balance that no later revaluation has counted
 *     is valued through that day at the corrected rate;
 *   * an opening balance, its correction and its cancellation never put a line on an account of income, of expense
 *     or of an exchange difference: only the desk, a wallet, a debt and the capital of the owner;
 *   * what the launch screen says was entered is what the journal holds against the capital of the owner;
 *   * a balance the screen says has operations is corrected and cancelled no more, and one it says has none still is;
 *   * no step is ever answered with a fault: a refusal is a 4xx with a machine code.
 */
describe("the invariant of the closing of the month", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;
  let allocations: ReturnType<typeof paymentsKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
    allocations = paymentsKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** A generator of numbers that gives the same run for the same seed (mulberry32). */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const dayPlus = (day: string, days: number): string => {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(Date.UTC(year!, month! - 1, date! + days)).toISOString().slice(0, 10);
  };
  const FIRST = "2026-08-03";
  const LAST = "2026-12-07";
  const DAYS: string[] = [];
  for (let day = FIRST; day <= LAST; day = dayPlus(day, 1)) DAYS.push(day);
  /** The last days of the months of the run, and how each is closed. */
  const MONTH_ENDS = ["2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30"];
  const CURRENCIES = ["USD", "UZS", "RUB"] as const;
  /** About a dollar in the minor units of a currency. */
  const SCALE: Record<string, number> = { USD: 1, UZS: 12500, RUB: 100 };
  /** A rate for every day of the run: the soum weakens with a wobble, the rouble wanders. */
  const rateOf = (currency: string, index: number): string => (currency === "UZS" ? String(12000 + index * 9 + (index % 7) * 13) : (100 - index * 0.11 + (index % 5) * 0.4).toFixed(2));

  for (const seed of [20261231, 17]) {
    it(`holds through four months of random operations and every way of closing a month (seed ${seed})`, { timeout: 300_000 }, async () => {
      const next = random(seed);
      const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
      const chance = (probability: number) => next() < probability;
      const between = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
      /** Between 5.00 and `most` dollars' worth, in whole units of the currency. */
      const amount = (currency: string, most = 800) => String(between(5, most) * SCALE[currency]! * 100);

      // The rates the company has, by day and currency: what the test counts by. A repeat changes the rate of a closed day here too.
      const rates = new Map<string, string>();
      const rateRows: Array<[string, string, string]> = [];
      for (const [index, day] of [dayPlus(FIRST, -1), ...DAYS].entries()) for (const currency of ["UZS", "RUB"]) rateRows.push([currency, day, rateOf(currency, index)]);
      for (const [currency, day, rate] of rateRows) rates.set(`${currency}:${day}`, rate);

      kit.at(FIRST);
      const company: Company = await kit.newCompany(`Month ends ${seed}`, rateRows);
      const drivers: Array<Driver & { tripId: number }> = [];
      for (const name of ["Первый", "Второй", "Третий"]) drivers.push(await kit.onRoad(company, `${name} ${seed}`));
      const clients = [await kit.newClient(company, `Клиент А ${seed}`), await kit.newClient(company, `Клиент Б ${seed}`), await kit.newClient(company, `Клиент В ${seed}`)];
      const [officeCategory, otherCategory, incomeType] = [await kit.categoryId(company, "Связь и офис"), await kit.categoryId(company, "Другое"), await kit.incomeType(company)];

      type Payment = { id: string; docDate: string; clientId: number; cancelled: boolean };
      type CashExpense = { expenseId: string; documentId: string; docDate: string; cancelled: boolean };
      /** An opening balance: `id` is its current document (the desk, a wallet) or its load (a debt). */
      type Opening = { kind: "cash" | "wallet" | "debt"; id: string; docDate: string; loadDate?: string; driverId?: number; gone: boolean };
      const payments: Payment[] = [];
      const expenses: CashExpense[] = [];
      const openings: Opening[] = [];
      const done: Record<string, number> = {};
      const refusals: Record<string, number> = {};

      /** The answer of a step: written (2xx), or refused with a machine code. Never a fault. */
      const settle = async <Body>(name: string, response: Response): Promise<Body | null> => {
        const body = (await response.json()) as Body & { error?: string };
        if (response.ok) {
          done[name] = (done[name] ?? 0) + 1;
          return body;
        }
        expect(response.status, `${name}: ${JSON.stringify(body)}`).toBeLessThan(500);
        expect(body, name).toEqual({ error: expect.stringMatching(/^[a-z_]+$/) });
        refusals[`${name}: ${body.error}`] = (refusals[`${name}: ${body.error}`] ?? 0) + 1;
        return null;
      };

      let today = FIRST;
      let closedThrough = null as string | null;
      /** A day a new document may be dated: today, or up to six days back while that day is in an open period. */
      const openDay = (): string => {
        const back = chance(0.6) ? 0 : between(1, 6);
        const day = dayPlus(today, -back);
        return day < FIRST || (closedThrough !== null && day <= closedThrough) ? today : day;
      };

      /** A correction of an opening balance on its own day: another currency and amount. Refused once it has operations. */
      const correctOpening = async (opening: Opening): Promise<boolean> => {
        const currency = pick(CURRENCIES);
        const money = { documentId: uuid(), docDate: opening.docDate, currency, amountMinor: amount(currency, 1000) };
        const response =
          opening.kind === "cash"
            ? await kit.putCash(company.admin, opening.id, money)
            : opening.kind === "wallet"
              ? await kit.putWallet(company.admin, opening.id, { ...money, driverId: opening.driverId })
              : await kit.putDebt(company.admin, opening.id, { ...money, loadDate: opening.loadDate });
        if (!(await settle("opening corrected", response))) return false;
        if (opening.kind !== "debt") opening.id = money.documentId;
        return true;
      };

      // The books start with opening balances, entered on the first day before anything is done: the desk in every
      // currency and the wallet of every driver. Each is corrected once: nothing was done with it yet, so it may be.
      for (const currency of CURRENCIES) {
        const body = { id: uuid(), docDate: FIRST, currency, amountMinor: amount(currency, 5000) };
        await kit.ok(await postJson(app, "/api/cash/opening", body, company.admin), 201);
        const opening: Opening = { kind: "cash", id: body.id, docDate: FIRST, gone: false };
        openings.push(opening);
        expect(await correctOpening(opening), `the opening balance of the desk in ${currency}`).toBe(true);
      }
      for (const driver of drivers) {
        const body = await kit.openWallet(company, driver.id, { docDate: FIRST, currency: pick(CURRENCIES), amountMinor: amount("USD", 300) });
        const opening: Opening = { kind: "wallet", id: body.id, docDate: FIRST, driverId: driver.id, gone: false };
        openings.push(opening);
        expect(await correctOpening(opening), `the opening balance of ${driver.name}`).toBe(true);
      }

      // -----------------------------------------------------------------------------------------------------------
      // The steps

      const steps: Array<[number, string, () => Promise<void>]> = [
        [
          20,
          "contribution",
          async () => {
            const currency = pick(CURRENCIES);
            await settle("contribution", await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: openDay(), currency, amountMinor: amount(currency, 3000) }, company.owner));
          },
        ],
        [
          4,
          "withdrawal",
          async () => {
            const currency = pick(CURRENCIES);
            await settle("withdrawal", await postJson(app, "/api/cash/withdrawals", { id: uuid(), docDate: openDay(), currency, amountMinor: amount(currency, 300) }, company.owner));
          },
        ],
        [
          9,
          "cash expense",
          async () => {
            const currency = pick(CURRENCIES);
            const body = { id: uuid(), expenseId: uuid(), docDate: openDay(), categoryId: officeCategory, scope: "company", currency, amountMinor: amount(currency, 200) };
            if (await settle("cash expense", await postJson(app, "/api/cash/expenses", body, company.owner))) expenses.push({ expenseId: body.expenseId, documentId: body.id, docDate: body.docDate, cancelled: false });
          },
        ],
        [
          5,
          "cash expense corrected",
          async () => {
            const expense = pick(expenses.filter((item) => !item.cancelled));
            if (!expense) return;
            const currency = pick(CURRENCIES);
            const id = uuid();
            // Its own day, whatever period that day is in by now.
            if (await settle("cash expense corrected", await putJson(app, `/api/cash/expenses/${expense.expenseId}`, { id, docDate: expense.docDate, categoryId: officeCategory, scope: "company", currency, amountMinor: amount(currency, 200) }, company.owner))) expense.documentId = id;
          },
        ],
        [
          2,
          "cash expense cancelled",
          async () => {
            const expense = pick(expenses.filter((item) => !item.cancelled));
            if (!expense) return;
            if (await settle("cash expense cancelled", await postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, company.owner))) expense.cancelled = true;
          },
        ],
        [
          12,
          "advance",
          async () => {
            const driver = pick(drivers);
            const currency = pick(CURRENCIES);
            const body = kit.advanceBody(driver.id, { docDate: openDay(), currency, amountMinor: amount(currency, 600) });
            if (!(await settle("advance", await kit.postAdvance(company.owner, body)))) return;
            // Most are confirmed at once; some wait, and some of those never get into the wallet.
            if (chance(0.85)) await settle("advance confirmed", await kit.confirm(driver.cookie, body.id));
          },
        ],
        [
          5,
          "return",
          async () => {
            const currency = pick(CURRENCIES);
            await settle("return", await kit.postReturn(company.owner, pick(drivers).id, kit.returnBody({ docDate: openDay(), currency, amountMinor: amount(currency, 200) })));
          },
        ],
        [
          10,
          "driver expense",
          async () => {
            const currency = pick(CURRENCIES);
            await settle("driver expense", await kit.postExpense(pick(drivers).cookie, kit.expenseBody(otherCategory, { docDate: openDay(), currency, amountMinor: amount(currency, 150) })));
          },
        ],
        [
          5,
          "trip confirmed",
          async () => {
            // The wallet of the driver is revalued on today at the rate of today; he sets out again at once.
            const driver = pick(drivers);
            if (!(await settle("trip closed", await kit.closeMine(driver.cookie)))) return;
            if (!(await settle("trip confirmed", await kit.confirmTripAs(company.owner, driver.tripId)))) return;
            driver.tripId = (await kit.tripOnRoad(company, driver)).id;
          },
        ],
        [
          10,
          "debt",
          async () => {
            const currency = pick(CURRENCIES);
            const docDate = openDay();
            const body = kit.debtBody(pick(clients), { docDate, loadDate: dayPlus(docDate, -between(0, 40)), currency, amountMinor: amount(currency, 2000) });
            if (await settle("debt", await kit.postDebt(company.admin, body))) openings.push({ kind: "debt", id: body.id, docDate, loadDate: body.loadDate, gone: false });
          },
        ],
        [
          2,
          "opening cash",
          async () => {
            const currency = pick(CURRENCIES);
            const body = { id: uuid(), docDate: openDay(), currency, amountMinor: amount(currency, 2000) };
            if (await settle("opening cash", await postJson(app, "/api/cash/opening", body, company.admin))) openings.push({ kind: "cash", id: body.id, docDate: body.docDate, gone: false });
          },
        ],
        [
          3,
          "opening wallet",
          async () => {
            const driver = pick(drivers);
            const currency = pick(CURRENCIES);
            const body = kit.walletBody(driver.id, { docDate: openDay(), currency, amountMinor: amount(currency, 400) });
            if (await settle("opening wallet", await kit.postWallet(company.admin, body))) openings.push({ kind: "wallet", id: body.id, docDate: body.docDate, driverId: driver.id, gone: false });
          },
        ],
        [
          6,
          "opening corrected",
          async () => {
            const opening = pick(openings.filter((item) => !item.gone));
            if (opening) await correctOpening(opening);
          },
        ],
        [
          2,
          "opening cancelled",
          async () => {
            const opening = pick(openings.filter((item) => !item.gone));
            if (!opening) return;
            const response = opening.kind === "cash" ? await kit.cancelCash(company.admin, opening.id) : opening.kind === "wallet" ? await kit.cancelWallet(company.admin, opening.id) : await kit.cancelDebt(company.admin, opening.id);
            if (await settle("opening cancelled", response)) opening.gone = true;
          },
        ],
        [
          13,
          "payment",
          async () => {
            const received = pick(CURRENCIES);
            const body: Record<string, unknown> = { id: uuid(), documentId: uuid(), clientId: pick(clients), incomeTypeId: incomeType, docDate: openDay(), receivedCurrency: received, receivedAmountMinor: amount(received, 1500) };
            // Paid in another currency than the debt, now and then.
            if (chance(0.3)) {
              const settled = pick(CURRENCIES.filter((code) => code !== received));
              Object.assign(body, { settledCurrency: settled, settledAmountMinor: amount(settled, 1500) });
            }
            if (await settle("payment", await postJson(app, "/api/payments", body, company.owner))) payments.push({ id: body.id as string, docDate: body.docDate as string, clientId: body.clientId as number, cancelled: false });
          },
        ],
        [
          5,
          "payment corrected",
          async () => {
            const payment = pick(payments.filter((item) => !item.cancelled));
            if (!payment) return;
            const received = pick(CURRENCIES);
            await settle("payment corrected", await putJson(app, `/api/payments/${payment.id}`, { documentId: uuid(), clientId: payment.clientId, incomeTypeId: incomeType, docDate: payment.docDate, receivedCurrency: received, receivedAmountMinor: amount(received, 1500) }, company.owner));
          },
        ],
        [
          3,
          "payment cancelled",
          async () => {
            const payment = pick(payments.filter((item) => !item.cancelled));
            if (!payment) return;
            if (await settle("payment cancelled", await postJson(app, `/api/payments/${payment.id}/cancel`, undefined, company.owner))) payment.cancelled = true;
          },
        ],
      ];
      const weights = steps.reduce((sum, [weight]) => sum + weight, 0);
      const step = async () => {
        let at = next() * weights;
        for (const [weight, , run] of steps) {
          at -= weight;
          if (at < 0) return run();
        }
      };

      // -----------------------------------------------------------------------------------------------------------
      // What is checked

      type Closed = { day: string; figures: Record<string, string>; carried: Record<string, [string, string]> };
      const closedMonths: Closed[] = [];

      /** Right after the closing of `day`: every balance through it is its amount at the rate of that day. */
      const monthIsClosed = async (day: string, how: string) => {
        expect(await kit.closedThrough(company.id), how).toBe(day);
        const carried = await kit.carried(company.id, day);
        for (const [key, [held, usd]] of Object.entries(carried)) {
          const currency = key.split(":").at(-1)!;
          expect(usd, `${how} ${day}: ${key} holds ${held} at ${rates.get(`${currency}:${day}`)}`).toBe(held === "0" ? "0" : cents(BigInt(held), rates.get(`${currency}:${day}`)!).toString());
        }
        closedMonths.push({ day, figures: await kit.figures(company.id, "2026-01-01", day), carried });
        closedThrough = day;
        done[`month closed ${how}`] = (done[`month closed ${how}`] ?? 0) + 1;
        await kit.checkInvariant(company.id);
        await allocations.checkInvariant(company.id);
      };

      /** After every day: the closed months are what they were, the journal balances, the period stands. */
      const check = async () => {
        expect(await app.query("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [company.id]), `${today}: documents that do not balance`).toEqual([]);
        expect(await kit.journalSum(company.id), today).toBe("0");
        expect(await kit.closedThrough(company.id), today).toBe(closedThrough);
        // An opening balance, corrected or cancelled, is no income and no expense: its lines stand on four accounts.
        expect(
          await app.query(
            `SELECT DISTINCT l.account FROM documents d
               JOIN entry_lines l ON l.document_id = d.id
               LEFT JOIN documents target ON target.id = d.reverses_document_id
              WHERE d.company_id = $1 AND (d.kind = 'opening_balance' OR target.kind = 'opening_balance')
                AND l.account NOT IN ('cash', 'driver_wallet', 'client_receivable', 'owner_equity')`,
            [company.id],
          ),
          `${today}: an opening balance on an account of the profit`,
        ).toEqual([]);
        // What the launch screen says was entered is what stands in the journal against the capital of the owner.
        const equity = await app.query<{ usd: string }>(
          "SELECT COALESCE(-sum(l.usd_minor), 0)::text AS usd FROM documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.company_id = $1 AND d.kind = 'opening_balance' AND d.hidden_at IS NULL AND l.account = 'owner_equity'",
          [company.id],
        );
        expect((await kit.opening(company)).totals.usdMinor, `${today}: the totals of the launch screen`).toBe(equity[0]!.usd);
        for (const month of closedMonths) {
          expect(await kit.figures(company.id, "2026-01-01", month.day), `${today}: the figures of the month closed on ${month.day}`).toEqual(month.figures);
          expect(await kit.carried(company.id, month.day), `${today}: the balances of ${month.day}`).toEqual(month.carried);
        }
      };

      /** The timer turns: every month that is due is closed, oldest first. */
      const tick = async (how: string) => {
        for (const outcome of await kit.tick(company)) {
          expect(["closed", "not_due"], JSON.stringify(outcome)).toContain(outcome.status);
          if (outcome.status === "closed") {
            expect(outcome.day).toBe(MONTH_ENDS[closedMonths.length]);
            await monthIsClosed(outcome.day!, how);
          }
        }
      };

      /** The admin corrects a rate of the last closed day and revalues the day again. */
      const repeat = async () => {
        const day = closedThrough!;
        const currency = pick(["UZS", "RUB"]);
        const rate = currency === "UZS" ? String(between(11500, 13500)) : (between(7000, 11000) / 100).toFixed(2);
        if (!(await settle("rate corrected", await putJson(app, "/api/rates", { currency, day, unitsPerUsd: rate }, company.admin)))) return;
        rates.set(`${currency}:${day}`, rate);
        const answer = await settle<{ documentId: string | null; status: MonthEndStatus }>("month revalued again", await kit.postRepeat(company.admin, day));
        if (answer === null) return;
        // Every balance of that day that no ordinary revaluation has counted since is valued through it at the rate it has now.
        const touched = new Set(
          (
            await app.query<{ key: string }>(
              `SELECT DISTINCT CASE l.account WHEN 'cash' THEN 'cash:' WHEN 'driver_wallet' THEN 'wallet:' || l.driver_id || ':' ELSE 'debt:' || l.client_id || ':' END || l.currency_code AS key
                 FROM documents d JOIN entry_lines l ON l.document_id = d.id
                WHERE d.company_id = $1 AND d.kind = 'revaluation' AND d.doc_date > $2::date AND d.value_date > $2::date AND l.account IN ('cash', 'driver_wallet', 'client_receivable')`,
              [company.id, day],
            )
          ).map((row) => row.key),
        );
        const valued = await app.query<{ key: string; amount: string; usd: string }>(
          `SELECT CASE l.account WHEN 'cash' THEN 'cash:' WHEN 'driver_wallet' THEN 'wallet:' || l.driver_id || ':' ELSE 'debt:' || l.client_id || ':' END || l.currency_code AS key,
                  sum(l.amount_minor)::text AS amount, sum(l.usd_minor)::text AS usd
             FROM entry_lines l JOIN documents d ON d.id = l.document_id
            WHERE l.company_id = $1 AND l.account IN ('cash', 'driver_wallet', 'client_receivable') AND l.currency_code <> 'USD'
              AND (d.doc_date <= $2::date OR (d.kind = 'revaluation' AND d.value_date <= $2::date))
            GROUP BY 1`,
          [company.id, day],
        );
        for (const row of valued) {
          if (touched.has(row.key)) continue;
          const code = row.key.split(":").at(-1)!;
          expect(row.usd, `revalued again ${day}: ${row.key} holds ${row.amount} at ${rates.get(`${code}:${day}`)}`).toBe(row.amount === "0" ? "0" : cents(BigInt(row.amount), rates.get(`${code}:${day}`)!).toString());
        }
      };

      // -----------------------------------------------------------------------------------------------------------
      // The run: the first month is closed by the timer on time, the second days late, the third by the admin on its
      // last day, the fourth late again; and the timer turns every day the server is up.

      const plan: Record<string, "on time" | "late" | "by hand"> = { "2026-08-31": "on time", "2026-09-30": "late", "2026-10-31": "by hand", "2026-11-30": chance(0.5) ? "late" : "on time" };
      let downUntil = "";
      for (const day of DAYS) {
        today = day;
        kit.at(day);
        const ended = dayPlus(day, -1);
        if (plan[ended] === "late") downUntil = dayPlus(day, between(2, 5));
        const due = MONTH_ENDS[closedMonths.length];
        if (day >= downUntil) await tick(due !== undefined && day === dayPlus(due, 1) ? "on time" : "late");
        for (let n = between(1, 3); n > 0; n--) await step();
        const running = MONTH_ENDS[closedMonths.length];
        if (closedThrough !== null && running !== undefined && day > closedThrough && day <= running && chance(0.12)) await repeat();
        if (plan[day] === "by hand") {
          // The admin closes the month at the end of its last day; what is dated that day afterwards is refused.
          const ran = await settle<{ outcome: { status: string; day: string } }>("month closed by the admin", await kit.postRun(company.admin, day));
          expect(ran?.outcome).toMatchObject({ status: "closed", day });
          await monthIsClosed(day, "by hand");
          await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: day, currency: "USD", amountMinor: "100" }, company.owner), 409, "period_closed");
        }
        await check();
      }

      // All four months are closed, each once, in order; and the run was a run of everything.
      expect(closedMonths.map((month) => month.day)).toEqual(MONTH_ENDS);
      expect(await app.query("SELECT after->>'closed_through' AS day FROM audit_log WHERE company_id = $1 AND table_name = 'company_settings' AND after->>'closed_through' IS DISTINCT FROM before->>'closed_through' ORDER BY id", [company.id])).toEqual(
        MONTH_ENDS.map((day) => ({ day })),
      );
      expect(done["month closed on time"], JSON.stringify(done)).toBeGreaterThanOrEqual(1);
      expect(done["month closed late"], JSON.stringify(done)).toBeGreaterThanOrEqual(1);
      expect(done["month closed by hand"], JSON.stringify(done)).toBe(1);
      for (const name of ["contribution", "withdrawal", "return", "cash expense", "cash expense corrected", "advance confirmed", "driver expense", "trip confirmed", "debt", "payment", "payment corrected", "payment cancelled", "month revalued again"]) {
        expect(done[name] ?? 0, `${name}: ${JSON.stringify({ done, refusals })}`).toBeGreaterThanOrEqual(1);
      }
      for (const name of ["opening cash", "opening wallet", "opening corrected"]) expect(done[name] ?? 0, `${name}: ${JSON.stringify({ done, refusals })}`).toBeGreaterThanOrEqual(1);
      expect(refusals["opening corrected: opening_in_use"] ?? 0, JSON.stringify(refusals)).toBeGreaterThanOrEqual(1);

      // The launch screen at the end of the run: a balance it says has operations is cancelled no more, and every
      // other one still is, though its month was closed long ago; the closed months do not move for it.
      const screen = await kit.opening(company);
      for (const entry of [...screen.cash, ...screen.wallets]) {
        const response = "driver" in entry ? await kit.cancelWallet(company.admin, entry.documentId) : await kit.cancelCash(company.admin, entry.documentId);
        if (entry.inUse) await kit.refused(response, 409, "opening_in_use");
        else await kit.ok(response);
      }
      for (const debt of screen.debts) {
        const response = await kit.cancelDebt(company.admin, debt.id);
        if (debt.inUse) await kit.refused(response, 409, "opening_in_use");
        else await kit.ok(response);
      }
      const left = await kit.opening(company);
      expect([...left.cash, ...left.wallets, ...left.debts].every((entry) => entry.inUse)).toBe(true);
      await check();
      await allocations.checkInvariant(company.id);
      // Corrections reached into the closed months, and landed in the open one.
      const reached = await app.query<{ n: number }>("SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND kind <> 'revaluation' AND to_char(value_date, 'YYYY-MM') < to_char(doc_date, 'YYYY-MM')", [company.id]);
      expect(reached[0]!.n, JSON.stringify({ done, refusals })).toBeGreaterThanOrEqual(1);
    });
  }
});
