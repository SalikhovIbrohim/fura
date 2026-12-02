import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, noonOf, type Company, type Driver } from "./helpers/advances.js";
import { closingKit, type Confirmed, type Paid, type Trip } from "./helpers/closing.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The end of a trip: the driver closes it, the owner confirms it, the salary is accrued and the wallet revalued, and
 * the salary is paid from the cash desk or offset with the wallet. Every figure here is counted by hand in the test
 * and compared with what the journal says. Noon in Tashkent on the 26th of November 2026 unless a test moves the
 * clock; the rates of the kit: a dollar is 12 500 soums from the 20th and 12 800 on the 26th, 100 roubles from the
 * 1st of October and 95 on the 26th.
 */
describe("closing a trip and the driver's salary", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Closing");
  });

  afterAll(async () => {
    await app?.close();
  });

  /** A driver of the company with a trip on the road: a salary of 300.00 and the odometer at 100 000 unless said. */
  const onRoad = async (options: { salaryMinor?: string; odometerStartKm?: number | null } = {}, of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    const trip = await kit.tripOnRoad(of, driver, options);
    return { driver, trip };
  };
  /** The same, closed by the driver. */
  const closedTrip = async (options: { salaryMinor?: string } = {}, of: Company = company) => {
    const made = await onRoad(options, of);
    await kit.ok(await kit.closeMine(made.driver.cookie));
    return made;
  };
  const categoryIdOf = (name: string, of: Company = company) => kit.categoryId(of, name);
  const salaryCategory = async (of: Company = company) => Number((await app.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND system_code = 'salary'", [of.id]))[0]!.id);
  /** The revaluations that touched the wallet of a driver, oldest first. */
  const revaluationsOf = async (driverId: number): Promise<string[]> =>
    (await app.query<{ id: string }>("SELECT DISTINCT d.id, d.seq FROM documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.kind = 'revaluation' AND l.driver_id = $1 ORDER BY d.seq", [driverId])).map((row) => row.id);

  describe("the examples of the data model, to the cent", () => {
    it("the salary: 300.00 accrued, 2 560 000.00 soums paid from the cash desk at 12 800, the rest offset with 9 000.00 roubles of the wallet at 90", async () => {
      const example = await kit.newCompany("Salary example", [
        ["UZS", TODAY, "12800"],
        ["RUB", TODAY, "90"],
      ]);
      const { driver, trip } = await onRoad({ salaryMinor: "30000" }, example);
      // The roubles he still holds: 9 000.00, received today.
      await kit.issued(example, driver, { currency: "RUB", amountMinor: "900000" });
      await kit.ok(await kit.closeMine(driver.cookie));
      expect(await kit.salaryOf(example, driver.id)).toEqual({ accruedUsdMinor: "0", paidUsdMinor: "0", payableUsdMinor: "0" });

      const { answer } = await kit.confirmed(example, trip.id);

      // The accrual: Dr expense (the salary; the trip, its truck) / Cr the salary to pay (the driver; the trip).
      expect(await kit.fullLines(answer.salaryDocumentId!)).toEqual([
        { account: "expense", currency: "USD", amount: "30000", rate: "1.00000000", usd: "30000", driver: null, trip: trip.id, truck: trip.truckId, load: null, category: await salaryCategory(example) },
        { account: "driver_payable", currency: "USD", amount: "-30000", rate: "1.00000000", usd: "-30000", driver: driver.id, trip: trip.id, truck: null, load: null, category: null },
      ]);
      expect(await kit.documentOf(answer.salaryDocumentId!)).toMatchObject({ kind: "salary_accrual", doc_date: TODAY, value_date: TODAY, trip_id: trip.id, truck_id: trip.truckId, hidden: false, created_by: example.ownerUserId });
      // The roubles came in at today's rate: there is nothing to revalue, and no document for it.
      expect(answer.revaluationDocumentId).toBeNull();
      expect(await kit.salaryOf(example, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });

      // The payout: 2 560 000.00 soums at 12 800 pay 200.00.
      const paid = await kit.payout(example, driver.id, { currency: "UZS", amountMinor: "256000000" });
      expect(await kit.fullLines(paid.documentId)).toEqual([
        { account: "driver_payable", currency: "USD", amount: "20000", rate: "1.00000000", usd: "20000", driver: driver.id, trip: null, truck: null, load: null, category: null },
        { account: "cash", currency: "UZS", amount: "-256000000", rate: "12800.00000000", usd: "-20000", driver: null, trip: null, truck: null, load: null, category: null },
      ]);
      expect(await kit.documentOf(paid.documentId)).toMatchObject({ kind: "salary_payout", doc_date: TODAY, trip_id: null, truck_id: null });
      expect(paid.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "20000", payableUsdMinor: "10000" });
      expect(paid.entry).toMatchObject({ kind: "salary_payout", docDate: TODAY, usdMinor: "-20000", currency: "UZS", amountMinor: "256000000", trip: null, createdBy: "Владелец" });

      // The offset: 9 000.00 roubles of the wallet at 90 are 100.00.
      const offset = await kit.offset(example, driver.id, { currency: "RUB", amountMinor: "900000" });
      expect(await kit.fullLines(offset.documentId)).toEqual([
        { account: "driver_payable", currency: "USD", amount: "10000", rate: "1.00000000", usd: "10000", driver: driver.id, trip: null, truck: null, load: null, category: null },
        { account: "driver_wallet", currency: "RUB", amount: "-900000", rate: "90.00000000", usd: "-10000", driver: driver.id, trip: null, truck: null, load: null, category: null },
      ]);
      expect(await kit.documentOf(offset.documentId)).toMatchObject({ kind: "salary_offset", doc_date: TODAY, trip_id: null });
      expect(offset.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "30000", payableUsdMinor: "0" });

      // 300.00 -> 100.00 -> 0.00: nothing is owed, the wallet is empty, and the cash desk is 200.00 dollars' worth of soums short.
      expect(await kit.totals(example.id, "driver_payable", driver.id)).toEqual({ USD: ["0", "0"] });
      expect(await kit.totals(example.id, "driver_wallet", driver.id)).toEqual({ RUB: ["0", "0"] });
      expect((await kit.totals(example.id, "cash")).UZS).toEqual(["-256000000", "-20000"]);
      expect(await kit.tripTotals(example, trip.id)).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "0", salaryUsdMinor: "30000", fxUsdMinor: "0", profitUsdMinor: "-30000" });
      expect(await kit.journalSum(example.id)).toBe("0");
    });

    it("the revaluation: 9 000.00 roubles carried at 94.74, the rate of the day 97.83: the wallet line -2.74, the exchange difference +2.74", async () => {
      const example = await kit.newCompany("Revaluation example", [["RUB", TODAY, "95"]]);
      const next = "2026-11-27";
      try {
        const { driver, trip } = await onRoad({ salaryMinor: "0" }, example);
        // 100.00 dollars exchanged for 9 000.00 roubles at a reference rate of 95: the roubles are carried at 94.74.
        await kit.issued(example, driver, { currency: "USD", amountMinor: "10000" });
        await kit.exchange(driver);
        expect(await kit.totals(example.id, "driver_wallet", driver.id)).toEqual({ RUB: ["900000", "9474"], USD: ["0", "0"] });

        // The next day a dollar is 97.83 roubles: 9 000.00 are worth 92.00.
        app.setNow(noonOf(next));
        await kit.rate(example.id, "RUB", next, "97.83");
        await kit.ok(await kit.closeMine(driver.cookie));
        const { answer } = await kit.confirmed(example, trip.id);

        expect(await kit.fullLines(answer.revaluationDocumentId!)).toEqual([
          { account: "driver_wallet", currency: "RUB", amount: "0", rate: "97.83000000", usd: "-274", driver: driver.id, trip: null, truck: null, load: null, category: null },
          { account: "fx_difference", currency: "USD", amount: "274", rate: "1.00000000", usd: "274", driver: null, trip: null, truck: null, load: null, category: null },
        ]);
        // Of the company, not of the trip: the document names no trip, and the trip keeps the 5.26 its exchange lost.
        expect(await kit.documentOf(answer.revaluationDocumentId!)).toMatchObject({ kind: "revaluation", doc_date: next, value_date: next, trip_id: null, truck_id: null, hidden: false });
        expect(await kit.totals(example.id, "driver_wallet", driver.id)).toEqual({ RUB: ["900000", "9200"], USD: ["0", "0"] });
        expect(await kit.tripTotals(example, trip.id)).toMatchObject({ fxUsdMinor: "526", salaryUsdMinor: "0" });
        expect(await kit.accountUsd(example.id, "fx_difference", null)).toBe("274");
        // A salary of nothing: no accrual, and the trip points at none.
        expect(answer.salaryDocumentId).toBeNull();
        expect(await kit.tripRow(trip.id)).toMatchObject({ status: "confirmed", salary_document_id: null, salary_kind: null });
        expect(await kit.journalSum(example.id)).toBe("0");
      } finally {
        app.setNow(NOON);
      }
    });
  });

  describe("the first scenario from end to end", () => {
    it("an advance, its confirmation, expenses, an exchange, loads, a payment, the closing, the confirmation, the salary: every balance by hand", async () => {
      const [first, second, third] = ["2026-11-20", "2026-11-22", "2026-11-26"];
      const firm = await kit.newCompany("Scenario", []);
      const { admin, owner } = firm;
      const json = async <Body>(response: Response, status = 200): Promise<Body> => kit.ok<Body>(response, status);
      const setRate = async (currency: string, day: string, unitsPerUsd: string) => json(await putJson(app, "/api/rates", { currency, day, unitsPerUsd }, admin));
      try {
        // ---- The 20th. The admin keeps the lists and sets the rates of the day: a dollar is 12 500 soums and 90 roubles.
        app.setNow(noonOf(first));
        await setRate("UZS", first, "12500");
        await setRate("RUB", first, "90");
        const truckId = (await json<{ truck: { id: number } }>(await postJson(app, "/api/trucks", { plate: "01 S 777 AA", trailerType: "tent" }, admin), 201)).truck.id;
        const driver: Driver = await kit.newDriver(firm, "Сардор");
        const clientIds = [
          (await json<{ client: { id: number } }>(await postJson(app, "/api/clients", { name: "Первый клиент" }, admin), 201)).client.id,
          (await json<{ client: { id: number } }>(await postJson(app, "/api/clients", { name: "Второй клиент" }, admin), 201)).client.id,
        ];
        const cityIds = [
          (await json<{ city: { id: number } }>(await postJson(app, "/api/cities", { nameRu: "Ташкент", nameUz: "Toshkent" }, admin), 201)).city.id,
          (await json<{ city: { id: number } }>(await postJson(app, "/api/cities", { nameRu: "Москва", nameUz: "Moskva" }, admin), 201)).city.id,
        ];
        const incomeTypeId = Number((await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [firm.id]))[0]!.id);
        const [diesel, border, tolls] = [await categoryIdOf("Дизель", firm), await categoryIdOf("Граница", firm), await categoryIdOf("Платные дороги", firm)];

        // The owner puts 5 000.00 dollars and 20 000 000.00 soums into the cash desk (1 600.00 at 12 500).
        await json(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: first, currency: "USD", amountMinor: "500000" }, owner), 201);
        await json(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: first, currency: "UZS", amountMinor: "2000000000" }, owner), 201);
        // He creates the trip with a salary of 300.00 and sends it on its way.
        const trip = (await json<{ trip: Trip }>(await postJson(app, "/api/trips", { truckId, driverId: driver.id, salaryMinor: "30000" }, owner), 201)).trip;
        await json(await postJson(app, `/api/trips/${trip.id}/start`, { startedOn: first }, owner));
        // And hands the driver 1 000.00 dollars and 5 000 000.00 soums (400.00 at 12 500) for the road.
        const dollars = kit.advanceBody(driver.id, { docDate: first, currency: "USD", amountMinor: "100000" });
        const soums = kit.advanceBody(driver.id, { docDate: first, currency: "UZS", amountMinor: "500000000" });
        await json(await kit.postAdvance(owner, dollars), 201);
        await json(await kit.postAdvance(owner, soums), 201);
        // The driver confirms that he received both, and reads the odometer.
        await json(await kit.confirm(driver.cookie, dollars.id), 201);
        await json(await kit.confirm(driver.cookie, soums.id), 201);
        await json(await patchJson(app, "/api/me/trip", { odometerStartKm: 250_000 }, driver.cookie));

        // ---- The 22nd. A dollar is 12 800 soums and 95 roubles.
        app.setNow(noonOf(second));
        await setRate("UZS", second, "12800");
        await setRate("RUB", second, "95");
        // The driver exchanges 500.00 dollars for 46 000.00 roubles: 484.21 at the reference rate, 15.79 lost by the trip.
        await json(await kit.postExchange(driver.cookie, kit.exchangeBody({ docDate: second, fromCurrency: "USD", fromAmountMinor: "50000", toCurrency: "RUB", toAmountMinor: "4600000" })), 201);
        // Fuel for 28 500.00 roubles (300.00 at 95) and a border fee of 1 280 000.00 soums (100.00 at 12 800).
        const fuel = kit.expenseBody(diesel, { docDate: second, currency: "RUB", amountMinor: "2850000", litersMilli: "400000", odometerKm: 250_900 });
        await json(await kit.postExpense(driver.cookie, fuel), 201);
        await json(await kit.postExpense(driver.cookie, kit.expenseBody(border, { docDate: second, currency: "UZS", amountMinor: "128000000" })), 201);
        // The owner adds two loads: 2 500.00 dollars for the first client, 25 600 000.00 soums (2 000.00 at 12 800) for the second.
        const loadOne = { id: uuid(), documentId: uuid(), clientId: clientIds[0]!, fromCityId: cityIds[0]!, toCityId: cityIds[1]!, loadDate: second, currency: "USD", amountMinor: "250000" };
        const loadTwo = { id: uuid(), documentId: uuid(), clientId: clientIds[1]!, fromCityId: cityIds[1]!, toCityId: cityIds[0]!, loadDate: second, currency: "UZS", amountMinor: "2560000000" };
        await json(await postJson(app, `/api/trips/${trip.id}/loads`, loadOne, owner), 201);
        await json(await postJson(app, `/api/trips/${trip.id}/loads`, loadTwo, owner), 201);
        // And pays 50.00 dollars of tolls for the trip from the cash desk.
        await json(await postJson(app, "/api/cash/expenses", { id: uuid(), expenseId: uuid(), docDate: second, categoryId: tolls, scope: "trip", tripId: trip.id, currency: "USD", amountMinor: "5000" }, owner), 201);
        // The first client pays his load in full.
        await json(await postJson(app, "/api/payments", { id: uuid(), documentId: uuid(), clientId: clientIds[0]!, incomeTypeId, docDate: second, receivedCurrency: "USD", receivedAmountMinor: "250000" }, owner), 201);

        // ---- The 26th. A dollar is 13 000 soums and 100 roubles. The truck is back.
        app.setNow(noonOf(third));
        await setRate("UZS", third, "13000");
        await setRate("RUB", third, "100");
        // The driver closes the trip.
        const mine = await json<{ trip: { status: string; odometerEndKm: number } }>(await kit.closeMine(driver.cookie, 252_400));
        expect(mine.trip).toMatchObject({ status: "closed_by_driver", odometerEndKm: 252_400 });

        // What the owner sees before he confirms: the fuel still waits for its proof, no advance waits, and the wallet:
        //   dollars  1 000.00 - 500.00                    =       500.00
        //   soums    5 000 000.00 - 1 280 000.00          = 3 720 000.00, carried at 400.00 - 100.00 = 300.00, worth 286.15 at 13 000
        //   roubles  46 000.00 - 28 500.00                =    17 500.00, carried at 484.21 - 300.00 = 184.21, worth 175.00 at 100
        const before = await kit.page(firm, trip.id);
        expect(before.closing).toMatchObject({ closedBy: "Сардор", confirmedBy: null, salaryMinor: "30000", salaryDocumentId: null, pendingAdvances: [] });
        expect(before.closing.waitingProof.count).toBe(1);
        expect(before.closing.waitingProof.expenses.map((expense) => expense.id)).toEqual([fuel.id]);
        expect(before.closing.wallet).toEqual({
          balances: [
            { currency: "USD", amountMinor: "50000", usdMinor: "50000", todayUsdMinor: "50000", negative: false },
            { currency: "RUB", amountMinor: "1750000", usdMinor: "18421", todayUsdMinor: "17500", negative: false },
            { currency: "UZS", amountMinor: "372000000", usdMinor: "30000", todayUsdMinor: "28615", negative: false },
          ],
          pending: [],
          netUsdMinor: "96115",
          carryingUsdMinor: "98421",
          pendingUsdMinor: "0",
          overdrawn: false,
        });

        // The owner confirms, and makes the salary 350.00 as he does.
        const confirmed = await json<Confirmed>(await kit.confirmTripAs(owner, trip.id, kit.confirmBody({ salaryMinor: "35000" })));
        expect(confirmed.trip).toMatchObject({ status: "confirmed", salaryMinor: "35000" });
        // The wallet is revalued to the rates of the day: the soums lose 300.00 - 286.15 = 13.85, the roubles 184.21 - 175.00 = 9.21.
        expect(await kit.fullLines(confirmed.revaluationDocumentId!)).toEqual([
          { account: "driver_wallet", currency: "RUB", amount: "0", rate: "100.00000000", usd: "-921", driver: driver.id, trip: null, truck: null, load: null, category: null },
          { account: "driver_wallet", currency: "UZS", amount: "0", rate: "13000.00000000", usd: "-1385", driver: driver.id, trip: null, truck: null, load: null, category: null },
          { account: "fx_difference", currency: "USD", amount: "2306", rate: "1.00000000", usd: "2306", driver: null, trip: null, truck: null, load: null, category: null },
        ]);

        // He pays 2 600 000.00 soums of the salary from the cash desk (200.00 at 13 000) and offsets the other 150.00
        // with 15 000.00 roubles the driver still holds (at 100).
        expect((await json<Paid>(await kit.postPayout(owner, driver.id, kit.payBody({ docDate: third, currency: "UZS", amountMinor: "260000000" })), 201)).salary).toEqual({ accruedUsdMinor: "35000", paidUsdMinor: "20000", payableUsdMinor: "15000" });
        expect((await json<Paid>(await kit.postOffset(owner, driver.id, kit.payBody({ docDate: third, currency: "RUB", amountMinor: "1500000" })), 201)).salary).toEqual({ accruedUsdMinor: "35000", paidUsdMinor: "35000", payableUsdMinor: "0" });

        // ---- The books, by hand.
        // The cash desk:
        //   dollars  5 000.00 - 1 000.00 (advance) - 50.00 (tolls) + 2 500.00 (payment)   = 6 450.00
        //   soums    20 000 000.00 - 5 000 000.00 (advance) - 2 600 000.00 (salary)        = 12 400 000.00,
        //            carried at 1 600.00 - 400.00 - 200.00 = 1 000.00
        expect(await kit.totals(firm.id, "cash")).toEqual({ USD: ["645000", "645000"], UZS: ["1240000000", "100000"] });
        // The wallet of the driver, each currency carried at exactly what it is worth at the rate of the day:
        //   dollars  500.00
        //   soums    3 720 000.00 at 13 000                         = 286.15
        //   roubles  17 500.00 - 15 000.00 = 2 500.00 at 100        =  25.00
        expect(await kit.totals(firm.id, "driver_wallet", driver.id)).toEqual({ RUB: ["250000", "2500"], USD: ["50000", "50000"], UZS: ["372000000", "28615"] });
        const wallet = (await kit.driverPage(firm, driver.id)).wallet;
        expect(wallet).toMatchObject({ netUsdMinor: "81115", carryingUsdMinor: "81115", overdrawn: false });
        for (const balance of wallet.balances) expect(balance.usdMinor, balance.currency).toBe(balance.todayUsdMinor);
        // Nothing is on its way to the driver, and nothing is owed to him.
        expect(await kit.totals(firm.id, "advance_pending")).toEqual({ USD: ["0", "0"], UZS: ["0", "0"] });
        expect(await kit.totals(firm.id, "driver_payable", driver.id)).toEqual({ USD: ["0", "0"] });
        // The first client owes nothing; the second owes 25 600 000.00 soums, carried at the 2 000.00 they were accrued at.
        const debts = await app.query<{ client: number; currency: string; amount: string; usd: string }>(
          "SELECT client_id::int AS client, currency_code AS currency, sum(amount_minor)::text AS amount, sum(usd_minor)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' GROUP BY 1, 2 ORDER BY 1",
          [firm.id],
        );
        expect(debts).toEqual([
          { client: clientIds[0], currency: "USD", amount: "0", usd: "0" },
          { client: clientIds[1], currency: "UZS", amount: "2560000000", usd: "200000" },
        ]);
        // The trip:
        //   income    2 500.00 + 2 000.00                              = 4 500.00
        //   expenses  300.00 (fuel) + 100.00 (border) + 50.00 (tolls)  =   450.00
        //   salary                                                         350.00
        //   exchange difference (the driver's exchange)                     15.79
        //   profit    4 500.00 - 450.00 - 350.00 - 15.79               = 3 684.21
        const after = await kit.page(firm, trip.id);
        expect(after.totals).toEqual({ incomeUsdMinor: "450000", expensesUsdMinor: "45000", salaryUsdMinor: "35000", fxUsdMinor: "1579", profitUsdMinor: "368421" });
        expect(after.trip).toMatchObject({ status: "confirmed", salaryMinor: "35000", odometerStartKm: 250_000, odometerEndKm: 252_400 });
        expect(after.closing).toMatchObject({ closedBy: "Сардор", confirmedBy: "Владелец", salaryMinor: "35000", salaryDocumentId: confirmed.salaryDocumentId });
        // The revaluation of the wallet is the company's: 13.85 + 9.21 = 23.06, outside the trip.
        expect(await kit.accountUsd(firm.id, "fx_difference", null)).toBe("2306");
        expect(await kit.accountUsd(firm.id, "fx_difference", trip.id)).toBe("1579");
        // What the company has (6 450.00 + 1 000.00 in the desk, 811.15 with the driver, 2 000.00 owed by the client)
        // is what the owner put in (6 600.00) and what it earned (3 684.21 - 23.06): 10 261.15 either way.
        expect(645000 + 100000 + 81115 + 200000).toBe(660000 + 368421 - 2306);
        expect(await kit.accountUsd(firm.id, "owner_equity")).toBe("-660000");
        expect(await kit.journalSum(firm.id)).toBe("0");
        await kit.checkInvariant(firm.id);

        // The driver sees his trip, what he spent on it and the salary; nothing of what it earned.
        const [seen] = await kit.myTrips(driver.cookie);
        expect(seen).toEqual({
          id: trip.id,
          number: trip.number,
          truckPlate: "01 S 777 AA",
          status: "confirmed",
          startedOn: first,
          closedAt: noonOf(third).toISOString(),
          confirmedAt: noonOf(third).toISOString(),
          odometerStartKm: 250_000,
          odometerEndKm: 252_400,
          salaryMinor: "35000",
          expensesCount: 2,
          expensesUsdMinor: "40000",
          exchangesCount: 1,
        });
        const salary = await kit.mySalary(driver.cookie);
        expect(salary.salary).toEqual({ accruedUsdMinor: "35000", paidUsdMinor: "35000", payableUsdMinor: "0" });
        expect(salary.entries.map((entry) => [entry.kind, entry.usdMinor, entry.currency, entry.amountMinor, entry.trip?.number ?? null])).toEqual([
          ["salary_offset", "-15000", "RUB", "1500000", null],
          ["salary_payout", "-20000", "UZS", "260000000", null],
          ["salary_accrual", "35000", null, null, trip.number],
        ]);
      } finally {
        app.setNow(NOON);
      }
    });
  });

  describe("the driver closes his trip", () => {
    it("with the odometer at its end: the trip is closed by him, the mirrors are told, and his forms of it are locked", async () => {
      const { driver, trip } = await onRoad();
      const food = await categoryIdOf("Питание");
      const spent = await kit.spend(driver, food, { amountMinor: "1500" });
      const exchanged = await kit.exchange(driver);
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      const answer = await kit.ok<{ trip: Record<string, unknown> }>(await kit.closeMine(driver.cookie, 101_500));

      expect(answer.trip).toEqual({
        id: trip.id,
        number: trip.number,
        truckPlate: trip.plate,
        status: "closed_by_driver",
        startedOn: TODAY,
        closedAt: NOON.toISOString(),
        confirmedAt: null,
        odometerStartKm: 100_000,
        odometerEndKm: 101_500,
        salaryMinor: null,
        expensesCount: 1,
        expensesUsdMinor: "1500",
        exchangesCount: 1,
      });
      expect(await kit.tripRow(trip.id)).toEqual({ status: "closed_by_driver", salary_minor: "30000", salary_document_id: null, salary_kind: null, odometer_end_km: 101_500, closed: true, closed_by: driver.userId, confirmed: false, confirmed_by: null });
      // Closing posts nothing: the event goes to the queue of the mirrors with the trip, once for each channel.
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      expect(await kit.tripOutbox(trip.id)).toEqual([
        { channel: "sheets", event: "trip_closed", created_by: driver.userId },
        { channel: "telegram", event: "trip_closed", created_by: driver.userId },
      ]);
      // He is on no trip now: an expense that needs one has none, and what he recorded on this one is not his to change.
      expect((await kit.myDriver(driver.cookie)).trip).toBeNull();
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food)), 409, "no_trip");
      await kit.refused(await kit.putExpense(driver.cookie, spent.id, kit.expenseEdit(spent, { amountMinor: "1" })), 409, "locked");
      await kit.refused(await kit.cancelExpense(driver.cookie, spent.id, spent.documentId), 409, "locked");
      await kit.refused(await kit.putExchange(driver.cookie, exchanged.id, kit.exchangeEdit(exchanged, { toAmountMinor: "1" })), 409, "locked");
      await kit.refused(await kit.cancelExchange(driver.cookie, exchanged.id, exchanged.documentId), 409, "locked");
      expect((await kit.myExpenses(driver.cookie)).expenses.map((expense) => [expense.id, expense.editable])).toEqual([[spent.id, false]]);
      // Nor is the odometer at the start his to enter any more: there is no trip on the road to enter it for.
      await kit.refused(await patchJson(app, "/api/me/trip", { odometerStartKm: 5 }, driver.cookie), 409, "no_trip");
    });

    it("a second time there is nothing to close: 409 no_trip, and the trip stays as the first time left it", async () => {
      const { driver, trip } = await onRoad();
      await kit.ok(await kit.closeMine(driver.cookie, 101_000));

      await kit.refused(await kit.closeMine(driver.cookie, 101_000), 409, "no_trip");
      await kit.refused(await kit.closeMine(driver.cookie, 109_999), 409, "no_trip");

      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "closed_by_driver", odometer_end_km: 101_000 });
      expect(await kit.tripOutbox(trip.id)).toHaveLength(2);
      // A driver who never had a trip, and one whose trip is only created, have none on the road either.
      const idle = await kit.newDriver(company, "Без рейса");
      await kit.refused(await kit.closeMine(idle.cookie), 409, "no_trip");
      const waiting = await kit.newTrip(company, idle.id, false);
      await kit.refused(await kit.closeMine(idle.cookie), 409, "no_trip");
      expect((await kit.tripRow(waiting.id)).status).toBe("created");
    });

    it("needs both readings of the odometer: the start is entered first, and the end is not below it", async () => {
      const { driver, trip } = await onRoad({ odometerStartKm: null });

      await kit.refused(await kit.closeMine(driver.cookie, 5_000), 409, "odometer_start_missing");
      expect((await kit.tripRow(trip.id)).status).toBe("in_transit");
      await kit.ok(await patchJson(app, "/api/me/trip", { odometerStartKm: 412_000 }, driver.cookie));
      await kit.refused(await kit.closeMine(driver.cookie, 411_999), 409, "odometer_below_start");
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "in_transit", odometer_end_km: null, closed: false });
      expect(await kit.tripOutbox(trip.id)).toEqual([]);
      // A trip that went nowhere ends where it started.
      expect((await kit.ok<{ trip: { odometerEndKm: number } }>(await kit.closeMine(driver.cookie, 412_000))).trip.odometerEndKm).toBe(412_000);
    });

    it("refuses what is no reading: nothing, a fraction, a number below zero or beyond any odometer, a text, a field nobody asked for", async () => {
      const { driver, trip } = await onRoad();

      for (const body of [{}, { odometerEndKm: 101_000.5 }, { odometerEndKm: -1 }, { odometerEndKm: 10_000_000 }, { odometerEndKm: "101000" }, { odometerEndKm: null }, { odometerEndKm: 101_000, tripId: trip.id }, { odometerEndKm: 101_000, driverId: 1 }]) {
        await kit.refused(await postJson(app, "/api/me/trip/close", body, driver.cookie), 400, "bad_request");
      }
      expect((await kit.tripRow(trip.id)).status).toBe("in_transit");
    });

    it("and can be sent on a new trip at once, on the same truck, while the closed one waits for the owner", async () => {
      const { driver, trip } = await onRoad();
      // While he is on the road neither he nor the truck takes another trip.
      const next = await kit.ok<{ trip: Trip }>(await postJson(app, "/api/trips", { truckId: trip.truckId, driverId: driver.id }, company.owner), 201);
      const busy = await postJson(app, `/api/trips/${next.trip.id}/start`, {}, company.owner);
      expect(busy.status).toBe(409);
      expect(["truck_busy", "driver_busy"]).toContain((await busy.json()).error);

      await kit.ok(await kit.closeMine(driver.cookie));

      await kit.ok(await postJson(app, `/api/trips/${next.trip.id}/start`, { odometerStartKm: 101_500 }, company.owner));
      expect((await kit.myDriver(driver.cookie)).trip).toMatchObject({ id: next.trip.id, truckPlate: trip.plate });
      // What he records now is of the new trip; the old one keeps what it had.
      const food = await categoryIdOf("Питание");
      const spent = await kit.spend(driver, food, { amountMinor: "700" });
      expect((await kit.expenseRow(spent.id))!.trip_id).toBe(next.trip.id);
      expect((await kit.myTrips(driver.cookie)).map((item) => [item.id, item.status, item.expensesUsdMinor])).toEqual([
        [next.trip.id, "in_transit", "700"],
        [trip.id, "closed_by_driver", "0"],
      ]);
      // The owner confirms the old one meanwhile, and the driver closes the new one: two trips, each with its own end.
      await kit.confirmed(company, trip.id);
      await kit.ok(await kit.closeMine(driver.cookie, 102_000));
      expect((await kit.myTrips(driver.cookie)).map((item) => [item.id, item.status, item.salaryMinor])).toEqual([
        [next.trip.id, "closed_by_driver", null],
        [trip.id, "confirmed", "30000"],
      ]);
    });
  });

  describe("the owner or the admin closes a trip for its driver", () => {
    it("when he cannot: the trip is closed with the reading they give, and says who did it", async () => {
      for (const [cookie, userId, name] of [
        [company.admin, company.adminUserId, "Админ"],
        [company.owner, company.ownerUserId, "Владелец"],
      ] as const) {
        const { driver, trip } = await onRoad();

        const answer = await kit.ok<{ trip: Trip }>(await kit.closeFor(cookie, trip.id, 100_900));

        expect(answer.trip).toMatchObject({ id: trip.id, status: "closed_by_driver", odometerEndKm: 100_900, closedAt: NOON.toISOString(), confirmedAt: null });
        expect(await kit.tripRow(trip.id)).toMatchObject({ status: "closed_by_driver", closed_by: userId, odometer_end_km: 100_900 });
        expect((await kit.page(company, trip.id)).closing.closedBy).toBe(name);
        expect(await kit.tripOutbox(trip.id)).toEqual([
          { channel: "sheets", event: "trip_closed", created_by: userId },
          { channel: "telegram", event: "trip_closed", created_by: userId },
        ]);
        // For the driver it is closed all the same.
        await kit.refused(await kit.closeMine(driver.cookie), 409, "no_trip");
      }
    });

    it("asked again by the same member with the same reading (the answer was lost) it is quiet: 200, the trip as it stands, nothing written twice", async () => {
      const { trip } = await onRoad();
      const first = await kit.ok<{ trip: Trip }>(await kit.closeFor(company.owner, trip.id, 100_900));
      const audited = await kit.count("audit_log WHERE table_name = 'trips' AND row_id = $1", [String(trip.id)]);

      const again = await kit.ok<{ trip: Trip }>(await kit.closeFor(company.owner, trip.id, 100_900));

      expect(again.trip).toEqual(first.trip);
      // The mirrors were told once, and the row of the trip was not touched.
      expect(await kit.tripOutbox(trip.id)).toHaveLength(2);
      expect(await kit.count("audit_log WHERE table_name = 'trips' AND row_id = $1", [String(trip.id)])).toBe(audited);
      // Another reading, or another member, is not the same request: the trip is no longer on the road.
      await kit.refused(await kit.closeFor(company.owner, trip.id, 100_901), 409, "wrong_status");
      await kit.refused(await kit.closeFor(company.admin, trip.id, 100_900), 409, "wrong_status");
      // Nor is a trip its driver closed himself the owner's request sent again.
      const { driver, trip: own } = await onRoad();
      await kit.ok(await kit.closeMine(driver.cookie, 100_900));
      await kit.refused(await kit.closeFor(company.owner, own.id, 100_900), 409, "wrong_status");
      // Once confirmed, the trip is past it.
      await kit.confirmed(company, trip.id);
      await kit.refused(await kit.closeFor(company.owner, trip.id, 100_900), 409, "wrong_status");
    });

    it("409 wrong_status: only a trip that is on the road; 404: a trip that is not there; the same two readings", async () => {
      const idle = await kit.newDriver(company, "Ждёт выезда");
      const waiting = await kit.newTrip(company, idle.id, false);
      await kit.refused(await kit.closeFor(company.owner, waiting.id), 409, "wrong_status");
      const { trip } = await closedTrip();
      await kit.refused(await kit.closeFor(company.admin, trip.id), 409, "wrong_status");
      await kit.confirmed(company, trip.id);
      await kit.refused(await kit.closeFor(company.admin, trip.id), 409, "wrong_status");
      await kit.refused(await kit.closeFor(company.owner, 999_999_999), 404, "not_found");

      const blank = await onRoad({ odometerStartKm: null });
      await kit.refused(await kit.closeFor(company.owner, blank.trip.id, 10), 409, "odometer_start_missing");
      // The owner enters the start as he always could, and then closes.
      await kit.ok(await patchJson(app, `/api/trips/${blank.trip.id}`, { odometerStartKm: 500 }, company.owner));
      await kit.refused(await kit.closeFor(company.owner, blank.trip.id, 499), 409, "odometer_below_start");
      await kit.refused(await postJson(app, `/api/trips/${blank.trip.id}/close`, {}, company.owner), 400, "bad_request");
      await kit.refused(await postJson(app, `/api/trips/${blank.trip.id}/close`, { odometerEndKm: 600, closedBy: 1 }, company.owner), 400, "bad_request");
      await kit.ok(await kit.closeFor(company.owner, blank.trip.id, 600));
    });

    it("the reading at the end is corrected by the admin while the trip waits to be confirmed, and by nobody after", async () => {
      const { trip } = await closedTrip();
      const patch = (cookie: string, body: object) => patchJson(app, `/api/trips/${trip.id}`, body, cookie);

      await kit.refused(await patch(company.owner, { odometerEndKm: 101_700 }), 409, "wrong_status");
      expect((await kit.ok<{ trip: Trip }>(await patch(company.admin, { odometerEndKm: 101_700 }))).trip.odometerEndKm).toBe(101_700);
      // Not below the start, and the start not above it.
      await kit.refused(await patch(company.admin, { odometerEndKm: 99_999 }), 400, "bad_request");
      await kit.refused(await patch(company.admin, { odometerStartKm: 101_701 }), 400, "bad_request");
      // The owner still sets the salary he is about to confirm.
      expect((await kit.ok<{ trip: Trip }>(await patch(company.owner, { salaryMinor: "31000" }))).trip.salaryMinor).toBe("31000");

      await kit.confirmed(company, trip.id);
      await kit.refused(await patch(company.admin, { odometerEndKm: 101_800 }), 409, "wrong_status");
      // A trip on the road has no reading at its end to correct.
      const moving = await onRoad();
      await kit.refused(await patchJson(app, `/api/trips/${moving.trip.id}`, { odometerEndKm: 200_000 }, company.admin), 409, "wrong_status");
      expect((await kit.tripRow(moving.trip.id)).odometer_end_km).toBeNull();
    });

    it("the reading at the start of a closed trip is corrected, not emptied: the trip was closed with both, and keeps both", async () => {
      const { trip } = await closedTrip();
      const patch = (cookie: string, body: object) => patchJson(app, `/api/trips/${trip.id}`, body, cookie);
      const readings = async () => (await app.query<{ start: number | null; end: number | null }>("SELECT odometer_start_km AS start, odometer_end_km AS end FROM trips WHERE id = $1", [trip.id]))[0];

      // Emptied, the distance of the trip would be lost after all: the closing asked for both readings for nothing.
      for (const cookie of [company.owner, company.admin]) await kit.refused(await patch(cookie, { odometerStartKm: null }), 409, "odometer_start_missing");
      // Along with something else: nothing of the request is kept.
      await kit.refused(await patch(company.owner, { odometerStartKm: null, salaryMinor: "31000" }), 409, "odometer_start_missing");
      expect(await readings()).toEqual({ start: 100_000, end: 101_500 });
      expect((await kit.tripRow(trip.id)).salary_minor).toBe("30000");
      // Corrected it still is, by the owner too.
      expect((await kit.ok<{ trip: Trip }>(await patch(company.owner, { odometerStartKm: 100_200 }))).trip.odometerStartKm).toBe(100_200);
      expect(await readings()).toEqual({ start: 100_200, end: 101_500 });
      // A trip on the road may still have its start emptied: it is not closed until the start is back.
      const moving = await onRoad();
      await kit.ok(await patchJson(app, `/api/trips/${moving.trip.id}`, { odometerStartKm: null }, company.owner));
      await kit.refused(await kit.closeMine(moving.driver.cookie), 409, "odometer_start_missing");
    });
  });

  describe("what the owner sees before he confirms", () => {
    it("the expenses that still wait for a proof, the advances the driver has not confirmed, his wallet, and the salary", async () => {
      const { driver, trip } = await onRoad({ salaryMinor: "27500" });
      const [diesel, food] = [await categoryIdOf("Дизель"), await categoryIdOf("Питание")];
      await kit.issued(company, driver, { currency: "UZS", amountMinor: "1280000000" });
      const waiting = await kit.issue(company, driver.id, { currency: "USD", amountMinor: "20000" });
      const fuel = await kit.spend(driver, diesel, { currency: "UZS", amountMinor: "640000000", litersMilli: "300000", odometerKm: 100_400 });
      await kit.spend(driver, food, { amountMinor: "900" });
      await kit.ok(await kit.closeMine(driver.cookie));

      const page = await kit.page(company, trip.id);

      expect(page.trip).toMatchObject({ status: "closed_by_driver", salaryMinor: "27500" });
      expect(page.closing.waitingProof.count).toBe(1);
      expect(page.closing.waitingProof.expenses).toMatchObject([{ id: fuel.id, proofStatus: "waiting", amountMinor: "640000000", currency: "UZS", usdMinor: "50000" }]);
      expect(page.closing.pendingAdvances).toEqual([{ id: waiting.id, documentId: waiting.documentId, docDate: TODAY, currency: "USD", amountMinor: "20000", usdMinor: "20000", issuedBy: "Владелец" }]);
      // 12 800 000.00 - 6 400 000.00 soums and minus 9.00 dollars: 500.00 - 9.00 at today's rate.
      expect(page.closing.wallet).toMatchObject({
        balances: [
          { currency: "USD", amountMinor: "-900", negative: true },
          { currency: "UZS", amountMinor: "640000000", todayUsdMinor: "50000", negative: false },
        ],
        pending: [{ currency: "USD", amountMinor: "20000" }],
        netUsdMinor: "49100",
        overdrawn: false,
      });
      expect(page.closing).toMatchObject({ closedBy: driver.name, confirmedBy: null, salaryMinor: "27500", salaryDocumentId: null });
      // The admin reads the same page.
      expect((await kit.page(company, trip.id, company.admin)).closing).toEqual(page.closing);

      // Neither stops the confirmation: a proof is collected afterwards, and an advance that waits is not in the wallet yet.
      const { answer } = await kit.confirmed(company, trip.id);
      expect(answer.trip.status).toBe("confirmed");
      const after = await kit.page(company, trip.id);
      expect(after.closing.waitingProof.count).toBe(1);
      expect(after.closing.pendingAdvances.map((advance) => advance.id)).toEqual([waiting.id]);
      expect(after.closing).toMatchObject({ confirmedBy: "Владелец", salaryDocumentId: answer.salaryDocumentId });
      // The driver confirms the advance after the trip is confirmed: the money is his, whatever became of the trip.
      await kit.ok(await kit.confirm(driver.cookie, waiting.id), 201);
      expect((await kit.page(company, trip.id)).closing.pendingAdvances).toEqual([]);
      expect((await kit.totals(company.id, "driver_wallet", driver.id)).USD).toEqual(["19100", "19100"]);
    });

    it("a trip that is still on the road shows the same block: nothing waits, and the salary it is set to", async () => {
      const { trip } = await onRoad({ salaryMinor: "12345" });
      expect((await kit.page(company, trip.id)).closing).toEqual({
        closedBy: null,
        confirmedBy: null,
        waitingProof: { count: 0, expenses: [] },
        pendingAdvances: [],
        wallet: { balances: [], pending: [], netUsdMinor: "0", carryingUsdMinor: "0", pendingUsdMinor: "0", overdrawn: false },
        salaryMinor: "12345",
        salaryDocumentId: null,
      });
    });
  });

  describe("the owner confirms", () => {
    it("the trip is confirmed by him, the salary is accrued on the business day, and the trip points at the accrual", async () => {
      const { driver, trip } = await closedTrip({ salaryMinor: "30000" });

      const { body, answer } = await kit.confirmed(company, trip.id);

      expect(answer).toMatchObject({ salaryDocumentId: body.salaryDocumentId, revaluationDocumentId: null, trip: { status: "confirmed", salaryMinor: "30000", confirmedAt: NOON.toISOString() } });
      expect(answer.trip.totals).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "0", salaryUsdMinor: "30000", fxUsdMinor: "0", profitUsdMinor: "-30000" });
      expect(await kit.tripRow(trip.id)).toEqual({ status: "confirmed", salary_minor: "30000", salary_document_id: body.salaryDocumentId, salary_kind: "salary_accrual", odometer_end_km: 101_500, closed: true, closed_by: driver.userId, confirmed: true, confirmed_by: company.ownerUserId });
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([body.salaryDocumentId]);
      // The mirrors are told of the accrual as of any document.
      expect(await app.query("SELECT channel, event FROM outbox_messages WHERE document_id = $1 ORDER BY channel", [body.salaryDocumentId])).toEqual([
        { channel: "sheets", event: "created" },
        { channel: "telegram", event: "created" },
      ]);
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("the admin confirms as well; a trip that is not closed yet is not confirmed (409 wrong_status), nor one that is not there (404)", async () => {
      const { trip } = await closedTrip();
      expect((await kit.ok<Confirmed>(await kit.confirmTripAs(company.admin, trip.id))).trip.status).toBe("confirmed");
      expect((await kit.tripRow(trip.id)).confirmed_by).toBe(company.adminUserId);

      const moving = await onRoad();
      await kit.refused(await kit.confirmTripAs(company.owner, moving.trip.id), 409, "wrong_status");
      const idle = await kit.newDriver(company, "Не выехал");
      const waiting = await kit.newTrip(company, idle.id, false);
      await kit.refused(await kit.confirmTripAs(company.owner, waiting.id), 409, "wrong_status");
      await kit.refused(await kit.confirmTripAs(company.owner, 999_999_999), 404, "not_found");
      expect(await kit.tripDocuments(moving.trip.id, "salary_accrual")).toEqual([]);
      expect((await kit.tripRow(moving.trip.id)).status).toBe("in_transit");
    });

    it("with a salary of nothing: no document is written, the pointer stays empty, and the trip is confirmed all the same", async () => {
      const { driver, trip } = await closedTrip({ salaryMinor: "0" });
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      const { answer } = await kit.confirmed(company, trip.id);

      expect(answer).toMatchObject({ salaryDocumentId: null, revaluationDocumentId: null, trip: { status: "confirmed", salaryMinor: "0" } });
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "confirmed", salary_minor: "0", salary_document_id: null, salary_kind: null, confirmed: true });
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "0", paidUsdMinor: "0", payableUsdMinor: "0" });
      expect((await kit.myTrips(driver.cookie))[0]).toMatchObject({ status: "confirmed", salaryMinor: "0" });
    });

    it("the salary he gives as he confirms replaces the one of the trip: up, down, and to nothing", async () => {
      const raised = await closedTrip({ salaryMinor: "30000" });
      const up = await kit.confirmed(company, raised.trip.id, { salaryMinor: "45050" });
      expect(up.answer.trip).toMatchObject({ salaryMinor: "45050", totals: { salaryUsdMinor: "45050" } });
      expect((await kit.linesOf(up.body.salaryDocumentId)).map((line) => [line.account, line.usd])).toEqual([
        ["expense", "45050"],
        ["driver_payable", "-45050"],
      ]);
      expect(await kit.salaryOf(company, raised.driver.id)).toMatchObject({ accruedUsdMinor: "45050", payableUsdMinor: "45050" });

      const lowered = await closedTrip({ salaryMinor: "30000" });
      expect((await kit.confirmed(company, lowered.trip.id, { salaryMinor: "1" })).answer.trip).toMatchObject({ salaryMinor: "1", totals: { salaryUsdMinor: "1" } });

      const none = await closedTrip({ salaryMinor: "30000" });
      const zero = await kit.confirmed(company, none.trip.id, { salaryMinor: "0" });
      expect(zero.answer).toMatchObject({ salaryDocumentId: null, trip: { salaryMinor: "0", totals: { salaryUsdMinor: "0" } } });
      expect(await kit.tripDocuments(none.trip.id, "salary_accrual")).toEqual([]);

      const given = await closedTrip({ salaryMinor: "0" });
      expect((await kit.confirmed(company, given.trip.id, { salaryMinor: "20000" })).answer.trip).toMatchObject({ salaryMinor: "20000", totals: { salaryUsdMinor: "20000" } });
    });

    it("refuses what is no confirmation: ids that are missing, nil or one and the same, a salary that is no amount, a field nobody asked for", async () => {
      const { trip } = await closedTrip();
      const same = uuid();
      const nil = "00000000-0000-0000-0000-000000000000";
      const bodies: object[] = [
        {},
        { salaryDocumentId: uuid() },
        { revaluationDocumentId: uuid() },
        { salaryDocumentId: same, revaluationDocumentId: same },
        { salaryDocumentId: nil, revaluationDocumentId: uuid() },
        { salaryDocumentId: uuid(), revaluationDocumentId: nil },
        { salaryDocumentId: "not-an-id", revaluationDocumentId: uuid() },
        { ...kit.confirmBody(), salaryMinor: "-1" },
        { ...kit.confirmBody(), salaryMinor: "30.5" },
        { ...kit.confirmBody(), salaryMinor: 30000 },
        { ...kit.confirmBody(), salaryMinor: "10000000001" },
        { ...kit.confirmBody(), docDate: TODAY },
        { ...kit.confirmBody(), driverId: 1 },
      ];
      for (const body of bodies) await kit.refused(await kit.confirmTripAs(company.owner, trip.id, body), 400, "bad_request");
      expect((await kit.tripRow(trip.id)).status).toBe("closed_by_driver");

      // An id that is taken by another document is taken: nothing is confirmed with it.
      const taken = (await kit.issue(company, (await kit.newDriver(company, "Занял номер")).id)).documentId;
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody({ salaryDocumentId: taken })), 409, "id_conflict");
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody({ revaluationDocumentId: taken })), 409, "id_conflict");
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "closed_by_driver", salary_document_id: null });
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([]);
    });

    it("asked twice with the same ids it answers the trip as it stands; with other ids it is 409 already_confirmed; the salary is accrued once", async () => {
      const { driver, trip } = await closedTrip({ salaryMinor: "30000" });
      await kit.issued(company, driver, { currency: "UZS", amountMinor: "1000000000", docDate: "2026-11-20" });

      const { body, answer } = await kit.confirmed(company, trip.id);
      const again = await kit.ok<Confirmed>(await kit.confirmTripAs(company.owner, trip.id, body));
      const byAdmin = await kit.ok<Confirmed>(await kit.confirmTripAs(company.admin, trip.id, body));

      expect(again).toEqual(answer);
      expect(byAdmin).toEqual(answer);
      // Who confirmed is who confirmed first.
      expect((await kit.tripRow(trip.id)).confirmed_by).toBe(company.ownerUserId);
      // Other ids: another request, and the trip is confirmed already. So is the same accrual with another salary asked for.
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody()), 409, "already_confirmed");
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody({ salaryMinor: "99900" })), 409, "already_confirmed");
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody({ revaluationDocumentId: body.revaluationDocumentId })), 409, "already_confirmed");

      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([body.salaryDocumentId]);
      expect(await revaluationsOf(driver.id)).toEqual([body.revaluationDocumentId]);
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      // 10 000 000.00 soums at 12 800: revalued once, to 781.25.
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["1000000000", "78125"] });
    });

    it("asked again with the same ids and another salary it is 409 already_confirmed: the first salary stands and is not passed off as the second", async () => {
      const { driver, trip } = await closedTrip({ salaryMinor: "30000" });
      // The owner confirms with 310.00; the answer is lost on the way back.
      const { body, answer } = await kit.confirmed(company, trip.id, { salaryMinor: "31000" });
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      // He changes the salary on the same card (the same ids) and presses again: told that the trip is confirmed.
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, { ...body, salaryMinor: "35000" }), 409, "already_confirmed");
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, { ...body, salaryMinor: "0" }), 409, "already_confirmed");
      // The salary the trip had before the confirmation changed it is not the one that was confirmed either.
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, { ...body, salaryMinor: "30000" }), 409, "already_confirmed");
      // The very same request, and the one that says no salary of its own, are answered with what stands.
      expect(await kit.ok<Confirmed>(await kit.confirmTripAs(company.owner, trip.id, body))).toEqual(answer);
      expect(await kit.ok<Confirmed>(await kit.confirmTripAs(company.owner, trip.id, { salaryDocumentId: body.salaryDocumentId, revaluationDocumentId: body.revaluationDocumentId }))).toEqual(answer);
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      expect(await kit.tripRow(trip.id)).toMatchObject({ salary_minor: "31000", salary_document_id: body.salaryDocumentId });
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "31000", paidUsdMinor: "0", payableUsdMinor: "31000" });

      // The admin corrects the salary since: the first request is still the first request, by the accrual it wrote.
      const corrected = uuid();
      await kit.ok(await kit.putSalary(company.admin, trip.id, "33000", corrected));
      expect((await kit.ok<Confirmed>(await kit.confirmTripAs(company.owner, trip.id, body))).trip.salaryMinor).toBe("33000");
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, { ...body, salaryMinor: "33000" }), 409, "already_confirmed");
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([corrected]);
    });

    it("a trip confirmed with no salary answers a repeat that asks for none, and refuses one that asks for a salary", async () => {
      const { trip } = await closedTrip({ salaryMinor: "0" });
      const { body, answer } = await kit.confirmed(company, trip.id);

      expect(await kit.ok<Confirmed>(await kit.confirmTripAs(company.owner, trip.id, body))).toEqual(answer);
      expect(await kit.ok<Confirmed>(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody({ salaryMinor: "0" })))).toEqual(answer);
      await kit.refused(await kit.confirmTripAs(company.owner, trip.id, kit.confirmBody({ salaryMinor: "30000" })), 409, "already_confirmed");
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([]);
      expect((await kit.tripRow(trip.id)).salary_minor).toBe("0");
    });

    it("a second accrual of the salary of a trip is refused by the database itself, whatever got past the code: 409 already_confirmed", async () => {
      // An accrual that stands for a trip that is not confirmed: the code never writes one, so it is written past it.
      const { trip } = await closedTrip({ salaryMinor: "30000" });
      const stray = uuid();
      const category = await salaryCategory();
      const driverId = Number((await app.query<{ driver_id: string }>("SELECT driver_id FROM trips WHERE id = $1", [trip.id]))[0]!.driver_id);
      await app.query(
        `WITH doc AS (INSERT INTO documents (id, company_id, kind, doc_date, trip_id, truck_id) VALUES ($1, $2, 'salary_accrual', $3, $4, $5) RETURNING id)
         INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id, trip_id, truck_id, category_id)
         SELECT $2, doc.id, line.account, 'USD', line.amount, 1, line.amount, line.driver_id, $4, line.truck_id, line.category_id
           FROM doc, (VALUES ('expense', 100::bigint, NULL::bigint, $5::bigint, $6::bigint), ('driver_payable', -100::bigint, $7::bigint, NULL::bigint, NULL::bigint)) AS line (account, amount, driver_id, truck_id, category_id)`,
        [stray, company.id, TODAY, trip.id, trip.truckId, category, driverId],
      );

      await kit.refused(await kit.confirmTripAs(company.owner, trip.id), 409, "already_confirmed");

      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "closed_by_driver", salary_document_id: null, confirmed: false });
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([stray]);
    });
  });

  describe("the salary after the confirmation", () => {
    /** A driver with a confirmed trip and 300.00 accrued. */
    const accrued = async (salaryMinor = "30000") => {
      const made = await closedTrip({ salaryMinor });
      const { body } = await kit.confirmed(company, made.trip.id);
      return { ...made, accrualId: body.salaryDocumentId };
    };

    it("is paid from the cash desk in any currency of the company at the rate of its day; the list of the desk shows the payout with the driver's name", async () => {
      const { driver } = await accrued();
      const cashBefore = await kit.totals(company.id, "cash");

      const inDollars = await kit.payout(company, driver.id, { amountMinor: "5000" });
      // 1 250 000.00 soums on the 20th, at 12 500: 100.00.
      const earlier = await kit.payout(company, driver.id, { docDate: "2026-11-20", currency: "UZS", amountMinor: "125000000" });
      // 3 333.00 roubles today, at 95: 35.08 (35.0842...).
      const odd = await kit.payout(company, driver.id, { currency: "RUB", amountMinor: "333300" });

      expect(inDollars.salary.payableUsdMinor).toBe("25000");
      expect(earlier.entry).toMatchObject({ docDate: "2026-11-20", usdMinor: "-10000", currency: "UZS", amountMinor: "125000000" });
      expect(odd.entry.usdMinor).toBe("-3508");
      expect(odd.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "18508", payableUsdMinor: "11492" });
      expect((await kit.linesOf(odd.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd, line.driver])).toEqual([
        ["driver_payable", "USD", "3508", "3508", driver.id],
        ["cash", "RUB", "-333300", "-3508", null],
      ]);
      const cashAfter = await kit.totals(company.id, "cash");
      expect(BigInt(cashAfter.USD![0]) - BigInt(cashBefore.USD?.[0] ?? "0")).toBe(-5000n);
      expect(BigInt(cashAfter.UZS![0]) - BigInt(cashBefore.UZS?.[0] ?? "0")).toBe(-125000000n);
      expect(BigInt(cashAfter.RUB![0]) - BigInt(cashBefore.RUB?.[0] ?? "0")).toBe(-333300n);

      // The cash desk lists a payout as money that went out, with the driver's name.
      const listed = (await kit.ok<{ operations: Array<{ id: string; kind: string; currency: string; amountMinor: string; usdMinor: string; driver: { id: number; name: string } | null; expenseId: string | null }> }>(await get(app, "/api/cash/operations?limit=200", company.owner))).operations;
      expect(listed.find((operation) => operation.id === odd.documentId)).toMatchObject({ kind: "salary_payout", currency: "RUB", amountMinor: "-333300", usdMinor: "-3508", driver: { id: driver.id, name: driver.name }, expenseId: null });
      // An offset and an accrual are no operations of the desk.
      const offset = await kit.offset(company, driver.id, { amountMinor: "100" });
      const again = (await kit.ok<{ operations: Array<{ id: string }> }>(await get(app, "/api/cash/operations?limit=200", company.owner))).operations.map((operation) => operation.id);
      expect(again).not.toContain(offset.documentId);
      // The page of the driver's salary: newest first, and of the same day in the order they were recorded.
      const page = await kit.salaryPage(company, driver.id);
      expect(page.driver).toEqual({ id: driver.id, name: driver.name, isActive: true });
      expect(page.entries.map((entry) => [entry.kind, entry.docDate, entry.usdMinor])).toEqual([
        ["salary_offset", TODAY, "-100"],
        ["salary_payout", TODAY, "-3508"],
        ["salary_payout", TODAY, "-5000"],
        ["salary_accrual", TODAY, "30000"],
        ["salary_payout", "2026-11-20", "-10000"],
      ]);
      expect(page.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "18608", payableUsdMinor: "11392" });
      expect(page).toMatchObject({ today: TODAY, closedThrough: null, nextBefore: null });
      // Page by page.
      const first = await kit.salaryPage(company, driver.id, "?limit=2");
      expect(first.entries).toHaveLength(2);
      const rest = await kit.salaryPage(company, driver.id, `?limit=200&before=${encodeURIComponent(first.nextBefore!)}`);
      expect([...first.entries, ...rest.entries]).toEqual(page.entries);
      expect(rest.nextBefore).toBeNull();
      await kit.refused(await get(app, `/api/drivers/${driver.id}/salary?limit=201`, company.owner), 400, "bad_request");
      await kit.refused(await get(app, `/api/drivers/${driver.id}/salary?before=2026-13-01:5`, company.owner), 400, "bad_request");
    });

    it("is offset with what the driver holds: the wallet goes down by the amount, at the rate of the day, and the movement is in his wallet", async () => {
      const { driver } = await accrued();
      await kit.issued(company, driver, { currency: "UZS", amountMinor: "640000000" });

      const offset = await kit.offset(company, driver.id, { currency: "UZS", amountMinor: "256000000" });

      expect(offset.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "20000", payableUsdMinor: "10000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["384000000", "30000"] });
      const [movement] = await kit.movementsOf(driver.cookie);
      expect(movement).toMatchObject({ documentId: offset.documentId, kind: "salary_offset", currency: "UZS", amountMinor: "-256000000", usdMinor: "-20000", trip: null, expenseId: null, exchangeId: null, createdBy: "Владелец" });
      // Nothing left the cash desk.
      expect((await kit.linesOf(offset.documentId)).map((line) => line.account)).toEqual(["driver_payable", "driver_wallet"]);
      // More than he holds: the wallet goes below zero, as it may.
      const deep = await kit.offset(company, driver.id, { currency: "USD", amountMinor: "2500" });
      expect(deep.salary.payableUsdMinor).toBe("7500");
      expect((await kit.totals(company.id, "driver_wallet", driver.id)).USD).toEqual(["-2500", "-2500"]);
    });

    it("may be paid above what is owed: the balance goes below zero, the driver owes the company, and the next accrual takes it off", async () => {
      const { driver } = await accrued("30000");

      const paid = await kit.payout(company, driver.id, { amountMinor: "45000" });

      expect(paid.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "45000", payableUsdMinor: "-15000" });
      expect(await kit.totals(company.id, "driver_payable", driver.id)).toEqual({ USD: ["15000", "15000"] });
      const listed = (await kit.salaries(company)).drivers.find((item) => item.driver.id === driver.id)!;
      expect(listed.salary).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "45000", payableUsdMinor: "-15000" });
      expect((await kit.mySalary(driver.cookie)).salary.payableUsdMinor).toBe("-15000");
      // The next trip accrues 200.00: 50.00 are left to pay.
      const next = await kit.tripOnRoad(company, driver, { salaryMinor: "20000" });
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.confirmed(company, next.id);
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "50000", paidUsdMinor: "45000", payableUsdMinor: "5000" });
      // A driver nothing was ever accrued to may be paid as well: an advance on a salary.
      const fresh = await kit.newDriver(company, "Ещё не ездил");
      expect((await kit.payout(company, fresh.id, { amountMinor: "100" })).salary).toEqual({ accruedUsdMinor: "0", paidUsdMinor: "100", payableUsdMinor: "-100" });
    });

    it("sent twice is recorded once; the same id with another content, or for another driver, is refused and changes nothing", async () => {
      const { driver } = await accrued();
      const other = await kit.newDriver(company, "Другой получатель");
      for (const [post, kind] of [
        [kit.postPayout, "salary_payout"],
        [kit.postOffset, "salary_offset"],
      ] as const) {
        const body = kit.payBody({ currency: "UZS", amountMinor: "128000000" });
        const first = await kit.ok<Paid>(await post(company.owner, driver.id, body), 201);
        const second = await kit.ok<Paid>(await post(company.admin, driver.id, body), 200);
        expect(second.entry).toEqual(first.entry);
        expect(second.entry.kind).toBe(kind);
        await kit.refused(await post(company.owner, driver.id, { ...body, amountMinor: "128000001" }), 409, "id_conflict");
        await kit.refused(await post(company.owner, driver.id, { ...body, currency: "RUB" }), 409, "id_conflict");
        await kit.refused(await post(company.owner, driver.id, { ...body, docDate: "2026-11-25" }), 409, "id_conflict");
        await kit.refused(await post(company.owner, other.id, body), 409, "id_conflict");
        expect(await kit.count("documents WHERE id = $1", [body.documentId])).toBe(1);
      }
      // A payout is not an offset, though the two bodies look alike.
      const body = kit.payBody();
      await kit.ok(await kit.postPayout(company.owner, driver.id, body), 201);
      await kit.refused(await kit.postOffset(company.owner, driver.id, body), 409, "id_conflict");
      // 100.00 + 100.00 + 100.00 paid of 300.00, each once.
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "30000", payableUsdMinor: "0" });
      expect(await kit.salaryOf(company, other.id)).toEqual({ accruedUsdMinor: "0", paidUsdMinor: "0", payableUsdMinor: "0" });
    });

    it("refuses what is no payment: a driver that is not there, a currency that is switched off or unknown, a day that is not, ahead, or closed, an amount of nothing", async () => {
      const { driver } = await accrued();
      for (const post of [kit.postPayout, kit.postOffset]) {
        await kit.refused(await post(company.owner, 999_999_999, kit.payBody()), 404, "not_found");
        await kit.refused(await post(company.owner, driver.id, kit.payBody({ currency: "XXX" })), 400, "bad_request");
        // A currency the company works with, but which has no rate.
        await kit.refused(await post(company.owner, driver.id, kit.payBody({ currency: "KZT" })), 409, "no_rate");
        await kit.refused(await post(company.owner, driver.id, kit.payBody({ docDate: "2026-11-27" })), 409, "future_date");
        await kit.refused(await post(company.owner, driver.id, kit.payBody({ docDate: "2026-02-30" })), 400, "bad_request");
        // A rouble before the first rate of the rouble.
        await kit.refused(await post(company.owner, driver.id, kit.payBody({ docDate: "2026-09-30", currency: "RUB" })), 409, "no_rate");
        // Half a soum tiyin is worth nothing in cents.
        await kit.refused(await post(company.owner, driver.id, kit.payBody({ currency: "UZS", amountMinor: "1" })), 400, "bad_request");
        for (const body of [{}, { ...kit.payBody(), amountMinor: "0" }, { ...kit.payBody(), amountMinor: "-5" }, { ...kit.payBody(), amountMinor: 100 }, { ...kit.payBody(), documentId: "00000000-0000-0000-0000-000000000000" }, { ...kit.payBody(), driverId: 1 }, { ...kit.payBody(), tripId: 1 }]) {
          await kit.refused(await post(company.owner, driver.id, body), 400, "bad_request");
        }
      }
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" });
      // A card that is switched off is still paid: a driver who has left gets what he is owed.
      await kit.ok(await patchJson(app, `/api/drivers/${driver.id}`, { isActive: false }, company.admin));
      expect((await kit.payout(company, driver.id, { amountMinor: "30000" })).salary.payableUsdMinor).toBe("0");
      expect((await kit.salaries(company)).drivers.find((item) => item.driver.id === driver.id)).toMatchObject({ driver: { isActive: false }, salary: { payableUsdMinor: "0" } });
    });

    it("a payout is cancelled from the list of the cash desk, an offset by its own route; cancelled twice is 409 already_hidden", async () => {
      const { driver } = await accrued();
      await kit.issued(company, driver, { currency: "USD", amountMinor: "20000" });
      const paid = await kit.payout(company, driver.id, { amountMinor: "12000" });
      const offset = await kit.offset(company, driver.id, { amountMinor: "8000" });
      expect(offset.salary.payableUsdMinor).toBe("10000");
      const cash = BigInt((await kit.totals(company.id, "cash")).USD![0]);

      // The payout: money back in the desk, and owed again.
      const cancelled = await kit.ok<{ operation: { id: string; kind: string; hiddenAt: string | null; driver: { name: string } | null } }>(await postJson(app, `/api/cash/documents/${paid.documentId}/cancel`, undefined, company.owner));
      expect(cancelled.operation).toMatchObject({ id: paid.documentId, kind: "salary_payout", driver: { name: driver.name } });
      expect(cancelled.operation.hiddenAt).not.toBeNull();
      expect(BigInt((await kit.totals(company.id, "cash")).USD![0]) - cash).toBe(12000n);
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "30000", paidUsdMinor: "8000", payableUsdMinor: "22000" });
      await kit.refused(await postJson(app, `/api/cash/documents/${paid.documentId}/cancel`, undefined, company.owner), 409, "already_hidden");
      // It is no offset: the route of the offsets does not find it.
      await kit.refused(await kit.cancelOffset(company.owner, driver.id, paid.documentId), 404, "not_found");

      // The offset: the money is back in the wallet.
      expect(await kit.ok<{ salary: unknown }>(await kit.cancelOffset(company.admin, driver.id, offset.documentId))).toEqual({ salary: { accruedUsdMinor: "30000", paidUsdMinor: "0", payableUsdMinor: "30000" } });
      expect((await kit.totals(company.id, "driver_wallet", driver.id)).USD).toEqual(["20000", "20000"]);
      await kit.refused(await kit.cancelOffset(company.owner, driver.id, offset.documentId), 409, "already_hidden");
      // Neither is in the entries any more, nor among the movements of the wallet; the accrual is.
      expect((await kit.salaryPage(company, driver.id)).entries.map((entry) => entry.kind)).toEqual(["salary_accrual"]);
      expect((await kit.movementsOf(driver.cookie)).map((movement) => movement.kind)).toEqual(["advance_confirm"]);
      // An offset of another driver, an accrual, a document that is not there: no offset of this driver at all.
      const other = await accrued();
      const theirs = await kit.offset(company, other.driver.id, { amountMinor: "100" });
      await kit.refused(await kit.cancelOffset(company.owner, driver.id, theirs.documentId), 404, "not_found");
      await kit.refused(await kit.cancelOffset(company.owner, other.driver.id, other.accrualId), 404, "not_found");
      await kit.refused(await kit.cancelOffset(company.owner, driver.id, uuid()), 404, "not_found");
      await kit.refused(await kit.cancelOffset(company.owner, 999_999_999, theirs.documentId), 404, "not_found");
      await kit.refused(await kit.cancelOffset(company.owner, driver.id, "not-an-id"), 400, "bad_request");
      // The accrual is not cancelled from the list of the cash desk either: it is no operation of it.
      await kit.refused(await postJson(app, `/api/cash/documents/${other.accrualId}/cancel`, undefined, company.admin), 404, "not_found");
      expect(await kit.salaryOf(company, other.driver.id)).toMatchObject({ accruedUsdMinor: "30000", paidUsdMinor: "100" });
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("the list of the salaries: every driver in use, with what is accrued, paid and left; the total is what is left for all", async () => {
      const firm = await kit.newCompany("Salaries");
      const [owed, settled, indebted] = [await kit.newDriver(firm, "Анвар"), await kit.newDriver(firm, "Бахтиёр"), await kit.newDriver(firm, "Вали")];
      const idle = await kit.newDriver(firm, "Гайрат");
      for (const [driver, salaryMinor, paidMinor] of [
        [owed, "30000", "10000"],
        [settled, "25000", "25000"],
        [indebted, "20000", "26000"],
      ] as const) {
        const trip = await kit.tripOnRoad(firm, driver, { salaryMinor });
        await kit.ok(await kit.closeMine(driver.cookie));
        await kit.confirmed(firm, trip.id);
        await kit.payout(firm, driver.id, { amountMinor: paidMinor });
      }

      const list = await kit.salaries(firm);

      expect(list.drivers).toEqual([
        { driver: { id: owed.id, name: "Анвар", isActive: true }, salary: { accruedUsdMinor: "30000", paidUsdMinor: "10000", payableUsdMinor: "20000" } },
        { driver: { id: settled.id, name: "Бахтиёр", isActive: true }, salary: { accruedUsdMinor: "25000", paidUsdMinor: "25000", payableUsdMinor: "0" } },
        { driver: { id: indebted.id, name: "Вали", isActive: true }, salary: { accruedUsdMinor: "20000", paidUsdMinor: "26000", payableUsdMinor: "-6000" } },
        { driver: { id: idle.id, name: "Гайрат", isActive: true }, salary: { accruedUsdMinor: "0", paidUsdMinor: "0", payableUsdMinor: "0" } },
      ]);
      // 200.00 - 60.00.
      expect(list.totals).toEqual({ payableUsdMinor: "14000" });
      expect(list).toMatchObject({ today: TODAY, closedThrough: null });
      expect(await kit.salaries(firm, firm.admin)).toEqual(list);
      // A card that is switched off stays in the list while it has a salary to show, and leaves it otherwise.
      await kit.ok(await patchJson(app, `/api/drivers/${idle.id}`, { isActive: false }, firm.admin));
      await kit.ok(await patchJson(app, `/api/drivers/${owed.id}`, { isActive: false }, firm.admin));
      expect((await kit.salaries(firm)).drivers.map((item) => [item.driver.name, item.driver.isActive])).toEqual([
        ["Бахтиёр", true],
        ["Вали", true],
        ["Анвар", false],
      ]);
    });

    it("of a confirmed trip is corrected by the admin: up, down, to nothing and back; the payable follows, and the owner may not", async () => {
      const { driver, trip, accrualId } = await accrued("30000");
      await kit.payout(company, driver.id, { amountMinor: "25000" });
      const salaryOf = async () => (await kit.salaryOf(company, driver.id)).payableUsdMinor;
      const put = async (salaryMinor: string, documentId: string = uuid()) => ({ documentId, trip: (await kit.ok<{ trip: Trip }>(await kit.putSalary(company.admin, trip.id, salaryMinor, documentId))).trip });

      // The owner confirms and pays; correcting what is accrued is the admin's.
      await kit.refused(await kit.putSalary(company.owner, trip.id, "40000"), 403, "forbidden");

      // Up to 400.00: the accrual is replaced through the journal, and the trip points at the new document.
      const up = await put("40000");
      expect(up.trip).toMatchObject({ status: "confirmed", salaryMinor: "40000", totals: { salaryUsdMinor: "40000", profitUsdMinor: "-40000" } });
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "confirmed", salary_minor: "40000", salary_document_id: up.documentId, salary_kind: "salary_accrual" });
      expect(await kit.documentOf(accrualId)).toMatchObject({ hidden: true, replaced_by: up.documentId });
      expect(await kit.documentOf(up.documentId)).toMatchObject({ kind: "salary_accrual", doc_date: TODAY, trip_id: trip.id, truck_id: trip.truckId, hidden: false, created_by: company.adminUserId });
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([up.documentId]);
      expect(await salaryOf()).toBe("15000");
      // The same correction again writes nothing; the same id with another salary is refused.
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);
      expect((await put("40000", up.documentId)).trip.salaryMinor).toBe("40000");
      expect((await put("40000")).trip.salaryMinor).toBe("40000");
      await kit.refused(await kit.putSalary(company.admin, trip.id, "41000", up.documentId), 409, "id_conflict");
      await kit.refused(await kit.putSalary(company.admin, trip.id, "41000", accrualId), 409, "id_conflict");
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);

      // Down to 200.00, below the 250.00 that were paid: the driver owes 50.00.
      const down = await put("20000");
      expect(await salaryOf()).toBe("-5000");
      expect(await kit.salaryOf(company, driver.id)).toEqual({ accruedUsdMinor: "20000", paidUsdMinor: "25000", payableUsdMinor: "-5000" });

      // To nothing: the accrual is reversed and the pointer emptied; the trip stays confirmed.
      const none = await put("0");
      expect(none.trip).toMatchObject({ status: "confirmed", salaryMinor: "0", totals: { salaryUsdMinor: "0", profitUsdMinor: "0" } });
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "confirmed", salary_minor: "0", salary_document_id: null, salary_kind: null, confirmed: true });
      expect(await kit.documentOf(down.documentId)).toMatchObject({ hidden: true, replaced_by: null });
      expect(await kit.documentOf(none.documentId)).toBeUndefined();
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([]);
      expect(await salaryOf()).toBe("-25000");
      expect((await put("0")).trip.salaryMinor).toBe("0");

      // And back from nothing: a new accrual, today.
      const back = await put("31000");
      expect(back.trip).toMatchObject({ salaryMinor: "31000", totals: { salaryUsdMinor: "31000" } });
      expect(await kit.tripRow(trip.id)).toMatchObject({ salary_minor: "31000", salary_document_id: back.documentId });
      expect(await kit.documentOf(back.documentId)).toMatchObject({ kind: "salary_accrual", doc_date: TODAY, hidden: false, replaced_by: null });
      expect(await salaryOf()).toBe("6000");
      // An id that is taken is not given to the new accrual.
      await kit.refused(await kit.putSalary(company.admin, trip.id, "32000", down.documentId), 409, "id_conflict");

      // The driver reads the salary of his trip as it stands, and every entry that stands.
      expect((await kit.myTrips(driver.cookie))[0]).toMatchObject({ id: trip.id, salaryMinor: "31000" });
      expect((await kit.mySalary(driver.cookie)).entries.map((entry) => [entry.kind, entry.usdMinor])).toEqual([
        ["salary_accrual", "31000"],
        ["salary_payout", "-25000"],
      ]);
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("of a trip that is not confirmed is a field of the trip: 409 wrong_status from the correction; a salary that is no amount is 400", async () => {
      const moving = await onRoad();
      await kit.refused(await kit.putSalary(company.admin, moving.trip.id, "40000"), 409, "wrong_status");
      const { trip } = await closedTrip();
      await kit.refused(await kit.putSalary(company.admin, trip.id, "40000"), 409, "wrong_status");
      await kit.refused(await kit.putSalary(company.admin, 999_999_999, "40000"), 404, "not_found");
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([]);
      await kit.confirmed(company, trip.id);
      for (const body of [{}, { salaryMinor: "40000" }, { documentId: uuid() }, { salaryMinor: "-1", documentId: uuid() }, { salaryMinor: 40000, documentId: uuid() }, { salaryMinor: "10000000001", documentId: uuid() }, { salaryMinor: "40000", documentId: uuid(), docDate: TODAY }]) {
        await kit.refused(await putJson(app, `/api/trips/${trip.id}/salary`, body, company.admin), 400, "bad_request");
      }
      expect((await kit.tripRow(trip.id)).salary_minor).toBe("30000");
      // The plain correction of a trip refuses a confirmed one, as it always did: the salary has a route of its own.
      await kit.refused(await patchJson(app, `/api/trips/${trip.id}`, { salaryMinor: "40000" }, company.admin), 409, "wrong_status");
    });
  });

  describe("the revaluation of the wallet at the confirmation", () => {
    it("several currencies: one document, a line for each that differs, and the exchange difference of the company for the rest", async () => {
      const { driver, trip } = await onRoad({ salaryMinor: "0" });
      // Received at the rates of the 20th: 10 000 000.00 soums at 12 500 (800.00), 9 500.00 roubles at 100 (95.00), and 50.00 dollars.
      await kit.issued(company, driver, { docDate: "2026-11-20", currency: "UZS", amountMinor: "1000000000" });
      await kit.issued(company, driver, { docDate: "2026-11-20", currency: "RUB", amountMinor: "950000" });
      await kit.issued(company, driver, { docDate: "2026-11-20", currency: "USD", amountMinor: "5000" });
      await kit.ok(await kit.closeMine(driver.cookie));

      const { body, answer } = await kit.confirmed(company, trip.id);

      // Today a dollar is 12 800 soums and 95 roubles: the soums are worth 781.25 (-18.75), the roubles 100.00 (+5.00).
      expect(answer.revaluationDocumentId).toBe(body.revaluationDocumentId);
      expect(await kit.fullLines(body.revaluationDocumentId)).toEqual([
        { account: "driver_wallet", currency: "RUB", amount: "0", rate: "95.00000000", usd: "500", driver: driver.id, trip: null, truck: null, load: null, category: null },
        { account: "driver_wallet", currency: "UZS", amount: "0", rate: "12800.00000000", usd: "-1875", driver: driver.id, trip: null, truck: null, load: null, category: null },
        { account: "fx_difference", currency: "USD", amount: "1375", rate: "1.00000000", usd: "1375", driver: null, trip: null, truck: null, load: null, category: null },
      ]);
      expect(await kit.documentOf(body.revaluationDocumentId)).toMatchObject({ kind: "revaluation", doc_date: TODAY, trip_id: null, created_by: company.ownerUserId });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["950000", "10000"], USD: ["5000", "5000"], UZS: ["1000000000", "78125"] });
      const wallet = (await kit.driverPage(company, driver.id)).wallet;
      expect(wallet.carryingUsdMinor).toBe(wallet.netUsdMinor);
      // No amount moved: the revaluation is no movement of the wallet.
      expect((await kit.movementsOf(driver.cookie)).map((movement) => movement.kind)).toEqual(["advance_confirm", "advance_confirm", "advance_confirm"]);
      // The trip is not charged with it.
      expect(await kit.tripTotals(company, trip.id)).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "0", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "0" });
    });

    it("a currency he holds nothing of any more but which still carries cents is revalued to nothing", async () => {
      const { driver, trip } = await onRoad({ salaryMinor: "0" });
      // 10 000 000.00 soums received at 12 500 (800.00) and handed back today at 12 800 (781.25): none left, 18.75 still carried.
      await kit.issued(company, driver, { docDate: "2026-11-20", currency: "UZS", amountMinor: "1000000000" });
      await kit.giveBack(company, driver.id, { currency: "UZS", amountMinor: "1000000000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["0", "1875"] });
      await kit.ok(await kit.closeMine(driver.cookie));

      const { body } = await kit.confirmed(company, trip.id);

      expect((await kit.fullLines(body.revaluationDocumentId)).map((line) => [line.account, line.currency, line.amount, line.usd])).toEqual([
        ["driver_wallet", "UZS", "0", "-1875"],
        ["fx_difference", "USD", "1875", "1875"],
      ]);
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ UZS: ["0", "0"] });
      expect((await kit.driverPage(company, driver.id)).wallet).toMatchObject({ balances: [], netUsdMinor: "0", carryingUsdMinor: "0" });
    });

    it("a balance below zero is revalued like any other: what the company owes him in roubles costs more when the rouble does", async () => {
      const driver = await kit.newDriver(company, "Потратил рубли");
      const trip = await kit.newTrip(company, driver.id, false);
      await kit.ok(await postJson(app, `/api/trips/${trip.id}/start`, { startedOn: "2026-11-20", odometerStartKm: 10 }, company.owner));
      // 38 000.00 roubles he did not hold, on the 22nd, at 100: -380.00.
      await kit.spend(driver, await categoryIdOf("Питание"), { docDate: "2026-11-22", currency: "RUB", amountMinor: "3800000" });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["-3800000", "-38000"] });
      await kit.ok(await kit.closeMine(driver.cookie, 20));

      const { body } = await kit.confirmed(company, trip.id, { salaryMinor: "0" });

      // Today a dollar is 95 roubles: he is owed 400.00, 20.00 more.
      expect((await kit.fullLines(body.revaluationDocumentId)).map((line) => [line.account, line.currency, line.amount, line.rate, line.usd])).toEqual([
        ["driver_wallet", "RUB", "0", "95.00000000", "-2000"],
        ["fx_difference", "USD", "2000", "1.00000000", "2000"],
      ]);
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["-3800000", "-40000"] });
      expect((await kit.driverPage(company, driver.id)).wallet).toMatchObject({ netUsdMinor: "-40000", carryingUsdMinor: "-40000", overdrawn: true });
    });

    it("when nothing differs there is no document: a wallet of dollars, one that moved today alone, one that holds nothing", async () => {
      const dollars = await onRoad({ salaryMinor: "0" });
      await kit.issued(company, dollars.driver, { docDate: "2026-11-20", currency: "USD", amountMinor: "70000" });
      const today = await onRoad({ salaryMinor: "0" });
      await kit.issued(company, today.driver, { currency: "UZS", amountMinor: "1280000000" });
      await kit.issued(company, today.driver, { currency: "RUB", amountMinor: "950000" });
      const empty = await onRoad({ salaryMinor: "0" });
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      for (const { driver, trip } of [dollars, today, empty]) {
        await kit.ok(await kit.closeMine(driver.cookie));
        const { answer } = await kit.confirmed(company, trip.id);
        expect(answer.revaluationDocumentId).toBeNull();
        expect(await revaluationsOf(driver.id)).toEqual([]);
      }

      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
    });

    it("a day without a rate of its own goes by the nearest earlier one, as every rate of a day does", async () => {
      // A company whose last rate of the soum is of the 20th: 12 500. Today, the 26th, has none.
      const firm = await kit.newCompany("Old rates", [
        ["UZS", "2026-10-01", "12000"],
        ["UZS", "2026-11-20", "12500"],
      ]);
      const { driver, trip } = await onRoad({ salaryMinor: "0" }, firm);
      // 12 000 000.00 soums received on the 10th, at 12 000: 1 000.00.
      await kit.issued(firm, driver, { docDate: "2026-11-10", currency: "UZS", amountMinor: "1200000000" });
      await kit.ok(await kit.closeMine(driver.cookie));

      const { body } = await kit.confirmed(firm, trip.id);

      // At 12 500 they are worth 960.00.
      expect((await kit.fullLines(body.revaluationDocumentId)).map((line) => [line.account, line.currency, line.amount, line.rate, line.usd])).toEqual([
        ["driver_wallet", "UZS", "0", "12500.00000000", "-4000"],
        ["fx_difference", "USD", "4000", "1.00000000", "4000"],
      ]);
      expect(await kit.documentOf(body.revaluationDocumentId)).toMatchObject({ doc_date: TODAY, value_date: TODAY });
      expect(await kit.totals(firm.id, "driver_wallet", driver.id)).toEqual({ UZS: ["1200000000", "96000"] });
    });

    it("a second trip of the driver confirmed later revalues from where the first left the wallet, and a revaluation is never cancelled", async () => {
      const firm = await kit.newCompany("Twice", [["UZS", "2026-11-20", "12500"]]);
      const next = "2026-11-27";
      try {
        const { driver, trip } = await onRoad({ salaryMinor: "0" }, firm);
        await kit.issued(firm, driver, { docDate: "2026-11-20", currency: "UZS", amountMinor: "1000000000" });
        await kit.rate(firm.id, "UZS", TODAY, "12800");
        await kit.ok(await kit.closeMine(driver.cookie));
        const first = await kit.confirmed(firm, trip.id);
        expect(await kit.totals(firm.id, "driver_wallet", driver.id)).toEqual({ UZS: ["1000000000", "78125"] });

        // The next day a dollar is 13 000 soums: 769.23.
        const second = await kit.tripOnRoad(firm, driver, { salaryMinor: "0" });
        app.setNow(noonOf(next));
        await kit.rate(firm.id, "UZS", next, "13000");
        await kit.ok(await kit.closeMine(driver.cookie));
        const again = await kit.confirmed(firm, second.id);

        expect((await kit.fullLines(again.body.revaluationDocumentId)).map((line) => [line.account, line.usd])).toEqual([
          ["driver_wallet", "-1202"],
          ["fx_difference", "1202"],
        ]);
        expect(await kit.totals(firm.id, "driver_wallet", driver.id)).toEqual({ UZS: ["1000000000", "76923"] });
        expect(await revaluationsOf(driver.id)).toEqual([first.body.revaluationDocumentId, again.body.revaluationDocumentId]);
        // Neither the cash desk nor anything else cancels a revaluation: it is no operation of the desk.
        await kit.refused(await postJson(app, `/api/cash/documents/${again.body.revaluationDocumentId}/cancel`, undefined, firm.admin), 404, "not_found");
      } finally {
        app.setNow(NOON);
      }
    });
  });

  describe("a closed period", () => {
    it("the confirmation on a day after it works, and a correction of an older entry of the trip lands on today with the day of the rates it had", async () => {
      const firm = await kit.newCompany("Closed month");
      const driver = await kit.newDriver(firm, "Через закрытие");
      const trip = await kit.newTrip(firm, driver.id, false);
      await kit.ok(await postJson(app, `/api/trips/${trip.id}/start`, { startedOn: "2026-11-20", odometerStartKm: 1000 }, firm.owner));
      await kit.ok(await patchJson(app, `/api/trips/${trip.id}`, { salaryMinor: "30000" }, firm.owner));
      const food = await categoryIdOf("Питание", firm);
      // On the 20th, at 12 500: a load of 12 500 000.00 soums (1 000.00) and food for 1 250 000.00 soums (100.00) he did not hold.
      const loadId = await kit.newLoad(firm, trip.id, { loadDate: "2026-11-20", currency: "UZS", amountMinor: "1250000000" });
      const spent = await kit.spend(driver, food, { docDate: "2026-11-20", currency: "UZS", amountMinor: "125000000" });
      // The books are closed through the 22nd.
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [firm.id]);
      const inClosedPeriod = () => kit.count("documents WHERE company_id = $1 AND doc_date <= '2026-11-22'", [firm.id]);
      const before = await inClosedPeriod();

      await kit.ok(await kit.closeMine(driver.cookie, 2000));
      const { body, answer } = await kit.confirmed(firm, trip.id);

      // The accrual and the revaluation are of today: -1 250 000.00 soums are -97.66 at 12 800, carried at -100.00.
      expect(await kit.documentOf(body.salaryDocumentId)).toMatchObject({ kind: "salary_accrual", doc_date: TODAY, value_date: TODAY });
      expect(await kit.documentOf(body.revaluationDocumentId)).toMatchObject({ kind: "revaluation", doc_date: TODAY });
      expect((await kit.linesOf(body.revaluationDocumentId)).map((line) => [line.account, line.usd])).toEqual([
        ["driver_wallet", "234"],
        ["fx_difference", "-234"],
      ]);
      expect(answer.trip.totals).toEqual({ incomeUsdMinor: "100000", expensesUsdMinor: "10000", salaryUsdMinor: "30000", fxUsdMinor: "0", profitUsdMinor: "60000" });

      // The admin corrects the load of the 20th to 25 000 000.00 soums: the new accrual is dated today and valued by
      // the 20th, 2 000.00 at 12 500 (at today's 12 800 it would be 1 953.13).
      const load = (await app.query<{ client_id: number; from_city_id: number; to_city_id: number }>("SELECT client_id::int, from_city_id::int, to_city_id::int FROM loads WHERE id = $1", [loadId]))[0]!;
      const loadBody = { documentId: uuid(), clientId: load.client_id, fromCityId: load.from_city_id, toCityId: load.to_city_id, loadDate: "2026-11-20", currency: "UZS", amountMinor: "2500000000" };
      await kit.refused(await putJson(app, `/api/loads/${loadId}`, loadBody, firm.owner), 409, "wrong_status");
      await kit.refused(await putJson(app, `/api/loads/${loadId}`, { ...loadBody, loadDate: "2026-11-24" }, firm.admin), 409, "period_closed");
      await kit.ok(await putJson(app, `/api/loads/${loadId}`, loadBody, firm.admin));
      expect(await kit.documentOf(loadBody.documentId)).toMatchObject({ kind: "load_accrual", doc_date: TODAY, value_date: "2026-11-20", trip_id: trip.id });
      expect((await kit.linesOf(loadBody.documentId)).map((line) => [line.account, line.amount, line.rate, line.usd])).toEqual([
        ["client_receivable", "2500000000", "12500.00000000", "200000"],
        ["income", "-2500000000", "12500.00000000", "-200000"],
      ]);
      // And the food to 2 500 000.00 soums: 200.00 by the rate of its own day.
      const expenseBody = { id: uuid(), docDate: "2026-11-20", categoryId: food, scope: "trip", tripId: trip.id, currency: "UZS", amountMinor: "250000000" };
      await kit.refused(await putJson(app, `/api/cash/expenses/${spent.id}`, expenseBody, firm.owner), 403, "forbidden");
      await kit.ok(await putJson(app, `/api/cash/expenses/${spent.id}`, expenseBody, firm.admin));
      expect(await kit.documentOf(expenseBody.id)).toMatchObject({ kind: "driver_expense", doc_date: TODAY, value_date: "2026-11-20", trip_id: trip.id });
      // The salary too, by its own route: the accrual is of today, an open day, and keeps it.
      const salary = uuid();
      await kit.ok(await kit.putSalary(firm.admin, trip.id, "35000", salary));
      expect(await kit.documentOf(salary)).toMatchObject({ kind: "salary_accrual", doc_date: TODAY, value_date: TODAY });

      // The profit of the trip follows every one of them: 2 000.00 - 200.00 - 350.00.
      expect(await kit.tripTotals(firm, trip.id)).toEqual({ incomeUsdMinor: "200000", expensesUsdMinor: "20000", salaryUsdMinor: "35000", fxUsdMinor: "0", profitUsdMinor: "145000" });
      // Nothing was dated into the closed period: what lies in it is what lay in it before.
      expect(await inClosedPeriod()).toBe(before);
      expect(await kit.journalSum(firm.id)).toBe("0");
      // A payout dated into the closed period is refused like any document.
      await kit.refused(await kit.postPayout(firm.owner, driver.id, kit.payBody({ docDate: "2026-11-21" })), 409, "period_closed");
    });

    it("a confirmation on a day that is itself closed is refused, and nothing of it is kept", async () => {
      const firm = await kit.newCompany("Closed today");
      const { driver, trip } = await onRoad({}, firm);
      await kit.ok(await kit.closeMine(driver.cookie));
      await app.query("UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [firm.id, TODAY]);

      await kit.refused(await kit.confirmTripAs(firm.owner, trip.id), 409, "period_closed");

      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "closed_by_driver", salary_document_id: null, confirmed: false });
      expect(await kit.tripDocuments(trip.id, "salary_accrual")).toEqual([]);
      // With no salary there is nothing to date, and the trip is confirmed.
      expect((await kit.ok<Confirmed>(await kit.confirmTripAs(firm.owner, trip.id, kit.confirmBody({ salaryMinor: "0" })))).trip.status).toBe("confirmed");
    });
  });
});
