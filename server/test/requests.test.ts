import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, RATES, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson } from "./helpers/http.js";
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
  describe("intermediaries: the passage through Uzbekistan", () => {
    let passage: number;
    let supplier: number;
    type Debt = { supplier: { id: number; name: string }; totals: { currency: string; amountMinor: string }[]; records: Request[] };
    const newSupplier = async (of: Company, name: string) => (await kit.ok<{ supplier: { id: number } }>(await postJson(app, "/api/suppliers", { name }, of.admin), 201)).supplier.id;
    const debtsOf = async (cookie: string) => (await kit.ok<{ debts: Debt[] }>(await get(app, "/api/supplier-debts", cookie))).debts;
    const paySupplier = (cookie: string, id: number, body: object) => postJson(app, `/api/suppliers/${id}/pay`, body, cookie);

    beforeAll(async () => {
      passage = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, driverMode: "supplier" });
      supplier = await newSupplier(company, "Посредник Алишер");
    });

    it("the driver writes down what the intermediary paid, the debt adds up, the owner pays it at once: expenses of the trips from the cash desk", async () => {
      const first = await onRoad();
      const second = await onRoad();
      const options = await kit.ok<{ categories: Array<{ id: number }>; supplierCategories: Array<{ id: number }>; suppliers: Array<{ id: number; name: string }> }>(await get(app, "/api/me/request-options", first.driver.cookie));
      expect(options.supplierCategories.map((item) => item.id)).toEqual([passage]);
      expect(options.categories.map((item) => item.id)).not.toContain(passage);
      expect(options.suppliers).toEqual([{ id: supplier, name: "Посредник Алишер" }]);

      const [a, b, c] = [uuid(), uuid(), uuid()];
      await kit.ok(await ask(first.driver.cookie, { id: a, categoryId: passage, supplierId: supplier, currency: "USD", amountMinor: "20000" }), 201);
      await kit.ok(await ask(second.driver.cookie, { id: b, categoryId: passage, supplierId: supplier, currency: "USD", amountMinor: "30000" }), 201);
      await kit.ok(await ask(second.driver.cookie, { id: c, categoryId: passage, supplierId: supplier, currency: "KZT", amountMinor: "500000" }), 201);
      // Not among the requests that wait for an approval.
      expect((await kit.ok<{ requests: Request[] }>(await get(app, "/api/payment-requests", company.owner))).requests.map((item) => item.id)).not.toContain(a);

      const debt = (await debtsOf(company.owner)).find((item) => item.supplier.id === supplier)!;
      expect(debt.records.map((item) => item.id).sort()).toEqual([a, b, c].sort());
      expect(debt.totals).toEqual(expect.arrayContaining([{ currency: "USD", amountMinor: "50000" }, { currency: "KZT", amountMinor: "500000" }]));

      const items = [a, b].map((requestId) => ({ requestId, documentId: uuid(), expenseId: uuid() }));
      const paid = await kit.ok<{ requests: Request[] }>(await paySupplier(company.owner, supplier, { docDate: TODAY, items }));
      expect(paid.requests.map((item) => item.status)).toEqual(["paid", "paid"]);
      const ofA = items.find((item) => item.requestId === a)!;
      expect(await linesOf(ofA.documentId)).toEqual([
        { account: "expense", currency: "USD", amount: "20000", trip: first.trip.id, category: passage, driver: null },
        { account: "cash", currency: "USD", amount: "-20000", trip: null, category: null, driver: null },
      ]);
      // The same payment again (its answer was lost) writes nothing new.
      await kit.ok(await paySupplier(company.owner, supplier, { docDate: TODAY, items }));
      expect(await app.query("SELECT count(*)::int AS n FROM expenses WHERE id = ANY($1::uuid[])", [items.map((item) => item.expenseId)])).toEqual([{ n: 2 }]);
      // What is left is the debt.
      const left = (await debtsOf(company.owner)).find((item) => item.supplier.id === supplier)!;
      expect(left.records.map((item) => item.id)).toEqual([c]);
      expect(left.totals).toEqual([{ currency: "KZT", amountMinor: "500000" }]);
    });

    it("refuses: an intermediary on a category that is asked for, none on a category of intermediaries, one that is switched off, a record of another intermediary", async () => {
      const { driver } = await onRoad();
      expect(await (await ask(driver.cookie, { id: uuid(), categoryId: crossing, supplierId: supplier, currency: "USD", amountMinor: "100" })).json()).toEqual({ error: "category_not_allowed" });
      expect(await (await ask(driver.cookie, { id: uuid(), categoryId: passage, currency: "USD", amountMinor: "100" })).json()).toEqual({ error: "category_not_allowed" });
      const gone = await newSupplier(company, "Ушедший");
      await kit.ok(await patchJson(app, `/api/suppliers/${gone}`, { isActive: false }, company.admin));
      expect(await (await ask(driver.cookie, { id: uuid(), categoryId: passage, supplierId: gone, currency: "USD", amountMinor: "100" })).json()).toEqual({ error: "inactive" });

      const id = uuid();
      await kit.ok(await ask(driver.cookie, { id, categoryId: passage, supplierId: supplier, currency: "USD", amountMinor: "100" }), 201);
      const item = { requestId: id, documentId: uuid(), expenseId: uuid() };
      expect((await paySupplier(company.owner, gone, { docDate: TODAY, items: [item] })).status).toBe(404);
      expect((await paySupplier(company.owner, supplier, { docDate: TODAY, items: [item, item] })).status).toBe(400);
      // Nothing was written by the refusals: the record still waits.
      expect(await app.query("SELECT status FROM payment_requests WHERE id = $1", [id])).toEqual([{ status: "pending" }]);
    });

    it("who may: the admin keeps the list, the owner and the admin pay, the office, a driver and another company do not; the database keeps the intermediary", async () => {
      const { driver } = await onRoad();
      const id = uuid();
      await kit.ok(await ask(driver.cookie, { id, categoryId: passage, supplierId: supplier, currency: "USD", amountMinor: "100" }), 201);
      const item = { requestId: id, documentId: uuid(), expenseId: uuid() };
      expect((await postJson(app, "/api/suppliers", { name: "Чужой" }, company.owner)).status).toBe(403);
      expect((await postJson(app, "/api/suppliers", { name: "Чужой" }, driver.cookie)).status).toBe(403);
      expect((await get(app, "/api/supplier-debts", company.office)).status).toBe(403);
      expect((await get(app, "/api/supplier-debts", driver.cookie)).status).toBe(403);
      expect((await paySupplier(company.office, supplier, { docDate: TODAY, items: [item] })).status).toBe(403);
      const stranger = await kit.newCompany("Suppliers elsewhere");
      expect(await debtsOf(stranger.owner)).toEqual([]);
      expect((await paySupplier(stranger.owner, supplier, { docDate: TODAY, items: [item] })).status).toBe(404);
      expect((await kit.ok<{ suppliers: unknown[] }>(await get(app, "/api/suppliers", stranger.admin))).suppliers).toEqual([]);
      const theirs = await newSupplier(stranger, "Не наш");
      // An intermediary of another company is no intermediary, for the route and for the database.
      expect((await ask(driver.cookie, { id: uuid(), categoryId: passage, supplierId: theirs, currency: "USD", amountMinor: "100" })).status).toBe(404);
      const refuse = async (sql: string, values: unknown[]) => {
        try {
          await app.query(sql, values);
          return "accepted";
        } catch (error) {
          return (error as { constraint?: string }).constraint;
        }
      };
      expect(await refuse("UPDATE payment_requests SET supplier_id = NULL WHERE id = $1", [id])).toBe("payment_requests_immutable");
      expect(
        await refuse(
          `INSERT INTO payment_requests (id, company_id, driver_id, trip_id, truck_id, category_id, supplier_id, currency_code, amount_minor)
           SELECT $2, company_id, driver_id, trip_id, truck_id, category_id, $3, currency_code, amount_minor FROM payment_requests WHERE id = $1`,
          [id, uuid(), theirs],
        ),
      ).toBe("payment_requests_supplier_fkey");
      await kit.ok(await paySupplier(company.admin, supplier, { docDate: TODAY, items: [item] }));
    });
  });
});
