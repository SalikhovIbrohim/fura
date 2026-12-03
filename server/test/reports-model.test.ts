import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DebtsReport, ExpensesReport, SummaryReport, TripRowsReport, TripsReport, TrucksReport } from "../src/reports.js";
import { Books, dayPlus, type Line, type Period } from "./helpers/books.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import { readXlsx } from "./helpers/xlsx.js";

/**
 * The five reports against books kept by hand (helpers/books.ts): every operation of a history is posted through the
 * HTTP API and written down by the test's own bookkeeping, with its own arithmetic, and each report must say what
 * those books say, to the cent, for every period asked. Nothing here reads the journal of the server.
 *
 * The history uses everything the product has: opening balances (the desk, wallets, old debts, a prepayment), four
 * trucks and three drivers, a trip that runs over the end of a month, loads in three currencies, advances issued,
 * confirmed days later at another rate, cancelled and left waiting, expenses of the drivers (fuel in two currencies,
 * a category that gets a subcategory after it was spent on), their exchanges with and without a difference and with
 * no trip, expenses of the desk on a trip, on a truck and on the company, payments in the currency of the debt and in
 * another, in part, allocated by hand, dated back before a revaluation, salaries accrued, paid in another currency
 * and offset, corrections and cancellations of each kind in an open month and after it was closed, a month closed by
 * itself after its days of grace and one closed by hand, and a closed day revalued again at a corrected rate.
 */
describe("the reports against books kept by hand", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;

  beforeAll(async () => {
    app = await startTestApp({ monthCloseGraceDays: 5 });
    kit = monthEndKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const FIRST_RATE_DAY = "2026-08-20";
  const LAST_DAY = "2026-12-05";
  /** About a dollar, in whole units of a currency. */
  const SCALE: Record<string, number> = { USD: 1, UZS: 12500, RUB: 95 };

  for (const seed of [16, 2026]) {
    it(`say what the books say through three months of everything a fleet does (seed ${seed})`, { timeout: 240_000 }, async () => {
      const next = random(seed);
      const between = (from: number, to: number): number => from + Math.floor(next() * (to - from + 1));
      /** Between `from` and `to` dollars' worth in the minor units of a currency, with odd cents. */
      const some = (cur: string, from: number, to: number): bigint => BigInt(between(from, to) * SCALE[cur]! * 100 + between(0, 99));

      const books = new Books();
      const rateRows: Array<[string, string, string]> = [];
      for (let day = FIRST_RATE_DAY, index = 0; day <= LAST_DAY; day = dayPlus(day, 1), index += 1) {
        const uzs = String(12300 + ((index * 37 + seed) % 400)) + (index % 3 === 0 ? ".5" : "");
        const rub = (90 + ((index * 13 + seed) % 70) / 10).toFixed(2);
        rateRows.push(["UZS", day, uzs], ["RUB", day, rub]);
        books.setRate("UZS", day, uzs);
        books.setRate("RUB", day, rub);
      }

      let today = "2026-09-01";
      const at = (day: string): void => {
        today = day;
        books.today = day;
        kit.at(day);
      };
      at(today);

      const company: Company = await kit.newCompany(`Books ${seed}`, rateRows);
      const { ok } = kit;
      const one = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
      const truck = (plate: string) => one("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [company.id, plate]);
      const trucks = { one: await truck(`${seed} AAA 1`), two: await truck(`${seed} BBB 2`), yard: await truck(`${seed} CCC 3`), old: await truck(`${seed} DDD 4`) };
      type OnRoad = Driver & { trip: { id: number; truck: number } | null };
      const drivers: Record<"a" | "b" | "c", OnRoad> = {
        a: { ...(await kit.newDriver(company, `Алишер ${seed}`)), trip: null },
        b: { ...(await kit.newDriver(company, `Бахтиёр ${seed}`)), trip: null },
        c: { ...(await kit.newDriver(company, `Собир ${seed}`)), trip: null },
      };
      const clients = { agro: await kit.newClient(company, `Agro ${seed}`), silk: await kit.newClient(company, `Silk ${seed}`), nur: await kit.newClient(company, `Nur ${seed}`), gone: await kit.newClient(company, `Gone ${seed}`) };
      const cities = [
        await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [company.id]),
        await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [company.id]),
      ];
      const incomeType = await kit.incomeType(company);

      type Rule = { id: number; trip: boolean; truck: boolean; company: boolean };
      const category: Record<string, Rule> = {};
      const readCategories = async (): Promise<void> => {
        const rows = await app.query<{ id: number; parent_id: number | null; name_ru: string; system_code: string | null; scope_trip: boolean; scope_truck: boolean; scope_company: boolean }>(
          "SELECT id::int AS id, parent_id::int AS parent_id, name_ru, system_code, scope_trip, scope_truck, scope_company FROM expense_categories WHERE company_id = $1",
          [company.id],
        );
        for (const row of rows) {
          category[row.name_ru] = { id: row.id, trip: row.scope_trip, truck: row.scope_truck, company: row.scope_company };
          books.parentOf.set(row.id, row.parent_id);
          if (row.system_code === "salary") books.salaryCategory = row.id;
        }
      };
      const newCategory = async (nameRu: string, nameUz: string, parentId?: number): Promise<void> => {
        await ok(await postJson(app, "/api/expense-categories", { nameRu, nameUz, allowDriver: true, allowOwner: true, scopeTrip: true, scopeTruck: false, scopeCompany: false, ...(parentId === undefined ? {} : { parentId }) }, company.admin), 201);
        await readCategories();
      };
      await newCategory("Мойка", "Yuvish");

      // -----------------------------------------------------------------------------------------------------------
      // The operations: each is asked of the server and written into the books.

      const str = (value: bigint): string => value.toString();

      const openCash = async (cur: string, amt: bigint): Promise<void> => {
        const body = await kit.openCash(company, today, cur, str(amt));
        books.post(body.id, "opening_balance", today, [{ account: "cash", cur, amt }, { account: "owner_equity", cur, amt: -amt }]);
      };
      const openWallet = async (driver: OnRoad, cur: string, amt: bigint): Promise<void> => {
        const body = await kit.openWallet(company, driver.id, { docDate: today, currency: cur, amountMinor: str(amt) });
        books.post(body.id, "opening_balance", today, [{ account: "driver_wallet", cur, amt, driver: driver.id }, { account: "owner_equity", cur, amt: -amt }]);
      };
      const openDebt = async (client: number, loadDate: string, cur: string, amt: bigint): Promise<string> => {
        const body = await kit.openDebt(company, client, { docDate: today, loadDate, currency: cur, amountMinor: str(amt) });
        books.post(body.documentId, "opening_balance", today, [{ account: "client_receivable", cur, amt, client }, { account: "owner_equity", cur, amt: -amt }]);
        books.loads.set(body.id, { id: body.id, client, cur, amt, loadDate, live: true });
        books.allocate(client, cur);
        return body.id;
      };
      const ownerMoves = async (what: "contributions" | "withdrawals", cur: string, amt: bigint, day = today): Promise<void> => {
        const body = await kit.cashMove(company, what, { docDate: day, currency: cur, amountMinor: str(amt) });
        const sign = what === "contributions" ? 1n : -1n;
        books.post(body.id as string, what === "contributions" ? "owner_contribution" : "owner_withdrawal", day, [{ account: "cash", cur, amt: sign * amt }, { account: "owner_equity", cur, amt: -sign * amt }]);
      };

      type Trip = { id: number; truck: number; driver: OnRoad; salary: bigint; salaryDoc: string | null };
      const startTrip = async (driver: OnRoad, truckId: number, salary: bigint): Promise<Trip> => {
        const created = await ok<{ trip: { id: number } }>(await postJson(app, "/api/trips", { truckId, driverId: driver.id, salaryMinor: str(salary), odometerStartKm: 1000 }, company.owner), 201);
        await ok(await postJson(app, `/api/trips/${created.trip.id}/start`, {}, company.owner));
        driver.trip = { id: created.trip.id, truck: truckId };
        return { id: created.trip.id, truck: truckId, driver, salary, salaryDoc: null };
      };
      const confirmTrip = async (trip: Trip): Promise<void> => {
        await ok(await kit.closeFor(company.owner, trip.id));
        trip.driver.trip = null;
        const body = kit.confirmBody();
        await ok(await kit.confirmTripAs(company.owner, trip.id, body));
        books.post(body.salaryDocumentId, "salary_accrual", today, [
          { account: "expense", cur: "USD", amt: trip.salary, category: books.salaryCategory, trip: trip.id, truck: trip.truck },
          { account: "driver_payable", cur: "USD", amt: -trip.salary, driver: trip.driver.id },
        ]);
        trip.salaryDoc = body.salaryDocumentId;
        books.revalueWallet(body.revaluationDocumentId, trip.driver.id, today);
      };
      const correctSalary = async (trip: Trip, salary: bigint): Promise<void> => {
        const documentId = uuid();
        await ok(await kit.putSalary(company.admin, trip.id, str(salary), documentId));
        books.replace(trip.salaryDoc!, documentId, books.docs.get(trip.salaryDoc!)!.date, [
          { account: "expense", cur: "USD", amt: salary, category: books.salaryCategory, trip: trip.id, truck: trip.truck },
          { account: "driver_payable", cur: "USD", amt: -salary, driver: trip.driver.id },
        ]);
        [trip.salary, trip.salaryDoc] = [salary, documentId];
      };
      const paySalary = async (driver: OnRoad, how: "payout" | "offset", cur: string, amt: bigint, day = today): Promise<void> => {
        const paid = how === "payout" ? await kit.payout(company, driver.id, { docDate: day, currency: cur, amountMinor: str(amt) }) : await kit.offset(company, driver.id, { docDate: day, currency: cur, amountMinor: str(amt) });
        books.post(paid.documentId, how === "payout" ? "salary_payout" : "salary_offset", day, [
          { account: "driver_payable", cur: "USD", balancing: true, driver: driver.id },
          how === "payout" ? { account: "cash", cur, amt: -amt } : { account: "driver_wallet", cur, amt: -amt, driver: driver.id },
        ]);
      };

      type LoadForm = { id: string; doc: string; trip: Trip; client: number; day: string; cur: string; amt: bigint };
      const loadLines = (load: Pick<LoadForm, "trip" | "client" | "cur" | "amt">): Line[] => [
        { account: "client_receivable", cur: load.cur, amt: load.amt, client: load.client },
        { account: "income", cur: load.cur, amt: -load.amt, trip: load.trip.id, truck: load.trip.truck },
      ];
      const addLoad = async (trip: Trip, client: number, cur: string, amt: bigint, day = today): Promise<LoadForm> => {
        const body = { id: uuid(), documentId: uuid(), clientId: client, fromCityId: cities[0]!, toCityId: cities[1]!, loadDate: day, currency: cur, amountMinor: str(amt) };
        await ok(await postJson(app, `/api/trips/${trip.id}/loads`, body, company.owner), 201);
        const load: LoadForm = { id: body.id, doc: body.documentId, trip, client, day, cur, amt };
        books.post(load.doc, "load_accrual", day, loadLines(load));
        books.loads.set(load.id, { id: load.id, client, cur, amt, loadDate: day, live: true });
        books.allocate(client, cur);
        return load;
      };
      const correctLoad = async (load: LoadForm, cur: string, amt: bigint): Promise<void> => {
        const documentId = uuid();
        await ok(await putJson(app, `/api/loads/${load.id}`, { documentId, clientId: load.client, fromCityId: cities[0]!, toCityId: cities[1]!, loadDate: load.day, currency: cur, amountMinor: str(amt) }, company.admin));
        const [oldCur, held] = [load.cur, books.loads.get(load.id)!];
        if (cur !== oldCur || amt < books.paidOfLoad(load.id)) books.releaseLoad(load.id);
        // The day the correction asks for is the day of the document it corrects: the load keeps its own.
        books.replace(load.doc, documentId, books.docs.get(load.doc)!.date, loadLines({ ...load, cur, amt }));
        Object.assign(load, { doc: documentId, cur, amt });
        Object.assign(held, { cur, amt });
        books.allocate(load.client, cur);
        if (cur !== oldCur) books.allocate(load.client, oldCur);
      };
      const cancelLoad = async (load: LoadForm): Promise<void> => {
        await ok(await postJson(app, `/api/loads/${load.id}/cancel`, undefined, company.admin));
        books.reverse(load.doc);
        books.loads.get(load.id)!.live = false;
        books.allocate(load.client, load.cur);
      };

      type AdvanceForm = { id: string; doc: string; driver: OnRoad; cur: string; amt: bigint };
      const issue = async (driver: OnRoad, cur: string, amt: bigint, day = today): Promise<AdvanceForm> => {
        const body = kit.advanceBody(driver.id, { docDate: day, currency: cur, amountMinor: str(amt) });
        await ok(await kit.postAdvance(company.owner, body), 201);
        books.post(body.documentId, "advance_issue", day, [{ account: "advance_pending", cur, amt, driver: driver.id }, { account: "cash", cur, amt: -amt }]);
        return { id: body.id, doc: body.documentId, driver, cur, amt };
      };
      /** The money moves into the wallet at what it left the desk at, whatever the rate of the day of the confirmation. */
      const confirm = async (advance: AdvanceForm): Promise<void> => {
        const documentId = uuid();
        await ok(await kit.confirm(advance.driver.cookie, advance.id, documentId), 201);
        const issued = books.docs.get(advance.doc)!;
        const usd = issued.entries.find((entry) => entry.account === "advance_pending")!.usd;
        books.post(
          documentId,
          "advance_confirm",
          today,
          [
            { account: "driver_wallet", cur: advance.cur, amt: advance.amt, usd, driver: advance.driver.id },
            { account: "advance_pending", cur: advance.cur, amt: -advance.amt, usd: -usd, driver: advance.driver.id },
          ],
          issued.valueDate,
        );
      };
      /** An advance of a trip that is closed is the admin's to cancel. */
      const cancelAdvance = async (advance: AdvanceForm, cookie = company.owner): Promise<void> => {
        await ok(await kit.cancelAdvance(cookie, advance.id));
        books.reverse(advance.doc);
      };
      const giveBack = async (driver: OnRoad, cur: string, amt: bigint, day = today): Promise<void> => {
        const body = await kit.giveBack(company, driver.id, { docDate: day, currency: cur, amountMinor: str(amt) });
        books.post(body.documentId, "wallet_return", day, [{ account: "cash", cur, amt }, { account: "driver_wallet", cur, amt: -amt, driver: driver.id }]);
      };

      /** Where an expense of a driver lands: his trip, the truck of that trip, or the company, by the settings of its category. */
      const placeOf = (rule: Rule, trip: { id: number; truck: number } | null): { scope: string; trip?: number; truck?: number } => {
        if (rule.trip && trip) return { scope: "trip", trip: trip.id, truck: trip.truck };
        if (rule.truck && trip) return { scope: "truck", truck: trip.truck };
        if (rule.company) return { scope: "company" };
        throw new Error("an expense with nowhere to go");
      };
      type Spent = { id: string; doc: string; driver: OnRoad | null; day: string; categoryName: string; place: { scope: string; trip?: number; truck?: number }; cur: string; amt: bigint };
      const spentLines = (spent: Pick<Spent, "driver" | "categoryName" | "place" | "cur" | "amt">): Line[] => [
        { account: "expense", cur: spent.cur, amt: spent.amt, category: category[spent.categoryName]!.id, trip: spent.place.trip, truck: spent.place.truck, ...(spent.driver ? { driver: spent.driver.id } : {}) },
        spent.driver ? { account: "driver_wallet", cur: spent.cur, amt: -spent.amt, driver: spent.driver.id } : { account: "cash", cur: spent.cur, amt: -spent.amt },
      ];
      const clean = (lines: Line[]): Line[] => lines.map((line) => Object.fromEntries(Object.entries(line).filter(([, value]) => value !== undefined)) as Line);
      const spend = async (driver: OnRoad, categoryName: string, cur: string, amt: bigint, day = today): Promise<Spent> => {
        const fuel = categoryName === "Дизель" ? { litersMilli: String(between(40, 400) * 1000), odometerKm: between(1100, 1900) } : {};
        const body = kit.expenseBody(category[categoryName]!.id, { docDate: day, currency: cur, amountMinor: str(amt), ...fuel });
        await ok(await kit.postExpense(driver.cookie, body), 201);
        const spent: Spent = { id: body.id, doc: body.documentId, driver, day, categoryName, place: placeOf(category[categoryName]!, driver.trip), cur, amt };
        books.post(spent.doc, "driver_expense", day, clean(spentLines(spent)));
        return spent;
      };
      const deskSpend = async (categoryName: string, where: { trip?: Trip; truck?: number }, cur: string, amt: bigint, day = today): Promise<Spent> => {
        const place = where.trip ? { scope: "trip", trip: where.trip.id, truck: where.trip.truck } : where.truck !== undefined ? { scope: "truck", truck: where.truck } : { scope: "company" };
        const body = { id: uuid(), expenseId: uuid(), docDate: day, currency: cur, amountMinor: str(amt), categoryId: category[categoryName]!.id, scope: place.scope, ...(where.trip ? { tripId: where.trip.id } : {}), ...(where.truck !== undefined && !where.trip ? { truckId: where.truck } : {}) };
        await ok(await postJson(app, "/api/cash/expenses", body, company.owner), 201);
        const spent: Spent = { id: body.expenseId, doc: body.id, driver: null, day, categoryName, place, cur, amt };
        books.post(spent.doc, "cash_expense", day, clean(spentLines(spent)));
        return spent;
      };
      /** The admin corrects an expense: its category (a driver's then lands where the new category puts it), its truck, its money. */
      const correctSpent = async (spent: Spent, changes: { categoryName?: string; truck?: number; cur?: string; amt?: bigint }): Promise<void> => {
        const categoryName = changes.categoryName ?? spent.categoryName;
        let place = spent.place;
        if (spent.driver && categoryName !== spent.categoryName) {
          const road = spent.place.trip !== undefined ? { id: spent.place.trip, truck: spent.place.truck! } : spent.driver.trip;
          place = placeOf(category[categoryName]!, road);
        }
        if (changes.truck !== undefined) place = { scope: "truck", truck: changes.truck };
        const [cur, amt] = [changes.cur ?? spent.cur, changes.amt ?? spent.amt];
        const id = uuid();
        const body = { id, docDate: spent.day, categoryId: category[categoryName]!.id, scope: place.scope, tripId: place.trip ?? null, truckId: place.scope === "truck" ? place.truck! : null, loadId: null, currency: cur, amountMinor: str(amt) };
        await ok(await putJson(app, `/api/cash/expenses/${spent.id}`, body, company.admin));
        books.replace(spent.doc, id, spent.day, clean(spentLines({ ...spent, categoryName, place, cur, amt })));
        Object.assign(spent, { doc: id, categoryName, place, cur, amt });
      };
      const cancelSpent = async (spent: Spent): Promise<void> => {
        await ok(await postJson(app, `/api/cash/documents/${spent.doc}/cancel`, undefined, company.admin));
        books.reverse(spent.doc);
      };

      type Exchanged = { id: string; doc: string; driver: OnRoad; day: string; trip: { id: number; truck: number } | null; body: ReturnType<typeof kit.exchangeBody> };
      const exchangeLines = (exchanged: Pick<Exchanged, "driver" | "trip">, from: string, fromAmt: bigint, to: string, toAmt: bigint): Line[] =>
        clean([
          { account: "driver_wallet", cur: to, amt: toAmt, driver: exchanged.driver.id },
          { account: "driver_wallet", cur: from, amt: -fromAmt, driver: exchanged.driver.id },
          { account: "fx_difference", cur: "USD", balancing: true, trip: exchanged.trip?.id, truck: exchanged.trip?.truck },
        ]);
      const exchange = async (driver: OnRoad, from: string, fromAmt: bigint, to: string, toAmt: bigint, day = today): Promise<Exchanged> => {
        const body = kit.exchangeBody({ docDate: day, fromCurrency: from, fromAmountMinor: str(fromAmt), toCurrency: to, toAmountMinor: str(toAmt) });
        await ok(await kit.postExchange(driver.cookie, body), 201);
        const exchanged: Exchanged = { id: body.id, doc: body.documentId, driver, day, trip: driver.trip, body };
        books.post(exchanged.doc, "exchange", day, exchangeLines(exchanged, from, fromAmt, to, toAmt));
        return exchanged;
      };
      const correctExchange = async (exchanged: Exchanged, toAmt: bigint): Promise<void> => {
        const edit = { ...kit.exchangeEdit(exchanged.body, { toAmountMinor: str(toAmt) }), currentDocumentId: exchanged.doc };
        await ok(await putJson(app, `/api/exchanges/${exchanged.id}`, edit, company.admin));
        books.replace(exchanged.doc, edit.documentId, exchanged.day, exchangeLines(exchanged, exchanged.body.fromCurrency, BigInt(exchanged.body.fromAmountMinor), exchanged.body.toCurrency, toAmt));
        exchanged.doc = edit.documentId;
        exchanged.body = { ...exchanged.body, toAmountMinor: str(toAmt) };
      };
      const cancelExchange = async (exchanged: Exchanged): Promise<void> => {
        await ok(await postJson(app, `/api/exchanges/${exchanged.id}/cancel`, undefined, company.admin));
        books.reverse(exchanged.doc);
      };

      type Paid = { id: string; doc: string; client: number; day: string; received: [string, bigint]; settled: [string, bigint] };
      const paymentLines = (paid: Pick<Paid, "client" | "received" | "settled">): Line[] => [
        { account: "cash", cur: paid.received[0], amt: paid.received[1] },
        { account: "client_receivable", cur: paid.settled[0], amt: -paid.settled[1], client: paid.client },
        ...(paid.received[0] === paid.settled[0] ? [] : [{ account: "fx_difference", cur: "USD", balancing: true } as Line]),
      ];
      const paymentBody = (paid: Pick<Paid, "client" | "day" | "received" | "settled">) => ({
        clientId: paid.client,
        incomeTypeId: incomeType,
        docDate: paid.day,
        receivedCurrency: paid.received[0],
        receivedAmountMinor: str(paid.received[1]),
        ...(paid.received[0] === paid.settled[0] ? {} : { settledCurrency: paid.settled[0], settledAmountMinor: str(paid.settled[1]) }),
      });
      const pay = async (client: number, received: [string, bigint], settled: [string, bigint] = received, day = today): Promise<Paid> => {
        const paid: Paid = { id: uuid(), doc: uuid(), client, day, received, settled };
        await ok(await postJson(app, "/api/payments", { id: paid.id, documentId: paid.doc, ...paymentBody(paid) }, company.owner), 201);
        // The debt is first brought to the rate of the day of the payment; then the payment; then, when it is dated
        // before a revaluation of this debt, that revaluation once more.
        books.revalueDebt(`before ${paid.doc}`, client, settled[0], day);
        books.post(paid.doc, "client_payment", day, paymentLines(paid));
        books.payments.set(paid.id, { id: paid.id, client, cur: settled[0], amt: settled[1], doc: paid.doc, live: true });
        books.revalueDebtAfter(`after ${paid.doc}`, client, settled[0], day);
        books.allocate(client, settled[0]);
        return paid;
      };
      /** A correction of the amounts of a payment (its client, its currencies and its day stay). */
      const correctPayment = async (paid: Paid, received: bigint, settled: bigint): Promise<void> => {
        const documentId = uuid();
        const changed = { ...paid, received: [paid.received[0], received] as [string, bigint], settled: [paid.settled[0], settled] as [string, bigint] };
        await ok(await putJson(app, `/api/payments/${paid.id}`, { documentId, ...paymentBody(changed) }, company.admin));
        const held = books.payments.get(paid.id)!;
        if (settled < books.allocatedOfPayment(paid.id)) books.releasePayment(paid.id);
        const days = books.correctionDays(paid.doc, paid.day);
        const own = days.valueDate === days.date;
        books.reverse(paid.doc);
        if (own) books.revalueDebt(`before ${documentId}`, paid.client, paid.settled[0], days.date);
        books.post(documentId, "client_payment", days.date, paymentLines(changed), days.valueDate);
        if (own) books.revalueDebtAfter(`after ${documentId}`, paid.client, paid.settled[0], days.date);
        Object.assign(paid, { doc: documentId, received: changed.received, settled: changed.settled });
        Object.assign(held, { doc: documentId, amt: settled });
        books.allocate(paid.client, paid.settled[0]);
      };
      const cancelPayment = async (paid: Paid): Promise<void> => {
        await ok(await postJson(app, `/api/payments/${paid.id}/cancel`, undefined, company.admin));
        books.reverse(paid.doc);
        books.payments.get(paid.id)!.live = false;
        books.allocate(paid.client, paid.settled[0]);
      };
      const allocateByHand = async (paid: Paid, pairs: Array<{ load: string; amt: bigint }>): Promise<void> => {
        await ok(await putJson(app, `/api/payments/${paid.id}/allocations`, { allocations: pairs.map((pair) => ({ loadId: pair.load, amountMinor: str(pair.amt) })) }, company.owner));
        books.allocateByHand(paid.id, pairs);
      };

      // -----------------------------------------------------------------------------------------------------------
      // The reports against the books

      const read = async <Report>(path: string, cookie = company.owner): Promise<Report> => ok<Report>(await get(app, path, cookie));
      const query = (period: Period): string => `from=${period.from}&to=${period.to}`;
      const text = (figures: Record<string, bigint>): Record<string, string> => Object.fromEntries(Object.entries(figures).map(([key, value]) => [key, value.toString()]));
      const total = (values: Array<string | bigint>): bigint => values.reduce<bigint>((sum, value) => sum + BigInt(value), 0n);
      const allTrips = new Map<number, Trip>();
      const plates = new Map<number, string>();

      const checkPeriod = async (period: Period): Promise<{ trucks: TrucksReport; trips: TripsReport; expenses: ExpensesReport }> => {
        const what = `${today}: ${period.from} to ${period.to}`;

        // The trucks, and the block of the company.
        const expected = books.trucks(period);
        const trucksReport = await read<TrucksReport>(`/api/reports/trucks?${query(period)}`);
        const rows = new Map(trucksReport.trucks.map((row) => [row.truck.id, row]));
        for (const [id, figures] of expected.trucks) {
          const row = rows.get(id);
          const quiet = Object.values(figures).every((value) => value === 0n);
          if (row === undefined) {
            expect(quiet, `${what}: truck ${id} has figures and no row`).toBe(true);
            continue;
          }
          expect(
            { incomeUsdMinor: row.incomeUsdMinor, tripExpensesUsdMinor: row.tripExpensesUsdMinor, salaryUsdMinor: row.salaryUsdMinor, fxUsdMinor: row.fxUsdMinor, truckExpensesUsdMinor: row.truckExpensesUsdMinor, profitUsdMinor: row.profitUsdMinor },
            `${what}: truck ${row.truck.plate}`,
          ).toEqual(text({ incomeUsdMinor: figures.income, tripExpensesUsdMinor: figures.tripExpenses, salaryUsdMinor: figures.salary, fxUsdMinor: figures.fx, truckExpensesUsdMinor: figures.outside, profitUsdMinor: figures.profit }));
        }
        for (const row of trucksReport.trucks) if (!expected.trucks.has(row.truck.id)) expect(row.profitUsdMinor, `${what}: a truck the books do not know has figures`).toBe("0");
        expect(trucksReport.company, `${what}: the block of the company`).toEqual(text({ expensesUsdMinor: expected.companyExpenses, fxUsdMinor: expected.companyFx }));
        expect(trucksReport.profitUsdMinor, `${what}: the profit of the company`).toBe(expected.profit.toString());
        expect(total(trucksReport.trucks.map((row) => row.profitUsdMinor)), `${what}: the total of the trucks`).toBe(BigInt(trucksReport.totals.profitUsdMinor));
        // The identity of the period: what the journal earned less what it spent and lost on exchange.
        const profit = books.profit(period);
        expect(BigInt(trucksReport.profitUsdMinor), `${what}: the identity of the profit`).toBe(profit.profit);

        // The trips.
        const expectedTrips = books.trips(period);
        const tripsReport = await read<TripsReport>(`/api/reports/trips?${query(period)}`);
        expect(tripsReport.trips.map((row) => row.trip.id).sort((a, b) => a - b), `${what}: which trips`).toEqual([...expectedTrips.keys()].sort((a, b) => a - b));
        for (const row of tripsReport.trips) {
          const figures = expectedTrips.get(row.trip.id)!;
          expect({ incomeUsdMinor: row.incomeUsdMinor, expensesUsdMinor: row.expensesUsdMinor, salaryUsdMinor: row.salaryUsdMinor, fxUsdMinor: row.fxUsdMinor, profitUsdMinor: row.profitUsdMinor }, `${what}: trip ${row.trip.number}`).toEqual(
            text({ incomeUsdMinor: figures.income, expensesUsdMinor: figures.expenses, salaryUsdMinor: figures.salary, fxUsdMinor: figures.fx, profitUsdMinor: figures.profit }),
          );
          const known = allTrips.get(row.trip.id)!;
          expect([row.truck.id, row.driver.id], `${what}: the truck and the driver of trip ${row.trip.number}`).toEqual([known.truck, known.driver.id]);
          // Opened down to its lines: the documents the books hold on it in the period, and they sum to its figures.
          const opened = await read<TripRowsReport>(`/api/reports/trips/${row.trip.id}?${query(period)}`);
          const lines = opened.rows.map((line) => `${line.date} ${line.kind} ${line.incomeUsdMinor} ${line.expenseUsdMinor} ${line.currency} ${line.amountMinor}${line.correctionOf === null ? "" : ` of ${line.correctionOf}`}`).sort();
          expect(lines, `${what}: the lines of trip ${row.trip.number}`).toEqual(books.tripLines(row.trip.id, period));
          expect(total(opened.rows.map((line) => line.incomeUsdMinor)) - total(opened.rows.map((line) => line.expenseUsdMinor)), `${what}: the lines of trip ${row.trip.number} sum to its profit`).toBe(figures.profit);
        }
        expect(tripsReport.totals.profitUsdMinor, `${what}: the total of the trips`).toBe(total([...expectedTrips.values()].map((figures) => figures.profit)).toString());
        // A truck is its trips and what was spent on it outside them.
        for (const row of trucksReport.trucks) {
          const ofTrips = tripsReport.trips.filter((trip) => trip.truck.id === row.truck.id);
          expect(total(ofTrips.map((trip) => trip.profitUsdMinor)) - BigInt(row.truckExpensesUsdMinor), `${what}: truck ${row.truck.plate} is its trips less what was spent outside them`).toBe(BigInt(row.profitUsdMinor));
        }

        // The expenses: all, of each truck, of each driver, of a truck and a driver together.
        const filters: Array<{ truck?: number; driver?: number }> = [{}, ...Object.values(trucks).map((id) => ({ truck: id })), ...Object.values(drivers).map((driver) => ({ driver: driver.id })), { truck: trucks.one, driver: drivers.a.id }, { truck: trucks.two, driver: drivers.a.id }];
        let all: ExpensesReport | undefined;
        for (const filter of filters) {
          const narrowed = books.expenses(period, filter);
          const report = await read<ExpensesReport>(`/api/reports/expenses?${query(period)}${filter.truck === undefined ? "" : `&truckId=${filter.truck}`}${filter.driver === undefined ? "" : `&driverId=${filter.driver}`}`);
          all ??= report;
          const label = `${what}: the expenses ${JSON.stringify(filter)}`;
          expect(report.totals.usdMinor, `${label}: the total`).toBe(narrowed.total.toString());
          // By category, as the books have them: a subcategory under its category, what was spent on a category that
          // has subcategories as the line without one.
          const seen = new Map<number, Map<string, [bigint, bigint]>>();
          const put = (id: number, amounts: Array<{ currency: string; amountMinor: string; usdMinor: string }>): void => {
            seen.set(id, new Map(amounts.map((amount) => [amount.currency, [BigInt(amount.amountMinor), BigInt(amount.usdMinor)]])));
          };
          const parents = new Set([...books.parentOf.values()].filter((id): id is number => id !== null));
          for (const group of report.categories) {
            expect(books.parentOf.get(group.category.id), `${label}: ${group.category.nameRu} is a category of the first level`).toBe(null);
            if (group.subcategories.length === 0) {
              expect(parents.has(group.category.id), `${label}: ${group.category.nameRu} has subcategories in the books`).toBe(false);
              put(group.category.id, group.amounts);
            }
            for (const sub of group.subcategories) {
              if (sub.category !== null) expect(books.parentOf.get(sub.category.id), `${label}: ${sub.category.nameRu} is under ${group.category.nameRu}`).toBe(group.category.id);
              put(sub.category?.id ?? group.category.id, sub.amounts);
            }
            expect(total(group.subcategories.length === 0 ? [group.usdMinor] : group.subcategories.map((sub) => sub.usdMinor)), `${label}: ${group.category.nameRu} is its lines`).toBe(BigInt(group.usdMinor));
          }
          expect(seen, label).toEqual(narrowed.byCategory);
          if (filter.truck !== undefined && filter.driver === undefined) {
            const row = trucksReport.trucks.find((item) => item.truck.id === filter.truck);
            if (row) expect(total([row.tripExpensesUsdMinor, row.salaryUsdMinor, row.truckExpensesUsdMinor]), `${label}: what the report of the trucks says of it`).toBe(narrowed.total);
          }
        }
        // The total of the expenses is the turnover of the account of expenses over the period.
        expect(BigInt(all!.totals.usdMinor), `${what}: the turnover of expenses`).toBe(profit.truckExpenses + profit.companyExpenses);
        return { trucks: trucksReport, trips: tripsReport, expenses: all! };
      };

      const checkToday = async (): Promise<void> => {
        const what = `${today}: `;
        // The debts.
        const expected = books.debts();
        const debts = await read<DebtsReport>("/api/reports/debts");
        expect(debts.today).toBe(today);
        const seen = new Map<string, unknown>();
        for (const client of debts.clients) {
          for (const row of client.rows) {
            seen.set(`${client.client.id}:${row.currency}`, {
              client: client.client.id,
              cur: row.currency,
              accrued: BigInt(row.accruedMinor),
              paid: BigInt(row.paidMinor),
              balance: BigInt(row.balanceMinor),
              usd: BigInt(row.usdMinor),
              unpaid: BigInt(row.unpaidMinor),
              prepaid: BigInt(row.prepaidMinor),
              unpaidLoads: row.unpaidLoads,
              oldest: row.oldestUnpaidDate,
              oldestDays: row.oldestDays,
              ages: [BigInt(row.aging.upTo30Minor), BigInt(row.aging.upTo60Minor), BigInt(row.aging.upTo90Minor), BigInt(row.aging.olderMinor)],
              overdue: BigInt(row.overdueMinor),
            });
            expect(BigInt(row.accruedMinor) - BigInt(row.paidMinor), `${what}accrued less paid of ${client.client.name} in ${row.currency}`).toBe(BigInt(row.balanceMinor));
            expect(BigInt(row.unpaidMinor) - BigInt(row.prepaidMinor), `${what}unpaid less paid ahead of ${client.client.name} in ${row.currency}`).toBe(BigInt(row.balanceMinor));
            expect(BigInt(row.accruedUsdMinor) - BigInt(row.paidUsdMinor) + BigInt(row.revaluationUsdMinor), `${what}the dollars of ${client.client.name} in ${row.currency}`).toBe(BigInt(row.usdMinor));
            expect(row.overdue, `${what}overdue: ${client.client.name} in ${row.currency}`).toBe(row.oldestDays !== null && row.oldestDays > books.dueDays);
          }
          expect(client.usdMinor, `${what}the total of ${client.client.name}`).toBe(total(client.rows.map((row) => row.usdMinor)).toString());
        }
        expect(seen, `${what}the debts`).toEqual(new Map([...expected].map(([key, row]) => [key, row])));
        const receivable = books.sum((entry) => entry.account === "client_receivable");
        expect(debts.totals.usdMinor, `${what}the total of the debts is the account of the clients`).toBe(receivable.toString());
        expect(BigInt(debts.totals.owedUsdMinor) - BigInt(debts.totals.prepaidUsdMinor)).toBe(receivable);

        // The summary.
        const summary = await read<SummaryReport>("/api/reports/summary");
        expect(summary.today).toBe(today);
        expect(summary.period.closedThrough, `${what}closed through`).toBe(books.closedThrough);
        const asMap = (rows: Array<{ id: number | ""; balances: Array<{ currency: string; amountMinor: string; usdMinor: string }> }>): Map<string, [bigint, bigint]> =>
          new Map(rows.flatMap((row) => row.balances.map((balance) => [`${row.id}:${balance.currency}`, [BigInt(balance.amountMinor), BigInt(balance.usdMinor)]] as [string, [bigint, bigint]])));
        expect(asMap([{ id: "", balances: summary.cash.balances }]), `${what}the desk`).toEqual(books.balances("cash"));
        expect(asMap(summary.drivers.rows.map((row) => ({ id: row.driver.id, balances: row.balances }))), `${what}the wallets`).toEqual(books.balances("driver_wallet"));
        expect(asMap(summary.drivers.rows.map((row) => ({ id: row.driver.id, balances: row.pending }))), `${what}the advances on the way`).toEqual(books.balances("advance_pending"));
        expect(asMap(summary.debts.rows.map((row) => ({ id: row.client.id, balances: row.balances }))), `${what}the debts of the summary`).toEqual(books.balances("client_receivable"));
        const account = (name: Parameters<Books["sum"]>[0] extends (entry: infer E) => boolean ? (E extends { account: infer A } ? A : never) : never): bigint => books.sum((entry) => entry.account === name);
        expect(summary.cash.usdMinor).toBe(account("cash").toString());
        expect(summary.drivers.usdMinor).toBe(account("driver_wallet").toString());
        expect(summary.drivers.pendingUsdMinor).toBe(account("advance_pending").toString());
        expect(summary.debts.usdMinor).toBe(receivable.toString());
        expect(summary.totalUsdMinor, `${what}the total`).toBe((account("cash") + account("driver_wallet") + account("advance_pending") + receivable).toString());
        // What the company holds is what the owner put in, what it earned since the books began, and the salaries it owes.
        const earned = books.profit({ from: "0000-01-01", to: "9999-12-31" }).profit;
        expect(BigInt(summary.totalUsdMinor), `${what}the total against capital, profit and salaries owed`).toBe(-account("owner_equity") + earned - account("driver_payable"));
        const month: Period = { from: `${today.slice(0, 8)}01`, to: dayPlus(`${dayPlus(`${today.slice(0, 8)}28`, 4).slice(0, 8)}01`, -1) };
        const previous: Period = { from: `${dayPlus(month.from, -1).slice(0, 8)}01`, to: dayPlus(month.from, -1) };
        for (const [name, period] of [["month", month], ["previous", previous]] as const) {
          const figures = books.profit(period);
          expect(summary.profit[name], `${what}the profit of ${period.from}`).toEqual({
            ...period,
            ...text({ incomeUsdMinor: figures.income, truckExpensesUsdMinor: figures.truckExpenses, companyExpensesUsdMinor: figures.companyExpenses, tripFxUsdMinor: figures.tripFx, companyFxUsdMinor: figures.companyFx, profitUsdMinor: figures.profit }),
          });
        }
      };

      const MONTHS: Period[] = [
        { from: "2026-09-01", to: "2026-09-30" },
        { from: "2026-10-01", to: "2026-10-31" },
        { from: "2026-11-01", to: "2026-11-30" },
      ];
      const checkAll = async (): Promise<void> => {
        await checkToday();
        const months = [];
        for (const month of MONTHS) months.push(await checkPeriod(month));
        const year = await checkPeriod({ from: "2026-01-01", to: "2026-12-31" });
        await checkPeriod({ from: today, to: today });
        await checkPeriod({ from: "2026-09-15", to: "2026-10-14" });
        await checkPeriod({ from: "2025-01-01", to: "2025-12-31" });
        // A year is its months: nothing is counted twice, nothing is dropped, in every report.
        expect(total(months.map((month) => month.trucks.profitUsdMinor)), "the year is its months: the trucks").toBe(BigInt(year.trucks.profitUsdMinor));
        expect(total(months.map((month) => month.trips.totals.profitUsdMinor)), "the year is its months: the trips").toBe(BigInt(year.trips.totals.profitUsdMinor));
        expect(total(months.map((month) => month.expenses.totals.usdMinor)), "the year is its months: the expenses").toBe(BigInt(year.expenses.totals.usdMinor));
        for (const trip of year.trips.trips) {
          const parts = months.flatMap((month) => month.trips.trips.filter((row) => row.trip.id === trip.trip.id));
          for (const field of ["incomeUsdMinor", "expensesUsdMinor", "salaryUsdMinor", "fxUsdMinor", "profitUsdMinor"] as const) expect(total(parts.map((part) => part[field])), `trip ${trip.trip.number} over the year is its months: ${field}`).toBe(BigInt(trip[field]));
        }
      };

      // -----------------------------------------------------------------------------------------------------------
      // The history

      // The 1st of September: the books begin.
      for (const [id, plate] of [[trucks.one, "AAA 1"], [trucks.two, "BBB 2"], [trucks.yard, "CCC 3"], [trucks.old, "DDD 4"]] as const) plates.set(id, plate);
      await checkAll();
      await openCash("USD", some("USD", 40_000, 60_000));
      await openCash("UZS", some("UZS", 20_000, 30_000));
      await openCash("RUB", some("RUB", 10_000, 20_000));
      await openWallet(drivers.a, "USD", some("USD", 100, 300));
      await openWallet(drivers.b, "UZS", some("UZS", 100, 300));
      const oldDebt = await openDebt(clients.agro, "2026-05-20", "USD", some("USD", 1000, 2000));
      await openDebt(clients.silk, "2026-07-25", "UZS", some("UZS", 1000, 2000));
      await openDebt(clients.silk, "2026-08-25", "UZS", some("UZS", 500, 900));
      // Nur has paid ahead, in roubles: a payment with no load to close.
      const ahead = await pay(clients.nur, ["RUB", some("RUB", 800, 1200)]);
      await checkAll();

      at("2026-09-02");
      const first = await startTrip(drivers.a, trucks.one, 30_000n);
      const old = await startTrip(drivers.c, trucks.old, 15_000n);
      for (const trip of [first, old]) allTrips.set(trip.id, trip);
      const usdAdvance = await issue(drivers.a, "USD", some("USD", 400, 600));
      await confirm(usdAdvance);
      const uzsAdvance = await issue(drivers.a, "UZS", some("UZS", 500, 800));
      const wash = await spend(drivers.a, "Мойка", "USD", some("USD", 10, 30));
      const loadUsd = await addLoad(first, clients.agro, "USD", some("USD", 2500, 4000));
      await addLoad(old, clients.gone, "USD", some("USD", 800, 900));
      await spend(drivers.c, "Питание", "USD", some("USD", 5, 15));

      at("2026-09-05");
      // Confirmed three days later, at another rate of the day: the wallet takes the advance at what the desk gave it at.
      await confirm(uzsAdvance);
      const loadUzs = await addLoad(first, clients.silk, "UZS", some("UZS", 1500, 2500));
      const loadRub = await addLoad(first, clients.nur, "RUB", some("RUB", 2000, 3000), "2026-09-04");
      await spend(drivers.a, "Дизель", "UZS", some("UZS", 100, 200));
      const food = await spend(drivers.a, "Питание", "USD", some("USD", 10, 40));
      await spend(drivers.a, "Штрафы", "USD", some("USD", 20, 50));
      const lossy = await exchange(drivers.a, "USD", 10_000n, "RUB", BigInt(between(8600, 9400)) * 100n);
      const fine = await deskSpend("Штрафы", { trip: first }, "UZS", some("UZS", 30, 60));
      const insurance = await deskSpend("Страховка", { truck: trucks.one }, "USD", some("USD", 200, 300));
      await deskSpend("Страховка", { truck: trucks.yard }, "RUB", some("RUB", 100, 200));
      await deskSpend("Связь и офис", {}, "UZS", some("UZS", 50, 90));
      await checkAll();

      at("2026-09-10");
      // The category gets a subcategory: what was spent on it stays on it, as the line without one.
      await newCategory("Мойка кабины", "Kabina yuvish", category["Мойка"]!.id);
      await spend(drivers.a, "Мойка кабины", "RUB", some("RUB", 5, 20));
      await spend(drivers.a, "Дизель", "RUB", some("RUB", 100, 200));
      // Roubles into sums: no dollar on either side, the difference is in dollars all the same.
      await exchange(drivers.a, "RUB", some("RUB", 20, 40), "UZS", some("UZS", 20, 40));
      // In part, in the currency of the debt: the oldest debt first.
      const partial = await pay(clients.silk, ["UZS", some("UZS", 600, 900)]);
      // Dollars for a debt in sums: the debt is revalued first, and the payment has an exchange difference.
      const cross = await pay(clients.silk, ["USD", some("USD", 300, 500)], ["UZS", some("UZS", 300, 520)]);
      const agroPaid = await pay(clients.agro, ["USD", some("USD", 500, 900)]);
      const pendingRub = await issue(drivers.a, "RUB", some("RUB", 50, 100));
      const cancelled = await issue(drivers.a, "USD", some("USD", 50, 100));
      await cancelAdvance(cancelled);
      await ownerMoves("contributions", "UZS", some("UZS", 1000, 2000));
      await ownerMoves("withdrawals", "USD", some("USD", 500, 900));
      await checkAll();

      at("2026-09-18");
      // The owner says which load the payment of Agro closed: the new one, not the old debt.
      await allocateByHand(agroPaid, [{ load: loadUsd.id, amt: agroPaid.settled[1] < loadUsd.amt ? agroPaid.settled[1] : loadUsd.amt }]);
      // Corrections of an open month: each is dated the day of what it corrects.
      await correctLoad(loadUsd, "USD", loadUsd.amt + some("USD", 100, 200));
      await correctLoad(loadRub, "RUB", loadRub.amt - some("RUB", 100, 200));
      await correctSpent(food, { categoryName: "Другое" });
      await correctSpent(insurance, { truck: trucks.yard });
      await correctSpent(fine, { cur: "USD", amt: some("USD", 30, 60) });
      await correctExchange(lossy, BigInt(lossy.body.toAmountMinor) + 12_345n);
      const more = partial.received[1] + some("UZS", 10, 50);
      await correctPayment(partial, more, more);
      const doomedLoad = await addLoad(first, clients.agro, "UZS", some("UZS", 300, 400));
      await cancelLoad(doomedLoad);
      const doomedSpent = await spend(drivers.a, "Питание", "UZS", some("UZS", 5, 9));
      await cancelSpent(doomedSpent);
      const doomedExchange = await exchange(drivers.a, "USD", 5_000n, "UZS", some("UZS", 45, 55));
      await cancelExchange(doomedExchange);
      const doomedPayment = await pay(clients.silk, ["UZS", some("UZS", 50, 90)]);
      await cancelPayment(doomedPayment);
      await checkAll();

      at("2026-09-22");
      // The second trip runs over the end of the month.
      const second = await startTrip(drivers.b, trucks.two, 25_000n);
      allTrips.set(second.id, second);
      const secondLoad = await addLoad(second, clients.agro, "USD", some("USD", 3000, 4000));
      await confirm(await issue(drivers.b, "RUB", some("RUB", 300, 500)));
      const secondFuel = await spend(drivers.b, "Дизель", "RUB", some("RUB", 100, 200));
      const secondFood = await spend(drivers.b, "Питание", "UZS", some("UZS", 10, 20));
      const secondExchange = await exchange(drivers.b, "UZS", some("UZS", 40, 60), "RUB", some("RUB", 38, 60));
      // The driver with no trip of his own any more: the old truck's trip is confirmed, and his exchange is the company's.
      await confirmTrip(old);
      await exchange(drivers.c, "USD", 1_000n, "UZS", BigInt(between(11_000, 13_000)) * 1_000n);

      at("2026-09-28");
      const septemberFine = await deskSpend("Штрафы", { trip: first }, "USD", some("USD", 10, 20));
      await confirmTrip(first);
      const third = await startTrip(drivers.a, trucks.one, 20_000n);
      allTrips.set(third.id, third);
      await paySalary(drivers.a, "payout", "UZS", some("UZS", 100, 150));
      await paySalary(drivers.a, "offset", "RUB", some("RUB", 20, 40));
      await giveBack(drivers.a, "UZS", some("UZS", 20, 40));
      await addLoad(third, clients.silk, "UZS", some("UZS", 900, 1400));
      await spend(drivers.a, "Дизель", "USD", some("USD", 80, 120));
      // At 23:59 of the last day of the month in Tashkent, while the clock of the world says 18:59.
      at("2026-09-30");
      app.setNow(new Date("2026-09-30T18:59:30Z"));
      const lastMinute = await spend(drivers.a, "Питание", "USD", some("USD", 10, 20));
      const lastLoad = await addLoad(third, clients.agro, "RUB", some("RUB", 500, 900));
      await checkAll();

      // October. September is in its days of grace: it takes documents still, and is not closed.
      at("2026-10-02");
      expect((await kit.tick(company)).map((outcome) => outcome.status)).toEqual(["in_grace"]);
      const late = await deskSpend("Связь и офис", {}, "RUB", some("RUB", 30, 60), "2026-09-30");
      await spend(drivers.b, "Дизель", "UZS", some("UZS", 100, 200));
      await addLoad(second, clients.nur, "RUB", some("RUB", 1500, 2500));
      // A payment of October for a debt in sums: its revaluation is dated after the last day of September.
      await pay(clients.silk, ["UZS", some("UZS", 200, 300)]);
      // And one dated back into September, before that revaluation: the revaluation is counted again.
      await pay(clients.silk, ["UZS", some("UZS", 100, 200)], undefined, "2026-09-29");
      await checkAll();

      // The loads of the 2nd of September are thirty days old on the 2nd of October, and thirty-one a day later.
      at("2026-10-03");
      await checkToday();

      at("2026-10-07");
      expect((await kit.tick(company)).map((outcome) => outcome.status)).toEqual(["closed", "not_due"]);
      books.closeMonth("2026-09-30");
      await checkAll();
      // September as it was closed: every report of it, to the last figure.
      const september = MONTHS[0]!;
      const frozen = async (files = true): Promise<string> => {
        const parts: unknown[] = [await read(`/api/reports/trucks?${query(september)}`), await read(`/api/reports/trips?${query(september)}`), await read(`/api/reports/expenses?${query(september)}`)];
        for (const trip of allTrips.values()) parts.push(await read(`/api/reports/trips/${trip.id}?${query(september)}`));
        for (const id of Object.values(trucks)) parts.push(await read(`/api/reports/expenses?${query(september)}&truckId=${id}`));
        for (const driver of Object.values(drivers)) parts.push(await read(`/api/reports/expenses?${query(september)}&driverId=${driver.id}`));
        // The files of the same reports, as a spreadsheet program reads them, less the line that says when each was made.
        if (files) {
          for (const report of ["trucks", "trips", "expenses"]) {
            const response = await get(app, `/api/reports/export/${report}?${query(september)}&lang=ru`, company.owner);
            expect(response.status).toBe(200);
            parts.push(readXlsx(Buffer.from(await response.arrayBuffer())).sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows.slice(1) })));
          }
        }
        // Whether a truck is in use today is not a figure of September.
        return JSON.stringify(parts, (key, value: unknown) => (key === "isActive" ? undefined : value));
      };
      /** Where two readings part: the paths of the values that differ, for the message of a failure. */
      const parted = (was: unknown, is: unknown, path = ""): string[] => {
        if (JSON.stringify(was) === JSON.stringify(is)) return [];
        if (typeof was !== "object" || typeof is !== "object" || was === null || is === null) return [`${path}: ${JSON.stringify(was)} became ${JSON.stringify(is)}`];
        const keys = new Set([...Object.keys(was), ...Object.keys(is)]);
        return [...keys].flatMap((key) => parted((was as Record<string, unknown>)[key], (is as Record<string, unknown>)[key], `${path}/${key}`));
      };
      const [asClosed, figuresAsClosed] = [await frozen(), await frozen(false)];
      const same = async (when: string, files = true): Promise<void> => expect(parted(JSON.parse(files ? asClosed : figuresAsClosed), JSON.parse(await frozen(files))), when).toEqual([]);

      // What is corrected now of September is dated today, and valued as it was.
      await correctLoad(loadUzs, "UZS", loadUzs.amt + some("UZS", 100, 300));
      await correctLoad(lastLoad, "USD", some("USD", 5, 9));
      await correctSpent(lastMinute, { categoryName: "Другое" });
      await correctSpent(septemberFine, { amt: septemberFine.amt + 1_111n });
      await correctSpent(late, { cur: "USD", amt: some("USD", 1, 3) });
      await cancelSpent(wash);
      await correctExchange(lossy, BigInt(lossy.body.toAmountMinor) - 54_321n);
      await correctPayment(cross, cross.received[1] + 1_000n, cross.settled[1]);
      await cancelPayment(ahead);
      await correctSalary(first, 33_300n);
      await correctSalary(old, 10_000n);
      await correctLoad(secondLoad, "USD", secondLoad.amt + 7_700n);
      await correctSpent(secondFuel, { amt: secondFuel.amt + 100n });
      await cancelSpent(secondFood);
      await cancelExchange(secondExchange);
      await cancelAdvance(pendingRub, company.admin);
      await checkAll();
      await same("September reads as it read on the day it was closed");

      at("2026-10-09");
      // The rate of the last day of September was wrong: it is corrected, and the closed day is revalued again, today.
      const better = String(Number(books.rateOfDay("UZS", "2026-09-30")) + 61);
      await kit.rate(company.id, "UZS", "2026-09-30", better);
      books.setRate("UZS", "2026-09-30", better);
      const repeatId = uuid();
      await ok(await kit.postRepeat(company.admin, "2026-09-30", repeatId), 201);
      books.repeatMonthEnd(repeatId, "2026-09-30");
      await checkAll();
      await same("September after its day was revalued again");

      at("2026-10-12");
      await confirmTrip(second);
      await paySalary(drivers.b, "payout", "USD", 30_000n);
      await pay(clients.agro, ["UZS", some("UZS", 3000, 4000)], ["USD", some("USD", 2500, 3800)]);
      await deskSpend("Двигатель", { truck: trucks.yard }, "USD", some("USD", 300, 600));
      await spend(drivers.a, "Дизель", "UZS", some("UZS", 100, 200));
      await exchange(drivers.a, "USD", 20_000n, "UZS", BigInt(between(240, 260)) * 1_000_000n);
      await checkAll();

      // October is closed by hand, on its last day.
      at("2026-10-31");
      await deskSpend("Связь и офис", {}, "USD", some("USD", 20, 40));
      await kit.run(company, "2026-10-31");
      books.closeMonth("2026-10-31");
      // Sixty days and sixty-one.
      for (const day of ["2026-11-01", "2026-11-02"]) {
        at(day);
        await checkToday();
      }
      at("2026-11-20");
      await pay(clients.silk, ["UZS", some("UZS", 100, 200)]);
      await correctLoad(secondLoad, "USD", secondLoad.amt - 3_300n);
      // What is no longer used stays in the reports of what it did, under its name. (The file of the trucks then says
      // by the plate that the truck is out of use, so the files are compared no more.)
      await ok(await patchJson(app, `/api/trucks/${trucks.old}`, { isActive: false }, company.admin));
      await ok(await patchJson(app, `/api/clients/${clients.gone}`, { isActive: false }, company.admin));
      await ok(await patchJson(app, `/api/expense-categories/${category["Питание"]!.id}`, { isActive: false }, company.admin));
      await spend(drivers.a, "Питание", "USD", 2_222n).then(
        () => expect.unreachable("a category that is switched off takes no new expense"),
        () => {},
      );
      await checkAll();
      await same("September, two months on", false);
      // Ninety days and ninety-one.
      for (const day of ["2026-12-01", "2026-12-02"]) {
        at(day);
        await checkToday();
      }
      expect(oldDebt).toBeTruthy();
    });
  }
});
