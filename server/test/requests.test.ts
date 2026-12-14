import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, RATES, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Requests for payment (docs/spec.md, section 17): the driver asks for the fuel or the crossing, the owner approves or
 * refuses, transfers the money himself and says "paid", and an expense of the trip paid from the cash desk is written.
 */
describe("requests for payment", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let fuel: number;
  let crossing: number;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Requests", [...RATES, ["KZT", "2026-10-01", "500"]]);
    fuel = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, hasFuelFields: true, driverMode: "request" });
    crossing = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, driverMode: "request" });
  });

  afterAll(async () => {
    await app?.close();
  });

  const onRoad = async (of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    const trip = await kit.tripOnRoad(of, driver);
    return { driver, trip };
  };
  type Request = { id: string; status: string; amountMinor: string; currency: string; litersMilli: string | null; odometerKm: number | null; expenseId: string | null; trip: { id: number }; category: { id: number } };
  const ask = (cookie: string, body: object) => postJson(app, "/api/me/payment-requests", body, cookie);
  const decide = (cookie: string, id: string, what: "approve" | "reject") => postJson(app, `/api/payment-requests/${id}/${what}`, undefined, cookie);
  const pay = (cookie: string, id: string, body: object) => postJson(app, `/api/payment-requests/${id}/pay`, body, cookie);
  const linesOf = (documentId: string) =>
    app.query<{ account: string; currency: string; amount: string; trip: number | null; category: number | null; driver: number | null }>(
      "SELECT account, currency_code AS currency, amount_minor::text AS amount, trip_id::int AS trip, category_id::int AS category, driver_id::int AS driver FROM entry_lines WHERE document_id = $1 ORDER BY id",
      [documentId],
    );

  it("fuel: asked in litres, approved, paid in tenge by the owner: an expense of the trip from the cash desk with the litres, the wallet untouched", async () => {
    const { driver, trip } = await onRoad();
    const options = await kit.ok<{ trip: { id: number }; categories: Array<{ id: number }> }>(await get(app, "/api/me/request-options", driver.cookie));
    expect(options.trip.id).toBe(trip.id);
    expect(options.categories.map((item) => item.id)).toEqual([fuel, crossing]);
    // The wallet form does not offer them.
    expect((await kit.options(driver.cookie)).categories.map((item: { id: number }) => item.id)).not.toContain(fuel);

    const id = uuid();
    const body = { id, categoryId: fuel, currency: "KZT", amountMinor: "12000000", litersMilli: "400000", odometerKm: 120_500 };
    const asked = await kit.ok<{ request: Request }>(await ask(driver.cookie, body), 201);
    expect(asked.request).toMatchObject({ status: "pending", currency: "KZT", amountMinor: "12000000", litersMilli: "400000", odometerKm: 120_500, trip: { id: trip.id }, expenseId: null });
    // Sent twice, stored once.
    expect((await ask(driver.cookie, body)).status).toBe(200);
    expect((await kit.ok<{ requests: Request[] }>(await get(app, "/api/payment-requests", company.owner))).requests.map((item) => item.id)).toContain(id);

    // Not paid before it is approved.
    expect(await (await pay(company.owner, id, { documentId: uuid(), expenseId: uuid(), docDate: TODAY })).json()).toEqual({ error: "wrong_status" });
    expect((await kit.ok<{ request: Request }>(await decide(company.owner, id, "approve"))).request.status).toBe("approved");
    // Approved again: quietly the same.
    expect((await kit.ok<{ request: Request }>(await decide(company.owner, id, "approve"))).request.status).toBe("approved");

    const [documentId, expenseId] = [uuid(), uuid()];
    const paid = await kit.ok<{ request: Request }>(await pay(company.owner, id, { documentId, expenseId, docDate: TODAY }), 201);
    expect(paid.request).toMatchObject({ status: "paid", expenseId });
    expect(await linesOf(documentId)).toEqual([
      { account: "expense", currency: "KZT", amount: "12000000", trip: trip.id, category: fuel, driver: null },
      { account: "cash", currency: "KZT", amount: "-12000000", trip: null, category: null, driver: null },
    ]);
    expect(await app.query("SELECT liters_milli::text AS liters, odometer_km FROM fuel_details WHERE expense_id = $1", [expenseId])).toEqual([{ liters: "400000", odometer_km: 120_500 }]);
    expect(await app.query("SELECT paid_from, scope FROM expenses WHERE id = $1", [expenseId])).toEqual([{ paid_from: "cash", scope: "trip" }]);
    // The same "paid" again answers it as it stands; another is wrong.
    expect((await pay(company.owner, id, { documentId, expenseId, docDate: TODAY })).status).toBe(200);
    expect(await (await pay(company.owner, id, { documentId: uuid(), expenseId: uuid(), docDate: TODAY })).json()).toEqual({ error: "wrong_status" });
    // Nothing in the wallet of the driver.
    expect(await app.query("SELECT count(*)::int AS n FROM entry_lines WHERE driver_id = $1 AND account = 'driver_wallet'", [driver.id])).toEqual([{ n: 0 }]);
  });

  it("the crossing: paid at what the owner really paid; refused and cancelled requests are not paid", async () => {
    const { driver } = await onRoad();
    const id = uuid();
    await kit.ok(await ask(driver.cookie, { id, categoryId: crossing, currency: "USD", amountMinor: "15000" }), 201);
    await kit.ok(await decide(company.owner, id, "approve"));
    const documentId = uuid();
    await kit.ok(await pay(company.owner, id, { documentId, expenseId: uuid(), docDate: TODAY, currency: "KZT", amountMinor: "7500000" }), 201);
    expect((await linesOf(documentId)).map((line) => [line.account, line.currency, line.amount])).toEqual([
      ["expense", "KZT", "7500000"],
      ["cash", "KZT", "-7500000"],
    ]);

    const refused = uuid();
    await kit.ok(await ask(driver.cookie, { id: refused, categoryId: crossing, currency: "USD", amountMinor: "100" }), 201);
    expect((await kit.ok<{ request: Request }>(await decide(company.admin, refused, "reject"))).request.status).toBe("rejected");
    expect(await (await decide(company.owner, refused, "approve")).json()).toEqual({ error: "wrong_status" });

    const cancelled = uuid();
    await kit.ok(await ask(driver.cookie, { id: cancelled, categoryId: crossing, currency: "USD", amountMinor: "100" }), 201);
    expect((await kit.ok<{ request: Request }>(await postJson(app, `/api/me/payment-requests/${cancelled}/cancel`, undefined, driver.cookie))).request.status).toBe("cancelled");
    expect(await (await decide(company.owner, cancelled, "approve")).json()).toEqual({ error: "wrong_status" });
    const mine = await kit.ok<{ requests: Request[] }>(await get(app, "/api/me/payment-requests", driver.cookie));
    expect(mine.requests.map((item) => item.status).sort()).toEqual(["cancelled", "paid", "rejected"]);
  });

  it("refuses what is not a request: no trip, a wallet category, fuel without litres, litres on the crossing", async () => {
    const lonely = await kit.newDriver(company, `Водитель ${++names}`);
    expect(await (await ask(lonely.cookie, { id: uuid(), categoryId: crossing, currency: "USD", amountMinor: "100" })).json()).toEqual({ error: "no_trip" });
    const { driver } = await onRoad();
    const food = await kit.categoryId(company, "Питание");
    expect(await (await ask(driver.cookie, { id: uuid(), categoryId: food, currency: "USD", amountMinor: "100" })).json()).toEqual({ error: "category_not_allowed" });
    expect((await ask(driver.cookie, { id: uuid(), categoryId: fuel, currency: "USD", amountMinor: "100" })).status).toBe(400);
    expect((await ask(driver.cookie, { id: uuid(), categoryId: crossing, currency: "USD", amountMinor: "100", litersMilli: "1000", odometerKm: 1 })).status).toBe(400);
    // And his own expense form refuses a category that goes by request.
    expect(await (await postJson(app, "/api/me/expenses", kit.expenseBody(crossing), driver.cookie)).json()).toEqual({ error: "category_not_allowed" });
  });

  it("who may do what: the driver asks for himself, the owner and the admin decide, the office and another company do not", async () => {
    const { driver } = await onRoad();
    const other = await onRoad();
    const id = uuid();
    await kit.ok(await ask(driver.cookie, { id, categoryId: crossing, currency: "USD", amountMinor: "100" }), 201);
    expect((await decide(driver.cookie, id, "approve")).status).toBe(403);
    expect((await decide(company.office, id, "approve")).status).toBe(403);
    expect((await get(app, "/api/payment-requests", company.office)).status).toBe(403);
    expect((await postJson(app, `/api/me/payment-requests/${id}/cancel`, undefined, other.driver.cookie)).status).toBe(404);
    expect((await kit.ok<{ requests: Request[] }>(await get(app, "/api/me/payment-requests", other.driver.cookie))).requests).toEqual([]);
    const stranger = await kit.newCompany("Requests elsewhere");
    expect((await decide(stranger.owner, id, "approve")).status).toBe(404);
    expect((await kit.ok<{ requests: Request[] }>(await get(app, "/api/payment-requests", stranger.owner))).requests).toEqual([]);
    // The same id from another driver is not his.
    expect(await (await ask(other.driver.cookie, { id, categoryId: crossing, currency: "USD", amountMinor: "100" })).json()).toEqual({ error: "id_conflict" });
  });

  it("the database keeps the steps: a paid request does not go back, nothing is deleted", async () => {
    const { driver } = await onRoad();
    const id = uuid();
    await kit.ok(await ask(driver.cookie, { id, categoryId: crossing, currency: "USD", amountMinor: "100" }), 201);
    const refuse = async (sql: string) => {
      try {
        await app.query(sql, [id]);
        return "accepted";
      } catch (error) {
        return (error as { constraint?: string }).constraint;
      }
    };
    expect(await refuse("UPDATE payment_requests SET status = 'paid' WHERE id = $1")).toBe("payment_requests_status_step");
    expect(await refuse("DELETE FROM payment_requests WHERE id = $1")).toBe("payment_requests_immutable");
    expect(await refuse("UPDATE payment_requests SET status = 'approved' WHERE id = $1")).toBe("payment_requests_decided_check");
    expect(await refuse("UPDATE payment_requests SET amount_minor = 0 WHERE id = $1")).toBe("payment_requests_amount_check");
  });
});
