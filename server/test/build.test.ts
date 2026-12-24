import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Load, Trip, TripMoney } from "../src/trips.js";
import { NOON, RATES, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** A trip put together on one form, the dispatcher of a load and the money for the road (docs/spec.md, section 28). */
describe("a trip put together on one form", () => {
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

  type Setting = { company: Company; driver: Driver; truckId: number };
  type Page = { trip: Trip; loads: Load[]; expenses: { loadId: string | null; amountMinor: string }[]; given: TripMoney[]; owedUsdMinor: string; phone: string | null; marks: unknown[] };
  const truck = async (company: Company) => Number((await app.query<{ id: string }>("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, `01 B ${String(++names).padStart(3, "0")} BB`]))[0]!.id);
  const fresh = async (): Promise<Setting> => {
    app.setNow(NOON);
    const company = await kit.newCompany(`Сборка ${++names}`, RATES);
    return { company, driver: await kit.newDriver(company, `Водитель ${names}`), truckId: await truck(company) };
  };
  const load = (changes: Record<string, unknown> = {}) => ({ id: uuid(), documentId: uuid(), clientName: `Клиент ${++names}`, fromCity: "Ташкент", toCity: "Алматы", loadDate: TODAY, currency: "USD", amountMinor: "350000", ...changes });
  type Form = { truckId: number; driverId: number; load: ReturnType<typeof load>; advances: { id: string; currency: string; amountMinor: string; from: string }[] };
  const form = ({ driver, truckId }: Setting, changes: Partial<Form> = {}): Form => ({ truckId, driverId: driver.id, load: load(), advances: [], ...changes });
  const build = (company: Company, body: object, cookie = company.owner) => postJson(app, "/api/trips/build", body, cookie);
  const built = async (company: Company, body: object, status = 201) => (await kit.ok<{ trip: Trip }>(await build(company, body), status)).trip;
  const page = async (company: Company, id: number): Promise<Page> => kit.ok(await get(app, `/api/trips/${id}`, company.owner));
  const count = async (sql: string, params: unknown[]) => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]!.n;
  const desk = (amountMinor: string, currency = "USD") => ({ id: uuid(), documentId: uuid(), currency, amountMinor, from: "desk" });
  const staff = (amountMinor: string, currency = "USD") => ({ id: uuid(), currency, amountMinor, from: "staff" });
  const debts = async (company: Company) => (await kit.ok<{ debts: { supplier: { id: number; name: string }; records: { id: string; amountMinor: string }[] }[] }>(await get(app, "/api/supplier-debts", company.owner))).debts;
  const pay = (company: Company, supplierId: number, requestId: string) => postJson(app, `/api/suppliers/${supplierId}/pay`, { docDate: TODAY, items: [{ requestId, documentId: uuid(), expenseId: uuid() }] }, company.owner);

  it("the truck, the driver, the load, the dispatcher and the money, all at once; sent twice, it is one trip", async () => {
    const setting = await fresh();
    const { company, driver } = setting;
    const body = form(setting, { load: load({ dispatcher: { name: "Санжар", phone: "+998 90 000 11 04", feeMinor: "15000" } }), advances: [desk("50000"), staff("20000")] });
    const trip = await built(company, body);
    expect(trip).toMatchObject({ number: 1, status: "created", loadsCount: 1, route: [{ nameRu: "Ташкент" }, { nameRu: "Алматы" }], totals: { incomeUsdMinor: "350000" } });
    expect(await built(company, body, 200)).toEqual(trip);

    const view = await page(company, trip.id);
    expect(view.loads).toMatchObject([{ id: body.load.id, dispatcher: { name: "Санжар", phone: "+998900001104", feeMinor: "15000", paid: false } }]);
    expect(view.owedUsdMinor).toBe("15000");
    expect(new Set(view.given.map((item) => `${item.kind} ${item.state} ${item.amountMinor}`))).toEqual(new Set(["advance given 50000", "request agreed 20000"]));
    expect(await count("trips WHERE company_id = $1", [company.id])).toBe(1);
    expect(await count("clients WHERE company_id = $1 AND name = $2", [company.id, body.load.clientName])).toBe(1);
    expect(await count("advances WHERE company_id = $1", [company.id])).toBe(1);

    // The staff hands out what the owner has said, without asking him again, and the driver receives it.
    const waits = await kit.ok<{ requests: { id: string; state: string }[] }>(await get(app, "/api/money-requests", company.owner));
    expect(waits.requests).toMatchObject([{ id: body.advances[1]!.id, state: "approved" }]);
    const advanceId = uuid();
    await kit.ok(await postJson(app, `/api/money-requests/${body.advances[1]!.id}/issue`, { advanceId, documentId: uuid() }, company.owner), 201);
    expect((await page(company, trip.id)).given.map((item) => item.state)).toEqual(["given", "given"]);
    // The commission is the owner's matter: the driver is not shown it.
    expect(await kit.ok(await get(app, "/api/me/payment-requests", driver.cookie))).toEqual({ requests: [] });
  });

  it("two of the same form at one moment put one trip together", async () => {
    const setting = await fresh();
    const body = form(setting, { advances: [desk("1000"), staff("2000")] });
    const answers = await Promise.all([1, 2, 3].map(() => build(setting.company, body)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 201]);
    expect(await count("trips WHERE company_id = $1", [setting.company.id])).toBe(1);
    expect(await count("money_requests WHERE company_id = $1", [setting.company.id])).toBe(1);
  });

  it("fills the empty next trip of the truck, and gives it another driver", async () => {
    const setting = await fresh();
    const { company, truckId } = setting;
    const empty = (await kit.ok<{ trip: Trip }>(await postJson(app, "/api/trips", { truckId, driverId: setting.driver.id }, company.owner), 201)).trip;
    const other = await kit.newDriver(company, "Другой");
    const trip = await built(company, form(setting, { driverId: other.id }));
    expect(trip).toMatchObject({ id: empty.id, number: empty.number, driver: { id: other.id }, loadsCount: 1 });
  });

  it("a truck or a driver that is taken: on the road, or put together already", async () => {
    const setting = await fresh();
    const { company } = setting;
    const trip = await built(company, form(setting));
    const free = { truckId: await truck(company), driverId: (await kit.newDriver(company, "Свободный")).id };
    for (const status of ["created", "in_transit"]) {
      await kit.refused(await build(company, form(setting, { driverId: free.driverId })), 409, "truck_busy");
      await kit.refused(await build(company, form(setting, { truckId: free.truckId })), 409, "driver_busy");
      if (status === "created") await kit.ok(await postJson(app, `/api/trips/${trip.id}/start`, { odometerStartKm: 1000 }, company.owner));
    }
    // What was refused has left nothing behind.
    expect(await count("trips WHERE company_id = $1", [company.id])).toBe(1);
    expect(await count("clients WHERE company_id = $1", [company.id])).toBe(1);
    await built(company, form(setting, free));
  });

  it("no money for the next trip while the one he came back from waits; the trip itself may be put together", async () => {
    const setting = await fresh();
    const { company, driver } = setting;
    const back = await kit.tripOnRoad(company, driver);
    await kit.ok(await kit.closeFor(company.owner, back.id));
    const refused = await build(company, form(setting, { advances: [staff("10000")] }));
    expect([refused.status, await refused.json()]).toEqual([409, { error: "confirm_first", number: (await page(company, back.id)).trip.number }]);
    const trip = await built(company, form(setting));
    expect((await postJson(app, `/api/trips/${trip.id}/advances`, { advances: [desk("10000")] }, company.owner)).status).toBe(409);
    await kit.confirmed(company, back.id);
    const advances = [desk("10000"), staff("5000")];
    for (let i = 0; i < 2; i++) await kit.ok(await postJson(app, `/api/trips/${trip.id}/advances`, { advances }, company.owner));
    expect((await page(company, trip.id)).given).toHaveLength(2);
  });

  it("towns: a known one by either name, a new one added once, one switched off in use again", async () => {
    const setting = await fresh();
    const { company } = setting;
    await app.query("INSERT INTO cities (company_id, name_ru, name_uz, is_active) VALUES ($1, 'Ташкент', 'Toshkent', true), ($1, 'Бишкек', 'Bishkek', false)", [company.id]);
    const trip = await built(company, form(setting, { load: load({ fromCity: " toshkent ", toCity: "бишкек" }) }));
    expect(trip.route).toEqual([{ nameRu: "Ташкент", nameUz: "Toshkent" }, { nameRu: "Бишкек", nameUz: "Bishkek" }]);
    app.setNow(new Date(NOON.getTime() + 60_000));
    const more = (body: object) => postJson(app, `/api/trips/${trip.id}/loads`, body, company.owner);
    await kit.ok(await more(load({ fromCity: "Бишкек", toCity: "караганда" })), 201);
    app.setNow(new Date(NOON.getTime() + 120_000));
    await kit.ok(await more(load({ fromCity: "КАРАГАНДА", toCity: "Ташкент" })), 201);
    expect((await page(company, trip.id)).trip.route.map((town) => town.nameRu)).toEqual(["Ташкент", "Бишкек", "Караганда", "Ташкент"]);
    expect(await count("cities WHERE company_id = $1 AND is_active", [company.id])).toBe(3);

    for (const wrong of [{ toCity: "Ташкент" }, { toCity: " " }, { toCity: "А" }, { toCity: undefined }, { fromCityId: 1 }, { clientId: 1 }, { clientName: undefined }]) await kit.refused(await more(load(wrong)), 400, "bad_request");
    const known = load();
    await kit.ok(await more(known), 201);
    await kit.refused(await more(load({ clientName: known.clientName.toUpperCase() })), 409, "duplicate");
  });

  it("a dispatcher is one person by his phone; his commission is changed until it is paid, and becomes an expense of the load", async () => {
    const setting = await fresh();
    const { company } = setting;
    const first = load({ dispatcher: { name: "Равиль", phone: "90 000 10 05", feeMinor: "10000" } });
    const trip = await built(company, form(setting, { load: first }));
    const second = load({ dispatcher: { name: "Равиль К.", phone: "+90-000-10-05", feeMinor: "5000" } });
    await kit.ok(await postJson(app, `/api/trips/${trip.id}/loads`, second, company.owner), 201);
    const [owed] = await debts(company);
    expect(await debts(company)).toMatchObject([{ supplier: { name: "Равиль" }, records: [{}, {}] }]);
    expect(owed!.records.map((record) => record.amountMinor).sort()).toEqual(["10000", "5000"]);

    const edit = (changes: object) => {
      const { id, clientName: _name, ...rest } = first;
      return putJson(app, `/api/loads/${id}`, { ...rest, clientId: view.loads.find((item) => item.id === id)!.client.id, ...changes }, company.owner);
    };
    const view = await page(company, trip.id);
    // Without a word about the dispatcher he stays; then another sum, nobody at all, and he is back.
    expect((await kit.ok<{ load: Load }>(await edit({}))).load.dispatcher).toMatchObject({ feeMinor: "10000" });
    expect((await kit.ok<{ load: Load }>(await edit({ dispatcher: { name: "Равиль", feeMinor: "12000" } }))).load.dispatcher).toMatchObject({ feeMinor: "12000" });
    expect((await kit.ok<{ load: Load }>(await edit({ dispatcher: null }))).load.dispatcher).toBeNull();
    expect((await page(company, trip.id)).owedUsdMinor).toBe("5000");
    // The money and the dispatcher in one correction.
    expect((await kit.ok<{ load: Load }>(await edit({ documentId: uuid(), amountMinor: "300000", dispatcher: { name: "Равиль", feeMinor: "11000" } }))).load).toMatchObject({ amountMinor: "300000", dispatcher: { feeMinor: "11000" } });
    await kit.refused(await edit({ documentId: uuid(), amountMinor: "11000" , dispatcher: { name: "Равиль", feeMinor: "11000" } }), 409, "fee_too_large");
    await kit.refused(await edit({ documentId: uuid(), dispatcher: { feeMinor: "1" } }), 400, "bad_request");

    const record = (await debts(company))[0]!.records.find((item) => item.amountMinor === "11000")!;
    await kit.ok(await pay(company, owed!.supplier.id, record.id));
    const paid = await page(company, trip.id);
    expect(paid.expenses).toMatchObject([{ loadId: first.id, amountMinor: "11000" }]);
    expect(paid.loads.find((item) => item.id === first.id)!.dispatcher).toMatchObject({ feeMinor: "11000", paid: true });
    await kit.refused(await edit({ documentId: uuid(), dispatcher: null }), 409, "fee_paid");
    await kit.refused(await postJson(app, `/api/loads/${first.id}/cancel`, undefined, company.owner), 409, "load_in_use");

    // The payment is cancelled: he is owed again, though the trip is not on the road.
    const [expense] = await app.query<{ document_id: string }>("SELECT document_id FROM expenses WHERE company_id = $1 AND load_id = $2", [company.id, first.id]);
    await kit.ok(await postJson(app, `/api/cash/documents/${expense!.document_id}/cancel`, undefined, company.owner));
    expect((await debts(company))[0]!.records).toHaveLength(2);
    await kit.ok(await postJson(app, `/api/loads/${first.id}/cancel`, undefined, company.owner));
    expect((await debts(company))[0]!.records).toHaveLength(1);
  });

  it("put together by mistake: taken apart before the departure, unless money has moved", async () => {
    const setting = await fresh();
    const { company } = setting;
    const trip = await built(company, form(setting, { load: load({ dispatcher: { name: "Кто-то", feeMinor: "1000" } }), advances: [staff("9000")] }));
    const apart = (id: number) => postJson(app, `/api/trips/${id}/unbuild`, undefined, company.owner);
    expect((await kit.ok<{ trip: Trip }>(await apart(trip.id))).trip).toMatchObject({ status: "created", loadsCount: 0, route: [], totals: { incomeUsdMinor: "0" } });
    expect(await debts(company)).toEqual([]);
    expect((await page(company, trip.id)).given).toEqual([]);

    const again = await built(company, form(setting, { advances: [desk("9000")] }));
    expect(again.id).toBe(trip.id);
    await kit.refused(await apart(again.id), 409, "trip_in_use");
    expect((await page(company, again.id)).trip.loadsCount).toBe(1);
    await kit.ok(await postJson(app, `/api/trips/${again.id}/start`, { odometerStartKm: 5 }, company.owner));
    await kit.refused(await apart(again.id), 409, "wrong_status");
  });

  it("says where a trip stands: silent on the road, a rest to hand over, ready for the word of the owner", async () => {
    const { company, driver } = await fresh();
    const trip = await kit.tripOnRoad(company, driver);
    const row = async () => (await kit.ok<{ trips: Trip[]; counts: Record<string, number> }>(await get(app, "/api/trips", company.owner)));
    expect(await row()).toMatchObject({ trips: [{ quietDays: null, waits: null }], counts: { in_transit: 1 } });
    app.setNow(new Date(NOON.getTime() + 3 * 86_400_000));
    expect((await row()).trips[0]!.quietDays).toBe(3);
    app.setNow(NOON);
    await kit.issued(company, driver, { amountMinor: "10000", tripId: trip.id });
    await kit.ok(await kit.closeFor(company.owner, trip.id));
    await app.query("UPDATE company_settings SET round_trips = false WHERE company_id = $1", [company.id]);
    expect((await row()).trips[0]).toMatchObject({ waits: "confirm", quietDays: null });
    await app.query("UPDATE company_settings SET round_trips = true WHERE company_id = $1", [company.id]);
    expect((await row()).trips[0]!.waits).toBe("rest");
    await kit.giveBack(company, driver.id, { amountMinor: "10000" });
    expect((await row()).trips[0]!.waits).toBe("confirm");
  });

  it("belongs to one company: the rows of another are none, and its members change nothing here", async () => {
    const [mine, rival] = [await fresh(), await fresh()];
    const trip = await built(mine.company, form(mine));
    for (const [path, body] of [["advances", { advances: [staff("100")] }], ["unbuild", undefined]] as const) {
      await kit.refused(await postJson(app, `/api/trips/${trip.id}/${path}`, body, rival.company.owner), 404, "not_found");
      for (const cookie of [mine.driver.cookie, mine.company.office]) await kit.refused(await postJson(app, `/api/trips/${trip.id}/${path}`, body, cookie), 403, "forbidden");
    }
    await kit.refused(await build(rival.company, form(mine)), 404, "not_found");
    await kit.refused(await build(rival.company, form(rival, { driverId: mine.driver.id })), 404, "not_found");
    await kit.refused(await build(rival.company, form(rival, { load: load({ clientName: undefined, clientId: (await page(mine.company, trip.id)).loads[0]!.client.id }) })), 404, "not_found");
    expect(await count("trips WHERE company_id = $1", [rival.company.id])).toBe(0);
    expect((await page(mine.company, trip.id)).trip.loadsCount).toBe(1);
  });

  it("the database keeps it on its own", async () => {
    const [mine, rival] = [await fresh(), await fresh()];
    const body = form(mine, { load: load({ dispatcher: { name: "Свой", feeMinor: "1000" } }), advances: [staff("700")] });
    const trip = await built(mine.company, body);
    const away = await built(mine.company, form({ ...mine, driver: await kit.newDriver(mine.company, "Второй"), truckId: await truck(mine.company) }));
    const [foreign] = await app.query<{ id: string }>("INSERT INTO suppliers (company_id, name) VALUES ($1, 'Чужой') RETURNING id", [rival.company.id]);
    const breaks = (sql: string, params: unknown[], constraint: string) => expect(app.query(sql, params), constraint).rejects.toMatchObject({ constraint });
    await breaks("UPDATE loads SET dispatcher_id = $2 WHERE id = $1", [body.load.id, foreign!.id], "loads_dispatcher_fkey");

    const fee = (changes: Record<string, string>) => {
      const columns: Record<string, string> = { id: "gen_random_uuid()", company_id: "company_id", driver_id: "driver_id", trip_id: "trip_id", truck_id: "truck_id", category_id: "category_id", supplier_id: "supplier_id", load_id: "load_id", currency_code: "currency_code", amount_minor: "amount_minor", ...changes };
      return `INSERT INTO payment_requests (${Object.keys(columns).join(", ")}) SELECT ${Object.values(columns).join(", ")} FROM payment_requests WHERE load_id = $1`;
    };
    await breaks(fee({}), [body.load.id], "payment_requests_load_key");
    await breaks(fee({ supplier_id: "NULL" }), [body.load.id], "payment_requests_load_check");
    const other = (await page(mine.company, away.id)).loads[0]!.id;
    await breaks(fee({ load_id: "$2::uuid" }), [body.load.id, other], "payment_requests_load_trip_fkey");
    await breaks("UPDATE payment_requests SET load_id = NULL WHERE load_id = $1", [body.load.id], "payment_requests_immutable");

    await breaks("UPDATE money_requests SET by_owner = false WHERE id = $1", [body.advances[0]!.id], "money_requests_immutable");
    const money = (owner: boolean) => app.query("INSERT INTO money_requests (id, company_id, driver_id, trip_id, currency_code, amount_minor, status, by_owner, decided_at) SELECT gen_random_uuid(), company_id, driver_id, id, 'USD', 5, 'approved', $2, now() FROM trips WHERE id = $1", [trip.id, owner]);
    await expect(money(false)).rejects.toMatchObject({ constraint: "money_requests_new_check" });
    await money(true);
  });

  it("the intermediaries a driver picks from do not include the dispatchers", async () => {
    const setting = await fresh();
    const { company, driver } = setting;
    await kit.newCategory(company, { allowDriver: true, scopeTrip: true, driverMode: "supplier" });
    await app.query("INSERT INTO suppliers (company_id, name) VALUES ($1, 'Проход')", [company.id]);
    const trip = await built(company, form(setting, { load: load({ dispatcher: { name: "Диспетчер", feeMinor: "0" } }) }));
    await kit.ok(await postJson(app, `/api/trips/${trip.id}/start`, { odometerStartKm: 5 }, company.owner));
    const options = await kit.ok<{ suppliers: { name: string }[] }>(await get(app, "/api/me/request-options", driver.cookie));
    expect(options.suppliers.map((item) => item.name)).toEqual(["Проход"]);
    // Its category was switched off: it is in use again, for the owner. A company that has none is told so, and nothing is written.
    const commission = () => postJson(app, `/api/trips/${trip.id}/loads`, load({ dispatcher: { name: "Диспетчер", feeMinor: "100" } }), company.owner);
    const category = "FROM expense_categories WHERE company_id = $1 AND has_load_field";
    await app.query("UPDATE expense_categories SET has_load_field = false WHERE company_id = $1", [company.id]);
    await kit.refused(await commission(), 409, "no_fee_category");
    expect((await page(company, trip.id)).trip.loadsCount).toBe(1);
    await app.query("UPDATE expense_categories SET has_load_field = true, is_active = false, allow_driver = true WHERE company_id = $1 AND name_ru = 'Комиссия диспетчера'", [company.id]);
    await kit.ok(await commission(), 201);
    expect(await app.query(`SELECT is_active, allow_driver ${category}`, [company.id])).toEqual([{ is_active: true, allow_driver: false }]);
  });
});
