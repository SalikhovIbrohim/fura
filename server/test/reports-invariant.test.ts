import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cashBalances } from "../src/journal.js";
import type { ExpensesReport, TripRow, TripRowsReport, TripsReport, TrucksReport } from "../src/reports.js";
import { walletsOf } from "../src/wallet.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { expectedDebts, expectedExpenses, expectedSummary, expectedTrips, expectedTrucks, reportsKit } from "./helpers/reports.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import { readXlsx } from "./helpers/xlsx.js";

/**
 * The reports of the owner under a long random run of everything a fleet does over ten weeks: three drivers on three
 * trucks, trips started, closed, confirmed and started again, loads in three currencies entered, corrected and
 * cancelled, advances, the drivers' expenses (fuel, and a category that gets a subcategory after it was spent on),
 * their exchanges, expenses of the desk on a trip, on a truck outside its trips and on the company, payments of
 * clients in the currency of the debt and in another, corrected and cancelled, salaries accrued and corrected,
 * corrections and cancellations of documents of the running month and of months long closed, and two months closed
 * (one on time, one days late).
 *
 * The run does not say what the figures are (reports.test.ts does, by hand): it says what must hold between them and
 * the journal, whatever was done and in whatever order. For every period looked at (each month, the whole run, and
 * spans picked at random):
 *   * the profit of the trucks together, less the company's own block, is the income less the expenses less the
 *     exchange difference of the documents of the period in the journal, to the cent;
 *   * every row of a truck and of a trip is what the journal holds on that truck and that trip, by an SQL of the
 *     test's own; the totals are the sums of the rows; a truck is its trips and what was spent on it outside them;
 *   * the lines a trip opens down to sum to its figures;
 *   * the expenses by category sum to the expenses of the journal; a category is its subcategories and what was
 *     spent on itself; the expenses of a truck are what the report of the trucks says of it; the expenses of a driver
 *     are the lines of expense the journal ties to him.
 * And at every look:
 *   * the debts of every client, by currency and in all, are the balance of the account of the clients in the journal;
 *     what is unpaid less what is paid ahead is that balance, and the ages sum to what is unpaid;
 *   * the summary's desk is `cashBalances`, its wallets are `walletsOf`, its profit of the month and of the one
 *     before is the report of the trucks for those months, and its total is what the journal carries on the desk, the
 *     wallets, the advances on the way and the debts;
 *   * the reports of a closed month are, to the last figure, what they were on the day it was closed;
 *   * every file holds the cells its report gives as JSON (read back by the reader of the tests and by openpyxl);
 *   * no request is ever answered with a fault.
 */
describe("the invariant of the reports", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;
  let reports: ReturnType<typeof reportsKit>;
  let pool: pg.Pool;

  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
    reports = reportsKit(app);
    pool = new pg.Pool({ connectionString: app.databaseUrl, max: 2 });
    pool.on("error", () => {});
  });

  afterAll(async () => {
    await pool?.end().catch(() => {});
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
  const FIRST = "2026-09-01";
  const LAST = "2026-11-12";
  const DAYS: string[] = [];
  for (let day = FIRST; day <= LAST; day = dayPlus(day, 1)) DAYS.push(day);
  const MONTHS = [
    { from: "2026-09-01", to: "2026-09-30" },
    { from: "2026-10-01", to: "2026-10-31" },
    { from: "2026-11-01", to: "2026-11-30" },
  ];
  const CURRENCIES = ["USD", "UZS", "RUB"] as const;
  /** About a dollar in the minor units of a currency. */
  const SCALE: Record<string, number> = { USD: 1, UZS: 12500, RUB: 100 };
  const rateOf = (currency: string, index: number): string => (currency === "UZS" ? String(12000 + index * 11 + (index % 7) * 17) : (100 - index * 0.13 + (index % 5) * 0.6).toFixed(2));
  const sum = (values: Array<string | bigint>): bigint => values.reduce<bigint>((total, value) => total + BigInt(value), 0n);

  for (const seed of [20261216, 16]) {
    it(`holds through ten weeks of random operations and two closed months (seed ${seed})`, { timeout: 300_000 }, async () => {
      const next = random(seed);
      const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
      const chance = (probability: number) => next() < probability;
      const between = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
      /** Between 5.00 and `most` dollars' worth, in the minor units of the currency, not always a round figure. */
      const amount = (currency: string, most = 400) => String(between(5, most) * SCALE[currency]! * 100 + (chance(0.5) ? between(1, 99) : 0));

      const rateRows: Array<[string, string, string]> = [];
      for (const [index, day] of [dayPlus(FIRST, -1), ...DAYS].entries()) for (const currency of ["UZS", "RUB"]) rateRows.push([currency, day, rateOf(currency, index)]);

      kit.at(FIRST);
      const company: Company = await kit.newCompany(`Reports ${seed}`, rateRows);
      const companyName = (await kit.ok<{ company: { name: string } }>(await get(app, "/api/me", company.owner))).company.name;
      const one = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
      const trucks: number[] = [];
      for (const letter of ["A", "B", "C", "D"]) trucks.push(await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, `${seed} ${letter}`]));
      type OnRoad = Driver & { truckId: number; tripId: number; closed: number[] };
      const drivers: OnRoad[] = [];
      const startTrip = async (driverId: number, truckId: number): Promise<number> => {
        const created = await kit.ok<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId, driverId, salaryMinor: String(between(100, 400) * 100), odometerStartKm: 1000 }, company.owner), 201);
        await kit.ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
        return created.trip.id;
      };
      for (const [index, name] of ["Первый", "Второй", "Третий"].entries()) {
        const driver = await kit.newDriver(company, `${name} ${seed}`);
        drivers.push({ ...driver, truckId: trucks[index]!, tripId: await startTrip(driver.id, trucks[index]!), closed: [] });
      }
      const clients = [await kit.newClient(company, `Клиент А ${seed}`), await kit.newClient(company, `Клиент Б ${seed}`), await kit.newClient(company, `Клиент В ${seed}`)];
      const cities = [
        await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [company.id]),
        await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [company.id]),
      ];
      const incomeType = await kit.incomeType(company);
      const category: Record<string, number> = {};
      for (const name of ["Дизель", "Питание", "Платные дороги", "Другое", "Страховка", "Связь и офис", "Штрафы", "Двигатель"]) category[name] = await kit.categoryId(company, name);
      const newCategory = async (nameRu: string, nameUz: string, parentId?: number): Promise<number> =>
        (
          await kit.ok<{ category: { id: number } }>(
            await postJson(app, "/api/expense-categories", { nameRu, nameUz, allowDriver: true, allowOwner: true, scopeTrip: true, scopeTruck: false, scopeCompany: false, ...(parentId === undefined ? {} : { parentId }) }, company.admin),
            201,
          )
        ).category.id;
      // A category of the company's own: spent on in the first days, then given a subcategory.
      category["Мойка"] = await newCategory("Мойка", "Yuvish");
      let wash = category["Мойка"]!;

      // The books begin: money in the desk in every currency, something in every wallet, two clients who owe.
      for (const currency of CURRENCIES) await kit.openCash(company, FIRST, currency, String(60_000 * SCALE[currency]! * 100));
      for (const driver of drivers) {
        const currency = pick(CURRENCIES);
        await kit.openWallet(company, driver.id, { docDate: FIRST, currency, amountMinor: amount(currency, 300) });
      }
      await kit.openDebt(company, clients[0]!, { docDate: FIRST, loadDate: "2026-05-20", currency: "USD", amountMinor: "180000" });
      await kit.openDebt(company, clients[1]!, { docDate: FIRST, loadDate: "2026-08-11", currency: "UZS", amountMinor: "2500000000" });

      // One wash on the category itself, which nothing corrects or cancels: the line "without a subcategory" once it has one.
      await kit.issued(company, drivers[0]!, { docDate: FIRST, currency: "USD", amountMinor: "50000", tripId: drivers[0]!.tripId });
      await kit.spend(drivers[0]!, wash, { docDate: FIRST, currency: "USD", amountMinor: "2000" });

      type Form = { id: string; documentId: string; docDate: string; gone: boolean };
      const loads: Array<{ id: string; clientId: number; day: string; currency: string; gone: boolean }> = [];
      const spent: Array<Form & { categoryId: number; scope: string; tripId: number | null; currency: string }> = [];
      const exchanged: Array<Form & { body: ReturnType<typeof kit.exchangeBody> }> = [];
      const desk: Array<{ expenseId: string; documentId: string; docDate: string; body: Record<string, unknown>; gone: boolean }> = [];
      const payments: Array<{ id: string; docDate: string; clientId: number; gone: boolean }> = [];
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
      /** A day a new document may be dated: today, or up to five days back while that day is in an open period. */
      const openDay = (): string => {
        const day = dayPlus(today, -(chance(0.6) ? 0 : between(1, 5)));
        return day < FIRST || (closedThrough !== null && day <= closedThrough) ? today : day;
      };

      // -----------------------------------------------------------------------------------------------------------
      // The steps

      const steps: Array<[number, () => Promise<void>]> = [
        [
          9,
          async () => {
            const driver = pick(drivers);
            const [clientId, currency, day] = [pick(clients), pick(CURRENCIES), openDay()];
            const body = { id: uuid(), documentId: uuid(), clientId, fromCityId: cities[0]!, toCityId: cities[1]!, loadDate: day, currency, amountMinor: amount(currency, 4000) };
            if (await settle("load", await postJson(app, `/api/trips/${driver.tripId}/loads`, body, company.owner))) loads.push({ id: body.id, clientId, day, currency, gone: false });
          },
        ],
        [
          4,
          async () => {
            const load = pick(loads.filter((item) => !item.gone));
            if (!load) return;
            const body = { documentId: uuid(), clientId: load.clientId, fromCityId: cities[0]!, toCityId: cities[1]!, loadDate: load.day, currency: load.currency, amountMinor: amount(load.currency, 4000) };
            await settle("load corrected", await putJson(app, `/api/loads/${load.id}`, body, company.admin));
          },
        ],
        [
          1,
          async () => {
            const load = pick(loads.filter((item) => !item.gone));
            if (load && (await settle("load cancelled", await postJson(app, `/api/loads/${load.id}/cancel`, undefined, company.admin)))) load.gone = true;
          },
        ],
        [
          9,
          async () => {
            const driver = pick(drivers);
            const currency = pick(CURRENCIES);
            const body = kit.advanceBody(driver.id, { docDate: openDay(), currency, amountMinor: amount(currency, 700) });
            if (!(await settle("advance", await kit.postAdvance(company.owner, body)))) return;
            if (chance(0.85)) await settle("advance confirmed", await kit.confirm(driver.cookie, body.id));
          },
        ],
        [
          16,
          async () => {
            const driver = pick(drivers);
            const currency = pick(CURRENCIES);
            const name = pick(["Дизель", "Питание", "Платные дороги", "Другое", "Мойка", "Мойка"]);
            const categoryId = name === "Мойка" ? wash : category[name]!;
            const fuel = name === "Дизель" ? { litersMilli: String(between(40, 400) * 1000), odometerKm: between(1100, 1900) } : {};
            const body = kit.expenseBody(categoryId, { docDate: today, currency, amountMinor: amount(currency, 150), ...fuel });
            const answer = await settle<{ expense: { trip: { id: number } | null; scope: string } }>("driver expense", await kit.postExpense(driver.cookie, body));
            if (answer) spent.push({ id: body.id, documentId: body.documentId, docDate: today, gone: false, categoryId, scope: answer.expense.scope, tripId: answer.expense.trip?.id ?? null, currency });
          },
        ],
        [
          6,
          async () => {
            // The admin corrects what a driver entered, whatever became of its trip and of its month; fuel keeps its own form.
            const expense = pick(spent.filter((item) => !item.gone && item.categoryId !== category["Дизель"]));
            if (!expense) return;
            const id = uuid();
            const body = { id, docDate: expense.docDate, categoryId: expense.categoryId, scope: expense.scope, tripId: expense.tripId, truckId: null, loadId: null, currency: expense.currency, amountMinor: amount(expense.currency, 150) };
            if (await settle("driver expense corrected", await putJson(app, `/api/cash/expenses/${expense.id}`, body, company.admin))) expense.documentId = id;
          },
        ],
        [
          2,
          async () => {
            const expense = pick(spent.filter((item) => !item.gone));
            if (expense && (await settle("driver expense cancelled", await postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, company.admin)))) expense.gone = true;
          },
        ],
        [
          7,
          async () => {
            const driver = pick(drivers);
            const from = pick(CURRENCIES);
            const to = pick(CURRENCIES.filter((currency) => currency !== from));
            const fromAmount = amount(from, 200);
            const toAmount = String(Math.max(1, Math.round((Number(fromAmount) / SCALE[from]!) * SCALE[to]! * (0.93 + next() * 0.12))));
            const body = kit.exchangeBody({ docDate: today, fromCurrency: from, fromAmountMinor: fromAmount, toCurrency: to, toAmountMinor: toAmount });
            if (await settle("exchange", await kit.postExchange(driver.cookie, body))) exchanged.push({ id: body.id, documentId: body.documentId, docDate: today, gone: false, body });
          },
        ],
        [
          3,
          async () => {
            const exchange = pick(exchanged.filter((item) => !item.gone));
            if (!exchange) return;
            const toAmount = String(Math.max(1, Math.round(Number(exchange.body.toAmountMinor) * (0.95 + next() * 0.1))));
            const edit = { ...kit.exchangeEdit(exchange.body, { toAmountMinor: toAmount }), currentDocumentId: exchange.documentId };
            if (await settle("exchange corrected", await putJson(app, `/api/exchanges/${exchange.id}`, edit, company.admin))) {
              exchange.documentId = edit.documentId;
              exchange.body = { ...exchange.body, toAmountMinor: toAmount };
            }
          },
        ],
        [
          1,
          async () => {
            const exchange = pick(exchanged.filter((item) => !item.gone));
            if (exchange && (await settle("exchange cancelled", await postJson(app, `/api/exchanges/${exchange.id}/cancel`, undefined, company.admin)))) exchange.gone = true;
          },
        ],
        [
          10,
          async () => {
            // From the desk: on the company, on a truck outside its trips (the fourth truck makes no trips at all), on a trip.
            const currency = pick(CURRENCIES);
            const where = pick(["company", "truck", "truck", "trip"] as const);
            const driver = pick(drivers);
            const about =
              where === "company"
                ? { categoryId: category["Связь и офис"]!, scope: "company" }
                : where === "truck"
                  ? { categoryId: pick([category["Страховка"]!, category["Двигатель"]!]), scope: "truck", truckId: pick(trucks) }
                  : { categoryId: pick([category["Штрафы"]!, category["Двигатель"]!]), scope: "trip", tripId: pick([driver.tripId, ...driver.closed]) };
            const body = { id: uuid(), expenseId: uuid(), docDate: openDay(), currency, amountMinor: amount(currency, 300), ...about };
            if (await settle(`desk expense, ${where}`, await postJson(app, "/api/cash/expenses", body, pick([company.owner, company.admin])))) {
              const { id, expenseId, ...fields } = body;
              desk.push({ expenseId, documentId: id, docDate: body.docDate, body: fields, gone: false });
            }
          },
        ],
        [
          5,
          async () => {
            // Its own day, whatever period that day is in by now.
            const expense = pick(desk.filter((item) => !item.gone));
            if (!expense) return;
            const id = uuid();
            const currency = pick(CURRENCIES);
            if (await settle("desk expense corrected", await putJson(app, `/api/cash/expenses/${expense.expenseId}`, { ...expense.body, id, currency, amountMinor: amount(currency, 300) }, company.admin))) expense.documentId = id;
          },
        ],
        [
          2,
          async () => {
            const expense = pick(desk.filter((item) => !item.gone));
            if (expense && (await settle("desk expense cancelled", await postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, company.admin)))) expense.gone = true;
          },
        ],
        [
          11,
          async () => {
            const received = pick(CURRENCIES);
            const body: Record<string, unknown> = { id: uuid(), documentId: uuid(), clientId: pick(clients), incomeTypeId: incomeType, docDate: openDay(), receivedCurrency: received, receivedAmountMinor: amount(received, 3000) };
            // Paid in another currency than the debt, now and then: an exchange difference of the company.
            if (chance(0.3)) {
              const settled = pick(CURRENCIES.filter((code) => code !== received));
              Object.assign(body, { settledCurrency: settled, settledAmountMinor: amount(settled, 3000) });
            }
            if (await settle("payment", await postJson(app, "/api/payments", body, company.owner))) payments.push({ id: body.id as string, docDate: body.docDate as string, clientId: body.clientId as number, gone: false });
          },
        ],
        [
          4,
          async () => {
            const payment = pick(payments.filter((item) => !item.gone));
            if (!payment) return;
            const received = pick(CURRENCIES);
            const body = { documentId: uuid(), clientId: payment.clientId, incomeTypeId: incomeType, docDate: payment.docDate, receivedCurrency: received, receivedAmountMinor: amount(received, 3000) };
            await settle("payment corrected", await putJson(app, `/api/payments/${payment.id}`, body, company.owner));
          },
        ],
        [
          2,
          async () => {
            const payment = pick(payments.filter((item) => !item.gone));
            if (payment && (await settle("payment cancelled", await postJson(app, `/api/payments/${payment.id}/cancel`, undefined, company.owner)))) payment.gone = true;
          },
        ],
        [
          4,
          async () => {
            // A trip ends: the salary is accrued, the wallet revalued; the driver sets out again on the same truck.
            const driver = pick(drivers);
            if (!(await settle("trip closed", await kit.closeMine(driver.cookie, 2000)))) return;
            if (!(await settle("trip confirmed", await kit.confirmTripAs(company.owner, driver.tripId)))) return;
            driver.closed.push(driver.tripId);
            driver.tripId = await startTrip(driver.id, driver.truckId);
          },
        ],
        [
          2,
          async () => {
            const trip = pick(drivers.flatMap((driver) => driver.closed));
            if (trip !== undefined) await settle("salary corrected", await kit.putSalary(company.admin, trip, String(between(0, 500) * 100)));
          },
        ],
      ];
      const weights = steps.reduce((total, [weight]) => total + weight, 0);
      const step = async () => {
        let at = next() * weights;
        for (const [weight, run] of steps) {
          at -= weight;
          if (at < 0) return run();
        }
      };

      // -----------------------------------------------------------------------------------------------------------
      // What is checked

      type Period = { from: string; to: string };

      /** What the journal holds on every truck and on every trip by the documents of a period: an SQL of the test's own. */
      const journalBy = async (dimension: "truck_id" | "trip_id", period: Period) =>
        new Map(
          (
            await app.query<{ key: string; income: string; expenses: string; salary: string; fx: string; outside: string }>(
              `SELECT l.${dimension}::text AS key,
                      COALESCE(-sum(l.usd_minor) FILTER (WHERE l.account = 'income'), 0)::text AS income,
                      COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND l.trip_id IS NOT NULL AND c.system_code IS DISTINCT FROM 'salary'), 0)::text AS expenses,
                      COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND c.system_code = 'salary'), 0)::text AS salary,
                      COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'fx_difference'), 0)::text AS fx,
                      COALESCE(sum(l.usd_minor) FILTER (WHERE l.account = 'expense' AND l.trip_id IS NULL AND c.system_code IS DISTINCT FROM 'salary'), 0)::text AS outside
                 FROM entry_lines l
                 JOIN documents d ON d.id = l.document_id
                 LEFT JOIN expense_categories c ON c.id = l.category_id
                WHERE l.company_id = $1 AND l.${dimension} IS NOT NULL AND l.account IN ('income', 'expense', 'fx_difference') AND d.doc_date BETWEEN $2::date AND $3::date
                GROUP BY 1`,
              [company.id, period.from, period.to],
            )
          ).map((row) => [Number(row.key), row]),
        );

      type Look = { trucks: TrucksReport; trips: TripsReport; rows: TripRow[]; opened: TripRowsReport[]; expenses: ExpensesReport };

      /** The reports of a period against the journal and against one another. */
      const lookAt = async (period: Period): Promise<Look> => {
        const what = `${today}, ${period.from} to ${period.to}`;
        const figures = await kit.figures(company.id, period.from, period.to);
        const [income, expense, fx] = [BigInt(figures.income ?? "0"), BigInt(figures.expense ?? "0"), BigInt(figures.fx_difference ?? "0")];

        // The trucks, and the company's own block: together they are the profit of the journal.
        const trucksReport = await reports.trucks(company.owner, period);
        expect(BigInt(trucksReport.profitUsdMinor), `${what}: the profit of the company`).toBe(-income - expense - fx);
        expect(sum(trucksReport.trucks.map((row) => row.profitUsdMinor)) - BigInt(trucksReport.company.expensesUsdMinor) - BigInt(trucksReport.company.fxUsdMinor), `${what}: the trucks and the block of the company`).toBe(-income - expense - fx);
        const byTruck = await journalBy("truck_id", period);
        for (const row of trucksReport.trucks) {
          const journal = byTruck.get(row.truck.id) ?? { income: "0", expenses: "0", salary: "0", fx: "0", outside: "0" };
          expect(
            { incomeUsdMinor: row.incomeUsdMinor, tripExpensesUsdMinor: row.tripExpensesUsdMinor, salaryUsdMinor: row.salaryUsdMinor, fxUsdMinor: row.fxUsdMinor, truckExpensesUsdMinor: row.truckExpensesUsdMinor },
            `${what}: truck ${row.truck.plate}`,
          ).toEqual({ incomeUsdMinor: journal.income, tripExpensesUsdMinor: journal.expenses, salaryUsdMinor: journal.salary, fxUsdMinor: journal.fx, truckExpensesUsdMinor: journal.outside });
          expect(BigInt(row.profitUsdMinor), `${what}: truck ${row.truck.plate}`).toBe(BigInt(journal.income) - BigInt(journal.expenses) - BigInt(journal.salary) - BigInt(journal.fx) - BigInt(journal.outside));
        }
        // No truck with anything on it is left out.
        expect([...byTruck.keys()].filter((id) => !trucksReport.trucks.some((row) => row.truck.id === id)), `${what}: trucks left out`).toEqual([]);
        for (const key of ["incomeUsdMinor", "tripExpensesUsdMinor", "salaryUsdMinor", "fxUsdMinor", "truckExpensesUsdMinor", "profitUsdMinor"] as const) {
          expect(BigInt(trucksReport.totals[key]), `${what}: the total of the trucks, ${key}`).toBe(sum(trucksReport.trucks.map((row) => row[key])));
        }
        expect(-income, `${what}: every income is of a truck`).toBe(BigInt(trucksReport.totals.incomeUsdMinor));

        // The trips: each is what the journal holds on it; a truck is its trips and what was spent on it outside them.
        const tripsReport = await reports.trips(company.owner, period);
        const byTrip = await journalBy("trip_id", period);
        expect(tripsReport.trips.map((row) => row.trip.id).sort((a, b) => a - b), `${what}: the trips listed`).toEqual(
          [...byTrip].filter(([, row]) => [row.income, row.expenses, row.salary, row.fx].some((value) => value !== "0")).map(([id]) => id).sort((a, b) => a - b),
        );
        for (const row of tripsReport.trips) {
          const journal = byTrip.get(row.trip.id)!;
          expect({ incomeUsdMinor: row.incomeUsdMinor, expensesUsdMinor: row.expensesUsdMinor, salaryUsdMinor: row.salaryUsdMinor, fxUsdMinor: row.fxUsdMinor }, `${what}: trip ${row.trip.number}`).toEqual({
            incomeUsdMinor: journal.income,
            expensesUsdMinor: journal.expenses,
            salaryUsdMinor: journal.salary,
            fxUsdMinor: journal.fx,
          });
          expect(BigInt(row.profitUsdMinor), `${what}: trip ${row.trip.number}`).toBe(BigInt(journal.income) - BigInt(journal.expenses) - BigInt(journal.salary) - BigInt(journal.fx));
        }
        for (const key of ["incomeUsdMinor", "expensesUsdMinor", "salaryUsdMinor", "fxUsdMinor", "profitUsdMinor"] as const) {
          expect(BigInt(tripsReport.totals[key]), `${what}: the total of the trips, ${key}`).toBe(sum(tripsReport.trips.map((row) => row[key])));
        }
        for (const truck of trucksReport.trucks) {
          const own = tripsReport.trips.filter((row) => row.truck.id === truck.truck.id);
          expect(
            [sum(own.map((row) => row.incomeUsdMinor)), sum(own.map((row) => row.expensesUsdMinor)), sum(own.map((row) => row.salaryUsdMinor)), sum(own.map((row) => row.fxUsdMinor))].map(String),
            `${what}: the trips of truck ${truck.truck.plate}`,
          ).toEqual([truck.incomeUsdMinor, truck.tripExpensesUsdMinor, truck.salaryUsdMinor, truck.fxUsdMinor]);
        }

        // A trip opens down to lines that sum to its figures.
        const rows: TripRow[] = [];
        const opened: TripRowsReport[] = [];
        for (const row of tripsReport.trips) {
          const one = await reports.trip(company.owner, row.trip.id, period);
          expect(one.trip, `${what}: trip ${row.trip.number} opened`).toEqual(row);
          expect(sum(one.rows.map((line) => line.incomeUsdMinor)), `${what}: the loads of trip ${row.trip.number}`).toBe(BigInt(row.incomeUsdMinor));
          expect(sum(one.rows.map((line) => line.expenseUsdMinor)), `${what}: the costs of trip ${row.trip.number}`).toBe(BigInt(row.expensesUsdMinor) + BigInt(row.salaryUsdMinor) + BigInt(row.fxUsdMinor));
          for (const line of one.rows) {
            expect(line.date >= period.from && line.date <= period.to, `${what}: a line of trip ${row.trip.number} dated ${line.date}`).toBe(true);
            // What a line corrects is of an earlier day, outside the period.
            if (line.correctionOf !== null) expect(line.correctionOf < period.from, `${what}: a line of trip ${row.trip.number} corrects ${line.correctionOf}`).toBe(true);
          }
          rows.push(...one.rows);
          opened.push(one);
        }

        // The expenses: the journal's, by category; of a truck; paid from a driver's wallet.
        const expensesReport = await reports.expenses(company.owner, period);
        expect(BigInt(expensesReport.totals.usdMinor), `${what}: the expenses`).toBe(expense);
        expect(sum(expensesReport.categories.map((group) => group.usdMinor)), `${what}: the categories`).toBe(expense);
        expect(sum(expensesReport.totals.amounts.map((money) => money.usdMinor)), `${what}: the expenses by currency`).toBe(expense);
        for (const group of expensesReport.categories) {
          if (group.subcategories.length > 0) expect(sum(group.subcategories.map((sub) => sub.usdMinor)), `${what}: the subcategories of ${group.category.nameRu}`).toBe(BigInt(group.usdMinor));
          expect(sum(group.amounts.map((money) => money.usdMinor)), `${what}: ${group.category.nameRu} by currency`).toBe(BigInt(group.usdMinor));
        }
        for (const truck of trucksReport.trucks) {
          const own = await reports.expenses(company.owner, period, { truckId: truck.truck.id });
          expect(BigInt(own.totals.usdMinor), `${what}: the expenses of truck ${truck.truck.plate}`).toBe(BigInt(truck.tripExpensesUsdMinor) + BigInt(truck.salaryUsdMinor) + BigInt(truck.truckExpensesUsdMinor));
        }
        const fromWallets = new Map(
          (
            await app.query<{ driver: string; usd: string }>(
              "SELECT l.driver_id::text AS driver, sum(l.usd_minor)::text AS usd FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND l.account = 'expense' AND l.driver_id IS NOT NULL AND d.doc_date BETWEEN $2::date AND $3::date GROUP BY 1",
              [company.id, period.from, period.to],
            )
          ).map((row) => [Number(row.driver), row.usd]),
        );
        for (const driver of drivers) {
          const own = await reports.expenses(company.owner, period, { driverId: driver.id });
          expect(own.totals.usdMinor, `${what}: the expenses from the wallet of ${driver.name}`).toBe(fromWallets.get(driver.id) ?? "0");
        }
        return { trucks: trucksReport, trips: tripsReport, rows, opened, expenses: expensesReport };
      };

      /** The debts and the summary against the journal, as of today. */
      const lookNow = async () => {
        const debts = await reports.debts(company.owner);
        const journal = await app.query<{ client: string; currency: string; amount: string; usd: string }>(
          "SELECT client_id::text AS client, currency_code AS currency, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' GROUP BY 1, 2 HAVING sum(amount_minor) <> 0 OR sum(usd_minor) <> 0",
          [company.id],
        );
        const lines = debts.clients.flatMap((client) => client.rows.map((row) => ({ client: String(client.client.id), currency: row.currency, amount: row.balanceMinor, usd: row.usdMinor })));
        const order = (a: { client: string; currency: string }, b: { client: string; currency: string }) => `${a.client}:${a.currency}`.localeCompare(`${b.client}:${b.currency}`);
        expect(lines.sort(order), `${today}: the debts by client and currency`).toEqual(journal.sort(order));
        for (const client of debts.clients) {
          expect(BigInt(client.usdMinor), `${today}: ${client.client.name}`).toBe(sum(client.rows.map((row) => row.usdMinor)));
          for (const row of client.rows) {
            const where = `${today}: ${client.client.name}, ${row.currency}`;
            expect(BigInt(row.accruedMinor) - BigInt(row.paidMinor), where).toBe(BigInt(row.balanceMinor));
            expect(BigInt(row.unpaidMinor) - BigInt(row.prepaidMinor), where).toBe(BigInt(row.balanceMinor));
            expect(BigInt(row.accruedUsdMinor) - BigInt(row.paidUsdMinor) + BigInt(row.revaluationUsdMinor), where).toBe(BigInt(row.usdMinor));
            expect(sum([row.aging.upTo30Minor, row.aging.upTo60Minor, row.aging.upTo90Minor, row.aging.olderMinor]), where).toBe(BigInt(row.unpaidMinor));
            expect(BigInt(row.overdueMinor) <= BigInt(row.unpaidMinor) && BigInt(row.overdueMinor) >= 0n, where).toBe(true);
            expect(row.overdue, where).toBe(row.overdueMinor !== "0");
          }
        }
        const total = sum(journal.map((row) => row.usd));
        expect(BigInt(debts.totals.usdMinor), `${today}: the debts in all`).toBe(total);
        expect(BigInt(debts.totals.owedUsdMinor) - BigInt(debts.totals.prepaidUsdMinor), `${today}: owed less paid ahead`).toBe(total);
        expect(sum(debts.totals.currencies.map((row) => row.usdMinor)), `${today}: the debts by currency`).toBe(total);

        const summary = await reports.summary(company.owner);
        expect(summary.today).toBe(today);
        expect(summary.period.closedThrough).toBe(closedThrough);
        // The desk is `cashBalances`.
        const cash = (await cashBalances(pool, String(company.id))).filter((row) => row.amountMinor !== 0n || row.usdMinor !== 0n);
        const plain = (rows: Array<{ currency: string; amountMinor: string; usdMinor: string }>) => rows.map((row) => `${row.currency} ${row.amountMinor} ${row.usdMinor}`).sort();
        expect(plain(summary.cash.balances), `${today}: the desk`).toEqual(plain(cash.map((row) => ({ currency: row.currency, amountMinor: row.amountMinor.toString(), usdMinor: row.usdMinor.toString() }))));
        expect(BigInt(summary.cash.usdMinor), `${today}: the desk`).toBe(sum(cash.map((row) => row.usdMinor)));
        // The wallets are `walletsOf`: what each driver holds, what the journal carries it at, what waits for him.
        const wallets = await walletsOf(pool, String(company.id), today);
        expect(summary.drivers.rows.map((row) => String(row.driver.id)).sort(), `${today}: the drivers of the summary`).toEqual([...wallets].filter(([, wallet]) => wallet.carryingUsdMinor !== "0" || wallet.balances.length > 0 || wallet.pending.length > 0).map(([id]) => id).sort());
        for (const row of summary.drivers.rows) {
          const wallet = wallets.get(String(row.driver.id))!;
          expect(plain(row.balances.filter((balance) => balance.amountMinor !== "0")), `${today}: the wallet of ${row.driver.name}`).toEqual(plain(wallet.balances));
          expect(row.usdMinor, `${today}: the wallet of ${row.driver.name}`).toBe(wallet.carryingUsdMinor);
          expect(plain(row.pending), `${today}: what waits for ${row.driver.name}`).toEqual(plain(wallet.pending));
          expect(row.pendingUsdMinor, `${today}: what waits for ${row.driver.name}`).toBe(wallet.pendingUsdMinor);
        }
        expect(summary.debts.usdMinor, `${today}: the debts of the summary`).toBe(debts.totals.usdMinor);
        expect([summary.debts.owedUsdMinor, summary.debts.prepaidUsdMinor], `${today}: the debts of the summary`).toEqual([debts.totals.owedUsdMinor, debts.totals.prepaidUsdMinor]);
        // The total is what the journal carries on the desk, the wallets, the advances on the way and the debts.
        const [held] = await app.query<{ usd: string }>("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1 AND account IN ('cash', 'driver_wallet', 'advance_pending', 'client_receivable')", [company.id]);
        expect(summary.totalUsdMinor, `${today}: the total of the summary`).toBe(held!.usd);
        // The profit of the month and of the one before is the report of the trucks for those months.
        for (const part of [summary.profit.month, summary.profit.previous]) {
          const month = await reports.trucks(company.owner, { from: part.from, to: part.to });
          expect(
            { income: part.incomeUsdMinor, trucks: part.truckExpensesUsdMinor, company: part.companyExpensesUsdMinor, tripFx: part.tripFxUsdMinor, companyFx: part.companyFxUsdMinor, profit: part.profitUsdMinor },
            `${today}: the profit of ${part.from}`,
          ).toEqual({
            income: month.totals.incomeUsdMinor,
            trucks: String(BigInt(month.totals.tripExpensesUsdMinor) + BigInt(month.totals.salaryUsdMinor) + BigInt(month.totals.truckExpensesUsdMinor)),
            company: month.company.expensesUsdMinor,
            tripFx: month.totals.fxUsdMinor,
            companyFx: month.company.fxUsdMinor,
            profit: month.profitUsdMinor,
          });
        }
        expect(summary.profit.month.from, today).toBe(`${today.slice(0, 8)}01`);
        return { debts, summary };
      };

      /** Every file holds the cells its report gives as JSON. */
      const files = async (period: Period, look: Look, lang: "ru" | "uz") => {
        const days = `from=${period.from}&to=${period.to}&lang=${lang}`;
        const what = `${today}, ${period.from} to ${period.to}, ${lang}`;
        await reports.expectFile(await reports.download(company.owner, "trucks", days), expectedTrucks(look.trucks, lang), companyName, `trucks, ${what}`);
        await reports.expectFile(await reports.download(company.owner, "trips", days), expectedTrips(look.trips, look.rows, lang), companyName, `trips, ${what}`);
        await reports.expectFile(await reports.download(company.owner, "expenses", days), expectedExpenses(look.expenses, lang), companyName, `expenses, ${what}`);
        const now = await lookNow();
        await reports.expectFile(await reports.download(company.owner, "summary", `lang=${lang}`), expectedSummary(now.summary, lang), companyName, `summary, ${what}`);
        await reports.expectFile(await reports.download(company.owner, "debts", `lang=${lang}`), expectedDebts(now.debts, lang), companyName, `debts, ${what}`);
      };

      /** A closed month as the reports gave it on the day it was closed, with the cells of its files. */
      type Closed = { period: Period; trucks: TrucksReport; trips: TripsReport; opened: TripRowsReport[]; expenses: ExpensesReport; cells: Record<string, unknown> };
      const closedMonths: Closed[] = [];
      const cellsOf = async (period: Period): Promise<Record<string, unknown>> => {
        const cells: Record<string, unknown> = {};
        // The title carries the moment the file was made: every row but it.
        for (const name of ["trucks", "trips", "expenses"] as const) cells[name] = readXlsx(await reports.download(company.owner, name, `from=${period.from}&to=${period.to}`)).sheets.map((sheet) => [sheet.name, sheet.rows.slice(1)]);
        return cells;
      };
      const monthIsClosed = async (day: string) => {
        closedThrough = day;
        const period = MONTHS.find((month) => month.to === day)!;
        const look = await lookAt(period);
        closedMonths.push({ period, trucks: look.trucks, trips: look.trips, opened: look.opened, expenses: look.expenses, cells: await cellsOf(period) });
        await files(period, look, closedMonths.length % 2 === 1 ? "ru" : "uz");
      };
      const closedMonthsStand = async (withFiles: boolean) => {
        for (const month of closedMonths) {
          const what = `${today}: the month closed on ${month.period.to}`;
          expect(await reports.trucks(company.owner, month.period), `${what}, the trucks`).toEqual(month.trucks);
          expect(await reports.trips(company.owner, month.period), `${what}, the trips`).toEqual(month.trips);
          expect(await reports.expenses(company.owner, month.period), `${what}, the expenses`).toEqual(month.expenses);
          for (const one of month.opened) expect(await reports.trip(company.owner, one.trip.trip.id, month.period), `${what}, trip ${one.trip.trip.number}`).toEqual(one);
          if (withFiles) expect(await cellsOf(month.period), `${what}, the files`).toEqual(month.cells);
        }
      };

      // -----------------------------------------------------------------------------------------------------------
      // The run. September is closed by the timer on the 1st of October; October days late, with documents written
      // meanwhile (they are November's).

      const late = dayPlus("2026-11-01", between(2, 4));
      for (const [index, day] of DAYS.entries()) {
        today = day;
        kit.at(day);
        if (day === "2026-10-01" || day === late) {
          for (const outcome of await kit.tick(company)) {
            expect(["closed", "not_due"], JSON.stringify(outcome)).toContain(outcome.status);
            if (outcome.status === "closed") await monthIsClosed(outcome.day!);
          }
        }
        // The category that was spent on gets a subcategory: from now on the drivers pick that one.
        if (day === "2026-09-12") wash = await newCategory("Мойка кабины", "Kabinani yuvish", category["Мойка"]!);
        for (let n = between(2, 4); n > 0; n--) await step();

        if (index % 6 === 5 || day === LAST) {
          for (const month of MONTHS.filter((period) => period.from <= day)) await lookAt(month);
          const whole = await lookAt({ from: FIRST, to: day });
          const from = DAYS[between(0, index)]!;
          await lookAt({ from, to: DAYS[between(DAYS.indexOf(from), index)]! });
          await lookNow();
          await closedMonthsStand(day === LAST);
          if (day === LAST) await files({ from: FIRST, to: day }, whole, "uz");
        }
      }

      // Both months were closed, and the run was a run of everything.
      expect(closedMonths.map((month) => month.period.to)).toEqual(["2026-09-30", "2026-10-31"]);
      for (const name of [
        "load",
        "load corrected",
        "advance confirmed",
        "driver expense",
        "driver expense corrected",
        "driver expense cancelled",
        "exchange",
        "exchange corrected",
        "desk expense, company",
        "desk expense, truck",
        "desk expense, trip",
        "desk expense corrected",
        "payment",
        "payment corrected",
        "trip confirmed",
        "salary corrected",
      ]) {
        expect(done[name] ?? 0, `${name}: ${JSON.stringify({ done, refusals })}`).toBeGreaterThanOrEqual(1);
      }
      // Corrections reached into the closed months, and landed in the open one.
      const reached = await app.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM documents d JOIN documents o ON o.id = d.reverses_document_id WHERE d.company_id = $1 AND to_char(o.doc_date, 'YYYY-MM') < to_char(d.doc_date, 'YYYY-MM')",
        [company.id],
      );
      expect(reached[0]!.n, JSON.stringify({ done, refusals })).toBeGreaterThanOrEqual(3);
      // The run had every kind of figure in it: an exchange difference of trips and of the company, expenses outside trips, a salary.
      const whole = await reports.trucks(company.owner, { from: FIRST, to: LAST });
      for (const value of [whole.totals.incomeUsdMinor, whole.totals.tripExpensesUsdMinor, whole.totals.salaryUsdMinor, whole.totals.fxUsdMinor, whole.totals.truckExpensesUsdMinor, whole.company.expensesUsdMinor, whole.company.fxUsdMinor]) {
        expect(value, JSON.stringify(whole.totals)).not.toBe("0");
      }
      // The fourth truck made no trip, and is a row all the same: what was spent on it outside trips.
      expect(whole.trucks.find((row) => row.truck.id === trucks[3])).toMatchObject({ incomeUsdMinor: "0", tripExpensesUsdMinor: "0", salaryUsdMinor: "0" });
      const everything = await reports.expenses(company.owner, { from: FIRST, to: LAST });
      expect(everything.categories.find((group) => group.category.nameRu === "Мойка")?.subcategories.map((sub) => sub.category?.nameRu ?? null).sort(), JSON.stringify(done)).toEqual(["Мойка кабины", null].sort());
    });
  }
});
