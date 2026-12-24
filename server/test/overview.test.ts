import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Overview, RepairsReport, Todo, TruckCard } from "../src/overview.js";
import { NOON, RATES, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** The first screen of the owner and the card of a truck (docs/spec.md, section 27). */
describe("the first screen of the owner", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  const fresh = async (): Promise<{ company: Company; driver: Driver }> => {
    app.setNow(NOON);
    const company = await kit.newCompany(`Обзор ${++names}`, RATES);
    return { company, driver: await kit.newDriver(company, `Водитель ${names}`) };
  };
  const overview = async (company: Company, cookie = company.owner): Promise<Overview> => kit.ok(await get(app, "/api/overview", cookie));
  const attention = async (company: Company) => kit.ok<{ cash: number; trips: number }>(await get(app, "/api/attention", company.owner));
  const of = <Kind extends Todo["kind"]>(view: Overview, kind: Kind) => view.todo.filter((item): item is Extract<Todo, { kind: Kind }> => item.kind === kind);
  const card = async (company: Company, id: number): Promise<TruckCard> => kit.ok(await get(app, `/api/trucks/${id}/card`, company.owner));
  const category = async (company: Company, name: string) => Number((await app.query<{ id: string }>("SELECT id FROM expense_categories WHERE company_id = $1 AND name_ru = $2", [company.id, name]))[0]!.id);
  const spend = async (company: Company, body: { tripId?: number } & Record<string, unknown>) =>
    kit.ok<{ operation: { id: string } }>(await postJson(app, "/api/cash/expenses", { id: uuid(), expenseId: uuid(), docDate: TODAY, currency: "USD", scope: body.tripId === undefined ? "truck" : "trip", ...body }, company.owner), 201);

  it("a company that has nothing: six quiet months, nothing to do, no money", async () => {
    const { company } = await fresh();
    const view = await overview(company);
    expect(view.profit.map((item) => item.month)).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(new Set(view.profit.map((item) => item.profitUsdMinor))).toEqual(new Set(["0"]));
    expect(view).toMatchObject({ today: TODAY, trucks: [], todo: [], repairUsdMinor: "0" });
    expect(new Set(Object.values(view.money))).toEqual(new Set(["0"]));
    expect(await attention(company)).toEqual({ cash: 0, trips: 0 });
  });

  it("agrees with the reports: the profit of the month and where the money is", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    await kit.issued(company, driver, { amountMinor: "50000", tripId: trip.id });
    await kit.issue(company, driver.id, { amountMinor: "7000", tripId: trip.id });
    await spend(company, { categoryId: await category(company, "Шины"), amountMinor: "12000", truckId: trip.truckId });
    const [view, summary] = [await overview(company), await kit.ok<{ profit: { month: { profitUsdMinor: string } }; cash: { usdMinor: string }; drivers: { usdMinor: string; pendingUsdMinor: string } }>(await get(app, "/api/reports/summary", company.owner))];
    expect(view.profit.at(-1)!.profitUsdMinor).toBe(summary.profit.month.profitUsdMinor);
    expect(view.profit.at(-1)!.profitUsdMinor).toBe("-12000");
    expect(view.money).toMatchObject({ cashUsdMinor: summary.cash.usdMinor, driversUsdMinor: "50000", pendingUsdMinor: "7000" });
    expect(view.repairUsdMinor).toBe("12000");
  });

  it("a truck drives, comes back and stands: the state, and the matters that follow", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    expect((await overview(company)).trucks).toEqual([{ id: trip.truckId, plate: trip.plate, state: "go", days: null }]);

    await kit.issued(company, driver, { amountMinor: "10000", tripId: trip.id });
    await kit.ok(await kit.closeFor(company.owner, trip.id));
    // He still holds the money: the trip is not the owner's matter yet.
    expect(of(await overview(company), "confirmTrip")).toEqual([]);
    await kit.giveBack(company, driver.id, { amountMinor: "10000" });
    expect(of(await overview(company), "confirmTrip")).toEqual([{ kind: "confirmTrip", tripId: trip.id, plate: trip.plate }]);
    expect(await attention(company)).toEqual({ cash: 0, trips: 1 });
    await kit.confirmed(company, trip.id);

    app.setNow(new Date(NOON.getTime() + 2 * 86_400_000));
    const later = await overview(company);
    expect(later.trucks).toEqual([{ id: trip.truckId, plate: trip.plate, state: "idle", days: 2 }]);
    expect(of(later, "confirmTrip")).toEqual([]);
    expect(of(later, "buildTrip")).toMatchObject([{ truckId: trip.truckId, going: false, days: 2 }]);

    await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [trip.truckId]);
    expect(await overview(company)).toMatchObject({ trucks: [], todo: [] });
  });

  it("counts what waits on the desk, and tells apart what the driver says he has not received", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    await kit.ok(await postJson(app, "/api/me/money-requests", { id: uuid(), country: "uz", categoryId: await category(company, "Стоянка"), currency: "USD", amountMinor: "3000", checked: true }, driver.cookie), 201);
    expect(of(await overview(company), "confirm")).toEqual([{ kind: "confirm", count: 1, about: ["money"] }]);
    expect((await attention(company)).cash).toBe(1);

    const advance = await kit.issue(company, driver.id, { amountMinor: "5000", tripId: trip.id });
    expect(of(await overview(company), "denied")).toEqual([]);
    await kit.ok(await postJson(app, `/api/me/advances/${advance.id}/deny`, undefined, driver.cookie));
    expect(of(await overview(company), "denied")).toEqual([{ kind: "denied", driver: { id: driver.id, name: driver.name } }]);
  });

  it("a silent driver is called; a word that he was reached puts it off for a day", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    app.setNow(new Date(NOON.getTime() + 3 * 86_400_000));
    expect(of(await overview(company), "call")).toMatchObject([{ reason: "quiet", tripId: trip.id, plate: trip.plate, driver: { id: driver.id, name: driver.name, phone: null } }]);
    await kit.ok(await postJson(app, `/api/trips/${trip.id}/called`, undefined, company.owner));
    expect(of(await overview(company), "call")).toEqual([]);
    app.setNow(new Date(NOON.getTime() + 4 * 86_400_000));
    expect(of(await overview(company), "call")).toHaveLength(1);
    await kit.ok(await kit.closeFor(company.owner, trip.id));
    await kit.refused(await postJson(app, `/api/trips/${trip.id}/called`, undefined, company.owner), 409, "wrong_status");
  });

  it("the papers of a truck: reminded of two weeks before, renewed only forward, kept in the history", async () => {
    const { company } = await fresh();
    const { truck } = await kit.ok<{ truck: { id: number } }>(await postJson(app, "/api/trucks", { plate: "01 555 AAA", trailerType: "ref", tankLiters: 900, make: " DAF XF ", year: 2020, normL100km: 32, fridgeTankLiters: 220, insuranceUntil: "2026-12-10", inspectionUntil: "2026-12-11" }, company.admin), 201);
    expect(truck).toMatchObject({ make: "DAF XF", year: 2020, normL100km: 32, fridgeTankLiters: 220, insuranceUntil: "2026-12-10", inspectionUntil: "2026-12-11" });
    expect(of(await overview(company), "paper")).toEqual([{ kind: "paper", paper: "insurance", truckId: truck.id, plate: "01 555 AAA", until: "2026-12-10", daysLeft: 14 }]);

    const renew = (until: string, cookie = company.owner, kind = "insurance") => postJson(app, `/api/trucks/${truck.id}/papers`, { kind, until }, cookie);
    await kit.refused(await renew("2026-12-09"), 409, "paper_date");
    await kit.refused(await renew(TODAY, company.owner, "inspection"), 409, "paper_date");
    await kit.refused(await renew("2027-02-30"), 400, "bad_request");
    expect((await kit.ok<TruckCard>(await renew("2027-12-10"))).truck.insuranceUntil).toBe("2027-12-10");
    expect(of(await overview(company), "paper")).toEqual([]);
    expect(await app.query("SELECT before ->> 'insurance_until' AS was FROM audit_log WHERE company_id = $1 AND table_name = 'trucks' AND before IS NOT NULL", [company.id])).toEqual([{ was: "2026-12-10" }]);

    const refused = async (changes: object) => (await patchJson(app, `/api/trucks/${truck.id}`, changes, company.admin)).status;
    for (const bad of [{ year: 1950 }, { normL100km: 0 }, { fridgeTankLiters: 5000 }, { insuranceUntil: "2026-02-30" }, { make: "x".repeat(41) }]) expect(await refused(bad), JSON.stringify(bad)).toBe(400);
    for (const [column, value] of [["year", 1900], ["norm_l_100km", 0], ["fridge_tank_liters", 0], ["make", "' '"]] as const) {
      await expect(app.query(`UPDATE trucks SET ${column} = ${value} WHERE id = ${truck.id}`), column).rejects.toThrow(/check/);
    }
  });

  it("the card of a truck and the repairs of a period", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    const [tyres, engine, fine] = [await category(company, "Шины"), await category(company, "Двигатель"), await category(company, "Штрафы")];
    await spend(company, { categoryId: tyres, amountMinor: "12000", truckId: trip.truckId });
    await spend(company, { categoryId: engine, amountMinor: "3000", tripId: trip.id });
    await spend(company, { categoryId: fine, amountMinor: "500", truckId: trip.truckId });
    const wrong = await spend(company, { categoryId: tyres, amountMinor: "99900", truckId: trip.truckId });
    await kit.ok(await postJson(app, `/api/cash/documents/${wrong.operation.id}/cancel`, undefined, company.owner));

    const view = await card(company, trip.truckId);
    expect(view).toMatchObject({ state: "go", driving: { id: trip.id, driver: driver.name }, next: null, trips: [{ id: trip.id, profitUsdMinor: "-3000", closedOn: null }] });
    expect(view.expenses.map((item) => [item.nameRu, item.amountMinor])).toEqual([["Штрафы", "500"], ["Шины", "12000"]]);

    const repairs = await kit.ok<RepairsReport>(await get(app, `/api/reports/repairs?from=2026-11-01&to=2026-11-30`, company.owner));
    expect(repairs).toMatchObject({ usdMinor: "15000", trucks: [{ truck: { id: trip.truckId }, usdMinor: "15000" }] });
    expect(repairs.records.map((item) => [item.nameRu, item.amountMinor, item.trip])).toEqual([["Двигатель", "3000", trip.number], ["Шины", "12000", null]]);
    expect(await kit.ok(await get(app, `/api/reports/repairs?from=2026-10-01&to=2026-10-31`, company.owner))).toMatchObject({ usdMinor: "0", trucks: [], records: [] });
    await kit.refused(await get(app, `/api/reports/repairs?from=2026-10-31&to=2026-10-01`, company.owner), 400, "bad_period");
  });

  it("is for the owner and the admin of that company", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    const other = (await fresh()).company;
    const paths = ["/api/overview", "/api/attention", `/api/trucks/${trip.truckId}/card`, "/api/reports/repairs?from=2026-11-01&to=2026-11-30"];
    for (const path of paths) {
      for (const cookie of [driver.cookie, company.office]) await kit.refused(await get(app, path, cookie), 403, "forbidden");
      expect((await get(app, path)).status).toBe(401);
      expect((await get(app, path, company.admin)).status).toBe(200);
    }
    expect(await overview(other)).toMatchObject({ trucks: [], todo: [] });
    await kit.refused(await get(app, `/api/trucks/${trip.truckId}/card`, other.owner), 404, "not_found");
    for (const [path, body] of [[`/api/trucks/${trip.truckId}/papers`, { kind: "insurance", until: "2027-01-01" }], [`/api/trips/${trip.id}/called`, undefined]] as const) {
      await kit.refused(await postJson(app, path, body, other.owner), 404, "not_found");
      await kit.refused(await postJson(app, path, body, driver.cookie), 403, "forbidden");
    }
  });
});
