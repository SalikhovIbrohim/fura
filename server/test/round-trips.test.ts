import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Rounds from Tashkent to Tashkent (docs/spec.md, section 17): with company_settings.round_trips on, a trip the
 * driver closes opens the next one by itself, the driver sends it on the road as he leaves, and the owner confirms a
 * trip only once the driver has handed everything back. With the setting off nothing of this happens.
 */
describe("rounds from Tashkent to Tashkent", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Rounds");
    await kit.ok(await patchJson(app, "/api/company-settings", { roundTrips: true }, company.admin));
  });

  afterAll(async () => {
    await app?.close();
  });

  const onRoad = async (of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    const trip = await kit.tripOnRoad(of, driver);
    return { driver, trip };
  };
  const tripsOf = (driverId: number) =>
    app.query<{ id: number; number: number; status: string; truck_id: number; salary_minor: string; odometer_start_km: number | null }>(
      "SELECT id::int AS id, number, status, truck_id::int AS truck_id, salary_minor::text AS salary_minor, odometer_start_km FROM trips WHERE driver_id = $1 ORDER BY number",
      [driverId],
    );

  it("the setting is shown and changed by the admin alone, and is off for a new company", async () => {
    const fresh = await kit.newCompany("Rounds off");
    expect((await kit.ok<{ settings: { roundTrips: boolean } }>(await get(app, "/api/company-settings", fresh.admin))).settings.roundTrips).toBe(false);
    expect((await patchJson(app, "/api/company-settings", { roundTrips: true }, fresh.owner)).status).toBe(403);
    expect((await kit.ok<{ settings: { roundTrips: boolean } }>(await patchJson(app, "/api/company-settings", { roundTrips: true }, fresh.admin))).settings.roundTrips).toBe(true);
    expect((await patchJson(app, "/api/company-settings", { roundTrips: "yes" }, fresh.admin)).status).toBe(400);
  });

  it("the admin renames the app of his company alone: the header of everyone in it shows the new name", async () => {
    const mine = await kit.newCompany("Renamed");
    const other = await kit.newCompany("Not renamed");
    const before = (await kit.ok<{ company: { appName: string } }>(await get(app, "/api/me", other.admin))).company.appName;

    expect((await patchJson(app, "/api/company-settings", { appName: "Trucknote" }, mine.owner)).status).toBe(403);
    expect((await patchJson(app, "/api/company-settings", { appName: "   " }, mine.admin)).status).toBe(400);
    expect((await patchJson(app, "/api/company-settings", { appName: "x".repeat(41) }, mine.admin)).status).toBe(400);
    expect((await kit.ok<{ settings: { appName: string } }>(await patchJson(app, "/api/company-settings", { appName: "  Trucknote  " }, mine.admin))).settings.appName).toBe("Trucknote");

    expect((await kit.ok<{ company: { appName: string } }>(await get(app, "/api/me", mine.owner))).company.appName).toBe("Trucknote");
    expect((await kit.ok<{ company: { appName: string } }>(await get(app, "/api/me", other.admin))).company.appName).toBe(before);
    expect(await app.query("SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_settings' AND after ->> 'app_name' = 'Trucknote'", [mine.id])).toEqual([{ n: 1 }]);
  });

  it("closing opens the next trip of the same truck and driver, created, with no salary; the driver sends it on the road", async () => {
    const { driver, trip } = await onRoad();
    await kit.ok(await kit.closeMine(driver.cookie));
    const [first, next] = await tripsOf(driver.id);
    expect(first).toMatchObject({ id: trip.id, status: "closed_by_driver" });
    expect(next).toMatchObject({ status: "created", truck_id: trip.truckId, salary_minor: "0", odometer_start_km: null });
    expect(next!.number).toBeGreaterThan(first!.number);

    const me = await kit.ok<{ trip: unknown; nextTrip: { id: number; number: number } | null }>(await get(app, "/api/me/driver", driver.cookie));
    expect(me.trip).toBeNull();
    expect(me.nextTrip).toMatchObject({ id: next!.id, number: next!.number });

    const started = await kit.ok<{ trip: { id: number; odometerStartKm: number } }>(await postJson(app, "/api/me/trip/start", { odometerStartKm: 101_600 }, driver.cookie));
    expect(started.trip).toMatchObject({ id: next!.id, odometerStartKm: 101_600 });
    expect((await tripsOf(driver.id))[1]).toMatchObject({ status: "in_transit", odometer_start_km: 101_600 });
    // Nothing waits any more.
    expect(await (await postJson(app, "/api/me/trip/start", { odometerStartKm: 101_600 }, driver.cookie)).json()).toEqual({ error: "no_trip" });
    expect((await kit.ok<{ nextTrip: unknown }>(await get(app, "/api/me/driver", driver.cookie))).nextTrip).toBeNull();
  });

  it("no second created trip when one is planned already, and none at all with the setting off", async () => {
    const { driver, trip } = await onRoad();
    // The owner planned the next round himself.
    await kit.ok(await postJson(app, "/api/trips", { truckId: trip.truckId, driverId: driver.id }, company.owner), 201);
    await kit.ok(await kit.closeMine(driver.cookie));
    expect((await tripsOf(driver.id)).map((row) => row.status)).toEqual(["closed_by_driver", "created"]);

    const off = await kit.newCompany("Rounds still off");
    const other = await onRoad(off);
    await kit.ok(await kit.closeMine(other.driver.cookie));
    expect((await tripsOf(other.driver.id)).map((row) => row.status)).toEqual(["closed_by_driver"]);
    expect(await (await postJson(app, "/api/me/trip/start", { odometerStartKm: 1 }, other.driver.cookie)).json()).toEqual({ error: "no_trip" });
  });

  it("is not confirmed while the driver holds money or an advance waits for him; confirmed once he has handed it back", async () => {
    const { driver, trip } = await onRoad();
    await kit.issued(company, driver, { currency: "USD", amountMinor: "50000" });
    await kit.ok(await kit.closeMine(driver.cookie));
    const refused = await kit.confirmTripAs(company.owner, trip.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "wallet_not_settled" });

    // He hands back 400.00 of the 500.00 and the rest is still with him.
    await kit.giveBack(company, driver.id, { currency: "USD", amountMinor: "40000" });
    expect(await (await kit.confirmTripAs(company.owner, trip.id)).json()).toEqual({ error: "wallet_not_settled" });
    await kit.giveBack(company, driver.id, { currency: "USD", amountMinor: "10000" });
    // A top-up that he has not confirmed is money that is not settled either.
    const pending = await kit.issue(company, driver.id, { currency: "USD", amountMinor: "1000" });
    expect(await (await kit.confirmTripAs(company.owner, trip.id)).json()).toEqual({ error: "wallet_not_settled" });
    await kit.ok(await kit.cancelAdvance(company.owner, pending.id));

    const { answer } = await kit.confirmed(company, trip.id, { salaryMinor: "45000" });
    expect(answer.trip.status).toBe("confirmed");
    expect(await kit.salaryOf(company, driver.id)).toMatchObject({ accruedUsdMinor: "45000" });
  });

  it("an overspend is settled by a top-up the driver confirms", async () => {
    const { driver, trip } = await onRoad();
    await kit.issued(company, driver, { currency: "USD", amountMinor: "10000" });
    // He paid 150.00 out of 100.00: the company owes him 50.00.
    await kit.spend(driver, await kit.categoryId(company, "Питание"), { amountMinor: "15000", currency: "USD" });
    await kit.ok(await kit.closeMine(driver.cookie));
    expect(await (await kit.confirmTripAs(company.owner, trip.id)).json()).toEqual({ error: "wallet_not_settled" });
    await kit.issued(company, driver, { currency: "USD", amountMinor: "5000" });
    expect((await kit.confirmed(company, trip.id)).answer.trip.status).toBe("confirmed");
  });

  it("with the setting off the wallet does not stop the confirmation", async () => {
    const off = await kit.newCompany("Rounds off, money kept");
    const { driver, trip } = await onRoad(off);
    await kit.issued(off, driver, { currency: "USD", amountMinor: "50000" });
    await kit.ok(await kit.closeMine(driver.cookie));
    expect((await kit.confirmed(off, trip.id)).answer.trip.status).toBe("confirmed");
  });

  it("a new trip takes no salary from the driver's card", async () => {
    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    await app.query("UPDATE drivers SET default_salary_minor = 30000 WHERE id = $1", [driver.id]);
    const trip = await kit.newTrip(company, driver.id);
    expect((await tripsOf(driver.id)).find((row) => row.id === trip.id)!.salary_minor).toBe("0");
  });
});
