import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { mirrorsKit } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

type Money = { currency: string; amountMinor: string };
type Board = {
  tasks: { kind: "take" | "topup"; driver: { id: number; name: string }; trip: { id: number; number: number } | null; wallet: Money[]; money: Money[]; topUps: Money[] }[];
  differences: { settlementId: string; driver: { id: number }; wallet: Money[]; money: Money[]; less: boolean }[];
  taken: { id: string; driver: { id: number }; received: Money[]; takenBy: string | null; mine: boolean }[];
};
type Step = { step: string; money: Money[]; less: boolean; person: string | null } | null;

const usd = (amountMinor: string): Money => ({ currency: "USD", amountMinor });
const rub = (amountMinor: string): Money => ({ currency: "RUB", amountMinor });

/**
 * The settlement with a driver at the end of a trip (docs/spec.md, section 25). Noon on the 26th of November 2026; a
 * dollar is 12 800 soums and 95 roubles that day.
 */
describe("the settlement with a driver", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let officeId: number;
  let parking: number;
  let names = 0;
  let clock = NOON.getTime();

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: "safar_test_bot" });
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Settlements");
    await app.query("UPDATE company_settings SET round_trips = true WHERE company_id = $1", [company.id]);
    officeId = (await app.query<{ id: number }>("SELECT user_id::int AS id FROM memberships WHERE company_id = $1 AND role = 'office'", [company.id]))[0]!.id;
    await kit.ok(await post("/api/desks", { name: "Офис", userId: officeId }, company.admin), 201);
    parking = (await app.query<{ id: number }>("SELECT id::int AS id FROM expense_categories WHERE company_id = $1 AND allow_driver AND scope_trip AND system_code IS NULL AND NOT has_fuel_fields AND NOT has_load_field AND proof = 'none' AND parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM expense_categories c WHERE c.parent_id = expense_categories.id) ORDER BY id LIMIT 1", [company.id]))[0]?.id ?? 0;
    if (parking === 0) parking = (await app.query<{ id: number }>("INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, proof) VALUES ($1, 'Стоянка', 'Turargoh', true, true, true, false, false, 'none') RETURNING id::int AS id", [company.id]))[0]!.id;
    await kit.ok(await post("/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "100000000" }, company.owner), 201);
  });
  afterAll(async () => {
    await app?.close();
  });

  /** Every step has its own moment, as in life: what happened after a settlement is told by the clock and the journal. */
  const tick = () => app.setNow(new Date((clock += 1000)));
  const post = (path: string, body: object | undefined, cookie: string | undefined) => (tick(), postJson(app, path, body, cookie));
  const board = async (cookie = company.office): Promise<Board> => kit.ok(await get(app, "/api/settlements", cookie));
  const taskOf = async (driver: Driver) => (await board()).tasks.find((task) => task.driver.id === driver.id);
  const step = async (driver: Driver): Promise<Step> => (await kit.ok<{ settlement: Step }>(await get(app, "/api/me/driver", driver.cookie))).settlement;
  const wallet = async (driver: Driver) => Object.fromEntries(Object.entries(await kit.totals(company.id, "driver_wallet", driver.id)).map(([currency, [amount]]) => [currency, amount]).filter(([, amount]) => amount !== "0"));
  const spend = async (driver: Driver, amount: Money) => kit.ok(await post("/api/me/expenses", { id: uuid(), documentId: uuid(), categoryId: parking, docDate: TODAY, ...amount, checked: true, note: "стоянка" }, driver.cookie), 201);

  /** A driver back from a trip with this in his wallet: what was handed to him, less what he spent. */
  const back = async (given: Money[], spent: Money[] = []) => {
    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    tick();
    const trip = await kit.tripOnRoad(company, driver, { salaryMinor: "30000" });
    for (const amount of given) await kit.issued(company, driver, amount);
    for (const amount of spent) await spend(driver, amount);
    tick();
    await kit.ok(await kit.closeMine(driver.cookie));
    return { driver, trip };
  };
  const take = (driver: Driver, seen: Money[], received?: Money[], cookie: string | undefined = company.office, id: string = uuid()) => post("/api/settlements", { id, driverId: driver.id, wallet: seen, ...(received ? { received } : {}) }, cookie);
  const confirmTrip = (tripId: number) => (tick(), kit.confirmTripAs(company.owner, tripId));

  it("he hands over what is left: the money is in the desk of who took it, the wallet is empty and the trip can be confirmed", async () => {
    const { driver, trip } = await back([usd("50000")], [usd("36000")]);
    expect(await step(driver)).toEqual({ step: "give", money: [usd("14000")], less: false, person: "Офис" });
    const task = (await taskOf(driver))!;
    expect(task).toMatchObject({ kind: "take", trip: { id: trip.id }, wallet: [usd("14000")], money: [usd("14000")] });
    await kit.refused(await confirmTrip(trip.id), 409, "wallet_not_settled");

    const deskBefore = (await kit.ok<{ balances: Money[] }>(await get(app, "/api/office/desk", company.office))).balances.find((item) => item.currency === "USD")?.amountMinor ?? "0";
    const id = uuid();
    await kit.ok(await take(driver, task.wallet, undefined, company.office, id), 201);
    // Sent twice over a bad connection: taken once.
    const again = await kit.ok<Board>(await take(driver, task.wallet, undefined, company.office, id), 200);
    expect(again.taken.find((item) => item.id === id)).toMatchObject({ received: [usd("14000")], takenBy: "Офис", mine: true });

    expect(await wallet(driver)).toEqual({});
    expect(await taskOf(driver)).toBeUndefined();
    expect(await step(driver)).toMatchObject({ step: "done" });
    const deskAfter = (await kit.ok<{ balances: Money[] }>(await get(app, "/api/office/desk", company.office))).balances.find((item) => item.currency === "USD")!.amountMinor;
    expect(BigInt(deskAfter) - BigInt(deskBefore)).toBe(14000n);
    await kit.ok(await confirmTrip(trip.id));
    await kit.refused(await post(`/api/settlements/${id}/cancel`, undefined, company.owner), 409, "already_confirmed");
    expect(await kit.journalSum(company.id)).toBe("0");
  });

  it("a minus in roubles is closed by the dollars he has left: 140 $ and −9 500 ₽ are 40 $, and the trip loses nothing by it", async () => {
    const { driver, trip } = await back([usd("14000")], [rub("950000")]);
    expect((await taskOf(driver))!).toMatchObject({ kind: "take", wallet: [usd("14000"), rub("-950000")], money: [usd("4000")] });
    expect(await step(driver)).toMatchObject({ step: "give", money: [usd("4000")] });
    const before = await kit.tripTotals(company, trip.id);
    await kit.ok(await take(driver, [usd("14000"), rub("-950000")]), 201);
    expect(await wallet(driver)).toEqual({});
    expect(await kit.tripTotals(company, trip.id)).toEqual(before);
    await kit.ok(await confirmTrip(trip.id));
  });

  it("less than a dollar of difference asks nobody", async () => {
    const { driver, trip } = await back([usd("10000")]);
    const answer = await kit.ok<Board>(await take(driver, [usd("10000")], [usd("9950")]), 201);
    expect(answer.differences.filter((item) => item.driver.id === driver.id)).toEqual([]);
    expect(await wallet(driver)).toEqual({});
    await kit.ok(await confirmTrip(trip.id));
  });

  it.each([
    ["short, to the trip", "9000", "trip", { less: true, expenses: 1000n, income: 0n, payable: 0n }],
    ["short, to the salary", "9000", "salary", { less: true, expenses: 0n, income: 0n, payable: -1000n }],
    ["over, to the trip", "11000", "trip", { less: false, expenses: 0n, income: 1000n, payable: 0n }],
    ["over, to the salary", "11000", "salary", { less: false, expenses: 0n, income: 0n, payable: 1000n }],
  ] as const)("a difference waits for the owner: %s", async (_name, brought, decision, expected) => {
    const { driver, trip } = await back([usd("10000")]);
    const before = await kit.tripTotals(company, trip.id);
    await kit.ok(await take(driver, [usd("10000")], [usd(brought)]), 201);
    const difference = (await board()).differences.find((item) => item.driver.id === driver.id)!;
    expect(difference).toMatchObject({ money: [usd("1000")], less: expected.less });
    expect(await step(driver)).toMatchObject({ step: "decision", money: [usd("1000")], less: expected.less });
    await kit.refused(await confirmTrip(trip.id), 409, "difference_waits");
    await kit.refused(await take(driver, difference.wallet), 409, "difference_waits");

    // The office takes the money and decides nothing.
    const path = `/api/settlements/${difference.settlementId}/decide`;
    await kit.refused(await post(path, { decision, wallet: difference.wallet }, company.office), 403, "forbidden");
    await kit.refused(await post(path, { decision, wallet: [usd("1")] }, company.owner), 409, "wallet_changed");
    await kit.ok(await post(path, { decision, wallet: difference.wallet }, company.owner));
    await kit.ok(await post(path, { decision, wallet: difference.wallet }, company.owner));
    await kit.refused(await post(path, { decision: decision === "trip" ? "salary" : "trip", wallet: difference.wallet }, company.owner), 409, "already_decided");

    expect(await wallet(driver)).toEqual({});
    const after = await kit.tripTotals(company, trip.id);
    expect(BigInt(after.expensesUsdMinor) - BigInt(before.expensesUsdMinor)).toBe(expected.expenses);
    expect(BigInt(after.incomeUsdMinor) - BigInt(before.incomeUsdMinor)).toBe(expected.income);
    expect(BigInt((await kit.salaryOf(company, driver.id)).payableUsdMinor)).toBe(expected.payable);
    await kit.ok(await confirmTrip(trip.id));
    // The salary of the trip and what the owner put on it.
    expect(BigInt((await kit.salaryOf(company, driver.id)).payableUsdMinor)).toBe(30000n + expected.payable);
    if (decision === "salary") expect((await kit.salaryPage(company, driver.id)).entries.map((entry) => entry.kind as string)).toEqual(["salary_accrual", "wallet_difference"]);
    expect(await kit.journalSum(company.id)).toBe("0");
  });

  it("he brought another currency: it closes the wallet by the rate of the day", async () => {
    const { driver, trip } = await back([usd("10000")]);
    await kit.ok(await take(driver, [usd("10000")], [rub("950000")]), 201);
    expect(await wallet(driver)).toEqual({});
    await kit.ok(await confirmTrip(trip.id));
  });

  it("he spent his own: he is paid in any currency, says 'received', and the wallet is closed in the currency of the minus", async () => {
    const { driver, trip } = await back([], [rub("950000")]);
    expect(await step(driver)).toMatchObject({ step: "paid", money: [rub("950000")] });
    const task = (await taskOf(driver))!;
    expect(task).toMatchObject({ kind: "topup", money: [rub("950000")] });
    expect(task.topUps).toEqual(expect.arrayContaining([usd("10000"), rub("950000")]));
    await kit.refused(await take(driver, task.wallet, undefined, company.owner), 409, "nothing_to_settle");

    const body = { id: uuid(), documentId: uuid(), driverId: driver.id, wallet: task.wallet, ...usd("10000") };
    await kit.refused(await post("/api/settlements/top-ups", { ...body, amountMinor: "20000" }, company.owner), 409, "wallet_changed");
    await kit.ok(await post("/api/settlements/top-ups", body, company.owner), 201);
    await kit.ok(await post("/api/settlements/top-ups", body, company.owner), 200);
    expect(await step(driver)).toMatchObject({ step: "receive" });
    expect(await taskOf(driver)).toBeUndefined();
    await kit.refused(await confirmTrip(trip.id), 409, "wallet_not_settled");

    tick();
    await kit.confirm(driver.cookie, body.id);
    expect(await wallet(driver)).toEqual({});
    expect(await step(driver)).toMatchObject({ step: "done" });

    // The admin takes the confirmation back: the minus is there again, and so is the money that waits.
    await kit.ok(await post(`/api/advances/${body.id}/unconfirm`, undefined, company.admin));
    expect(await wallet(driver)).toEqual({ RUB: "-950000" });
    tick();
    await kit.confirm(driver.cookie, body.id);
    expect(await wallet(driver)).toEqual({});
    await kit.ok(await confirmTrip(trip.id));
  });

  it("an office desk does not hand out what it does not have", async () => {
    const { driver } = await back([], [usd("90000000")]);
    const task = (await taskOf(driver))!;
    await kit.refused(await post("/api/settlements/top-ups", { id: uuid(), documentId: uuid(), driverId: driver.id, wallet: task.wallet, ...usd("90000000") }, company.office), 409, "not_enough");
  });

  it("taken by mistake: cancelled with everything it wrote, by who took it, and settled again; its documents are not cancelled apart from it", async () => {
    const { driver, trip } = await back([usd("10000")]);
    const id = uuid();
    await kit.ok(await take(driver, [usd("10000")], [usd("7000")], company.owner, id), 201);
    await kit.ok(await post(`/api/settlements/${id}/decide`, { decision: "trip", wallet: [usd("3000")] }, company.owner));
    const [document] = await app.query<{ id: string }>("SELECT document_id AS id FROM settlement_documents WHERE settlement_id = $1 AND doc_kind = 'wallet_return'", [id]);
    await kit.refused(await post(`/api/cash/documents/${document!.id}/cancel`, undefined, company.admin), 409, "settled");
    await kit.refused(await post(`/api/settlements/${id}/cancel`, undefined, company.office), 403, "forbidden");
    await kit.ok(await post(`/api/settlements/${id}/cancel`, undefined, company.owner));
    await kit.ok(await post(`/api/settlements/${id}/cancel`, undefined, company.owner));
    expect(await wallet(driver)).toEqual({ USD: "10000" });
    expect(await step(driver)).toMatchObject({ step: "give", money: [usd("10000")] });
    expect((await kit.tripTotals(company, trip.id)).expensesUsdMinor).toBe("0");
    await kit.ok(await take(driver, [usd("10000")]), 201);
    await kit.ok(await confirmTrip(trip.id));
  });

  it("the wallet changed while the money was counted: he is asked to look again", async () => {
    const { driver } = await back([usd("10000")]);
    await kit.refused(await take(driver, [usd("9000")]), 409, "wallet_changed");
    await kit.refused(await take(driver, []), 409, "wallet_changed");
    await kit.refused(await post("/api/settlements", { id: uuid(), driverId: driver.id, wallet: [usd("10000")], received: [usd("1"), usd("2")] }, company.owner), 400, "bad_request");
    const [one, two] = await Promise.all([take(driver, [usd("10000")]), take(driver, [usd("10000")], undefined, company.owner)]);
    expect([one.status, two.status].sort()).toEqual([201, 409]);
    expect(await wallet(driver)).toEqual({});
  });

  it("money for the next trip is not what he owes for the last one, and is settled when he is back again", async () => {
    const { driver, trip } = await back([usd("10000")]);
    await kit.ok(await take(driver, [usd("10000")], [usd("8000")]), 201);
    const difference = (await board()).differences.find((item) => item.driver.id === driver.id)!;
    // The next trip was opened for him by itself: he leaves, is handed 500 $ and spends 100 $ of it.
    await kit.ok(await post("/api/me/trip/start", { odometerStartKm: 101_500 }, driver.cookie));
    tick();
    await kit.issued(company, driver, usd("50000"));
    await spend(driver, usd("10000"));
    // The owner decides about the 20 $ that are missing and not about what is in the wallet now.
    expect((await board()).differences.find((item) => item.driver.id === driver.id)).toMatchObject({ settlementId: difference.settlementId, money: [usd("2000")], less: true });
    await kit.ok(await post(`/api/settlements/${difference.settlementId}/decide`, { decision: "salary", wallet: difference.wallet }, company.owner));
    expect(await wallet(driver)).toEqual({ USD: "40000" });
    expect(await taskOf(driver)).toBeUndefined();
    await kit.ok(await confirmTrip(trip.id));

    tick();
    await kit.ok(await kit.closeMine(driver.cookie, 103_000));
    expect(await taskOf(driver)).toMatchObject({ kind: "take", money: [usd("40000")] });
    await kit.ok(await take(driver, [usd("40000")]), 201);
    expect(await wallet(driver)).toEqual({});
  });

  it("on the road nobody settles, and neither does anybody of another company or a driver", async () => {
    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    await kit.tripOnRoad(company, driver);
    await kit.issued(company, driver, usd("10000"));
    expect(await taskOf(driver)).toBeUndefined();
    expect(await step(driver)).toBeNull();
    await kit.refused(await take(driver, [usd("10000")]), 409, "wrong_status");

    const { driver: home } = await back([usd("10000")]);
    const other = await kit.newCompany("Other settlements");
    await kit.refused(await take(home, [usd("10000")], undefined, other.owner), 404, "not_found");
    const id = uuid();
    await kit.ok(await take(home, [usd("10000")], [usd("5000")], company.owner, id), 201);
    await kit.refused(await post(`/api/settlements/${id}/cancel`, undefined, other.owner), 404, "not_found");
    await kit.refused(await post(`/api/settlements/${id}/decide`, { decision: "trip", wallet: [usd("5000")] }, other.admin), 404, "not_found");
    expect(await board(other.owner)).toMatchObject({ tasks: [], differences: [], taken: [] });
    for (const answer of [await get(app, "/api/settlements", home.cookie), await take(home, [usd("5000")], undefined, home.cookie), await post(`/api/settlements/${id}/cancel`, undefined, home.cookie)]) await kit.refused(answer, 403, "forbidden");
    // An office member without a desk has nowhere to put the money.
    await kit.refused(await get(app, "/api/settlements", other.office), 403, "forbidden");
  });

  it("the people are told: the office that he is back with money, the driver that it was taken, the owner that it does not add up", async () => {
    const mirrors = mirrorsKit(app);
    const [owner, office] = [await mirrors.telegramIdOf(company.ownerUserId), await mirrors.telegramIdOf(officeId)];
    const told = async (...people: number[]) => {
      app.telegram.reset();
      app.setNow(new Date((clock += 60_000)));
      await app.outbox.tick();
      return people.map((person) => mirrors.privateTo(person).map((message) => [message.text, message.button?.url.split("startapp=")[1]]));
    };
    await app.query("UPDATE notifications SET status = 'failed', error = 'obsolete' WHERE status = 'pending'");
    const { driver, trip } = await back([usd("10000")]);
    const him = Number((await app.query<{ id: string }>("SELECT u.telegram_id::text AS id FROM drivers d JOIN users u ON u.id = d.user_id WHERE d.id = $1", [driver.id]))[0]!.id);
    const [, toOffice] = await told(owner, office);
    expect(toOffice).toEqual([[`Рейс №${trip.number} завершён. Водитель ${names} сдаёт остаток: 100 $.`, "desk"]]);
    const id = uuid();
    await kit.ok(await take(driver, [usd("10000")], [usd("7000")], company.office, id), 201);
    expect(await told(owner, office, him)).toEqual([[[`Водитель ${names} сдал не всё, не хватает 30 $. Решите, что делать с разницей.`, "requests"]], [], [["Деньги приняты: 70 $. Принял: Офис.", "wallet"]]]);
    await kit.ok(await post(`/api/settlements/${id}/cancel`, undefined, company.owner));
    expect(await told(owner, office, him)).toEqual([[], [], [["Сдача остатка отменена: 70 $ снова в вашем кошельке.", "wallet"]]]);
  });

  describe("what the database keeps by itself", () => {
    const broken = async (sql: string, params: unknown[], constraint: string) => expect(app.query(sql, params)).rejects.toMatchObject({ constraint });
    it("a settlement is of a driver and a trip of the company, is decided and cancelled once, and is never deleted", async () => {
      const { driver, trip } = await back([usd("10000")]);
      const { driver: stranger } = await back([usd("10000")]);
      const other = await kit.newCompany("Broken settlements");
      const insert = "INSERT INTO settlements (id, company_id, driver_id, trip_id, through_seq, needs_decision) VALUES ($1, $2, $3, $4, 1, true)";
      await broken(insert, [uuid(), other.id, driver.id, null], "settlements_driver_fkey");
      await broken(insert, [uuid(), company.id, stranger.id, trip.id], "settlements_trip_driver_fkey");
      const id = uuid();
      await kit.ok(await take(driver, [usd("10000")], [usd("5000")], company.owner, id), 201);
      await broken(insert, [uuid(), company.id, driver.id, null], "settlements_waiting_key");
      await broken("UPDATE settlements SET decision = 'both', decided_at = now() WHERE id = $1", [id], "settlements_decision_check");
      await broken("UPDATE settlements SET decision = 'trip' WHERE id = $1", [id], "settlements_decided_check");
      await broken("UPDATE settlements SET trip_id = NULL WHERE id = $1", [id], "settlements_immutable");
      await broken("DELETE FROM settlements WHERE id = $1", [id], "settlements_immutable");
      // Cancelled while its documents stand, and the other way round.
      await broken("UPDATE settlements SET cancelled_at = now() WHERE id = $1", [id], "settlements_whole");
      await broken("UPDATE settlement_documents SET settlement_id = settlement_id WHERE settlement_id = $1", [id], "settlement_documents_immutable");
      await broken("DELETE FROM settlement_documents WHERE settlement_id = $1", [id], "settlement_documents_immutable");
      const [document] = await app.query<{ id: string }>("SELECT document_id AS id FROM settlement_documents WHERE settlement_id = $1 LIMIT 1", [id]);
      await broken("INSERT INTO settlement_documents (document_id, company_id, settlement_id, doc_kind) VALUES ($1, $2, $3, 'wallet_return')", [document!.id, other.id, id], "settlement_documents_pkey");
      await broken("UPDATE advances SET settles = true WHERE driver_id = $1", [driver.id], "advances_settles_fixed");
      await kit.ok(await post(`/api/settlements/${id}/decide`, { decision: "trip", wallet: [usd("5000")] }, company.owner));
      await broken("UPDATE settlements SET decision = 'salary' WHERE id = $1", [id], "settlements_immutable");
    });

    it("nobody enters an expense of a shortage by hand", async () => {
      const [category] = await app.query<{ id: number }>("SELECT id::int AS id FROM expense_categories WHERE company_id = $1 AND system_code = 'shortage'", [company.id]);
      const answer = await postJson(app, "/api/cash/expenses", { id: uuid(), expenseId: uuid(), docDate: TODAY, currency: "USD", amountMinor: "100", categoryId: category!.id, scope: "company" }, company.owner);
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect((await putJson(app, "/api/settlements", {}, company.owner)).status).toBe(404);
    });
  });
});
