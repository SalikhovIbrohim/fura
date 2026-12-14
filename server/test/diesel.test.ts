import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, RATES, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The sale of diesel (docs/spec.md, section 17): the owner drains what is left in the tanks and sells it; the money
 * comes into the cash desk as income of the trip the truck came back from, with the litres kept per truck.
 */
describe("the sale of diesel", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Diesel", [...RATES, ["KZT", "2026-10-01", "500"]]);
  });

  afterAll(async () => {
    await app?.close();
  });

  const onRoad = async (of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    const trip = await kit.tripOnRoad(of, driver);
    return { driver, trip };
  };
  type Operation = { id: string; kind: string; currency: string; amountMinor: string; truck: { id: number } | null; trip: { id: number } | null; hiddenAt: string | null };
  const sell = (cookie: string, body: object) => postJson(app, "/api/diesel-sales", body, cookie);
  const sale = (truckId: number, changes: object = {}) => ({ id: uuid(), saleId: uuid(), docDate: TODAY, truckId, litersMilli: "150000", currency: "USD", amountMinor: "12000", ...changes });
  type Diesel = { trucks: { truck: { id: number }; litersMilli: string; incomeUsdMinor: string }[]; litersMilli: string; incomeUsdMinor: string };
  const report = async (cookie: string) => kit.ok<Diesel>(await get(app, `/api/reports/diesel?from=${TODAY}&to=${TODAY}`, cookie));
  const refuse = async (sql: string, values: unknown[]) => {
    try {
      await app.query(sql, values);
      return "accepted";
    } catch (error) {
      return (error as { constraint?: string }).constraint;
    }
  };

  it("the owner sells: money into the desk, income of the latest trip of the truck with no load, the litres in the report; cancelled, it is gone", async () => {
    const { trip } = await onRoad();
    const before = await kit.tripTotals(company, trip.id);
    const body = sale(trip.truckId);
    const sold = await kit.ok<{ operation: Operation }>(await sell(company.owner, body), 201);
    expect(sold.operation).toMatchObject({ kind: "diesel_sale", currency: "USD", amountMinor: "12000", truck: { id: trip.truckId }, trip: { id: trip.id }, hiddenAt: null });
    expect(await app.query("SELECT account, amount_minor::text AS amount, trip_id::int AS trip, truck_id::int AS truck, load_id FROM entry_lines WHERE document_id = $1 ORDER BY id", [body.id])).toEqual([
      { account: "cash", amount: "12000", trip: null, truck: null, load_id: null },
      { account: "income", amount: "-12000", trip: trip.id, truck: trip.truckId, load_id: null },
    ]);
    // Sent twice, stored once; the same document for another sale is not the same request.
    expect((await sell(company.owner, body)).status).toBe(200);
    expect(await (await sell(company.owner, { ...body, saleId: uuid() })).json()).toEqual({ error: "id_conflict" });
    const after = await kit.tripTotals(company, trip.id);
    expect(BigInt(after.incomeUsdMinor) - BigInt(before.incomeUsdMinor)).toBe(12000n);
    expect(BigInt(after.profitUsdMinor) - BigInt(before.profitUsdMinor)).toBe(12000n);
    // In tenge too, and the report adds both up in dollars.
    await kit.ok(await sell(company.admin, sale(trip.truckId, { currency: "KZT", amountMinor: "5000000", litersMilli: "50000" })), 201);
    const row = (await report(company.owner)).trucks.find((item) => item.truck.id === trip.truckId)!;
    expect(row).toMatchObject({ litersMilli: "200000", incomeUsdMinor: "22000" });
    // In the list of the desk, and cancelled from it by the owner himself.
    const listed = await kit.ok<{ operations: Operation[] }>(await get(app, "/api/cash/operations", company.owner));
    expect(listed.operations.map((item) => item.id)).toContain(body.id);
    const cancelled = await kit.ok<{ operation: Operation }>(await postJson(app, `/api/cash/documents/${body.id}/cancel`, undefined, company.owner));
    expect(cancelled.operation.hiddenAt).not.toBeNull();
    expect((await report(company.owner)).trucks.find((item) => item.truck.id === trip.truckId)).toMatchObject({ litersMilli: "50000", incomeUsdMinor: "10000" });
    expect((await kit.tripTotals(company, trip.id)).incomeUsdMinor).toBe(String(BigInt(before.incomeUsdMinor) + 10000n));
  });

  it("refuses: a truck with no trip that has left, a trip of another truck, a truck and a trip of another company; the office and a driver sell nothing", async () => {
    const { driver, trip } = await onRoad();
    const other = await onRoad();
    const waiting = await kit.newTrip(company, (await kit.newDriver(company, `Водитель ${++names}`)).id, false);
    expect(await (await sell(company.owner, sale(waiting.truckId))).json()).toEqual({ error: "truck_no_trip" });
    expect(await (await sell(company.owner, sale(waiting.truckId, { tripId: waiting.id }))).json()).toEqual({ error: "wrong_status" });
    expect((await sell(company.owner, sale(trip.truckId, { tripId: other.trip.id }))).status).toBe(404);
    expect((await sell(company.owner, sale(trip.truckId, { litersMilli: "0" }))).status).toBe(400);
    expect((await sell(company.office, sale(trip.truckId))).status).toBe(403);
    expect((await sell(driver.cookie, sale(trip.truckId))).status).toBe(403);
    expect((await get(app, `/api/reports/diesel?from=${TODAY}&to=${TODAY}`, company.office)).status).toBe(403);
    const stranger = await kit.newCompany("Diesel elsewhere");
    expect((await sell(stranger.owner, sale(trip.truckId))).status).toBe(404);
    expect((await sell(stranger.owner, sale(trip.truckId, { tripId: trip.id }))).status).toBe(404);
    await kit.ok(await sell(company.owner, sale(trip.truckId, { tripId: trip.id })), 201);
    expect((await report(stranger.owner)).trucks).toEqual([]);
  });

  it("the database keeps it: income without a load only in a sale of diesel, a sale is not changed or deleted, its trip is the trip of its truck", async () => {
    const { trip } = await onRoad();
    const other = await onRoad();
    const body = sale(trip.truckId);
    await kit.ok(await sell(company.owner, body), 201);
    expect(await refuse("UPDATE diesel_sales SET liters_milli = 1 WHERE id = $1", [body.saleId])).toBe("diesel_sales_immutable");
    expect(await refuse("DELETE FROM diesel_sales WHERE id = $1", [body.saleId])).toBe("diesel_sales_immutable");
    expect(
      await refuse(
        `INSERT INTO diesel_sales (id, company_id, document_id, trip_id, truck_id, liters_milli, amount_minor, currency_code)
         SELECT $2, company_id, $3, trip_id, $4, liters_milli, amount_minor, currency_code FROM diesel_sales WHERE id = $1`,
        [body.saleId, uuid(), uuid(), other.trip.truckId],
      ),
    ).toBe("diesel_sales_trip_truck_fkey");
    // Income of no load in a document that is no sale of diesel: refused by the trigger of the lines.
    const stray = async (kind: string, placed = true) => {
      const client = new pg.Client({ connectionString: app.databaseUrl });
      await client.connect();
      try {
        await client.query("BEGIN");
        const id = uuid();
        await client.query("INSERT INTO documents (id, company_id, kind, doc_date, value_date, trip_id, truck_id) VALUES ($1, $2, $3, $4, $4, $5, $6)", [id, company.id, kind, TODAY, trip.id, trip.truckId]);
        await client.query(
          "INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, trip_id, truck_id) VALUES ($1, $2, 'income', 'USD', -100, 1, -100, $3, $4)",
          [company.id, id, placed ? trip.id : null, placed ? trip.truckId : null],
        );
        return "accepted";
      } catch (error) {
        return (error as { constraint?: string }).constraint;
      } finally {
        await client.query("ROLLBACK");
        await client.end();
      }
    };
    expect(await stray("cash_expense")).toBe("entry_lines_income_load");
    expect(await stray("diesel_sale")).toBe("accepted");
    // And income never without its trip and truck.
    expect(await stray("diesel_sale", false)).toBe("entry_lines_dimensions_check");
  });
});
