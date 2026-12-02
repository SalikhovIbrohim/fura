import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { advancesKit, noonOf, type AdvanceBody, type Company, type Driver, type DriverPage, type ReturnBody } from "./helpers/advances.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The books of advances and wallets under a long random run of everything a person can do: issues in three
 * currencies to three drivers, corrections, cancellations, confirmations, confirmations taken back, returns and
 * their cancellation, confirmations pressed on a card that shows an issue corrected since, with the reference rates
 * changing under them, the days going by and a period closed half way.
 *
 * The test keeps books of its own, from the answers of the requests and from nothing of the application: who holds
 * what, what waits, what is in the cash desk, each in the currency and in US cents (its own division, its own rule of
 * the day of the rates). After every step the application must say the same: the cash desk, every wallet as the
 * owner sees it and as its driver sees it, "issued, not confirmed" by driver and currency, and the journal summing to
 * nothing. A step is answered as the books predict: written, or refused with the code they expect; never a fault.
 */
describe("the invariant of advances and wallets", () => {
  let app: TestApp;
  let kit: ReturnType<typeof advancesKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = advancesKit(app);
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

  const DAYS = ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"];
  const CURRENCIES = ["USD", "UZS", "RUB"] as const;
  /** About a dollar in the minor units of a currency. */
  const SCALE: Record<string, number> = { USD: 100, UZS: 1_250_000, RUB: 9_500 };

  /**
   * The amount of a currency in US cents at a rate, by the rule of the data model: divided exactly, rounded half away
   * from zero. The rate is a decimal text; both currencies of the run have two digits after the point.
   */
  const cents = (amountMinor: bigint, rate: string): bigint => {
    const [whole, fraction = ""] = rate.split(".");
    const scaled = BigInt(whole + fraction);
    const numerator = (amountMinor < 0n ? -amountMinor : amountMinor) * 100n * 10n ** BigInt(fraction.length);
    const denominator = scaled * 100n;
    const rounded = (2n * numerator + denominator) / (2n * denominator);
    return amountMinor < 0n ? -rounded : rounded;
  };

  type Sum = { amount: bigint; usd: bigint };
  type Books = Map<string, Sum>;
  const add = (books: Books, key: string, amount: bigint, usd: bigint) => {
    const sum = books.get(key) ?? { amount: 0n, usd: 0n };
    books.set(key, { amount: sum.amount + amount, usd: sum.usd + usd });
  };

  for (const seed of [20261126, 8]) {
    it(`holds after each of 200 random operations (seed ${seed})`, { timeout: 240_000 }, async () => {
      const next = random(seed);
      const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
      const chance = (probability: number) => next() < probability;
      /** Between 1.00 and 900.00 dollars' worth, and not a round figure: the cents of the division must matter. */
      const amountOf = (currency: string) => String(BigInt(Math.floor((1 + next() * 899) * SCALE[currency]!)) + BigInt(Math.floor(next() * 97)));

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

      const company: Company = await kit.newCompany(`Random ${seed}`, [
        ["UZS", DAYS[0]!, "12500"],
        ["RUB", DAYS[0]!, "95.5"],
      ]);
      let dayIndex = 3;
      let today = DAYS[dayIndex]!;
      app.setNow(noonOf(today));
      let closedThrough: string | null = null;
      const isClosed = (day: string) => closedThrough !== null && day <= closedThrough;
      const drivers: Driver[] = [await kit.newDriver(company, `Первый ${seed}`), await kit.newDriver(company, `Второй ${seed}`), await kit.newDriver(company, `Третий ${seed}`)];
      const driverOf = (id: number) => drivers.find((driver) => driver.id === id)!;

      // The books of the test.
      const cash: Books = new Map();
      const wallet: Books = new Map();
      const pending: Books = new Map();
      type Issued = AdvanceBody & { state: "pending" | "confirmed" | "cancelled"; valueDate: string; usd: bigint; earlierDocumentId?: string };
      type Returned = ReturnBody & { driverId: number; usd: bigint; cancelled: boolean };
      const advances: Issued[] = [];
      const returns: Returned[] = [];
      const key = (driverId: number, currency: string) => `${driverId} ${currency}`;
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
      const post = (advance: Issued, sign: 1n | -1n) => {
        const amount = BigInt(advance.amountMinor) * sign;
        add(cash, advance.currency, -amount, -advance.usd * sign);
        add(pending, key(advance.driverId, advance.currency), amount, advance.usd * sign);
      };
      const move = (advance: Issued, sign: 1n | -1n) => {
        const amount = BigInt(advance.amountMinor) * sign;
        add(pending, key(advance.driverId, advance.currency), -amount, -advance.usd * sign);
        add(wallet, key(advance.driverId, advance.currency), amount, advance.usd * sign);
      };

      const steps: Record<string, () => Promise<void>> = {
        async issue() {
          const driver = pick(drivers);
          const currency = pick(CURRENCIES);
          const docDate = pick(DAYS.slice(0, dayIndex + 1));
          const body = kit.advanceBody(driver.id, { docDate, currency, amountMinor: amountOf(currency), tripId: null });
          if (!(await settle("issue", await kit.postAdvance(company.owner, body), isClosed(docDate) ? "period_closed" : null))) return;
          const advance: Issued = { ...body, state: "pending", valueDate: docDate, usd: worth(currency, BigInt(body.amountMinor), docDate) };
          advances.push(advance);
          post(advance, 1n);
        },
        async correct() {
          const advance = pick(advances);
          if (!advance) return;
          const currency = chance(0.3) ? pick(CURRENCIES) : advance.currency;
          const changes = {
            driverId: chance(0.2) ? pick(drivers).id : advance.driverId,
            currency,
            amountMinor: amountOf(currency),
            docDate: chance(0.4) ? pick(DAYS.slice(0, dayIndex + 1)) : advance.docDate,
          };
          const edit = { documentId: uuid(), tripId: null, ...changes };
          const fromClosed = isClosed(advance.docDate);
          const moved = changes.docDate !== advance.docDate;
          const expected =
            advance.state === "cancelled" ? "already_hidden" : advance.state === "confirmed" ? "confirmed" : (fromClosed && moved) || (!fromClosed && isClosed(changes.docDate)) ? "period_closed" : null;
          if (!(await settle("correct", await kit.putAdvance(company.owner, advance.id, edit), expected))) return;
          post(advance, -1n);
          advance.earlierDocumentId = advance.documentId;
          // The day of the rates: kept while the operation stays on its day, and always out of a closed period.
          const valueDate = fromClosed || !moved ? advance.valueDate : changes.docDate;
          Object.assign(advance, changes, { documentId: edit.documentId, docDate: fromClosed ? today : changes.docDate, valueDate, usd: worth(currency, BigInt(changes.amountMinor), valueDate) });
          post(advance, 1n);
        },
        async cancel() {
          const advance = pick(advances);
          if (!advance) return;
          // Half of the cancellations go through the list of the cash desk, by the document of the issue.
          const response = chance(0.5) ? await kit.cancelAdvance(company.owner, advance.id) : await postJson(app, `/api/cash/documents/${advance.documentId}/cancel`, undefined, company.owner);
          const expected = advance.state === "cancelled" ? "already_hidden" : advance.state === "confirmed" ? "confirmed" : null;
          if (!(await settle("cancel", response, expected))) return;
          post(advance, -1n);
          advance.state = "cancelled";
        },
        async confirm() {
          const advance = pick(advances.filter((item) => item.state !== "cancelled" || chance(0.2)));
          if (!advance) return;
          const response = await kit.confirm(driverOf(advance.driverId).cookie, advance.id);
          if (!(await settle(advance.state === "confirmed" ? "confirmAgain" : "confirm", response, advance.state === "cancelled" ? "advance_cancelled" : null))) return;
          expect(response.status).toBe(advance.state === "confirmed" ? 200 : 201);
          if (advance.state === "confirmed") return;
          move(advance, 1n);
          advance.state = "confirmed";
        },
        async confirmStale() {
          // A card that was on the driver's screen before the advance was corrected: it shows an earlier issue.
          const advance = pick(advances.filter((item) => item.earlierDocumentId !== undefined));
          if (!advance) return;
          const response = await kit.confirm(driverOf(advance.driverId).cookie, advance.id, uuid(), advance.earlierDocumentId);
          // A confirmed advance answers what stands, as any repeat does; one that waits is not confirmed unseen.
          const expected = advance.state === "cancelled" ? "advance_cancelled" : advance.state === "confirmed" ? null : "advance_changed";
          if (await settle("confirmStale", response, expected)) expect(response.status).toBe(200);
        },
        async confirmAnothers() {
          const advance = pick(advances);
          if (!advance) return;
          const stranger = pick(drivers.filter((driver) => driver.id !== advance.driverId));
          await settle("confirmAnothers", await kit.confirm(stranger.cookie, advance.id), "not_found");
        },
        async unconfirm() {
          const advance = pick(advances.filter((item) => item.state === "confirmed" || chance(0.15)));
          if (!advance) return;
          if (!(await settle("unconfirm", await kit.unconfirm(company.admin, advance.id), advance.state === "confirmed" ? null : "not_confirmed"))) return;
          move(advance, -1n);
          advance.state = "pending";
        },
        async giveBack() {
          const driver = pick(drivers);
          const currency = pick(CURRENCIES);
          const docDate = pick(DAYS.slice(0, dayIndex + 1));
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
      const menu = ["issue", "issue", "issue", "issue", "correct", "correct", "cancel", "confirm", "confirm", "confirm", "confirmStale", "confirmAnothers", "unconfirm", "giveBack", "giveBack", "cancelReturn", "rate", "rate", "nextDay"];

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
        // Every wallet, as the owner's list shows it.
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
            // Nothing waits in the currency: then nothing waits in dollars either, to the cent.
            if (waited.amount === 0n) expect(waited.usd, `the US cents of nothing waiting ${where}`).toBe(0n);
            else {
              waiting += waited.usd;
              waits.push({ currency, amountMinor: waited.amount.toString(), usdMinor: waited.usd.toString() });
            }
          }
          const expected = { balances, pending: waits, netUsdMinor: net.toString(), carryingUsdMinor: carrying.toString(), pendingUsdMinor: waiting.toString(), overdrawn: net < 0n };
          expect(item.wallet, `the wallet of driver ${item.driver.id} ${where}`).toEqual(expected);
          // The driver sees the very same wallet, and the advances that wait for him and no other.
          const mine = await kit.myWallet(driverOf(item.driver.id).cookie, "?limit=200");
          expect(mine.wallet, `the driver's own view ${where}`).toEqual(expected);
          expect(mine.advances.map((advance) => advance.id).sort(), `what waits for driver ${item.driver.id} ${where}`).toEqual(
            advances
              .filter((advance) => advance.driverId === item.driver.id && advance.state === "pending")
              .map((advance) => advance.id)
              .sort(),
          );
          // The movements are the confirmations and the returns that stand, and they add up to the wallet.
          const moved = [
            ...advances.filter((advance) => advance.driverId === item.driver.id && advance.state === "confirmed").map((advance) => [advance.currency, advance.amountMinor, advance.usd.toString()]),
            ...returns.filter((returned) => returned.driverId === item.driver.id && !returned.cancelled).map((returned) => [returned.currency, `-${returned.amountMinor}`, (-returned.usd).toString()]),
          ];
          expect(mine.movements.map((movement) => [movement.currency, movement.amountMinor, movement.usdMinor]).sort(), `the movements of driver ${item.driver.id} ${where}`).toEqual(moved.sort());
        }
        // The database's own view: every document balances, every advance is in one of its three states, and
        // "issued, not confirmed" is the advances that wait.
        await kit.checkInvariant(company.id);
        expect(await app.query("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [company.id]), where).toEqual([{ usd: "0" }]);
      };

      for (let step = 0; step < 200; step++) {
        // Half way: the period is closed through the day before yesterday, and the run goes on over it.
        if (step === 100) {
          while (dayIndex < 7) await steps.nextDay!();
          closedThrough = DAYS[dayIndex - 2]!;
          await app.query("UPDATE company_settings SET closed_through = $2 WHERE company_id = $1", [company.id, closedThrough]);
        }
        const name = step < 8 ? (step % 2 === 0 ? "issue" : "confirm") : pick(menu);
        await steps[name]!();
        await check(step);
      }

      // The run did all of what it set out to do, on both sides of the closing.
      for (const name of ["issue", "correct", "cancel", "confirm", "confirmAgain", "unconfirm", "giveBack", "cancelReturn", "rate"]) expect(done[name] ?? 0, `${name}: ${JSON.stringify({ done, refusals })}`).toBeGreaterThan(0);
      for (const refusal of ["issue: period_closed", "giveBack: period_closed", "correct: confirmed", "cancel: confirmed", "confirmAnothers: not_found", "confirmStale: advance_changed"]) expect(refusals[refusal] ?? 0, `${refusal}: ${JSON.stringify(refusals)}`).toBeGreaterThan(0);

      // Every advance says what its documents say, and what the test knows of it.
      const listed = new Map<string, { status: string; currency: string; amountMinor: string; usdMinor: string; driver: { id: number }; documentId: string }>();
      for (const status of ["pending", "confirmed", "cancelled"]) {
        let query = `?status=${status}&limit=200`;
        for (;;) {
          const page = await kit.advances(company, query);
          for (const advance of page.advances) listed.set(advance.id, advance);
          if (page.nextBefore === null) break;
          query = `?status=${status}&limit=200&before=${page.nextBefore}`;
        }
      }
      expect(listed.size).toBe(advances.length);
      for (const advance of advances) {
        expect(listed.get(advance.id), advance.id).toMatchObject({ status: advance.state, currency: advance.currency, amountMinor: advance.amountMinor, usdMinor: advance.usd.toString(), driver: { id: advance.driverId }, documentId: advance.documentId });
        const row = (await kit.rowOf(advance.id))!;
        expect(row).toMatchObject({ driver_id: advance.driverId, currency_code: advance.currency, amount_minor: advance.amountMinor, issue_document_id: advance.documentId, confirmed: advance.state === "confirmed" });
        const issue = await kit.linesOf(advance.documentId);
        expect(issue.map((line) => [line.account, line.currency, line.amount, line.usd, line.driver])).toEqual([
          ["advance_pending", advance.currency, advance.amountMinor, advance.usd.toString(), advance.driverId],
          ["cash", advance.currency, `-${advance.amountMinor}`, (-advance.usd).toString(), null],
        ]);
        if (row.confirm_document_id !== null) {
          const confirmation = await kit.linesOf(row.confirm_document_id);
          expect(confirmation.map((line) => [line.account, line.currency, line.amount, line.rate, line.usd, line.driver])).toEqual([
            ["driver_wallet", advance.currency, advance.amountMinor, issue[0]!.rate, advance.usd.toString(), advance.driverId],
            ["advance_pending", advance.currency, `-${advance.amountMinor}`, issue[0]!.rate, (-advance.usd).toString(), advance.driverId],
          ]);
        }
      }
      // The page of each driver agrees with the list.
      for (const driver of drivers) {
        const page: DriverPage = await kit.driverPage(company, driver.id);
        expect(page.wallet).toEqual((await kit.wallets(company)).drivers.find((item) => item.driver.id === driver.id)!.wallet);
      }
    });
  }
});
