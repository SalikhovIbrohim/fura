import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { noonOf, type AdvanceBody, type Company, type Driver, type ReturnBody } from "./helpers/advances.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { cents, spendingKit, type ExchangeBody, type ExpenseBody } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The books of the wallets, the cash desk and the trips under a long random run of everything that moves a wallet:
 * advances issued, confirmed and cancelled, returns and their cancellation, expenses of five kinds of categories
 * recorded by three drivers, corrected and cancelled by them and by the admin (and never by the owner), exchanges
 * between three currencies recorded, corrected and cancelled, with the reference rates changing under them, the days
 * going by, trips starting and being closed, and a period closed half way.
 *
 * The test keeps books of its own, from the answers of the requests and from nothing of the application: who holds
 * what, what is in the cash desk, what each trip spent and lost on exchanges, each in the currency and in US cents
 * (its own division, its own rule of the day of the rates, its own rule of where an expense goes). After every step
 * the application must say the same: the cash desk, every wallet as the owner sees it and as its driver sees it, the
 * expenses and the exchange difference of every trip, the expenses of every driver, and the journal summing to
 * nothing. A step is answered as the books predict: written, or refused with the code they expect; never a fault.
 */
describe("the invariant of wallets, expenses and exchanges", () => {
  let app: TestApp;
  let kit: ReturnType<typeof spendingKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = spendingKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** A generator of numbers that gives the same run for the same seed (mulberry32). */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const DAYS = ["2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"];
  const CURRENCIES = ["USD", "UZS", "RUB"] as const;
  /** About a dollar in the minor units of a currency. */
  const SCALE: Record<string, number> = { USD: 100, UZS: 1_250_000, RUB: 9_500 };
  /** For how many days a driver changes what he recorded outside a trip, and how far back he dates it. */
  const WINDOW = 3;

  type Sum = { amount: bigint; usd: bigint };
  type Books = Map<string, Sum>;
  const add = (books: Books, key: string, amount: bigint, usd: bigint) => {
    const sum = books.get(key) ?? { amount: 0n, usd: 0n };
    books.set(key, { amount: sum.amount + amount, usd: sum.usd + usd });
  };

  /** What a category of the run is tied to, by the settings the admin gave it. */
  type Category = { id: number; name: string; trip: boolean; truck: boolean; company: boolean; fuel: boolean };
  type Scope = "trip" | "truck" | "company";
  type Trip = { id: number; truckId: number; driverId: number; startedOn: string; status: "in_transit" | "closed_by_driver" };

  for (const seed of [20261202, 9]) {
    it(`holds after each of 200 random operations (seed ${seed})`, { timeout: 300_000 }, async () => {
      const next = random(seed);
      const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
      const chance = (probability: number) => next() < probability;
      /** Between 1.00 and 400.00 dollars' worth, and not a round figure: the cents of the division must matter. */
      const amountOf = (currency: string) => String(BigInt(Math.floor((1 + next() * 399) * SCALE[currency]!)) + BigInt(Math.floor(next() * 97)));

      // The rates the test knows: what it has set, by currency and day. The one in force is the latest not after the day.
      const rates = new Map<string, Map<string, string>>([
        ["UZS", new Map([[DAYS[0]!, "12500"]])],
        ["RUB", new Map([[DAYS[0]!, "95.5"]])],
      ]);
      const rateOn = (currency: string, day: string): string => {
        if (currency === "USD") return "1";
        const known = [...rates.get(currency)!].filter(([of]) => of <= day).sort(([a], [b]) => (a < b ? 1 : -1));
        return known[0]![1];
      };
      const worth = (currency: string, amount: bigint, day: string): bigint => (currency === "USD" ? amount : cents(amount, rateOn(currency, day)));

      const company: Company = await kit.newCompany(`Spending ${seed}`, [
        ["UZS", DAYS[0]!, "12500"],
        ["RUB", DAYS[0]!, "95.5"],
      ]);
      let dayIndex = 4;
      let today = DAYS[dayIndex]!;
      app.setNow(noonOf(today));
      let closedThrough: string | null = null;
      const isClosed = (day: string) => closedThrough !== null && day <= closedThrough;
      const daysBack = (count: number) => DAYS[Math.max(0, dayIndex - count)]!;
      const drivers: Driver[] = [await kit.newDriver(company, `Первый ${seed}`), await kit.newDriver(company, `Второй ${seed}`), await kit.newDriver(company, `Третий ${seed}`)];
      const driverOf = (id: number) => drivers.find((driver) => driver.id === id)!;

      // Five categories, one of each kind of place: of a trip alone (two, one of them fuel), of a truck alone, of the
      // company alone, and of all three.
      const categories: Category[] = [
        { id: await kit.categoryId(company, "Питание"), name: "food", trip: true, truck: false, company: false, fuel: false },
        { id: await kit.newCategory(company, { scopeTrip: true, scopeTruck: false, scopeCompany: false, hasFuelFields: true, proof: "photo" }), name: "fuel", trip: true, truck: false, company: false, fuel: true },
        { id: await kit.newCategory(company, { scopeTrip: false, scopeTruck: true, scopeCompany: false }), name: "truck", trip: false, truck: true, company: false, fuel: false },
        { id: await kit.newCategory(company, { scopeTrip: false, scopeTruck: false, scopeCompany: true }), name: "office", trip: false, truck: false, company: true, fuel: false },
        { id: await kit.categoryId(company, "Другое"), name: "other", trip: true, truck: true, company: true, fuel: false },
      ];

      // The trips: the first two drivers leave on the first day of the run; the third is at the base.
      const trips: Trip[] = [];
      const onRoad = (driverId: number): Trip | null => trips.find((trip) => trip.driverId === driverId && trip.status === "in_transit") ?? null;
      const tripOf = (id: number | null): Trip | null => (id === null ? null : trips.find((trip) => trip.id === id)!);
      const startTrip = async (driver: Driver) => {
        const trip = await kit.newTrip(company, driver.id);
        trips.push({ id: trip.id, truckId: trip.truckId, driverId: driver.id, startedOn: today, status: "in_transit" });
      };
      await startTrip(drivers[0]!);
      await startTrip(drivers[1]!);

      /** Where the server puts an expense of a category of a driver who is, or is not, on the road. Null: nowhere (`no_trip`). */
      const placeOf = (category: Category, road: Trip | null): { scope: Scope; tripId: number | null; truckId: number | null } | null => {
        if (category.trip && road) return { scope: "trip", tripId: road.id, truckId: road.truckId };
        if (category.truck && road) return { scope: "truck", tripId: null, truckId: road.truckId };
        if (category.company) return { scope: "company", tripId: null, truckId: null };
        return null;
      };
      /** The earliest day a driver may date what he records now. */
      const earliest = (road: Trip | null): string => (road ? road.startedOn : daysBack(WINDOW));
      /** Whether a driver may still change a form of his own. */
      const unlocked = (form: { tripId: number | null; docDate: string }): boolean => (form.tripId !== null ? tripOf(form.tripId)!.status === "in_transit" : form.docDate >= daysBack(WINDOW));

      // The books of the test.
      const cash: Books = new Map();
      const wallet: Books = new Map();
      const pending: Books = new Map();
      const tripExpenses = new Map<number, bigint>();
      const tripFx = new Map<number, bigint>();
      let companyFx = 0n;
      const key = (driverId: number, currency: string) => `${driverId} ${currency}`;
      const bump = (map: Map<number, bigint>, id: number, usd: bigint) => map.set(id, (map.get(id) ?? 0n) + usd);

      type Issued = AdvanceBody & { state: "pending" | "confirmed" | "cancelled"; usd: bigint; onTrip: number | null };
      type Returned = ReturnBody & { driverId: number; usd: bigint; cancelled: boolean };
      type Spent = { id: string; documentId: string; driverId: number; category: Category; currency: string; amountMinor: string; docDate: string; valueDate: string; usd: bigint; scope: Scope; tripId: number | null; truckId: number | null; cancelled: boolean };
      type Exchanged = { id: string; documentId: string; driverId: number; tripId: number | null; from: string; fromAmount: string; to: string; toAmount: string; docDate: string; valueDate: string; fromUsd: bigint; toUsd: bigint; cancelled: boolean };
      const advances: Issued[] = [];
      let closedTurns = 0;
      const returns: Returned[] = [];
      const expenses: Spent[] = [];
      const exchanges: Exchanged[] = [];
      const done: Record<string, number> = {};
      const refusals: Record<string, number> = {};

      /** The answer of a step against what the books expect: written, or refused with exactly that code. Never a fault. */
      const settle = async (name: string, response: Response, expected: string | null): Promise<boolean> => {
        const body = (await response.json()) as { error?: string };
        expect(response.status, `${name}: ${JSON.stringify(body)}`).toBeLessThan(500);
        if (expected === null) {
          expect(body.error, `${name} was refused with ${body.error}`).toBeUndefined();
          expect(response.ok, name).toBe(true);
          done[name] = (done[name] ?? 0) + 1;
          return true;
        }
        expect(body, name).toEqual({ error: expected });
        refusals[`${name}: ${expected}`] = (refusals[`${name}: ${expected}`] ?? 0) + 1;
        return false;
      };

      /** An expense into the books (sign 1) or out of them (sign -1). */
      const book = (spent: Spent, sign: 1n | -1n) => {
        add(wallet, key(spent.driverId, spent.currency), -BigInt(spent.amountMinor) * sign, -spent.usd * sign);
        if (spent.tripId !== null) bump(tripExpenses, spent.tripId, spent.usd * sign);
      };
      /** An exchange into the books or out of them: what is left of the two sides is the exchange difference. */
      const bookExchange = (made: Exchanged, sign: 1n | -1n) => {
        add(wallet, key(made.driverId, made.to), BigInt(made.toAmount) * sign, made.toUsd * sign);
        add(wallet, key(made.driverId, made.from), -BigInt(made.fromAmount) * sign, -made.fromUsd * sign);
        const lost = (made.fromUsd - made.toUsd) * sign;
        if (made.tripId !== null) bump(tripFx, made.tripId, lost);
        else companyFx += lost;
      };
      /**
       * The days of a correction, by the rule of the journal: out of a closed period it is dated today and keeps its
       * day of the rates; moved within an open period, it is valued at its new day.
       */
      const corrected = (form: { docDate: string; valueDate: string }, docDate: string) => {
        const fromClosed = isClosed(form.docDate);
        const moved = docDate !== form.docDate;
        return { fromClosed, moved, docDate: fromClosed ? today : docDate, valueDate: fromClosed || !moved ? form.valueDate : docDate };
      };
      /** A day to date something: mostly today or yesterday, now and then any day of the run so far. */
      const someDay = () => (chance(0.85) ? DAYS[dayIndex - Math.floor(next() * 2)]! : pick(DAYS.slice(0, dayIndex + 1)));
      /** A form to act on: mostly one that stands, now and then any, a cancelled one among them. */
      const pickForm = <Form extends { cancelled: boolean }>(forms: readonly Form[]): Form | undefined => {
        const standing = forms.filter((form) => !form.cancelled);
        return chance(0.85) && standing.length > 0 ? pick(standing) : pick(forms);
      };
      const fuelOf = (category: Category) => (category.fuel ? { litersMilli: String(1000 + Math.floor(next() * 400_000)), odometerKm: Math.floor(next() * 900_000) } : {});

      const steps: Record<string, () => Promise<void>> = {
        async issue() {
          const driver = pick(drivers);
          const currency = pick(CURRENCIES);
          const docDate = someDay();
          const body = kit.advanceBody(driver.id, { docDate, currency, amountMinor: amountOf(currency) });
          if (!(await settle("issue", await kit.postAdvance(company.owner, body), isClosed(docDate) ? "period_closed" : null))) return;
          // The request names no trip: the server ties the advance to the trip the driver is on the road with, when there is one.
          const advance: Issued = { ...body, state: "pending", usd: worth(currency, BigInt(body.amountMinor), docDate), onTrip: onRoad(driver.id)?.id ?? null };
          advances.push(advance);
          add(cash, currency, -BigInt(body.amountMinor), -advance.usd);
          add(pending, key(driver.id, currency), BigInt(body.amountMinor), advance.usd);
        },
        async confirm() {
          const advance = pick(advances.filter((item) => item.state === "pending"));
          if (!advance) return;
          if (!(await settle("confirm", await kit.confirm(driverOf(advance.driverId).cookie, advance.id), null))) return;
          // At the value of the issue, whatever the rate has done since.
          add(pending, key(advance.driverId, advance.currency), -BigInt(advance.amountMinor), -advance.usd);
          add(wallet, key(advance.driverId, advance.currency), BigInt(advance.amountMinor), advance.usd);
          advance.state = "confirmed";
        },
        async cancelAdvance() {
          // Mostly one that still waits for its driver: a confirmed one is not cancelled.
          const waiting = advances.filter((item) => item.state === "pending");
          const advance = chance(0.7) && waiting.length > 0 ? pick(waiting) : pick(advances);
          if (!advance) return;
          // An advance of a trip its driver has closed is the admin's to cancel: the owner is told where the trip stands.
          const closed = advance.state === "pending" && tripOf(advance.onTrip)?.status === "closed_by_driver";
          // By turns the owner (refused) and the admin (not), without a draw of the generator: the run stays the one its seed gives.
          const byAdmin = closed && closedTurns++ % 2 === 1;
          const expected = advance.state === "cancelled" ? "already_hidden" : advance.state === "confirmed" ? "confirmed" : closed && !byAdmin ? "wrong_status" : null;
          if (!(await settle("cancelAdvance", await kit.cancelAdvance(byAdmin ? company.admin : company.owner, advance.id), expected))) return;
          add(cash, advance.currency, BigInt(advance.amountMinor), advance.usd);
          add(pending, key(advance.driverId, advance.currency), -BigInt(advance.amountMinor), -advance.usd);
          advance.state = "cancelled";
        },
        async giveBack() {
          const driver = pick(drivers);
          const currency = pick(CURRENCIES);
          const docDate = someDay();
          const body = kit.returnBody({ docDate, currency, amountMinor: amountOf(currency) });
          if (!(await settle("giveBack", await kit.postReturn(company.owner, driver.id, body), isClosed(docDate) ? "period_closed" : null))) return;
          const returned: Returned = { ...body, driverId: driver.id, usd: worth(currency, BigInt(body.amountMinor), docDate), cancelled: false };
          returns.push(returned);
          add(cash, currency, BigInt(body.amountMinor), returned.usd);
          add(wallet, key(driver.id, currency), -BigInt(body.amountMinor), -returned.usd);
        },
        async cancelReturn() {
          const returned = pick(returns);
          if (!returned) return;
          if (!(await settle("cancelReturn", await postJson(app, `/api/cash/documents/${returned.documentId}/cancel`, undefined, company.owner), returned.cancelled ? "already_hidden" : null))) return;
          returned.cancelled = true;
          add(cash, returned.currency, -BigInt(returned.amountMinor), -returned.usd);
          add(wallet, key(returned.driverId, returned.currency), BigInt(returned.amountMinor), returned.usd);
        },
        async spend() {
          const driver = pick(drivers);
          const category = pick(categories);
          const currency = pick(CURRENCIES);
          const docDate = someDay();
          const road = onRoad(driver.id);
          const place = placeOf(category, road);
          const body: ExpenseBody = kit.expenseBody(category.id, { docDate, currency, amountMinor: amountOf(currency), ...fuelOf(category) });
          const expected = place === null ? "no_trip" : docDate < earliest(road) ? "date_too_early" : isClosed(docDate) ? "period_closed" : null;
          if (!(await settle("spend", await kit.postExpense(driver.cookie, body), expected))) return;
          const spent: Spent = { id: body.id, documentId: body.documentId, driverId: driver.id, category, currency, amountMinor: body.amountMinor, docDate, valueDate: docDate, usd: worth(currency, BigInt(body.amountMinor), docDate), ...place!, cancelled: false };
          expenses.push(spent);
          book(spent, 1n);
        },
        async correctOwn() {
          // The driver corrects an expense of his own: the amount always, the currency, the day and the category now and then.
          const spent = pickForm(expenses);
          if (!spent) return;
          const driver = driverOf(spent.driverId);
          const category = chance(0.35) ? pick(categories) : spent.category;
          const currency = chance(0.3) ? pick(CURRENCIES) : spent.currency;
          const docDate = chance(0.4) ? someDay() : spent.docDate;
          const edit = { documentId: uuid(), currentDocumentId: spent.documentId, categoryId: category.id, docDate, currency, amountMinor: amountOf(currency), ...fuelOf(category) };
          // The trip the day is held against: the trip of the expense, or the one he is on the road with.
          const road = spent.tripId !== null ? tripOf(spent.tripId) : onRoad(driver.id);
          const place = category === spent.category ? { scope: spent.scope, tripId: spent.tripId, truckId: spent.truckId } : placeOf(category, road);
          const days = corrected(spent, docDate);
          let expected: string | null = null;
          if (spent.cancelled) expected = "already_hidden";
          else if (!unlocked(spent)) expected = "locked";
          else if (place === null) expected = "no_trip";
          else if (days.fromClosed && days.moved) expected = "period_closed";
          else if (place.tripId !== null && docDate < road!.startedOn) expected = "date_too_early";
          else if (place.tripId === null && days.moved && docDate < earliest(road)) expected = "date_too_early";
          else if (!days.fromClosed && isClosed(docDate)) expected = "period_closed";
          if (!(await settle("correctOwn", await kit.putExpense(driver.cookie, spent.id, edit), expected))) return;
          book(spent, -1n);
          Object.assign(spent, { documentId: edit.documentId, category, currency, amountMinor: edit.amountMinor, docDate: days.docDate, valueDate: days.valueDate, usd: worth(currency, BigInt(edit.amountMinor), days.valueDate), ...place! });
          book(spent, 1n);
        },
        async correctStale() {
          // A form that shows a document the expense no longer points at: never obeyed, whatever else is true of it.
          const spent = pickForm(expenses);
          if (!spent) return;
          const edit = { documentId: uuid(), currentDocumentId: uuid(), categoryId: spent.category.id, docDate: spent.docDate, currency: spent.currency, amountMinor: amountOf(spent.currency), ...fuelOf(spent.category) };
          const expected = spent.cancelled ? "already_hidden" : !unlocked(spent) ? "locked" : "changed";
          await settle("correctStale", await kit.putExpense(driverOf(spent.driverId).cookie, spent.id, edit), expected);
        },
        async correctAnothers() {
          const spent = pickForm(expenses);
          if (!spent) return;
          const stranger = pick(drivers.filter((driver) => driver.id !== spent.driverId));
          const edit = { documentId: uuid(), currentDocumentId: spent.documentId, categoryId: spent.category.id, docDate: spent.docDate, currency: spent.currency, amountMinor: "100", ...fuelOf(spent.category) };
          await settle("correctAnothers", chance(0.5) ? await kit.putExpense(stranger.cookie, spent.id, edit) : await kit.cancelExpense(stranger.cookie, spent.id, spent.documentId), "not_found");
        },
        async correctByAdmin() {
          // The admin corrects the amount and the currency of an expense a driver paid, through the route of the cash
          // desk, whatever has become of its trip; the place, the category and the day stay.
          const spent = pickForm(expenses);
          if (!spent) return;
          const currency = chance(0.4) ? pick(CURRENCIES) : spent.currency;
          const edit = { id: uuid(), docDate: spent.docDate, categoryId: spent.category.id, scope: spent.scope, tripId: spent.tripId, truckId: spent.scope === "truck" ? spent.truckId : null, currency, amountMinor: amountOf(currency) };
          // The owner asks for the same now and then: what a driver entered is not his to change, in whatever state it is.
          if (chance(0.3)) await settle("correctByOwner", await putJson(app, `/api/cash/expenses/${spent.id}`, { ...edit, id: uuid() }, company.owner), "forbidden");
          if (!(await settle("correctByAdmin", await putJson(app, `/api/cash/expenses/${spent.id}`, edit, company.admin), spent.cancelled ? "already_hidden" : null))) return;
          const days = corrected(spent, spent.docDate);
          book(spent, -1n);
          Object.assign(spent, { documentId: edit.id, currency, amountMinor: edit.amountMinor, docDate: days.docDate, valueDate: days.valueDate, usd: worth(currency, BigInt(edit.amountMinor), days.valueDate) });
          book(spent, 1n);
        },
        async cancelOwn() {
          const spent = pickForm(expenses);
          if (!spent) return;
          // A cancelled expense answers as it stands: pressed twice, cancelled once.
          const expected = spent.cancelled ? null : !unlocked(spent) ? "locked" : null;
          if (!(await settle(spent.cancelled ? "cancelAgain" : "cancelOwn", await kit.cancelExpense(driverOf(spent.driverId).cookie, spent.id, spent.documentId), expected)) || spent.cancelled) return;
          book(spent, -1n);
          spent.cancelled = true;
        },
        async cancelByAdmin() {
          const spent = pickForm(expenses);
          if (!spent) return;
          // The owner first: refused, and the books of the test do not move.
          await settle("cancelByOwner", await postJson(app, `/api/cash/documents/${spent.documentId}/cancel`, undefined, company.owner), "forbidden");
          if (!(await settle("cancelByAdmin", await postJson(app, `/api/cash/documents/${spent.documentId}/cancel`, undefined, company.admin), spent.cancelled ? "already_hidden" : null))) return;
          book(spent, -1n);
          spent.cancelled = true;
        },
        async exchange() {
          const driver = pick(drivers);
          const from = pick(CURRENCIES);
          const to = pick(CURRENCIES.filter((currency) => currency !== from));
          const docDate = someDay();
          const road = onRoad(driver.id);
          const fromAmount = amountOf(from);
          // What the reference rate would give, five per cent either way: a loss as often as a gain.
          const dollars = Number(BigInt(fromAmount)) / SCALE[from]!;
          const toAmount = String(BigInt(Math.max(1, Math.floor(dollars * (0.95 + next() * 0.1) * SCALE[to]!))) + BigInt(Math.floor(next() * 89)));
          const body: ExchangeBody = kit.exchangeBody({ docDate, fromCurrency: from, fromAmountMinor: fromAmount, toCurrency: to, toAmountMinor: toAmount });
          const expected = docDate < earliest(road) ? "date_too_early" : isClosed(docDate) ? "period_closed" : null;
          if (!(await settle("exchange", await kit.postExchange(driver.cookie, body), expected))) return;
          const made: Exchanged = { id: body.id, documentId: body.documentId, driverId: driver.id, tripId: road?.id ?? null, from, fromAmount, to, toAmount, docDate, valueDate: docDate, fromUsd: worth(from, BigInt(fromAmount), docDate), toUsd: worth(to, BigInt(toAmount), docDate), cancelled: false };
          exchanges.push(made);
          bookExchange(made, 1n);
        },
        async correctExchange() {
          // By its driver, or by the admin, who is held to none of the driver's rules.
          const made = pickForm(exchanges);
          if (!made) return;
          const byAdmin = chance(0.35);
          const docDate = chance(0.4) ? someDay() : made.docDate;
          const toAmount = String((BigInt(made.toAmount) * BigInt(90 + Math.floor(next() * 21))) / 100n + 1n);
          const fields = { documentId: uuid(), docDate, fromCurrency: made.from, fromAmountMinor: made.fromAmount, toCurrency: made.to, toAmountMinor: toAmount };
          const days = corrected(made, docDate);
          const trip = tripOf(made.tripId);
          let expected: string | null = null;
          if (made.cancelled) expected = "already_hidden";
          else if (!byAdmin && !unlocked(made)) expected = "locked";
          else if (days.fromClosed && days.moved) expected = "period_closed";
          else if (!byAdmin && days.moved && docDate < (trip ? trip.startedOn : earliest(onRoad(made.driverId)))) expected = "date_too_early";
          else if (!days.fromClosed && isClosed(docDate)) expected = "period_closed";
          const response = byAdmin ? await putJson(app, `/api/exchanges/${made.id}`, fields, company.admin) : await kit.putExchange(driverOf(made.driverId).cookie, made.id, { ...fields, currentDocumentId: made.documentId });
          if (!(await settle(byAdmin ? "correctExchangeByAdmin" : "correctExchange", response, expected))) return;
          bookExchange(made, -1n);
          Object.assign(made, { documentId: fields.documentId, toAmount, docDate: days.docDate, valueDate: days.valueDate, fromUsd: worth(made.from, BigInt(made.fromAmount), days.valueDate), toUsd: worth(made.to, BigInt(toAmount), days.valueDate) });
          bookExchange(made, 1n);
        },
        async cancelExchange() {
          const made = pickForm(exchanges);
          if (!made) return;
          const byAdmin = chance(0.35);
          const expected = made.cancelled ? null : !byAdmin && !unlocked(made) ? "locked" : null;
          const response = byAdmin ? await postJson(app, `/api/exchanges/${made.id}/cancel`, undefined, company.admin) : await kit.cancelExchange(driverOf(made.driverId).cookie, made.id, made.documentId);
          if (!(await settle(made.cancelled ? "cancelExchangeAgain" : "cancelExchange", response, expected)) || made.cancelled) return;
          bookExchange(made, -1n);
          made.cancelled = true;
        },
        async exchangeAnothers() {
          const made = pickForm(exchanges);
          if (!made) return;
          const stranger = pick(drivers.filter((driver) => driver.id !== made.driverId));
          await settle("exchangeAnothers", await kit.cancelExchange(stranger.cookie, made.id, made.documentId), "not_found");
        },
        async rate() {
          // The admin sets, or corrects, the rate of a day: of today, or of a day documents were valued by already.
          const currency = pick(["UZS", "RUB"] as const);
          const day = chance(0.5) ? today : pick(DAYS.slice(0, dayIndex + 1));
          const unitsPerUsd = currency === "UZS" ? String(12000 + Math.floor(next() * 1500)) : (90 + Math.floor(next() * 1500) / 100).toFixed(2);
          if (await settle("rate", await putJson(app, "/api/rates", { currency, day, unitsPerUsd }, company.admin), null)) rates.get(currency)!.set(day, unitsPerUsd);
        },
        async nextDay() {
          if (dayIndex === DAYS.length - 1) return;
          today = DAYS[++dayIndex]!;
          app.setNow(noonOf(today));
        },
      };
      const menu = [
        "issue",
        "issue",
        "confirm",
        "confirm",
        "cancelAdvance",
        "giveBack",
        "cancelReturn",
        "spend",
        "spend",
        "spend",
        "spend",
        "spend",
        "correctOwn",
        "correctOwn",
        "correctOwn",
        "correctStale",
        "correctAnothers",
        "correctByAdmin",
        "cancelOwn",
        "cancelByAdmin",
        "exchange",
        "exchange",
        "exchange",
        "correctExchange",
        "correctExchange",
        "cancelExchange",
        "exchangeAnothers",
        "rate",
        "rate",
        "nextDay",
      ];

      /** What the application says against the books of the test. */
      const check = async (step: number) => {
        const where = `after step ${step}`;
        // The cash desk.
        const desk = await kit.ok<{ balances: Array<{ currency: string; amountMinor: string; usdMinor: string }> }>(await get(app, "/api/cash", company.owner));
        for (const currency of CURRENCIES) {
          const said = desk.balances.find((balance) => balance.currency === currency)!;
          const sum = cash.get(currency) ?? { amount: 0n, usd: 0n };
          expect([said.amountMinor, said.usdMinor], `the cash desk in ${currency} ${where}`).toEqual([sum.amount.toString(), sum.usd.toString()]);
        }
        // Every wallet, as the owner's list shows it and as its driver sees it.
        const list = await kit.wallets(company);
        expect(list.drivers.map((item) => item.driver.id).sort(), where).toEqual(drivers.map((driver) => driver.id).sort());
        for (const item of list.drivers) {
          let net = 0n;
          let carrying = 0n;
          let waiting = 0n;
          const balances = [];
          const waits = [];
          for (const currency of [...CURRENCIES].sort((a, b) => Number(b === "USD") - Number(a === "USD") || a.localeCompare(b))) {
            const held = wallet.get(key(item.driver.id, currency)) ?? { amount: 0n, usd: 0n };
            carrying += held.usd;
            if (held.amount !== 0n) {
              const todayUsd = worth(currency, held.amount, today);
              net += todayUsd;
              balances.push({ currency, amountMinor: held.amount.toString(), usdMinor: held.usd.toString(), todayUsdMinor: todayUsd.toString(), negative: held.amount < 0n });
            }
            const waited = pending.get(key(item.driver.id, currency)) ?? { amount: 0n, usd: 0n };
            if (waited.amount !== 0n) {
              waiting += waited.usd;
              waits.push({ currency, amountMinor: waited.amount.toString(), usdMinor: waited.usd.toString() });
            }
          }
          const expected = { balances, pending: waits, netUsdMinor: net.toString(), carryingUsdMinor: carrying.toString(), pendingUsdMinor: waiting.toString(), overdrawn: net < 0n };
          expect(item.wallet, `the wallet of driver ${item.driver.id} ${where}`).toEqual(expected);
          const mine = await kit.myWallet(driverOf(item.driver.id).cookie, "?limit=200");
          expect(mine.wallet, `the driver's own view ${where}`).toEqual(expected);
          // The movements are what stands: confirmations, returns, expenses, and the two sides of every exchange.
          const moved = [
            ...advances.filter((advance) => advance.driverId === item.driver.id && advance.state === "confirmed").map((advance) => ["advance_confirm", advance.currency, advance.amountMinor, advance.usd.toString()]),
            ...returns.filter((returned) => returned.driverId === item.driver.id && !returned.cancelled).map((returned) => ["wallet_return", returned.currency, `-${returned.amountMinor}`, (-returned.usd).toString()]),
            ...expenses.filter((spent) => spent.driverId === item.driver.id && !spent.cancelled).map((spent) => ["driver_expense", spent.currency, `-${spent.amountMinor}`, (-spent.usd).toString()]),
            ...exchanges.filter((made) => made.driverId === item.driver.id && !made.cancelled).flatMap((made) => [
              ["exchange", made.to, made.toAmount, made.toUsd.toString()],
              ["exchange", made.from, `-${made.fromAmount}`, (-made.fromUsd).toString()],
            ]),
          ];
          expect(mine.movements.map((movement) => [movement.kind, movement.currency, movement.amountMinor, movement.usdMinor]).sort(), `the movements of driver ${item.driver.id} ${where}`).toEqual(moved.sort());
          // What the driver spent, as the owner's list of expenses sums it.
          const paid = expenses.filter((spent) => spent.driverId === item.driver.id && !spent.cancelled);
          expect((await kit.expenses(company.owner, `?driverId=${item.driver.id}&limit=1`)).totals, `the expenses of driver ${item.driver.id} ${where}`).toEqual({ count: paid.length, usdMinor: paid.reduce((sum, spent) => sum + spent.usd, 0n).toString() });
        }
        // Every trip: what was spent on it and what its driver's exchanges lost, and nothing else.
        for (const trip of trips) {
          const totals = await kit.tripTotals(company, trip.id);
          const [spentUsd, lost] = [tripExpenses.get(trip.id) ?? 0n, tripFx.get(trip.id) ?? 0n];
          expect(totals, `trip ${trip.id} ${where}`).toEqual({ incomeUsdMinor: "0", expensesUsdMinor: spentUsd.toString(), salaryUsdMinor: "0", fxUsdMinor: lost.toString(), profitUsdMinor: (-spentUsd - lost).toString() });
        }
        // The exchange difference no trip carries is the company's.
        expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1 AND account = 'fx_difference' AND trip_id IS NULL", [company.id]), `the exchange difference of the company ${where}`).toEqual([{ usd: companyFx.toString() }]);
        // The database's own view: every document balances, and the journal sums to nothing.
        await kit.checkInvariant(company.id);
        expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [company.id]), where).toEqual([{ usd: "0" }]);
      };

      for (let step = 0; step < 200; step++) {
        // The third driver leaves; later the second closes his trip, and leaves again on another truck near the end.
        if (step === 50) await startTrip(drivers[2]!);
        if (step === 110) {
          const closing = onRoad(drivers[1]!.id)!;
          await kit.closeTrip(closing.id);
          closing.status = "closed_by_driver";
        }
        if (step === 160) await startTrip(drivers[1]!);
        // Half way: the period is closed through the day before yesterday, and the run goes on over it.
        if (step === 100) {
          while (dayIndex < 8) await steps.nextDay!();
          closedThrough = DAYS[dayIndex - 2]!;
          await app.query("UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [company.id, closedThrough]);
        }
        const name = step < 10 ? (["issue", "confirm", "spend", "exchange", "spend"] as const)[step % 5]! : pick(menu);
        await steps[name]!();
        await check(step);
      }

      // The run did all of what it set out to do, on both sides of the closing.
      for (const name of ["issue", "confirm", "cancelAdvance", "giveBack", "cancelReturn", "spend", "correctOwn", "correctByAdmin", "cancelOwn", "cancelByAdmin", "exchange", "correctExchange", "correctExchangeByAdmin", "cancelExchange", "rate"]) {
        expect(done[name] ?? 0, `${name}: ${JSON.stringify({ done, refusals })}`).toBeGreaterThan(0);
      }
      for (const refusal of ["spend: no_trip", "spend: date_too_early", "correctStale: changed", "correctAnothers: not_found", "exchangeAnothers: not_found", "correctByOwner: forbidden", "cancelByOwner: forbidden"]) expect(refusals[refusal] ?? 0, `${refusal}: ${JSON.stringify(refusals)}`).toBeGreaterThan(0);
      expect(Object.keys(refusals).filter((refusal) => refusal.endsWith(": locked")).length, JSON.stringify(refusals)).toBeGreaterThan(0);
      expect(Object.keys(refusals).filter((refusal) => refusal.endsWith(": period_closed")).length, JSON.stringify(refusals)).toBeGreaterThan(0);

      // Every expense says what its document says, and what the test knows of it.
      for (const spent of expenses) {
        const row = (await kit.expenseRow(spent.id))!;
        expect(row, spent.id).toMatchObject({ document_id: spent.documentId, paid_from: "wallet", driver_id: spent.driverId, category_id: spent.category.id, scope: spent.scope, trip_id: spent.tripId, truck_id: spent.truckId, amount_minor: spent.amountMinor, currency_code: spent.currency });
        expect((await kit.documentOf(spent.documentId))!.hidden, spent.id).toBe(spent.cancelled);
        expect((await kit.fullLines(spent.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd, line.driver, line.trip, line.truck, line.category])).toEqual([
          ["expense", spent.currency, spent.amountMinor, spent.usd.toString(), spent.driverId, spent.tripId, spent.truckId, spent.category.id],
          ["driver_wallet", spent.currency, `-${spent.amountMinor}`, (-spent.usd).toString(), spent.driverId, null, null, null],
        ]);
      }
      // And every exchange: its two sides at the reference rate of its day, and what is left on its trip, or on the company.
      for (const made of exchanges) {
        expect(await kit.exchangeRow(made.id), made.id).toEqual({ document_id: made.documentId, driver_id: made.driverId, trip_id: made.tripId, from_currency: made.from, from_amount_minor: made.fromAmount, to_currency: made.to, to_amount_minor: made.toAmount });
        const lost = made.fromUsd - made.toUsd;
        const trip = tripOf(made.tripId);
        expect((await kit.fullLines(made.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd, line.driver, line.trip, line.truck])).toEqual([
          ["driver_wallet", made.to, made.toAmount, made.toUsd.toString(), made.driverId, null, null],
          ["driver_wallet", made.from, `-${made.fromAmount}`, (-made.fromUsd).toString(), made.driverId, null, null],
          ...(lost === 0n ? [] : [["fx_difference", "USD", lost.toString(), lost.toString(), null, trip?.id ?? null, trip?.truckId ?? null]]),
        ]);
      }
      // The lists of the owner agree with the books: the exchanges that stand, and what they lost in all.
      const listed = await kit.exchanges(company.owner, "?limit=200");
      const standing = exchanges.filter((made) => !made.cancelled);
      expect(listed.totals).toEqual({ count: standing.length, fxUsdMinor: standing.reduce((sum, made) => sum + made.fromUsd - made.toUsd, 0n).toString() });
      expect(listed.exchanges.map((item) => item.id).sort()).toEqual(standing.map((made) => made.id).sort());
    });
  }
});
