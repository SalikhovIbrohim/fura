import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { deliver, photo, update } from "./helpers/bot.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { cents, type Expense } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The expense a driver forgot. Once his trip is closed his own form no longer lands on it, and the cash desk did not
 * pay: the admin records it for him, from his wallet, on the trip it belongs to.
 */
describe("an expense of a driver recorded by the admin", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let category: Record<"diesel" | "tyres" | "food" | "tolls" | "commission" | "insurance" | "salary" | "repair", number>;
  let people = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Forgotten");
    const id = (name: string) => kit.categoryId(company, name);
    category = { diesel: await id("Дизель"), tyres: await id("Шины"), food: await id("Питание"), tolls: await id("Платные дороги"), commission: await id("Комиссия диспетчера"), insurance: await id("Страховка"), salary: await id("Зарплата"), repair: await id("Ремонт") };
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => app.telegram.reset());

  type Body = { id: string; documentId: string; categoryId: number; docDate: string; currency: string; amountMinor: string; litersMilli?: string; odometerKm?: number; loadId?: string | null };
  const body = (categoryId: number, changes: Partial<Body> = {}): Body => ({ id: uuid(), documentId: uuid(), categoryId, docDate: TODAY, currency: "USD", amountMinor: "2500", ...changes });
  const post = (cookie: string | undefined, tripId: number, sent: object) => postJson(app, `/api/trips/${tripId}/driver-expenses`, sent, cookie);
  const driverOnRoad = async (): Promise<{ driver: Driver; trip: { id: number; number: number; truckId: number; plate: string } }> => {
    const driver = await kit.newDriver(company, `Водитель ${++people}`);
    return { driver, trip: await kit.tripOnRoad(company, driver) };
  };

  it("is taken on a trip that is on the road, closed by its driver, or confirmed, and not on one that has not left", async () => {
    // Not left yet.
    const waiting = await kit.newDriver(company, `Водитель ${++people}`);
    const created = await kit.newTrip(company, waiting.id, false);
    await kit.refused(await post(company.admin, created.id, body(category.food)), 409, "wrong_status");
    expect(await kit.count("expenses WHERE trip_id = $1", [created.id])).toBe(0);

    const { driver, trip } = await driverOnRoad();
    const statuses: string[] = [];
    const record = async () => {
      const sent = body(category.food);
      const answer = await kit.ok<{ expense: Expense }>(await post(company.admin, trip.id, sent), 201);
      statuses.push((await kit.page(company, trip.id)).trip.status);
      return answer.expense;
    };
    const first = await record();
    await kit.ok(await kit.closeMine(driver.cookie));
    const second = await record();
    await kit.confirmed(company, trip.id);
    const third = await record();

    expect(statuses).toEqual(["in_transit", "closed_by_driver", "confirmed"]);
    for (const expense of [first, second, third]) {
      expect(expense).toMatchObject({ paidFrom: "wallet", driver: { id: driver.id, name: driver.name }, scope: "trip", trip: { id: trip.id, number: trip.number }, truck: { id: trip.truckId, plate: trip.plate }, currency: "USD", amountMinor: "2500", usdMinor: "2500", proofStatus: "not_required", createdBy: "Админ", hiddenAt: null });
    }
    // The driver sees them among his own, and can no longer change those of the trip he closed.
    const mine = (await kit.myExpenses(driver.cookie)).expenses;
    expect(mine.map((expense) => [expense.id, expense.editable]).sort()).toEqual([first, second, third].map((expense) => [expense.id, false]).sort());
  });

  it("is the admin's alone: the owner, the office, a driver and nobody are refused, and another company's admin finds no such trip", async () => {
    const { driver, trip } = await driverOnRoad();
    const other = await kit.newCompany("Forgotten elsewhere");
    const sent = body(category.food);

    await kit.refused(await post(company.owner, trip.id, sent), 403, "forbidden");
    await kit.refused(await post(company.office, trip.id, sent), 403, "forbidden");
    await kit.refused(await post(driver.cookie, trip.id, sent), 403, "forbidden");
    await kit.refused(await post(undefined, trip.id, sent), 401, "unauthorized");
    await kit.refused(await post(other.admin, trip.id, sent), 404, "not_found");
    await kit.refused(await post(company.admin, 987_654, sent), 404, "not_found");
    // The owner is refused whatever has become of the trip, and so after the closing too.
    await kit.ok(await kit.closeMine(driver.cookie));
    await kit.refused(await post(company.owner, trip.id, sent), 403, "forbidden");

    expect(await kit.count("expenses WHERE trip_id = $1", [trip.id])).toBe(0);
    await kit.ok(await post(company.admin, trip.id, sent), 201);
  });

  it("is the same entry as the driver's own: the expense of the trip against his wallet, written by the admin", async () => {
    const { driver, trip } = await driverOnRoad();
    await kit.ok(await kit.closeMine(driver.cookie));
    const sent = body(category.tolls, { currency: "RUB", amountMinor: "380000", docDate: "2026-11-26" });

    await kit.ok(await post(company.admin, trip.id, sent), 201);

    // 3 800.00 roubles at 95 are 40.00 dollars.
    expect(await kit.fullLines(sent.documentId)).toEqual([
      { account: "expense", currency: "RUB", amount: "380000", rate: "95.00000000", usd: "4000", driver: driver.id, trip: trip.id, truck: trip.truckId, load: null, category: category.tolls },
      { account: "driver_wallet", currency: "RUB", amount: "-380000", rate: "95.00000000", usd: "-4000", driver: driver.id, trip: null, truck: null, load: null, category: null },
    ]);
    expect(await kit.documentOf(sent.documentId)).toMatchObject({ kind: "driver_expense", doc_date: TODAY, trip_id: trip.id, truck_id: trip.truckId, hidden: false, created_by: company.adminUserId });
    expect(await kit.expenseRow(sent.id)).toEqual({ document_id: sent.documentId, doc_kind: "driver_expense", category_id: category.tolls, paid_from: "wallet", driver_id: driver.id, scope: "trip", trip_id: trip.id, truck_id: trip.truckId, load_id: null, amount_minor: "380000", currency_code: "RUB", proof_status: "not_required" });
    expect(await app.query("SELECT created_by::int AS created_by FROM expenses WHERE id = $1", [sent.id])).toEqual([{ created_by: company.adminUserId }]);
    // It goes to the mirrors like any document.
    expect(await kit.count("outbox_messages WHERE document_id = $1 AND event = 'created'", [sent.documentId])).toBe(2);
  });

  it("the figures of the trip and the wallet of the driver after it, against a count by hand", async () => {
    const { driver, trip } = await driverOnRoad();
    // 500.00 dollars handed to him and confirmed; 100.00 of them spent on food by himself.
    await kit.issued(company, driver, { amountMinor: "50000" });
    await kit.spend(driver, category.food, { amountMinor: "10000" });
    await kit.ok(await kit.closeMine(driver.cookie));
    const before = await kit.page(company, trip.id);
    expect(before.totals.expensesUsdMinor).toBe("10000");

    // What he forgot: 1 280 000.00 soums of tolls (100.00 dollars at 12 800) and 45.50 dollars of food.
    await kit.ok(await post(company.admin, trip.id, body(category.tolls, { currency: "UZS", amountMinor: "128000000" })), 201);
    await kit.ok(await post(company.admin, trip.id, body(category.food, { amountMinor: "4550" })), 201);

    const after = await kit.page(company, trip.id);
    const forgotten = cents(128000000n, "12800") + 4550n;
    expect(forgotten).toBe(14550n);
    expect(after.totals).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: String(10000n + forgotten), salaryUsdMinor: "0", fxUsdMinor: "0", profitUsdMinor: String(-(10000n + forgotten)) });
    expect(after.expenses).toHaveLength(3);
    // The wallet: 500.00 - 100.00 - 45.50 = 354.50 dollars, and 1 280 000.00 soums he never had: below zero.
    const wallet = (await kit.driverPage(company, driver.id)).wallet;
    expect(wallet.balances.map((balance) => [balance.currency, balance.amountMinor, balance.usdMinor, balance.negative])).toEqual([
      ["USD", "35450", "35450", false],
      ["UZS", "-128000000", "-10000", true],
    ]);
    expect(wallet.netUsdMinor).toBe("25450");
    expect((await kit.myWallet(driver.cookie)).wallet.netUsdMinor).toBe("25450");
    expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ USD: ["35450", "35450"], UZS: ["-128000000", "-10000"] });
    expect(await kit.journalSum(company.id)).toBe("0");
    // The list of his expenses for the owner counts them: three, 245.50 dollars.
    expect((await kit.expenses(company.owner, `?driverId=${driver.id}`)).totals).toEqual({ count: 3, usdMinor: "24550" });
  });

  it("takes the proof status its category asks for, and the bot asks the driver for the proof", async () => {
    const { driver, trip } = await driverOnRoad();
    await kit.ok(await kit.closeMine(driver.cookie));
    await kit.confirmed(company, trip.id);

    const sent = body(category.diesel, { litersMilli: "80000", odometerKm: 100_900 });
    const answer = await kit.ok<{ expense: Expense }>(await post(company.admin, trip.id, sent), 201);

    expect(answer.expense).toMatchObject({ proofStatus: "waiting", fuel: { litersMilli: "80000", odometerKm: 100_900 } });
    expect(app.telegram.messages.map((message) => [message.chatId, message.text.split("\n")[0]])).toEqual([[String(driver.telegramId), "Нужно фото или видео к расходу:"]]);
    expect((await kit.page(company, trip.id)).closing.waitingProof.count).toBe(1);
    // And the driver proves it, though the admin recorded it and the trip is confirmed.
    expect((await deliver(app, update({ from: driver.telegramId, replyTo: app.telegram.messages[0]!.messageId }, photo()))).status).toBe(200);
    expect((await kit.expenseRow(sent.id))!.proof_status).toBe("received");
  });

  it("sent twice is stored once; the same ids with another content, or for another trip, are refused", async () => {
    const { trip } = await driverOnRoad();
    const { trip: elsewhere } = await driverOnRoad();
    const sent = body(category.food);
    await kit.ok(await post(company.admin, trip.id, sent), 201);

    const again = await kit.ok<{ expense: Expense }>(await post(company.admin, trip.id, sent), 200);

    expect(again.expense.id).toBe(sent.id);
    expect(await kit.count("expenses WHERE trip_id = $1", [trip.id])).toBe(1);
    await kit.refused(await post(company.admin, trip.id, { ...sent, amountMinor: "9999" }), 409, "id_conflict");
    await kit.refused(await post(company.admin, elsewhere.id, sent), 409, "id_conflict");
    await kit.refused(await post(company.admin, trip.id, { ...sent, documentId: uuid() }), 409, "id_conflict");
    await kit.refused(await post(company.admin, trip.id, { ...sent, id: uuid() }), 409, "id_conflict");
    expect(await kit.count("expenses WHERE trip_id = $1 OR trip_id = $2", [trip.id, elsewhere.id])).toBe(1);
  });

  it("asks of the category and the day what an expense of a trip needs", async () => {
    const { driver, trip } = await driverOnRoad();
    const loadId = await kit.newLoad(company, trip.id);
    const { trip: elsewhere } = await driverOnRoad();
    const foreignLoad = await kit.newLoad(company, elsewhere.id);
    await kit.ok(await kit.closeMine(driver.cookie));

    // The fuel fields exactly when the category has them; a load exactly when it has the load field, of this trip.
    await kit.refused(await post(company.admin, trip.id, body(category.diesel)), 400, "bad_request");
    await kit.refused(await post(company.admin, trip.id, body(category.food, { litersMilli: "1000", odometerKm: 1 })), 400, "bad_request");
    await kit.refused(await post(company.admin, trip.id, body(category.commission)), 400, "bad_request");
    await kit.refused(await post(company.admin, trip.id, body(category.food, { loadId })), 400, "bad_request");
    await kit.refused(await post(company.admin, trip.id, body(category.commission, { loadId: foreignLoad })), 404, "not_found");
    await kit.ok(await post(company.admin, trip.id, body(category.commission, { loadId })), 201);
    // Not tied to trips, a category with subcategories, the salary, another company's, one switched off.
    await kit.refused(await post(company.admin, trip.id, body(category.insurance)), 409, "category_not_allowed");
    await kit.refused(await post(company.admin, trip.id, body(category.repair)), 409, "category_not_allowed");
    await kit.refused(await post(company.admin, trip.id, body(category.salary)), 409, "category_not_allowed");
    await kit.refused(await post(company.admin, trip.id, body(987_654)), 404, "not_found");
    const off = await kit.newCategory(company, { scopeTrip: true });
    await kit.ok(await kit.patchCategory(company, off, { isActive: false }));
    await kit.refused(await post(company.admin, trip.id, body(off)), 409, "inactive");
    // A category the driver himself may not pick is the admin's to use: he knows where the expense belongs.
    const ownerOnly = await kit.newCategory(company, { allowDriver: false, allowOwner: true, scopeTrip: true });
    await kit.ok(await post(company.admin, trip.id, body(ownerOnly)), 201);
    // The day: not before the trip left, not after today, a day the calendar has; a currency the company works with.
    const started = (await app.query<{ day: string }>("SELECT to_char(started_on - 1, 'YYYY-MM-DD') AS day FROM trips WHERE id = $1", [trip.id]))[0]!.day;
    await kit.refused(await post(company.admin, trip.id, body(category.food, { docDate: started })), 409, "date_too_early");
    await kit.refused(await post(company.admin, trip.id, body(category.food, { docDate: "2026-11-27" })), 409, "future_date");
    await kit.refused(await post(company.admin, trip.id, body(category.food, { docDate: "2026-02-30" })), 400, "bad_request");
    await kit.refused(await post(company.admin, trip.id, body(category.food, { currency: "XXX" })), 400, "bad_request");
    await kit.refused(await post(company.admin, trip.id, { ...body(category.food), driverId: driver.id }), 400, "bad_request");
    await kit.refused(await get(app, `/api/trips/${trip.id}/driver-expenses`, company.admin), 404, "not_found");

    expect(await kit.count("expenses WHERE trip_id = $1", [trip.id])).toBe(2);
    expect(await kit.journalSum(company.id)).toBe("0");
  });

  it("can be corrected and cancelled by the admin afterwards, like any expense of a wallet", async () => {
    const { driver, trip } = await driverOnRoad();
    await kit.ok(await kit.closeMine(driver.cookie));
    const sent = body(category.food, { amountMinor: "3000" });
    await kit.ok(await post(company.admin, trip.id, sent), 201);

    await kit.ok(await postJson(app, `/api/cash/documents/${sent.documentId}/cancel`, undefined, company.admin));

    expect((await kit.page(company, trip.id)).expenses).toEqual([]);
    expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ USD: ["0", "0"] });
    expect((await kit.ok<{ steps: Array<{ type: string; by: string }> }>(await get(app, `/api/history/expense/${sent.id}`, company.owner))).steps.map((step) => [step.type, step.by])).toEqual([
      ["created", "Админ"],
      ["cancelled", "Админ"],
    ]);
  });
});
