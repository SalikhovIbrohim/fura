import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { centsOf } from "../src/tank.js";
import { NOON, RATES, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson } from "./helpers/http.js";
import { ACCEPTED, attempt, insertDocument, uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The tank of the company (docs/spec.md, section 30): bought, filled into the trucks, measured. The litres and the
 * dollars never go below zero, and the book of the tank says what the journal does.
 */

type Move = { id: string; kind: string; litersMilli: string; usdMinor: string; paidOn: string | null; cancelledAt: string | null; trip: { id: number } | null; supplier: { id: number; name: string } | null };
type Tank = { litersMilli: string; usdMinor: string; low: boolean; used: boolean; moves: Move[]; suppliers: { id: number; name: string }[]; trucks: { id: number; trips: { id: number }[] }[] };
type Debts = { debts: Array<{ supplier: { id: number; name: string }; totals: object[]; records: object[]; tank: Array<{ id: string; amountMinor: string }> }> };

const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a picture of the counter")]).toString("base64");
const liters = (value: number) => String(value * 1000);

it("the cents of litres that go out are their part, and the last litre takes the rest", () => {
  expect(centsOf({ liters: 3000n, usd: 100n }, 1000n)).toBe(33n);
  expect(centsOf({ liters: 3000n, usd: 100n }, 2000n)).toBe(67n);
  expect(centsOf({ liters: 3000n, usd: 100n }, 3000n)).toBe(100n);
  expect(centsOf({ liters: 0n, usd: 0n }, 0n)).toBe(0n);
});

describe("the tank of the company", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let pool: pg.Pool;
  let names = 0;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
  });
  afterEach(() => app.setNow(NOON));
  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  const newCompany = async (name = "Tank") => {
    const company = await kit.newCompany(name, RATES);
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "10000000" }, company.owner), 201);
    const fuel = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, hasFuelFields: true, driverMode: "request" });
    return { ...company, fuel };
  };
  const post = (cookie: string | undefined, path: string, body?: object) => postJson(app, `/api/tank/${path}`, body, cookie);
  const tank = async (company: Company): Promise<Tank> => kit.ok(await get(app, "/api/tank", company.owner));
  const arrival = (changes: object = {}) => ({ id: uuid(), day: TODAY, supplierName: "Нефть", litersMilli: liters(1000), currency: "USD", amountMinor: "100000", onCredit: false, ...changes });
  const arrive = async (company: Company, changes: object = {}): Promise<Move> => (await kit.ok<{ move: Move }>(await post(company.owner, "arrivals", arrival({ checked: true, ...changes })))).move;
  const onRoad = async (company: Company) => {
    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    const trip = await kit.tripOnRoad(company, driver);
    const truckId = (await app.query<{ id: number }>("SELECT truck_id::int AS id FROM trips WHERE id = $1", [trip.id]))[0]!.id;
    return { driver, tripId: trip.id, truckId };
  };
  const filling = (at: { truckId: number; tripId: number | null }, changes: object = {}) => ({ id: uuid(), day: TODAY, truckId: at.truckId, tripId: at.tripId, litersMilli: liters(300), photo: PHOTO, ...changes });
  const fill = async (company: Company, at: { truckId: number; tripId: number | null }, changes: object = {}): Promise<Move> => (await kit.ok<{ move: Move }>(await post(company.owner, "fills", filling(at, { checked: true, ...changes })))).move;
  const answer = async (response: Response) => ({ status: response.status, ...((await response.json()) as object) });
  const debts = async (company: Company): Promise<Debts["debts"]> => (await kit.ok<Debts>(await get(app, "/api/supplier-debts", company.owner))).debts;
  const pay = (cookie: string | undefined, supplierId: number, moveId: string, documentId = uuid()) => postJson(app, `/api/suppliers/${supplierId}/pay`, { docDate: TODAY, items: [], tank: [{ moveId, documentId }] }, cookie);

  /** The book of the tank, the account of its stock and the debts of the journal say the same. */
  const check = async (company: Company) => {
    const now = await tank(company);
    const stock = Object.values(await kit.totals(company.id, "tank_stock")).reduce((sum, [, usd]) => sum + BigInt(usd), 0n);
    expect(stock.toString()).toBe(now.usdMinor);
    expect(await kit.journalSum(company.id)).toBe("0");
    const owed = Object.values(await kit.totals(company.id, "supplier_payable")).reduce((sum, [amount]) => sum - BigInt(amount), 0n);
    expect(owed).toBe((await debts(company)).flatMap((debt) => debt.tank).reduce((sum, item) => sum + BigInt(item.amountMinor), 0n));
    return now;
  };

  it("bought for cash it is a stock and not an expense; the average follows the purchases, a fill is the expense of its trip", async () => {
    const company = await newCompany();
    const road = await onRoad(company);
    const body = arrival();
    await kit.ok(await post(company.owner, "arrivals", body));
    expect(await kit.accountUsd(company.id, "expense")).toBe("0");
    expect((await kit.totals(company.id, "cash")).USD).toEqual(["9900000", "9900000"]);
    // Sent twice, stored once.
    await kit.ok(await post(company.owner, "arrivals", body));
    // The same supplier by the same name; a dearer litre.
    const second = await arrive(company, { supplierName: "нефть", litersMilli: liters(1000), amountMinor: "200000" });
    const now = await check(company);
    expect(now).toMatchObject({ litersMilli: liters(2000), usdMinor: "300000", low: false, used: true });
    expect(now.suppliers).toEqual([{ id: second.supplier!.id, name: "Нефть" }]);
    expect(now.trucks.find((truck) => truck.id === road.truckId)!.trips.map((trip) => trip.id)).toEqual([road.tripId]);

    const filled = await fill(company, road);
    expect(filled).toMatchObject({ litersMilli: "-300000", usdMinor: "-45000", trip: { id: road.tripId } });
    expect(await kit.accountUsd(company.id, "expense", road.tripId)).toBe("45000");
    expect(await check(company)).toMatchObject({ litersMilli: liters(1700), usdMinor: "255000" });
    const photo = await get(app, `/api/tank/moves/${filled.id}/photo`, company.owner);
    expect(photo.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await photo.arrayBuffer()).toString("base64")).toBe(PHOTO);
    // On the page of the trip.
    expect((await kit.ok<{ stockFuel: object[] }>(await get(app, `/api/trips/${road.tripId}`, company.owner))).stockFuel).toEqual([{ id: expect.any(String), kind: "tank", day: TODAY, litersMilli: liters(300), usdMinor: "45000" }]);

    // Taken back: the litres, the dollars, the expense.
    expect((await kit.ok<{ move: Move }>(await post(company.owner, `moves/${filled.id}/cancel`))).move.cancelledAt).not.toBeNull();
    expect(await answer(await post(company.owner, `moves/${filled.id}/cancel`))).toEqual({ status: 409, error: "already_hidden" });
    expect(await kit.accountUsd(company.id, "expense", road.tripId)).toBe("0");
    expect(await check(company)).toMatchObject({ litersMilli: liters(2000), usdMinor: "300000" });
  });

  it("a truck outside trips is filled at its own expense; no photo, too many litres and a strange trip are refused", async () => {
    const company = await newCompany();
    const [one, other] = [await onRoad(company), await onRoad(company)];
    await arrive(company);
    await fill(company, { truckId: one.truckId, tripId: null });
    expect(await kit.accountUsd(company.id, "expense")).toBe("30000");
    expect(await kit.accountUsd(company.id, "expense", one.tripId)).toBe("0");
    expect(await answer(await post(company.owner, "fills", filling(one, { litersMilli: liters(701) })))).toEqual({ status: 409, error: "tank_short" });
    expect((await post(company.owner, "fills", filling(one, { photo: Buffer.from("no picture at all").toString("base64") }))).status).toBe(400);
    const { photo: _, ...without } = filling(one);
    expect((await post(company.owner, "fills", without)).status).toBe(400);
    expect((await post(company.owner, "fills", filling({ truckId: one.truckId, tripId: other.tripId }))).status).toBe(400);
    expect(await answer(await post(company.owner, "fills", filling(one, { day: "2026-11-27" })))).toEqual({ status: 409, error: "future_date" });
    // The last litre leaves nothing behind.
    await fill(company, other, { litersMilli: liters(700) });
    expect(await check(company)).toMatchObject({ litersMilli: "0", usdMinor: "0", low: true });
  });

  it("asks once more about what looks like a mistake, and writes nothing until it is confirmed", async () => {
    const company = await newCompany();
    const road = await onRoad(company);
    const strange = arrival({ litersMilli: liters(7000), amountMinor: "100" });
    expect(await answer(await post(company.owner, "arrivals", strange))).toEqual({ status: 409, error: "check", checks: ["price", "much"] });
    expect(await tank(company)).toMatchObject({ used: false, moves: [], suppliers: [] });
    await arrive(company, { litersMilli: liters(3000), amountMinor: "300000" });
    expect(await answer(await post(company.owner, "arrivals", arrival({ litersMilli: liters(3000), amountMinor: "300000" })))).toEqual({ status: 409, error: "check", checks: ["twin"] });
    await fill(company, road);
    expect(await answer(await post(company.owner, "fills", filling(road)))).toEqual({ status: 409, error: "check", checks: ["twin"] });
    expect(await answer(await post(company.owner, "fills", filling(road, { litersMilli: liters(1600) })))).toEqual({ status: 409, error: "check", checks: ["tanks"] });
    expect(await answer(await post(company.owner, "measures", { id: uuid(), litersMilli: liters(2600) }))).toEqual({ status: 409, error: "check", checks: ["difference"] });
  });

  it("a measure: what is missing is a loss of the company, a surplus is taken back from it, one that agrees has no document", async () => {
    const company = await newCompany();
    await arrive(company);
    const measured = async (value: number) => (await kit.ok<{ move: Move & { bookLitersMilli: string } }>(await post(company.owner, "measures", { id: uuid(), litersMilli: liters(value), checked: true }))).move;
    expect(await measured(1000)).toMatchObject({ litersMilli: "0", usdMinor: "0", bookLitersMilli: liters(1000) });
    const short = await measured(980);
    expect(short).toMatchObject({ litersMilli: "-20000", usdMinor: "-2000" });
    expect(await measured(990)).toMatchObject({ litersMilli: "10000", usdMinor: "1000" });
    expect(await kit.accountUsd(company.id, "expense")).toBe("1000");
    expect(await app.query("SELECT system_code FROM expense_categories WHERE company_id = $1 AND system_code = 'fuel_shortage'", [company.id])).toHaveLength(1);
    await kit.ok(await post(company.owner, `moves/${short.id}/cancel`));
    expect(await check(company)).toMatchObject({ litersMilli: liters(1010), usdMinor: "101000" });
  });

  it("bought on credit it is a debt beside the others; paid whole, at the rate of its day; the payment goes before the purchase", async () => {
    const company = await newCompany();
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "UZS", amountMinor: "2000000000000" }, company.owner), 201);
    const bought = await arrive(company, { onCredit: true, currency: "UZS", amountMinor: "1265050000" });
    const supplier = bought.supplier!.id;
    expect(await debts(company)).toEqual([{ supplier: { id: supplier, name: "Нефть" }, totals: [{ currency: "UZS", amountMinor: "1265050000" }], records: [], tank: [expect.objectContaining({ id: bought.id, litersMilli: liters(1000) })] }]);
    const overview = async () => (await kit.ok<{ money: Record<string, string> }>(await get(app, "/api/overview", company.owner))).money;
    expect(await overview()).toMatchObject({ tankUsdMinor: bought.usdMinor, suppliersUsdMinor: `-${bought.usdMinor}` });
    await check(company);

    const documentId = uuid();
    await kit.ok(await pay(company.owner, supplier, bought.id, documentId));
    await kit.ok(await pay(company.owner, supplier, bought.id, documentId));
    expect(await answer(await pay(company.owner, supplier, bought.id))).toEqual({ status: 409, error: "wrong_status" });
    expect(await debts(company)).toEqual([]);
    expect((await check(company)).moves[0]!.paidOn).toBe(TODAY);
    expect(await answer(await post(company.owner, `moves/${bought.id}/cancel`))).toEqual({ status: 409, error: "tank_paid" });
    // Both are in the list of the cash desk; the payment is cancelled there and the debt is back.
    const { operations } = await kit.ok<{ operations: Array<{ kind: string }> }>(await get(app, "/api/cash/operations", company.owner));
    expect(operations.map((item) => item.kind)).toContain("supplier_payment");
    await kit.ok(await postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, company.owner));
    expect(await debts(company)).toHaveLength(1);
    await kit.ok(await post(company.owner, `moves/${bought.id}/cancel`));
    expect(await debts(company)).toEqual([]);
    expect(await check(company)).toMatchObject({ litersMilli: "0", usdMinor: "0" });
  });

  it("a debt paid at another rate leaves the difference of the rates, not a debt", async () => {
    const company = await newCompany();
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "UZS", amountMinor: "2000000000000" }, company.owner), 201);
    const bought = await arrive(company, { onCredit: true, currency: "UZS", amountMinor: "1265050000" });
    await app.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'UZS', '2026-11-27', 13000, 'manual')", [company.id]);
    app.setNow(new Date("2026-11-27T07:00:00Z"));
    await kit.ok(await postJson(app, `/api/suppliers/${bought.supplier!.id}/pay`, { docDate: "2026-11-27", items: [], tank: [{ moveId: bought.id, documentId: uuid() }] }, company.owner));
    expect(await kit.accountUsd(company.id, "fx_difference")).not.toBe("0");
    expect(await kit.accountUsd(company.id, "supplier_payable")).toBe("0");
    await check(company);
  });

  it("a purchase for cash is cancelled from the list of the desk too, but not once its diesel has gone", async () => {
    const company = await newCompany();
    const road = await onRoad(company);
    const [first, second] = [await arrive(company), await arrive(company, { litersMilli: liters(100), amountMinor: "10000" })];
    const documentOf = async (move: Move) => (await app.query<{ id: string }>("SELECT document_id AS id FROM tank_moves WHERE id = $1", [move.id]))[0]!.id;
    await kit.ok(await postJson(app, `/api/cash/documents/${await documentOf(second)}/cancel`, undefined, company.owner));
    expect(await check(company)).toMatchObject({ litersMilli: liters(1000) });
    await fill(company, road);
    expect(await answer(await post(company.owner, `moves/${first.id}/cancel`))).toEqual({ status: 409, error: "tank_spent" });
    expect(await answer(await postJson(app, `/api/cash/documents/${await documentOf(first)}/cancel`, undefined, company.owner))).toEqual({ status: 409, error: "tank_spent" });
    expect(await answer(await post(company.owner, "arrivals", arrival({ amountMinor: "99999999", checked: true })))).toEqual({ status: 409, error: "not_enough" });
  });

  it("what was there when the books began: the admin alone, once, before anything else", async () => {
    const company = await newCompany();
    const body = { id: uuid(), day: TODAY, litersMilli: liters(1850), currency: "USD", amountMinor: "160000" };
    expect((await post(company.owner, "opening", body)).status).toBe(403);
    await kit.ok(await post(company.admin, "opening", body));
    expect(await answer(await post(company.admin, "opening", { ...body, id: uuid() }))).toEqual({ status: 409, error: "tank_started" });
    expect(await check(company)).toMatchObject({ litersMilli: liters(1850), usdMinor: "160000" });
    expect(await answer(await post(company.owner, `moves/${body.id}/cancel`))).toEqual({ status: 409, error: "wrong_status" });
    await kit.ok(await post(company.admin, `moves/${body.id}/cancel`));
  });

  it("the diesel of a trip its driver has closed is the admin's to correct", async () => {
    const company = await newCompany();
    const road = await onRoad(company);
    await arrive(company);
    const filled = await fill(company, road);
    await kit.ok(await kit.closeMine(road.driver.cookie));
    expect(await answer(await post(company.owner, `moves/${filled.id}/cancel`))).toEqual({ status: 409, error: "wrong_status" });
    expect(await answer(await post(company.owner, "fills", filling(road, { litersMilli: liters(10) })))).toEqual({ status: 409, error: "wrong_status" });
    await kit.ok(await post(company.admin, `moves/${filled.id}/cancel`));
    await check(company);
  });

  it("two fills at once do not take the same litres", async () => {
    const company = await newCompany();
    const roads = [await onRoad(company), await onRoad(company), await onRoad(company), await onRoad(company)];
    await arrive(company);
    const answers = await Promise.all(roads.map((road) => post(company.owner, "fills", filling(road, { litersMilli: liters(400), checked: true }))));
    expect(answers.map((response) => response.status).sort()).toEqual([200, 200, 409, 409]);
    expect(await check(company)).toMatchObject({ litersMilli: liters(200), usdMinor: "20000" });
  });

  it("nobody but the owner and the admin, and nobody of another company", async () => {
    const [company, other] = [await newCompany("Mine"), await newCompany("Theirs")];
    const road = await onRoad(company);
    const bought = await arrive(company, { onCredit: true });
    const filled = await fill(company, road);
    for (const cookie of [undefined, company.office, road.driver.cookie]) {
      const status = cookie === undefined ? 401 : 403;
      expect((await get(app, "/api/tank", cookie)).status).toBe(status);
      expect((await get(app, `/api/tank/moves/${filled.id}/photo`, cookie)).status).toBe(status);
      for (const [path, body] of [["arrivals", arrival()], ["fills", filling(road)], ["measures", { id: uuid(), litersMilli: "0" }], [`moves/${filled.id}/cancel`, undefined], ["opening", { id: uuid(), day: TODAY, litersMilli: "1", currency: "USD", amountMinor: "1" }]] as const) {
        expect((await post(cookie, path, body)).status, path).toBe(status);
      }
    }
    expect(await tank(other)).toMatchObject({ used: false, moves: [], suppliers: [] });
    expect((await get(app, `/api/tank/moves/${filled.id}/photo`, other.owner)).status).toBe(404);
    expect((await post(other.owner, `moves/${filled.id}/cancel`)).status).toBe(404);
    expect((await pay(other.owner, bought.supplier!.id, bought.id)).status).toBe(404);
    await arrive(other);
    expect((await post(other.owner, "fills", filling(road))).status).toBe(404);
    expect((await post(other.owner, "arrivals", arrival({ supplierName: undefined, supplierId: bought.supplier!.id }))).status).toBe(404);
    expect(await answer(await post(other.owner, "arrivals", arrival({ id: bought.id })))).toEqual({ status: 409, error: "id_conflict" });
  });

  it("the owner is reminded of a low tank, and a company without one is not", async () => {
    const company = await newCompany();
    const todo = async () => (await kit.ok<{ todo: Array<{ kind: string }> }>(await get(app, "/api/overview", company.owner))).todo.filter((item) => item.kind === "tank");
    expect(await todo()).toEqual([]);
    await arrive(company, { litersMilli: liters(499) });
    expect(await todo()).toEqual([{ kind: "tank", litersMilli: liters(499) }]);
  });

  describe("the database", () => {
    const refusal = async (work: (client: pg.PoolClient) => Promise<unknown>) => (await attempt(pool, work)).constraint;

    it("a move is what its document says, and nothing of it changes but its end", async () => {
      const company = await newCompany();
      const road = await onRoad(company);
      const bought = await arrive(company, { onCredit: true });
      const filled = await fill(company, road);
      const change = (set: string, id: string) => refusal((client) => client.query(`UPDATE tank_moves SET ${set} WHERE id = $1`, [id]));
      for (const set of ["liters_milli = liters_milli - 1", "usd_minor = usd_minor - 1", "trip_id = NULL", "moved_on = moved_on - 1", "document_id = NULL"]) expect(await change(set, filled.id), set).toBe("tank_moves_immutable");
      // Cancelled without its document; and the document without the move.
      expect(await change("cancelled_at = now()", filled.id)).toBe("tank_document_check");
      expect(await change("payment_document_id = document_id, payment_kind = 'supplier_payment'", bought.id)).toBe("tank_moves_payment_fkey");
      expect(await change("payment_kind = 'supplier_payment'", bought.id)).toBe("tank_moves_paid_check");
      for (const sql of ["DELETE FROM tank_moves WHERE id = $1", "UPDATE tank_moves SET cancelled_by = 1 WHERE id = $1"]) expect((await attempt(pool, (client) => client.query(sql, [filled.id]))).code, sql).toBe("23514");
      for (const sql of ["DELETE FROM tank_photos WHERE move_id = $1", "UPDATE tank_photos SET mime_type = 'image/png' WHERE move_id = $1"]) expect(await refusal((client) => client.query(sql, [filled.id])), sql).toBe("tank_photos_immutable");
      await check(company);
    });

    it("refuses a move of another company's rows, of no photo, of no kind, and litres that are not there", async () => {
      const [company, other] = [await newCompany(), await newCompany()];
      const [road, strange] = [await onRoad(company), await onRoad(other)];
      await arrive(company);
      const strangers = await arrive(other);
      const insert = (values: Record<string, unknown>) => (client: pg.PoolClient) => {
        const row: Record<string, unknown> = { id: uuid(), company_id: company.id, kind: "fill", moved_on: TODAY, liters_milli: -1, usd_minor: 0, truck_id: road.truckId, ...values };
        const columns = Object.keys(row);
        return client.query(`INSERT INTO tank_moves (${columns.join(", ")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(row));
      };
      expect(await refusal(insert({}))).toBe("tank_moves_photo_check");
      expect(await refusal(insert({ truck_id: strange.truckId }))).toBe("tank_moves_truck_fkey");
      expect(await refusal(insert({ trip_id: strange.tripId }))).toBe("tank_moves_trip_truck_fkey");
      expect(await refusal(insert({ truck_id: null }))).toBe("tank_moves_fill_check");
      expect(await refusal(insert({ liters_milli: 5 }))).toBe("tank_moves_sign_check");
      expect(await refusal(insert({ usd_minor: -5 }))).toBe("tank_moves_document_check");
      expect(await refusal(insert({ kind: "spill" }))).toMatch(/^tank_moves_/);
      expect(await refusal(insert({ cancelled_at: NOON }))).toBe("tank_moves_new_check");
      const bought = { kind: "arrival", truck_id: null, liters_milli: 5, usd_minor: 5, amount_minor: 5, currency_code: "USD", document_id: uuid(), doc_kind: "tank_arrival" };
      expect(await refusal(insert({ ...bought, supplier_id: strangers.supplier!.id }))).toBe("tank_moves_supplier_fkey");
      expect(await refusal(insert({ ...bought }))).toBe("tank_moves_bought_check");
      const measured = { kind: "measure", truck_id: null, liters_milli: 0, book_liters_milli: 0 };
      expect(await refusal(insert({ ...measured, book_liters_milli: -1 }))).toBe("tank_moves_book_check");
      expect(await refusal(insert({ ...measured, liters_milli: -5 }))).toBe("tank_moves_measure_check");
      expect(await refusal(insert({ ...measured, liters_milli: -2_000_000, book_liters_milli: 2_000_000 }))).toBe("tank_moves_not_enough");
      expect(await attempt(pool, insert(measured))).toEqual(ACCEPTED);
      // A photo of another company's fill.
      const filled = await fill(company, road);
      expect(await refusal((client) => client.query("INSERT INTO tank_photos (move_id, company_id, mime_type, bytes) VALUES ($1, $2, 'image/jpeg', '\\x00')", [filled.id, other.id]))).toMatch(/^tank_photos_(pkey|move_fkey)$/);
    });

    it("the stock and the debt move with the tank alone, and a payment pays one debt", async () => {
      const company = await newCompany();
      const line = (client: pg.PoolClient, documentId: string, account: string, amount: number, currency = "USD") =>
        client.query("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) VALUES ($1, $2, $3, $4, $5, 1, $5)", [company.id, documentId, account, currency, amount]);
      const two = (kind: string, first: string, second: string) => async (client: pg.PoolClient) => {
        const id = uuid();
        await insertDocument(client, company.id, id, kind);
        await line(client, id, first, 100);
        await line(client, id, second, -100);
      };
      expect(await refusal(two("owner_contribution", "tank_stock", "owner_equity"))).toBe("entry_lines_tank");
      expect(await refusal(two("tank_fill", "supplier_payable", "cash"))).toBe("entry_lines_tank");
      expect(await refusal(two("supplier_payment", "supplier_payable", "cash"))).toBe("tank_payment_check");
      expect(await refusal(two("tank_arrival", "tank_stock", "cash"))).toBe("tank_document_check");
      expect(await refusal(async (client) => {
        const id = uuid();
        await insertDocument(client, company.id, id, "tank_arrival");
        await line(client, id, "tank_stock", 100, "UZS");
      })).toBe("entry_lines_tank_stock_check");
    });
  });
});
