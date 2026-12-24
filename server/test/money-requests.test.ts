import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, RATES, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Money a driver asks for (docs/spec.md, section 20): he asks, the owner agrees, the owner or the office hands it out,
 * the driver says "received". And what he pays himself after the owner has agreed: the diesel and the crossing.
 */
describe("money a driver asks for", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let parking: number;
  let border: number;
  let fuel: number;
  let crossing: number;
  /** The desk of the office of the company. */
  let desk: number;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Asks", RATES);
    const office = (await app.query<{ id: number }>("SELECT user_id::int AS id FROM memberships WHERE company_id = $1 AND role = 'office'", [company.id]))[0]!.id;
    desk = (await kit.ok<{ desk: { id: number } }>(await postJson(app, "/api/desks", { name: "Офис", userId: office }, company.admin), 201)).desk.id;
    parking = await kit.newCategory(company, { allowDriver: true, scopeTrip: true });
    border = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, noteRequired: true, countries: ["kz"] });
    fuel = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, hasFuelFields: true, driverMode: "request" });
    crossing = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, driverMode: "request" });
  });
  afterAll(async () => {
    await app?.close();
  });

  type Asked = { id: string; state: string; currency: string; amountMinor: string; advanceId: string | null; paymentRequestId: string | null; note: string | null; issuedBy: string | null; trip: { id: number } };
  const onRoad = async (of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    return { driver, trip: await kit.tripOnRoad(of, driver) };
  };
  const body = (changes: object = {}) => ({ id: uuid(), country: "kz", categoryId: parking, currency: "USD", amountMinor: "20000", ...changes });
  const ask = (cookie: string | undefined, what: object) => postJson(app, "/api/me/money-requests", what, cookie);
  const decide = (cookie: string | undefined, id: string, what: string, payload?: object) => postJson(app, `/api/money-requests/${id}/${what}`, payload, cookie);
  const list = async (cookie: string): Promise<Asked[]> => (await kit.ok<{ requests: Asked[] }>(await get(app, "/api/money-requests", cookie))).requests;
  const mine = async (cookie: string): Promise<Asked[]> => (await kit.ok<{ requests: Asked[] }>(await get(app, "/api/me/money-requests", cookie))).requests;
  const issueBody = () => ({ advanceId: uuid(), documentId: uuid() });
  /** The error of a refusal with the list of what is asked about. */
  const answer = async (response: Response) => ({ status: response.status, ...((await response.json()) as object) });
  const agreed = async (driver: Driver, changes: object = {}): Promise<string> => {
    const what = body(changes);
    await kit.ok(await ask(driver.cookie, what), 201);
    await kit.ok(await decide(company.owner, what.id, "approve"));
    return what.id;
  };
  const held = async (driver: Driver, currency = "USD") => (await kit.totals(company.id, "driver_wallet", driver.id))[currency]?.[0] ?? "0";

  it("asks, the owner agrees and hands it out, the driver receives: only the last step puts it into the wallet", async () => {
    const { driver, trip } = await onRoad();
    const what = body({ note: "  стоянка   на  границе " });
    const asked = await kit.ok<{ request: Asked }>(await ask(driver.cookie, what), 201);
    expect(asked.request).toMatchObject({ state: "pending", currency: "USD", amountMinor: "20000", note: "стоянка на границе", trip: { id: trip.id } });
    // Sent twice, stored once.
    expect((await ask(driver.cookie, what)).status).toBe(200);
    expect(await kit.count("money_requests WHERE driver_id = $1", [driver.id])).toBe(1);
    // Not handed out before the owner has agreed, and the office does not see it yet.
    await kit.refused(await decide(company.owner, what.id, "issue", issueBody()), 409, "wrong_status");
    expect((await list(company.owner)).map((item) => item.id)).toContain(what.id);
    expect((await list(company.office)).map((item) => item.id)).not.toContain(what.id);
    // Nothing in the journal until the money is handed out.
    expect(await kit.count("documents WHERE trip_id = $1", [trip.id])).toBe(0);

    expect((await kit.ok<{ request: Asked }>(await decide(company.owner, what.id, "approve"))).request.state).toBe("approved");
    expect((await decide(company.owner, what.id, "approve")).status).toBe(200);
    const hand = issueBody();
    const issued = await kit.ok<{ request: Asked }>(await decide(company.owner, what.id, "issue", hand), 201);
    expect(issued.request).toMatchObject({ state: "issued", advanceId: hand.advanceId, issuedBy: "Владелец" });
    expect((await decide(company.owner, what.id, "issue", hand)).status).toBe(200);
    await kit.refused(await decide(company.owner, what.id, "issue", issueBody()), 409, "wrong_status");
    expect(await held(driver)).toBe("0");
    expect((await kit.myWallet(driver.cookie)).advances.map((advance) => advance.id)).toEqual([hand.advanceId]);

    await kit.ok(await kit.confirm(driver.cookie, hand.advanceId), 201);
    expect(await held(driver)).toBe("20000");
    expect((await mine(driver.cookie))[0]!.state).toBe("received");
    expect((await list(company.owner)).map((item) => item.id)).not.toContain(what.id);
    await kit.checkInvariant(company.id);
  });

  it("the driver cancels only what the owner has not answered; a refusal stays on his list", async () => {
    const { driver } = await onRoad();
    const first = body();
    await kit.ok(await ask(driver.cookie, first), 201);
    expect((await kit.ok<{ request: Asked }>(await postJson(app, `/api/me/money-requests/${first.id}/cancel`, undefined, driver.cookie))).request.state).toBe("cancelled");
    await kit.refused(await decide(company.owner, first.id, "approve"), 409, "wrong_status");
    const second = await agreed(driver);
    await kit.refused(await postJson(app, `/api/me/money-requests/${second}/cancel`, undefined, driver.cookie), 409, "wrong_status");
    // The owner may still change his mind until the money is handed out.
    expect((await kit.ok<{ request: Asked }>(await decide(company.owner, second, "reject"))).request.state).toBe("rejected");
    await kit.refused(await decide(company.owner, second, "issue", issueBody()), 409, "wrong_status");
    expect((await mine(driver.cookie)).map((item) => item.state).sort()).toEqual(["cancelled", "rejected"]);
  });

  it("\"I have not received it\" moves no money and is seen by the owner; he may still receive it, and cannot deny what he has", async () => {
    const { driver } = await onRoad();
    const id = await agreed(driver);
    const hand = issueBody();
    await kit.ok(await decide(company.owner, id, "issue", hand), 201);
    const stranger = await onRoad();
    const deny = (cookie: string) => postJson(app, `/api/me/advances/${hand.advanceId}/deny`, undefined, cookie);
    await kit.refused(await deny(stranger.driver.cookie), 404, "not_found");
    await kit.ok(await deny(driver.cookie));
    expect((await list(company.owner)).find((item) => item.id === id)!.state).toBe("denied");
    expect(await held(driver)).toBe("0");
    // Corrected by the owner, it is a new handing out: the word said of the old one is gone.
    const advance = (await kit.advanceOf(company, hand.advanceId))!;
    await kit.ok(await kit.putAdvance(company.owner, hand.advanceId, { documentId: uuid(), driverId: driver.id, tripId: advance.trip!.id, docDate: TODAY, currency: "USD", amountMinor: "15000" }));
    expect((await list(company.owner)).find((item) => item.id === id)!.state).toBe("issued");
    await kit.ok(await kit.confirm(driver.cookie, hand.advanceId), 201);
    await kit.refused(await deny(driver.cookie), 409, "confirmed");
  });

  it("the office hands out from its own desk, and never more than is there", async () => {
    const { driver } = await onRoad();
    await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "10000000" }, company.owner);
    const id = await agreed(driver);
    // An office member without a desk hands out nothing.
    await kit.refused(await get(app, "/api/money-requests", (await kit.newCompany("No desk", RATES)).office), 403, "forbidden");
    await kit.refused(await decide(company.office, id, "issue", issueBody()), 409, "not_enough");
    const transfer = uuid();
    await kit.ok(await postJson(app, "/api/desk-transfers", { id: transfer, toDeskId: desk, currency: "USD", amountMinor: "30000" }, company.owner), 201);
    await kit.ok(await postJson(app, `/api/desk-transfers/${transfer}/confirm`, undefined, company.office));
    // The office cannot decide.
    await kit.refused(await decide(company.office, id, "approve"), 403, "forbidden");
    expect((await list(company.office)).map((item) => item.id)).toContain(id);
    expect((await kit.ok<{ request: Asked }>(await decide(company.office, id, "issue", issueBody()), 201)).request.state).toBe("issued");
    await kit.checkInvariant(company.id);
  });

  it("asks once more about the same amount and about a large one; a comment where the category wants it", async () => {
    const { driver } = await onRoad();
    await kit.ok(await ask(driver.cookie, body()), 201);
    expect(await answer(await ask(driver.cookie, body()))).toEqual({ status: 409, error: "check", checks: ["duplicate"] });
    await kit.ok(await ask(driver.cookie, body({ checked: true })), 201);
    // 300 001 cents are above three thousand dollars, and so are 40 million sums.
    expect(await answer(await ask(driver.cookie, body({ amountMinor: "300001" })))).toEqual({ status: 409, error: "check", checks: ["large"] });
    expect((await ask(driver.cookie, body({ amountMinor: "300000" }))).status).toBe(201);
    expect(await answer(await ask(driver.cookie, body({ currency: "UZS", amountMinor: "4000000000" })))).toMatchObject({ checks: ["large"] });
    await kit.refused(await ask(driver.cookie, body({ categoryId: border, amountMinor: "111" })), 409, "note_required");
    await kit.refused(await ask(driver.cookie, body({ categoryId: border, amountMinor: "111", note: " ок " })), 409, "note_required");
    await kit.ok(await ask(driver.cookie, body({ categoryId: border, amountMinor: "111", note: "декларация" })), 201);
  });

  it("only on a trip: put together or on the road; what was not handed out ends with it, what was stays to be received", async () => {
    const lonely = await kit.newDriver(company, `Водитель ${++names}`);
    await kit.refused(await ask(lonely.cookie, body()), 409, "no_trip");
    await kit.newTrip(company, lonely.id, false);
    await kit.ok(await ask(lonely.cookie, body()), 201);

    const { driver } = await onRoad();
    const [open, given] = [await agreed(driver), await agreed(driver, { amountMinor: "500" })];
    const waits = body({ amountMinor: "700" });
    await kit.ok(await ask(driver.cookie, waits), 201);
    const hand = issueBody();
    await kit.ok(await decide(company.owner, given, "issue", hand), 201);
    await kit.ok(await kit.closeMine(driver.cookie));
    const states = Object.fromEntries((await mine(driver.cookie)).map((item) => [item.id, item.state]));
    expect(states).toEqual({ [open]: "ended", [waits.id]: "ended", [given]: "issued" });
    await kit.refused(await decide(company.owner, open, "issue", issueBody()), 409, "wrong_status");
    await kit.ok(await kit.confirm(driver.cookie, hand.advanceId), 201);
  });

  it("nobody else asks, decides or hands out; another company sees and changes nothing", async () => {
    const { driver } = await onRoad();
    const what = body();
    await kit.refused(await ask(undefined, what), 401, "unauthorized");
    await kit.refused(await ask(company.owner, what), 403, "forbidden");
    await kit.ok(await ask(driver.cookie, what), 201);
    for (const step of ["approve", "reject"]) {
      await kit.refused(await decide(undefined, what.id, step), 401, "unauthorized");
      await kit.refused(await decide(driver.cookie, what.id, step), 403, "forbidden");
    }
    await kit.refused(await decide(driver.cookie, what.id, "issue", issueBody()), 403, "forbidden");
    await kit.refused(await get(app, "/api/money-requests", driver.cookie), 403, "forbidden");
    const evil = await postJson(app, `/api/money-requests/${what.id}/approve`, undefined, company.owner, { origin: "https://evil.example" });
    expect(evil.status).toBe(403);

    const other = await kit.newCompany("Strangers", RATES);
    expect(await list(other.owner)).toEqual([]);
    await kit.refused(await decide(other.owner, what.id, "approve"), 404, "not_found");
    await kit.refused(await decide(other.owner, what.id, "issue", issueBody()), 404, "not_found");
    const theirs = await kit.newDriver(other, "Чужой");
    await kit.tripOnRoad(other, theirs);
    await kit.refused(await postJson(app, `/api/me/money-requests/${what.id}/cancel`, undefined, theirs.cookie), 404, "not_found");
    await kit.refused(await ask(theirs.cookie, body()), 404, "not_found");
    await kit.refused(await ask(theirs.cookie, { ...what, categoryId: await kit.newCategory(other, {}) }), 409, "id_conflict");
    expect((await mine(driver.cookie))[0]!.state).toBe("pending");
  });

  describe("the diesel and the crossing, paid by the driver", () => {
    const request = async (driver: Driver, changes: object = {}): Promise<string> => {
      const what = { id: uuid(), categoryId: crossing, currency: "USD", amountMinor: "30000", ...changes };
      await kit.ok(await postJson(app, "/api/me/payment-requests", what, driver.cookie), 201);
      return what.id;
    };
    const approve = async (id: string) => kit.ok(await postJson(app, `/api/payment-requests/${id}/approve`, undefined, company.owner));
    const pay = (cookie: string, id: string, changes: object = {}) => postJson(app, `/api/me/payment-requests/${id}/pay`, { documentId: uuid(), expenseId: uuid(), amountMinor: "30000", ...changes }, cookie);
    const status = async (id: string) => (await app.query<{ status: string }>("SELECT status FROM payment_requests WHERE id = $1", [id]))[0]!.status;
    const shortfall = (id: string) => app.query<{ amount: string; status: string }>("SELECT amount_minor::text AS amount, status FROM money_requests WHERE payment_request_id = $1", [id]);

    it("what his wallet lacks is asked for at once, with what is on its way counted and what others will take", async () => {
      const { driver } = await onRoad();
      await kit.issued(company, driver, { amountMinor: "10000" });
      const first = await request(driver);
      expect(await shortfall(first)).toEqual([]);
      await approve(first);
      expect(await shortfall(first)).toEqual([{ amount: "20000", status: "approved" }]);
      // Asked to approve again, nothing is asked for a second time.
      await approve(first);
      expect(await shortfall(first)).toHaveLength(1);
      // 100 held + 200 coming - 300 promised to the first: the second lacks everything.
      const second = await request(driver, { amountMinor: "5000" });
      await approve(second);
      expect(await shortfall(second)).toEqual([{ amount: "5000", status: "approved" }]);
      // Another currency is another purse.
      const third = await request(driver, { currency: "KZT", amountMinor: "7000000" });
      await approve(third);
      expect(await shortfall(third)).toEqual([{ amount: "7000000", status: "approved" }]);
      // Off with the payment, off with its money.
      await kit.ok(await postJson(app, `/api/payment-requests/${second}/reject`, undefined, company.owner));
      expect(await shortfall(second)).toEqual([{ amount: "5000", status: "cancelled" }]);
      await kit.ok(await postJson(app, `/api/me/payment-requests/${third}/cancel`, undefined, driver.cookie));
      expect(await shortfall(third)).toEqual([{ amount: "7000000", status: "cancelled" }]);
    });

    it("enough in the wallet: nothing is asked for", async () => {
      const { driver } = await onRoad();
      await kit.issued(company, driver, { amountMinor: "30000" });
      const id = await request(driver);
      await approve(id);
      expect(await shortfall(id)).toEqual([]);
    });

    it("he pays from his wallet: an expense of the trip with the litres; cancelled, the request waits again", async () => {
      const { driver, trip } = await onRoad();
      await kit.issued(company, driver, { amountMinor: "50000" });
      const id = await request(driver, { categoryId: fuel, litersMilli: "400000", odometerKm: 100_500 });
      await kit.refused(await pay(driver.cookie, id), 409, "wrong_status");
      await approve(id);
      const sent = { documentId: uuid(), expenseId: uuid(), amountMinor: "31000", litersMilli: "410000" };
      const paid = await kit.ok<{ request: { status: string; expenseId: string }; expense: { trip: { id: number }; fuel: object; amountMinor: string } }>(await pay(driver.cookie, id, sent), 201);
      expect(paid.request).toMatchObject({ status: "paid", expenseId: sent.expenseId });
      expect(paid.expense).toMatchObject({ trip: { id: trip.id }, amountMinor: "31000", fuel: { litersMilli: "410000", odometerKm: 100_500 } });
      expect((await pay(driver.cookie, id, sent)).status).toBe(200);
      await kit.refused(await pay(driver.cookie, id), 409, "wrong_status");
      expect(await held(driver)).toBe("19000");
      expect(await app.query("SELECT paid_from, doc_kind FROM expenses WHERE id = $1", [sent.expenseId])).toEqual([{ paid_from: "wallet", doc_kind: "driver_expense" }]);
      // The wrong amount is corrected; what it was paid for is not.
      const wrong = { documentId: uuid(), currentDocumentId: sent.documentId, categoryId: parking, docDate: TODAY, currency: "USD", amountMinor: "31000" };
      await kit.refused(await kit.putExpense(driver.cookie, sent.expenseId, wrong), 409, "category_not_allowed");

      await kit.ok(await kit.cancelExpense(driver.cookie, sent.expenseId, sent.documentId));
      expect(await status(id)).toBe("approved");
      expect(await held(driver)).toBe("50000");
      const again = { documentId: uuid(), expenseId: uuid(), amountMinor: "30000" };
      await kit.ok(await pay(driver.cookie, id, again), 201);
      // After the end of the trip only the admin cancels, and the request has no trip to be paid on.
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.ok(await postJson(app, `/api/cash/documents/${again.documentId}/cancel`, undefined, company.admin));
      expect(await status(id)).toBe("cancelled");
      await kit.checkInvariant(company.id);
    });

    it("asks once more: more than the wallet, a fifth away from what was agreed, more than the tanks hold", async () => {
      const { driver, trip } = await onRoad();
      const id = await request(driver, { categoryId: fuel, litersMilli: "400000", odometerKm: 100_500 });
      await approve(id);
      expect(await answer(await pay(driver.cookie, id))).toEqual({ status: 409, error: "check", checks: ["overdraft"] });
      await kit.issued(company, driver, { amountMinor: "100000" });
      expect(await answer(await pay(driver.cookie, id, { amountMinor: "36001" }))).toMatchObject({ checks: ["amount"] });
      await app.query("UPDATE trucks SET tank_liters = 900 WHERE id = $1", [trip.truckId]);
      expect(await answer(await pay(driver.cookie, id, { amountMinor: "36000", litersMilli: "900001" }))).toMatchObject({ checks: ["liters"] });
      await kit.ok(await pay(driver.cookie, id, { amountMinor: "36001", litersMilli: "900001", checked: true }), 201);
    });

    it("the form asks about the litres, the price, the odometer and a second crossing", async () => {
      const { driver, trip } = await onRoad();
      const send = (changes: object) => postJson(app, "/api/me/payment-requests", { id: uuid(), categoryId: fuel, currency: "USD", amountMinor: "40000", litersMilli: "400000", odometerKm: 100_500, checked: false, ...changes }, driver.cookie);
      await app.query("UPDATE trucks SET tank_liters = 1000 WHERE id = $1", [trip.truckId]);
      expect(await answer(await send({ litersMilli: "1000001", amountMinor: "100000" }))).toEqual({ status: 409, error: "check", checks: ["liters"] });
      expect(await answer(await send({ amountMinor: "120100" }))).toMatchObject({ checks: ["price"] });
      expect(await answer(await send({ odometerKm: 105_001 }))).toMatchObject({ checks: ["odometer"] });
      await kit.refused(await send({ odometerKm: 99_999, checked: true }), 409, "odometer_below");
      await kit.ok(await send({}), 201);
      // The odometer said on a request that stands is the last one now.
      await kit.refused(await send({ odometerKm: 100_499 }), 409, "odometer_below");
      const cross = { categoryId: crossing, litersMilli: undefined, odometerKm: undefined };
      await kit.ok(await send(cross), 201);
      expect(await answer(await send(cross))).toMatchObject({ checks: ["again"] });
      await kit.ok(await send({ ...cross, checked: true }), 201);
    });

    it("another driver does not pay it, and the end of the trip closes what is not paid", async () => {
      const { driver } = await onRoad();
      const id = await request(driver);
      await approve(id);
      const stranger = await onRoad();
      await kit.refused(await pay(stranger.driver.cookie, id), 404, "not_found");
      await kit.refused(await pay(company.owner, id), 403, "forbidden");
      await kit.ok(await kit.closeMine(driver.cookie));
      expect(await status(id)).toBe("cancelled");
      expect((await shortfall(id)).map((row) => row.status)).toEqual(["ended"]);
      await kit.refused(await pay(driver.cookie, id), 409, "wrong_status");
    });
  });

  describe("what the driver's own forms ask about", () => {
    it("an expense above the wallet, the comment, the country; an entry without `checked` is not asked", async () => {
      const { driver } = await onRoad();
      const send = (category: number, changes: object) => kit.postExpense(driver.cookie, { ...kit.expenseBody(category), ...changes });
      expect(await answer(await send(parking, { checked: false }))).toEqual({ status: 409, error: "check", checks: ["overdraft"] });
      await kit.ok(await send(parking, { checked: true }), 201);
      await kit.ok(await send(parking, {}), 201);
      await kit.refused(await send(border, { checked: true, country: "kz" }), 409, "note_required");
      const saved = await kit.ok<{ expense: object }>(await send(border, { checked: true, country: "kz", note: "печать" }), 201);
      expect(saved.expense).toMatchObject({ country: "kz", note: "печать", noteRequired: true });
    });

    it("an exchange: not more than he holds, and a rate a tenth away from the rate of the day", async () => {
      const { driver } = await onRoad();
      await kit.issued(company, driver, { amountMinor: "10000" });
      const send = (changes: object) => postJson(app, "/api/me/exchanges", { id: uuid(), documentId: uuid(), docDate: TODAY, fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "950000", checked: false, ...changes }, driver.cookie);
      await kit.refused(await send({ fromAmountMinor: "10001", checked: true }), 409, "not_enough");
      expect(await answer(await send({ toAmountMinor: "850000" }))).toEqual({ status: 409, error: "check", checks: ["rate"] });
      await kit.ok(await send({ toAmountMinor: "860000" }), 201);
    });
  });

  describe("what the database keeps", () => {
    /** The constraint that refused a statement, or null when it went through. */
    const refusedBy = async (sql: string, params: unknown[] = []): Promise<string | null> => {
      try {
        await app.query(sql, params);
        return null;
      } catch (error) {
        return (error as { constraint?: string }).constraint ?? (error as { code: string }).code;
      }
    };
    const INSERT = "INSERT INTO money_requests (id, company_id, driver_id, trip_id, currency_code, amount_minor, status, decided_at, country) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)";

    it("the trip of the very driver, the lists, the amount, and that a new one waits", async () => {
      const [a, b] = [await onRoad(), await onRoad()];
      const row = (changes: Partial<Record<"company" | "driver" | "trip" | "currency" | "amount" | "status" | "decided" | "country", unknown>> = {}) => {
        const v = { company: company.id, driver: a.driver.id, trip: a.trip.id, currency: "USD", amount: "100", status: "pending", decided: null, country: "kz", ...changes };
        return refusedBy(INSERT, [uuid(), v.company, v.driver, v.trip, v.currency, v.amount, v.status, v.decided, v.country]);
      };
      expect(await row()).toBeNull();
      expect(await row({ trip: b.trip.id })).toBe("money_requests_trip_driver_fkey");
      expect(await row({ currency: "EUR" })).toBe("money_requests_currency_fkey");
      expect(await row({ amount: "0" })).toBe("money_requests_amount_check");
      expect(await row({ country: "de" })).toBe("money_requests_country_check");
      expect(await row({ status: "approved", decided: NOON })).toBe("money_requests_new_check");
      expect(await row({ decided: NOON })).toBe("money_requests_decided_check");
      const other = await kit.newCompany("Cross", RATES);
      expect(await row({ company: other.id })).toBe("money_requests_trip_driver_fkey");
    });

    it("the steps go forward, what was asked never changes, only the money asked for is handed out, nothing is deleted", async () => {
      const { driver } = await onRoad();
      const id = await agreed(driver);
      const set = (change: string, params: unknown[] = []) => refusedBy(`UPDATE money_requests SET ${change} WHERE id = $1`, [id, ...params]);
      expect(await set("status = 'pending', decided_at = NULL, decided_by = NULL")).toBe("money_requests_status_step");
      expect(await set("amount_minor = 1")).toBe("money_requests_immutable");
      expect(await set("status = 'issued'")).toBe("money_requests_issued_check");
      const wrong = await kit.issue(company, driver.id, { amountMinor: "1" });
      expect(await set("status = 'issued', advance_id = $2", [wrong.id])).toBe("money_requests_advance_check");
      const right = await kit.issue(company, driver.id, { amountMinor: "20000" });
      expect(await set("status = 'issued', advance_id = $2", [right.id])).toBeNull();
      expect(await set("status = 'rejected', advance_id = NULL")).toBe("money_requests_status_step");
      const twin = await agreed(driver, { checked: true });
      expect(await refusedBy("UPDATE money_requests SET status = 'issued', advance_id = $2 WHERE id = $1", [twin, right.id])).toBe("money_requests_advance_key");
      expect(await refusedBy("DELETE FROM money_requests WHERE id = $1", [id])).toBe("money_requests_immutable");
      expect(await refusedBy("TRUNCATE money_requests")).not.toBeNull();
      expect(await kit.count("audit_log WHERE table_name = 'money_requests' AND row_id = $1", [id])).toBeGreaterThan(1);
    });

    it("a request that is paid lets go of an expense only when that expense is cancelled", async () => {
      const { driver } = await onRoad();
      await kit.issued(company, driver, { amountMinor: "50000" });
      const id = uuid();
      await kit.ok(await postJson(app, "/api/me/payment-requests", { id, categoryId: crossing, currency: "USD", amountMinor: "100" }, driver.cookie), 201);
      await kit.ok(await postJson(app, `/api/payment-requests/${id}/approve`, undefined, company.owner));
      await kit.ok(await postJson(app, `/api/me/payment-requests/${id}/pay`, { documentId: uuid(), expenseId: uuid(), amountMinor: "100" }, driver.cookie), 201);
      expect(await refusedBy("UPDATE payment_requests SET status = 'approved', expense_id = NULL WHERE id = $1", [id])).toBe("payment_requests_status_step");
    });
  });
});
