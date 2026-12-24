import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, RATES, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** The points of the admin, the marks of the drivers, the odometer from the departure to the end (docs/spec.md, section 21). */

const TASHKENT = { lat: 41.31, lng: 69.28 };
const BORDER = { lat: 41.6, lng: 69.1 };
const ALMATY = { lat: 43.24, lng: 76.89 };
const DESERT = { lat: 44.5, lng: 66 };

describe("points, marks and the odometer", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await mapped("Road");
  });
  afterAll(async () => {
    await app?.close();
  });

  type Point = { id: number; name: string; isBase: boolean; isActive: boolean };
  type Road = {
    trip: { id: number; odometerStartKm: number } | null;
    marks: Array<{ kind: string; point: { name: string } | null; odometerKm: number; happenedAt: string; lat: number | null }>;
    lastOdometerKm: number;
    country: string;
    hasBase: boolean;
    atBase: boolean;
    way: { stops: Array<{ name: string }>; next: { name: string } | null; leftKm: number } | null;
    toFix: Array<{ tripId: number; which: string; odometerKm: number; notBelowKm: number }>;
  };
  const addPoint = async (of: Company, body: object): Promise<Point> => (await kit.ok<{ point: Point }>(await postJson(app, "/api/points", body, of.admin), 201)).point;
  const mapped = async (name: string): Promise<Company> => {
    const of = await kit.newCompany(name, RATES);
    await addPoint(of, { name: "Ташкент", country: "uz", ...TASHKENT, isBase: true });
    await addPoint(of, { name: "Граница, Жибек Жолы", country: "kz", ...BORDER, radiusKm: 15 });
    await addPoint(of, { name: "Алматы", country: "kz", ...ALMATY, radiusKm: 30 });
    return of;
  };
  /** A driver whose trip is put together and waits for him to leave. */
  const waiting = async (of: Company = company) => {
    const driver = await kit.newDriver(of, `Водитель ${++names}`);
    return { driver, trip: await kit.newTrip(of, driver.id, false) };
  };
  const leave = (driver: Driver, odometerStartKm = 1_000, place: object | undefined = TASHKENT) => postJson(app, "/api/me/trip/start", { odometerStartKm, ...(place && { place }) }, driver.cookie);
  const onRoad = async (of: Company = company) => {
    const it = await waiting(of);
    await kit.ok(await leave(it.driver));
    return it;
  };
  const mark = (driver: Pick<Driver, "cookie">, place: object, odometerKm: number, changes: object = {}) => postJson(app, "/api/me/marks", { id: uuid(), place, odometerKm, ...changes }, driver.cookie);
  const marked = async (driver: Driver, place: object, odometerKm: number, changes: object = {}): Promise<Road> => (await kit.ok<{ road: Road }>(await mark(driver, place, odometerKm, changes), 201)).road;
  const road = async (driver: Driver): Promise<Road> => kit.ok(await get(app, "/api/me/road", driver.cookie));
  const end = (driver: Driver, body: object) => postJson(app, "/api/me/trip/close", body, driver.cookie);
  const answer = async (response: Response) => ({ status: response.status, ...((await response.json()) as object) });

  describe("before the button is pressed", () => {
    it("the driver sees the point he stands at, nothing away from the points, and the last reading of his truck", async () => {
      const { driver } = await waiting();
      const place = async (at: object) => kit.ok<{ point: { name: string; isBase: boolean } | null }>(await postJson(app, "/api/me/place", at, driver.cookie));
      expect(await place(TASHKENT)).toEqual({ point: { name: "Ташкент", isBase: true } });
      expect(await place(DESERT)).toEqual({ point: null });
      expect((await postJson(app, "/api/me/place", TASHKENT, company.owner)).status).toBe(403);
      expect((await postJson(app, "/api/me/place", { lat: 41 }, driver.cookie)).status).toBe(400);
      // Another company has its own points.
      const other = await kit.newCompany("Nowhere", RATES);
      const stranger = await kit.newDriver(other, "Чужой");
      expect(await kit.ok(await postJson(app, "/api/me/place", TASHKENT, stranger.cookie))).toEqual({ point: null });
      const next = async () => (await kit.ok<{ nextTrip: { previousOdometerKm: number } }>(await get(app, "/api/me/driver", driver.cookie))).nextTrip.previousOdometerKm;
      expect(await next()).toBe(0);
    });
  });

  describe("the points", () => {
    it("the admin adds, moves and switches off; the owner reads; a driver and the office do not", async () => {
      const point = await addPoint(company, { name: "  Шымкент ", country: "kz", lat: 42.32, lng: 69.59 });
      expect(point).toEqual({ id: point.id, name: "Шымкент", country: "kz", lat: 42.32, lng: 69.59, radiusKm: 10, isBase: false, isActive: true });
      await kit.refused(await postJson(app, "/api/points", { name: "шымкент", country: "kz", lat: 1, lng: 1 }, company.admin), 409, "duplicate");
      expect((await kit.ok<{ point: object }>(await patchJson(app, `/api/points/${point.id}`, { lat: 42.4, radiusKm: 200 }, company.admin))).point).toMatchObject({ lat: 42.4, lng: 69.59, radiusKm: 200 });
      await kit.ok(await patchJson(app, `/api/points/${point.id}`, { isActive: false }, company.admin));
      for (const wrong of [{ lat: 91 }, { lng: -181 }, { radiusKm: 0 }, { radiusKm: 201 }, { country: "de" }, { name: " " }]) await kit.refused(await patchJson(app, `/api/points/${point.id}`, wrong, company.admin), 400, "bad_request");
      const { driver } = await waiting();
      expect((await get(app, "/api/points", company.owner)).status).toBe(200);
      for (const cookie of [company.owner, company.office, driver.cookie]) await kit.refused(await postJson(app, "/api/points", { name: "x", country: "kz", lat: 1, lng: 1 }, cookie), 403, "forbidden");
      await kit.refused(await get(app, "/api/points", driver.cookie), 403, "forbidden");
      expect(await kit.count("audit_log WHERE table_name = 'points' AND row_id = $1", [String(point.id)])).toBe(3);
      const other = await kit.newCompany("Other map", RATES);
      expect(await kit.ok(await get(app, "/api/points", other.owner))).toEqual({ points: [] });
      await kit.refused(await patchJson(app, `/api/points/${point.id}`, { isActive: true }, other.admin), 404, "not_found");
    });

    it("the last base stays a base in use", async () => {
      const of = await mapped("Bases");
      const base = (await kit.ok<{ points: Point[] }>(await get(app, "/api/points", of.admin))).points.find((point) => point.isBase)!;
      await kit.refused(await patchJson(app, `/api/points/${base.id}`, { isActive: false }, of.admin), 409, "last_base");
      await kit.refused(await patchJson(app, `/api/points/${base.id}`, { isBase: false }, of.admin), 409, "last_base");
      await kit.ok(await patchJson(app, `/api/points/${base.id}`, { name: "База" }, of.admin));
      await addPoint(of, { name: "Андижан", country: "uz", lat: 40.78, lng: 72.34, isBase: true });
      await kit.ok(await patchJson(app, `/api/points/${base.id}`, { isActive: false }, of.admin));
    });
  });

  describe("on the way", () => {
    it("the departure is the first mark; the next ones find their point, or are away from all of them", async () => {
      const { driver, trip } = await onRoad();
      const start = await road(driver);
      expect(start).toMatchObject({ trip: { id: trip.id, odometerStartKm: 1_000 }, lastOdometerKm: 1_000, country: "uz", hasBase: true, atBase: false });
      expect(start.marks).toMatchObject([{ kind: "start", point: { name: "Ташкент" }, odometerKm: 1_000 }]);

      expect(await marked(driver, { ...BORDER, accuracyM: 12.4 }, 1_050)).toMatchObject({ country: "kz", lastOdometerKm: 1_050 });
      const away = await marked(driver, DESERT, 1_300);
      expect(away.marks.map((item) => item.point?.name ?? null)).toEqual(["Ташкент", "Граница, Жибек Жолы", null]);
      // Away from the points the country stays the one he entered.
      expect(away.country).toBe("kz");
    });

    it("the odometer never goes back, a jump is asked about, the same mark sent twice is one", async () => {
      const { driver } = await onRoad();
      await kit.refused(await mark(driver, BORDER, 999), 409, "odometer_below");
      expect(await answer(await mark(driver, BORDER, 6_001))).toEqual({ status: 409, error: "check", checks: ["odometer"] });
      const id = uuid();
      await marked(driver, BORDER, 6_001, { id, checked: true });
      expect((await mark(driver, BORDER, 6_001, { id })).status).toBe(200);
      expect((await road(driver)).marks).toHaveLength(2);
      const stranger = await onRoad();
      await kit.refused(await mark(stranger.driver, BORDER, 6_001, { id }), 409, "id_conflict");
    });

    it("a mark kept in the phone carries its own time, never later than now nor before the departure", async () => {
      const { driver } = await onRoad();
      app.setNow(new Date(NOON.getTime() + 7_200_000));
      try {
        const said = new Date(NOON.getTime() + 3_600_000).toISOString();
        expect((await marked(driver, BORDER, 1_010, { happenedAt: said })).marks.at(-1)!.happenedAt).toBe(said);
        expect((await marked(driver, BORDER, 1_020, { happenedAt: "2030-01-01T00:00:00Z" })).marks.at(-1)!.happenedAt).toBe(new Date(NOON.getTime() + 7_200_000).toISOString());
        expect((await marked(driver, BORDER, 1_030, { happenedAt: "2020-01-01T00:00:00Z" })).marks.at(-1)!.happenedAt).toBe(NOON.toISOString());
      } finally {
        app.setNow(NOON);
      }
    });

    it("no trip, no mark; a mark needs its place; the owner makes none", async () => {
      const { driver } = await waiting();
      await kit.refused(await mark(driver, BORDER, 1), 409, "no_trip");
      expect((await postJson(app, "/api/me/marks", { id: uuid(), odometerKm: 1 }, driver.cookie)).status).toBe(400);
      await kit.refused(await mark({ cookie: company.owner }, BORDER, 1), 403, "forbidden");
      await kit.refused(await get(app, "/api/me/road", company.admin), 403, "forbidden");
      expect(await road(driver)).toMatchObject({ trip: null, marks: [], way: null });
    });

    it("the line of the way: the cities of the loads and the points between them, when the map knows them all", async () => {
      const of = await mapped("Way");
      const cities = [];
      for (const nameRu of ["Ташкент", "Алматы", "Омск"]) cities.push((await kit.ok<{ city: { id: number } }>(await postJson(app, "/api/cities", { nameRu, nameUz: nameRu }, of.admin), 201)).city.id);
      const client = (await kit.ok<{ client: { id: number } }>(await postJson(app, "/api/clients", { name: "Клиент" }, of.admin), 201)).client.id;
      const load = (tripId: number, from: number, to: number) =>
        postJson(app, `/api/trips/${tripId}/loads`, { id: uuid(), documentId: uuid(), clientId: client, fromCityId: from, toCityId: to, loadDate: "2026-11-26", currency: "USD", amountMinor: "100" }, of.owner);
      const { driver, trip } = await onRoad(of);
      expect((await road(driver)).way).toBeNull();
      await kit.ok(await load(trip.id, cities[0]!, cities[1]!), 201);
      const way = (await road(driver)).way!;
      expect(way.stops.map((stop) => stop.name)).toEqual(["Ташкент", "Граница", "Алматы"]);
      expect(way.next!.name).toBe("Граница");
      expect((await marked(driver, BORDER, 1_050)).way!.next!.name).toBe("Алматы");
      await kit.ok(await load(trip.id, cities[1]!, cities[2]!), 201);
      expect((await road(driver)).way).toBeNull();
    });
  });

  describe("the end", () => {
    it("at a base after a mark there, with the odometer of that mark", async () => {
      const { driver, trip } = await onRoad();
      await kit.refused(await end(driver, { odometerEndKm: 1_000 }), 409, "not_at_base");
      await marked(driver, BORDER, 1_050);
      await kit.refused(await end(driver, { odometerEndKm: 1_050 }), 409, "not_at_base");
      expect((await marked(driver, TASHKENT, 1_100)).atBase).toBe(true);
      await kit.ok(await end(driver, { odometerEndKm: 1_100 }));
      expect(await kit.tripRow(trip.id)).toMatchObject({ status: "closed_by_driver", odometer_end_km: 1_100 });
      expect(await app.query("SELECT kind, odometer_km FROM trip_marks WHERE trip_id = $1 ORDER BY odometer_km", [trip.id])).toEqual([
        { kind: "start", odometer_km: 1_000 },
        { kind: "road", odometer_km: 1_050 },
        { kind: "end", odometer_km: 1_100 },
      ]);
    });

    it("a second mark at the base without driving is not the end of a trip", async () => {
      const { driver } = await onRoad();
      expect((await marked(driver, TASHKENT, 1_000)).atBase).toBe(false);
      await kit.refused(await end(driver, { odometerEndKm: 1_000 }), 409, "not_at_base");
    });

    it("without a place: asked once more, the odometer typed, and the end has no place", async () => {
      const { driver, trip } = await onRoad();
      await marked(driver, BORDER, 1_050);
      await kit.refused(await end(driver, { odometerEndKm: 1_049, noLocation: true, checked: true }), 409, "odometer_below");
      expect(await answer(await end(driver, { odometerEndKm: 7_000, noLocation: true }))).toEqual({ status: 409, error: "check", checks: ["no_location", "odometer"] });
      await kit.ok(await end(driver, { odometerEndKm: 1_200, noLocation: true, checked: true }));
      expect(await app.query("SELECT lat, point_id, odometer_km FROM trip_marks WHERE trip_id = $1 AND kind = 'end'", [trip.id])).toEqual([{ lat: null, point_id: null, odometer_km: 1_200 }]);
    });

    it("a company with no base ends its trips by the odometer alone", async () => {
      const of = await kit.newCompany("No map", RATES);
      const { driver } = await onRoad(of);
      expect((await road(driver)).hasBase).toBe(false);
      await kit.ok(await end(driver, { odometerEndKm: 2_000 }));
    });
  });

  describe("the odometer the driver typed", () => {
    const say = (cookie: string | undefined, tripId: number, what: string, body?: object) => postJson(app, `/api/trips/${tripId}/odometer/${what}`, body, cookie);
    const fix = (driver: Driver, tripId: number, odometerKm: number) => postJson(app, `/api/me/trips/${tripId}/odometer`, { odometerKm }, driver.cookie);
    const waits = async (): Promise<number[]> => (await kit.ok<{ odometers: Array<{ tripId: number }> }>(await get(app, "/api/odometers", company.owner))).odometers.map((item) => item.tripId);

    it("not below the one the truck came back with", async () => {
      const { driver, trip } = await onRoad();
      await marked(driver, TASHKENT, 1_500);
      await kit.ok(await end(driver, { odometerEndKm: 1_500 }));
      const next = await kit.newDriver(company, `Водитель ${++names}`);
      await kit.ok(await postJson(app, "/api/trips", { truckId: trip.truckId, driverId: next.id }, company.owner), 201);
      await kit.refused(await leave(next, 1_499), 409, "odometer_below");
      await kit.ok(await leave(next, 1_500));
    });

    it("the owner agrees, or sends it back and the driver types it again, between its neighbours", async () => {
      const { driver, trip } = await onRoad();
      expect(await waits()).toContain(trip.id);
      await marked(driver, BORDER, 1_050);
      await kit.ok(await say(company.owner, trip.id, "reject", { which: "start" }));
      expect(await waits()).not.toContain(trip.id);
      expect((await road(driver)).toFix).toEqual([{ tripId: trip.id, number: trip.number, which: "start", odometerKm: 1_000, notBelowKm: 0 }]);
      // It waits for the driver now, not for the owner.
      await kit.refused(await say(company.owner, trip.id, "confirm"), 409, "wrong_status");
      await kit.refused(await fix(driver, trip.id, 1_051), 409, "odometer_above");
      const stranger = await onRoad();
      await kit.refused(await fix(stranger.driver, trip.id, 990), 404, "not_found");
      await kit.ok(await fix(driver, trip.id, 990));
      expect((await road(driver)).marks[0]).toMatchObject({ kind: "start", odometerKm: 990 });
      await kit.refused(await fix(driver, trip.id, 991), 409, "wrong_status");
      expect(await waits()).toContain(trip.id);
      await kit.ok(await say(company.admin, trip.id, "confirm"));
      await kit.ok(await say(company.admin, trip.id, "confirm"));
      expect(await waits()).not.toContain(trip.id);
    });

    it("the one at the end, while the trip waits for the owner", async () => {
      const { driver, trip } = await onRoad();
      await kit.refused(await say(company.owner, trip.id, "reject", { which: "end" }), 409, "wrong_status");
      await marked(driver, BORDER, 1_050);
      await marked(driver, TASHKENT, 1_100);
      await kit.ok(await end(driver, { odometerEndKm: 1_100 }));
      await kit.ok(await say(company.owner, trip.id, "reject", { which: "end" }));
      expect((await road(driver)).toFix).toMatchObject([{ tripId: trip.id, which: "end", odometerKm: 1_100, notBelowKm: 1_050 }]);
      await kit.refused(await fix(driver, trip.id, 1_049), 409, "odometer_below");
      await kit.ok(await fix(driver, trip.id, 1_090));
      expect(await kit.tripRow(trip.id)).toMatchObject({ odometer_end_km: 1_090 });
    });

    it("is the owner's and the admin's to judge, of their own company", async () => {
      const { driver, trip } = await onRoad();
      await kit.refused(await say(undefined, trip.id, "confirm"), 401, "unauthorized");
      for (const cookie of [driver.cookie, company.office]) await kit.refused(await say(cookie, trip.id, "confirm"), 403, "forbidden");
      const other = await kit.newCompany("Judges", RATES);
      await kit.refused(await say(other.owner, trip.id, "confirm"), 404, "not_found");
      await kit.refused(await say(other.owner, trip.id, "reject", { which: "start" }), 404, "not_found");
      expect(await kit.ok(await get(app, "/api/odometers", other.owner))).toEqual({ odometers: [] });
    });
  });

  describe("what the database keeps", () => {
    const refusedBy = async (sql: string, params: unknown[] = []): Promise<string | null> => {
      try {
        await app.query(sql, params);
        return null;
      } catch (error) {
        return (error as { constraint?: string }).constraint ?? (error as { code: string }).code;
      }
    };

    it("a point: its name, its country, its place and its radius", async () => {
      const add = (changes: object) => {
        const v = { name: `Т${uuid()}`, country: "kz", lat: 1, lng: 1, radius: 10, ...changes };
        return refusedBy("INSERT INTO points (company_id, name, country, lat, lng, radius_km) VALUES ($1, $2, $3, $4, $5, $6)", [company.id, v.name, v.country, v.lat, v.lng, v.radius]);
      };
      expect(await add({})).toBeNull();
      expect(await add({ name: " алматы" })).toBe("points_name_key");
      expect(await add({ name: " " })).toBe("points_name_check");
      expect(await add({ country: "xx" })).toBe("points_country_check");
      expect(await add({ lat: 91 })).toBe("points_lat_check");
      expect(await add({ lng: 181 })).toBe("points_lng_check");
      expect(await add({ radius: 201 })).toBe("points_radius_check");
    });

    it("a mark: a trip of its driver, a point of its company, one departure and one end, never changed nor deleted", async () => {
      const [a, b] = [await onRoad(), await onRoad()];
      const other = await mapped("Marks of others");
      const theirPoint = (await kit.ok<{ points: Point[] }>(await get(app, "/api/points", other.owner))).points[0]!.id;
      const add = (changes: object) => {
        const v = { driver: a.driver.id, kind: "road", lat: 1 as number | null, lng: 1 as number | null, point: null as number | null, km: 5, ...changes };
        return refusedBy("INSERT INTO trip_marks (id, company_id, trip_id, driver_id, kind, lat, lng, point_id, odometer_km, happened_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())", [uuid(), company.id, a.trip.id, v.driver, v.kind, v.lat, v.lng, v.point, v.km]);
      };
      expect(await add({})).toBeNull();
      expect(await add({ driver: b.driver.id })).toBe("trip_marks_trip_driver_fkey");
      expect(await add({ point: theirPoint })).toBe("trip_marks_point_fkey");
      expect(await add({ kind: "start" })).toBe("trip_marks_start_key");
      expect(await add({ kind: "stop" })).toBe("trip_marks_kind_check");
      expect(await add({ lat: null })).toBe("trip_marks_place_check");
      expect(await add({ lat: null, lng: null })).toBe("trip_marks_road_place_check");
      expect(await add({ km: -1 })).toBe("trip_marks_odometer_check");
      expect(await add({ kind: "end", lat: null, lng: null })).toBeNull();
      expect(await add({ kind: "end" })).toBe("trip_marks_end_key");
      const of = (sql: string) => refusedBy(`${sql} WHERE trip_id = ${a.trip.id} AND kind = 'road'`);
      expect(await of("UPDATE trip_marks SET lat = 2")).toBe("trip_marks_immutable");
      expect(await of("UPDATE trip_marks SET odometer_km = 6")).toBe("trip_marks_immutable");
      expect(await of("DELETE FROM trip_marks")).toBe("trip_marks_immutable");
      expect(await refusedBy("TRUNCATE trip_marks")).not.toBeNull();
    });

    it("the tanks, the countries of a category, the reading sent back", async () => {
      const { trip } = await onRoad();
      expect(await refusedBy("UPDATE trucks SET tank_liters = 0 WHERE id = $1", [trip.truckId])).toBe("trucks_tank_check");
      expect(await refusedBy("UPDATE trips SET odometer_rejected = 'middle' WHERE id = $1", [trip.id])).toBe("trips_odometer_rejected_check");
      expect(await refusedBy("UPDATE trips SET start_odometer_ok_by = 1 WHERE id = $1", [trip.id])).toBe("trips_start_odometer_ok_check");
      const category = await kit.newCategory(company, {});
      expect(await refusedBy("UPDATE expense_categories SET countries = '{kz,de}' WHERE id = $1", [category])).toBe("expense_categories_countries_check");
      expect(await refusedBy("UPDATE expense_categories SET countries = ARRAY[NULL::text] WHERE id = $1", [category])).toBe("expense_categories_countries_check");
    });
  });
});
