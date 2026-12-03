import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DebtsReport, ExpensesReport, SummaryReport, TripRow, TripRowsReport, TripsReport, TrucksReport } from "../src/reports.js";
import { get, patchJson, postJson, putJson, signInAs } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { expectedDebts, expectedExpenses, expectedSummary, expectedTrips, expectedTrucks, reportsKit } from "./helpers/reports.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import { hasLibreOffice, libreOfficeCsv, readXlsx } from "./helpers/xlsx.js";

/**
 * The five reports of the owner on the books of one story, every figure of which is counted by hand below.
 *
 * THE STORY. A company starts its books on the 1st of October 2026 with money in the desk in two currencies, two
 * drivers with money on hand, and two clients who owe. Two trucks make three trips with loads in three currencies.
 * The drivers get advances, spend in three currencies (fuel among it), exchange money at a rate that is not the
 * reference one. Clients pay: ahead of any load, a part of a debt put by hand on a chosen load, in another currency
 * than the debt, and with a date in the past. There is an expense tied to a truck outside its trips and an expense
 * of the company itself; salaries are accrued, paid and set off; a form is corrected and another one cancelled.
 * October is closed (every balance in a currency is revalued), November goes on, and on the 26th of November two
 * documents of the closed October are corrected.
 *
 * THE RATES, units per dollar. A soum: 12 000 from the 1st of October, 12 500 from the 15th, 12 800 from the 31st,
 * 13 000 from the 20th of November. A rouble: 100, 96, 95 and 92 from the same days. An amount is worth its minor
 * units divided by the rate, in cents, rounded half away from zero.
 *
 * All the figures below are US cents unless a currency is named.
 */

const RATES: ReadonlyArray<readonly [string, string, string]> = [
  ["UZS", "2026-10-01", "12000"],
  ["UZS", "2026-10-15", "12500"],
  ["UZS", "2026-10-31", "12800"],
  ["UZS", "2026-11-20", "13000"],
  ["RUB", "2026-10-01", "100"],
  ["RUB", "2026-10-15", "96"],
  ["RUB", "2026-10-31", "95"],
  ["RUB", "2026-11-20", "92"],
];

const OCTOBER = { from: "2026-10-01", to: "2026-10-31" };
const NOVEMBER = { from: "2026-11-01", to: "2026-11-30" };
const BOTH = { from: "2026-10-01", to: "2026-11-30" };
const USD = (minor: number) => ({ currency: "USD", amountMinor: String(minor), usdMinor: String(minor) });
const money = (currency: string, amountMinor: number, usdMinor: number) => ({ currency, amountMinor: String(amountMinor), usdMinor: String(usdMinor) });

/** A line under a trip as the tests read it: [day, kind, the day of what it corrects, currency, amount, income, expense]. */
const lineOf = (row: TripRow) => [row.date, row.kind, row.correctionOf, row.currency, row.amountMinor, row.incomeUsdMinor, row.expenseUsdMinor];

describe("the reports of the owner on books counted by hand", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;
  let reports: ReturnType<typeof reportsKit>;
  let company: Company;
  let companyName: string;
  let alisher: Driver;
  let bakhtiyor: Driver;
  let truckA: number;
  let truckB: number;
  let trip1: number;
  let trip2: number;
  let trip3: number;
  let asia: number;
  let beta: number;
  let gamma: number;
  const category: Record<string, number> = {};
  /** The reports of October as they stood on the 20th of November, before anything of October was corrected. */
  let before: { trucks: TrucksReport; trips: TripsReport; trip1: TripRowsReport; trip2: TripRowsReport; expenses: ExpensesReport; expensesA: ExpensesReport; files: Record<string, Buffer> };

  const insertId = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);

  /** A trip of a driver on a truck, with its salary, on the road from today. */
  const startTrip = async (truckId: number, driver: Driver, salaryMinor: string): Promise<number> => {
    const created = await kit.ok<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId, driverId: driver.id }, company.owner), 201);
    await kit.ok(await patchJson(app, `/api/trips/${created.trip.id}`, { salaryMinor, odometerStartKm: 100_000 }, company.owner));
    await kit.ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
    return created.trip.id;
  };

  /** A category of the company's own, for the expenses of a trip, with its name in both languages. */
  const newCategory = async (nameRu: string, nameUz: string, parentId?: number): Promise<number> => {
    const body = { nameRu, nameUz, allowDriver: true, allowOwner: true, scopeTrip: true, scopeTruck: false, scopeCompany: false, ...(parentId === undefined ? {} : { parentId }) };
    return (await kit.ok<{ category: { id: number } }>(await postJson(app, "/api/expense-categories", body, company.admin), 201)).category.id;
  };

  let cities: [number, number];
  /** A load of a trip, accrued today. */
  const load = async (tripId: number, clientId: number, currency: string, amountMinor: string, day: string): Promise<string> => {
    const body = { id: uuid(), documentId: uuid(), clientId, fromCityId: cities[0], toCityId: cities[1], loadDate: day, currency, amountMinor };
    await kit.ok(await postJson(app, `/api/trips/${tripId}/loads`, body, company.owner), 201);
    return body.id;
  };

  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
    reports = reportsKit(app);

    // -------------------------------------------------------------------------------------------------------------
    // The 1st of October: the books begin.
    kit.at("2026-10-01");
    company = await kit.newCompany("Отчёты", RATES);
    companyName = (await kit.ok<{ company: { name: string } }>(await get(app, "/api/me", company.owner))).company.name;
    alisher = await kit.newDriver(company, "Алишер");
    bakhtiyor = await kit.newDriver(company, "Бахтиёр");
    truckA = await insertId("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 A 111 AA', 'tent') RETURNING id", [company.id]);
    truckB = await insertId("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, '01 B 222 BB', 'tent') RETURNING id", [company.id]);
    asia = await kit.newClient(company, "Азия Транс");
    beta = await kit.newClient(company, "Бета Логистик");
    gamma = await kit.newClient(company, "Гамма Трейд");
    cities = [
      await insertId("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [company.id]),
      await insertId("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [company.id]),
    ];
    for (const name of ["Дизель", "Питание", "Платные дороги", "Другое", "Страховка", "Связь и офис", "Штрафы", "Двигатель"]) category[name] = await kit.categoryId(company, name);
    // A category of the company's own, which gets a subcategory later, after it was spent on.
    category["Мойка"] = await newCategory("Мойка", "Yuvish");

    // The desk: 10 000.00 dollars, and 60 000 000.00 soums, worth 6 000 000 000 / 12 000 = 500 000.
    await kit.openCash(company, "2026-10-01", "USD", "1000000");
    await kit.openCash(company, "2026-10-01", "UZS", "6000000000");
    // On hand: Alisher 200.00 dollars; Bakhtiyor 30 000.00 roubles, worth 3 000 000 / 100 = 30 000.
    await kit.openWallet(company, alisher.id, { docDate: "2026-10-01", currency: "USD", amountMinor: "20000" });
    await kit.openWallet(company, bakhtiyor.id, { docDate: "2026-10-01", currency: "RUB", amountMinor: "3000000" });
    // Owed: Asia 1 500.00 dollars since the 20th of August; Beta 24 000 000.00 soums (2 400 000 000 / 12 000 = 200 000) since the 25th of September.
    const asiaOpening = await kit.openDebt(company, asia, { docDate: "2026-10-01", loadDate: "2026-08-20", currency: "USD", amountMinor: "150000" });
    await kit.openDebt(company, beta, { docDate: "2026-10-01", loadDate: "2026-09-25", currency: "UZS", amountMinor: "2400000000" });

    // The 2nd: Gamma pays 400.00 dollars ahead of any load.
    kit.at("2026-10-02");
    await kit.pay(company, gamma, { docDate: "2026-10-02", receivedCurrency: "USD", receivedAmountMinor: "40000" });

    // The 5th: trip 1, truck A, Alisher; a load of Asia for 3 000.00 dollars; an advance of 500.00 dollars.
    kit.at("2026-10-05");
    trip1 = await startTrip(truckA, alisher, "30000");
    const load1 = await load(trip1, asia, "USD", "300000", "2026-10-05");
    await kit.issued(company, alisher, { docDate: "2026-10-05", currency: "USD", amountMinor: "50000", tripId: trip1 });

    // The 6th: trip 2, truck B, Bakhtiyor; a load of Beta for 36 000 000.00 soums (3 600 000 000 / 12 000 = 300 000);
    // an advance of 6 000 000.00 soums (600 000 000 / 12 000 = 50 000).
    kit.at("2026-10-06");
    trip2 = await startTrip(truckB, bakhtiyor, "25000");
    await load(trip2, beta, "UZS", "3600000000", "2026-10-06");
    await kit.issued(company, bakhtiyor, { docDate: "2026-10-06", currency: "UZS", amountMinor: "600000000", tripId: trip2 });

    // The 8th: Alisher changes 100.00 dollars for 9 300.00 roubles. At 100 the roubles are worth 9 300: the exchange
    // lost 10 000 - 9 300 = 700, a cost of trip 1. Then diesel for 4 000.00 roubles: 400 000 / 100 = 4 000.
    kit.at("2026-10-08");
    await kit.exchange(alisher, { docDate: "2026-10-08", fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "930000" });
    await kit.spend(alisher, category["Дизель"]!, { docDate: "2026-10-08", currency: "RUB", amountMinor: "400000", litersMilli: "80000", odometerKm: 100_600 });

    // The 9th: Alisher's meal for 30.00 dollars, which he corrects to 35.00 the same day (so 3 500 stands). Bakhtiyor
    // pays 1 200 000.00 soums of road tolls: 120 000 000 / 12 000 = 10 000.
    kit.at("2026-10-09");
    const meal = await kit.spend(alisher, category["Питание"]!, { docDate: "2026-10-09", currency: "USD", amountMinor: "3000" });
    await kit.ok(await kit.putExpense(alisher.cookie, meal.id, kit.expenseEdit(meal, { amountMinor: "3500" })));
    const tolls = await kit.spend(bakhtiyor, category["Платные дороги"]!, { docDate: "2026-10-09", currency: "UZS", amountMinor: "120000000" });

    // The 10th: Bakhtiyor records 500 000.00 soums by mistake and cancels it: nothing is left of it anywhere.
    kit.at("2026-10-10");
    const mistake = await kit.spend(bakhtiyor, category["Другое"]!, { docDate: "2026-10-10", currency: "UZS", amountMinor: "50000000" });
    await kit.ok(await kit.cancelExpense(bakhtiyor.cookie, mistake.id, mistake.documentId));

    // The 12th: Bakhtiyor's diesel for 5 000.00 roubles: 500 000 / 100 = 5 000.
    kit.at("2026-10-12");
    await kit.spend(bakhtiyor, category["Дизель"]!, { docDate: "2026-10-12", currency: "RUB", amountMinor: "500000", litersMilli: "95000", odometerKm: 100_900 });

    // The 15th (a soum is 12 500, a rouble 96). Bakhtiyor changes 2 500 000.00 soums (250 000 000 / 12 500 = 20 000)
    // for 18 240.00 roubles (1 824 000 / 96 = 19 000): the exchange lost 1 000, a cost of trip 2. From the desk: the
    // insurance of truck A, 240.00 dollars, outside any trip; and the office, 1 250 000.00 soums of the company's own
    // (125 000 000 / 12 500 = 10 000).
    kit.at("2026-10-15");
    await kit.exchange(bakhtiyor, { docDate: "2026-10-15", fromCurrency: "UZS", fromAmountMinor: "250000000", toCurrency: "RUB", toAmountMinor: "1824000" });
    const insurance = await kit.cashExpense(company, category["Страховка"]!, { docDate: "2026-10-15", scope: "truck", truckId: truckA, currency: "USD", amountMinor: "24000" });
    await kit.cashExpense(company, category["Связь и офис"]!, { docDate: "2026-10-15", scope: "company", currency: "UZS", amountMinor: "125000000" });

    // The 16th: Alisher has the truck washed for 20.00 dollars (the category has no subcategories yet); the desk pays
    // a fine of trip 2, 50.00 dollars.
    kit.at("2026-10-16");
    await kit.spend(alisher, category["Мойка"]!, { docDate: "2026-10-16", currency: "USD", amountMinor: "2000" });
    await kit.cashExpense(company, category["Штрафы"]!, { docDate: "2026-10-16", scope: "trip", tripId: trip2, currency: "USD", amountMinor: "5000" });

    // The 18th: Asia pays 2 000.00 dollars. By itself the payment closes the oldest first (the opening debt, then a
    // part of the load); the owner puts all of it on the load of trip 1 instead. So the opening debt of 1 500.00
    // stays unpaid, and 3 000.00 - 2 000.00 = 1 000.00 is left of the load.
    kit.at("2026-10-18");
    const asiaPaid = await kit.pay(company, asia, { docDate: "2026-10-18", receivedCurrency: "USD", receivedAmountMinor: "200000" });
    await kit.ok(await putJson(app, `/api/payments/${asiaPaid.id}/allocations`, { allocations: [{ loadId: load1, amountMinor: "200000" }] }, company.owner));
    expect(asiaOpening.id).not.toBe(load1);

    // The 20th: Alisher closes trip 1 and the owner confirms it. His salary, 300.00 dollars, is accrued to the trip.
    // His roubles are revalued: 9 300.00 - 4 000.00 = 5 300.00 roubles, carried at 9 300 - 4 000 = 5 300, are worth
    // 530 000 / 96 = 5 520.83, so 5 521: a gain of 221, the company's exchange difference (-221).
    kit.at("2026-10-20");
    await kit.ok(await kit.closeMine(alisher.cookie, 101_500));
    await kit.confirmed(company, trip1);

    // The 21st: of the salary 200.00 dollars are paid from the desk, and 4 800.00 roubles of his wallet are set off
    // against it (480 000 / 96 = 5 000). Neither is an expense. 50.00 roubles are left in the wallet, carried at 521.
    kit.at("2026-10-21");
    await kit.payout(company, alisher.id, { docDate: "2026-10-21", currency: "USD", amountMinor: "20000" });
    await kit.offset(company, alisher.id, { docDate: "2026-10-21", currency: "RUB", amountMinor: "480000" });

    // -------------------------------------------------------------------------------------------------------------
    // October is closed on the 1st of November, at the rates of the 31st (12 800 and 95). What every balance in a
    // currency is carried at, what it is worth, and the difference:
    //   the desk, soums   6 000 000 000 - 600 000 000 - 125 000 000 = 5 275 000 000; carried 500 000 - 50 000 - 10 000
    //                     = 440 000; worth 5 275 000 000 / 12 800 = 412 109.375, so 412 109: -27 891
    //   Alisher, roubles  50 000 carried 521; worth 50 000 / 95 = 526.3, so 526: +5
    //   Bakhtiyor, soums  600 000 000 - 120 000 000 - 250 000 000 = 230 000 000; carried 50 000 - 10 000 - 20 000
    //                     = 20 000; worth 230 000 000 / 12 800 = 17 968.75, so 17 969: -2 031
    //   Bakhtiyor, roubles 3 000 000 - 500 000 + 1 824 000 = 4 324 000; carried 30 000 - 5 000 + 19 000 = 44 000;
    //                     worth 4 324 000 / 95 = 45 515.8, so 45 516: +1 516
    //   Beta, soums       2 400 000 000 + 3 600 000 000 = 6 000 000 000; carried 500 000; worth 468 750: -31 250
    // The loss is 27 891 - 5 + 2 031 - 1 516 + 31 250 = 59 651. With the gain of the 20th the company's exchange
    // difference of October is 59 651 - 221 = 59 430.
    kit.at("2026-11-01");
    expect((await kit.run(company, "2026-10-31")).outcome.status).toBe("closed");

    // The 3rd of November: Bakhtiyor, still on trip 2, eats for 1 900.00 roubles (190 000 / 95 = 2 000). The category
    // "Мойка" gets a subcategory.
    kit.at("2026-11-03");
    await kit.spend(bakhtiyor, category["Питание"]!, { docDate: "2026-11-03", currency: "RUB", amountMinor: "190000" });
    category["Мойка кабины"] = await newCategory("Мойка кабины", "Kabinani yuvish", category["Мойка"]!);

    // The 5th: his diesel for 640 000.00 soums: 64 000 000 / 12 800 = 5 000.
    kit.at("2026-11-05");
    await kit.spend(bakhtiyor, category["Дизель"]!, { docDate: "2026-11-05", currency: "UZS", amountMinor: "64000000", litersMilli: "60000", odometerKm: 101_200 });

    // The 10th: trip 2 is closed and confirmed; the salary, 250.00 dollars, is accrued in November. His wallet needs
    // no revaluation: 166 000 000 soums carried at 17 969 - 5 000 = 12 969 are worth 12 968.75, and 4 134 000
    // roubles carried at 45 516 - 2 000 = 43 516 are worth 43 515.8.
    kit.at("2026-11-10");
    await kit.ok(await kit.closeMine(bakhtiyor.cookie, 101_500));
    await kit.confirmed(company, trip2);

    // The 12th: trip 3, truck A, Alisher; a load of Asia for 190 000.00 roubles (19 000 000 / 95 = 200 000); an
    // advance of 300.00 dollars. And Beta's payment of the 5th is recorded, with its day: 2 450.00 dollars came for
    // 32 000 000.00 soums of the debt. On the 5th those soums are worth 3 200 000 000 / 12 800 = 250 000: the company
    // lost 250 000 - 245 000 = 5 000 on the exchange. The debt itself needs no revaluation on the 5th (it is carried
    // at the rate of the 31st, which still stands). The payment closes the opening debt and 800 000 000 of the load.
    kit.at("2026-11-12");
    trip3 = await startTrip(truckA, alisher, "28000");
    await load(trip3, asia, "RUB", "19000000", "2026-11-12");
    await kit.issued(company, alisher, { docDate: "2026-11-12", currency: "USD", amountMinor: "30000", tripId: trip3 });
    await kit.pay(company, beta, { docDate: "2026-11-05", receivedCurrency: "USD", receivedAmountMinor: "245000", settledCurrency: "UZS", settledAmountMinor: "3200000000" });

    // The 14th: on trip 3, a wash of the cab for 15.00 dollars (the subcategory) and diesel for 80.00 dollars.
    kit.at("2026-11-14");
    await kit.spend(alisher, category["Мойка кабины"]!, { docDate: "2026-11-14", currency: "USD", amountMinor: "1500" });
    await kit.spend(alisher, category["Дизель"]!, { docDate: "2026-11-14", currency: "USD", amountMinor: "8000", litersMilli: "70000", odometerKm: 100_400 });

    // The 15th, from the desk: the engine of truck B repaired for 450.00 dollars outside any trip; the office, 60.00 dollars.
    kit.at("2026-11-15");
    await kit.cashExpense(company, category["Двигатель"]!, { docDate: "2026-11-15", scope: "truck", truckId: truckB, currency: "USD", amountMinor: "45000" });
    await kit.cashExpense(company, category["Связь и офис"]!, { docDate: "2026-11-15", scope: "company", currency: "USD", amountMinor: "6000" });

    // The 20th (a rouble is 92): Asia pays 92 000.00 roubles of its debt in roubles. First the debt is revalued:
    // 19 000 000 carried at 200 000 are worth 19 000 000 / 92 = 206 521.7, so 206 522: a gain of 6 522 for the
    // company. The payment then takes 9 200 000 / 92 = 100 000 off it.
    kit.at("2026-11-20");
    await kit.pay(company, asia, { docDate: "2026-11-20", receivedCurrency: "RUB", receivedAmountMinor: "9200000" });

    // October as the reports show it today, before anything of it is corrected.
    before = {
      trucks: await reports.trucks(company.owner, OCTOBER),
      trips: await reports.trips(company.owner, OCTOBER),
      trip1: await reports.trip(company.owner, trip1, OCTOBER),
      trip2: await reports.trip(company.owner, trip2, OCTOBER),
      expenses: await reports.expenses(company.owner, OCTOBER),
      expensesA: await reports.expenses(company.owner, OCTOBER, { truckId: truckA }),
      files: {
        trucks: await reports.download(company.owner, "trucks", "from=2026-10-01&to=2026-10-31"),
        trips: await reports.download(company.owner, "trips", "from=2026-10-01&to=2026-10-31"),
        expenses: await reports.download(company.owner, "expenses", "from=2026-10-01&to=2026-10-31"),
      },
    };

    // -------------------------------------------------------------------------------------------------------------
    // The 26th of November: two documents of the closed October are corrected. Each correction is written today: a
    // reversal of the old document and a new one, valued at the rate of the day the operation happened.
    //   The insurance of truck A was 300.00 dollars, not 240.00: November gets -24 000 + 30 000 = 6 000.
    //   Bakhtiyor's tolls of trip 2 were 1 000 000.00 soums, not 1 200 000.00: November gets -10 000 and
    //   100 000 000 / 12 000 = 8 333, that is -1 667; 200 000.00 soums are back in his wallet.
    // And an advance of 100.00 dollars is handed to Bakhtiyor, which he has not confirmed yet.
    kit.at("2026-11-26");
    await kit.ok(await putJson(app, `/api/cash/expenses/${insurance.expenseId}`, { id: uuid(), docDate: "2026-10-15", categoryId: category["Страховка"]!, scope: "truck", truckId: truckA, currency: "USD", amountMinor: "30000" }, company.owner));
    await kit.ok(await putJson(app, `/api/cash/expenses/${tolls.id}`, { id: uuid(), docDate: "2026-10-09", categoryId: category["Платные дороги"]!, scope: "trip", tripId: trip2, currency: "UZS", amountMinor: "100000000" }, company.admin));
    await kit.issue(company, bakhtiyor.id, { docDate: "2026-11-26", currency: "USD", amountMinor: "10000" });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
  });

  // ---------------------------------------------------------------------------------------------------------------

  it("the summary: the desk, the drivers, the debts, the profit of the month and of the one before, the closed month", async () => {
    const expected: SummaryReport = {
      today: "2026-11-26",
      period: { closedThrough: "2026-10-31", next: { day: "2026-11-30", due: false, autoCloseOn: null } },
      cash: {
        balances: [
          // 1 000 000 + 40 000 (Gamma) - 50 000 (advance) - 24 000 (insurance) - 5 000 (fine) + 200 000 (Asia)
          // - 20 000 (salary) + 245 000 (Beta) - 30 000 (advance) - 45 000 (engine) - 6 000 (office)
          // + 24 000 - 30 000 (the insurance corrected) - 10 000 (the advance not confirmed) = 1 289 000
          USD(1_289_000),
          // The roubles of Asia: 9 200 000 / 92 = 100 000.
          money("RUB", 9_200_000, 100_000),
          // Nothing moved in soums after October was closed: 5 275 000 000, carried at what they were worth on the 31st.
          money("UZS", 5_275_000_000, 412_109),
        ],
        // 1 289 000 + 100 000 + 412 109
        usdMinor: "1801109",
      },
      drivers: {
        rows: [
          {
            driver: { id: alisher.id, name: "Алишер" },
            // Dollars: 20 000 + 50 000 - 10 000 (exchanged) - 3 500 - 2 000 = 54 500 at the end of October;
            // + 30 000 - 1 500 - 8 000 = 75 000. Roubles: the 50.00 left, carried at 526 since the 31st.
            balances: [USD(75_000), money("RUB", 50_000, 526)],
            usdMinor: "75526",
            pending: [],
            pendingUsdMinor: "0",
          },
          {
            driver: { id: bakhtiyor.id, name: "Бахтиёр" },
            // Roubles: 4 324 000 - 190 000 = 4 134 000, carried at 45 516 - 2 000 = 43 516. Soums: 230 000 000
            // - 64 000 000 + 120 000 000 - 100 000 000 = 186 000 000, carried at 17 969 - 5 000 + 10 000 - 8 333 = 14 636.
            balances: [money("RUB", 4_134_000, 43_516), money("UZS", 186_000_000, 14_636)],
            usdMinor: "58152",
            pending: [USD(10_000)],
            pendingUsdMinor: "10000",
          },
        ],
        // 75 526 + 58 152
        usdMinor: "133678",
        pendingUsdMinor: "10000",
      },
      debts: {
        rows: [
          // Dollars: 1 500.00 + 3 000.00 - 2 000.00 = 2 500.00. Roubles: 190 000.00 - 92 000.00 = 98 000.00, carried
          // at 200 000 + 6 522 - 100 000 = 106 522.
          { client: { id: asia, name: "Азия Транс" }, balances: [USD(250_000), money("RUB", 9_800_000, 106_522)], usdMinor: "356522" },
          // 6 000 000 000 - 3 200 000 000 = 2 800 000 000 soums, carried at 468 750 - 250 000 = 218 750.
          { client: { id: beta, name: "Бета Логистик" }, balances: [money("UZS", 2_800_000_000, 218_750)], usdMinor: "218750" },
          // Paid ahead.
          { client: { id: gamma, name: "Гамма Трейд" }, balances: [USD(-40_000)], usdMinor: "-40000" },
        ],
        // 250 000 + 106 522 + 218 750
        owedUsdMinor: "575272",
        prepaidUsdMinor: "40000",
        usdMinor: "535272",
      },
      profit: {
        month: {
          ...NOVEMBER,
          // The load of trip 3.
          incomeUsdMinor: "200000",
          // Trips: 9 500 (trip 3: 1 500 + 8 000) + 5 333 (trip 2: 2 000 + 5 000 - 10 000 + 8 333). Salary of trip 2:
          // 25 000. Outside trips: 6 000 (the insurance corrected) + 45 000 (the engine). 14 833 + 25 000 + 51 000
          truckExpensesUsdMinor: "90833",
          companyExpensesUsdMinor: "6000",
          tripFxUsdMinor: "0",
          // Beta's payment lost 5 000; the debt of Asia in roubles gained 6 522.
          companyFxUsdMinor: "-1522",
          // 200 000 - 90 833 - 6 000 - 0 + 1 522
          profitUsdMinor: "104689",
        },
        previous: {
          ...OCTOBER,
          incomeUsdMinor: "600000",
          // Trips: 9 500 (trip 1: 4 000 + 3 500 + 2 000) + 20 000 (trip 2: 10 000 + 5 000 + 5 000). Salary of trip 1:
          // 30 000. The insurance: 24 000. 29 500 + 30 000 + 24 000
          truckExpensesUsdMinor: "83500",
          companyExpensesUsdMinor: "10000",
          // The two exchanges of the drivers: 700 + 1 000.
          tripFxUsdMinor: "1700",
          companyFxUsdMinor: "59430",
          // 600 000 - 83 500 - 10 000 - 1 700 - 59 430
          profitUsdMinor: "445370",
        },
      },
      // 1 801 109 + 133 678 + 10 000 + 535 272. And by the other road: what the books began with (1 000 000 + 500 000
      // + 20 000 + 30 000 + 150 000 + 200 000 = 1 900 000) plus the profit (445 370 + 104 689) plus the salaries not
      // paid yet (50.00 to Alisher, 250.00 to Bakhtiyor: 30 000), which the company still holds.
      totalUsdMinor: "2480059",
    };
    expect(await reports.summary(company.owner)).toEqual(expected);
    expect(1_900_000 + 445_370 + 104_689 + 30_000).toBe(2_480_059);
    // The admin reads the same.
    expect(await reports.summary(company.admin)).toEqual(expected);
  });

  /** The profit of the trucks in October. */
  const TRUCKS_OCTOBER = (): TrucksReport => ({
    ...OCTOBER,
    trucks: [
      {
        truck: { id: truckA, plate: "01 A 111 AA", isActive: true },
        incomeUsdMinor: "300000",
        // Diesel 4 000, the meal 3 500, the wash 2 000.
        tripExpensesUsdMinor: "9500",
        salaryUsdMinor: "30000",
        fxUsdMinor: "700",
        // The insurance.
        truckExpensesUsdMinor: "24000",
        // 300 000 - 9 500 - 30 000 - 700 - 24 000
        profitUsdMinor: "235800",
      },
      {
        truck: { id: truckB, plate: "01 B 222 BB", isActive: true },
        incomeUsdMinor: "300000",
        // The tolls 10 000, diesel 5 000, the fine 5 000. The mistake of the 10th was cancelled.
        tripExpensesUsdMinor: "20000",
        // The trip was confirmed in November.
        salaryUsdMinor: "0",
        fxUsdMinor: "1000",
        truckExpensesUsdMinor: "0",
        // 300 000 - 20 000 - 1 000
        profitUsdMinor: "279000",
      },
    ],
    totals: { incomeUsdMinor: "600000", tripExpensesUsdMinor: "29500", salaryUsdMinor: "30000", fxUsdMinor: "1700", truckExpensesUsdMinor: "24000", profitUsdMinor: "514800" },
    // The office; the revaluations of the month-end less the gain of the 20th.
    company: { expensesUsdMinor: "10000", fxUsdMinor: "59430" },
    // 514 800 - 10 000 - 59 430: the profit of October in the summary.
    profitUsdMinor: "445370",
  });

  it("the profit of the trucks: income, the expenses of trips, salaries, exchange differences and the expenses outside trips, with the company's own block apart", async () => {
    expect(await reports.trucks(company.owner, OCTOBER)).toEqual(TRUCKS_OCTOBER());
    const november: TrucksReport = {
      ...NOVEMBER,
      trucks: [
        {
          truck: { id: truckA, plate: "01 A 111 AA", isActive: true },
          incomeUsdMinor: "200000",
          // Trip 3: the wash 1 500, diesel 8 000.
          tripExpensesUsdMinor: "9500",
          salaryUsdMinor: "0",
          fxUsdMinor: "0",
          // The insurance of October corrected today: -24 000 + 30 000.
          truckExpensesUsdMinor: "6000",
          // 200 000 - 9 500 - 6 000
          profitUsdMinor: "184500",
        },
        {
          truck: { id: truckB, plate: "01 B 222 BB", isActive: true },
          incomeUsdMinor: "0",
          // Trip 2 in November: the meal 2 000, diesel 5 000, and the tolls of October corrected today: -10 000 + 8 333.
          tripExpensesUsdMinor: "5333",
          salaryUsdMinor: "25000",
          fxUsdMinor: "0",
          // The engine.
          truckExpensesUsdMinor: "45000",
          // 0 - 5 333 - 25 000 - 45 000
          profitUsdMinor: "-75333",
        },
      ],
      totals: { incomeUsdMinor: "200000", tripExpensesUsdMinor: "14833", salaryUsdMinor: "25000", fxUsdMinor: "0", truckExpensesUsdMinor: "51000", profitUsdMinor: "109167" },
      // The office; 5 000 lost on Beta's payment less 6 522 gained on the debt of Asia.
      company: { expensesUsdMinor: "6000", fxUsdMinor: "-1522" },
      // 109 167 - 6 000 + 1 522: the profit of November in the summary.
      profitUsdMinor: "104689",
    };
    expect(await reports.trucks(company.owner, NOVEMBER)).toEqual(november);
    // The two months together are the two months added.
    const both = await reports.trucks(company.owner, BOTH);
    expect(both.profitUsdMinor).toBe(String(445_370 + 104_689));
    expect(both.trucks.map((row) => row.profitUsdMinor)).toEqual([String(235_800 + 184_500), String(279_000 - 75_333)]);
    // A day on which nothing happened: every truck that is in use, with nothing against it.
    const quiet = await reports.trucks(company.owner, { from: "2026-10-03", to: "2026-10-04" });
    expect(quiet.trucks.map((row) => [row.truck.plate, row.profitUsdMinor])).toEqual([["01 A 111 AA", "0"], ["01 B 222 BB", "0"]]);
    expect(quiet.profitUsdMinor).toBe("0");
  });

  it("a truck that is not used any more is a row only in a period it has figures in", async () => {
    await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [truckB]);
    try {
      expect((await reports.trucks(company.owner, OCTOBER)).trucks.map((row) => [row.truck.plate, row.truck.isActive])).toEqual([["01 A 111 AA", true], ["01 B 222 BB", false]]);
      expect((await reports.trucks(company.owner, { from: "2026-10-03", to: "2026-10-04" })).trucks.map((row) => row.truck.plate)).toEqual(["01 A 111 AA"]);
    } finally {
      await app.query("UPDATE trucks SET is_active = true WHERE id = $1", [truckB]);
    }
  });

  const TRIPS_OCTOBER = (): TripsReport => ({
    ...OCTOBER,
    trips: [
      {
        trip: { id: trip2, number: 2, startedOn: "2026-10-06" },
        truck: { id: truckB, plate: "01 B 222 BB" },
        driver: { id: bakhtiyor.id, name: "Бахтиёр" },
        incomeUsdMinor: "300000",
        expensesUsdMinor: "20000",
        salaryUsdMinor: "0",
        fxUsdMinor: "1000",
        // 300 000 - 20 000 - 0 - 1 000
        profitUsdMinor: "279000",
      },
      {
        trip: { id: trip1, number: 1, startedOn: "2026-10-05" },
        truck: { id: truckA, plate: "01 A 111 AA" },
        driver: { id: alisher.id, name: "Алишер" },
        incomeUsdMinor: "300000",
        expensesUsdMinor: "9500",
        salaryUsdMinor: "30000",
        fxUsdMinor: "700",
        // 300 000 - 9 500 - 30 000 - 700
        profitUsdMinor: "259800",
      },
    ],
    totals: { incomeUsdMinor: "600000", expensesUsdMinor: "29500", salaryUsdMinor: "30000", fxUsdMinor: "1700", profitUsdMinor: "538800" },
  });

  it("the trips: income, expenses, salary, exchange difference and profit of each, by the days of the operations", async () => {
    expect(await reports.trips(company.owner, OCTOBER)).toEqual(TRIPS_OCTOBER());
    const november: TripsReport = {
      ...NOVEMBER,
      trips: [
        {
          trip: { id: trip3, number: 3, startedOn: "2026-11-12" },
          truck: { id: truckA, plate: "01 A 111 AA" },
          driver: { id: alisher.id, name: "Алишер" },
          incomeUsdMinor: "200000",
          expensesUsdMinor: "9500",
          // Not confirmed yet: no salary is accrued.
          salaryUsdMinor: "0",
          fxUsdMinor: "0",
          profitUsdMinor: "190500",
        },
        {
          // Trip 2 went on into November: its expenses of November and its salary are November's.
          trip: { id: trip2, number: 2, startedOn: "2026-10-06" },
          truck: { id: truckB, plate: "01 B 222 BB" },
          driver: { id: bakhtiyor.id, name: "Бахтиёр" },
          incomeUsdMinor: "0",
          expensesUsdMinor: "5333",
          salaryUsdMinor: "25000",
          fxUsdMinor: "0",
          // 0 - 5 333 - 25 000
          profitUsdMinor: "-30333",
        },
      ],
      totals: { incomeUsdMinor: "200000", expensesUsdMinor: "14833", salaryUsdMinor: "25000", fxUsdMinor: "0", profitUsdMinor: "160167" },
    };
    expect(await reports.trips(company.owner, NOVEMBER)).toEqual(november);

    // Over both months a trip is what its own page says it made: the report and the page read the same lines.
    const both = await reports.trips(company.owner, BOTH);
    // Trip 2 whole: 300 000 - (20 000 + 5 333) - 25 000 - 1 000 = 248 667.
    expect(both.trips.map((row) => [row.trip.number, row.profitUsdMinor])).toEqual([[3, "190500"], [2, "248667"], [1, "259800"]]);
    for (const row of both.trips) {
      const page = await kit.tripTotals(company, row.trip.id);
      expect({ incomeUsdMinor: row.incomeUsdMinor, expensesUsdMinor: row.expensesUsdMinor, salaryUsdMinor: row.salaryUsdMinor, fxUsdMinor: row.fxUsdMinor, profitUsdMinor: row.profitUsdMinor }, `trip ${row.trip.number}`).toEqual(page);
    }
    // The trips of the trucks are the trucks without what was spent outside trips: 514 800 + 24 000 = 538 800.
    expect(BigInt(TRUCKS_OCTOBER().totals.profitUsdMinor) + BigInt(TRUCKS_OCTOBER().totals.truckExpensesUsdMinor)).toBe(538_800n);
  });

  it("a trip opens down to its loads, expenses, salary and exchanges, and they sum to its figures", async () => {
    const one = await reports.trip(company.owner, trip1, OCTOBER);
    expect(one.trip).toEqual(TRIPS_OCTOBER().trips[1]);
    // The meal stands once, at what it was corrected to: the first version and its reversal are of the same period.
    expect(one.rows.map(lineOf)).toEqual([
      ["2026-10-05", "load", null, "USD", "300000", "300000", "0"],
      ["2026-10-08", "exchange", null, "USD", "700", "0", "700"],
      ["2026-10-08", "expense", null, "RUB", "400000", "0", "4000"],
      ["2026-10-09", "expense", null, "USD", "3500", "0", "3500"],
      ["2026-10-16", "expense", null, "USD", "2000", "0", "2000"],
      ["2026-10-20", "salary", null, "USD", "30000", "0", "30000"],
    ]);
    expect(one.rows[0]).toMatchObject({ tripId: trip1, tripNumber: 1, load: { client: "Азия Транс", fromCity: { nameRu: "Ташкент", nameUz: "Toshkent" }, toCity: { nameRu: "Москва", nameUz: "Moskva" } }, category: null, paidBy: null, exchange: null });
    expect(one.rows[1]).toMatchObject({ exchange: { fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "930000" }, load: null, category: null });
    expect(one.rows[2]).toMatchObject({ category: { nameRu: "Дизель", nameUz: "Dizel", parent: { nameRu: "Топливо", nameUz: "Yoqilgʻi" } }, paidBy: { id: alisher.id, name: "Алишер" } });
    expect(one.rows[5]).toMatchObject({ category: { nameRu: "Зарплата", parent: null }, paidBy: null });

    // Trip 2 in October. The mistake of the 10th and its cancellation are not there. The tolls are, as October knew
    // them, though the document was corrected in November: the correction is November's.
    const octoberTwo = await reports.trip(company.owner, trip2, OCTOBER);
    expect(octoberTwo.rows.map(lineOf)).toEqual([
      ["2026-10-06", "load", null, "UZS", "3600000000", "300000", "0"],
      ["2026-10-09", "expense", null, "UZS", "120000000", "0", "10000"],
      ["2026-10-12", "expense", null, "RUB", "500000", "0", "5000"],
      ["2026-10-15", "exchange", null, "USD", "1000", "0", "1000"],
      ["2026-10-16", "expense", null, "USD", "5000", "0", "5000"],
    ]);
    expect(octoberTwo.rows[3]).toMatchObject({ exchange: { fromCurrency: "UZS", fromAmountMinor: "250000000", toCurrency: "RUB", toAmountMinor: "1824000" } });
    // The fine was paid by the desk, the rest by the driver.
    expect(octoberTwo.rows.map((row) => row.paidBy?.name ?? null)).toEqual([null, "Бахтиёр", "Бахтиёр", null, null]);

    // Trip 2 in November: the reversal of the tolls of October is a line of its own, with the sign turned and the day
    // of what it cancels, and the corrected tolls stand beside it.
    const novemberTwo = await reports.trip(company.owner, trip2, NOVEMBER);
    expect(novemberTwo.rows.map(lineOf)).toEqual([
      ["2026-11-03", "expense", null, "RUB", "190000", "0", "2000"],
      ["2026-11-05", "expense", null, "UZS", "64000000", "0", "5000"],
      ["2026-11-10", "salary", null, "USD", "25000", "0", "25000"],
      ["2026-11-26", "expense", "2026-10-09", "UZS", "-120000000", "0", "-10000"],
      ["2026-11-26", "expense", null, "UZS", "100000000", "0", "8333"],
    ]);

    // Over both months the old tolls and their reversal are nothing together, and only the corrected tolls are left.
    const bothTwo = await reports.trip(company.owner, trip2, BOTH);
    expect(bothTwo.rows.map(lineOf)).toEqual([
      ["2026-10-06", "load", null, "UZS", "3600000000", "300000", "0"],
      ["2026-10-12", "expense", null, "RUB", "500000", "0", "5000"],
      ["2026-10-15", "exchange", null, "USD", "1000", "0", "1000"],
      ["2026-10-16", "expense", null, "USD", "5000", "0", "5000"],
      ["2026-11-03", "expense", null, "RUB", "190000", "0", "2000"],
      ["2026-11-05", "expense", null, "UZS", "64000000", "0", "5000"],
      ["2026-11-10", "salary", null, "USD", "25000", "0", "25000"],
      ["2026-11-26", "expense", null, "UZS", "100000000", "0", "8333"],
    ]);

    // Whatever the period, the lines of a trip sum to its figures.
    for (const period of [OCTOBER, NOVEMBER, BOTH, { from: "2026-10-09", to: "2026-10-10" }, { from: "2026-11-26", to: "2026-11-26" }]) {
      for (const id of [trip1, trip2, trip3]) {
        const opened = await reports.trip(company.owner, id, period);
        const income = opened.rows.reduce((sum, row) => sum + BigInt(row.incomeUsdMinor), 0n);
        const spent = opened.rows.reduce((sum, row) => sum + BigInt(row.expenseUsdMinor), 0n);
        expect(income, `trip ${id}, ${period.from}`).toBe(BigInt(opened.trip.incomeUsdMinor));
        expect(spent, `trip ${id}, ${period.from}`).toBe(BigInt(opened.trip.expensesUsdMinor) + BigInt(opened.trip.salaryUsdMinor) + BigInt(opened.trip.fxUsdMinor));
      }
    }
    // A trip with nothing in the period opens to nothing.
    expect(await reports.trip(company.owner, trip3, OCTOBER)).toMatchObject({ trip: { trip: { number: 3 }, profitUsdMinor: "0" }, rows: [] });
  });

  const EXPENSES_OCTOBER = (): ExpensesReport => {
    const named = (nameRu: string, nameUz: string, systemCode: "salary" | "other" | null = null) => ({ id: expect.any(Number) as unknown as number, nameRu, nameUz, systemCode });
    const sub = (nameRu: string, nameUz: string) => ({ id: expect.any(Number) as unknown as number, nameRu, nameUz });
    return {
      ...OCTOBER,
      truck: null,
      driver: null,
      // The larger first; of two alike, by the name.
      categories: [
        { category: named("Зарплата", "Ish haqi", "salary"), usdMinor: "30000", amounts: [USD(30_000)], subcategories: [] },
        { category: named("Страховка", "Sugʻurta"), usdMinor: "24000", amounts: [USD(24_000)], subcategories: [] },
        {
          category: named("Дорога и граница", "Yoʻl va chegara"),
          usdMinor: "10000",
          amounts: [money("UZS", 120_000_000, 10_000)],
          subcategories: [{ category: sub("Платные дороги", "Pullik yoʻllar"), usdMinor: "10000", amounts: [money("UZS", 120_000_000, 10_000)] }],
        },
        { category: named("Связь и офис", "Aloqa va ofis"), usdMinor: "10000", amounts: [money("UZS", 125_000_000, 10_000)], subcategories: [] },
        {
          // The diesel of both drivers, in roubles: 400 000 + 500 000, worth 4 000 + 5 000.
          category: named("Топливо", "Yoqilgʻi"),
          usdMinor: "9000",
          amounts: [money("RUB", 900_000, 9_000)],
          subcategories: [{ category: sub("Дизель", "Dizel"), usdMinor: "9000", amounts: [money("RUB", 900_000, 9_000)] }],
        },
        { category: named("Штрафы", "Jarimalar"), usdMinor: "5000", amounts: [USD(5_000)], subcategories: [] },
        { category: named("Питание", "Ovqatlanish"), usdMinor: "3500", amounts: [USD(3_500)], subcategories: [] },
        // Spent on the category itself, before it got a subcategory: the line "without a subcategory".
        { category: named("Мойка", "Yuvish"), usdMinor: "2000", amounts: [USD(2_000)], subcategories: [{ category: null, usdMinor: "2000", amounts: [USD(2_000)] }] },
      ],
      // 30 000 + 24 000 + 10 000 + 10 000 + 9 000 + 5 000 + 3 500 + 2 000 = 93 500: the 29 500 of the trips, the
      // 30 000 of the salary, the 24 000 of the insurance and the 10 000 of the company. In dollars: 30 000 + 24 000
      // + 5 000 + 3 500 + 2 000 = 64 500; in soums 120 000 000 + 125 000 000.
      totals: { usdMinor: "93500", amounts: [USD(64_500), money("RUB", 900_000, 9_000), money("UZS", 245_000_000, 20_000)] },
    };
  };

  it("the expenses by category and subcategory, of a truck, and paid from a driver's wallet", async () => {
    expect(await reports.expenses(company.owner, OCTOBER)).toEqual(EXPENSES_OCTOBER());

    const november = await reports.expenses(company.owner, NOVEMBER);
    expect(november.categories.map((group) => [group.category.nameRu, group.usdMinor, group.amounts, group.subcategories.map((sub) => [sub.category?.nameRu ?? null, sub.usdMinor])])).toEqual([
      ["Ремонт", "45000", [USD(45_000)], [["Двигатель", "45000"]]],
      ["Зарплата", "25000", [USD(25_000)], []],
      // Diesel in two currencies: 8 000 in dollars and 64 000 000 soums worth 5 000.
      ["Топливо", "13000", [USD(8_000), money("UZS", 64_000_000, 5_000)], [["Дизель", "13000"]]],
      ["Связь и офис", "6000", [USD(6_000)], []],
      // The correction of October's insurance: -24 000 + 30 000.
      ["Страховка", "6000", [USD(6_000)], []],
      ["Питание", "2000", [money("RUB", 190_000, 2_000)], []],
      ["Мойка", "1500", [USD(1_500)], [["Мойка кабины", "1500"]]],
      // The correction of October's tolls: -120 000 000 + 100 000 000 soums, -10 000 + 8 333.
      ["Дорога и граница", "-1667", [money("UZS", -20_000_000, -1_667)], [["Платные дороги", "-1667"]]],
    ]);
    // 45 000 + 25 000 + 13 000 + 6 000 + 6 000 + 2 000 + 1 500 - 1 667 = 96 833: the 14 833 of the trips, 25 000 of
    // salary, 51 000 outside trips, 6 000 of the company. Dollars: 45 000 + 25 000 + 8 000 + 6 000 + 6 000 + 1 500.
    expect(november.totals).toEqual({ usdMinor: "96833", amounts: [USD(91_500), money("RUB", 190_000, 2_000), money("UZS", 44_000_000, 3_333)] });

    // Over both months "Мойка" has both lines: its subcategory and what was spent before there was one.
    const both = await reports.expenses(company.owner, BOTH);
    const wash = both.categories.find((group) => group.category.nameRu === "Мойка")!;
    expect([wash.usdMinor, wash.subcategories.map((sub) => [sub.category?.nameRu ?? null, sub.usdMinor])]).toEqual(["3500", [["Мойка кабины", "1500"], [null, "2000"]]]);
    expect(both.totals.usdMinor).toBe(String(93_500 + 96_833));

    // By truck. Truck A in October: its trip 9 500, the salary 30 000, the insurance 24 000.
    const ofA = await reports.expenses(company.owner, OCTOBER, { truckId: truckA });
    expect(ofA.truck).toEqual({ id: truckA, plate: "01 A 111 AA" });
    expect(ofA.categories.map((group) => [group.category.nameRu, group.usdMinor])).toEqual([["Зарплата", "30000"], ["Страховка", "24000"], ["Топливо", "4000"], ["Питание", "3500"], ["Мойка", "2000"]]);
    expect(ofA.totals.usdMinor).toBe("63500");
    // Truck B in November: trip 2's 5 333, the salary 25 000, the engine 45 000.
    expect((await reports.expenses(company.owner, NOVEMBER, { truckId: truckB })).totals.usdMinor).toBe("75333");

    // By driver: what was paid from his wallet. Alisher in October: diesel 4 000, the meal 3 500, the wash 2 000
    // (the salary accrued to him is not his expense, and neither is what the desk paid).
    const ofAlisher = await reports.expenses(company.owner, OCTOBER, { driverId: alisher.id });
    expect(ofAlisher.driver).toEqual({ id: alisher.id, name: "Алишер" });
    expect(ofAlisher.categories.map((group) => [group.category.nameRu, group.usdMinor])).toEqual([["Топливо", "4000"], ["Питание", "3500"], ["Мойка", "2000"]]);
    expect(ofAlisher.totals).toEqual({ usdMinor: "9500", amounts: [USD(5_500), money("RUB", 400_000, 4_000)] });
    // Bakhtiyor in October: the tolls 10 000 and diesel 5 000; the fine of his trip was paid by the desk.
    const ofBakhtiyor = await reports.expenses(company.owner, OCTOBER, { driverId: bakhtiyor.id, truckId: truckB });
    expect(ofBakhtiyor.totals).toEqual({ usdMinor: "15000", amounts: [money("RUB", 500_000, 5_000), money("UZS", 120_000_000, 10_000)] });
    // A driver on a truck he never drove: nothing.
    expect(await reports.expenses(company.owner, BOTH, { driverId: bakhtiyor.id, truckId: truckA })).toMatchObject({ categories: [], totals: { usdMinor: "0", amounts: [] } });
  });

  it("the debts of the clients: accrued, paid, left, how old, and the total of a client is its balance in the journal", async () => {
    const expected: DebtsReport = {
      today: "2026-11-26",
      dueDays: 30,
      // The largest debt first.
      clients: [
        {
          client: { id: asia, name: "Азия Транс" },
          usdMinor: "356522",
          rows: [
            {
              currency: "USD",
              // The opening debt 150 000 and the load of trip 1, 300 000.
              accruedMinor: "450000",
              paidMinor: "200000",
              balanceMinor: "250000",
              usdMinor: "250000",
              accruedUsdMinor: "450000",
              paidUsdMinor: "200000",
              revaluationUsdMinor: "0",
              unpaidMinor: "250000",
              prepaidMinor: "0",
              unpaidLoads: 2,
              // The opening debt, owed since the 20th of August: 11 + 30 + 31 + 26 = 98 days.
              oldestUnpaidDate: "2026-08-20",
              oldestDays: 98,
              // What is left of the load of the 5th of October (52 days), and the opening debt (98 days).
              aging: { upTo30Minor: "0", upTo60Minor: "100000", upTo90Minor: "0", olderMinor: "150000" },
              // Both are older than the 30 days the company gives.
              overdueMinor: "250000",
              overdue: true,
            },
            {
              currency: "RUB",
              accruedMinor: "19000000",
              paidMinor: "9200000",
              balanceMinor: "9800000",
              // 200 000 accrued - 100 000 paid + 6 522 of the revaluation before the payment.
              usdMinor: "106522",
              accruedUsdMinor: "200000",
              paidUsdMinor: "100000",
              revaluationUsdMinor: "6522",
              unpaidMinor: "9800000",
              prepaidMinor: "0",
              unpaidLoads: 1,
              // The load of the 12th of November: 14 days.
              oldestUnpaidDate: "2026-11-12",
              oldestDays: 14,
              aging: { upTo30Minor: "9800000", upTo60Minor: "0", upTo90Minor: "0", olderMinor: "0" },
              overdueMinor: "0",
              overdue: false,
            },
          ],
        },
        {
          client: { id: beta, name: "Бета Логистик" },
          usdMinor: "218750",
          rows: [
            {
              currency: "UZS",
              accruedMinor: "6000000000",
              paidMinor: "3200000000",
              balanceMinor: "2800000000",
              // 500 000 accrued - 250 000 paid - 31 250 of the month-end.
              usdMinor: "218750",
              accruedUsdMinor: "500000",
              paidUsdMinor: "250000",
              revaluationUsdMinor: "-31250",
              // The payment closed the opening debt (2 400 000 000) and 800 000 000 of the load of 3 600 000 000.
              unpaidMinor: "2800000000",
              prepaidMinor: "0",
              unpaidLoads: 1,
              // The load of the 6th of October: 25 + 26 = 51 days.
              oldestUnpaidDate: "2026-10-06",
              oldestDays: 51,
              aging: { upTo30Minor: "0", upTo60Minor: "2800000000", upTo90Minor: "0", olderMinor: "0" },
              overdueMinor: "2800000000",
              overdue: true,
            },
          ],
        },
        {
          client: { id: gamma, name: "Гамма Трейд" },
          usdMinor: "-40000",
          rows: [
            {
              currency: "USD",
              accruedMinor: "0",
              paidMinor: "40000",
              // Paid ahead: below zero, and in its own column.
              balanceMinor: "-40000",
              usdMinor: "-40000",
              accruedUsdMinor: "0",
              paidUsdMinor: "40000",
              revaluationUsdMinor: "0",
              unpaidMinor: "0",
              prepaidMinor: "40000",
              unpaidLoads: 0,
              oldestUnpaidDate: null,
              oldestDays: null,
              aging: { upTo30Minor: "0", upTo60Minor: "0", upTo90Minor: "0", olderMinor: "0" },
              overdueMinor: "0",
              overdue: false,
            },
          ],
        },
      ],
      totals: {
        owedUsdMinor: "575272",
        prepaidUsdMinor: "40000",
        usdMinor: "535272",
        currencies: [
          { currency: "USD", balanceMinor: "210000", usdMinor: "210000" },
          { currency: "RUB", balanceMinor: "9800000", usdMinor: "106522" },
          { currency: "UZS", balanceMinor: "2800000000", usdMinor: "218750" },
        ],
      },
    };
    const report = await reports.debts(company.owner);
    expect(report).toEqual(expected);

    // The journal says the same of every client, to the cent, and the page of the debts agrees.
    const journal = await kit.totals(company.id, "client_receivable");
    expect(journal).toEqual({ RUB: ["9800000", "106522"], USD: ["210000", "210000"], UZS: ["2800000000", "218750"] });
    for (const client of report.clients) {
      const [row] = await app.query<{ usd: string }>("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' AND client_id = $2", [company.id, client.client.id]);
      expect(client.usdMinor, client.client.name).toBe(row!.usd);
      for (const line of client.rows) {
        expect(BigInt(line.accruedMinor) - BigInt(line.paidMinor), `${client.client.name} ${line.currency}`).toBe(BigInt(line.balanceMinor));
        expect(BigInt(line.unpaidMinor) - BigInt(line.prepaidMinor), `${client.client.name} ${line.currency}`).toBe(BigInt(line.balanceMinor));
        expect(BigInt(line.accruedUsdMinor) - BigInt(line.paidUsdMinor) + BigInt(line.revaluationUsdMinor), `${client.client.name} ${line.currency}`).toBe(BigInt(line.usdMinor));
        const aged = BigInt(line.aging.upTo30Minor) + BigInt(line.aging.upTo60Minor) + BigInt(line.aging.upTo90Minor) + BigInt(line.aging.olderMinor);
        expect(aged, `${client.client.name} ${line.currency}`).toBe(BigInt(line.unpaidMinor));
      }
    }
    const page = await kit.ok<{ totals: { owedUsdMinor: string; prepaidUsdMinor: string; usdMinor: string } }>(await get(app, "/api/clients/debts", company.owner));
    expect(page.totals).toMatchObject({ owedUsdMinor: "575272", prepaidUsdMinor: "40000", usdMinor: "535272" });
    // The summary carries the same debts.
    expect((await reports.summary(company.owner)).debts).toMatchObject({ owedUsdMinor: "575272", prepaidUsdMinor: "40000", usdMinor: "535272" });
  });

  it("a closed month does not change: October reads after the corrections of the 26th of November as it read before them", async () => {
    // What was captured on the 20th is what the figures counted by hand say, and what is read today.
    expect(before.trucks).toEqual(TRUCKS_OCTOBER());
    expect(before.trips).toEqual(TRIPS_OCTOBER());
    expect(before.expenses).toEqual(EXPENSES_OCTOBER());
    expect(await reports.trucks(company.owner, OCTOBER)).toEqual(before.trucks);
    expect(await reports.trips(company.owner, OCTOBER)).toEqual(before.trips);
    expect(await reports.trip(company.owner, trip1, OCTOBER)).toEqual(before.trip1);
    expect(await reports.trip(company.owner, trip2, OCTOBER)).toEqual(before.trip2);
    expect(await reports.expenses(company.owner, OCTOBER)).toEqual(before.expenses);
    expect(await reports.expenses(company.owner, OCTOBER, { truckId: truckA })).toEqual(before.expensesA);
    // The corrections did happen: the documents of October are hidden now, and November carries the difference.
    expect(await kit.count("documents WHERE company_id = $1 AND hidden_at IS NOT NULL AND doc_date <= '2026-10-31' AND id IN (SELECT reverses_document_id FROM documents WHERE doc_date = '2026-11-26')", [company.id])).toBe(2);
    // The files of October hold the same cells as before, the moment they were made aside (it is in the title).
    for (const [name, query] of [["trucks", "from=2026-10-01&to=2026-10-31"], ["trips", "from=2026-10-01&to=2026-10-31"], ["expenses", "from=2026-10-01&to=2026-10-31"]] as const) {
      const [was, is] = [readXlsx(before.files[name]!), readXlsx(await reports.download(company.owner, name, query))];
      expect(is.sheets.map((sheet) => [sheet.name, sheet.rows.slice(1)]), name).toEqual(was.sheets.map((sheet) => [sheet.name, sheet.rows.slice(1)]));
      expect(was.sheets[0]!.rows[0]![0]!.v, name).toContain("20.11.2026 12:00");
      expect(is.sheets[0]!.rows[0]![0]!.v, name).toContain("26.11.2026 12:00");
    }
    // And the figures of October in the journal are what they were when the month was closed.
    expect(await kit.figures(company.id, "2026-10-01", "2026-10-31")).toMatchObject({ income: "-600000", expense: "93500", fx_difference: "61130" });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // The files

  it("every report is a file with the same figures, in Russian and in Uzbek", { timeout: 120_000 }, async () => {
    const files: Record<string, Buffer> = {};
    for (const lang of ["ru", "uz"] as const) {
      const summary = await reports.summary(company.owner);
      files[`summary-${lang}`] = await reports.download(company.owner, "summary", `lang=${lang}`);
      await reports.expectFile(files[`summary-${lang}`]!, expectedSummary(summary, lang), companyName, `summary, ${lang}`);

      const debts = await reports.debts(company.owner);
      files[`debts-${lang}`] = await reports.download(company.owner, "debts", `lang=${lang}`);
      await reports.expectFile(files[`debts-${lang}`]!, expectedDebts(debts, lang), companyName, `debts, ${lang}`);

      for (const period of [OCTOBER, NOVEMBER, BOTH]) {
        const days = `from=${period.from}&to=${period.to}&lang=${lang}`;
        const what = `${period.from}, ${lang}`;
        files[`trucks-${period.from}-${period.to}-${lang}`] = await reports.download(company.owner, "trucks", days);
        await reports.expectFile(files[`trucks-${period.from}-${period.to}-${lang}`]!, expectedTrucks(await reports.trucks(company.owner, period), lang), companyName, `trucks, ${what}`);

        // The second sheet of the trips: the lines of every trip of the period, in the order of the first.
        const trips = await reports.trips(company.owner, period);
        const lines: TripRow[] = [];
        for (const row of trips.trips) lines.push(...(await reports.trip(company.owner, row.trip.id, period)).rows);
        files[`trips-${period.from}-${period.to}-${lang}`] = await reports.download(company.owner, "trips", days);
        await reports.expectFile(files[`trips-${period.from}-${period.to}-${lang}`]!, expectedTrips(trips, lines, lang), companyName, `trips, ${what}`);

        files[`expenses-${period.from}-${period.to}-${lang}`] = await reports.download(company.owner, "expenses", days);
        await reports.expectFile(files[`expenses-${period.from}-${period.to}-${lang}`]!, expectedExpenses(await reports.expenses(company.owner, period), lang), companyName, `expenses, ${what}`);
      }
      const narrowed = await reports.download(company.owner, "expenses", `from=2026-10-01&to=2026-10-31&truckId=${truckB}&driverId=${bakhtiyor.id}&lang=${lang}`);
      await reports.expectFile(narrowed, expectedExpenses(await reports.expenses(company.owner, OCTOBER, { truckId: truckB, driverId: bakhtiyor.id }), lang), companyName, `expenses of a truck and a driver, ${lang}`);
      // The title says what the file is narrowed to.
      expect(readXlsx(narrowed).sheets[0]!.rows[0]![0]!.v).toContain(lang === "ru" ? "фура 01 B 222 BB · из кошелька: Бахтиёр" : "fura 01 B 222 BB · hamyondan: Бахтиёр");
    }

    // A few cells, said outright: what a person opening the file of the trucks of October sees. An exchange loss is
    // below zero in every row, as on the screen and as in the row of the company's own difference.
    const trucks = readXlsx(files["trucks-2026-10-01-2026-10-31-ru"]!).sheets[0]!;
    expect(trucks.rows[0]![0]!.v).toBe(`${companyName} · Прибыль по фурам · 01.10.2026 – 31.10.2026 · сформирован 26.11.2026 12:00`);
    expect(trucks.rows.slice(1).map((row) => row.map((cell) => cell?.v ?? null))).toEqual([
      ["Фура", "Доходы, $", "Расходы рейсов, $", "Зарплата, $", "Курсовая разница, $", "Расходы вне рейсов, $", "Прибыль, $"],
      ["01 A 111 AA", "3000.00", "95.00", "300.00", "-7.00", "240.00", "2358.00"],
      ["01 B 222 BB", "3000.00", "200.00", "0.00", "-10.00", "0.00", "2790.00"],
      ["Итого по фурам", "6000.00", "295.00", "300.00", "-17.00", "240.00", "5148.00"],
      ["Расходы компании", null, null, null, null, null, "-100.00"],
      ["Курсовая разница компании", null, null, null, null, null, "-594.30"],
      ["Прибыль компании за период", null, null, null, null, null, "4453.70"],
    ]);
    const tripLines = readXlsx(files["trips-2026-11-01-2026-11-30-uz"]!).sheets[1]!;
    expect(tripLines.name).toBe("Yuklar va xarajatlar");
    expect(tripLines.rows.slice(2).map((row) => row.map((cell) => cell?.v ?? null))).toEqual([
      ["3", "2026-11-12", "Yuk", "Азия Транс: Toshkent → Moskva", "RUB", "190000.00", "2000.00", null],
      ["3", "2026-11-14", "Xarajat", "Yuvish / Kabinani yuvish, hamyondan: Алишер", "USD", "15.00", null, "15.00"],
      ["3", "2026-11-14", "Xarajat", "Yoqilgʻi / Dizel, hamyondan: Алишер", "USD", "80.00", null, "80.00"],
      ["2", "2026-11-03", "Xarajat", "Ovqatlanish, hamyondan: Бахтиёр", "RUB", "1900.00", null, "20.00"],
      ["2", "2026-11-05", "Xarajat", "Yoqilgʻi / Dizel, hamyondan: Бахтиёр", "UZS", "640000.00", null, "50.00"],
      ["2", "2026-11-10", "Ish haqi", "Ish haqi", "USD", "250.00", null, "250.00"],
      ["2", "2026-11-26", "Xarajat: 09.10.2026 dagi yozuvni tuzatish", "Yoʻl va chegara / Pullik yoʻllar, hamyondan: Бахтиёр", "UZS", "-1200000.00", null, "-100.00"],
      ["2", "2026-11-26", "Xarajat", "Yoʻl va chegara / Pullik yoʻllar, hamyondan: Бахтиёр", "UZS", "1000000.00", null, "83.33"],
      ["Jami", null, null, null, null, null, "2000.00", "398.33"],
    ]);

    // LibreOffice opens every one of them.
    if (hasLibreOffice) {
      const opened = await libreOfficeCsv(files);
      for (const [name, csv] of Object.entries(opened)) expect(csv.split("\n")[0], name).toContain(companyName);
      expect(opened["trucks-2026-10-01-2026-10-31-ru"]!.split("\n").slice(1, 4)).toEqual([
        '"Фура","Доходы, $","Расходы рейсов, $","Зарплата, $","Курсовая разница, $","Расходы вне рейсов, $","Прибыль, $"',
        '"01 A 111 AA","3,000.00",95.00,300.00,-7.00,240.00,"2,358.00"',
        '"01 B 222 BB","3,000.00",200.00,0.00,-10.00,0.00,"2,790.00"',
      ]);
    }
  });

  it("names the file in plain ASCII and in the reader's language, which is the user's own unless the request says another", async () => {
    const trucks = await reports.fetchFile("/api/reports/export/trucks?from=2026-10-01&to=2026-10-31", company.owner);
    expect(trucks.disposition).toBe(`attachment; filename="trucks-profit-2026-10-01_2026-10-31.xlsx"; filename*=UTF-8''${encodeURIComponent("Прибыль по фурам 01.10.2026-31.10.2026.xlsx")}`);
    expect(trucks.disposition).toMatch(/^[\x20-\x7e]+$/);
    // A file fetched with the cookie is for this origin alone.
    expect(trucks.allowOrigin).toBeNull();
    const uz = await reports.fetchFile("/api/reports/export/debts?lang=uz", company.owner);
    expect(uz.disposition).toBe(`attachment; filename="client-debts-2026-11-26.xlsx"; filename*=UTF-8''${encodeURIComponent("Mijozlar qarzlari 26.11.2026.xlsx")}`);
    expect(readXlsx(uz.body).sheets[0]!.name).toBe("Mijozlar qarzlari");
    // The language of the user: Uzbek once he has chosen it.
    await kit.ok(await patchJson(app, "/api/me", { lang: "uz" }, company.owner));
    try {
      const own = await reports.fetchFile("/api/reports/export/summary", company.owner);
      expect(own.disposition).toContain('filename="summary-2026-11-26.xlsx"');
      expect(readXlsx(own.body).sheets[0]!.name).toBe("Xulosa");
      expect(readXlsx((await reports.fetchFile("/api/reports/export/summary?lang=ru", company.owner)).body).sheets[0]!.name).toBe("Сводка");
    } finally {
      await kit.ok(await patchJson(app, "/api/me", { lang: "ru" }, company.owner));
    }
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Who reads, and what is asked

  const ROUTES = (): string[] => [
    "/api/reports/summary",
    "/api/reports/trucks?from=2026-10-01&to=2026-10-31",
    "/api/reports/trips?from=2026-10-01&to=2026-10-31",
    `/api/reports/trips/${trip1}?from=2026-10-01&to=2026-10-31`,
    "/api/reports/expenses?from=2026-10-01&to=2026-10-31",
    "/api/reports/debts",
    "/api/reports/export/summary",
    "/api/reports/export/trucks?from=2026-10-01&to=2026-10-31",
    "/api/reports/export/trips?from=2026-10-01&to=2026-10-31",
    "/api/reports/export/expenses?from=2026-10-01&to=2026-10-31",
    "/api/reports/export/debts",
  ];

  it("is for the owner and the admin: a driver and the office are refused every report and every file, and nobody is let in without a session", async () => {
    for (const path of ROUTES()) {
      for (const [who, cookie] of [["a driver", alisher.cookie], ["the office", company.office]] as const) {
        const response = await get(app, path, cookie);
        expect(response.status, `${path} as ${who}`).toBe(403);
        expect(await response.json(), `${path} as ${who}`).toEqual({ error: "forbidden" });
      }
      const nobody = await get(app, path);
      expect(nobody.status, path).toBe(401);
      expect(await nobody.json(), path).toEqual({ error: "unauthorized" });
      for (const cookie of [company.owner, company.admin]) expect((await get(app, path, cookie)).status, path).toBe(200);
    }
    for (const cookie of [alisher.cookie, company.office]) await kit.refused(await reports.link(cookie, { report: "summary" }), 403, "forbidden");
    await kit.refused(await reports.link(undefined, { report: "summary" }), 401, "unauthorized");
  });

  it("shows a company its own books and no other's", async () => {
    const other = await kit.newCompany("Чужая", RATES);
    for (const cookie of [other.admin, other.owner]) {
      // Nothing of the first company is in any report of the second.
      expect(await reports.summary(cookie)).toMatchObject({ cash: { balances: [], usdMinor: "0" }, drivers: { rows: [], usdMinor: "0" }, debts: { rows: [], usdMinor: "0" }, totalUsdMinor: "0", period: { closedThrough: null, next: null } });
      expect((await reports.summary(cookie)).profit.previous).toMatchObject({ incomeUsdMinor: "0", profitUsdMinor: "0" });
      expect(await reports.trucks(cookie, BOTH)).toMatchObject({ trucks: [], profitUsdMinor: "0", company: { expensesUsdMinor: "0", fxUsdMinor: "0" } });
      expect(await reports.trips(cookie, BOTH)).toMatchObject({ trips: [], totals: { profitUsdMinor: "0" } });
      expect(await reports.expenses(cookie, BOTH)).toMatchObject({ categories: [], totals: { usdMinor: "0", amounts: [] } });
      expect(await reports.debts(cookie)).toMatchObject({ clients: [], totals: { usdMinor: "0", currencies: [] } });
      // A trip, a truck or a driver of the first company is, to the second, none at all.
      await kit.refused(await get(app, `/api/reports/trips/${trip1}?from=2026-10-01&to=2026-11-30`, cookie), 404, "not_found");
      await kit.refused(await get(app, `/api/reports/expenses?from=2026-10-01&to=2026-11-30&truckId=${truckA}`, cookie), 404, "not_found");
      await kit.refused(await get(app, `/api/reports/expenses?from=2026-10-01&to=2026-11-30&driverId=${alisher.id}`, cookie), 404, "not_found");
      await kit.refused(await get(app, `/api/reports/export/expenses?from=2026-10-01&to=2026-11-30&truckId=${truckA}`, cookie), 404, "not_found");
      await kit.refused(await reports.link(cookie, { report: "expenses", from: "2026-10-01", to: "2026-11-30", driverId: alisher.id }), 404, "not_found");
      // Its files hold its own (empty) books.
      const file = readXlsx(await reports.download(cookie, "trips", "from=2026-10-01&to=2026-11-30"));
      expect(file.sheets.map((sheet) => sheet.rows.length)).toEqual([3, 3]);
      expect(file.sheets[0]!.rows[0]![0]!.v).not.toContain(companyName);
    }
    // And the first company reads what it read: the other one changed nothing of it.
    expect((await reports.summary(company.owner)).totalUsdMinor).toBe("2480059");
  });

  it("takes a period of real days, the first not after the last, and no longer than five years", async () => {
    const paths = ["/api/reports/trucks", "/api/reports/trips", `/api/reports/trips/${trip1}`, "/api/reports/expenses", "/api/reports/export/trucks", "/api/reports/export/trips", "/api/reports/export/expenses"];
    for (const path of paths) {
      for (const query of ["", "?from=2026-10-01", "?to=2026-10-31", "?from=2026-10-01&to=2026-02-30", "?from=2026-13-01&to=2026-12-31", "?from=01.10.2026&to=31.10.2026", "?from=2026-10-01&to=2026-10-31&extra=1", "?from=2026-10-01&to=2026-10-31&from=2026-10-02", "?from=1989-12-31&to=1990-01-01"]) {
        await kit.refused(await get(app, `${path}${query}`, company.owner), 400, "bad_request");
      }
      await kit.refused(await get(app, `${path}?from=2026-10-02&to=2026-10-01`, company.owner), 400, "bad_period");
      // Five years with two leap days in them (2024 and 2028) are 366 + 365 + 365 + 365 + 366 = 1 827 days: one more is too long.
      await kit.refused(await get(app, `${path}?from=2024-01-01&to=2029-01-01`, company.owner), 400, "period_too_long");
      expect((await get(app, `${path}?from=2024-01-01&to=2028-12-31`, company.owner)).status, path).toBe(200);
      expect((await get(app, `${path}?from=2026-10-09&to=2026-10-09`, company.owner)).status, path).toBe(200);
    }
    // What a report does not take is refused, not ignored.
    for (const path of ["/api/reports/summary?from=2026-10-01&to=2026-10-31", "/api/reports/debts?today=2026-10-01", "/api/reports/export/summary?from=2026-10-01&to=2026-10-31", "/api/reports/export/debts?from=2026-10-01", "/api/reports/trucks?from=2026-10-01&to=2026-10-31&truckId=1", "/api/reports/export/trips?from=2026-10-01&to=2026-10-31&driverId=1"]) {
      await kit.refused(await get(app, path, company.owner), 400, "bad_request");
    }
    for (const query of ["&truckId=0", "&truckId=abc", "&driverId=-1", "&truckId=1.5", "&driverId=99999999999999999"]) await kit.refused(await get(app, `/api/reports/expenses?from=2026-10-01&to=2026-10-31${query}`, company.owner), 400, "bad_request");
    await kit.refused(await get(app, "/api/reports/expenses?from=2026-10-01&to=2026-10-31&truckId=999999", company.owner), 404, "not_found");
    await kit.refused(await get(app, "/api/reports/trips/999999?from=2026-10-01&to=2026-10-31", company.owner), 404, "not_found");
    await kit.refused(await get(app, "/api/reports/trips/abc?from=2026-10-01&to=2026-10-31", company.owner), 400, "bad_request");
    await kit.refused(await get(app, "/api/reports/export/everything", company.owner), 400, "bad_request");
    await kit.refused(await get(app, "/api/reports/export/summary?lang=en", company.owner), 400, "bad_request");
  });

  // ---------------------------------------------------------------------------------------------------------------
  // The link that needs no cookie

  it("hands out a link to a file that needs no cookie: for that file with those parameters, for ten minutes, while the session lives", async () => {
    kit.at("2026-11-26");
    const asked = { report: "expenses", from: "2026-10-01", to: "2026-10-31", truckId: truckA, lang: "uz" };
    const link = await kit.ok<{ url: string; fileName: string; expiresAt: string }>(await reports.link(company.owner, asked));
    expect(link.url).toMatch(new RegExp(`^/api/reports/export/expenses\\?from=2026-10-01&to=2026-10-31&truckId=${truckA}&lang=uz&ticket=[0-9]+\\.[0-9]+\\.[A-Za-z0-9_-]{43}$`));
    expect(link.fileName).toBe("Toifalar boʻyicha xarajatlar 01.10.2026-31.10.2026.xlsx");
    expect(link.expiresAt).toBe("2026-11-26T07:10:00.000Z");

    // Without any cookie the ticket lets its bearer read that file: the same cells the session reads.
    const file = await reports.fetchFile(link.url);
    expect(file.status).toBe(200);
    expect(file.disposition).toContain('filename="expenses-2026-10-01_2026-10-31.xlsx"');
    // Telegram for the web fetches it from its own page.
    expect(file.allowOrigin).toBe("https://web.telegram.org");
    const own = await reports.download(company.owner, "expenses", `from=2026-10-01&to=2026-10-31&truckId=${truckA}&lang=uz`);
    expect(readXlsx(file.body).sheets[0]!.rows).toEqual(readXlsx(own).sheets[0]!.rows);

    // The ticket is for that file and no other: any parameter changed, added or taken away, and it is nobody's.
    const [path, query] = link.url.split("?") as [string, string];
    const ticket = new URLSearchParams(query).get("ticket")!;
    const tampered = [
      link.url.replace("to=2026-10-31", "to=2026-11-30"),
      link.url.replace(`truckId=${truckA}`, `truckId=${truckB}`),
      link.url.replace(`&truckId=${truckA}`, ""),
      link.url.replace("lang=uz", "lang=ru"),
      link.url.replace("lang=uz&", ""),
      link.url.replace("&ticket=", `&driverId=${alisher.id}&ticket=`),
      `/api/reports/export/trucks?from=2026-10-01&to=2026-10-31&lang=uz&ticket=${ticket}`,
      `/api/reports/export/summary?ticket=${ticket}`,
      `/api/reports/summary?ticket=${ticket}`,
      `/api/cash?ticket=${ticket}`,
      // The signature changed by a character (its first: the last has two bits that mean nothing, see
      // reports-attack.test.ts), the expiry moved, another session named.
      `${path}?${query.replace(/(\.)([A-Za-z0-9_-])([A-Za-z0-9_-]{42})$/, (_whole, dot: string, first: string, rest: string) => `${dot}${first === "A" ? "B" : "A"}${rest}`)}`,
      link.url.replace(/ticket=([0-9]+)\.([0-9]+)\./, (_whole, session: string, expiry: string) => `ticket=${session}.${Number(expiry) + 600}.`),
      link.url.replace(/ticket=([0-9]+)\./, (_whole, session: string) => `ticket=${Number(session) + 1}.`),
      link.url.replace(/ticket=.*$/, "ticket=1.1.x"),
      link.url.replace(/ticket=.*$/, "ticket="),
    ];
    for (const url of tampered) {
      const response = await get(app, url);
      expect(response.status, url).toBe(401);
      expect(await response.json(), url).toEqual({ error: "unauthorized" });
    }
    // A bad ticket is nobody even beside a good cookie: the address says who asks.
    expect((await get(app, tampered[0]!, company.owner)).status).toBe(401);

    // Ten minutes: good a moment before, nobody's at the end.
    app.setNow(new Date("2026-11-26T07:09:59.000Z"));
    expect((await get(app, link.url)).status).toBe(200);
    app.setNow(new Date("2026-11-26T07:10:00.000Z"));
    expect((await get(app, link.url)).status).toBe(401);
    kit.at("2026-11-26");

    // The other reports, each with what it takes; what it does not take is refused before any link is made.
    for (const body of [{ report: "summary" }, { report: "debts", lang: "ru" }, { report: "trucks", from: "2026-10-01", to: "2026-10-31" }, { report: "trips", from: "2026-10-01", to: "2026-11-30" }]) {
      const made = await kit.ok<{ url: string }>(await reports.link(company.admin, body));
      expect((await get(app, made.url)).status, body.report).toBe(200);
    }
    for (const body of [{}, { report: "everything" }, { report: "trucks" }, { report: "trucks", from: "2026-10-01" }, { report: "trucks", from: "2026-10-01", to: "2026-02-30" }, { report: "summary", from: "2026-10-01", to: "2026-10-31" }, { report: "trucks", from: "2026-10-01", to: "2026-10-31", truckId: truckA }, { report: "expenses", from: "2026-10-01", to: "2026-10-31", truckId: String(truckA) }, { report: "summary", lang: "en" }, { report: "summary", ticket: "x" }]) {
      await kit.refused(await reports.link(company.owner, body), 400, "bad_request");
    }
    await kit.refused(await reports.link(company.owner, { report: "trips", from: "2026-10-02", to: "2026-10-01" }), 400, "bad_period");
    await kit.refused(await reports.link(company.owner, { report: "trips", from: "2020-01-01", to: "2026-10-01" }), 400, "period_too_long");
    await kit.refused(await reports.link(company.owner, { report: "expenses", from: "2026-10-01", to: "2026-10-31", truckId: 999_999 }), 404, "not_found");
    // A link is asked for by the app's own pages: another site's page is refused, as for every write.
    await kit.refused(await reports.link(company.owner, { report: "summary" }, { origin: "https://evil.example" }), 403, "forbidden");
  });

  it("a link dies with its session, and with the rights of its member", async () => {
    kit.at("2026-11-26");
    // A second owner, with a session of his own.
    const second = await kit.member(company.id, "owner", "Второй владелец");
    const link = await kit.ok<{ url: string }>(await reports.link(second.cookie, { report: "summary" }));
    expect((await get(app, link.url)).status).toBe(200);
    // He becomes a driver: the link he was given as an owner reads nothing any more.
    await app.query("UPDATE memberships SET role = 'driver' WHERE company_id = $1 AND user_id = $2", [company.id, second.userId]);
    await kit.refused(await get(app, link.url), 403, "forbidden");
    await app.query("UPDATE memberships SET role = 'owner' WHERE company_id = $1 AND user_id = $2", [company.id, second.userId]);
    expect((await get(app, link.url)).status).toBe(200);
    // He is switched off: nobody.
    await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id = $2", [company.id, second.userId]);
    await kit.refused(await get(app, link.url), 401, "unauthorized");
    await app.query("UPDATE memberships SET is_active = true WHERE company_id = $1 AND user_id = $2", [company.id, second.userId]);
    expect((await get(app, link.url)).status).toBe(200);
    // He signs out: the session is gone, and the link with it. A new session does not bring it back.
    expect((await postJson(app, "/api/auth/logout", undefined, second.cookie)).status).toBe(204);
    await kit.refused(await get(app, link.url), 401, "unauthorized");
    await signInAs(app, second.telegramId);
    await kit.refused(await get(app, link.url), 401, "unauthorized");
  });
});

describe("the link to a file and the log", () => {
  let app: TestApp;

  afterAll(async () => {
    await app?.close();
  });

  it("the ticket of a link never gets into the log, whether it was good or not", async () => {
    let log = "";
    const logStream = new Writable({
      write(chunk, _encoding, done) {
        log += chunk.toString();
        done();
      },
    });
    app = await startTestApp({ logStream });
    const company = await app.admin.createCompany("Fleet");
    await app.admin.addMember(company.id, 9301, "Owner", "owner");
    const owner = await signInAs(app, 9301);
    const made = await postJson(app, "/api/reports/export-links", { report: "trucks", from: "2026-10-01", to: "2026-10-31" }, owner);
    expect(made.status).toBe(200);
    const { url } = (await made.json()) as { url: string };
    const ticket = new URLSearchParams(url.split("?")[1]).get("ticket")!;
    const [session, expiry, signature] = ticket.split(".") as [string, string, string];
    expect(signature).toHaveLength(43);

    expect((await get(app, url)).status).toBe(200);
    expect((await get(app, url.replace("to=2026-10-31", "to=2026-10-30"))).status).toBe(401);
    expect((await get(app, `/api/reports/export/summary?ticket=${ticket}&lang=ru`)).status).toBe(401);
    await get(app, `/?TICKET=${ticket}`);

    expect(log).toContain("/api/reports/export/trucks?from=2026-10-01&to=2026-10-31&lang=ru&ticket=[redacted]");
    expect(log).toContain("/api/reports/export/summary?ticket=[redacted]&lang=ru");
    expect(log).toContain("/?TICKET=[redacted]");
    expect(log).not.toContain(signature);
    expect(log).not.toContain(`${session}.${expiry}.`);
  });
});
