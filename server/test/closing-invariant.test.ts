import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { noonOf, type AdvanceBody, type Company, type Driver, type Wallet } from "./helpers/advances.js";
import { closingKit, type MyTrip, type Salary } from "./helpers/closing.js";
import { replay, type Books, type Event } from "./helpers/closing-model.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import type { ExchangeBody, ExpenseBody } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The whole life of trips under a long random run: three drivers, trips that are created, started, closed and
 * confirmed, advances issued, corrected, cancelled, confirmed and taken back, expenses and exchanges of the drivers,
 * loads in three currencies, payments of clients in the currency of the debt and in another, expenses of the cash
 * desk, the admin's corrections after a trip is closed and after it is confirmed, salaries accrued, corrected, paid
 * out and offset, the reference rates changing every day (and under the day), and a period closed half way.
 *
 * Every request that was answered "written" goes into a log. At checkpoints the log is replayed by
 * helpers/closing-model.ts, which imports nothing of the application and keeps books of its own, and every figure
 * the API gives must be the figure of those books: the cash desk, every wallet (what is held, what the journal
 * carries it at, what it is worth today, what waits), every debt of a client, every salary (accrued, paid, to pay),
 * the figures of every trip, what each driver is shown of his trips, and the exchange difference of the company.
 * After every confirmation the wallet of the driver is carried at exactly what it is worth at the rate of the day.
 * No request is ever answered with a fault, and a request the rules refuse is refused with the code they say.
 */
describe("the invariant of closing, salaries and revaluation", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = closingKit(app);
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

  const STEPS = 250;
  const CURRENCIES = ["USD", "UZS", "RUB", "KZT"] as const;
  /** About a dollar in the minor units of a currency. */
  const SCALE: Record<string, number> = { USD: 100, UZS: 1_265_000, RUB: 9_600, KZT: 51_500 };
  const dayOf = (index: number): string => new Date(Date.UTC(2026, 9, 20 + index)).toISOString().slice(0, 10);

  type TripState = { id: number; truckId: number; driver: number; status: "created" | "in_transit" | "closed_by_driver" | "confirmed"; startedOn: string | null; salary: string };
  type Form<Body> = { body: Body; driver: number; tripId: number | null; documentId: string; gone: boolean };

  const run = async (seed: number) => {
    const next = random(seed);
    const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
    const chance = (p: number): boolean => next() < p;
    const log: Event[] = [];
    let dayIndex = 0;
    let today = dayOf(0);
    let closedThrough: string | null = null;
    const steps: string[] = [];

    const company: Company = await kit.newCompany(`Invariant ${seed}`, []);
    const setRate = async (currency: string, day: string, unitsPerUsd: string, byAdmin = false) => {
      if (byAdmin) await kit.ok(await putJson(app, "/api/rates", { currency, day, unitsPerUsd }, company.admin));
      else await kit.rate(company.id, currency, day, unitsPerUsd);
      log.push({ type: "rate", currency, day, unitsPerUsd });
    };
    const newRate = (currency: string): string => {
      const around = SCALE[currency]! / 100;
      return (around * (0.9 + next() * 0.2)).toFixed(pick([0, 2, 4]));
    };
    app.setNow(noonOf(today));
    log.push({ type: "day", day: today });
    for (const currency of CURRENCIES.slice(1)) await setRate(currency, today, newRate(currency));

    const drivers: Driver[] = [];
    for (const name of ["Алишер", "Бахтиёр", "Виктор"]) drivers.push(await kit.newDriver(company, name));
    const one = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
    const clients = [await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент А') RETURNING id", [company.id]), await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент Б') RETURNING id", [company.id])];
    const cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [company.id]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [company.id])];
    const incomeType = await one("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [company.id]);
    const [food, other, tyres] = [await kit.categoryId(company, "Питание"), await kit.categoryId(company, "Другое"), await kit.categoryId(company, "Шины")];
    // Money in the desk, in every currency: Dr the cash desk / Cr the capital of the owner.
    for (const currency of CURRENCIES) {
      const amount = String(SCALE[currency]! * 20_000);
      await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: today, currency, amountMinor: amount }, company.owner), 201);
      log.push({ type: "contribution", day: today, currency, amount });
    }

    const trips: TripState[] = [];
    const advances: Array<{ body: AdvanceBody; driver: number; tripId: number | null; state: "pending" | "confirmed" | "cancelled" }> = [];
    const expenses: Array<Form<ExpenseBody> & { scope: "trip" | "company" }> = [];
    const exchanges: Array<Form<ExchangeBody>> = [];
    const loads: Array<{ id: string; tripId: number; client: number; day: string; currency: string; gone: boolean }> = [];
    const payments: Array<{ id: string; gone: boolean }> = [];
    const desk: Array<{ expenseId: string; documentId: string; tripId: number; day: string; currency: string; gone: boolean }> = [];
    const paid: Array<{ documentId: string; driver: number; kind: "payout" | "offset" | "return"; gone: boolean }> = [];

    const amountOf = (currency: string): string => String(Math.max(1, Math.round(SCALE[currency]! * (5 + next() * 400) + next() * 99)));
    const tripOf = (id: number | null): TripState | undefined => trips.find((trip) => trip.id === id);
    const onRoad = (driver: number): TripState | undefined => trips.find((trip) => trip.driver === driver && trip.status === "in_transit");
    const isOpen = (trip: TripState | undefined): boolean => trip === undefined || trip.status === "created" || trip.status === "in_transit";
    const closed = (day: string): boolean => closedThrough !== null && day <= closedThrough;
    /**
     * The day a form carries after a correction that left its day alone: the same day, unless that day is in a closed
     * period. Then the journal dates the correction today, and that is the day of the form from now on (it is still
     * valued at the rates of its first day: the books keep that apart).
     */
    const correctedOn = (day: string): string => (closed(day) ? today : day);
    /** The day an owner's document carries: today, now and then the day before. */
    const ownerDay = (): string => (dayIndex > 0 && chance(0.2) ? dayOf(dayIndex - 1) : today);
    const refusedAs = async (response: Response, status: number, error: string, what: string) => {
      const body = await response.json();
      expect([what, response.status, body], steps.slice(-5).join("\n")).toEqual([what, status, { error }]);
    };
    const written = async <Body>(response: Response, what: string): Promise<Body> => {
      const body = await response.json();
      expect([what, response.status < 300, body.error], `${JSON.stringify(body)}\n${steps.slice(-5).join("\n")}`).toEqual([what, true, undefined]);
      return body as Body;
    };
    /** Who writes what a trip holds: the owner while it is open, the admin after. Now and then the owner tries after, and is told where the trip stands. */
    const writerOf = async (trip: TripState | undefined, attempt: (cookie: string) => Promise<Response>, what: string): Promise<string> => {
      if (isOpen(trip)) return chance(0.8) ? company.owner : company.admin;
      if (chance(0.3)) await refusedAs(await attempt(company.owner), 409, "wrong_status", `${what} by the owner after the closing`);
      return company.admin;
    };

    const walletOf = async (driver: Driver): Promise<Wallet> => (await kit.driverPage(company, driver.id)).wallet;

    const check = async (step: number) => {
      const books: Books = replay(log);
      const where = `seed ${seed}, step ${step}\n${steps.slice(-8).join("\n")}`;
      const sums = (map: Map<string, { amount: bigint; usd: bigint }>, prefix = "") =>
        Object.fromEntries(
          [...map]
            .filter(([key, sum]) => key.startsWith(prefix) && (sum.amount !== 0n || sum.usd !== 0n))
            .map(([key, sum]) => [key.slice(prefix.length), [sum.amount.toString(), sum.usd.toString()]])
            .sort(([a], [b]) => String(a).localeCompare(String(b))),
        );
      // The journal as a whole.
      expect(await kit.journalSum(company.id), where).toBe("0");
      expect(await kit.accountUsd(company.id, "fx_difference", null), `the exchange difference of the company, ${where}`).toBe(books.companyFx.toString());
      // The cash desk.
      const cash = await kit.ok<{ balances: Array<{ currency: string; amountMinor: string; usdMinor: string }> }>(await get(app, "/api/cash", company.owner));
      expect(Object.fromEntries(cash.balances.filter((b) => b.amountMinor !== "0" || b.usdMinor !== "0").map((b) => [b.currency, [b.amountMinor, b.usdMinor]]).sort(([a], [b]) => String(a).localeCompare(String(b)))), `the cash desk, ${where}`).toEqual(sums(books.cash));
      // The debts of the clients: the journal by client and currency, and the list the owner reads.
      const debts = await kit.ok<{ debts: Array<{ client: { id: number }; currency: string; balanceMinor: string; usdMinor: string }> }>(await get(app, "/api/clients/debts", company.owner));
      for (const debt of debts.debts) {
        const sum = books.debt.get(`${debt.client.id}:${debt.currency}`) ?? { amount: 0n, usd: 0n };
        expect([debt.client.id, debt.currency, debt.balanceMinor, debt.usdMinor], `a debt, ${where}`).toEqual([debt.client.id, debt.currency, sum.amount.toString(), sum.usd.toString()]);
      }
      for (const [key, sum] of books.debt) if (sum.amount !== 0n) expect(debts.debts.some((debt) => `${debt.client.id}:${debt.currency}` === key), `the debt ${key} is listed, ${where}`).toBe(true);
      const receivable = await app.query<{ key: string; amount: string; usd: string }>(
        "SELECT client_id || ':' || currency_code AS key, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' GROUP BY 1 HAVING sum(amount_minor) <> 0 OR sum(usd_minor) <> 0 ORDER BY 1",
        [company.id],
      );
      expect(Object.fromEntries(receivable.map((row) => [row.key, [row.amount, row.usd]])), `the debts in the journal, ${where}`).toEqual(sums(books.debt));
      // The wallets, as the owner reads them and as each driver reads his own.
      const salaries = await kit.salaries(company);
      for (const driver of drivers) {
        const wallet = await walletOf(driver);
        const held = Object.fromEntries([...books.wallet].filter(([key, sum]) => key.startsWith(`${driver.id}:`) && sum.amount !== 0n).map(([key, sum]) => [key.split(":")[1]!, sum]));
        expect(
          Object.fromEntries(wallet.balances.map((b) => [b.currency, [b.amountMinor, b.usdMinor, b.todayUsdMinor]])),
          `the wallet of ${driver.name}, ${where}`,
        ).toEqual(Object.fromEntries(Object.entries(held).map(([currency, sum]) => [currency, [sum.amount.toString(), sum.usd.toString(), books.usdToday(currency, sum.amount).toString()]])));
        const carrying = [...books.wallet].filter(([key]) => key.startsWith(`${driver.id}:`)).reduce((total, [, sum]) => total + sum.usd, 0n);
        expect([wallet.carryingUsdMinor, wallet.netUsdMinor], `what the wallet of ${driver.name} is carried at and is worth, ${where}`).toEqual([carrying.toString(), books.walletToday(driver.id).toString()]);
        expect(Object.fromEntries(wallet.pending.map((p) => [p.currency, [p.amountMinor, p.usdMinor]])), `what waits for ${driver.name}, ${where}`).toEqual(sums(books.pending, `${driver.id}:`));
        expect((await kit.myWallet(driver.cookie)).wallet, `his own wallet, ${where}`).toEqual(wallet);
        // The salary.
        const [accrued, payable] = [books.accrued.get(driver.id) ?? 0n, books.payable.get(driver.id) ?? 0n];
        const salary: Salary = { accruedUsdMinor: accrued.toString(), paidUsdMinor: (accrued - payable).toString(), payableUsdMinor: payable.toString() };
        expect(salaries.drivers.find((item) => item.driver.id === driver.id)!.salary, `the salary of ${driver.name}, ${where}`).toEqual(salary);
        const own = await kit.mySalary(driver.cookie, "?limit=200");
        expect(own.salary, `his own salary, ${where}`).toEqual(salary);
        // The entries behind the figure add up to it.
        if (own.nextBefore === null) expect(own.entries.reduce((total, entry) => total + BigInt(entry.usdMinor), 0n).toString(), `the entries of his salary, ${where}`).toBe(payable.toString());
        // His trips, as he is shown them: the salary once confirmed, what he himself spent.
        const mine = new Map((await kit.myTrips(driver.cookie, "?limit=100")).map((trip: MyTrip) => [trip.id, trip]));
        for (const trip of trips.filter((item) => item.driver === driver.id)) {
          const figures = books.trips.get(trip.id)!;
          expect(
            [mine.get(trip.id)?.status, mine.get(trip.id)?.salaryMinor, mine.get(trip.id)?.expensesUsdMinor],
            `trip ${trip.id} as its driver sees it, ${where}`,
          ).toEqual([trip.status, trip.status === "confirmed" ? figures.salary.toString() : null, figures.ownExpenses.toString()]);
        }
      }
      expect(salaries.totals.payableUsdMinor, where).toBe([...books.payable.values()].reduce((total, value) => total + value, 0n).toString());
      // The trips.
      for (const trip of trips) {
        const figures = books.trips.get(trip.id)!;
        const page = await kit.page(company, trip.id);
        expect([page.trip.status, page.trip.salaryMinor], `trip ${trip.id}, ${where}`).toEqual([trip.status, figures.planned.toString()]);
        expect(page.totals, `the figures of trip ${trip.id}, ${where}`).toEqual({
          incomeUsdMinor: figures.income.toString(),
          expensesUsdMinor: figures.expenses.toString(),
          salaryUsdMinor: figures.salary.toString(),
          fxUsdMinor: figures.fx.toString(),
          profitUsdMinor: (figures.income - figures.expenses - figures.salary - figures.fx).toString(),
        });
        // A confirmed trip accrued what its row says, and its row points at that accrual or at none.
        const row = await kit.tripRow(trip.id);
        if (trip.status === "confirmed") expect([row.salary_document_id !== null, figures.salary], where).toEqual([figures.planned > 0n, figures.planned]);
        else expect([row.salary_document_id, figures.salary], where).toEqual([null, 0n]);
      }
    };

    type Step = { weight: number; ready: () => boolean; run: () => Promise<void> };
    const live = <Item extends { gone: boolean }>(items: Item[]): Item[] => items.filter((item) => !item.gone);
    const STEPS_OF: Record<string, Step> = {
      "the next day": {
        weight: 5,
        ready: () => true,
        run: async () => {
          today = dayOf(++dayIndex);
          app.setNow(noonOf(today));
          log.push({ type: "day", day: today });
          // Now and then a currency gets no rate of its own that day: the one before it holds.
          for (const currency of CURRENCIES.slice(1)) if (chance(0.8)) await setRate(currency, today, newRate(currency));
        },
      },
      "the admin changes a rate of today": {
        weight: 2,
        ready: () => true,
        run: async () => {
          const currency = pick(CURRENCIES.slice(1));
          await setRate(currency, today, newRate(currency), true);
        },
      },
      "a period is closed": {
        weight: 1,
        ready: () => dayIndex >= 4 && closedThrough === null,
        run: async () => {
          closedThrough = dayOf(dayIndex - 2);
          await app.query("UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [company.id, closedThrough]);
        },
      },
      "a new trip": {
        weight: 4,
        ready: () => trips.length < 6 && drivers.some((driver) => !trips.some((trip) => trip.driver === driver.id && (trip.status === "created" || trip.status === "in_transit"))),
        run: async () => {
          const driver = pick(drivers.filter((item) => !trips.some((trip) => trip.driver === item.id && (trip.status === "created" || trip.status === "in_transit"))));
          const salary = chance(0.15) ? "0" : String(10_000 + Math.floor(next() * 40_000));
          const truckId = await one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, `${seed} T ${trips.length}`]);
          const created = await written<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId, driverId: driver.id, salaryMinor: salary, odometerStartKm: 1000 }, company.owner), "a trip");
          trips.push({ id: created.trip.id, truckId, driver: driver.id, status: "created", startedOn: null, salary });
          log.push({ type: "trip", trip: created.trip.id, driver: driver.id, salary });
        },
      },
      "a trip starts": {
        weight: 6,
        ready: () => trips.some((trip) => trip.status === "created"),
        run: async () => {
          const trip = pick(trips.filter((item) => item.status === "created"));
          await written(await postJson(app, `/api/trips/${trip.id}/start`, {}, company.owner), "the start");
          trip.status = "in_transit";
          trip.startedOn = today;
          log.push({ type: "start", trip: trip.id });
        },
      },
      "the owner changes the salary of a trip": {
        weight: 2,
        ready: () => trips.some((trip) => trip.status !== "confirmed"),
        run: async () => {
          const trip = pick(trips.filter((item) => item.status !== "confirmed"));
          const salary = String(Math.floor(next() * 60_000));
          await written(await patchJson(app, `/api/trips/${trip.id}`, { salaryMinor: salary }, company.owner), "the salary");
          trip.salary = salary;
          log.push({ type: "salary", trip: trip.id, salary });
        },
      },
      "a trip is closed": {
        weight: 3,
        ready: () => trips.some((trip) => trip.status === "in_transit"),
        run: async () => {
          const trip = pick(trips.filter((item) => item.status === "in_transit"));
          const driver = drivers.find((item) => item.id === trip.driver)!;
          await written(chance(0.7) ? await kit.closeMine(driver.cookie, 2000) : await kit.closeFor(pick([company.owner, company.admin]), trip.id, 2000), "the closing");
          trip.status = "closed_by_driver";
          log.push({ type: "close", trip: trip.id });
        },
      },
      "a trip is confirmed": {
        weight: 3,
        ready: () => trips.some((trip) => trip.status === "closed_by_driver"),
        run: async () => {
          const trip = pick(trips.filter((item) => item.status === "closed_by_driver"));
          const driver = drivers.find((item) => item.id === trip.driver)!;
          const salary = chance(0.4) ? String(Math.floor(next() * 60_000)) : undefined;
          const response = await kit.confirmTripAs(pick([company.owner, company.admin]), trip.id, kit.confirmBody(salary === undefined ? {} : { salaryMinor: salary }));
          await written(response, "the confirmation");
          trip.status = "confirmed";
          if (salary !== undefined) trip.salary = salary;
          log.push({ type: "confirm", trip: trip.id, ...(salary === undefined ? {} : { salary }) });
          // The wallet is carried at what it is worth today, in every currency and as a whole.
          const wallet = await walletOf(driver);
          for (const balance of wallet.balances) expect([balance.currency, balance.usdMinor], `seed ${seed}: the wallet after the confirmation of trip ${trip.id}`).toEqual([balance.currency, balance.todayUsdMinor]);
          expect(wallet.carryingUsdMinor, `seed ${seed}: the wallet after the confirmation of trip ${trip.id}`).toBe(wallet.netUsdMinor);
        },
      },
      "the admin corrects the salary of a confirmed trip": {
        weight: 3,
        ready: () => trips.some((trip) => trip.status === "confirmed"),
        run: async () => {
          const trip = pick(trips.filter((item) => item.status === "confirmed"));
          const salary = chance(0.2) ? "0" : String(Math.floor(next() * 60_000));
          if (chance(0.2)) await refusedAs(await kit.putSalary(company.owner, trip.id, salary), 403, "forbidden", "the salary of a confirmed trip by the owner");
          const response = await kit.putSalary(company.admin, trip.id, salary);
          await written(response, "the correction of the salary");
          trip.salary = salary;
          log.push({ type: "correctSalary", trip: trip.id, salary });
        },
      },
      "an advance": {
        weight: 9,
        ready: () => true,
        run: async () => {
          const driver = pick(drivers);
          const currency = pick(CURRENCIES);
          const body = kit.advanceBody(driver.id, { docDate: ownerDay(), currency, amountMinor: amountOf(currency) });
          const response = await kit.postAdvance(pick([company.owner, company.admin]), body);
          if (closed(body.docDate)) return refusedAs(response, 409, "period_closed", "an advance in a closed period");
          const answer = await written<{ advance: { trip: { id: number } | null } }>(response, "an advance");
          // With no trip named it is tied to the trip the driver is on the road with.
          expect(answer.advance.trip?.id ?? null).toBe(onRoad(driver.id)?.id ?? null);
          advances.push({ body, driver: driver.id, tripId: answer.advance.trip?.id ?? null, state: "pending" });
          log.push({ type: "advance", id: body.id, driver: driver.id, day: body.docDate, currency, amount: body.amountMinor });
        },
      },
      "a driver confirms an advance": {
        weight: 9,
        ready: () => advances.some((advance) => advance.state === "pending"),
        run: async () => {
          const advance = pick(advances.filter((item) => item.state === "pending"));
          const response = await kit.confirm(drivers.find((item) => item.id === advance.driver)!.cookie, advance.body.id);
          await written(response, "the confirmation of an advance");
          advance.state = "confirmed";
          log.push({ type: "advanceConfirm", id: advance.body.id });
        },
      },
      "an advance is corrected": {
        weight: 3,
        ready: () => advances.some((advance) => advance.state === "pending"),
        run: async () => {
          const advance = pick(advances.filter((item) => item.state === "pending"));
          const amount = amountOf(advance.body.currency);
          const edit = { ...kit.advanceEdit(advance.body, { amountMinor: amount }), tripId: advance.tripId };
          const cookie = await writerOf(tripOf(advance.tripId), (owner) => kit.putAdvance(owner, advance.body.id, { ...edit, documentId: uuid() }), "an advance");
          const response = await kit.putAdvance(cookie, advance.body.id, edit);
          await written(response, "the correction of an advance");
          advance.body = { ...advance.body, amountMinor: amount, docDate: correctedOn(advance.body.docDate) };
          log.push({ type: "advanceCorrect", id: advance.body.id, amount });
        },
      },
      "an advance is cancelled": {
        weight: 2,
        ready: () => advances.some((advance) => advance.state === "pending"),
        run: async () => {
          const advance = pick(advances.filter((item) => item.state === "pending"));
          const cookie = await writerOf(tripOf(advance.tripId), (owner) => kit.cancelAdvance(owner, advance.body.id), "an advance");
          const response = await kit.cancelAdvance(cookie, advance.body.id);
          await written(response, "the cancellation of an advance");
          advance.state = "cancelled";
          log.push({ type: "advanceCancel", id: advance.body.id });
        },
      },
      "the admin takes a confirmation back": {
        weight: 1,
        ready: () => advances.some((advance) => advance.state === "confirmed"),
        run: async () => {
          const advance = pick(advances.filter((item) => item.state === "confirmed"));
          await refusedAs(await kit.unconfirm(company.owner, advance.body.id), 403, "forbidden", "a confirmation taken back by the owner");
          await written(await kit.unconfirm(company.admin, advance.body.id), "a confirmation taken back");
          advance.state = "pending";
          log.push({ type: "advanceUnconfirm", id: advance.body.id });
        },
      },
      "a driver spends": {
        weight: 14,
        ready: () => true,
        run: async () => {
          const driver = pick(drivers);
          const trip = onRoad(driver.id);
          const tripOnly = chance(0.5);
          const currency = pick(CURRENCIES);
          const body = kit.expenseBody(tripOnly ? food : other, { docDate: today, currency, amountMinor: amountOf(currency) });
          const response = await kit.postExpense(driver.cookie, body);
          if (tripOnly && !trip) return refusedAs(response, 409, "no_trip", "an expense of a trip with no trip on the road");
          const answer = await written<{ expense: { trip: { id: number } | null; scope: "trip" | "company" } }>(response, "an expense");
          expect(answer.expense.trip?.id ?? null).toBe(trip?.id ?? null);
          expenses.push({ body, driver: driver.id, tripId: trip?.id ?? null, documentId: body.documentId, gone: false, scope: answer.expense.scope });
          log.push({ type: "expense", id: body.id, driver: driver.id, day: today, currency, amount: body.amountMinor, tripOnly });
        },
      },
      "an expense of a driver is corrected": {
        weight: 6,
        ready: () => live(expenses).length > 0,
        run: async () => {
          const expense = pick(live(expenses));
          const driver = drivers.find((item) => item.id === expense.driver)!;
          const trip = tripOf(expense.tripId);
          const amount = amountOf(expense.body.currency);
          const documentId = uuid();
          const adminBody = { id: documentId, docDate: expense.body.docDate, categoryId: expense.body.categoryId, scope: expense.scope, tripId: expense.tripId, truckId: null, loadId: null, currency: expense.body.currency, amountMinor: amount };
          // The owner never corrects what a driver entered.
          if (chance(0.15)) await refusedAs(await putJson(app, `/api/cash/expenses/${expense.body.id}`, { ...adminBody, id: uuid() }, company.owner), 403, "forbidden", "an expense of a driver by the owner");
          const byDriver = trip?.status === "in_transit" && chance(0.6);
          // His trip is closed: his own form is locked, whatever he asks.
          if (trip && trip.status !== "in_transit" && chance(0.3)) {
            await refusedAs(await kit.putExpense(driver.cookie, expense.body.id, { ...kit.expenseEdit(expense.body, { amountMinor: amount }), currentDocumentId: expense.documentId }), 409, "locked", "an expense of a closed trip by its driver");
          }
          const response = byDriver
            ? await kit.putExpense(driver.cookie, expense.body.id, { ...kit.expenseEdit(expense.body, { amountMinor: amount }), documentId, currentDocumentId: expense.documentId })
            : await putJson(app, `/api/cash/expenses/${expense.body.id}`, adminBody, company.admin);
          await written(response, "the correction of an expense");
          expense.body = { ...expense.body, amountMinor: amount, docDate: correctedOn(expense.body.docDate) };
          expense.documentId = documentId;
          log.push({ type: "expenseCorrect", id: expense.body.id, amount });
        },
      },
      "an expense of a driver is cancelled": {
        weight: 2,
        ready: () => live(expenses).length > 0,
        run: async () => {
          const expense = pick(live(expenses));
          const driver = drivers.find((item) => item.id === expense.driver)!;
          const byDriver = tripOf(expense.tripId)?.status === "in_transit" && chance(0.5);
          const response = byDriver ? await kit.cancelExpense(driver.cookie, expense.body.id, expense.documentId) : await postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, company.admin);
          await written(response, "the cancellation of an expense");
          expense.gone = true;
          log.push({ type: "expenseCancel", id: expense.body.id });
        },
      },
      "a driver exchanges": {
        weight: 7,
        ready: () => true,
        run: async () => {
          const driver = pick(drivers);
          const from = pick(CURRENCIES);
          const to = pick(CURRENCIES.filter((currency) => currency !== from));
          const fromAmount = amountOf(from);
          const toAmount = String(Math.max(1, Math.round((Number(fromAmount) / SCALE[from]!) * SCALE[to]! * (0.93 + next() * 0.12))));
          const body = kit.exchangeBody({ docDate: today, fromCurrency: from, fromAmountMinor: fromAmount, toCurrency: to, toAmountMinor: toAmount });
          const answer = await written<{ exchange: { trip: { id: number } | null } }>(await kit.postExchange(driver.cookie, body), "an exchange");
          expect(answer.exchange.trip?.id ?? null).toBe(onRoad(driver.id)?.id ?? null);
          exchanges.push({ body, driver: driver.id, tripId: onRoad(driver.id)?.id ?? null, documentId: body.documentId, gone: false });
          log.push({ type: "exchange", id: body.id, driver: driver.id, day: today, from, fromAmount, to, toAmount });
        },
      },
      "an exchange is corrected": {
        weight: 3,
        ready: () => live(exchanges).length > 0,
        run: async () => {
          const exchange = pick(live(exchanges));
          const driver = drivers.find((item) => item.id === exchange.driver)!;
          const toAmount = String(Math.max(1, Math.round(Number(exchange.body.toAmountMinor) * (0.95 + next() * 0.1))));
          const edit = { ...kit.exchangeEdit(exchange.body, { toAmountMinor: toAmount }), currentDocumentId: exchange.documentId };
          if (chance(0.15)) await refusedAs(await putJson(app, `/api/exchanges/${exchange.body.id}`, { ...edit, documentId: uuid() }, company.owner), 403, "forbidden", "an exchange by the owner");
          const byDriver = tripOf(exchange.tripId)?.status === "in_transit" && chance(0.6);
          const response = byDriver ? await kit.putExchange(driver.cookie, exchange.body.id, edit) : await putJson(app, `/api/exchanges/${exchange.body.id}`, edit, company.admin);
          await written(response, "the correction of an exchange");
          exchange.body = { ...exchange.body, toAmountMinor: toAmount, docDate: correctedOn(exchange.body.docDate) };
          exchange.documentId = edit.documentId;
          log.push({ type: "exchangeCorrect", id: exchange.body.id, fromAmount: exchange.body.fromAmountMinor, toAmount });
        },
      },
      "an exchange is cancelled": {
        weight: 1,
        ready: () => live(exchanges).length > 0,
        run: async () => {
          const exchange = pick(live(exchanges));
          const response = await postJson(app, `/api/exchanges/${exchange.body.id}/cancel`, undefined, company.admin);
          await written(response, "the cancellation of an exchange");
          exchange.gone = true;
          log.push({ type: "exchangeCancel", id: exchange.body.id });
        },
      },
      "a load": {
        weight: 6,
        ready: () => trips.length > 0,
        run: async () => {
          const trip = pick(trips);
          const [client, currency, day] = [pick(clients), pick(["USD", "UZS", "RUB"] as const), ownerDay()];
          const body = { id: uuid(), documentId: uuid(), clientId: client, fromCityId: cities[0]!, toCityId: cities[1]!, loadDate: day, currency, amountMinor: String(Number(amountOf(currency)) * 10) };
          const cookie = await writerOf(trip, (owner) => postJson(app, `/api/trips/${trip.id}/loads`, { ...body, id: uuid(), documentId: uuid() }, owner), "a load");
          const response = await postJson(app, `/api/trips/${trip.id}/loads`, body, cookie);
          if (closed(day)) return refusedAs(response, 409, "period_closed", "a load in a closed period");
          await written(response, "a load");
          loads.push({ id: body.id, tripId: trip.id, client, day, currency, gone: false });
          log.push({ type: "load", id: body.id, trip: trip.id, client, day, currency, amount: body.amountMinor });
        },
      },
      "a load is corrected": {
        weight: 3,
        ready: () => live(loads).length > 0,
        run: async () => {
          const load = pick(live(loads));
          const amount = String(Number(amountOf(load.currency)) * 10);
          const body = () => ({ documentId: uuid(), clientId: load.client, fromCityId: cities[0]!, toCityId: cities[1]!, loadDate: load.day, currency: load.currency, amountMinor: amount });
          const cookie = await writerOf(tripOf(load.tripId), (owner) => putJson(app, `/api/loads/${load.id}`, body(), owner), "a load");
          const response = await putJson(app, `/api/loads/${load.id}`, body(), cookie);
          await written(response, "the correction of a load");
          log.push({ type: "loadCorrect", id: load.id, amount });
        },
      },
      "a load is cancelled": {
        weight: 1,
        ready: () => live(loads).length > 0,
        run: async () => {
          const load = pick(live(loads));
          const cookie = await writerOf(tripOf(load.tripId), (owner) => postJson(app, `/api/loads/${load.id}/cancel`, undefined, owner), "a load");
          const response = await postJson(app, `/api/loads/${load.id}/cancel`, undefined, cookie);
          await written(response, "the cancellation of a load");
          load.gone = true;
          log.push({ type: "loadCancel", id: load.id });
        },
      },
      "a client pays": {
        weight: 5,
        ready: () => live(loads).length > 0,
        run: async () => {
          const load = pick(live(loads));
          const settledAmount = String(Math.max(1, Math.round(Number(amountOf(load.currency)) * 3)));
          // In the currency of the debt, or in dollars for a debt in another currency (about what it is worth, not exactly).
          const cross = load.currency !== "USD" && chance(0.5);
          const received = cross ? "USD" : load.currency;
          const receivedAmount = cross ? String(Math.max(1, Math.round((Number(settledAmount) / SCALE[load.currency]!) * 100 * (0.97 + next() * 0.06)))) : settledAmount;
          const body = { id: uuid(), documentId: uuid(), clientId: load.client, incomeTypeId: incomeType, docDate: today, receivedCurrency: received, receivedAmountMinor: receivedAmount, settledCurrency: load.currency, settledAmountMinor: settledAmount };
          const response = await postJson(app, "/api/payments", body, company.owner);
          await written(response, "a payment");
          payments.push({ id: body.id, gone: false });
          log.push({ type: "payment", id: body.id, client: load.client, day: today, received, receivedAmount, settled: load.currency, settledAmount });
        },
      },
      "a payment is cancelled": {
        weight: 1,
        ready: () => live(payments).length > 0,
        run: async () => {
          const payment = pick(live(payments));
          const response = await postJson(app, `/api/payments/${payment.id}/cancel`, undefined, company.owner);
          await written(response, "the cancellation of a payment");
          payment.gone = true;
          log.push({ type: "paymentCancel", id: payment.id });
        },
      },
      "an expense of the desk on a trip": {
        weight: 5,
        ready: () => trips.length > 0,
        run: async () => {
          const trip = pick(trips);
          const [currency, day] = [pick(CURRENCIES), ownerDay()];
          const body = { id: uuid(), expenseId: uuid(), docDate: day, categoryId: tyres, scope: "trip", tripId: trip.id, truckId: null, loadId: null, currency, amountMinor: amountOf(currency) };
          const cookie = await writerOf(trip, (owner) => postJson(app, "/api/cash/expenses", { ...body, id: uuid(), expenseId: uuid() }, owner), "an expense of the desk");
          const response = await postJson(app, "/api/cash/expenses", body, cookie);
          if (closed(day)) return refusedAs(response, 409, "period_closed", "an expense in a closed period");
          await written(response, "an expense of the desk");
          desk.push({ expenseId: body.expenseId, documentId: body.id, tripId: trip.id, day, currency, gone: false });
          log.push({ type: "deskExpense", id: body.expenseId, trip: trip.id, day, currency, amount: body.amountMinor });
        },
      },
      "an expense of the desk is corrected": {
        weight: 3,
        ready: () => live(desk).length > 0,
        run: async () => {
          const expense = pick(live(desk));
          const amount = amountOf(expense.currency);
          const body = () => ({ id: uuid(), docDate: expense.day, categoryId: tyres, scope: "trip", tripId: expense.tripId, truckId: null, loadId: null, currency: expense.currency, amountMinor: amount });
          const cookie = await writerOf(tripOf(expense.tripId), (owner) => putJson(app, `/api/cash/expenses/${expense.expenseId}`, body(), owner), "an expense of the desk");
          const sent = body();
          const response = await putJson(app, `/api/cash/expenses/${expense.expenseId}`, sent, cookie);
          await written(response, "the correction of an expense of the desk");
          expense.documentId = sent.id;
          expense.day = correctedOn(expense.day);
          log.push({ type: "deskExpenseCorrect", id: expense.expenseId, amount });
        },
      },
      "an expense of the desk is cancelled": {
        weight: 1,
        ready: () => live(desk).length > 0,
        run: async () => {
          const expense = pick(live(desk));
          const cookie = await writerOf(tripOf(expense.tripId), (owner) => postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, owner), "an expense of the desk");
          const response = await postJson(app, `/api/cash/documents/${expense.documentId}/cancel`, undefined, cookie);
          await written(response, "the cancellation of an expense of the desk");
          expense.gone = true;
          log.push({ type: "deskExpenseCancel", id: expense.expenseId });
        },
      },
      "a salary is paid, offset, or money is handed back": {
        weight: 9,
        ready: () => true,
        run: async () => {
          const driver = pick(drivers);
          const kind = pick(["payout", "payout", "offset", "offset", "return"] as const);
          const [currency, day] = [pick(CURRENCIES), ownerDay()];
          const body = kit.payBody({ docDate: day, currency, amountMinor: String(Math.max(1, Math.round(Number(amountOf(currency)) / 4))) });
          const cookie = pick([company.owner, company.admin]);
          const response = kind === "payout" ? await kit.postPayout(cookie, driver.id, body) : kind === "offset" ? await kit.postOffset(cookie, driver.id, body) : await kit.postReturn(cookie, driver.id, body);
          if (closed(day)) return refusedAs(response, 409, "period_closed", `${kind} in a closed period`);
          await written(response, kind);
          paid.push({ documentId: body.documentId, driver: driver.id, kind, gone: false });
          log.push({ type: kind, id: body.documentId, driver: driver.id, day, currency, amount: body.amountMinor });
        },
      },
      "a driver hands back all he holds of a currency": {
        // The amount of the currency is back at nothing, and the journal still carries cents on it (the money came in
        // at one rate and goes out at another): what the next confirmation must revalue to nothing.
        weight: 4,
        ready: () => true,
        run: async () => {
          const driver = pick(drivers);
          const held = (await walletOf(driver)).balances.filter((balance) => balance.currency !== "USD" && !balance.negative);
          if (held.length === 0) return;
          const balance = pick(held);
          const body = kit.payBody({ docDate: today, currency: balance.currency, amountMinor: balance.amountMinor });
          // Into the cash desk, or against his salary.
          const kind = pick(["return", "offset"] as const);
          await written(kind === "return" ? await kit.postReturn(company.owner, driver.id, body) : await kit.postOffset(company.owner, driver.id, body), `${kind} of a whole balance`);
          paid.push({ documentId: body.documentId, driver: driver.id, kind, gone: false });
          log.push({ type: kind, id: body.documentId, driver: driver.id, day: today, currency: balance.currency, amount: body.amountMinor });
        },
      },
      "a payout, an offset or a return is cancelled": {
        weight: 2,
        ready: () => live(paid).length > 0,
        run: async () => {
          const entry = pick(live(paid));
          // An offset by its own route, the two that went through the desk from its list.
          const response = entry.kind === "offset" ? await kit.cancelOffset(company.owner, entry.driver, entry.documentId) : await postJson(app, `/api/cash/documents/${entry.documentId}/cancel`, undefined, company.owner);
          await written(response, `the cancellation of ${entry.kind}`);
          entry.gone = true;
          log.push({ type: "cancel", id: entry.documentId });
        },
      },
    };

    const names = Object.keys(STEPS_OF);
    for (let step = 1; step <= STEPS; step++) {
      const ready = names.filter((name) => STEPS_OF[name]!.ready());
      const total = ready.reduce((sum, name) => sum + STEPS_OF[name]!.weight, 0);
      let at = next() * total;
      const name = ready.find((candidate) => (at -= STEPS_OF[candidate]!.weight) < 0) ?? ready.at(-1)!;
      steps.push(`${step}: ${name} (${today})`);
      await STEPS_OF[name]!.run();
      if (step % 10 === 0 || step === STEPS) await check(step);
    }
    return { trips, steps, log };
  };

  for (const seed of [11, 12, 13, 102, 117]) {
    it(`seed ${seed}: ${STEPS} steps, and the books of the test are the books of the application at every checkpoint`, { timeout: 300_000 }, async () => {
      const { trips, log } = await run(seed);
      // The run went through the whole life of trips: there is something behind the comparison.
      expect(trips.length).toBeGreaterThanOrEqual(4);
      expect(log.filter((event) => event.type === "confirm").length).toBeGreaterThanOrEqual(1);
    });
  }
});
