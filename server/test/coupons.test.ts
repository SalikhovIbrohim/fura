import { Writable } from "node:stream";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { expireCoupons } from "../src/coupons.js";
import { NOON, RATES, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson } from "./helpers/http.js";
import { insertDocument, uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Diesel by coupons (docs/spec.md, section 23): the owner buys a sheet, the driver asks for litres, the owner agrees,
 * the driver fills up; what expires is an expense of the company. And above all: the code of a coupon is in no answer
 * but the one the driver who holds it draws his QR from.
 */

/** Codes nobody could take for real ones. */
let nextCode = 0;
const MARK = "FAKECODE";
const sheet = (count: number): string[] => Array.from({ length: count }, () => `${MARK}-${String(++nextCode).padStart(6, "0")}-X`);

const at = (day: string, time = "07:00:00") => new Date(`${day}T${time}Z`);
const TOMORROW = "2026-11-27";

type Purchase = { id: string; validUntil: string; boughtOn: string; expired: boolean; couponCount: number; litersMilli: string; usdMinor: string; amountMinor: string; free: number; withDrivers: number; used: number; expiredCount: number; desk: { id: number } | null };
type OwnerCoupon = { id: number; number: number; tail: string; state: string; driver: string | null; tripNumber: number | null };
type Asked = { id: string; status: string; byOwner: boolean; litersMilli: string; couponCount: number | null; missing?: number; aboveTanks?: boolean };
type Mine = { id: number; code: string; validUntil: string; isNew: boolean; litersMilli: string };
type Fill = { id: string; couponCount: number; litersMilli: string; usdMinor: string; odometerKm: number; happenedAt: string; cancelledAt: string | null };
type Form = { trip: { id: number } | null; couponLitersMilli: string; quickLitersMilli: string[]; suggestedLitersMilli: string; tankLiters: number | null; lastOdometerKm: number; held: { count: number; litersMilli: string; nearestUntil: string | null }; requests: Asked[]; fills: Fill[] };
type Stock = { couponLitersMilli: string; free: { count: number; litersMilli: string; usdMinor: string; nearestUntil: string | null; byDate: object[] }; drivers: Array<{ driver: { id: number }; count: number }>; expired: { count: number; usdMinor: string } };

describe("diesel by coupons", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let pool: pg.Pool;
  let names = 0;
  let log = "";

  beforeAll(async () => {
    app = await startTestApp({
      logStream: new Writable({
        write(chunk, _encoding, done) {
          log += String(chunk);
          done();
        },
      }),
    });
    app.setNow(NOON);
    kit = closingKit(app);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
  });
  afterEach(() => app.setNow(NOON));
  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  const fund = async (company: Company, currency = "USD", amountMinor = "100000000") => {
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency, amountMinor }, company.owner), 201);
  };
  /** A company with money in the desk of the owner and a category for the diesel. */
  const newCompany = async (name = "Coupons") => {
    const company = await kit.newCompany(name, RATES);
    await fund(company);
    const fuel = await kit.newCategory(company, { allowDriver: true, scopeTrip: true, hasFuelFields: true, driverMode: "request" });
    return { ...company, fuel };
  };
  const onRoad = async (company: Company) => {
    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    return { driver, trip: await kit.tripOnRoad(company, driver) };
  };
  const buyBody = (changes: object = {}) => ({ id: uuid(), codes: sheet(4), amountMinor: "14000", currency: "USD", ...changes });
  const postBuy = (cookie: string | undefined, body: object) => postJson(app, "/api/coupon-purchases", body, cookie);
  const buy = async (company: Company, changes: object = {}): Promise<Purchase> => (await kit.ok<{ purchase: Purchase }>(await postBuy(company.owner, buyBody({ checked: true, ...changes })), 201)).purchase;
  const purchase = async (company: Company, id: string): Promise<Purchase & { coupons: OwnerCoupon[] }> => (await kit.ok<{ purchase: Purchase & { coupons: OwnerCoupon[] } }>(await get(app, `/api/coupon-purchases/${id}`, company.owner))).purchase;
  const patchDay = (cookie: string | undefined, id: string, validUntil: string) => patchJson(app, `/api/coupon-purchases/${id}`, { validUntil }, cookie);
  const stock = async (company: Company): Promise<Stock> => kit.ok(await get(app, "/api/coupons", company.owner));
  const askBody = (liters = 100, changes: object = {}) => ({ id: uuid(), litersMilli: String(liters * 1000), ...changes });
  const ask = (cookie: string | undefined, body: object) => postJson(app, "/api/me/coupon-requests", body, cookie);
  const decide = (cookie: string | undefined, id: string, what: string) => postJson(app, `/api/coupon-requests/${id}/${what}`, undefined, cookie);
  const giveBody = (driverId: number, liters = 100, changes: object = {}) => ({ id: uuid(), driverId, litersMilli: String(liters * 1000), ...changes });
  const handOut = (cookie: string | undefined, body: object) => postJson(app, "/api/coupon-requests", body, cookie);
  const waiting = async (company: Company): Promise<{ requests: Asked[]; freeCount: number; freeLitersMilli: string }> => kit.ok(await get(app, "/api/coupon-requests", company.owner));
  const mine = async (driver: Driver): Promise<Mine[]> => (await kit.ok<{ coupons: Mine[] }>(await get(app, "/api/me/coupons", driver.cookie))).coupons;
  const form = async (driver: Driver): Promise<Form> => kit.ok(await get(app, "/api/me/coupon-requests", driver.cookie));
  const fillBody = (coupons: Array<Pick<Mine, "id">>, odometerKm = 100_100, changes: object = {}) => ({ id: uuid(), couponIds: coupons.map((coupon) => coupon.id), odometerKm, ...changes });
  const postFill = (cookie: string | undefined, body: object) => postJson(app, "/api/me/coupon-fills", body, cookie);
  const undo = (cookie: string | undefined, id: string) => postJson(app, `/api/me/coupon-fills/${id}/cancel`, undefined, cookie);
  const given = async (company: Company, driver: Driver, liters = 100): Promise<Mine[]> => {
    const what = askBody(liters, { checked: true });
    await kit.ok(await ask(driver.cookie, what), 201);
    await kit.ok(await decide(company.owner, what.id, "approve"));
    return mine(driver);
  };
  const answer = async (response: Response) => ({ status: response.status, ...((await response.json()) as object) });
  /** The daily check runs for every company of the installation; answers how many coupons of this one it has written off. */
  const expire = async (company: Company, day: string): Promise<number> => {
    const written = () => kit.count("coupons WHERE company_id = $1 AND write_off_document_id IS NOT NULL", [company.id]);
    const before = await written();
    await expireCoupons(pool, at(day), "Asia/Tashkent");
    return (await written()) - before;
  };
  const expenses = (companyId: number, tripId?: number | null) => kit.accountUsd(companyId, "expense", tripId);
  const documents = (companyId: number, kind: string) => kit.count("documents WHERE company_id = $1 AND kind = $2 AND hidden_at IS NULL", [companyId, kind]);

  /** Every document balances, and the account holds exactly what the coupons that are neither used nor written off cost. */
  const checkStock = async (companyId: number) => {
    expect(await app.query("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [companyId])).toEqual([]);
    const left = await app.query<{ currency: string; amount: string; usd: string }>(
      `SELECT p.currency_code AS currency, sum(c.amount_minor)::text AS amount, sum(c.usd_minor)::text AS usd FROM coupons c JOIN coupon_purchases p ON p.id = c.purchase_id
        WHERE c.company_id = $1 AND c.fill_id IS NULL AND c.write_off_document_id IS NULL GROUP BY 1`,
      [companyId],
    );
    const held = Object.fromEntries(Object.entries(await kit.totals(companyId, "coupon_stock")).filter(([, [amount, usd]]) => amount !== "0" || usd !== "0"));
    expect(held).toEqual(Object.fromEntries(left.map((row) => [row.currency, [row.amount, row.usd]])));
    expect(await kit.journalSum(companyId)).toBe("0");
  };

  describe("the purchase", () => {
    it("is a stock and not an expense: the money leaves the desk, three days ahead and 50 litres unless said otherwise", async () => {
      const company = await newCompany();
      const body = buyBody({ amountMinor: "14001" });
      const bought = await kit.ok<{ purchase: Purchase }>(await postBuy(company.owner, body), 201);
      expect(bought.purchase).toMatchObject({ id: body.id, boughtOn: TODAY, validUntil: "2026-11-29", expired: false, couponCount: 4, litersMilli: "50000", amountMinor: "14001", usdMinor: "14001", free: 4, withDrivers: 0, used: 0, expiredCount: 0, desk: null });
      expect(await kit.totals(company.id, "coupon_stock")).toEqual({ USD: ["14001", "14001"] });
      expect(await kit.totals(company.id, "cash")).toEqual({ USD: ["99985999", "99985999"] });
      expect(await expenses(company.id)).toBe("0");
      // The last coupon takes the remainder of the division.
      expect((await app.query<{ usd: string }>("SELECT usd_minor::text AS usd FROM coupons WHERE purchase_id = $1 ORDER BY number", [body.id])).map((row) => row.usd)).toEqual(["3500", "3500", "3500", "3501"]);
      // Sent twice, stored once.
      expect((await postBuy(company.owner, body)).status).toBe(200);
      expect(await kit.count("coupon_purchases WHERE company_id = $1", [company.id])).toBe(1);
      // Among the movements of the cash; and it cannot be cancelled there.
      const documentId = (await app.query<{ id: string }>("SELECT document_id AS id FROM coupon_purchases WHERE id = $1", [body.id]))[0]!.id;
      await kit.refused(await postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, company.owner), 409, "not_reversible");
      expect(JSON.stringify(await (await get(app, "/api/cash/operations", company.owner)).json())).toContain("coupon_purchase");
      await checkStock(company.id);
    });

    it("another currency: the coupons sum to the document in the currency and in cents, whatever the division leaves", async () => {
      const company = await newCompany();
      await fund(company, "RUB", "100000000");
      const { driver, trip } = await onRoad(company);
      // 10 007.03 roubles at 95 for seven coupons.
      await buy(company, { codes: sheet(7), amountMinor: "1000703", currency: "RUB" });
      await checkStock(company.id);
      const coupons = await given(company, driver, 350);
      expect(coupons).toHaveLength(7);
      let odometer = 100_010;
      for (const part of [coupons.slice(6), coupons.slice(0, 2), coupons.slice(2, 6)]) {
        await kit.ok(await postFill(driver.cookie, fillBody(part, (odometer += 10))), 201);
        await checkStock(company.id);
      }
      expect((await kit.totals(company.id, "coupon_stock")).RUB).toEqual(["0", "0"]);
      expect(await expenses(company.id, trip.id)).toBe("10534");
    });

    it("the same sheet a second time adds nothing; a sheet that is known in part is asked about and adds the rest", async () => {
      const company = await newCompany();
      const codes = sheet(4);
      await buy(company, { codes });
      await kit.refused(await postBuy(company.owner, buyBody({ codes, checked: true })), 409, "already_loaded");
      // Spaces around a code and a code read twice do not make another coupon.
      await kit.refused(await postBuy(company.owner, buyBody({ codes: [` ${codes[0]} `, codes[1], codes[1]], checked: true })), 409, "already_loaded");
      expect(await kit.ok(await postJson(app, "/api/coupon-purchases/check-codes", { codes: [...codes, ...sheet(2)] }, company.owner))).toEqual({ fresh: 2, known: 4 });
      const mixed = buyBody({ codes: [...codes, ...sheet(2)], amountMinor: "7000" });
      expect(await answer(await postBuy(company.owner, mixed))).toEqual({ status: 409, error: "check", checks: ["known"], known: 4, fresh: 2 });
      expect(await kit.count("coupons WHERE company_id = $1", [company.id])).toBe(4);
      expect((await kit.ok<{ purchase: Purchase }>(await postBuy(company.owner, { ...mixed, checked: true }), 201)).purchase.couponCount).toBe(2);
      // Another company has its own codes.
      const other = await newCompany("Other");
      expect((await buy(other, { codes })).couponCount).toBe(4);
      await checkStock(company.id);
    });

    it("the same sheet sent twice at one moment is one purchase", async () => {
      const company = await newCompany();
      const codes = sheet(20);
      const answers = await Promise.all([codes, [...codes].reverse(), codes].map((order) => postBuy(company.owner, buyBody({ codes: order, amountMinor: "70000", checked: true }))));
      expect(answers.map((response) => response.status).sort()).toEqual([201, 409, 409]);
      expect(await kit.count("coupons WHERE company_id = $1", [company.id])).toBe(20);
      await checkStock(company.id);
    });

    it("refuses what cannot be: a past day, too little money, a currency not in use, no code, a foreign desk; and asks about a strange price", async () => {
      const company = await newCompany();
      const send = (changes: object) => postBuy(company.owner, buyBody(changes));
      await kit.refused(await send({ validUntil: "2026-11-25" }), 409, "expired");
      await kit.refused(await send({ validUntil: "2026-02-31" }), 400, "bad_request");
      await kit.refused(await send({ amountMinor: "100000001", checked: true }), 409, "not_enough");
      await kit.refused(await send({ currency: "RUB" }), 409, "not_enough");
      await kit.refused(await send({ currency: "EUR" }), 400, "bad_request");
      await kit.refused(await send({ amountMinor: "3", checked: true }), 400, "bad_request");
      for (const codes of [[], ["short"], ["       "], [`${MARK}\0-1`], Array(201).fill(`${MARK}-many`)]) await kit.refused(await send({ codes }), 400, "bad_request");
      await kit.refused(await send({ deskId: 999_999 }), 404, "not_found");
      await kit.refused(await send({ note: "x" }), 400, "bad_request");
      // 200 litres: from 30 to 600 dollars is a price.
      expect(await answer(await send({ amountMinor: "2999" }))).toMatchObject({ status: 409, error: "check", checks: ["price"] });
      expect(await answer(await send({ amountMinor: "60001" }))).toMatchObject({ checks: ["price"] });
      await kit.ok(await send({ amountMinor: "3000" }), 201);
      await kit.ok(await send({ amountMinor: "60000" }), 201);
      await kit.ok(await send({ validUntil: TODAY }), 201);
      expect(await kit.count("documents WHERE company_id = $1 AND kind = 'coupon_purchase'", [company.id])).toBe(3);
    });

    it("from a desk of the office: the money leaves that desk, and never below zero", async () => {
      const company = await newCompany();
      const office = (await app.query<{ id: number }>("SELECT user_id::int AS id FROM memberships WHERE company_id = $1 AND role = 'office'", [company.id]))[0]!.id;
      const desk = (await kit.ok<{ desk: { id: number } }>(await postJson(app, "/api/desks", { name: "Офис", userId: office }, company.admin), 201)).desk.id;
      await kit.refused(await postBuy(company.owner, buyBody({ deskId: desk, checked: true })), 409, "not_enough");
      expect(await kit.count("coupon_purchases WHERE company_id = $1", [company.id])).toBe(0);
      const transfer = uuid();
      await kit.ok(await postJson(app, "/api/desk-transfers", { id: transfer, toDeskId: desk, currency: "USD", amountMinor: "20000" }, company.owner), 201);
      await kit.ok(await postJson(app, `/api/desk-transfers/${transfer}/confirm`, undefined, company.office));
      expect((await buy(company, { deskId: desk })).desk).toMatchObject({ id: desk });
      const desks = await kit.ok<{ desks: Array<{ id: number; balances: object[] }> }>(await get(app, "/api/desks", company.owner));
      expect(desks.desks.find((item) => item.id === desk)!.balances).toEqual([{ currency: "USD", amountMinor: "6000" }]);
    });

    it("the owner sees four signs of a code and no more", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      const codes = [`${MARK}-TAIL-1111`, `${MARK}-TAIL-2222`, `${MARK}-TAIL-3333`, `${MARK}-TAIL-4444`];
      const bought = await buy(company, { codes });
      const [first] = await given(company, driver, 100);
      await kit.ok(await postFill(driver.cookie, fillBody([first!])), 201);
      const page = await purchase(company, bought.id);
      expect(page.coupons.map((coupon) => [coupon.number, coupon.tail, coupon.state, coupon.driver, coupon.tripNumber])).toEqual([
        [1, "1111", "used", driver.name, trip.number],
        [2, "2222", "given", driver.name, trip.number],
        [3, "3333", "free", null, null],
        [4, "4444", "free", null, null],
      ]);
      expect(page).toMatchObject({ free: 2, withDrivers: 1, used: 1 });
      const list = await kit.ok<{ purchases: Purchase[]; total: number }>(await get(app, "/api/coupon-purchases?limit=1&offset=0", company.admin));
      expect([list.total, list.purchases[0]!.id]).toEqual([1, bought.id]);
      for (const path of [`/api/coupon-purchases/${bought.id}`, "/api/coupon-purchases", "/api/coupons", "/api/coupon-fills", "/api/coupon-requests"]) expect(await (await get(app, path, company.owner)).text(), path).not.toContain(MARK);
    });
  });

  describe("a request and what is handed out", () => {
    it("whole coupons up, the soonest to expire first; the coupons are the driver's with their codes, and new until he opens them", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      const [late, soon] = [sheet(4), sheet(3)];
      await buy(company, { codes: late, validUntil: "2026-12-10" });
      await buy(company, { codes: soon, validUntil: TOMORROW });
      const what = askBody(201);
      const asked = await kit.ok<{ request: Asked }>(await ask(driver.cookie, what), 201);
      expect(asked.request).toMatchObject({ status: "pending", byOwner: false, litersMilli: "250000", couponCount: null, trip: { id: trip.id } });
      expect((await ask(driver.cookie, what)).status).toBe(200);
      expect(await mine(driver)).toEqual([]);
      expect((await waiting(company)).requests).toEqual([expect.objectContaining({ id: what.id, missing: 0, aboveTanks: false })]);
      const approved = await kit.ok<{ request: Asked }>(await decide(company.owner, what.id, "approve"));
      expect(approved.request).toMatchObject({ status: "approved", couponCount: 5 });
      // A second press answers as the first and gives nothing more.
      expect((await decide(company.admin, what.id, "approve")).status).toBe(200);
      const coupons = await mine(driver);
      expect(coupons.map((coupon) => coupon.code)).toEqual([...soon, ...late.slice(0, 2)]);
      expect(coupons.every((coupon) => coupon.isNew)).toBe(true);
      expect((await get(app, "/api/me/coupons", driver.cookie)).headers.get("cache-control")).toBe("no-store");
      expect(await kit.ok(await postJson(app, "/api/me/coupons/seen", undefined, driver.cookie))).toEqual({ seen: 5 });
      expect((await mine(driver)).some((coupon) => coupon.isNew)).toBe(false);
      // Handing out moves no money.
      expect(await kit.count("documents WHERE trip_id = $1", [trip.id])).toBe(0);
      expect(await stock(company)).toMatchObject({ free: { count: 2, litersMilli: "100000", nearestUntil: "2026-12-10" }, drivers: [{ driver: { id: driver.id }, count: 5 }] });
      expect(await form(driver)).toMatchObject({ held: { count: 5, litersMilli: "250000", nearestUntil: TOMORROW }, couponLitersMilli: "50000" });
      await checkStock(company.id);
    });

    it("not enough free coupons: how many are missing, and nothing is handed out", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      await buy(company);
      const what = askBody(300);
      await kit.ok(await ask(driver.cookie, what), 201);
      expect((await waiting(company)).requests[0]).toMatchObject({ missing: 2 });
      const short = { status: 409, error: "not_enough_coupons", missing: 2, missingLitersMilli: "100000", freeLitersMilli: "200000" };
      expect(await answer(await decide(company.owner, what.id, "approve"))).toEqual(short);
      expect(await answer(await handOut(company.owner, giveBody(driver.id, 300)))).toEqual(short);
      expect(await mine(driver)).toEqual([]);
      expect((await form(driver)).requests[0]!.status).toBe("pending");
      await buy(company, { codes: sheet(2), amountMinor: "7000" });
      await kit.ok(await decide(company.owner, what.id, "approve"));
      expect(await mine(driver)).toHaveLength(6);
    });

    it("two approvals at one moment never hand out one coupon twice", async () => {
      const company = await newCompany();
      const requests: Array<{ driver: Driver; id: string }> = [];
      for (let index = 0; index < 4; index++) {
        const { driver } = await onRoad(company);
        const what = askBody(300);
        await kit.ok(await ask(driver.cookie, what), 201);
        requests.push({ driver, id: what.id });
      }
      // Eighteen coupons for four requests of six.
      await buy(company, { codes: sheet(18), amountMinor: "63000" });
      await Promise.all(requests.map((request) => decide(company.owner, request.id, "approve")));
      const held = await Promise.all(requests.map((request) => mine(request.driver)));
      const all = held.flat().map((coupon) => coupon.id);
      expect(new Set(all).size).toBe(all.length);
      for (const coupons of held) expect([0, 6]).toContain(coupons.length);
      // One request pressed by two people at once is one handing out.
      for (const request of requests) await Promise.all([decide(company.owner, request.id, "approve"), decide(company.admin, request.id, "approve")]);
      expect((await stock(company)).free.count).toBe(0);
      expect((await waiting(company)).requests).toHaveLength(1);
    });

    it("asks once more when he has coupons already, when a request waits, when it is more than the tanks", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      await buy(company, { codes: sheet(40), amountMinor: "140000" });
      await app.query("UPDATE trucks SET tank_liters = 800 WHERE id = $1", [trip.truckId]);
      expect(await answer(await ask(driver.cookie, askBody(850)))).toEqual({ status: 409, error: "check", checks: ["liters"] });
      await given(company, driver, 100);
      expect(await answer(await ask(driver.cookie, askBody(100)))).toEqual({ status: 409, error: "check", checks: ["held"] });
      await kit.ok(await ask(driver.cookie, askBody(100, { checked: true })), 201);
      expect(await answer(await ask(driver.cookie, askBody(850)))).toEqual({ status: 409, error: "check", checks: ["held", "waiting", "liters"] });
      expect(await answer(await handOut(company.owner, giveBody(driver.id, 850)))).toEqual({ status: 409, error: "check", checks: ["held", "liters"] });
      await kit.refused(await ask(driver.cookie, askBody(5_001)), 400, "bad_request");
    });

    it("the owner hands out without being asked: an approved request that says so, on the trip of the road", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      const idle = await kit.newDriver(company, "Без рейса");
      await buy(company);
      const what = giveBody(driver.id, 60);
      const answered = await kit.ok<{ request: Asked }>(await handOut(company.owner, what), 201);
      expect(answered.request).toMatchObject({ status: "approved", byOwner: true, litersMilli: "100000", couponCount: 2 });
      expect((await handOut(company.owner, what)).status).toBe(200);
      expect(await mine(driver)).toHaveLength(2);
      await kit.refused(await handOut(company.owner, giveBody(idle.id)), 409, "no_trip");
      await kit.refused(await handOut(company.owner, giveBody(999_999)), 404, "not_found");
      await kit.refused(await handOut(company.owner, { ...what, driverId: idle.id }), 409, "id_conflict");
    });

    it("the driver cancels while it waits, the owner rejects; what is decided stays", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      const other = await onRoad(company);
      const idle = await kit.newDriver(company, "Без рейса");
      await buy(company);
      await kit.refused(await ask(idle.cookie, askBody()), 409, "no_trip");
      const [first, second] = [askBody(), askBody(100, { checked: true })];
      await kit.ok(await ask(driver.cookie, first), 201);
      await kit.refused(await postJson(app, `/api/me/coupon-requests/${first.id}/cancel`, undefined, other.driver.cookie), 404, "not_found");
      await kit.refused(await ask(other.driver.cookie, first), 409, "id_conflict");
      await kit.ok(await postJson(app, `/api/me/coupon-requests/${first.id}/cancel`, undefined, driver.cookie));
      await kit.refused(await decide(company.owner, first.id, "approve"), 409, "wrong_status");
      await kit.ok(await ask(driver.cookie, second), 201);
      expect((await kit.ok<{ request: Asked }>(await decide(company.owner, second.id, "reject"))).request.status).toBe("rejected");
      await kit.refused(await postJson(app, `/api/me/coupon-requests/${second.id}/cancel`, undefined, driver.cookie), 409, "wrong_status");
      const third = askBody();
      await kit.ok(await ask(driver.cookie, third), 201);
      await kit.ok(await decide(company.owner, third.id, "approve"));
      await kit.refused(await decide(company.owner, third.id, "reject"), 409, "wrong_status");
    });

    it("the four amounts: the usual ones, then his habits, never above the tanks", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      const liters = async () => {
        const { quickLitersMilli, suggestedLitersMilli } = await form(driver);
        return [quickLitersMilli.map((value) => Number(value) / 1000), Number(suggestedLitersMilli) / 1000];
      };
      expect(await liters()).toEqual([[200, 400, 600, 800], 400]);
      await app.query("UPDATE trucks SET tank_liters = 1230 WHERE id = $1", [trip.truckId]);
      expect(await liters()).toEqual([[200, 400, 600, 1200], 400]);
      await app.query("UPDATE trucks SET tank_liters = 330 WHERE id = $1", [trip.truckId]);
      expect(await liters()).toEqual([[200, 300], 200]);
      await app.query("UPDATE trucks SET tank_liters = 1230 WHERE id = $1", [trip.truckId]);
      const asked = async (amount: number, times: number, status = "approved", byOwner = false) => {
        for (let index = 0; index < times; index++) {
          await app.query(
            `WITH made AS (INSERT INTO coupon_requests (id, company_id, driver_id, trip_id, by_owner, liters_milli, status, coupon_count, decided_at)
               VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $5 THEN 'approved' ELSE 'pending' END, CASE WHEN $5 THEN 1 END, CASE WHEN $5 THEN now() END) RETURNING id) SELECT id FROM made`,
            [uuid(), company.id, driver.id, trip.id, byOwner, amount * 1000],
          );
          if (!byOwner) await app.query("UPDATE coupon_requests SET status = $2, coupon_count = CASE WHEN $2 = 'approved' THEN 1 END, decided_at = now() WHERE driver_id = $1 AND status = 'pending'", [driver.id, status]);
        }
      };
      await asked(700, 3);
      await asked(250, 2);
      await asked(500, 1);
      // Refused ones, and what the owner gave on his own, are no habit.
      await asked(1000, 4, "rejected");
      await asked(900, 4, "approved", true);
      expect(await liters()).toEqual([[250, 400, 700, 1200], 700]);
    });
  });

  describe("filling up", () => {
    it("is an expense of the trip and its truck at what the coupons cost; the wallet does not move; the odometer counts", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      await buy(company, { amountMinor: "14001" });
      const coupons = await given(company, driver, 200);
      const body = fillBody(coupons.slice(2), 100_400);
      const filled = await kit.ok<{ fill: Fill }>(await postFill(driver.cookie, body), 201);
      expect(filled.fill).toMatchObject({ couponCount: 2, litersMilli: "100000", usdMinor: "7001", odometerKm: 100_400, happenedAt: NOON.toISOString(), cancelledAt: null });
      expect((await postFill(driver.cookie, body)).status).toBe(200);
      const lines = await app.query("SELECT account, usd_minor::int AS usd, category_id::int AS category, trip_id::int AS trip, truck_id::int AS truck, driver_id FROM entry_lines WHERE trip_id = $1 OR document_id = (SELECT document_id FROM coupon_fills WHERE id = $2) ORDER BY id", [trip.id, body.id]);
      expect(lines).toEqual([
        { account: "expense", usd: 7001, category: company.fuel, trip: trip.id, truck: trip.truckId, driver_id: null },
        { account: "coupon_stock", usd: -7001, category: null, trip: null, truck: null, driver_id: null },
      ]);
      expect(await kit.totals(company.id, "driver_wallet")).toEqual({});
      expect((await kit.page(company, trip.id)).totals.expensesUsdMinor).toBe("7001");
      expect((await mine(driver)).map((coupon) => coupon.id)).toEqual(coupons.slice(0, 2).map((coupon) => coupon.id));
      expect((await form(driver)).lastOdometerKm).toBe(100_400);
      // The reading counts everywhere on the road.
      await kit.refused(await postJson(app, "/api/me/marks", { id: uuid(), place: { lat: 41, lng: 69 }, odometerKm: 100_399 }, driver.cookie), 409, "odometer_below");
      const listed = await kit.ok<{ fills: Fill[]; total: number }>(await get(app, "/api/coupon-fills", company.owner));
      expect([listed.total, listed.fills[0]!.id]).toEqual([1, body.id]);
      await checkStock(company.id);
    });

    it("refuses a used coupon, somebody else's, one of nobody, an odometer below the last; asks about a jump", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      const other = await onRoad(company);
      const bought = await buy(company, { codes: sheet(6), amountMinor: "21000" });
      const coupons = await given(company, driver, 150);
      const theirs = await given(company, other.driver, 50);
      const free = (await purchase(company, bought.id)).coupons.filter((coupon) => coupon.state === "free");
      await kit.refused(await postFill(driver.cookie, fillBody(theirs)), 404, "not_found");
      await kit.refused(await postFill(driver.cookie, fillBody([coupons[0]!, free[0]!])), 404, "not_found");
      await kit.refused(await postFill(driver.cookie, fillBody([coupons[0]!], 99_999)), 409, "odometer_below");
      expect(await answer(await postFill(driver.cookie, fillBody([coupons[0]!], 105_001)))).toEqual({ status: 409, error: "check", checks: ["odometer"] });
      await kit.ok(await postFill(driver.cookie, fillBody([coupons[0]!], 105_001, { checked: true })), 201);
      await kit.refused(await postFill(driver.cookie, fillBody(coupons, 105_100)), 409, "coupon_used");
      await kit.refused(await postFill(driver.cookie, fillBody([], 105_100)), 400, "bad_request");
      await kit.refused(await postFill(driver.cookie, fillBody([coupons[1]!, coupons[1]!], 105_100)), 400, "bad_request");
      // The same coupons twice at one moment: one filling up.
      const twice = await Promise.all([1, 2].map(() => postFill(driver.cookie, fillBody(coupons.slice(1), 105_200))));
      expect(twice.map((response) => response.status).sort()).toEqual([201, 409]);
      await checkStock(company.id);
    });

    it("without a category for the diesel there is nowhere to write it", async () => {
      const company = await kit.newCompany("No fuel", RATES);
      await fund(company);
      await app.query("UPDATE expense_categories SET is_active = false WHERE company_id = $1 AND has_fuel_fields", [company.id]);
      const { driver } = await onRoad(company);
      await buy(company);
      const coupons = await given(company, driver);
      await kit.refused(await postFill(driver.cookie, fillBody(coupons)), 409, "no_fuel_category");
      expect(await mine(driver)).toHaveLength(2);
    });

    it("is undone while the trip is on the road: the coupons are his again, the expense is gone, the odometer with it", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      const other = await onRoad(company);
      await buy(company);
      const coupons = await given(company, driver);
      const body = fillBody(coupons, 100_900);
      await kit.ok(await postFill(driver.cookie, body), 201);
      expect(await mine(driver)).toEqual([]);
      await kit.refused(await undo(other.driver.cookie, body.id), 404, "not_found");
      expect((await kit.ok<{ fill: Fill }>(await undo(driver.cookie, body.id))).fill.cancelledAt).toBe(NOON.toISOString());
      expect((await undo(driver.cookie, body.id)).status).toBe(200);
      expect((await mine(driver)).map((coupon) => coupon.id)).toEqual(coupons.map((coupon) => coupon.id));
      expect(await expenses(company.id, trip.id)).toBe("0");
      expect((await form(driver)).lastOdometerKm).toBe(100_000);
      const again = fillBody(coupons, 100_500);
      await kit.ok(await postFill(driver.cookie, again), 201);
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.refused(await undo(driver.cookie, again.id), 409, "locked");
      await checkStock(company.id);
    });

    it("the end of the trip cancels what waits and takes back what is not used", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      const bought = await buy(company);
      const coupons = await given(company, driver, 150);
      await kit.ok(await postFill(driver.cookie, fillBody([coupons[0]!])), 201);
      const what = askBody(50, { checked: true });
      await kit.ok(await ask(driver.cookie, what), 201);
      await kit.ok(await kit.closeFor(company.owner, trip.id));
      expect(await mine(driver)).toEqual([]);
      expect((await form(driver)).requests.find((request) => request.id === what.id)!.status).toBe("cancelled");
      expect(await purchase(company, bought.id)).toMatchObject({ free: 3, withDrivers: 0, used: 1 });
      await kit.refused(await postFill(driver.cookie, fillBody([coupons[1]!])), 409, "no_trip");
      await kit.refused(await decide(company.owner, what.id, "approve"), 409, "wrong_status");
      // Somebody else gets them, as new.
      const next = await onRoad(company);
      expect((await given(company, next.driver, 150)).every((coupon) => coupon.isNew)).toBe(true);
      await checkStock(company.id);
    });
  });

  describe("the last day", () => {
    it("works on its last day and is gone the next, before anything is written off", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      await buy(company, { validUntil: TOMORROW });
      const coupons = await given(company, driver);
      // 23:59 in Tashkent on the last day.
      app.setNow(at(TOMORROW, "18:59:00"));
      expect(await mine(driver)).toHaveLength(2);
      expect((await stock(company)).free.count).toBe(2);
      app.setNow(at(TOMORROW, "19:01:00"));
      expect(await mine(driver)).toEqual([]);
      expect(await stock(company)).toMatchObject({ free: { count: 0, nearestUntil: null }, drivers: [], expired: { count: 4 } });
      expect((await form(driver)).held.count).toBe(0);
      await kit.refused(await postFill(driver.cookie, fillBody(coupons)), 409, "coupon_expired");
      expect(await answer(await handOut(company.owner, giveBody(driver.id, 50)))).toMatchObject({ error: "not_enough_coupons", missing: 1 });
    });

    it("what expired is an expense of the company, once; the category appears then and nobody picks it", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      const bought = await buy(company);
      const coupons = await given(company, driver);
      await kit.ok(await postFill(driver.cookie, fillBody([coupons[0]!])), 201);
      const CATEGORY = "expense_categories WHERE company_id = $1 AND system_code = 'expired_coupons'";
      expect(await kit.count(CATEGORY, [company.id])).toBe(0);
      expect(await expire(company, "2026-11-29")).toBe(0);
      expect(await expire(company, "2026-11-30")).toBe(3);
      expect(await expire(company, "2026-11-30")).toBe(0);
      expect(await kit.count(CATEGORY, [company.id])).toBe(1);
      expect(await expenses(company.id, null)).toBe("10500");
      expect(await expenses(company.id, trip.id)).toBe("3500");
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day, created_by FROM documents WHERE company_id = $1 AND kind = 'coupon_expired'", [company.id])).toEqual([{ day: "2026-11-30", created_by: null }]);
      app.setNow(at("2026-11-30"));
      expect(await purchase(company, bought.id)).toMatchObject({ expired: true, free: 0, withDrivers: 0, used: 1, expiredCount: 3 });
      const category = await kit.count(`${CATEGORY} AND NOT allow_owner AND NOT allow_driver`, [company.id]);
      expect(category).toBe(1);
      const id = (await app.query<{ id: number }>(`SELECT id::int AS id FROM ${CATEGORY}`, [company.id]))[0]!.id;
      const spent = await postJson(app, "/api/cash/expenses", { id: uuid(), documentId: uuid(), docDate: "2026-11-30", categoryId: id, scope: "company", currency: "USD", amountMinor: "100" }, company.owner);
      expect([400, 409]).toContain(spent.status);
      await checkStock(company.id);
    });

    it("a closed period does not stop it: the write-off is dated today", async () => {
      const company = await newCompany();
      await buy(company, { validUntil: "2026-11-29" });
      await app.query("UPDATE company_settings SET closed_through = '2026-11-30' WHERE company_id = $1", [company.id]);
      expect(await expire(company, "2026-12-05")).toBe(4);
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE company_id = $1 AND kind = 'coupon_expired'", [company.id])).toEqual([{ day: "2026-12-05" }]);
      await checkStock(company.id);
    });

    it("the date of a purchase is put right: brought back, its coupons are free again and the write-off is taken back", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      const bought = await buy(company);
      await given(company, driver);
      expect((await kit.ok<{ purchase: Purchase }>(await patchDay(company.admin, bought.id, "2026-12-01"))).purchase.validUntil).toBe("2026-12-01");
      // Of those handed out too, and they stay with him.
      expect((await mine(driver)).map((coupon) => coupon.validUntil)).toEqual(["2026-12-01", "2026-12-01"]);
      expect(await expire(company, "2026-12-02")).toBe(4);
      app.setNow(at("2026-12-02"));
      const back = await kit.ok<{ purchase: Purchase }>(await patchDay(company.owner, bought.id, "2026-12-09"));
      expect(back.purchase).toMatchObject({ expired: false, free: 4, withDrivers: 0, expiredCount: 0 });
      expect(await expenses(company.id)).toBe("0");
      expect(await documents(company.id, "coupon_expired")).toBe(0);
      expect(await mine(driver)).toEqual([]);
      await checkStock(company.id);
      // And into the past: written off at once.
      const gone = await kit.ok<{ purchase: Purchase }>(await patchDay(company.owner, bought.id, "2026-12-01"));
      expect(gone.purchase).toMatchObject({ expired: true, expiredCount: 4 });
      expect(await expenses(company.id)).toBe("14000");
      await kit.refused(await patchDay(company.owner, bought.id, "2026-11-25"), 400, "bad_request");
      await kit.refused(await patchDay(company.owner, bought.id, "2026-13-01"), 400, "bad_request");
      await kit.refused(await patchDay(company.owner, uuid(), "2026-12-09"), 404, "not_found");
      await checkStock(company.id);
    });

    it("a filling up of the last day that waited in the phone is taken, and what was written off for it is taken back", async () => {
      const company = await newCompany();
      const { driver, trip } = await onRoad(company);
      await buy(company, { validUntil: TOMORROW });
      const coupons = await given(company, driver, 150);
      expect(await expire(company, "2026-11-28")).toBe(4);
      app.setNow(at("2026-11-28"));
      const late = fillBody([coupons[0]!], 100_100, { happenedAt: `${TOMORROW}T10:00:00Z` });
      expect((await kit.ok<{ fill: Fill }>(await postFill(driver.cookie, late), 201)).fill.happenedAt).toBe(`${TOMORROW}T10:00:00.000Z`);
      expect([await expenses(company.id, trip.id), await expenses(company.id, null)]).toEqual(["3500", "10500"]);
      expect(await app.query("SELECT to_char(d.doc_date, 'YYYY-MM-DD') AS day FROM documents d JOIN coupon_fills f ON f.document_id = d.id WHERE f.id = $1", [late.id])).toEqual([{ day: TOMORROW }]);
      await checkStock(company.id);
      // Today's is not: the day is over. Neither is a clock that says something before he had them, or after now.
      await kit.refused(await postFill(driver.cookie, fillBody([coupons[1]!], 100_200, { happenedAt: "2026-12-30T10:00:00Z" })), 409, "coupon_expired");
      // One taken back after its last day is written off by the next check.
      await kit.ok(await undo(driver.cookie, late.id));
      expect(await mine(driver)).toEqual([]);
      expect(await expire(company, "2026-11-28")).toBe(1);
      expect(await documents(company.id, "coupon_expired")).toBe(2);
      expect(await expenses(company.id)).toBe("14000");
      // Both write-offs are taken back together.
      const bought = (await app.query<{ id: string }>("SELECT id FROM coupon_purchases WHERE company_id = $1", [company.id]))[0]!.id;
      expect((await kit.ok<{ purchase: Purchase }>(await patchDay(company.owner, bought, "2026-12-03"))).purchase.free).toBe(4);
      expect(await documents(company.id, "coupon_expired")).toBe(0);
      await checkStock(company.id);
    });

    it("all the coupons of a write-off used in time: nothing of it stands", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      await buy(company, { validUntil: TOMORROW });
      const coupons = await given(company, driver, 200);
      await expire(company, "2026-11-28");
      app.setNow(at("2026-11-28"));
      await kit.ok(await postFill(driver.cookie, fillBody(coupons, 100_100, { happenedAt: `${TOMORROW}T10:00:00Z` })), 201);
      expect(await documents(company.id, "coupon_expired")).toBe(0);
      await checkStock(company.id);
    });

    it("the timer of the day writes it off", async () => {
      const company = await newCompany();
      const bought = await buy(company);
      const timed = await startTestApp({ databaseUrl: app.databaseUrl, dailyNotifications: { everyMs: 15 }, notifyHour: 9 });
      try {
        timed.setNow(at("2026-12-01"));
        await expect.poll(async () => kit.count("coupons WHERE purchase_id = $1 AND write_off_document_id IS NOT NULL", [bought.id]), { timeout: 5_000 }).toBe(4);
      } finally {
        await timed.close();
      }
      await checkStock(company.id);
    });
  });

  describe("who may", () => {
    it("the owner and the admin run the stock; the driver has his own; the office and a stranger nothing", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      const bought = await buy(company, { codes: sheet(10), amountMinor: "35000" });
      const what = askBody();
      await kit.ok(await ask(driver.cookie, what), 201);
      const id = uuid();
      const owners: Array<[string, (cookie?: string) => Promise<Response>]> = [
        ["check codes", (cookie) => postJson(app, "/api/coupon-purchases/check-codes", { codes: sheet(1) }, cookie)],
        ["buy", (cookie) => postBuy(cookie, buyBody())],
        ["purchases", (cookie) => get(app, "/api/coupon-purchases", cookie)],
        ["purchase", (cookie) => get(app, `/api/coupon-purchases/${bought.id}`, cookie)],
        ["last day", (cookie) => patchDay(cookie, bought.id, "2026-12-01")],
        ["stock", (cookie) => get(app, "/api/coupons", cookie)],
        ["fills", (cookie) => get(app, "/api/coupon-fills", cookie)],
        ["requests", (cookie) => get(app, "/api/coupon-requests", cookie)],
        ["hand out", (cookie) => handOut(cookie, giveBody(driver.id, 50, { checked: true }))],
        ["approve", (cookie) => decide(cookie, what.id, "approve")],
      ];
      const his: Array<[string, (cookie?: string) => Promise<Response>]> = [
        ["my coupons", (cookie) => get(app, "/api/me/coupons", cookie)],
        ["seen", (cookie) => postJson(app, "/api/me/coupons/seen", undefined, cookie)],
        ["my requests", (cookie) => get(app, "/api/me/coupon-requests", cookie)],
        ["ask", (cookie) => ask(cookie, askBody(50, { checked: true }))],
        ["cancel", (cookie) => postJson(app, `/api/me/coupon-requests/${id}/cancel`, undefined, cookie)],
        ["fill", (cookie) => postFill(cookie, fillBody([{ id: 1 }]))],
        ["undo", (cookie) => undo(cookie, id)],
      ];
      for (const [name, call] of [...owners, ["reject", (cookie?: string) => decide(cookie, what.id, "reject")] as const]) {
        for (const cookie of [driver.cookie, company.office]) expect((await call(cookie)).status, name).toBe(403);
        expect((await call(undefined)).status, name).toBe(401);
      }
      for (const [name, call] of his) {
        for (const cookie of [company.owner, company.admin, company.office]) expect((await call(cookie)).status, name).toBe(403);
        expect((await call(undefined)).status, name).toBe(401);
      }
      for (const cookie of [company.owner, company.admin]) for (const [name, call] of owners) expect([200, 201], name).toContain((await call(cookie)).status);
      for (const [name, call] of his) expect((await call(driver.cookie)).status, name).not.toBe(403);
    });

    it("another company sees and changes nothing", async () => {
      const [company, other] = [await newCompany(), await newCompany("Stranger")];
      const { driver } = await onRoad(company);
      const stranger = await onRoad(other);
      const body = buyBody();
      await kit.ok(await postBuy(company.owner, body), 201);
      const what = askBody();
      await kit.ok(await ask(driver.cookie, what), 201);
      await kit.refused(await get(app, `/api/coupon-purchases/${body.id}`, other.owner), 404, "not_found");
      await kit.refused(await patchDay(other.owner, body.id, "2026-12-20"), 404, "not_found");
      await kit.refused(await postBuy(other.owner, { ...buyBody(), id: body.id }), 409, "id_conflict");
      for (const step of ["approve", "reject"]) await kit.refused(await decide(other.owner, what.id, step), 404, "not_found");
      await kit.refused(await handOut(other.owner, giveBody(driver.id)), 404, "not_found");
      await kit.refused(await handOut(other.owner, giveBody(stranger.driver.id, 100, { id: what.id })), 409, "id_conflict");
      // Its stock is its own: the coupons of this company do not go to its driver.
      expect(await answer(await handOut(other.owner, giveBody(stranger.driver.id)))).toMatchObject({ error: "not_enough_coupons", freeLitersMilli: "0" });
      await kit.ok(await decide(company.owner, what.id, "approve"));
      const coupons = await mine(driver);
      await kit.refused(await postFill(stranger.driver.cookie, fillBody(coupons)), 404, "not_found");
      const filled = fillBody(coupons);
      await kit.ok(await postFill(driver.cookie, filled), 201);
      await kit.refused(await undo(stranger.driver.cookie, filled.id), 404, "not_found");
      await kit.refused(await postFill(stranger.driver.cookie, { ...filled }), 409, "id_conflict");
      expect(await stock(other)).toMatchObject({ free: { count: 0 }, drivers: [] });
      expect(await kit.ok(await get(app, "/api/coupon-purchases", other.owner))).toEqual({ purchases: [], total: 0 });
      expect(await kit.ok(await get(app, "/api/coupon-fills", other.owner))).toEqual({ fills: [], total: 0 });
      expect((await waiting(other)).requests).toEqual([]);
      expect((await form(stranger.driver)).fills).toEqual([]);
    });
  });

  describe("the code is money", () => {
    it("is in one table only: not in the history, the mirrors, the documents, the log or an answer that refuses", async () => {
      const company = await newCompany();
      const { driver } = await onRoad(company);
      const codes = sheet(6);
      const answers: string[] = [];
      const keep = async (response: Response) => {
        answers.push(await response.text());
        return response.status;
      };
      const body = buyBody({ codes, amountMinor: "21000" });
      expect(await keep(await postBuy(company.owner, body))).toBe(201);
      expect(await keep(await postBuy(company.owner, body))).toBe(200);
      expect(await keep(await postBuy(company.owner, buyBody({ codes })))).toBe(409);
      expect(await keep(await postBuy(company.owner, buyBody({ codes: [...codes, ...sheet(1)] })))).toBe(409);
      expect(await keep(await postBuy(company.owner, buyBody({ codes: [...codes, "bad"] })))).toBe(400);
      expect(await keep(await postBuy(company.owner, buyBody({ codes, amountMinor: "abc" })))).toBe(400);
      expect(await keep(await postJson(app, `/api/coupon-purchases/check-codes?codes=1`, { codes }, company.owner))).toBe(200);
      const coupons = await given(company, driver, 200);
      expect(await keep(await postFill(driver.cookie, fillBody(coupons.slice(0, 1))))).toBe(201);
      expect(await keep(await postFill(driver.cookie, fillBody(coupons)))).toBe(409);
      await expire(company, "2026-12-15");
      app.setNow(at("2026-12-15"));
      expect(await keep(await get(app, "/api/me/coupons", driver.cookie))).toBe(200);
      expect(await keep(await get(app, "/api/me/coupon-requests", driver.cookie))).toBe(200);
      expect(answers.join("\n")).not.toContain(MARK);

      // Every column of text or jsonb of every table, but the one.
      const columns = await app.query<{ t: string; c: string }>(
        `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
          WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.data_type IN ('text', 'jsonb', 'json', 'character varying')`,
      );
      const found: string[] = [];
      for (const { t, c } of columns) if ((await app.query(`SELECT 1 FROM "${t}" WHERE "${c}"::text LIKE $1 LIMIT 1`, [`%${MARK}%`])).length > 0) found.push(`${t}.${c}`);
      expect(found).toEqual(["coupon_codes.code"]);
      expect(await kit.count("audit_log WHERE table_name = 'coupon_codes'")).toBe(0);
      expect(await kit.count("audit_log WHERE table_name = 'coupons' AND company_id = $1", [company.id])).toBeGreaterThan(6);
      expect(log).toContain("/api/coupon-purchases");
      expect(log).not.toContain(MARK);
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
    /** Several statements in one transaction, judged at its end. */
    const refusedTogether = async (work: (run: (sql: string, params?: unknown[]) => Promise<unknown>, client: pg.PoolClient) => Promise<unknown>): Promise<string | null> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await work((sql, params) => client.query(sql, params), client);
        await client.query("COMMIT");
        return null;
      } catch (error) {
        await client.query("ROLLBACK");
        return (error as { constraint?: string }).constraint ?? (error as { code: string }).code;
      } finally {
        client.release();
      }
    };

    it("the purchase: its fields, its day, its document, and that nothing else of it changes", async () => {
      const company = await newCompany();
      const other = await newCompany("Cross");
      const bought = await buy(company);
      const row = (changes: Partial<Record<"company" | "kind" | "liters" | "count" | "amount" | "currency" | "until" | "document", unknown>> = {}) => {
        const v = { company: company.id, kind: "coupon_purchase", liters: 50000, count: 1, amount: 100, currency: "USD", until: "2026-12-01", document: uuid(), ...changes };
        return refusedBy("INSERT INTO coupon_purchases (id, company_id, document_id, doc_kind, bought_on, liters_milli, coupon_count, amount_minor, currency_code, valid_until) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [uuid(), v.company, v.document, v.kind, TODAY, v.liters, v.count, v.amount, v.currency, v.until]);
      };
      expect(await row({ kind: "cash_expense" })).toBe("coupon_purchases_doc_kind_check");
      expect(await row({ liters: 0 })).toBe("coupon_purchases_liters_check");
      expect(await row({ count: 0 })).toBe("coupon_purchases_count_check");
      expect(await row({ amount: 0 })).toBe("coupon_purchases_amount_check");
      expect(await row({ until: "2026-11-25" })).toBe("coupon_purchases_valid_check");
      expect(await row({ currency: "EUR" })).toBe("coupon_purchases_currency_fkey");
      const document = (await app.query<{ id: string }>("SELECT document_id AS id FROM coupon_purchases WHERE id = $1", [bought.id]))[0]!.id;
      expect(await row({ document })).toBe("coupon_purchases_document_key");
      // No such document, and the document of another company.
      expect(await row()).toBe("coupon_purchases_document_fkey");
      expect(await row({ company: other.id, document: uuid() })).toBe("coupon_purchases_document_fkey");
      const set = (change: string) => refusedBy(`UPDATE coupon_purchases SET ${change} WHERE id = $1`, [bought.id]);
      expect(await set("amount_minor = 1")).toBe("coupon_purchases_immutable");
      expect(await set("coupon_count = 5")).toBe("coupon_purchases_immutable");
      expect(await set("valid_until = '2026-11-20'")).toBe("coupon_purchases_valid_check");
      expect(await set("valid_until = '2026-12-20'")).toBeNull();
      expect(await refusedBy("DELETE FROM coupon_purchases WHERE id = $1", [bought.id])).toBe("coupon_purchases_immutable");
      // Its document is never cancelled, and has the coupons it says.
      expect(
        await refusedTogether(async (run) => {
          const reversal = uuid();
          await run("INSERT INTO documents (id, company_id, kind, doc_date, value_date, reverses_document_id) VALUES ($1, $2, 'reversal', $3, $3, $4)", [reversal, company.id, TODAY, document]);
          await run("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) SELECT company_id, $1, account, currency_code, -amount_minor, units_per_usd, -usd_minor FROM entry_lines WHERE document_id = $2", [reversal, document]);
          await run("UPDATE documents SET hidden_at = now() WHERE id = $1", [document]);
        }),
      ).toBe("coupon_purchases_stands");
      expect(
        await refusedTogether(async (_run, client) => {
          await insertDocument(client, company.id, uuid(), "coupon_purchase", TODAY);
        }),
      ).not.toBeNull();
    });

    it("the coupon: its cost, one code of its own, and that its document is worth it", async () => {
      const company = await newCompany();
      const bought = await buy(company);
      const INSERT = "INSERT INTO coupons (company_id, purchase_id, number, amount_minor, usd_minor) VALUES ($1, $2, $3, $4, $5) RETURNING id";
      expect(await refusedBy(INSERT, [company.id, bought.id, 0, 1, 1])).toBe("coupons_number_check");
      expect(await refusedBy(INSERT, [company.id, bought.id, 1, 1, 1])).toBe("coupons_number_key");
      expect(await refusedBy(INSERT, [company.id, bought.id, 5, 0, 1])).toBe("coupons_amount_check");
      expect(await refusedBy(INSERT, [company.id, bought.id, 5, 1, 0])).toBe("coupons_usd_check");
      expect(await refusedBy(INSERT, [company.id, uuid(), 5, 1, 1])).toBe("coupons_purchase_fkey");
      expect(await refusedBy(INSERT, [company.id, bought.id, 5, 1, 1])).toBe("coupons_code_check");
      // A fifth coupon that was not paid for.
      expect(
        await refusedTogether(async (run) => {
          const made = (await run(INSERT, [company.id, bought.id, 5, 1, 1])) as { rows: Array<{ id: string }> };
          await run("INSERT INTO coupon_codes (coupon_id, company_id, code) VALUES ($1, $2, $3)", [made.rows[0]!.id, company.id, sheet(1)[0]]);
        }),
      ).toBe("coupons_document_check");
      const id = (await app.query<{ id: string }>("SELECT id FROM coupons WHERE purchase_id = $1 ORDER BY number LIMIT 1", [bought.id]))[0]!.id;
      expect(await refusedBy("UPDATE coupons SET usd_minor = 1 WHERE id = $1", [id])).toBe("coupons_immutable");
      expect(await refusedBy("DELETE FROM coupons WHERE id = $1", [id])).toBe("coupons_immutable");
      expect(await refusedBy("UPDATE coupon_codes SET code = 'FAKECODE-other' WHERE coupon_id = $1", [id])).toBe("coupon_codes_immutable");
      expect(await refusedBy("DELETE FROM coupon_codes WHERE coupon_id = $1", [id])).toBe("coupon_codes_immutable");
      expect(await refusedBy("INSERT INTO coupon_codes (coupon_id, company_id, code) SELECT 999999, company_id, code FROM coupon_codes WHERE coupon_id = $1", [id])).toBe("coupon_codes_code_key");
      expect(await refusedBy("INSERT INTO coupon_codes (coupon_id, company_id, code) VALUES (999999, $1, $2)", [company.id, sheet(1)[0]])).toBe("coupon_codes_coupon_fkey");
      for (const table of ["coupon_purchases", "coupon_requests", "coupon_fills", "coupons", "coupon_codes"]) expect(await refusedBy(`TRUNCATE ${table} CASCADE`), table).not.toBeNull();
    });

    it("the holder: through an approved request of that driver on that trip; back before it goes to somebody else", async () => {
      const company = await newCompany();
      const [a, b] = [await onRoad(company), await onRoad(company)];
      const bought = await buy(company);
      const request = async (driver: Driver, liters = 100) => {
        const what = askBody(liters, { checked: true });
        await kit.ok(await ask(driver.cookie, what), 201);
        return what.id;
      };
      const [ofA, waits, ofB] = [await request(a.driver), await request(a.driver), await request(b.driver)];
      await kit.ok(await decide(company.owner, ofA, "approve"));
      await kit.ok(await decide(company.owner, ofB, "approve"));
      const rows = await app.query<{ id: string; driver_id: number }>("SELECT id, driver_id::int AS driver_id FROM coupons WHERE purchase_id = $1 ORDER BY number", [bought.id]);
      const his = rows.find((row) => row.driver_id === a.driver.id)!.id;
      await buy(company);
      const free = (await app.query<{ id: string }>("SELECT id FROM coupons WHERE company_id = $1 AND driver_id IS NULL LIMIT 1", [company.id]))[0]!.id;
      const hold = (id: string, requestId: string, driverId: number, tripId: number) => refusedBy("UPDATE coupons SET request_id = $2, driver_id = $3, trip_id = $4, given_at = now() WHERE id = $1", [id, requestId, driverId, tripId]);
      expect(await hold(free, waits, a.driver.id, a.trip.id)).toBe("coupons_request_approved");
      expect(await hold(free, ofA, b.driver.id, b.trip.id)).toBe("coupons_request_fkey");
      expect(await hold(free, ofA, a.driver.id, b.trip.id)).toBe("coupons_request_fkey");
      expect(await hold(his, ofB, b.driver.id, b.trip.id)).toBe("coupons_holder_step");
      expect(await refusedBy("UPDATE coupons SET driver_id = $2 WHERE id = $1", [his, b.driver.id])).toBe("coupons_holder_step");
      expect(await refusedBy("UPDATE coupons SET request_id = NULL WHERE id = $1", [his])).toBe("coupons_holder_check");
      expect(await refusedBy("UPDATE coupons SET seen_at = now() WHERE id = $1", [free])).toBe("coupons_holder_check");
      // The request itself.
      const set = (id: string, change: string) => refusedBy(`UPDATE coupon_requests SET ${change} WHERE id = $1`, [id]);
      expect(await set(ofA, "status = 'pending', coupon_count = NULL, decided_at = NULL, decided_by = NULL")).toBe("coupon_requests_status_step");
      expect(await set(waits, "liters_milli = 1")).toBe("coupon_requests_immutable");
      expect(await set(waits, "status = 'rejected'")).toBe("coupon_requests_decided_check");
      expect(await set(waits, "status = 'approved', decided_at = now()")).toBe("coupon_requests_given_check");
      expect(await refusedBy("DELETE FROM coupon_requests WHERE id = $1", [waits])).toBe("coupon_requests_immutable");
      const INSERT = "INSERT INTO coupon_requests (id, company_id, driver_id, trip_id, by_owner, liters_milli, status, coupon_count, decided_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)";
      const other = await newCompany("Cross");
      expect(await refusedBy(INSERT, [uuid(), company.id, a.driver.id, b.trip.id, false, 1, "pending", null, null])).toBe("coupon_requests_trip_driver_fkey");
      expect(await refusedBy(INSERT, [uuid(), other.id, a.driver.id, a.trip.id, false, 1, "pending", null, null])).toBe("coupon_requests_trip_driver_fkey");
      expect(await refusedBy(INSERT, [uuid(), company.id, a.driver.id, a.trip.id, false, 0, "pending", null, null])).toBe("coupon_requests_liters_check");
      expect(await refusedBy(INSERT, [uuid(), company.id, a.driver.id, a.trip.id, false, 1, "approved", 1, NOON])).toBe("coupon_requests_new_check");
      expect(await refusedBy(INSERT, [uuid(), company.id, a.driver.id, a.trip.id, true, 1, "pending", null, null])).toBe("coupon_requests_new_check");
      expect(await refusedBy(INSERT, [uuid(), company.id, a.driver.id, a.trip.id, true, 1, "approved", 0, NOON])).toBe("coupon_requests_count_check");
    });

    it("the fill: the trip and its truck, used once, let go of only when cancelled; never used and written off at once", async () => {
      const company = await newCompany();
      const [a, b] = [await onRoad(company), await onRoad(company)];
      await buy(company);
      const coupons = await given(company, a.driver, 150);
      const [first, second] = [fillBody([coupons[0]!], 100_100), fillBody([coupons[1]!], 100_200)];
      await kit.ok(await postFill(a.driver.cookie, first), 201);
      await kit.ok(await postFill(a.driver.cookie, second), 201);
      const set = (change: string, params: unknown[] = []) => refusedBy(`UPDATE coupons SET ${change} WHERE id = $1`, [coupons[0]!.id, ...params]);
      expect(await set("fill_id = $2", [second.id])).toBe("coupons_used_once");
      expect(await set("fill_id = NULL")).toBe("coupons_fill_step");
      expect(await set("request_id = NULL, driver_id = NULL, trip_id = NULL, given_at = NULL, fill_id = NULL")).toBe("coupons_holder_step");
      expect(await set("write_off_document_id = $2, write_off_kind = 'coupon_expired'", [uuid()])).toBe("coupons_one_end_check");
      expect(await set("write_off_kind = 'coupon_expired'")).toBe("coupons_write_off_check");
      expect(await refusedBy("UPDATE coupons SET write_off_document_id = $2, write_off_kind = 'coupon_expired' WHERE id = $1", [coupons[2]!.id, uuid()])).toBe("coupons_write_off_fkey");
      expect(await refusedBy("UPDATE coupons SET write_off_document_id = $2, write_off_kind = 'cash_expense' WHERE id = $1", [coupons[2]!.id, uuid()])).toBe("coupons_write_off_kind_check");
      // One coupon more on a fill than it says and was posted.
      expect(await refusedBy("UPDATE coupons SET fill_id = $2 WHERE id = $1", [coupons[2]!.id, first.id])).toBe("coupons_document_check");
      const fill = (change: string) => refusedBy(`UPDATE coupon_fills SET ${change} WHERE id = $1`, [first.id]);
      expect(await fill("odometer_km = 1")).toBe("coupon_fills_immutable");
      // Cancelled with its document standing and its coupon still used.
      expect(await fill("cancelled_at = now()")).toBe("coupons_count_check");
      expect(await fill("cancelled_by = 1")).toBe("coupon_fills_cancelled_check");
      expect(await refusedBy("DELETE FROM coupon_fills WHERE id = $1", [first.id])).toBe("coupon_fills_immutable");
      await kit.ok(await undo(a.driver.cookie, first.id));
      expect(await fill("cancelled_at = NULL, cancelled_by = NULL")).toBe("coupon_fills_immutable");
      expect(await set("fill_id = $2", [first.id])).toBe("coupons_fill_step");
      const row = (changes: Partial<Record<"driver" | "trip" | "truck" | "count" | "liters" | "km" | "kind" | "cancelled" | "document", unknown>> = {}) => {
        const v = { driver: a.driver.id, trip: a.trip.id, truck: a.trip.truckId, count: 1, liters: 1, km: 1, kind: "coupon_use", cancelled: null, document: uuid(), ...changes };
        return refusedBy("INSERT INTO coupon_fills (id, company_id, document_id, doc_kind, driver_id, trip_id, truck_id, coupon_count, liters_milli, odometer_km, happened_at, cancelled_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), $11)", [uuid(), company.id, v.document, v.kind, v.driver, v.trip, v.truck, v.count, v.liters, v.km, v.cancelled]);
      };
      expect(await row({ driver: b.driver.id })).toBe("coupon_fills_trip_driver_fkey");
      expect(await row({ truck: b.trip.truckId })).toBe("coupon_fills_trip_truck_fkey");
      expect(await row({ count: 0 })).toBe("coupon_fills_count_check");
      expect(await row({ liters: 0 })).toBe("coupon_fills_liters_check");
      expect(await row({ km: -1 })).toBe("coupon_fills_odometer_check");
      expect(await row({ kind: "cash_expense" })).toBe("coupon_fills_doc_kind_check");
      expect(await row({ cancelled: NOON })).toBe("coupon_fills_new_check");
      expect(await row()).toBe("coupon_fills_document_fkey");
      const used = (await app.query<{ id: string }>("SELECT document_id AS id FROM coupon_fills WHERE id = $1", [second.id]))[0]!.id;
      expect(await row({ document: used })).toBe("coupon_fills_document_key");
    });

    it("the account moves with coupons alone, and a document of theirs is about some", async () => {
      const company = await newCompany();
      const pair = (kind: string, amount: number) =>
        refusedTogether(async (run, client) => {
          const id = uuid();
          await insertDocument(client, company.id, id, kind, TODAY);
          for (const [account, minor] of [["coupon_stock", amount], ["cash", -amount]] as const) await run("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) VALUES ($1, $2, $3, 'USD', $4, 1, $4)", [company.id, id, account, minor]);
        });
      expect(await pair("owner_contribution", 100)).toBe("entry_lines_coupon_stock");
      for (const kind of ["coupon_purchase", "coupon_use", "coupon_expired"]) expect(await pair(kind, 100), kind).toBe("coupons_document_check");
      const { driver } = await onRoad(company);
      expect(await refusedTogether(async (run, client) => {
        const id = uuid();
        await insertDocument(client, company.id, id, "coupon_purchase", TODAY);
        await run("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor, driver_id) VALUES ($1, $2, 'coupon_stock', 'USD', 1, 1, 1, $3)", [company.id, id, driver.id]);
      })).toBe("entry_lines_dimensions_check");
      // The category of what expired is one of a company, and no expense is entered under it.
      const ADD = "INSERT INTO expense_categories (company_id, name_ru, name_uz, allow_driver, allow_owner, scope_trip, scope_truck, scope_company, system_code) VALUES ($1, $2, $2, false, false, false, false, true, $3)";
      expect(await refusedBy(ADD, [company.id, "Просрочка", "expired_coupons"])).toBeNull();
      expect(await refusedBy(ADD, [company.id, "Просрочка 2", "expired_coupons"])).toBe("expense_categories_system_code_key");
      expect(await refusedBy(ADD.replace("false", "true"), [company.id, "Чужое", "something"])).toBe("expense_categories_system_code_check");
      expect(await refusedBy(ADD, [company.id, "Ничьё", null])).toBe("expense_categories_allow_check");
    });
  });
});
