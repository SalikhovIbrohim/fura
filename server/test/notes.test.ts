import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RATES, type Company } from "./helpers/advances.js";
import { postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { NOON, TODAY, mirrorsKit, type Person } from "./helpers/mirrors.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the bot says as the work goes on (docs/spec.md, section 24): the owner is told what waits for him, the driver
 * what was answered and that money was handed to him, the office that money waits to be handed out.
 */
describe("what the steps of the work tell", () => {
  let app: TestApp;
  let kit: ReturnType<typeof mirrorsKit>;
  let company: Company;
  let owner: Person;
  let office: Person;
  let parking: number;
  let fuel: number;
  let names = 0;
  let clock = NOON.getTime();

  beforeAll(async () => {
    app = await startTestApp({ telegramBotUsername: "safar_test_bot" });
    app.setNow(NOON);
    kit = mirrorsKit(app);
    company = await kit.newCompany("Notes", RATES);
    owner = { userId: company.ownerUserId, telegramId: await kit.telegramIdOf(company.ownerUserId), cookie: company.owner };
    const officeId = (await app.query<{ id: number }>("SELECT user_id::int AS id FROM memberships WHERE company_id = $1 AND role = 'office'", [company.id]))[0]!.id;
    office = { userId: officeId, telegramId: await kit.telegramIdOf(officeId), cookie: company.office };
    await kit.ok(await postJson(app, "/api/desks", { name: "Офис", userId: officeId }, company.admin), 201);
    parking = await kit.newCategory(company, { allowDriver: true, scopeTrip: true });
    fuel = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, hasFuelFields: true, driverMode: "request" });
    for (const [id, ru, uz] of [[parking, "Стоянка", "Turargoh"], [fuel, "Солярка", "Solyarka"]] as const) await app.query("UPDATE expense_categories SET name_ru = $2, name_uz = $3 WHERE id = $1", [id, ru, uz]);
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "10000000" }, company.owner), 201);
  });
  afterAll(async () => {
    await app?.close();
  });

  const onRoad = async () => {
    const driver = await kit.onRoad(company, `Водитель${++names}`);
    const telegramId = Number((await app.query<{ id: string }>("SELECT u.telegram_id::text AS id FROM drivers d JOIN users u ON u.id = d.user_id WHERE d.id = $1", [driver.id]))[0]!.id);
    await app.outbox.tick();
    app.telegram.reset();
    return { ...driver, telegramId, name: `Водитель${names}` };
  };
  beforeEach(async () => {
    await app.query("UPDATE notifications SET status = 'failed', error = 'obsolete' WHERE status = 'pending'");
    app.telegram.reset();
  });
  /** Everything due is sent; what the person was told in this turn, with where the button leads. */
  const told = async (...people: { telegramId: number }[]) => {
    app.telegram.reset();
    app.setNow(new Date((clock += 10_000)));
    await app.outbox.tick();
    return people.map((person) => kit.privateTo(person.telegramId).map((message) => [message.text, message.button?.url.split("startapp=")[1]]));
  };
  const post = (path: string, body: object | undefined, cookie: string | undefined) => postJson(app, path, body, cookie);
  const askMoney = async (driver: { cookie: string | undefined }, amountMinor = "50000"): Promise<string> => {
    const id = uuid();
    await kit.ok(await post("/api/me/money-requests", { id, country: "kz", categoryId: parking, currency: "USD", amountMinor }, driver.cookie), 201);
    return id;
  };

  it("money: the owner is asked, the driver and the office hear his answer, the driver that it was handed out, and who gave it that it has not arrived", async () => {
    const driver = await onRoad();
    const id = await askMoney(driver);
    expect(await told(owner, office, driver)).toEqual([[[`${driver.name}: Стоянка, 500 $. Подтвердите.`, "requests"]], [], []]);

    await kit.ok(await post(`/api/money-requests/${id}/approve`, undefined, company.owner));
    expect(await told(owner, office, driver)).toEqual([[], [[`Выдайте 500 $. Водитель: ${driver.name}.`, "desk"]], [["Подтверждено: Стоянка, 500 $. Вам выдадут 500 $.", "wallet"]]]);

    const advanceId = uuid();
    await kit.ok(await post(`/api/money-requests/${id}/issue`, { advanceId, documentId: uuid() }, company.owner), 201);
    expect(await told(owner, office, driver)).toEqual([[], [], [["Вам выдали 500 $. Подтвердите получение.", "wallet"]]]);

    await kit.ok(await post(`/api/me/advances/${advanceId}/deny`, undefined, driver.cookie));
    await kit.ok(await post(`/api/me/advances/${advanceId}/deny`, undefined, driver.cookie));
    // The office did not hand it out: it is not asked where the money is.
    expect(await told(owner, office, driver)).toEqual([[[`${driver.name} не получал 500 $.`, "requests"]], [], []]);
  });

  it("a refusal is told to the driver in his language", async () => {
    const driver = await onRoad();
    await app.query("UPDATE users SET lang = 'uz' WHERE telegram_id = $1", [driver.telegramId]);
    const id = await askMoney(driver, "1250");
    await kit.ok(await post(`/api/money-requests/${id}/reject`, undefined, company.owner));
    // The request has been answered by the time the bot could say it waits: the owner hears nothing.
    expect(await told(owner, office, driver)).toEqual([[], [], [["Rad etildi: Turargoh, 12.50 $.", "wallet"]]]);
  });

  it("diesel: agreed to, he may pay when he has the money, and is told what he will be given when he has not", async () => {
    const driver = await onRoad();
    const ask = async (odometerKm: number) => {
      const id = uuid();
      await kit.ok(await post("/api/me/payment-requests", { id, categoryId: fuel, currency: "KZT", amountMinor: "11800000", litersMilli: "400000", odometerKm }, driver.cookie), 201);
      return id;
    };
    const id = await ask(100_000);
    expect(await told(owner)).toEqual([[[`${driver.name}: Солярка, 400 л, 118 000 ₸. Подтвердите.`, "requests"]]]);
    await kit.ok(await post(`/api/payment-requests/${id}/approve`, undefined, company.owner));
    expect(await told(office, driver)).toEqual([[[`Выдайте 118 000 ₸. Водитель: ${driver.name}.`, "desk"]], [["Подтверждено: Солярка, 400 л, 118 000 ₸. Вам выдадут 118 000 ₸.", "road"]]]);
  });

  it("coupons: how many litres and until when, never a code", async () => {
    const driver = await onRoad();
    const codes = ["NOTESTEST0000000001", "NOTESTEST0000000002"];
    await kit.ok(await post("/api/coupon-purchases", { id: uuid(), codes, litersMilli: "50000", validUntil: "2026-11-29", currency: "USD", amountMinor: "7000", checked: true }, company.owner), 201);
    const id = uuid();
    await kit.ok(await post("/api/me/coupon-requests", { id, litersMilli: "100000", checked: true }, driver.cookie), 201);
    expect(await told(owner)).toEqual([[[`${driver.name}: солярка талоном, 100 л. Подтвердите.`, "requests"]]]);
    await kit.ok(await post(`/api/coupon-requests/${id}/approve`, undefined, company.owner));
    const [heard] = await told(driver);
    expect(heard).toEqual([["Вам выдали талоны: 100 л, талонов: 2, до 29.11.2026.", "coupons"]]);
    expect(JSON.stringify(app.telegram.messages)).not.toContain("NOTESTEST");
  });

  it("a trip: put together, left, its odometer sent back and corrected, confirmed", async () => {
    const driver = await kit.newDriver(company, "Путь");
    const telegramId = Number((await app.query<{ id: string }>("SELECT u.telegram_id::text AS id FROM drivers d JOIN users u ON u.id = d.user_id WHERE d.id = $1", [driver.id]))[0]!.id);
    const person = { telegramId };
    const trip = await kit.newTrip(company, driver.id, false);
    expect(await told(owner, person)).toEqual([[], [[`Новый рейс №${trip.number}, фура ${trip.plate}.`, "road"]]]);

    await kit.ok(await post("/api/me/trip/start", { odometerStartKm: 415_000 }, driver.cookie));
    expect(await told(owner, person)).toEqual([[[`Путь выехал, рейс №${trip.number}. Одометр 415 000 км. Проверьте.`, "requests"]], []]);
    for (const km of [416_000, 417_000]) {
      await kit.ok(await post(`/api/trips/${trip.id}/odometer/reject`, { which: "start" }, company.owner));
      expect((await told(person))[0]).toHaveLength(1);
      await kit.ok(await post(`/api/me/trips/${trip.id}/odometer`, { odometerKm: km }, driver.cookie));
      // Wrong once more is news once more.
      expect((await told(owner))[0]).toHaveLength(1);
    }
    await kit.ok(await post("/api/me/trip/close", { odometerEndKm: 418_000 }, driver.cookie));
    await kit.ok(await post(`/api/trips/${trip.id}/confirm`, { salaryMinor: "30000", salaryDocumentId: uuid(), revaluationDocumentId: uuid() }, company.owner));
    expect(await told(person)).toEqual([[[`Рейс №${trip.number} подтверждён.\nЗарплата: 300 $`, "wallet"]]]);
  });

  it("the database keeps one subject of its kind", async () => {
    const driver = await onRoad();
    const insert = (kind: string, column: string, value: unknown) => app.query(`INSERT INTO notifications (company_id, user_id, kind, ${column}) VALUES ($1, $2, $3, $4)`, [company.id, owner.userId, kind, value]);
    await expect(insert("request_new", "trip_id", driver.tripId)).rejects.toMatchObject({ constraint: "notifications_subject_check" });
    await expect(insert("trip_ready", "money_request_id", await askMoney(driver))).rejects.toMatchObject({ constraint: "notifications_subject_check" });
    await expect(insert("something", "trip_id", driver.tripId)).rejects.toMatchObject({ constraint: "notifications_kind_check" });
    const other = await kit.newCompany("Notes other", RATES);
    const theirs = await kit.onRoad(other, "Чужой");
    await expect(insert("trip_ready", "trip_id", theirs.tripId)).rejects.toMatchObject({ constraint: "notifications_trip_fkey" });
    await expect(insert("advance_issued", "advance_id", uuid())).rejects.toMatchObject({ constraint: "notifications_advance_fkey" });
    await expect(insert("request_new", "money_request_id", uuid())).rejects.toMatchObject({ constraint: "notifications_money_request_fkey" });
    await expect(insert("request_new", "payment_request_id", uuid())).rejects.toMatchObject({ constraint: "notifications_payment_request_fkey" });
    await expect(insert("request_new", "coupon_request_id", uuid())).rejects.toMatchObject({ constraint: "notifications_coupon_request_fkey" });
  });
});
