import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { deliver, photo, update } from "./helpers/bot.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The history of an entry, whatever kind of entry it is: recorded, corrected in its money, changed in what is not
 * money, cancelled. One route answers for all of them, with names and amounts and never an id.
 */
describe("the history of an entry", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let other: Company;
  let driver: Driver;
  let colleague: Driver;
  let trip: { id: number; number: number; truckId: number; plate: string };
  let category: Record<"diesel" | "tyres" | "food" | "tolls", number>;
  let client: number;
  let cities: number[];
  let incomeTypes: number[];

  type Fields = Record<string, unknown>;
  type Step = { type: string; at: string; by: string | null; before: Fields | null; after: Fields | null; document: { id: string; kind: string; docDate: string; valueDate: string; hiddenAt: string | null; hiddenBy: string | null; replacedBy: string | null } | null };
  type History = { entity: string; id: string; cancelled: boolean; steps: Step[] };

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    [company, other] = [await kit.newCompany("History"), await kit.newCompany("History elsewhere")];
    [driver, colleague] = [await kit.newDriver(company, "Сардор"), await kit.newDriver(company, "Коллега")];
    trip = await kit.newTrip(company, driver.id);
    await kit.newTrip(company, colleague.id);
    category = { diesel: await kit.categoryId(company, "Дизель"), tyres: await kit.categoryId(company, "Шины"), food: await kit.categoryId(company, "Питание"), tolls: await kit.categoryId(company, "Платные дороги") };
    const one = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
    client = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент Один') RETURNING id", [company.id]);
    cities = [];
    for (const [ru, uz] of [["Ташкент", "Toshkent"], ["Москва", "Moskva"], ["Алматы", "Almati"]]) cities.push(await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $3) RETURNING id", [company.id, ru, uz]));
    incomeTypes = (await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id", [company.id])).map((row) => Number(row.id));
  });

  afterAll(async () => {
    await app?.close();
  });

  const history = async (entity: string, id: string | number, cookie = company.owner): Promise<History> => kit.ok(await get(app, `/api/history/${entity}/${id}`, cookie));
  const types = (found: History) => found.steps.map((step) => step.type);
  const usd = (amountMinor: string) => ({ currency: "USD", amountMinor });

  it("of a driver's expense: recorded, its amount corrected, its litres corrected, moved by the admin to another category, cancelled", async () => {
    const expense = await kit.spend(driver, category.diesel, { amountMinor: "10000", litersMilli: "50000", odometerKm: 1000 });
    // The amount: a new document. The litres alone: none.
    const second = kit.expenseEdit(expense, { amountMinor: "15000" });
    await kit.ok(await kit.putExpense(driver.cookie, expense.id, second));
    await kit.ok(await kit.putExpense(driver.cookie, expense.id, { ...second, documentId: uuid(), currentDocumentId: second.documentId, litersMilli: "62500", odometerKm: 1010 }));
    // A proof comes in between: the driver sends a photo.
    expect((await deliver(app, update({ from: driver.telegramId }, photo()))).status).toBe(200);
    const third = uuid();
    await kit.ok(await putJson(app, `/api/cash/expenses/${expense.id}`, { id: third, docDate: TODAY, categoryId: category.tyres, scope: "trip", tripId: trip.id, currency: "USD", amountMinor: "15000" }, company.admin));
    await kit.ok(await postJson(app, `/api/cash/documents/${third}/cancel`, undefined, company.admin));

    const found = await history("expense", expense.id);

    expect(found).toMatchObject({ entity: "expense", id: expense.id, cancelled: true });
    expect(types(found)).toEqual(["created", "corrected", "changed", "changed", "corrected", "cancelled"]);
    const [created, corrected, litres, proved, moved, cancelled] = found.steps as [Step, Step, Step, Step, Step, Step];
    const diesel = { nameRu: "Дизель", nameUz: expect.any(String), parent: { nameRu: "Топливо", nameUz: expect.any(String) } };
    expect(created).toEqual({
      type: "created",
      at: NOON.toISOString(),
      by: "Сардор",
      before: null,
      after: { docDate: TODAY, amount: usd("10000"), category: diesel, trip: trip.number, truck: trip.plate, driver: "Сардор", proof: "waiting", litersMilli: "50000", odometerKm: 1000 },
      document: { id: expense.documentId, kind: "driver_expense", docDate: TODAY, valueDate: TODAY, hiddenAt: NOON.toISOString(), hiddenBy: "Сардор", replacedBy: second.documentId },
    });
    expect(corrected).toMatchObject({ type: "corrected", by: "Сардор", before: { amount: usd("10000"), litersMilli: "50000" }, after: { amount: usd("15000"), litersMilli: "50000", category: diesel }, document: { id: second.documentId, replacedBy: third } });
    // The litres and the odometer changed, and nothing else is said to have.
    expect(litres).toMatchObject({ type: "changed", by: "Сардор", before: { litersMilli: "50000", odometerKm: 1000 }, after: { litersMilli: "62500", odometerKm: 1010 }, document: null });
    expect(proved).toMatchObject({ type: "changed", by: "Сардор", before: { proof: "waiting" }, after: { proof: "received" } });
    expect(moved).toMatchObject({ type: "corrected", by: "Админ", before: { category: diesel, proof: "received" }, after: { category: { nameRu: "Шины", parent: null }, amount: usd("15000"), proof: "received" }, document: { id: third, kind: "driver_expense", replacedBy: null, hiddenBy: "Админ" } });
    expect(cancelled).toEqual({ type: "cancelled", at: NOON.toISOString(), by: "Админ", before: null, after: null, document: expect.objectContaining({ id: third }) });

    // The same history by any of its documents, and for the driver himself by his own route.
    for (const id of [expense.documentId, second.documentId, third]) expect(await history("cash-document", id)).toEqual(found);
    expect(await kit.ok(await get(app, `/api/me/history/expense/${expense.id}`, driver.cookie))).toEqual(found);
  });

  it("of an expense from the cash desk, found by its document: recorded, corrected, cancelled", async () => {
    const body = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: category.tolls, scope: "trip", tripId: trip.id, currency: "UZS", amountMinor: "50000000" };
    await kit.ok(await postJson(app, "/api/cash/expenses", body, company.owner), 201);
    const corrected = uuid();
    await kit.ok(await putJson(app, `/api/cash/expenses/${body.expenseId}`, { ...body, id: corrected, expenseId: undefined, amountMinor: "70000000", docDate: "2026-11-25" }, company.owner));
    await kit.ok(await postJson(app, `/api/cash/documents/${corrected}/cancel`, undefined, company.owner));

    const found = await history("cash-document", body.id);

    expect(found).toMatchObject({ entity: "expense", id: body.expenseId, cancelled: true });
    expect(types(found)).toEqual(["created", "corrected", "cancelled"]);
    expect(found.steps[0]!.after).toEqual({ docDate: TODAY, amount: { currency: "UZS", amountMinor: "50000000" }, category: { nameRu: "Платные дороги", nameUz: expect.any(String), parent: { nameRu: "Дорога и граница", nameUz: expect.any(String) } }, trip: trip.number, truck: trip.plate, proof: "not_required" });
    expect(found.steps[1]).toMatchObject({ by: "Владелец", before: { docDate: TODAY, amount: { amountMinor: "50000000" } }, after: { docDate: "2026-11-25", amount: { currency: "UZS", amountMinor: "70000000" } }, document: { docDate: "2026-11-25", valueDate: "2026-11-25" } });
    expect(await history("expense", body.expenseId)).toEqual(found);
  });

  it("of a load: recorded, its amount corrected, its cities changed without a document, cancelled", async () => {
    const load = { id: uuid(), documentId: uuid(), clientId: client, fromCityId: cities[0], toCityId: cities[1], loadDate: TODAY, currency: "USD", amountMinor: "100000" };
    await kit.ok(await postJson(app, `/api/trips/${trip.id}/loads`, load, company.owner), 201);
    const { id: _id, ...fields } = load;
    const second = uuid();
    await kit.ok(await putJson(app, `/api/loads/${load.id}`, { ...fields, documentId: second, amountMinor: "120000" }, company.owner));
    await kit.ok(await putJson(app, `/api/loads/${load.id}`, { ...fields, documentId: uuid(), amountMinor: "120000", toCityId: cities[2] }, company.owner));
    await kit.ok(await postJson(app, `/api/loads/${load.id}/cancel`, undefined, company.owner));

    const found = await history("load", load.id);

    expect(found.cancelled).toBe(true);
    expect(types(found)).toEqual(["created", "corrected", "changed", "cancelled"]);
    expect(found.steps[0]!.after).toEqual({ docDate: TODAY, amount: usd("100000"), client: "Клиент Один", trip: trip.number, truck: trip.plate, fromCity: { nameRu: "Ташкент", nameUz: "Toshkent" }, toCity: { nameRu: "Москва", nameUz: "Moskva" }, loadDate: TODAY });
    expect(found.steps[1]).toMatchObject({ by: "Владелец", before: { amount: usd("100000") }, after: { amount: usd("120000"), toCity: { nameRu: "Москва" } }, document: { id: second, kind: "load_accrual" } });
    expect(found.steps[2]).toEqual({ type: "changed", at: expect.any(String), by: "Владелец", before: { toCity: { nameRu: "Москва", nameUz: "Moskva" } }, after: { toCity: { nameRu: "Алматы", nameUz: "Almati" } }, document: null });
    expect(found.steps[3]).toMatchObject({ type: "cancelled", by: "Владелец", document: { id: second } });
    expect(await history("cash-document", load.documentId)).toEqual(found);
  });

  it("of a payment: recorded, its amount corrected, its type of income changed without a document, cancelled", async () => {
    const payment = { id: uuid(), documentId: uuid(), clientId: client, incomeTypeId: incomeTypes[0], docDate: TODAY, receivedCurrency: "USD", receivedAmountMinor: "40000" };
    await kit.ok(await postJson(app, "/api/payments", payment, company.owner), 201);
    const { id: _id, ...fields } = payment;
    const second = uuid();
    await kit.ok(await putJson(app, `/api/payments/${payment.id}`, { ...fields, documentId: second, receivedAmountMinor: "45000" }, company.owner));
    await kit.ok(await putJson(app, `/api/payments/${payment.id}`, { ...fields, documentId: uuid(), receivedAmountMinor: "45000", incomeTypeId: incomeTypes[1] }, company.owner));
    await kit.ok(await postJson(app, `/api/payments/${payment.id}/cancel`, undefined, company.owner));

    const found = await history("payment", payment.id);

    expect(found.cancelled).toBe(true);
    expect(types(found)).toEqual(["created", "corrected", "changed", "cancelled"]);
    expect(found.steps[0]!.after).toEqual({ docDate: TODAY, received: usd("40000"), settled: usd("40000"), client: "Клиент Один", incomeType: { nameRu: "Наличные", nameUz: expect.any(String) } });
    expect(found.steps[1]).toMatchObject({ before: { received: usd("40000") }, after: { received: usd("45000"), settled: usd("45000") }, document: { id: second, kind: "client_payment" } });
    expect(found.steps[2]).toMatchObject({ type: "changed", by: "Владелец", before: { incomeType: { nameRu: "Наличные" } }, after: { incomeType: { nameRu: "Поступление на счёт" } }, document: null });
    expect(found.steps[2]!.before).toEqual({ incomeType: { nameRu: "Наличные", nameUz: expect.any(String) } });
  });

  it("of an advance: issued, corrected, confirmed by its driver, the confirmation lifted, cancelled", async () => {
    const advance = await kit.issue(company, driver.id, { amountMinor: "50000" });
    const second = kit.advanceEdit(advance, { amountMinor: "60000" });
    await kit.ok(await kit.putAdvance(company.owner, advance.id, second));
    await kit.ok(await kit.confirm(driver.cookie, advance.id), 201);
    await kit.ok(await kit.unconfirm(company.admin, advance.id));
    await kit.ok(await kit.cancelAdvance(company.owner, advance.id));

    const found = await history("advance", advance.id);

    expect(found.cancelled).toBe(true);
    expect(types(found)).toEqual(["created", "corrected", "changed", "changed", "cancelled"]);
    expect(found.steps[0]!.after).toEqual({ docDate: TODAY, amount: usd("50000"), driver: "Сардор", trip: trip.number, confirmed: false });
    expect(found.steps[1]).toMatchObject({ by: "Владелец", before: { amount: usd("50000") }, after: { amount: usd("60000") }, document: { id: second.documentId, kind: "advance_issue" } });
    expect(found.steps[2]).toMatchObject({ type: "changed", by: "Сардор", before: { confirmed: false }, after: { confirmed: true } });
    expect(found.steps[3]).toMatchObject({ type: "changed", by: "Админ", before: { confirmed: true }, after: { confirmed: false } });
    expect(found.steps[4]).toMatchObject({ type: "cancelled", by: "Владелец" });
  });

  it("of an exchange: recorded, corrected twice, cancelled; the route there was none of before", async () => {
    const exchange = await kit.exchange(driver);
    const second = kit.exchangeEdit(exchange, { toAmountMinor: "950000" });
    await kit.ok(await kit.putExchange(driver.cookie, exchange.id, second));
    const third = uuid();
    await kit.ok(await putJson(app, `/api/exchanges/${exchange.id}`, { ...second, documentId: third, currentDocumentId: second.documentId, toCurrency: "UZS", toAmountMinor: "128000000" }, company.admin));
    await kit.ok(await postJson(app, `/api/exchanges/${exchange.id}/cancel`, { currentDocumentId: third }, company.admin));

    const found = await history("exchange", exchange.id);

    expect(found.cancelled).toBe(true);
    expect(types(found)).toEqual(["created", "corrected", "corrected", "cancelled"]);
    expect(found.steps[0]!.after).toEqual({ docDate: TODAY, given: usd("10000"), got: { currency: "RUB", amountMinor: "900000" }, driver: "Сардор", trip: trip.number });
    expect(found.steps[1]).toMatchObject({ by: "Сардор", before: { got: { currency: "RUB", amountMinor: "900000" } }, after: { got: { currency: "RUB", amountMinor: "950000" } }, document: { kind: "exchange" } });
    expect(found.steps[2]).toMatchObject({ by: "Админ", after: { given: usd("10000"), got: { currency: "UZS", amountMinor: "128000000" } } });
    expect(found.steps[3]).toMatchObject({ type: "cancelled", by: "Админ", document: { id: third } });
    expect(await kit.ok(await get(app, `/api/me/history/exchange/${exchange.id}`, driver.cookie))).toEqual(found);
    expect(await history("cash-document", third)).toEqual(found);
  });

  it("of the salary of a trip: set, changed before the trip ends, the odometer corrected, changed again at the confirmation, corrected, taken to nothing", async () => {
    const other = await kit.newDriver(company, "Зарплатный");
    const route = await kit.tripOnRoad(company, other, { salaryMinor: "30000" });
    await kit.ok(await patchJson(app, `/api/trips/${route.id}`, { salaryMinor: "35000" }, company.owner));
    await kit.ok(await kit.closeMine(other.cookie, 101_500));
    await kit.ok(await patchJson(app, `/api/trips/${route.id}`, { odometerEndKm: 101_900 }, company.admin));
    const confirmed = await kit.confirmed(company, route.id, { salaryMinor: "40000" });
    const corrected = uuid();
    await kit.ok(await kit.putSalary(company.admin, route.id, "45000", corrected));
    await kit.ok(await kit.putSalary(company.admin, route.id, "0"));

    const found = await history("salary", route.id);

    expect(found).toMatchObject({ entity: "salary", id: String(route.id), cancelled: false });
    const salaries = found.steps.map((step) => [step.type, step.by, step.before?.salaryMinor ?? null, step.after?.salaryMinor ?? null, step.after?.status ?? null]);
    // The steps that say something of the salary or of where the trip stands, in order.
    expect(salaries.filter(([, , before, after, status]) => before !== after || status !== null)).toEqual([
      // The helper creates the trip with no salary, sends it on its way and then sets 300.00.
      ["created", "Владелец", null, "0", "created"],
      ["changed", "Владелец", null, null, "in_transit"],
      ["changed", "Владелец", "0", "30000", null],
      ["changed", "Владелец", "30000", "35000", null],
      ["changed", "Зарплатный", null, null, "closed_by_driver"],
      // The salary the owner changed as he confirmed, which only the audit log knew of, and the accrual it wrote.
      ["corrected", "Владелец", "35000", "40000", "confirmed"],
      ["corrected", "Админ", "40000", "45000", "confirmed"],
      ["changed", "Админ", "45000", "0", null],
    ]);
    // The odometer at the end: entered at the closing, corrected by the admin.
    expect(found.steps.filter((step) => step.type === "changed" && step.after && "odometerEndKm" in step.after).map((step) => [step.by, step.before!.odometerEndKm ?? null, step.after!.odometerEndKm])).toEqual([
      ["Зарплатный", null, 101_500],
      ["Админ", 101_500, 101_900],
    ]);
    const accrued = found.steps.find((step) => step.document?.id === confirmed.body.salaryDocumentId)!;
    expect(accrued).toMatchObject({ type: "corrected", after: { amount: usd("40000"), salaryMinor: "40000", status: "confirmed" }, document: { kind: "salary_accrual", replacedBy: corrected } });
    expect(found.steps.find((step) => step.document?.id === corrected && step.type === "corrected")).toMatchObject({ before: { amount: usd("40000") }, after: { amount: usd("45000") } });
    // Taken to nothing: the accrual is cancelled, and the trip stands confirmed.
    expect(found.steps.at(-1)).toMatchObject({ type: "cancelled", by: "Админ", document: { id: corrected } });
    // The accrual, asked for as a document, tells the history of the salary of its trip.
    expect(await history("cash-document", corrected)).toEqual(found);
  });

  it("of a document that has no form: a contribution, a return from a wallet, a payout and an offset of a salary", async () => {
    const contribution = { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "500000" };
    await kit.ok(await postJson(app, "/api/cash/contributions", contribution, company.owner), 201);
    await kit.ok(await postJson(app, `/api/cash/documents/${contribution.id}/cancel`, undefined, company.owner));
    const returned = await kit.giveBack(company, driver.id, { amountMinor: "1500" });
    const payout = await kit.payout(company, driver.id, { currency: "UZS", amountMinor: "256000000" });
    const offset = await kit.offset(company, driver.id, { amountMinor: "700" });
    await kit.ok(await kit.cancelOffset(company.owner, driver.id, offset.documentId));

    expect(await history("cash-document", contribution.id)).toEqual({
      entity: "cash-document",
      id: contribution.id,
      cancelled: true,
      steps: [
        { type: "created", at: NOON.toISOString(), by: "Владелец", before: null, after: { docDate: TODAY, amount: usd("500000") }, document: { id: contribution.id, kind: "owner_contribution", docDate: TODAY, valueDate: TODAY, hiddenAt: NOON.toISOString(), hiddenBy: "Владелец", replacedBy: null } },
        { type: "cancelled", at: NOON.toISOString(), by: "Владелец", before: null, after: null, document: expect.objectContaining({ id: contribution.id }) },
      ],
    });
    expect((await history("cash-document", returned.documentId)).steps).toMatchObject([{ type: "created", after: { amount: usd("1500"), driver: "Сардор" }, document: { kind: "wallet_return" } }]);
    expect((await history("cash-document", payout.documentId)).steps).toMatchObject([{ type: "created", after: { amount: { currency: "UZS", amountMinor: "256000000" }, driver: "Сардор" }, document: { kind: "salary_payout" } }]);
    const offsetHistory = await history("cash-document", offset.documentId);
    expect(offsetHistory.cancelled).toBe(true);
    expect(offsetHistory.steps).toMatchObject([{ type: "created", after: { amount: usd("700"), driver: "Сардор" }, document: { kind: "salary_offset" } }, { type: "cancelled", by: "Владелец" }]);
    // A reversal is a version of nothing.
    const reversal = (await app.query<{ id: string }>("SELECT id FROM documents WHERE reverses_document_id = $1", [contribution.id]))[0]!.id;
    await kit.refused(await get(app, `/api/history/cash-document/${reversal}`, company.owner), 404, "not_found");
  });

  describe("who reads it", () => {
    let expense: { id: string; documentId: string };
    let exchange: { id: string; documentId: string };

    beforeAll(async () => {
      expense = await kit.spend(driver, category.food, { amountMinor: "900" });
      exchange = await kit.exchange(driver);
    });

    it("the owner and the admin read any entry of their company; the office and a driver get 403 from their route", async () => {
      for (const cookie of [company.owner, company.admin]) {
        expect((await history("expense", expense.id, cookie)).steps).toHaveLength(1);
        expect((await history("exchange", exchange.id, cookie)).steps).toHaveLength(1);
        expect((await history("salary", trip.id, cookie)).entity).toBe("salary");
      }
      for (const cookie of [company.office, driver.cookie, colleague.cookie]) await kit.refused(await get(app, `/api/history/expense/${expense.id}`, cookie), 403, "forbidden");
      await kit.refused(await get(app, `/api/history/expense/${expense.id}`), 401, "unauthorized");
    });

    it("a driver reads the history of his own expense and exchange, and of nothing else: another driver's is 404, as one that does not exist", async () => {
      expect((await kit.ok<History>(await get(app, `/api/me/history/expense/${expense.id}`, driver.cookie))).steps).toMatchObject([{ type: "created", by: "Сардор" }]);
      expect((await kit.ok<History>(await get(app, `/api/me/history/exchange/${exchange.id}`, driver.cookie))).steps).toHaveLength(1);
      for (const path of [`/api/me/history/expense/${expense.id}`, `/api/me/history/exchange/${exchange.id}`, `/api/me/history/expense/${uuid()}`, `/api/me/history/exchange/${uuid()}`, `/api/me/history/expense/${exchange.id}`]) {
        await kit.refused(await get(app, path, colleague.cookie), 404, "not_found");
      }
      // An expense the cash desk paid is nobody's own.
      const cash = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: category.tolls, scope: "trip", tripId: trip.id, currency: "USD", amountMinor: "100" };
      await kit.ok(await postJson(app, "/api/cash/expenses", cash, company.owner), 201);
      await kit.refused(await get(app, `/api/me/history/expense/${cash.expenseId}`, driver.cookie), 404, "not_found");
      // Only what a driver records himself has a history for him: the other kinds are no route of his at all.
      for (const entity of ["load", "payment", "advance", "salary", "cash-document"]) await kit.refused(await get(app, `/api/me/history/${entity}/${expense.id}`, driver.cookie), 400, "bad_request");
      for (const cookie of [company.owner, company.admin, company.office]) await kit.refused(await get(app, `/api/me/history/expense/${expense.id}`, cookie), 403, "forbidden");
    });

    it("another company finds nothing by any id of this one", async () => {
      for (const cookie of [other.owner, other.admin]) {
        for (const path of [`expense/${expense.id}`, `exchange/${exchange.id}`, `cash-document/${expense.documentId}`, `cash-document/${exchange.documentId}`, `salary/${trip.id}`]) {
          await kit.refused(await get(app, `/api/history/${path}`, cookie), 404, "not_found");
        }
      }
    });

    it("answers 404 to an id that is none, and 400 to a kind of entry it does not know", async () => {
      for (const path of ["expense/not-an-id", `expense/${uuid()}`, `load/${uuid()}`, `payment/${uuid()}`, `advance/${uuid()}`, `exchange/${uuid()}`, "salary/999999", `salary/${uuid()}`, `cash-document/${uuid()}`, "cash-document/7", `load/${expense.id}`]) {
        await kit.refused(await get(app, `/api/history/${path}`, company.owner), 404, "not_found");
      }
      await kit.refused(await get(app, `/api/history/trip/${trip.id}`, company.owner), 400, "bad_request");
    });
  });
});
