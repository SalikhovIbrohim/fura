import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, noonOf, type Company, type Driver } from "./helpers/advances.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { spendingKit, type ExpenseBody, type MyExpense } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** The rates of these tests: the rouble and the soum moved on the 26th, the tenge did not. */
const RATES = [
  ["UZS", "2026-11-01", "12500"],
  ["UZS", "2026-11-26", "12800"],
  ["RUB", "2026-11-01", "100"],
  ["RUB", "2026-11-26", "95"],
  ["KZT", "2026-11-01", "480"],
] as const;

type Operation = { id: string; kind: string; currency: string; amountMinor: string; usdMinor: string; expenseId: string | null; scope: string | null; driver: { id: number; name: string } | null; trip: { id: number } | null; hiddenAt: string | null; replacedBy: string | null };

describe("driver expenses", () => {
  let app: TestApp;
  let kit: ReturnType<typeof spendingKit>;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = spendingKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** The correction of an expense by the owner or the admin, through the route of the cash desk. */
  const correct = (cookie: string, expenseId: string, body: object) => putJson(app, `/api/cash/expenses/${expenseId}`, body, cookie);
  const cancelDocument = (cookie: string, documentId: string) => postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, cookie);
  /** What the route of the cash desk takes for an expense of a trip. */
  const deskBody = (tripId: number, categoryId: number, changes: object = {}) => ({ id: uuid(), docDate: TODAY, categoryId, scope: "trip", tripId, currency: "USD", amountMinor: "1000", ...changes });

  describe("recording", () => {
    let company: Company;
    let driver: Driver;
    let trip: { id: number; number: number; truckId: number; plate: string };
    let food: number;
    let diesel: number;

    beforeAll(async () => {
      company = await kit.newCompany("Record", RATES);
      driver = await kit.newDriver(company, "Тратит");
      trip = await kit.newTrip(company, driver.id);
      await kit.issued(company, driver, { amountMinor: "50000" });
      food = await kit.categoryId(company, "Питание");
      diesel = await kit.categoryId(company, "Дизель");
    });

    it("food for 10.00 dollars lands in his trip by itself: one document, Dr expense of the trip / Cr his wallet", async () => {
      const body = kit.expenseBody(food);
      const answer = await kit.ok<{ expense: MyExpense }>(await kit.postExpense(driver.cookie, body), 201);

      expect(answer.expense).toEqual({
        id: body.id,
        documentId: body.documentId,
        docDate: TODAY,
        category: { id: food, nameRu: "Питание", nameUz: expect.any(String), parent: null, systemCode: null },
        scope: "trip",
        trip: { id: trip.id, number: trip.number },
        truckPlate: trip.plate,
        loadId: null,
        currency: "USD",
        amountMinor: "1000",
        usdMinor: "1000",
        proofStatus: "not_required",
        proof: "none",
        proofCount: 0,
        botPrompted: false,
        fuel: null,
        hasFuelFields: false,
        hasLoadField: false,
        country: null,
        note: null,
        noteRequired: false,
        editable: true,
        cancelled: false,
      });
      expect(await kit.fullLines(body.documentId)).toEqual([
        { account: "expense", currency: "USD", amount: "1000", rate: "1.00000000", usd: "1000", driver: driver.id, trip: trip.id, truck: trip.truckId, load: null, category: food },
        { account: "driver_wallet", currency: "USD", amount: "-1000", rate: "1.00000000", usd: "-1000", driver: driver.id, trip: null, truck: null, load: null, category: null },
      ]);
      expect(await kit.documentOf(body.documentId)).toMatchObject({ kind: "driver_expense", doc_date: TODAY, value_date: TODAY, trip_id: trip.id, truck_id: trip.truckId, hidden: false, created_by: driver.userId });
      expect(await kit.expenseRow(body.id)).toEqual({
        document_id: body.documentId,
        doc_kind: "driver_expense",
        category_id: food,
        paid_from: "wallet",
        driver_id: driver.id,
        scope: "trip",
        trip_id: trip.id,
        truck_id: trip.truckId,
        load_id: null,
        amount_minor: "1000",
        currency_code: "USD",
        proof_status: "not_required",
      });
      expect(await kit.fuelRow(body.id)).toBeUndefined();
      // The wallet went down by it, and the movement names the expense and its category.
      expect((await kit.myWallet(driver.cookie)).wallet).toMatchObject({ balances: [{ currency: "USD", amountMinor: "49000" }], netUsdMinor: "49000" });
      expect((await kit.movementsOf(driver.cookie))[0]).toEqual({
        documentId: body.documentId,
        kind: "driver_expense",
        docDate: TODAY,
        currency: "USD",
        amountMinor: "-1000",
        usdMinor: "-1000",
        trip: { id: trip.id, number: trip.number },
        expenseId: body.id,
        category: { nameRu: "Питание", nameUz: expect.any(String), parent: null },
        exchangeId: null,
        createdAt: NOON.toISOString(),
        createdBy: "Тратит",
      });
      // The mirrors hear of it as of every document.
      expect(await app.query("SELECT channel, event FROM outbox_messages WHERE document_id = $1 ORDER BY channel", [body.documentId])).toEqual([
        { channel: "sheets", event: "created" },
        { channel: "telegram", event: "created" },
      ]);
      // It is not money of the cash desk: the desk and its list know nothing of it.
      expect(await kit.totals(company.id, "cash")).toEqual({ USD: ["-50000", "-50000"] });
      const desk = await kit.ok<{ operations: Array<{ id: string }> }>(await get(app, "/api/cash/operations?hidden=1", company.owner));
      expect(desk.operations.map((operation) => operation.id)).not.toContain(body.documentId);
    });

    it("the page of the trip shows who paid, and the totals of the trip count it", async () => {
      const detail = await kit.tripDetail(company, trip.id);
      expect(detail.expenses).toHaveLength(1);
      expect(detail.expenses[0]).toEqual({
        id: expect.any(String),
        documentId: expect.any(String),
        docDate: TODAY,
        category: { id: food, nameRu: "Питание", nameUz: expect.any(String), parent: null, systemCode: null },
        paidFrom: "wallet",
        driver: { id: driver.id, name: "Тратит" },
        scope: "trip",
        trip: { id: trip.id, number: trip.number },
        truck: { id: trip.truckId, plate: trip.plate },
        loadId: null,
        currency: "USD",
        amountMinor: "1000",
        usdMinor: "1000",
        proofStatus: "not_required",
        proofCount: 0,
        fuel: null,
        country: null,
        note: null,
        createdAt: NOON.toISOString(),
        createdBy: "Тратит",
        hiddenAt: null,
      });
      expect(detail.totals).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "1000", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "-1000" });
    });

    it("fuel asks for the litres and the odometer, keeps them beside the expense, and waits for its proof", async () => {
      // 38 000.00 roubles at 95 are 400.00 dollars; 412.5 litres at 184 250 km.
      const body = kit.expenseBody(diesel, { currency: "RUB", amountMinor: "3800000", litersMilli: "412500", odometerKm: 184250 });
      const answer = await kit.ok<{ expense: MyExpense }>(await kit.postExpense(driver.cookie, body), 201);

      expect(answer.expense).toMatchObject({
        category: { id: diesel, nameRu: "Дизель", parent: { nameRu: "Топливо" } },
        scope: "trip",
        currency: "RUB",
        amountMinor: "3800000",
        usdMinor: "40000",
        proofStatus: "waiting",
        fuel: { litersMilli: "412500", odometerKm: 184250 },
        hasFuelFields: true,
      });
      expect(await kit.fuelRow(body.id)).toEqual({ liters_milli: "412500", odometer_km: 184250 });
      expect((await kit.expenseRow(body.id))!.proof_status).toBe("waiting");
      expect((await kit.fullLines(body.documentId)).map((line) => [line.account, line.currency, line.amount, line.rate, line.usd, line.category])).toEqual([
        ["expense", "RUB", "3800000", "95.00000000", "40000", diesel],
        ["driver_wallet", "RUB", "-3800000", "95.00000000", "-40000", null],
      ]);
      // He holds no roubles: the wallet is below zero in them, which is allowed, and still above zero as a whole.
      expect((await kit.myWallet(driver.cookie)).wallet).toMatchObject({
        balances: [
          { currency: "USD", amountMinor: "49000", negative: false },
          { currency: "RUB", amountMinor: "-3800000", usdMinor: "-40000", todayUsdMinor: "-40000", negative: true },
        ],
        netUsdMinor: "9000",
        overdrawn: false,
      });
      // The owner sees the litres, the odometer and that a proof is awaited.
      const shown = (await kit.tripDetail(company, trip.id)).expenses.find((expense) => expense.id === body.id)!;
      expect(shown).toMatchObject({ paidFrom: "wallet", driver: { id: driver.id }, fuel: { litersMilli: "412500", odometerKm: 184250 }, proofStatus: "waiting", usdMinor: "40000" });
      expect(await kit.tripTotals(company, trip.id)).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "41000", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "-41000" });
      // The fuel details are history too: who wrote them.
      expect(await app.query("SELECT user_id::int AS user_id, after ->> 'liters_milli' AS liters FROM audit_log WHERE table_name = 'fuel_details' AND row_id = $1", [body.id])).toEqual([{ user_id: driver.userId, liters: "412500" }]);
    });

    it("the fuel fields are required exactly when the category has them", async () => {
      const refused = async (category: number, changes: Partial<ExpenseBody>) => kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(category, changes)), 400, "bad_request");
      // Fuel without them, or with one of the two.
      await refused(diesel, {});
      await refused(diesel, { litersMilli: "40000" });
      await refused(diesel, { odometerKm: 1000 });
      // Litres that are none.
      await refused(diesel, { litersMilli: "0", odometerKm: 1000 });
      await refused(diesel, { litersMilli: "40.5", odometerKm: 1000 });
      await refused(diesel, { litersMilli: "40000", odometerKm: -1 });
      await refused(diesel, { litersMilli: "40000", odometerKm: 10_000_000 });
      await refused(diesel, { litersMilli: "40000", odometerKm: 1000.5 });
      // Food with them.
      await refused(food, { litersMilli: "40000", odometerKm: 1000 });
      expect(await kit.count("expenses WHERE company_id = $1", [company.id])).toBe(2);
      // "Fuel" itself has subcategories: an expense goes to one of them.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(await kit.categoryId(company, "Топливо"), { litersMilli: "40000", odometerKm: 1000 })), 409, "category_not_allowed");
    });

    it("a wallet may go below zero as a whole: he spent more than he was handed, and the company owes him", async () => {
      const spender = await kit.newDriver(company, "Перерасход");
      await kit.newTrip(company, spender.id);
      await kit.issued(company, spender, { amountMinor: "5000" });

      // 20 000.00 tenge at 480 are 41.67 dollars; he holds 50.00 dollars and no tenge. Then 30.00 dollars more.
      await kit.spend(spender, food, { currency: "KZT", amountMinor: "2000000" });
      expect((await kit.myWallet(spender.cookie)).wallet).toMatchObject({ netUsdMinor: "833", overdrawn: false });
      await kit.spend(spender, food, { amountMinor: "3000" });

      expect((await kit.myWallet(spender.cookie)).wallet).toEqual({
        balances: [
          { currency: "USD", amountMinor: "2000", usdMinor: "2000", todayUsdMinor: "2000", negative: false },
          { currency: "KZT", amountMinor: "-2000000", usdMinor: "-4167", todayUsdMinor: "-4167", negative: true },
        ],
        pending: [],
        netUsdMinor: "-2167",
        carryingUsdMinor: "-2167",
        pendingUsdMinor: "0",
        overdrawn: true,
      });
      expect((await kit.wallets(company)).drivers.find((item) => item.driver.id === spender.id)!.wallet.overdrawn).toBe(true);
    });

    it("is valued at the reference rate of its own day, not of the day it was typed in", async () => {
      const earlier = await kit.newDriver(company, "Вчерашний");
      app.setNow(noonOf("2026-11-24"));
      await kit.newTrip(company, earlier.id);
      app.setNow(NOON);

      // 9 500.00 roubles: 95.00 dollars on the 25th (the rate was 100), 100.00 today (95).
      const yesterday = await kit.spend(earlier, food, { docDate: "2026-11-25", currency: "RUB", amountMinor: "950000" });
      const today = await kit.spend(earlier, food, { currency: "RUB", amountMinor: "950000" });

      expect((await kit.fullLines(yesterday.documentId)).map((line) => [line.rate, line.usd])).toEqual([
        ["100.00000000", "9500"],
        ["100.00000000", "-9500"],
      ]);
      expect((await kit.fullLines(today.documentId)).map((line) => [line.rate, line.usd])).toEqual([
        ["95.00000000", "10000"],
        ["95.00000000", "-10000"],
      ]);
      expect(await kit.documentOf(yesterday.documentId)).toMatchObject({ doc_date: "2026-11-25", value_date: "2026-11-25" });
      // The list is by the day of the expense, newest first, and says what each is worth.
      expect((await kit.myExpenses(earlier.cookie)).expenses.map((expense) => [expense.docDate, expense.usdMinor])).toEqual([
        [TODAY, "10000"],
        ["2026-11-25", "9500"],
      ]);
      // The wallet: −19 000.00 roubles carried at −195.00, worth −200.00 today.
      expect((await kit.myWallet(earlier.cookie)).wallet).toMatchObject({ balances: [{ currency: "RUB", amountMinor: "-1900000", usdMinor: "-19500", todayUsdMinor: "-20000" }], netUsdMinor: "-20000", carryingUsdMinor: "-19500" });
    });

    it("the same request sent twice is one expense; the same ids with another content are refused", async () => {
      const before = await kit.count("documents WHERE company_id = $1", [company.id]);
      const body = kit.expenseBody(diesel, { litersMilli: "50000", odometerKm: 185000 });
      const first = await kit.ok<{ expense: MyExpense }>(await kit.postExpense(driver.cookie, body), 201);
      const second = await kit.ok<{ expense: MyExpense }>(await kit.postExpense(driver.cookie, body), 200);
      expect(second).toEqual(first);
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(before + 1);

      await kit.refused(await kit.postExpense(driver.cookie, { ...body, amountMinor: "999" }), 409, "id_conflict");
      await kit.refused(await kit.postExpense(driver.cookie, { ...body, categoryId: food, litersMilli: undefined, odometerKm: undefined }), 409, "id_conflict");
      // The id of the document is free, the id of the expense is taken: nothing of the request is kept.
      const taken = kit.expenseBody(food, { id: body.id });
      await kit.refused(await kit.postExpense(driver.cookie, taken), 409, "id_conflict");
      expect(await kit.documentOf(taken.documentId)).toBeUndefined();
      // The id of a document of another driver's expense: taken, and nothing is said of whose it is.
      const colleague = await kit.newDriver(company, "Коллега");
      await kit.refused(await kit.postExpense(colleague.cookie, body), 409, "id_conflict");
      // Sent twice at the same moment, it is still one expense.
      const racing = kit.expenseBody(food, { amountMinor: "123" });
      const answers = await Promise.all([kit.postExpense(driver.cookie, racing), kit.postExpense(driver.cookie, racing)]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
      expect(await kit.count("expenses WHERE id = $1", [racing.id])).toBe(1);
      await kit.ok(await kit.cancelExpense(driver.cookie, racing.id, racing.documentId));
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, body.documentId));
    });

    it("refuses what is no expense, and takes no driver, no scope and no trip from the request", async () => {
      const refused = async (changes: object) => kit.refused(await kit.postExpense(driver.cookie, { ...kit.expenseBody(food), ...changes }), 400, "bad_request");
      await refused({ amountMinor: "0" });
      await refused({ amountMinor: 1000 });
      await refused({ amountMinor: "10.5" });
      await refused({ docDate: "2026-02-30" });
      await refused({ categoryId: "1" });
      await refused({ currency: "EUR" });
      await refused({ id: "00000000-0000-0000-0000-000000000000" });
      await refused({ driverId: driver.id });
      await refused({ scope: "company" });
      await refused({ tripId: trip.id });
      await refused({ truckId: trip.truckId });
      await refused({ paidFrom: "cash" });
      await refused({ proofStatus: "received" });
      await refused({ note: "а".repeat(201) });
      await refused({ country: "de" });
      // A category that is not there, or is another company's.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(999_999_999)), 404, "not_found");
      const other = await kit.newCompany("Other");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(await kit.categoryId(other, "Питание"))), 404, "not_found");
      // A currency that is switched off, and one that has no rate.
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [company.id]);
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food, { currency: "KGS" })), 409, "inactive");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food, { currency: "CNY" })), 409, "no_rate");
    });

    it("refuses a category the driver may not pick: the owner's, the salary, one that is switched off", async () => {
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(await kit.categoryId(company, "Страховка"))), 409, "category_not_allowed");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(await kit.categoryId(company, "Связь и офис"))), 409, "category_not_allowed");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(await kit.categoryId(company, "Зарплата"))), 409, "category_not_allowed");
      const off = await kit.newCategory(company);
      await kit.ok(await kit.patchCategory(company, off, { isActive: false }));
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(off)), 409, "inactive");
      // A subcategory in use under a category that is switched off.
      const parent = await kit.newCategory(company);
      const child = await kit.newCategory(company, { parentId: parent });
      await kit.ok(await kit.patchCategory(company, parent, { isActive: false }));
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(child)), 409, "inactive");
    });
  });

  describe("where the expense goes: decided by the server, for every setting of a category", () => {
    const COMBINATIONS: Array<{ name: string; scopeTrip: boolean; scopeTruck: boolean; scopeCompany: boolean; onRoad: "trip" | "truck" | "company"; atBase: "company" | null }> = [
      { name: "рейс", scopeTrip: true, scopeTruck: false, scopeCompany: false, onRoad: "trip", atBase: null },
      { name: "фура", scopeTrip: false, scopeTruck: true, scopeCompany: false, onRoad: "truck", atBase: null },
      { name: "компания", scopeTrip: false, scopeTruck: false, scopeCompany: true, onRoad: "company", atBase: "company" },
      { name: "рейс, фура", scopeTrip: true, scopeTruck: true, scopeCompany: false, onRoad: "trip", atBase: null },
      { name: "рейс, компания", scopeTrip: true, scopeTruck: false, scopeCompany: true, onRoad: "trip", atBase: "company" },
      { name: "фура, компания", scopeTrip: false, scopeTruck: true, scopeCompany: true, onRoad: "truck", atBase: "company" },
      { name: "рейс, фура, компания", scopeTrip: true, scopeTruck: true, scopeCompany: true, onRoad: "trip", atBase: "company" },
    ];
    let company: Company;
    let onRoad: Driver;
    let atBase: Driver;
    let trip: { id: number; number: number; truckId: number; plate: string };
    const categories = new Map<string, number>();

    beforeAll(async () => {
      company = await kit.newCompany("Scopes", RATES);
      onRoad = await kit.newDriver(company, "В пути");
      atBase = await kit.newDriver(company, "На базе");
      trip = await kit.newTrip(company, onRoad.id);
      for (const { name, scopeTrip, scopeTruck, scopeCompany } of COMBINATIONS) categories.set(name, await kit.newCategory(company, { scopeTrip, scopeTruck, scopeCompany }, `Привязка: ${name}`));
    });

    for (const combination of COMBINATIONS) {
      it(`a category tied to "${combination.name}": on the road it is of the ${combination.onRoad}; at the base ${combination.atBase === null ? "it is refused, there is no trip" : "of the company"}`, async () => {
        const category = categories.get(combination.name)!;

        // On the road.
        const body = await kit.spend(onRoad, category);
        const expected = {
          trip: { scope: "trip", trip_id: trip.id, truck_id: trip.truckId },
          truck: { scope: "truck", trip_id: null, truck_id: trip.truckId },
          company: { scope: "company", trip_id: null, truck_id: null },
        }[combination.onRoad];
        expect(await kit.expenseRow(body.id)).toMatchObject({ ...expected, paid_from: "wallet", driver_id: onRoad.id });
        expect((await kit.fullLines(body.documentId))[0]).toMatchObject({ account: "expense", trip: expected.trip_id, truck: expected.truck_id, driver: onRoad.id, category });
        expect(await kit.documentOf(body.documentId)).toMatchObject({ trip_id: expected.trip_id, truck_id: expected.truck_id });
        expect((await kit.myExpenses(onRoad.cookie)).expenses.find((expense) => expense.id === body.id)).toMatchObject({
          scope: combination.onRoad,
          trip: combination.onRoad === "trip" ? { id: trip.id, number: trip.number } : null,
          truckPlate: combination.onRoad === "company" ? null : trip.plate,
        });

        // At the base.
        const home = kit.expenseBody(category);
        const answer = await kit.postExpense(atBase.cookie, home);
        if (combination.atBase === null) {
          await kit.refused(answer, 409, "no_trip");
          expect(await kit.expenseRow(home.id)).toBeUndefined();
          expect(await kit.documentOf(home.documentId)).toBeUndefined();
        } else {
          await kit.ok(answer, 201);
          expect(await kit.expenseRow(home.id)).toMatchObject({ scope: "company", trip_id: null, truck_id: null, driver_id: atBase.id });
          expect((await kit.fullLines(home.documentId))[0]).toMatchObject({ account: "expense", trip: null, truck: null, driver: atBase.id });
        }
      });
    }

    it("the form is offered exactly the categories that have a place now, each with the place the server will give it", async () => {
      const mine = (options: Awaited<ReturnType<typeof kit.options>>) =>
        options.categories.filter((category) => category.nameRu.startsWith("Привязка: ")).map((category) => [category.nameRu.slice(10), "scope" in category ? category.scope : null]);

      expect(mine(await kit.options(onRoad.cookie))).toEqual(COMBINATIONS.map((combination) => [combination.name, combination.onRoad]));
      expect(mine(await kit.options(atBase.cookie))).toEqual(COMBINATIONS.filter((combination) => combination.atBase !== null).map((combination) => [combination.name, "company"]));
    });

    it("the trip counts what is of the trip and nothing else; the truck and the company carry the rest", async () => {
      // Four of the seven went to the trip, two to its truck, one to the company: 10.00 dollars each.
      expect(await kit.tripTotals(company, trip.id)).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: "4000", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "-4000" });
      expect((await kit.expenses(company.owner, `?tripId=${trip.id}`)).totals).toEqual({ count: 4, usdMinor: "4000" });
      // The expenses of the truck are those of its trip and those tied to it alone.
      expect((await kit.expenses(company.owner, `?truckId=${trip.truckId}`)).totals).toEqual({ count: 6, usdMinor: "6000" });
      expect((await kit.expenses(company.owner, `?driverId=${onRoad.id}`)).totals).toEqual({ count: 7, usdMinor: "7000" });
      expect((await kit.expenses(company.owner, `?driverId=${atBase.id}`)).totals).toEqual({ count: 4, usdMinor: "4000" });
      // The journal says the same of who paid: the expense lines that name the driver.
      const paid = await app.query("SELECT driver_id::int AS driver, sum(usd_minor)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'expense' GROUP BY driver_id ORDER BY 1", [company.id]);
      expect(paid).toEqual([
        { driver: onRoad.id, usd: "7000" },
        { driver: atBase.id, usd: "4000" },
      ]);
    });

    it("a trip that is created and not started is no trip to spend on: only the one on the road counts", async () => {
      const waiting = await kit.newDriver(company, "Ждёт выезда");
      await kit.newTrip(company, waiting.id, false);
      await kit.refused(await kit.postExpense(waiting.cookie, kit.expenseBody(categories.get("рейс")!)), 409, "no_trip");
      expect((await kit.options(waiting.cookie)).trip).toBeNull();
    });
  });

  describe("a load, a proof and the day", () => {
    let company: Company;
    let driver: Driver;
    let trip: { id: number; number: number; truckId: number; plate: string };
    let commission: number;
    let food: number;

    beforeAll(async () => {
      company = await kit.newCompany("Load", RATES);
      driver = await kit.newDriver(company, "С грузом");
      app.setNow(noonOf("2026-11-22"));
      trip = await kit.newTrip(company, driver.id);
      app.setNow(NOON);
      commission = await kit.categoryId(company, "Комиссия диспетчера");
      food = await kit.categoryId(company, "Питание");
    });

    it("a dispatcher's commission names a load of his trip that stands; no other expense names one", async () => {
      const load = await kit.newLoad(company, trip.id);
      const cancelled = await kit.newLoad(company, trip.id);
      await kit.ok(await postJson(app, `/api/loads/${cancelled}/cancel`, undefined, company.owner));
      const colleague = await kit.newDriver(company, "Другой рейс");
      const theirs = await kit.newLoad(company, (await kit.newTrip(company, colleague.id)).id);

      // Without a load, with a load of another trip, with a cancelled one, with one that does not exist.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(commission)), 400, "bad_request");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(commission, { loadId: null })), 400, "bad_request");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(commission, { loadId: theirs })), 404, "not_found");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(commission, { loadId: uuid() })), 404, "not_found");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(commission, { loadId: cancelled })), 409, "load_cancelled");
      // Food with a load.
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food, { loadId: load })), 400, "bad_request");
      expect(await kit.count("expenses WHERE company_id = $1", [company.id])).toBe(0);

      const body = kit.expenseBody(commission, { loadId: load, amountMinor: "5000" });
      const answer = await kit.ok<{ expense: MyExpense }>(await kit.postExpense(driver.cookie, body), 201);
      expect(answer.expense).toMatchObject({ loadId: load, hasLoadField: true, scope: "trip" });
      expect((await kit.fullLines(body.documentId))[0]).toMatchObject({ account: "expense", load, trip: trip.id, truck: trip.truckId, driver: driver.id });
      expect((await kit.expenseRow(body.id))!.load_id).toBe(load);
      // The load cannot be cancelled while the commission stands on it.
      await kit.refused(await postJson(app, `/api/loads/${load}/cancel`, undefined, company.owner), 409, "load_in_use");
      // The form offers him the loads of his trip that stand, by their route and client, and no money of them.
      const offered = (await kit.options(driver.cookie)).trip!.loads;
      expect(offered).toEqual([{ id: load, client: expect.stringMatching(/^Клиент /), fromCity: { nameRu: expect.stringMatching(/^Откуда /), nameUz: expect.any(String) }, toCity: { nameRu: expect.stringMatching(/^Куда /), nameUz: expect.any(String) } }]);
      expect(JSON.stringify(offered)).not.toContain("100000");
      // The trip: 1 000.00 of income, 50.00 of commission.
      expect(await kit.tripTotals(company, trip.id)).toEqual({ incomeUsdMinor: "100000", expensesUsdMinor: "5000", salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: "95000" });
    });

    it("an expense waits for a proof exactly when its category asks for one", async () => {
      const cases: Array<[string, string]> = [
        ["none", "not_required"],
        ["photo", "waiting"],
        ["photo_or_video", "waiting"],
      ];
      for (const [proof, status] of cases) {
        const category = await kit.newCategory(company, { proof });
        const body = await kit.spend(driver, category);
        expect((await kit.expenseRow(body.id))!.proof_status, proof).toBe(status);
        expect((await kit.myExpenses(driver.cookie)).expenses.find((expense) => expense.id === body.id)!.proofStatus, proof).toBe(status);
        expect((await kit.options(driver.cookie)).categories.find((item) => item.id === category), proof).toMatchObject({ proof });
      }
      // The owner can ask for those that wait.
      expect((await kit.tripDetail(company, trip.id)).expenses.filter((expense) => expense.proofStatus === "waiting")).toHaveLength(2);
    });

    it("the day: from the day the trip started to today, and never in a closed period", async () => {
      expect(await kit.options(driver.cookie)).toMatchObject({ today: TODAY, earliestDate: "2026-11-22" });
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food, { docDate: "2026-11-21" })), 409, "date_too_early");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food, { docDate: "2026-11-27" })), 409, "future_date");
      await kit.ok(await kit.postExpense(driver.cookie, kit.expenseBody(food, { docDate: "2026-11-22" })), 201);

      // The owner closes the period through the 23rd: the first open day is the 24th.
      await app.query("UPDATE company_settings SET closed_through = '2026-11-23' WHERE company_id = $1", [company.id]);
      expect((await kit.options(driver.cookie)).earliestDate).toBe("2026-11-24");
      await kit.refused(await kit.postExpense(driver.cookie, kit.expenseBody(food, { docDate: "2026-11-23" })), 409, "period_closed");
      await kit.ok(await kit.postExpense(driver.cookie, kit.expenseBody(food, { docDate: "2026-11-24" })), 201);
    });

    it("a driver who is not on the road dates an expense three days back at most", async () => {
      const home = await kit.newDriver(company, "Дома");
      const other = await kit.categoryId(company, "Другое");
      const fresh = await kit.newCompany("Days", RATES);
      const base = await kit.newDriver(fresh, "На базе");
      const freshOther = await kit.categoryId(fresh, "Другое");
      expect(await kit.options(base.cookie)).toMatchObject({ today: TODAY, earliestDate: "2026-11-23", trip: null });
      await kit.ok(await kit.postExpense(base.cookie, kit.expenseBody(freshOther, { docDate: "2026-11-23" })), 201);
      await kit.refused(await kit.postExpense(base.cookie, kit.expenseBody(freshOther, { docDate: "2026-11-22" })), 409, "date_too_early");
      // In the company of this block the period is closed through the 23rd, and that is the later bound.
      expect((await kit.options(home.cookie)).earliestDate).toBe("2026-11-24");
      await kit.refused(await kit.postExpense(home.cookie, kit.expenseBody(other, { docDate: "2026-11-23" })), 409, "period_closed");
    });
  });

  describe("the totals of a trip, step by step, against a hand calculation", () => {
    it("income, fuel in roubles, a border fee in tenge, food, an exchange, a correction and a cancellation", async () => {
      const company = await kit.newCompany("By hand", RATES);
      const driver = await kit.newDriver(company, "Рейсовый");
      const trip = await kit.newTrip(company, driver.id);
      const totals = async () => kit.tripTotals(company, trip.id);
      const say = (income: number, expenses: number, fx: number) => ({ incomeUsdMinor: String(income), expensesUsdMinor: String(expenses), salaryUsdMinor: "0", fxUsdMinor: String(fx), profitUsdMinor: String(income - expenses - fx) });
      const [diesel, border, food] = [await kit.categoryId(company, "Дизель"), await kit.categoryId(company, "Граница"), await kit.categoryId(company, "Питание")];

      expect(await totals()).toEqual(say(0, 0, 0));
      // An advance is no expense of the trip.
      await kit.issued(company, driver, { amountMinor: "250000", tripId: trip.id });
      expect(await totals()).toEqual(say(0, 0, 0));
      // A load of 3 000.00 dollars.
      await kit.newLoad(company, trip.id, { amountMinor: "300000" });
      expect(await totals()).toEqual(say(300000, 0, 0));
      // 600.00 dollars for 55 800.00 roubles at 95: 587.37 dollars, 12.63 lost.
      await kit.exchange(driver, { fromAmountMinor: "60000", toAmountMinor: "5580000" });
      expect(await totals()).toEqual(say(300000, 0, 1263));
      // Fuel: 38 000.00 roubles at 95 are 400.00.
      const fuel = await kit.spend(driver, diesel, { currency: "RUB", amountMinor: "3800000", litersMilli: "500000", odometerKm: 200000 });
      expect(await totals()).toEqual(say(300000, 40000, 1263));
      // A border fee: 20 000.00 tenge at 480 are 41.67.
      await kit.spend(driver, border, { currency: "KZT", amountMinor: "2000000" });
      expect(await totals()).toEqual(say(300000, 44167, 1263));
      // Food: 1 500.00 roubles are 15.79.
      const lunch = await kit.spend(driver, food, { currency: "RUB", amountMinor: "150000" });
      expect(await totals()).toEqual(say(300000, 45746, 1263));
      // The owner pays a toll of 25.00 dollars from the cash desk.
      await kit.ok(await postJson(app, "/api/cash/expenses", { ...deskBody(trip.id, await kit.categoryId(company, "Платные дороги"), { amountMinor: "2500" }), expenseId: uuid() }, company.owner), 201);
      expect(await totals()).toEqual(say(300000, 48246, 1263));
      // The fuel was 39 000.00 roubles: 410.53.
      const edit = kit.expenseEdit(fuel, { amountMinor: "3900000" });
      await kit.ok(await kit.putExpense(driver.cookie, fuel.id, edit));
      expect(await totals()).toEqual(say(300000, 49299, 1263));
      // The lunch is cancelled.
      await kit.ok(await kit.cancelExpense(driver.cookie, lunch.id, lunch.documentId));
      expect(await totals()).toEqual(say(300000, 47720, 1263));

      // The wallet, by hand: 2 500.00 − 600.00 dollars; 55 800.00 − 39 000.00 roubles; −20 000.00 tenge.
      expect((await kit.myWallet(driver.cookie)).wallet.balances.map((balance) => [balance.currency, balance.amountMinor, balance.usdMinor])).toEqual([
        ["USD", "190000", "190000"],
        ["KZT", "-2000000", "-4167"],
        // 587.37 − 410.53.
        ["RUB", "1680000", "17684"],
      ]);
      // The list of the trip for the owner: three expenses that stand, two of them from the wallet.
      const detail = await kit.tripDetail(company, trip.id);
      expect(detail.expenses.map((expense) => [expense.category.nameRu, expense.paidFrom, expense.driver?.id ?? null, expense.usdMinor])).toEqual([
        ["Граница", "wallet", driver.id, "4167"],
        ["Платные дороги", "cash", null, "2500"],
        ["Дизель", "wallet", driver.id, "41053"],
      ]);
      expect(detail.exchanges.map((exchange) => exchange.fxUsdMinor)).toEqual(["1263"]);
      await kit.checkInvariant(company.id);
      expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [company.id])).toEqual([{ usd: "0" }]);
    });
  });

  describe("the driver corrects and cancels his own expense", () => {
    let company: Company;
    let driver: Driver;
    let trip: { id: number; number: number; truckId: number; plate: string };
    let food: number;
    let diesel: number;
    let tyres: number;
    let other: number;

    beforeAll(async () => {
      company = await kit.newCompany("Own", RATES);
      driver = await kit.newDriver(company, "Правит своё");
      app.setNow(noonOf("2026-11-24"));
      trip = await kit.newTrip(company, driver.id);
      app.setNow(NOON);
      food = await kit.categoryId(company, "Питание");
      diesel = await kit.categoryId(company, "Дизель");
      tyres = await kit.categoryId(company, "Шины");
      other = await kit.categoryId(company, "Другое");
    });

    it("the amount and the currency: the old document is reversed, a new one is written, the expense keeps its id", async () => {
      const body = await kit.spend(driver, food, { amountMinor: "1200" });
      const edit = kit.expenseEdit(body, { currency: "RUB", amountMinor: "190000" });
      const answer = await kit.ok<{ expense: MyExpense }>(await kit.putExpense(driver.cookie, body.id, edit));

      expect(answer.expense).toMatchObject({ id: body.id, documentId: edit.documentId, currency: "RUB", amountMinor: "190000", usdMinor: "2000", editable: true });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: true, replaced_by: edit.documentId });
      expect(await kit.documentOf(edit.documentId)).toMatchObject({ kind: "driver_expense", trip_id: trip.id, truck_id: trip.truckId, created_by: driver.userId });
      expect(await kit.expenseRow(body.id)).toMatchObject({ document_id: edit.documentId, paid_from: "wallet", driver_id: driver.id, currency_code: "RUB", amount_minor: "190000", trip_id: trip.id });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["-190000", "-2000"], USD: ["0", "0"] });
      expect((await kit.myExpenses(driver.cookie)).expenses.map((expense) => [expense.id, expense.documentId])).toEqual([[body.id, edit.documentId]]);
      // The history keeps what the expense said before.
      const history = await app.query<{ before: { amount_minor: number } | null }>("SELECT before FROM audit_log WHERE table_name = 'expenses' AND row_id = $1 ORDER BY id", [body.id]);
      expect(history.map((row) => row.before?.amount_minor ?? null)).toEqual([null, 1200]);

      // The same correction sent again writes nothing; another one under its id is refused; one that changes nothing writes nothing.
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);
      await kit.ok(await kit.putExpense(driver.cookie, body.id, edit));
      await kit.refused(await kit.putExpense(driver.cookie, body.id, { ...edit, amountMinor: "1" }), 409, "id_conflict");
      await kit.ok(await kit.putExpense(driver.cookie, body.id, { ...edit, documentId: uuid(), currentDocumentId: edit.documentId }));
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, edit.documentId));
    });

    it("the litres and the odometer alone: the figures change beside the expense, and no document is written", async () => {
      const body = await kit.spend(driver, diesel, { litersMilli: "40000", odometerKm: 100000 });
      const documents = await kit.count("documents WHERE company_id = $1", [company.id]);

      const answer = await kit.ok<{ expense: MyExpense }>(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { litersMilli: "45500", odometerKm: 100200 })));

      expect(answer.expense).toMatchObject({ documentId: body.documentId, fuel: { litersMilli: "45500", odometerKm: 100200 } });
      expect(await kit.fuelRow(body.id)).toEqual({ liters_milli: "45500", odometer_km: 100200 });
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(documents);
      expect((await app.query("SELECT before ->> 'liters_milli' AS before, after ->> 'liters_milli' AS after FROM audit_log WHERE table_name = 'fuel_details' AND row_id = $1 ORDER BY id", [body.id])).at(-1)).toEqual({ before: "40000", after: "45500" });
      // The amount with them: one new document, and the fuel details stay with the expense.
      const edit = kit.expenseEdit(body, { amountMinor: "2000", litersMilli: "45500", odometerKm: 100200 });
      await kit.ok(await kit.putExpense(driver.cookie, body.id, edit));
      expect(await kit.fuelRow(body.id)).toEqual({ liters_milli: "45500", odometer_km: 100200 });
      expect(await kit.count("fuel_details WHERE expense_id = $1", [body.id])).toBe(1);
      // A fuel expense is not corrected without them.
      await kit.refused(await kit.putExpense(driver.cookie, body.id, { ...kit.expenseEdit(body, { currentDocumentId: edit.documentId }), litersMilli: undefined, odometerKm: undefined }), 400, "bad_request");
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, edit.documentId));
    });

    it("another category: the place and the proof are decided anew; fuel details that are no longer asked for stay as history", async () => {
      // Tyres: of the trip, with a photo. Then it was food: no proof. Then "other". Then fuel.
      const body = await kit.spend(driver, tyres);
      expect((await kit.expenseRow(body.id))!.proof_status).toBe("waiting");

      const toFood = kit.expenseEdit(body, { categoryId: food });
      expect((await kit.ok<{ expense: MyExpense }>(await kit.putExpense(driver.cookie, body.id, toFood))).expense).toMatchObject({ category: { id: food }, proofStatus: "not_required", scope: "trip" });
      expect((await kit.fullLines(toFood.documentId))[0]).toMatchObject({ account: "expense", category: food, trip: trip.id });

      const toFuel = kit.expenseEdit(body, { categoryId: diesel, currentDocumentId: toFood.documentId, litersMilli: "60000", odometerKm: 90000 });
      expect((await kit.ok<{ expense: MyExpense }>(await kit.putExpense(driver.cookie, body.id, toFuel))).expense).toMatchObject({ category: { id: diesel }, proofStatus: "waiting", fuel: { litersMilli: "60000", odometerKm: 90000 } });

      // Back to food: the litres must not be sent, the row stays in the table and is not shown.
      await kit.refused(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { categoryId: food, currentDocumentId: toFuel.documentId, litersMilli: "60000", odometerKm: 90000 })), 400, "bad_request");
      const back = kit.expenseEdit(body, { categoryId: food, currentDocumentId: toFuel.documentId });
      expect((await kit.ok<{ expense: MyExpense }>(await kit.putExpense(driver.cookie, body.id, back))).expense).toMatchObject({ category: { id: food }, fuel: null, hasFuelFields: false, proofStatus: "not_required" });
      expect(await kit.fuelRow(body.id)).toEqual({ liters_milli: "60000", odometer_km: 90000 });
      expect((await kit.tripDetail(company, trip.id)).expenses.find((expense) => expense.id === body.id)!.fuel).toBeNull();
      // A category he may not pick is refused for a correction as for a new expense.
      await kit.refused(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { categoryId: await kit.categoryId(company, "Страховка"), currentDocumentId: back.documentId })), 409, "category_not_allowed");
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, back.documentId));
    });

    it("the day: within the trip, and valued at the rate of the new day", async () => {
      const body = await kit.spend(driver, food, { currency: "RUB", amountMinor: "950000" });
      const edit = kit.expenseEdit(body, { docDate: "2026-11-25" });
      await kit.ok(await kit.putExpense(driver.cookie, body.id, edit));
      expect(await kit.documentOf(edit.documentId)).toMatchObject({ doc_date: "2026-11-25", value_date: "2026-11-25" });
      expect((await kit.fullLines(edit.documentId))[0]).toMatchObject({ rate: "100.00000000", usd: "9500" });
      await kit.refused(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { docDate: "2026-11-23", currentDocumentId: edit.documentId })), 409, "date_too_early");
      await kit.refused(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { docDate: "2026-11-27", currentDocumentId: edit.documentId })), 409, "future_date");
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, edit.documentId));
    });

    it("a cancellation: the wallet and the trip are as before, the expense leaves the lists, and it is cancelled once", async () => {
      const before = { wallet: await kit.totals(company.id, "driver_wallet", driver.id), trip: await kit.tripTotals(company, trip.id) };
      const body = await kit.spend(driver, diesel, { amountMinor: "7700", litersMilli: "70000", odometerKm: 123456 });

      const answer = await kit.ok<{ expense: MyExpense }>(await kit.cancelExpense(driver.cookie, body.id, body.documentId));

      expect(answer.expense).toMatchObject({ id: body.id, cancelled: true, editable: false });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: true, replaced_by: null });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual(before.wallet);
      expect(await kit.tripTotals(company, trip.id)).toEqual(before.trip);
      expect((await kit.myExpenses(driver.cookie)).expenses.map((expense) => expense.id)).not.toContain(body.id);
      expect((await kit.tripDetail(company, trip.id)).expenses.map((expense) => expense.id)).not.toContain(body.id);
      expect((await kit.movementsOf(driver.cookie)).map((movement) => movement.expenseId)).not.toContain(body.id);
      // Nothing is deleted: the expense and its fuel details stay, the expense pointing at its hidden document.
      expect((await kit.expenseRow(body.id))!.document_id).toBe(body.documentId);
      expect(await kit.fuelRow(body.id)).toEqual({ liters_milli: "70000", odometer_km: 123456 });
      // Pressed twice, cancelled once; and a cancelled expense is not corrected.
      const reversals = await kit.count("documents WHERE company_id = $1 AND kind = 'reversal'", [company.id]);
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, body.documentId));
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'reversal'", [company.id])).toBe(reversals);
      await kit.refused(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { amountMinor: "1" })), 409, "already_hidden");
    });

    it("only what his form showed: an expense corrected since is not corrected or cancelled unseen", async () => {
      const body = await kit.spend(driver, food, { amountMinor: "5000" });
      // The admin corrects 50.00 into 500.00 while the driver's form is open.
      const admin = deskBody(trip.id, food, { amountMinor: "50000" });
      await kit.ok(await correct(company.admin, body.id, admin));

      await kit.refused(await kit.putExpense(driver.cookie, body.id, kit.expenseEdit(body, { amountMinor: "5500" })), 409, "changed");
      await kit.refused(await kit.cancelExpense(driver.cookie, body.id, body.documentId), 409, "changed");
      expect(await kit.expenseRow(body.id)).toMatchObject({ document_id: admin.id, amount_minor: "50000" });
      // He reads it again, and then he may.
      const shown = (await kit.myExpenses(driver.cookie)).expenses.find((expense) => expense.id === body.id)!;
      expect(shown).toMatchObject({ documentId: admin.id, amountMinor: "50000" });
      await kit.ok(await kit.cancelExpense(driver.cookie, body.id, shown.documentId));
    });

    it("two changes of one expense at the same moment go one after the other: one is written, the other is told the expense has changed", async () => {
      for (let round = 0; round < 6; round++) {
        const body = await kit.spend(driver, food, { amountMinor: "1000" });
        const [first, second] = [kit.expenseEdit(body, { amountMinor: "1100" }), kit.expenseEdit(body, { amountMinor: "1200" })];
        // Two corrections from two forms that showed the same document; on odd rounds the second is the admin's.
        const answers = await Promise.all([
          kit.putExpense(driver.cookie, body.id, first),
          round % 2 === 0 ? kit.putExpense(driver.cookie, body.id, second) : correct(company.admin, body.id, deskBody(trip.id, food, { id: second.documentId, amountMinor: "1200" })),
        ]);
        const row = (await kit.expenseRow(body.id))!;
        if (round % 2 === 0) {
          expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
          await kit.refused(answers.find((answer) => answer.status === 409)!, 409, "changed");
          expect([first.documentId, second.documentId]).toContain(row.document_id);
        } else {
          // The admin is not held to what a form showed: his correction is written whichever came first; the driver's
          // is written only if it came first.
          expect(answers[1]!.status).toBe(200);
          if (answers[0]!.status !== 200) await kit.refused(answers[0]!, 409, "changed");
          expect(row.document_id).toBe(second.documentId);
        }
        // Whatever the order, the wallet says what the expense says, and one version stands.
        expect(await kit.count("documents d JOIN expenses e ON e.id = $1 WHERE d.id = ANY($2::uuid[]) AND d.hidden_at IS NULL", [body.id, [body.documentId, first.documentId, second.documentId]])).toBe(1);
        expect((await kit.fullLines(row.document_id))[1]).toMatchObject({ account: "driver_wallet", amount: `-${row.amount_minor}` });
        // A cancellation and a correction at the same moment: cancelled in the end, or corrected and still standing.
        const third = kit.expenseEdit(body, { amountMinor: "1300", currentDocumentId: row.document_id });
        const [cancelled, corrected] = await Promise.all([kit.cancelExpense(driver.cookie, body.id, row.document_id), kit.putExpense(driver.cookie, body.id, third)]);
        const after = (await kit.expenseRow(body.id))!;
        const hidden = (await kit.documentOf(after.document_id))!.hidden;
        if (cancelled.status === 200) {
          expect(hidden).toBe(true);
          if (corrected.status !== 200) await kit.refused(corrected, 409, "already_hidden");
        } else {
          await kit.refused(cancelled, 409, "changed");
          expect(corrected.status).toBe(200);
          expect(hidden).toBe(false);
          await kit.ok(await kit.cancelExpense(driver.cookie, body.id, after.document_id));
        }
      }
      await kit.checkInvariant(company.id);
      expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [company.id])).toEqual([{ usd: "0" }]);
    });

    it("never another driver's: it answers as one that does not exist, to a correction, a cancellation and the list", async () => {
      const colleague = await kit.newDriver(company, "Коллега");
      await kit.newTrip(company, colleague.id);
      const theirs = await kit.spend(colleague, food, { amountMinor: "3300" });
      const missing = uuid();

      for (const send of [(id: string) => kit.putExpense(driver.cookie, id, kit.expenseEdit(theirs, { amountMinor: "1" })), (id: string) => kit.cancelExpense(driver.cookie, id, theirs.documentId)]) {
        const answers = [await send(theirs.id), await send(missing)];
        const bodies = await Promise.all(answers.map((answer) => answer.text()));
        expect(answers.map((answer) => answer.status)).toEqual([404, 404]);
        expect(bodies[0]).toBe(bodies[1]);
        expect(JSON.parse(bodies[0]!)).toEqual({ error: "not_found" });
        expect(answers[0]!.headers.get("content-type")).toBe(answers[1]!.headers.get("content-type"));
      }
      expect(await kit.expenseRow(theirs.id)).toMatchObject({ document_id: theirs.documentId, amount_minor: "3300" });
      expect(await kit.documentOf(theirs.documentId)).toMatchObject({ hidden: false });
      // Nor is it in his lists, whatever he asks for.
      expect((await kit.myExpenses(driver.cookie)).expenses.map((expense) => expense.id)).not.toContain(theirs.id);
      const theirTrip = (await kit.expenseRow(theirs.id))!.trip_id;
      expect((await kit.myExpenses(driver.cookie, `?tripId=${theirTrip}`)).expenses).toEqual([]);
      await kit.refused(await get(app, `/api/me/expenses?driverId=${colleague.id}`, driver.cookie), 400, "bad_request");
      // An expense of the cash desk on his own trip is not his either.
      const desk = { ...deskBody(trip.id, await kit.categoryId(company, "Платные дороги")), expenseId: uuid() };
      await kit.ok(await postJson(app, "/api/cash/expenses", desk, company.owner), 201);
      await kit.refused(await kit.cancelExpense(driver.cookie, desk.expenseId, desk.id), 404, "not_found");
      await kit.refused(await kit.putExpense(driver.cookie, desk.expenseId, kit.expenseEdit(kit.expenseBody(food), { currentDocumentId: desk.id })), 404, "not_found");
      expect((await kit.myExpenses(driver.cookie)).expenses.map((expense) => expense.id)).not.toContain(desk.expenseId);
      // Not even once the colleague has cancelled his own (a cancelled expense of one's own would answer 200).
      await kit.ok(await kit.cancelExpense(colleague.cookie, theirs.id, theirs.documentId));
      await kit.refused(await kit.cancelExpense(driver.cookie, theirs.id, theirs.documentId), 404, "not_found");
    });

    it("an expense outside a trip: for three days after its day, and not on the fourth", async () => {
      const home = await kit.newDriver(company, "Без рейса");
      const body = await kit.spend(home, other);
      expect(await kit.expenseRow(body.id)).toMatchObject({ scope: "company", trip_id: null });

      app.setNow(noonOf("2026-11-29"));
      expect((await kit.myExpenses(home.cookie)).expenses[0]).toMatchObject({ id: body.id, editable: true });
      const edit = kit.expenseEdit(body, { amountMinor: "1500" });
      await kit.ok(await kit.putExpense(home.cookie, body.id, edit));

      app.setNow(noonOf("2026-11-30"));
      expect((await kit.myExpenses(home.cookie)).expenses[0]).toMatchObject({ id: body.id, editable: false });
      await kit.refused(await kit.putExpense(home.cookie, body.id, kit.expenseEdit(body, { amountMinor: "1700", currentDocumentId: edit.documentId })), 409, "locked");
      await kit.refused(await kit.cancelExpense(home.cookie, body.id, edit.documentId), 409, "locked");
      app.setNow(NOON);
      expect(await kit.documentOf(edit.documentId)).toMatchObject({ hidden: false });
    });

    it("an expense of a trip: until the driver closes the trip, and not after", async () => {
      const closer = await kit.newDriver(company, "Закрывает");
      const closing = await kit.newTrip(company, closer.id);
      const body = await kit.spend(closer, food);
      const tied = await kit.spend(closer, tyres);
      expect((await kit.myExpenses(closer.cookie)).expenses.map((expense) => expense.editable)).toEqual([true, true]);

      await kit.closeTrip(closing.id);

      expect((await kit.myExpenses(closer.cookie)).expenses.map((expense) => expense.editable)).toEqual([false, false]);
      for (const expense of [body, tied]) {
        await kit.refused(await kit.putExpense(closer.cookie, expense.id, kit.expenseEdit(expense, { amountMinor: "1" })), 409, "locked");
        await kit.refused(await kit.cancelExpense(closer.cookie, expense.id, expense.documentId), 409, "locked");
      }
      await kit.confirmTrip(closing.id);
      await kit.refused(await kit.cancelExpense(closer.cookie, body.id, body.documentId), 409, "locked");
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: false });
      // With no trip on the road, a category of a trip has nowhere to go.
      await kit.refused(await kit.postExpense(closer.cookie, kit.expenseBody(food)), 409, "no_trip");
      // His list of that trip is still his to read.
      expect((await kit.myExpenses(closer.cookie, `?tripId=${closing.id}`)).expenses.map((expense) => expense.id).sort()).toEqual([body.id, tied.id].sort());
    });

    it("the list pages, newest first, and a trip narrows it", async () => {
      const lister = await kit.newDriver(company, "Много");
      const listed = await kit.newTrip(company, lister.id);
      const made: ExpenseBody[] = [];
      for (let index = 0; index < 5; index++) made.push(await kit.spend(lister, food, { amountMinor: String(100 + index) }));
      const outside = await kit.newCategory(company, { scopeTrip: false, scopeCompany: true });
      const office = await kit.spend(lister, outside);

      const first = await kit.myExpenses(lister.cookie, "?limit=4");
      expect(first.expenses.map((expense) => expense.id)).toEqual([office.id, made[4]!.id, made[3]!.id, made[2]!.id]);
      const second = await kit.myExpenses(lister.cookie, `?limit=4&before=${first.nextBefore}`);
      expect(second.expenses.map((expense) => expense.id)).toEqual([made[1]!.id, made[0]!.id]);
      expect(second.nextBefore).toBeNull();
      expect((await kit.myExpenses(lister.cookie, `?tripId=${listed.id}`)).expenses).toHaveLength(5);
      await kit.refused(await get(app, "/api/me/expenses?limit=500", lister.cookie), 400, "bad_request");
      await kit.refused(await get(app, "/api/me/expenses?before=2026-02-30:1", lister.cookie), 400, "bad_request");
    });
  });

  describe("the owner and the admin on an expense a driver paid", () => {
    let company: Company;
    let driver: Driver;
    let trip: { id: number; number: number; truckId: number; plate: string };
    let food: number;
    let tolls: number;
    let diesel: number;
    let other: number;

    beforeAll(async () => {
      company = await kit.newCompany("Desk", RATES);
      driver = await kit.newDriver(company, "Платил сам");
      trip = await kit.newTrip(company, driver.id);
      food = await kit.categoryId(company, "Питание");
      tolls = await kit.categoryId(company, "Платные дороги");
      diesel = await kit.categoryId(company, "Дизель");
      other = await kit.categoryId(company, "Другое");
    });

    it("the admin corrects it through the route of the cash desk: it stays paid from the wallet of its driver", async () => {
      const body = await kit.spend(driver, food, { amountMinor: "4000" });
      // The admin moves it to "tolls" and makes it 45.00.
      const edit = deskBody(trip.id, tolls, { amountMinor: "4500" });
      const answer = await kit.ok<{ operation: Operation }>(await correct(company.admin, body.id, edit));

      // What it did to the wallet, with the driver named.
      expect(answer.operation).toMatchObject({ id: edit.id, kind: "driver_expense", currency: "USD", amountMinor: "-4500", usdMinor: "-4500", expenseId: body.id, scope: "trip", driver: { id: driver.id, name: "Платил сам" }, trip: { id: trip.id }, hiddenAt: null });
      expect(await kit.expenseRow(body.id)).toMatchObject({ document_id: edit.id, doc_kind: "driver_expense", paid_from: "wallet", driver_id: driver.id, category_id: tolls, amount_minor: "4500", trip_id: trip.id });
      expect(await kit.documentOf(edit.id)).toMatchObject({ kind: "driver_expense", created_by: company.adminUserId });
      expect(await kit.fullLines(edit.id)).toEqual([
        { account: "expense", currency: "USD", amount: "4500", rate: "1.00000000", usd: "4500", driver: driver.id, trip: trip.id, truck: trip.truckId, load: null, category: tolls },
        { account: "driver_wallet", currency: "USD", amount: "-4500", rate: "1.00000000", usd: "-4500", driver: driver.id, trip: null, truck: null, load: null, category: null },
      ]);
      // The cash desk did not move, and the wallet says 45.00.
      expect(await kit.totals(company.id, "cash")).toEqual({});
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ USD: ["-4500", "-4500"] });
      // The driver sees the correction as his own expense, and the form he had open is stale.
      expect((await kit.myExpenses(driver.cookie)).expenses[0]).toMatchObject({ id: body.id, documentId: edit.id, amountMinor: "4500", category: { id: tolls } });
      // The same correction again writes nothing; the history shows both versions, to the owner as well.
      await kit.ok(await correct(company.admin, body.id, edit));
      const history = await kit.ok<{ versions: Operation[] }>(await get(app, `/api/cash/documents/${edit.id}/history`, company.owner));
      expect(history.versions.map((version) => [version.id, version.kind, version.amountMinor, version.hiddenAt === null])).toEqual([
        [body.documentId, "driver_expense", "-4000", false],
        [edit.id, "driver_expense", "-4500", true],
      ]);
    });

    it("a correction does not turn it into an expense of the cash desk, nor change its driver", async () => {
      const body = await kit.spend(driver, food);
      // The route takes no "paid from" and no driver.
      await kit.refused(await correct(company.admin, body.id, { ...deskBody(trip.id, food), paidFrom: "cash" }), 400, "bad_request");
      await kit.refused(await correct(company.admin, body.id, { ...deskBody(trip.id, food), driverId: driver.id }), 400, "bad_request");
      // A trip of another driver is not a trip this expense can go to.
      const colleague = await kit.newDriver(company, "Чужой рейс");
      const theirs = await kit.newTrip(company, colleague.id);
      await kit.refused(await correct(company.admin, body.id, deskBody(theirs.id, food)), 409, "trip_mismatch");
      expect(await kit.expenseRow(body.id)).toMatchObject({ document_id: body.documentId, paid_from: "wallet", driver_id: driver.id, trip_id: trip.id });
      // And an expense of the cash desk stays one of the cash desk: no fuel fields, no wallet.
      const desk = { ...deskBody(trip.id, tolls), expenseId: uuid() };
      await kit.ok(await postJson(app, "/api/cash/expenses", desk, company.owner), 201);
      await kit.refused(await correct(company.owner, desk.expenseId, { ...deskBody(trip.id, tolls), litersMilli: "1000", odometerKm: 5 }), 400, "bad_request");
      const again = deskBody(trip.id, tolls, { amountMinor: "2000" });
      expect((await kit.ok<{ operation: Operation }>(await correct(company.owner, desk.expenseId, again))).operation).toMatchObject({ kind: "cash_expense", amountMinor: "-2000", driver: null });
      expect(await kit.expenseRow(desk.expenseId)).toMatchObject({ paid_from: "cash", driver_id: null, doc_kind: "cash_expense" });
    });

    it("the admin may move it to the truck or to the company, and back to a trip of the same driver", async () => {
      const body = await kit.spend(driver, other, { amountMinor: "600" });
      expect((await kit.expenseRow(body.id))!.scope).toBe("trip");

      const toTruck = { id: uuid(), docDate: TODAY, categoryId: other, scope: "truck", truckId: trip.truckId, currency: "USD", amountMinor: "600" };
      await kit.ok(await correct(company.admin, body.id, toTruck));
      expect(await kit.expenseRow(body.id)).toMatchObject({ scope: "truck", trip_id: null, truck_id: trip.truckId, driver_id: driver.id });
      expect((await kit.fullLines(toTruck.id))[0]).toMatchObject({ account: "expense", trip: null, truck: trip.truckId, driver: driver.id });

      const toCompany = { id: uuid(), docDate: TODAY, categoryId: other, scope: "company", currency: "USD", amountMinor: "600" };
      await kit.ok(await correct(company.admin, body.id, toCompany));
      expect(await kit.expenseRow(body.id)).toMatchObject({ scope: "company", trip_id: null, truck_id: null });

      const back = deskBody(trip.id, other, { amountMinor: "600" });
      await kit.ok(await correct(company.admin, body.id, back));
      expect(await kit.expenseRow(body.id)).toMatchObject({ scope: "trip", trip_id: trip.id, truck_id: trip.truckId, paid_from: "wallet" });
      // A category that is not tied to where it is put is refused.
      await kit.refused(await correct(company.admin, body.id, { id: uuid(), docDate: TODAY, categoryId: food, scope: "company", currency: "USD", amountMinor: "600" }), 409, "category_not_allowed");
    });

    it("the driver while his trip is on the road, the admin always, the owner never: for a correction and a cancellation", async () => {
      const closer = await kit.newDriver(company, "Закрывает рейс");
      const closing = await kit.newTrip(company, closer.id);
      const first = await kit.spend(closer, food, { amountMinor: "1000" });
      const second = await kit.spend(closer, food, { amountMinor: "2000" });
      const third = await kit.spend(closer, food, { amountMinor: "3000" });
      const standing = async () => [await kit.expenseRow(first.id), await kit.expenseRow(second.id), await kit.expenseRow(third.id)].map((row) => [row!.document_id, row!.amount_minor]);

      // On the road: the driver corrects and cancels his own; the owner reads and is refused both, and nothing is written.
      const own = kit.expenseEdit(first, { amountMinor: "1050" });
      await kit.ok(await kit.putExpense(closer.cookie, first.id, own));
      await kit.refused(await correct(company.owner, first.id, deskBody(closing.id, food, { amountMinor: "1100" })), 403, "forbidden");
      await kit.refused(await cancelDocument(company.owner, second.documentId), 403, "forbidden");
      expect(await standing()).toEqual([
        [own.documentId, "1050"],
        [second.documentId, "2000"],
        [third.documentId, "3000"],
      ]);
      expect((await kit.expenses(company.owner, `?tripId=${closing.id}`)).totals).toEqual({ count: 3, usdMinor: "6050" });
      expect(await kit.ok<{ versions: Operation[] }>(await get(app, `/api/cash/documents/${own.documentId}/history`, company.owner))).toMatchObject({ versions: [{ id: first.documentId }, { id: own.documentId }] });

      // The driver closed the trip: he may not any more, and neither may the owner. Only the admin.
      await kit.closeTrip(closing.id);
      await kit.refused(await kit.putExpense(closer.cookie, first.id, kit.expenseEdit({ ...first, documentId: own.documentId }, { amountMinor: "1060" })), 409, "locked");
      await kit.refused(await kit.cancelExpense(closer.cookie, first.id, own.documentId), 409, "locked");
      await kit.refused(await correct(company.owner, first.id, deskBody(closing.id, food, { amountMinor: "1100" })), 403, "forbidden");
      await kit.refused(await cancelDocument(company.owner, second.documentId), 403, "forbidden");
      expect(await kit.tripTotals(company, closing.id)).toMatchObject({ expensesUsdMinor: "6050" });
      const closed = deskBody(closing.id, food, { amountMinor: "1100" });
      await kit.ok(await correct(company.admin, first.id, closed));
      await kit.ok(await cancelDocument(company.admin, second.documentId));
      expect(await kit.tripTotals(company, closing.id)).toMatchObject({ expensesUsdMinor: "4100" });

      // The owner confirmed it: still only the admin.
      await kit.confirmTrip(closing.id);
      await kit.refused(await kit.cancelExpense(closer.cookie, third.id, third.documentId), 409, "locked");
      await kit.refused(await correct(company.owner, first.id, deskBody(closing.id, food, { amountMinor: "1200" })), 403, "forbidden");
      await kit.refused(await cancelDocument(company.owner, third.documentId), 403, "forbidden");
      // An earlier version of a corrected expense and a cancelled one are no more his to touch than one that stands.
      await kit.refused(await cancelDocument(company.owner, first.documentId), 403, "forbidden");
      await kit.refused(await cancelDocument(company.owner, second.documentId), 403, "forbidden");
      expect(await kit.tripTotals(company, closing.id)).toMatchObject({ expensesUsdMinor: "4100" });

      const byAdmin = deskBody(closing.id, food, { amountMinor: "1300" });
      await kit.ok(await correct(company.admin, first.id, byAdmin));
      await kit.ok(await cancelDocument(company.admin, third.documentId));
      expect(await kit.tripTotals(company, closing.id)).toMatchObject({ expensesUsdMinor: "1300" });
      expect(await kit.totals(company.id, "driver_wallet", closer.id)).toEqual({ USD: ["-1300", "-1300"] });
      // An expense of the cash desk on a confirmed trip: the owner is told where the trip stands, the admin records it.
      await kit.refused(await postJson(app, "/api/cash/expenses", { ...deskBody(closing.id, tolls), expenseId: uuid() }, company.owner), 409, "wrong_status");
      const late = { ...deskBody(closing.id, tolls), expenseId: uuid() };
      await kit.ok(await postJson(app, "/api/cash/expenses", late, company.admin), 201);
      await kit.ok(await cancelDocument(company.admin, late.id));
      // The office and a driver are not let into the routes of the cash desk at all.
      await kit.refused(await correct(company.office, first.id, deskBody(closing.id, food)), 403, "forbidden");
      await kit.refused(await cancelDocument(closer.cookie, byAdmin.id), 403, "forbidden");
    });

    it("the owner changes nothing of an expense a driver paid outside a trip either; what he entered himself stays his", async () => {
      const atBase = await kit.newDriver(company, "На базе платил");
      const body = await kit.spend(atBase, other, { amountMinor: "700" });
      expect(await kit.expenseRow(body.id)).toMatchObject({ scope: "company", trip_id: null, paid_from: "wallet" });

      const edit = { id: uuid(), docDate: TODAY, categoryId: other, scope: "company", currency: "USD", amountMinor: "750" };
      await kit.refused(await correct(company.owner, body.id, edit), 403, "forbidden");
      await kit.refused(await cancelDocument(company.owner, body.documentId), 403, "forbidden");
      expect(await kit.expenseRow(body.id)).toMatchObject({ document_id: body.documentId, amount_minor: "700" });
      expect(await kit.documentOf(body.documentId)).toMatchObject({ hidden: false, replaced_by: null });
      // An expense that is not there is no expense, whoever asks: the refusal says nothing of what exists.
      await kit.refused(await correct(company.owner, uuid(), edit), 404, "not_found");
      await kit.refused(await cancelDocument(company.owner, uuid()), 404, "not_found");

      // The driver, within his three days, and the admin, always.
      await kit.ok(await kit.putExpense(atBase.cookie, body.id, kit.expenseEdit(body, { amountMinor: "720" })));
      await kit.ok(await correct(company.admin, body.id, edit));
      await kit.ok(await cancelDocument(company.admin, edit.id));

      // What the owner entered himself, from the cash desk, he corrects and cancels as before.
      const desk = { ...deskBody(trip.id, tolls), expenseId: uuid() };
      await kit.ok(await postJson(app, "/api/cash/expenses", desk, company.owner), 201);
      const mine = deskBody(trip.id, tolls, { amountMinor: "2100" });
      await kit.ok(await correct(company.owner, desk.expenseId, mine));
      await kit.ok(await cancelDocument(company.owner, mine.id));
    });

    it("a cancellation by the admin names the document: an earlier version of a corrected expense is hidden already", async () => {
      const body = await kit.spend(driver, food, { amountMinor: "900" });
      const edit = deskBody(trip.id, food, { amountMinor: "950" });
      await kit.ok(await correct(company.admin, body.id, edit));

      await kit.refused(await cancelDocument(company.admin, body.documentId), 409, "already_hidden");
      const cancelled = await kit.ok<{ operation: Operation }>(await cancelDocument(company.admin, edit.id));
      expect(cancelled.operation).toMatchObject({ id: edit.id, kind: "driver_expense", expenseId: body.id });
      expect(cancelled.operation.hiddenAt).not.toBeNull();
      await kit.refused(await cancelDocument(company.admin, edit.id), 409, "already_hidden");
      await kit.refused(await correct(company.admin, body.id, deskBody(trip.id, food)), 409, "already_hidden");
      // An exchange is not a document of these routes.
      const exchange = await kit.exchange(driver);
      await kit.refused(await cancelDocument(company.admin, exchange.documentId), 404, "not_found");
      await kit.refused(await get(app, `/api/cash/documents/${exchange.documentId}/history`, company.admin), 404, "not_found");
    });

    it("the category \"other\": a list for the admin alone, and moving an expense out of it keeps its fuel details", async () => {
      const [plain, fuelled] = [await kit.spend(driver, other, { amountMinor: "700" }), await kit.spend(driver, diesel, { amountMinor: "8000", litersMilli: "80000", odometerKm: 55555 })];
      // The driver had no right entry for the fuel, and the admin moved it to "other" by mistake.
      await kit.ok(await correct(company.admin, fuelled.id, deskBody(trip.id, other, { amountMinor: "8000" })));

      const list = await kit.expenses(company.admin, "?other=1");
      expect(list.expenses.map((expense) => expense.id)).toEqual(expect.arrayContaining([plain.id, fuelled.id]));
      expect(list.expenses.every((expense) => expense.category.systemCode === "other")).toBe(true);
      // In "other" the fuel details are not shown, and they are still there.
      expect(list.expenses.find((expense) => expense.id === fuelled.id)!.fuel).toBeNull();
      expect(await kit.fuelRow(fuelled.id)).toEqual({ liters_milli: "80000", odometer_km: 55555 });
      await kit.refused(await get(app, "/api/expenses?other=1", company.owner), 403, "forbidden");

      // The admin moves it where it belongs: the litres come back with it, untouched, without being typed again.
      const moved = deskBody(trip.id, diesel, { amountMinor: "8000" });
      await kit.ok(await correct(company.admin, fuelled.id, moved));
      expect(await kit.fuelRow(fuelled.id)).toEqual({ liters_milli: "80000", odometer_km: 55555 });
      expect(await kit.count("fuel_details WHERE expense_id = $1", [fuelled.id])).toBe(1);
      const shown = (await kit.expenses(company.owner, `?driverId=${driver.id}&categoryId=${diesel}`)).expenses.find((expense) => expense.id === fuelled.id)!;
      expect(shown).toMatchObject({ documentId: moved.id, category: { id: diesel, systemCode: null }, fuel: { litersMilli: "80000", odometerKm: 55555 }, proofStatus: "waiting", paidFrom: "wallet", driver: { id: driver.id } });
      expect((await kit.expenses(company.admin, "?other=1")).expenses.map((expense) => expense.id)).not.toContain(fuelled.id);

      // An expense that never had litres needs them to become fuel: the admin types them.
      await kit.refused(await correct(company.admin, plain.id, deskBody(trip.id, diesel, { amountMinor: "700" })), 409, "fuel_required");
      await kit.refused(await correct(company.admin, plain.id, deskBody(trip.id, diesel, { amountMinor: "700", litersMilli: "7000" })), 400, "bad_request");
      const typed = deskBody(trip.id, diesel, { amountMinor: "700", litersMilli: "7000", odometerKm: 55600 });
      await kit.ok(await correct(company.admin, plain.id, typed));
      expect(await kit.fuelRow(plain.id)).toEqual({ liters_milli: "7000", odometer_km: 55600 });
      expect((await kit.expenseRow(plain.id))!.proof_status).toBe("waiting");
      // And litres are not said of an expense whose category does not ask for them.
      await kit.refused(await correct(company.admin, plain.id, deskBody(trip.id, food, { amountMinor: "700", litersMilli: "7000", odometerKm: 55600 })), 400, "bad_request");
    });

    it("\"other\" with the fuel fields switched on: the driver's litres follow the expense to the category the admin moves it to", async () => {
      const fresh = await kit.newCompany("Other with fuel", RATES);
      const fuelDriver = await kit.newDriver(fresh, "Другое с литрами");
      const road = await kit.newTrip(fresh, fuelDriver.id);
      const [freshOther, freshDiesel] = [await kit.categoryId(fresh, "Другое"), await kit.categoryId(fresh, "Дизель")];
      await kit.ok(await kit.patchCategory(fresh, freshOther, { hasFuelFields: true }));

      const body = await kit.spend(fuelDriver, freshOther, { amountMinor: "6000", litersMilli: "61250", odometerKm: 77000 });
      expect((await kit.expenses(fresh.admin, "?other=1")).expenses).toMatchObject([{ id: body.id, fuel: { litersMilli: "61250", odometerKm: 77000 } }]);

      const moved = deskBody(road.id, freshDiesel, { amountMinor: "6000" });
      await kit.ok(await correct(fresh.admin, body.id, moved));

      expect(await kit.fuelRow(body.id)).toEqual({ liters_milli: "61250", odometer_km: 77000 });
      expect((await kit.expenses(fresh.admin, `?categoryId=${await kit.categoryId(fresh, "Топливо")}`)).expenses).toMatchObject([{ id: body.id, documentId: moved.id, fuel: { litersMilli: "61250", odometerKm: 77000 } }]);
      expect((await kit.expenses(fresh.admin, "?other=1")).expenses).toEqual([]);
      // Nothing was written to the fuel details by the move: one entry of history, the driver's.
      expect(await kit.count("audit_log WHERE table_name = 'fuel_details' AND row_id = $1", [body.id])).toBe(1);
    });

    it("the list of the owner: by driver, trip, truck, category, period and where the money came from", async () => {
      const fresh = await kit.newCompany("Lists", RATES);
      const [first, second] = [await kit.newDriver(fresh, "Первый"), await kit.newDriver(fresh, "Второй")];
      app.setNow(noonOf("2026-11-24"));
      const [one, two] = [await kit.newTrip(fresh, first.id), await kit.newTrip(fresh, second.id)];
      app.setNow(NOON);
      const [f, d, t, repair] = [await kit.categoryId(fresh, "Питание"), await kit.categoryId(fresh, "Дизель"), await kit.categoryId(fresh, "Платные дороги"), await kit.categoryId(fresh, "Ремонт")];
      const a = await kit.spend(first, f, { amountMinor: "1000", docDate: "2026-11-24" });
      const b = await kit.spend(first, d, { amountMinor: "2000", docDate: "2026-11-25", litersMilli: "1000", odometerKm: 1 });
      const c = await kit.spend(second, f, { amountMinor: "4000" });
      const desk = { ...deskBody(one.id, t, { amountMinor: "8000" }), expenseId: uuid() };
      await kit.ok(await postJson(app, "/api/cash/expenses", desk, fresh.owner), 201);
      const cancelled = await kit.spend(second, f, { amountMinor: "16000" });
      await kit.ok(await kit.cancelExpense(second.cookie, cancelled.id, cancelled.documentId));

      const ids = async (query: string) => (await kit.expenses(fresh.owner, query)).expenses.map((expense) => expense.id);
      // Everything that stands, newest first; the cancelled one is not there.
      expect(await ids("")).toEqual([desk.expenseId, c.id, b.id, a.id]);
      expect((await kit.expenses(fresh.owner)).totals).toEqual({ count: 4, usdMinor: "15000" });
      expect(await ids(`?driverId=${first.id}`)).toEqual([b.id, a.id]);
      expect((await kit.expenses(fresh.owner, `?driverId=${first.id}`)).totals).toEqual({ count: 2, usdMinor: "3000" });
      expect(await ids(`?tripId=${one.id}`)).toEqual([desk.expenseId, b.id, a.id]);
      expect(await ids(`?truckId=${two.truckId}`)).toEqual([c.id]);
      expect(await ids(`?categoryId=${f}`)).toEqual([c.id, a.id]);
      // A category takes its subcategories with it.
      expect(await ids(`?categoryId=${await kit.categoryId(fresh, "Топливо")}`)).toEqual([b.id]);
      expect(await ids(`?categoryId=${repair}`)).toEqual([]);
      expect(await ids("?paidFrom=wallet")).toEqual([c.id, b.id, a.id]);
      expect(await ids("?paidFrom=cash")).toEqual([desk.expenseId]);
      expect(await ids("?from=2026-11-25&to=2026-11-25")).toEqual([b.id]);
      expect(await ids("?to=2026-11-24")).toEqual([a.id]);
      expect(await ids(`?driverId=${first.id}&from=2026-11-25&paidFrom=wallet`)).toEqual([b.id]);
      // Page by page; the totals are of the whole list, not of the page.
      const page = await kit.expenses(fresh.owner, "?limit=3");
      expect(page.expenses.map((expense) => expense.id)).toEqual([desk.expenseId, c.id, b.id]);
      expect(page.totals).toEqual({ count: 4, usdMinor: "15000" });
      expect(await ids(`?limit=3&before=${page.nextBefore}`)).toEqual([a.id]);
      // What is no filter is refused.
      for (const query of ["?limit=500", "?from=2026-02-30", "?before=2026-02-30:1", "?paidFrom=bank", "?driverId=abc", "?clientId=1", "?other=yes"]) await kit.refused(await get(app, `/api/expenses${query}`, fresh.owner), 400, "bad_request");
      // The office has no screens: this one is closed to it too.
      await kit.refused(await get(app, "/api/expenses", fresh.office), 403, "forbidden");

      // Another company: its people see none of these, and change none of them.
      const stranger = await kit.newCompany("Stranger", RATES);
      expect((await kit.expenses(stranger.owner)).expenses).toEqual([]);
      expect((await kit.expenses(stranger.admin, `?driverId=${first.id}`)).totals).toEqual({ count: 0, usdMinor: "0" });
      expect((await kit.expenses(stranger.admin, "?other=1")).expenses).toEqual([]);
      await kit.refused(await correct(stranger.admin, a.id, { id: uuid(), docDate: TODAY, categoryId: await kit.categoryId(stranger, "Другое"), scope: "company", currency: "USD", amountMinor: "1" }), 404, "not_found");
      await kit.refused(await cancelDocument(stranger.admin, a.documentId), 404, "not_found");
      await kit.refused(await get(app, `/api/cash/documents/${a.documentId}/history`, stranger.admin), 404, "not_found");
      await kit.refused(await get(app, `/api/trips/${one.id}`, stranger.owner), 404, "not_found");
      expect(await kit.expenseRow(a.id)).toMatchObject({ document_id: a.documentId, amount_minor: "1000" });
      // A driver of the other company with the same id of a category gets nowhere either.
      const theirDriver = await kit.newDriver(stranger, "Чужой водитель");
      await kit.refused(await kit.postExpense(theirDriver.cookie, kit.expenseBody(f)), 404, "not_found");
      await kit.refused(await kit.cancelExpense(theirDriver.cookie, a.id, a.documentId), 404, "not_found");
      expect((await kit.myExpenses(theirDriver.cookie)).expenses).toEqual([]);
    });
  });

  describe("what the form is offered", () => {
    it("the categories of a driver with their subcategories and settings, the currencies in use, his trip, and the rates of the day", async () => {
      const company = await kit.newCompany("Options", RATES);
      const driver = await kit.newDriver(company, "Выбирает");
      const trip = await kit.newTrip(company, driver.id);
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code IN ('BYN', 'CNY', 'KGS')", [company.id]);

      const options = await kit.options(driver.cookie);

      expect(options).toMatchObject({ today: TODAY, earliestDate: TODAY, trip: { id: trip.id, number: trip.number, truckPlate: trip.plate, startedOn: TODAY, odometerStartKm: null, loads: [] } });
      expect(options.currencies.map((currency) => currency.code)).toEqual(["USD", "KZT", "RUB", "UZS"]);
      expect(options.currencies[0]).toEqual({ code: "USD", minorExponent: 2, nameRu: expect.any(String), nameUz: expect.any(String) });
      // The starting set as a driver on the road sees it: no insurance, no office, no salary.
      expect(options.categories.map((category) => [category.nameRu, category.subcategories.map((sub) => sub.nameRu)])).toEqual([
        ["Топливо", ["Дизель", "AdBlue"]],
        ["Ремонт", ["Двигатель", "Ходовая", "Тормоза", "Электрика", "Кузов и прицеп"]],
        ["Шины", []],
        ["Масло и фильтры", []],
        ["Дорога и граница", ["Платные дороги", "Граница", "Стоянка"]],
        ["Питание", []],
        ["Комиссия диспетчера", []],
        ["Штрафы", []],
        ["Другое", []],
      ]);
      const fuel = options.categories[0]!;
      expect(fuel.subcategories[0]).toEqual({ id: await kit.categoryId(company, "Дизель"), nameRu: "Дизель", nameUz: expect.any(String), scope: "trip", proof: "photo_or_video", hasFuelFields: true, hasLoadField: false, countries: [], noteRequired: false });
      // A category that has subcategories is a heading: it has no settings of its own in the answer.
      expect(Object.keys(fuel).sort()).toEqual(["id", "nameRu", "nameUz", "subcategories"]);
      expect(options.categories.find((category) => category.nameRu === "Комиссия диспетчера")).toMatchObject({ hasLoadField: true, scope: "trip", proof: "none" });
      // The reference rates of today, and of another day when asked: the form of an exchange shows them.
      expect(options.rates).toEqual({
        day: TODAY,
        rates: [
          { currency: "UZS", unitsPerUsd: "12800.00000000" },
          { currency: "KZT", unitsPerUsd: "480.00000000" },
          { currency: "RUB", unitsPerUsd: "95.00000000" },
        ],
      });
      expect((await kit.options(driver.cookie, "?day=2026-11-25")).rates).toMatchObject({ day: "2026-11-25", rates: [{ currency: "UZS", unitsPerUsd: "12500.00000000" }, { currency: "KZT" }, { currency: "RUB", unitsPerUsd: "100.00000000" }] });
      await kit.refused(await get(app, "/api/me/expense-options?day=2026-11-27", driver.cookie), 400, "bad_request");
      await kit.refused(await get(app, "/api/me/expense-options?day=2026-02-30", driver.cookie), 400, "bad_request");
      await kit.refused(await get(app, `/api/me/expense-options?driverId=${driver.id}`, driver.cookie), 400, "bad_request");

      // Not on the road: what is left is what the company carries.
      const home = await kit.newDriver(company, "Дома");
      const atBase = await kit.options(home.cookie);
      expect(atBase.trip).toBeNull();
      expect(atBase.categories.map((category) => [category.nameRu, "scope" in category ? category.scope : null])).toEqual([["Другое", "company"]]);
      // A subcategory that a driver may not pick is left out; a category left with none is left out with it.
      const road = await kit.categoryId(company, "Дорога и граница");
      for (const name of ["Платные дороги", "Граница"]) await kit.ok(await kit.patchCategory(company, await kit.categoryId(company, name), { allowDriver: false }));
      expect((await kit.options(driver.cookie)).categories.find((category) => category.id === road)!.subcategories.map((sub) => sub.nameRu)).toEqual(["Стоянка"]);
      await kit.ok(await kit.patchCategory(company, await kit.categoryId(company, "Стоянка"), { isActive: false }));
      expect((await kit.options(driver.cookie)).categories.map((category) => category.id)).not.toContain(road);
    });
  });

  describe("the odometer at the start of the trip", () => {
    it("the driver enters it once, while it is empty", async () => {
      const company = await kit.newCompany("Odometer", RATES);
      const driver = await kit.newDriver(company, "Одометр");
      const patch = (cookie: string, body: object) => patchJson(app, "/api/me/trip", body, cookie);

      // No trip on the road: nothing to enter it for.
      await kit.refused(await patch(driver.cookie, { odometerStartKm: 100 }), 409, "no_trip");
      const trip = await kit.newTrip(company, driver.id);
      expect((await kit.myDriver(driver.cookie)).trip).toMatchObject({ id: trip.id, odometerStartKm: null });

      for (const value of [-1, 10_000_000, 1.5, "412000", null]) await kit.refused(await patch(driver.cookie, { odometerStartKm: value }), 400, "bad_request");
      await kit.refused(await patch(driver.cookie, {}), 400, "bad_request");
      await kit.refused(await patch(driver.cookie, { odometerStartKm: 5, odometerEndKm: 9 }), 400, "bad_request");
      await kit.refused(await patch(driver.cookie, { odometerStartKm: 5, salaryMinor: "999999" }), 400, "bad_request");

      const answer = await kit.ok<{ trip: object }>(await patch(driver.cookie, { odometerStartKm: 412000 }));
      expect(answer.trip).toEqual({ id: trip.id, number: trip.number, truckPlate: trip.plate, startedOn: TODAY, odometerStartKm: 412000 });
      expect((await kit.myDriver(driver.cookie)).trip).toMatchObject({ odometerStartKm: 412000 });
      expect((await kit.tripDetail(company, trip.id)).trip.odometerStartKm).toBe(412000);
      // The history names him.
      expect((await app.query("SELECT user_id::int AS user_id, after ->> 'odometer_start_km' AS km FROM audit_log WHERE table_name = 'trips' AND row_id = $1 ORDER BY id DESC LIMIT 1", [String(trip.id)]))[0]).toEqual({ user_id: driver.userId, km: "412000" });

      // The same reading again is no news; another one is not his to overwrite.
      await kit.ok(await patch(driver.cookie, { odometerStartKm: 412000 }));
      await kit.refused(await patch(driver.cookie, { odometerStartKm: 412001 }), 409, "already_set");
      expect((await kit.tripDetail(company, trip.id)).trip.odometerStartKm).toBe(412000);
      // The owner corrects it, as before; the driver then sees what the owner wrote.
      await kit.ok(await patchJson(app, `/api/trips/${trip.id}`, { odometerStartKm: 412500 }, company.owner));
      expect((await kit.myDriver(driver.cookie)).trip).toMatchObject({ odometerStartKm: 412500 });
      // Another driver's trip is not his to touch: he has none, and the route takes no trip.
      const colleague = await kit.newDriver(company, "Без рейса");
      await kit.refused(await patch(colleague.cookie, { odometerStartKm: 1, tripId: trip.id }), 400, "bad_request");
      await kit.refused(await patch(colleague.cookie, { odometerStartKm: 1 }), 409, "no_trip");
      expect((await kit.tripDetail(company, trip.id)).trip.odometerStartKm).toBe(412500);
    });
  });
});
