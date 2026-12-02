import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The closing of the month against a model that is not the server's. The review of issues 17 and 19 wrote it apart
 * from `src/` and from the other helpers of the tests: it keeps its own book of what every balance holds (the cash
 * desk, every wallet, every debt, every advance on its way), day by day, from the requests it sends and the answers
 * it gets, and its own arithmetic of what an amount is worth at a rate. Nothing it expects is read from the code
 * under test or from a figure the server gave.
 *
 * The rule of the model, which is the rule of docs/data-model.md, section 6:
 *
 *   worth(amount, rate, digits) = amount / 10^digits / rate dollars, in whole cents, a half rounded away from zero.
 *
 * After a month is closed on its last day D, however it was closed (by the timer on time, by the timer days late, by
 * the admin on the day itself, after a wait for a rate that was missing), and whether the server closes a month
 * right after its last day or waits some days of grace first (one run has four: the timer then finds the month in
 * its grace on each of them and closes it on the fifth, with everything that was dated in the month meanwhile):
 *
 *   * every balance in a currency other than the dollar holds through D exactly what the model says it holds, and is
 *     carried through D at exactly worth(that amount, the rate of D); a balance of nothing is carried at nothing;
 *   * the document of the closing has a line of no amount per balance it changed, each the worth minus what the
 *     balance was carried at before the run, sums to nothing, and its exchange difference is minus the sum of them;
 *   * a balance the run changed that an ordinary revaluation had already counted on a later day is carried through
 *     that later day at its worth at the rate of that day (nothing is counted twice);
 *   * an advance on its way that holds nothing carries nothing (no cent is stranded on that account for ever);
 *   * the figures of every month closed before (every account, by every dimension, over the days of that month, and
 *     every balance through its last day) are, to the last digit, what they were when the month was closed.
 *
 * And when the admin corrects the rate of a closed day and revalues that day again (while the next month runs), once
 * or twice over: every balance no ordinary revaluation has counted since is valued through D (the lines dated D or
 * earlier and the repeats valued on D) at exactly worth(what it held on D, the corrected rate); a balance one has
 * counted since does not move; the document is dated today, valued on D, moves no money and sums to nothing; the
 * closed month says what it said; and the closing of the month after it still lands every balance on the rule above.
 *
 * The currencies: the soum and the rouble (two digits), one with no digits after the point and one with three, with
 * a rate of eight digits after the point that is another every day. The amounts: from a few units to more than 2^53
 * minor units. The balances: above zero, below it (a desk and a wallet overdrawn, a client who paid ahead), and of
 * nothing with cents left over.
 */

type Key = string;
const FIRST = "2026-07-27";
const LAST = "2026-12-14";
const MONTH_ENDS = ["2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30"] as const;
/** The digits after the point of each currency of the run. YEN and DIN are not on the list of the product: the test adds them. */
const DIGITS: Record<string, number> = { USD: 2, UZS: 2, RUB: 2, JPY: 0, KWD: 3 };
const FOREIGN = ["UZS", "RUB", "JPY", "KWD"] as const;

const dayPlus = (day: string, days: number): string => {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! + days)).toISOString().slice(0, 10);
};
const noon = (day: string): Date => new Date(`${day}T07:00:00Z`);
/** The first moment of the day after `day` in Tashkent (UTC+5). */
const justAfter = (day: string): Date => new Date(`${day}T19:00:00.000Z`);

/** The model's arithmetic: see the top of the file. `rate` is a decimal text. */
function worth(amount: bigint, rate: string, digits: number): bigint {
  const [whole, fraction = ""] = rate.split(".");
  const rateTop = BigInt(whole + fraction);
  const rateBottom = 10n ** BigInt(fraction.length);
  // amount / 10^digits / (rateTop / rateBottom) * 100 cents
  const top = (amount < 0n ? -amount : amount) * 100n * rateBottom;
  const bottom = 10n ** BigInt(digits) * rateTop;
  const quotient = top / bottom;
  const twiceRest = 2n * (top - quotient * bottom);
  const cents = twiceRest >= bottom ? quotient + 1n : quotient;
  return amount < 0n ? -cents : cents;
}

/** A generator that gives the same run for the same seed. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (from: number, to: number): number => from + Math.floor(next() * (to - from + 1)),
    pick: <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!,
    chance: (share: number): boolean => next() < share,
  };
}

describe("the closing of the month against an independent model", () => {
  /** One server that closes a month right after its last day, and one that waits four days of grace first. */
  const apps = new Map<number, TestApp>();

  beforeAll(async () => {
    for (const grace of [0, 4]) {
      const started = await startTestApp({ monthCloseGraceDays: grace });
      apps.set(grace, started);
      await started.query("INSERT INTO currencies (code, minor_exponent, name_ru, name_uz) VALUES ('JPY', 0, 'Иена', 'Iyena'), ('KWD', 3, 'Динар', 'Dinor') ON CONFLICT DO NOTHING");
    }
  });

  afterAll(async () => {
    for (const started of apps.values()) await started.close();
  });

  for (const [seed, grace] of [
    [1719, 0],
    [31102026, 0],
    [612, 4],
  ] as const) {
    it(`holds over five month-ends of random operations (seed ${seed}, ${grace} days of grace)`, { timeout: 600_000 }, async () => {
      const app = apps.get(grace)!;
      const kit: ReturnType<typeof monthEndKit> = monthEndKit(app);
      const random = generator(seed);

      // -----------------------------------------------------------------------------------------------------------
      // The model

      /** Every movement of an amount the model knows of: the balance, the day it counts from, the amount. */
      const moves: Array<{ key: Key; day: string; amount: bigint }> = [];
      let closedThrough: string | null = null;
      let today = FIRST;
      const move = (key: Key, day: string, amount: bigint) => moves.push({ key, day, amount });
      const held = (key: Key, through: string): bigint => moves.reduce((sum, item) => (item.key === key && item.day <= through ? sum + item.amount : sum), 0n);
      const currencyOf = (key: Key): string => key.split(":").at(-1)!;
      /** The day the cancellation of something dated `day` counts from: its own day while that is open, today otherwise. */
      const undoneOn = (day: string): string => (closedThrough !== null && day <= closedThrough ? today : day);

      /** The rate of a currency on a day: another every day, with eight digits after the point. */
      const rates = new Map<string, string>();
      const rateOf = (currency: string, day: string): string => rates.get(`${currency}:${day}`)!;
      const makeRate = (currency: string, index: number): string => {
        const wobble = String(random.int(0, 99_999_999)).padStart(8, "0");
        if (currency === "UZS") return `${12000 + index * 7 + random.int(-40, 40)}.${wobble}`;
        if (currency === "RUB") return `${random.int(78, 104)}.${wobble}`;
        if (currency === "JPY") return `${random.int(140, 160)}.${wobble}`;
        return `0.${String(random.int(29_000_000, 33_000_000)).padStart(8, "0")}`;
      };

      // -----------------------------------------------------------------------------------------------------------
      // The company

      app.setNow(noon(FIRST));
      const company: Company = await kit.newCompany(`Модель ${seed}`, []);
      await app.query("INSERT INTO company_currencies (company_id, currency_code) VALUES ($1, 'JPY'), ($1, 'KWD') ON CONFLICT DO NOTHING", [company.id]);
      const days: string[] = [];
      for (let day = FIRST; day <= LAST; day = dayPlus(day, 1)) days.push(day);
      for (const [index, day] of days.entries()) {
        for (const currency of FOREIGN) {
          const rate = makeRate(currency, index);
          rates.set(`${currency}:${day}`, rate);
          await kit.rate(company.id, currency, day, rate);
        }
      }
      const category = await kit.newCategory(company, { allowDriver: true, allowOwner: true, scopeTrip: true, proof: "none" });
      const incomeTypeId = await kit.incomeType(company);
      const cityIds = (
        await app.query<{ id: string }>("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент М', 'Toshkent M'), ($1, 'Москва М', 'Moskva M') RETURNING id", [company.id])
      ).map((row) => Number(row.id));
      type Person = Driver & { tripId: number; tripStarted: string };
      const drivers: Person[] = [];
      for (let index = 0; index < 3; index++) {
        const driver = await kit.newDriver(company, `Водитель М${index} ${seed}`);
        const trip = await kit.tripOnRoad(company, driver);
        drivers.push({ ...driver, tripId: trip.id, tripStarted: FIRST });
      }
      const clients: number[] = [];
      for (let index = 0; index < 3; index++) clients.push(await kit.newClient(company, `Клиент М${index} ${seed}`));

      const cashKey = (currency: string): Key => `cash::${currency}`;
      const walletKey = (driver: Person, currency: string): Key => `wallet:${driver.id}:${currency}`;
      const pendingKey = (driver: Person, currency: string): Key => `pending:${driver.id}:${currency}`;
      const debtKey = (clientId: number, currency: string): Key => `debt:${clientId}:${currency}`;

      // -----------------------------------------------------------------------------------------------------------
      // What the journal says, read by queries of the test's own

      type Carried = Map<Key, { amount: bigint; usd: bigint }>;
      const ACCOUNT_PREFIX = "CASE l.account WHEN 'cash' THEN 'cash:' WHEN 'driver_wallet' THEN 'wallet:' || l.driver_id WHEN 'client_receivable' THEN 'debt:' || l.client_id ELSE 'pending:' || l.driver_id END";
      const carried = async (through: string | null, where = "true"): Promise<Carried> => {
        const rows = await app.query<{ key: string; amount: string; usd: string }>(
          `SELECT ${ACCOUNT_PREFIX} || ':' || l.currency_code AS key, sum(l.amount_minor)::text AS amount, sum(l.usd_minor)::text AS usd
             FROM entry_lines l JOIN documents d ON d.id = l.document_id
            WHERE l.company_id = $1 AND l.account IN ('cash', 'driver_wallet', 'client_receivable', 'advance_pending') AND ($2::date IS NULL OR d.doc_date <= $2::date) AND (${where})
            GROUP BY 1`,
          [company.id, through],
        );
        return new Map(rows.map((row) => [row.key, { amount: BigInt(row.amount), usd: BigInt(row.usd) }]));
      };
      /** Every figure of a span of days: each account by every dimension and currency, as text. */
      const figures = async (from: string, through: string): Promise<string> =>
        JSON.stringify(
          await app.query(
            `SELECT l.account, l.currency_code, l.driver_id, l.client_id, l.trip_id, l.truck_id, l.load_id, l.category_id, sum(l.amount_minor)::text AS amount, sum(l.usd_minor)::text AS usd, count(*)::int AS lines
               FROM entry_lines l JOIN documents d ON d.id = l.document_id
              WHERE l.company_id = $1 AND d.doc_date BETWEEN $2::date AND $3::date
              GROUP BY 1, 2, 3, 4, 5, 6, 7, 8 ORDER BY 1, 2, 3, 4, 5, 6, 7, 8`,
            [company.id, from, through],
          ),
        );
      const balancesText = async (through: string): Promise<string> => JSON.stringify([...(await carried(through))].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => [key, value.amount.toString(), value.usd.toString()]));
      /** The months closed so far, each with what it said when it was closed. */
      const frozen: Array<{ from: string; through: string; figures: string; balances: string }> = [];
      const expectFrozen = async (when: string) => {
        for (const month of frozen) {
          expect(await figures(month.from, month.through), `the figures of ${month.through}, ${when}`).toBe(month.figures);
          expect(await balancesText(month.through), `the balances through ${month.through}, ${when}`).toBe(month.balances);
        }
      };

      // -----------------------------------------------------------------------------------------------------------
      // The operations: each sends a request and, when it was taken, writes the movement into the model

      const tally: Record<string, number> = {};
      const count = (what: string) => {
        tally[what] = (tally[what] ?? 0) + 1;
      };
      /** A request: taken (2xx) or refused with a machine code (4xx); a fault of the server fails the run. */
      const sent = async (what: string, response: Response): Promise<boolean> => {
        const text = await response.text();
        expect(response.status, `${what} on ${today}: ${text}`).toBeLessThan(500);
        if (response.status >= 400) expect(JSON.parse(text), what).toEqual({ error: expect.stringMatching(/^[a-z_]+$/) });
        count(`${what}: ${response.status < 300 ? "taken" : JSON.parse(text).error}`);
        return response.status < 300;
      };
      /** About `dollars` dollars of a currency in its minor units, never nothing. */
      const some = (currency: string, dollars: number): bigint => {
        const perDollar = currency === "USD" ? 100 : currency === "UZS" ? 1_250_000 : currency === "RUB" ? 9_000 : currency === "JPY" ? 150 : 310;
        return BigInt(Math.max(1, Math.round(perDollar * dollars * (0.5 + random.next()))) + random.int(0, 99));
      };
      /** A day an operation may be dated: today, or one of the last days that are still open. */
      const openDay = (earliest = FIRST): string => {
        let day = random.chance(0.6) ? today : dayPlus(today, -random.int(1, 4));
        if (closedThrough !== null && day <= closedThrough) day = dayPlus(closedThrough, 1);
        if (day < earliest) day = earliest;
        return day > today ? today : day;
      };

      /** What can be cancelled or corrected later: how, and the movements it made. */
      type Undoable = { what: string; day: string; movements: Array<{ key: Key; amount: bigint }>; cancel: () => Promise<Response>; correct?: (amount: bigint) => Promise<Response>; done: boolean };
      const undoable: Undoable[] = [];

      const contribute = async (currency: string, amount: bigint, day = openDay()) => {
        const id = uuid();
        if (!(await sent("contribution", await postJson(app, "/api/cash/contributions", { id, docDate: day, currency, amountMinor: amount.toString() }, company.owner)))) return;
        move(cashKey(currency), day, amount);
        undoable.push({ what: "contribution", day, movements: [{ key: cashKey(currency), amount }], cancel: () => postJson(app, `/api/cash/documents/${id}/cancel`, undefined, company.owner), done: false });
      };
      const withdraw = async (currency: string, amount: bigint) => {
        const [id, day] = [uuid(), openDay()];
        if (!(await sent("withdrawal", await postJson(app, "/api/cash/withdrawals", { id, docDate: day, currency, amountMinor: amount.toString() }, company.owner)))) return;
        move(cashKey(currency), day, -amount);
        undoable.push({ what: "withdrawal", day, movements: [{ key: cashKey(currency), amount: -amount }], cancel: () => postJson(app, `/api/cash/documents/${id}/cancel`, undefined, company.owner), done: false });
      };
      /** Advances that wait for their driver: [driver, id, currency, amount, the day of the issue]. */
      const waiting: Array<{ driver: Person; id: string; currency: string; amount: bigint; day: string }> = [];
      const issue = async (driver: Person, currency: string, amount: bigint) => {
        const day = openDay();
        const body = kit.advanceBody(driver.id, { docDate: day, currency, amountMinor: amount.toString() });
        if (!(await sent("advance", await kit.postAdvance(company.owner, body)))) return;
        move(cashKey(currency), day, -amount);
        move(pendingKey(driver, currency), day, amount);
        waiting.push({ driver, id: body.id, currency, amount, day });
      };
      const confirmAdvance = async () => {
        if (waiting.length === 0) return;
        const index = random.int(0, waiting.length - 1);
        const advance = waiting[index]!;
        if (random.chance(0.15)) {
          // Taken back instead: the issue is reversed, on its day while that is open.
          if (!(await sent("advance cancelled", await kit.cancelAdvance(company.admin, advance.id)))) return;
          waiting.splice(index, 1);
          move(cashKey(advance.currency), undoneOn(advance.day), advance.amount);
          move(pendingKey(advance.driver, advance.currency), undoneOn(advance.day), -advance.amount);
          return;
        }
        if (!(await sent("advance confirmed", await kit.confirm(advance.driver.cookie, advance.id)))) return;
        waiting.splice(index, 1);
        move(pendingKey(advance.driver, advance.currency), today, -advance.amount);
        move(walletKey(advance.driver, advance.currency), today, advance.amount);
      };
      const giveBack = async (driver: Person, currency: string, amount: bigint) => {
        const day = openDay();
        const body = kit.returnBody({ docDate: day, currency, amountMinor: amount.toString() });
        if (!(await sent("return", await kit.postReturn(company.owner, driver.id, body)))) return;
        move(walletKey(driver, currency), day, -amount);
        move(cashKey(currency), day, amount);
      };
      const spend = async (driver: Person, currency: string, amount: bigint) => {
        const day = openDay(driver.tripStarted);
        const body = kit.expenseBody(category, { docDate: day, currency, amountMinor: amount.toString() });
        if (!(await sent("expense", await kit.postExpense(driver.cookie, body)))) return;
        move(walletKey(driver, currency), day, -amount);
        const entry: Undoable = {
          what: "expense",
          day,
          movements: [{ key: walletKey(driver, currency), amount: -amount }],
          cancel: () => postJson(app, `/api/cash/documents/${current}/cancel`, undefined, company.admin),
          done: false,
        };
        let current = body.documentId;
        const tripId = driver.tripId;
        entry.correct = async (next: bigint) => {
          const id = uuid();
          const response = await putJson(app, `/api/cash/expenses/${body.id}`, { id, docDate: entry.day, categoryId: category, scope: "trip", tripId, currency, amountMinor: next.toString() }, company.admin);
          if (response.status < 300) current = id;
          return response;
        };
        undoable.push(entry);
      };
      const exchange = async (driver: Person, from: string, to: string, dollars: number) => {
        const day = openDay(driver.tripStarted);
        const [given, got] = [some(from, dollars), some(to, dollars)];
        const body = kit.exchangeBody({ docDate: day, fromCurrency: from, fromAmountMinor: given.toString(), toCurrency: to, toAmountMinor: got.toString() });
        if (!(await sent("exchange", await kit.postExchange(driver.cookie, body)))) return;
        move(walletKey(driver, from), day, -given);
        move(walletKey(driver, to), day, got);
      };
      const load = async (driver: Person, clientId: number, currency: string, amount: bigint) => {
        const day = openDay(driver.tripStarted);
        const body = { id: uuid(), documentId: uuid(), clientId, fromCityId: cityIds[0], toCityId: cityIds[1], loadDate: day, currency, amountMinor: amount.toString() };
        if (!(await sent("load", await postJson(app, `/api/trips/${driver.tripId}/loads`, body, company.owner)))) return;
        move(debtKey(clientId, currency), day, amount);
      };
      const pay = async (clientId: number, received: string, amount: bigint, settled?: { currency: string; amount: bigint }) => {
        const day = openDay();
        const body = {
          id: uuid(),
          documentId: uuid(),
          clientId,
          incomeTypeId,
          docDate: day,
          receivedCurrency: received,
          receivedAmountMinor: amount.toString(),
          ...(settled ? { settledCurrency: settled.currency, settledAmountMinor: settled.amount.toString() } : {}),
        };
        if (!(await sent(settled ? "payment in another currency" : "payment", await postJson(app, "/api/payments", body, company.owner)))) return;
        const closes = settled ?? { currency: received, amount };
        move(cashKey(received), day, amount);
        move(debtKey(clientId, closes.currency), day, -closes.amount);
        undoable.push({
          what: "payment",
          day,
          movements: [
            { key: cashKey(received), amount },
            { key: debtKey(clientId, closes.currency), amount: -closes.amount },
          ],
          cancel: () => postJson(app, `/api/payments/${body.id}/cancel`, undefined, company.owner),
          done: false,
        });
      };
      const openWallet = async (driver: Person, currency: string, amount: bigint, day: string) => {
        const body = kit.walletBody(driver.id, { docDate: day, currency, amountMinor: amount.toString() });
        if (await sent("opening wallet", await kit.postWallet(company.admin, body))) move(walletKey(driver, currency), day, amount);
      };
      const openDebt = async (clientId: number, currency: string, amount: bigint, day: string) => {
        const body = kit.debtBody(clientId, { docDate: day, loadDate: dayPlus(day, -random.int(0, 40)), currency, amountMinor: amount.toString() });
        if (await sent("opening debt", await kit.postDebt(company.admin, body))) move(debtKey(clientId, currency), day, amount);
      };
      const openCash = async (currency: string, amount: bigint, day: string) => {
        if (await sent("opening cash", await postJson(app, "/api/cash/opening", { id: uuid(), docDate: day, currency, amountMinor: amount.toString() }, company.admin))) move(cashKey(currency), day, amount);
      };
      /** The driver closes his trip, the owner confirms it (the wallet is revalued at the rate of today), and he sets out again. */
      const confirmTrip = async (driver: Person) => {
        if (!(await sent("trip closed", await kit.closeFor(company.owner, driver.tripId)))) return;
        if (!(await sent("trip confirmed", await kit.confirmTripAs(company.owner, driver.tripId)))) return;
        const trip = await kit.tripOnRoad(company, driver);
        driver.tripId = trip.id;
        driver.tripStarted = today;
      };
      const undo = async () => {
        const open = undoable.filter((entry) => !entry.done);
        if (open.length === 0) return;
        // Now and then something of a month long closed, not only of the last days.
        const entry = random.chance(0.5) ? open[random.int(0, Math.min(open.length - 1, 5))]! : random.pick(open);
        if (entry.correct && random.chance(0.5)) {
          const old = entry.movements[0]!;
          const next = (old.amount < 0n ? -old.amount : old.amount) + BigInt(random.int(1, 500));
          const wasClosed = closedThrough !== null && entry.day <= closedThrough;
          if (!(await sent(`${entry.what} corrected${wasClosed ? " (closed month)" : ""}`, await entry.correct(next)))) return;
          move(old.key, undoneOn(entry.day), -old.amount);
          // The new document: on the day of the old one while that is open, today otherwise.
          entry.day = undoneOn(entry.day);
          entry.movements = [{ key: old.key, amount: -next }];
          move(old.key, entry.day, -next);
          return;
        }
        const wasClosed = closedThrough !== null && entry.day <= closedThrough;
        if (!(await sent(`${entry.what} cancelled${wasClosed ? " (closed month)" : ""}`, await entry.cancel()))) return;
        entry.done = true;
        for (const movement of entry.movements) move(movement.key, undoneOn(entry.day), -movement.amount);
      };

      const anyCurrency = (): string => random.pick(["USD", "UZS", "UZS", "RUB", "RUB", "JPY", "KWD"]);
      const anyOperation = async () => {
        const driver = random.pick(drivers);
        const clientId = random.pick(clients);
        const currency = anyCurrency();
        const roll = random.next();
        if (roll < 0.1) return contribute(currency, some(currency, 4000));
        if (roll < 0.14) return withdraw(currency, some(currency, 2500));
        if (roll < 0.26) return issue(driver, currency, some(currency, 600));
        if (roll < 0.38) return confirmAdvance();
        if (roll < 0.44) return giveBack(driver, currency, some(currency, 150));
        if (roll < 0.6) return spend(driver, currency, some(currency, 80));
        if (roll < 0.66) return exchange(driver, currency, random.pick(["USD", "UZS", "RUB", "JPY", "KWD"].filter((code) => code !== currency)), 100);
        if (roll < 0.74) return load(driver, clientId, currency, some(currency, 1500));
        if (roll < 0.82) return pay(clientId, currency, some(currency, 700));
        if (roll < 0.87) {
          // Paid in one currency for a debt in another: what was received, and how much of the debt it closes.
          const debt = random.pick(["USD", "UZS", "RUB", "JPY", "KWD"].filter((code) => code !== currency));
          return pay(clientId, currency, some(currency, 500), { currency: debt, amount: some(debt, 500) });
        }
        if (roll < 0.91) return confirmTrip(driver);
        return undo();
      };

      // -----------------------------------------------------------------------------------------------------------
      // The closing of a month, and what must be true right after it

      const isBalance = (key: Key): boolean => !key.startsWith("pending:");
      const check = async (day: string, documentId: string | null, before: Carried, laterRevalued: Map<Key, string>) => {
        expect(await kit.closedThrough(company.id), `closed through, after ${day}`).toBe(day);
        const now = await carried(day);
        const keys = new Set<Key>([...moves.map((item) => item.key), ...now.keys()]);
        const changed = new Map<Key, bigint>();
        for (const key of keys) {
          const [currency, amount] = [currencyOf(key), held(key, day)];
          const journal = now.get(key) ?? { amount: 0n, usd: 0n };
          expect(journal.amount, `${key} through ${day}: the amount`).toBe(amount);
          if (!isBalance(key)) {
            // An advance on its way is not revalued; one that holds nothing carries nothing.
            if (amount === 0n) expect(journal.usd, `${key} through ${day}: an advance account of nothing carries nothing`).toBe(0n);
            continue;
          }
          const target = currency === "USD" ? amount : worth(amount, rateOf(currency, day), DIGITS[currency]!);
          expect(journal.usd, `${key} through ${day}: ${amount} at ${currency === "USD" ? 1 : rateOf(currency, day)}`).toBe(target);
          const was = before.get(key)?.usd ?? 0n;
          if (currency !== "USD" && target !== was) changed.set(key, target - was);
        }
        // The document: a line of no amount per balance that changed, and the exchange difference of the company for the rest.
        const lines = documentId === null ? [] : await app.query<{ key: string | null; account: string; currency: string; amount: string; usd: string; trip: string | null }>(
          `SELECT CASE WHEN l.account = 'fx_difference' THEN NULL ELSE ${ACCOUNT_PREFIX} || ':' || l.currency_code END AS key, l.account, l.currency_code AS currency, l.amount_minor::text AS amount, l.usd_minor::text AS usd, l.trip_id::text AS trip
             FROM entry_lines l WHERE l.document_id = $1 ORDER BY l.id`,
          [documentId],
        );
        const balanceLines = lines.filter((line) => line.key !== null);
        expect(new Map(balanceLines.map((line) => [line.key!, BigInt(line.usd)])), `the lines of the closing of ${day}`).toEqual(changed);
        expect(balanceLines.length, "one line per balance").toBe(changed.size);
        for (const line of balanceLines) expect(line.amount, "a line of a revaluation moves no money").toBe("0");
        if (changed.size > 0) {
          const total = [...changed.values()].reduce((sum, value) => sum + value, 0n);
          const difference = lines.filter((line) => line.key === null);
          if (total === 0n) expect(difference).toEqual([]);
          else expect(difference).toEqual([{ key: null, account: "fx_difference", currency: "USD", amount: (-total).toString(), usd: (-total).toString(), trip: null }]);
          const head = await app.query<{ kind: string; day: string; valued: string }>("SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE id = $1", [documentId]);
          expect(head).toEqual([{ kind: "revaluation", day, valued: day }]);
        } else expect(documentId, "nothing differs: no document").toBeNull();
        // Nothing is counted twice: a balance the run changed that was revalued on a later day already.
        for (const [key, laterDay] of laterRevalued) {
          if (!changed.has(key)) continue;
          const through = (await carried(laterDay)).get(key)!;
          expect(through.amount, `${key} through ${laterDay}`).toBe(held(key, laterDay));
          expect(through.usd, `${key}: revalued on ${laterDay} before the late closing of ${day}`).toBe(worth(through.amount, rateOf(currencyOf(key), laterDay), DIGITS[currencyOf(key)]!));
          count("revalued once more after a late closing");
        }
        expect(await app.query("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [company.id]), "documents that do not balance").toEqual([]);
        await expectFrozen(`right after the closing of ${day}`);
        frozen.push({ from: frozen.length === 0 ? "0001-01-01" : dayPlus(frozen.at(-1)!.through, 1), through: day, figures: await figures(frozen.length === 0 ? "0001-01-01" : dayPlus(frozen.at(-1)!.through, 1), day), balances: await balancesText(day) });
        closedThrough = day;
        repeats.set(dayPlus(today, 2), day);
        if (frozen.length === 1) repeats.set(dayPlus(today, 5), day);
      };
      /** The balances an ordinary revaluation dated after `day` has counted, each with the latest such day. */
      const revaluedAfter = async (day: string): Promise<Map<Key, string>> =>
        new Map(
          (
            await app.query<{ key: string; day: string }>(
              `SELECT ${ACCOUNT_PREFIX} || ':' || l.currency_code AS key, to_char(max(d.doc_date), 'YYYY-MM-DD') AS day
                 FROM entry_lines l JOIN documents d ON d.id = l.document_id
                WHERE l.company_id = $1 AND d.kind = 'revaluation' AND d.doc_date > $2::date AND l.account IN ('cash', 'driver_wallet', 'client_receivable')
                GROUP BY 1`,
              [company.id, day],
            )
          ).map((row) => [row.key, row.day]),
        );
      const closeBy = async (day: string, how: "timer" | "late" | "hand" | "no rate") => {
        const before = await carried(day);
        const later = await revaluedAfter(day);
        if (how === "hand") {
          // The admin, at noon of the last day itself.
          expect(today).toBe(day);
          const ran = await kit.run(company, day);
          expect(ran.outcome.status).toBe("closed");
          await check(day, (ran.outcome as { documentId: string | null }).documentId, before, later);
          // Nothing more is dated that day, by anybody.
          await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: day, currency: "USD", amountMinor: "100" }, company.owner), 409, "period_closed");
          await kit.refused(await kit.postExpense(drivers[0]!.cookie, kit.expenseBody(category, { docDate: day })), 409, "period_closed");
          // Not even a second revaluation of it: that waits for tomorrow.
          await kit.refused(await kit.postRepeat(company.admin, day), 409, "period_closed");
          return;
        }
        if (how === "no rate") {
          // The soum has no rate of the day and the bank is down: the month waits, whatever the rate of the day before.
          await app.query("DELETE FROM rates WHERE company_id = $1 AND currency_code = 'UZS' AND day = $2", [company.id, day]);
          const waits = await kit.tick(company);
          const holdsSoums = [...before].some(([key, value]) => isBalance(key) && currencyOf(key) === "UZS" && value.amount !== 0n);
          if (holdsSoums) {
            expect(waits).toEqual([{ status: "no_rate", day, currencies: ["UZS"] }]);
            expect(await kit.closedThrough(company.id)).toBe(closedThrough);
          }
          await kit.rate(company.id, "UZS", day, rateOf("UZS", day));
          if (!holdsSoums) {
            await check(day, (waits[0] as { documentId: string | null }).documentId, before, later);
            return;
          }
        }
        const outcomes = await kit.tick(company);
        expect(outcomes[0], `the timer, for ${day}`).toMatchObject({ status: "closed", day });
        await check(day, (outcomes[0] as { documentId: string | null }).documentId, before, later);
      };

      // -----------------------------------------------------------------------------------------------------------
      // A wrong rate: the admin corrects the rate of a closed day and revalues that day again

      /** The rates of closed days as the admin has corrected them since (the closing itself went at the first ones). */
      const corrected = new Map<string, string>();
      const valuedThrough = async (day: string): Promise<Carried> => carried(null, `d.doc_date <= '${day}'::date OR (d.kind = 'revaluation' AND d.value_date <= '${day}'::date)`);
      const countedSince = async (day: string): Promise<Set<Key>> =>
        new Set(
          (
            await app.query<{ key: string }>(
              `SELECT DISTINCT ${ACCOUNT_PREFIX} || ':' || l.currency_code AS key
                 FROM entry_lines l JOIN documents d ON d.id = l.document_id
                WHERE l.company_id = $1 AND d.kind = 'revaluation' AND d.doc_date > $2::date AND d.value_date > $2::date AND l.account IN ('cash', 'driver_wallet', 'client_receivable')`,
              [company.id, day],
            )
          ).map((row) => row.key),
        );
      const repeat = async (day: string) => {
        expect(closedThrough).toBe(day);
        // Two currencies get another rate of that day, typed by the admin where he types every rate.
        for (const currency of [random.pick(["UZS", "RUB"]), random.pick(["JPY", "KWD"])]) {
          const rate = makeRate(currency, days.indexOf(day) + random.int(-30, 30));
          const response = await putJson(app, "/api/rates", { currency, day, unitsPerUsd: rate }, company.admin);
          expect(response.status, await response.clone().text()).toBe(200);
          corrected.set(`${currency}:${day}`, rate);
        }
        const [before, counted] = [await valuedThrough(day), await countedSince(day)];
        const documents = async () => (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM documents WHERE company_id = $1", [company.id]))[0]!.n;
        const had = await documents();
        const id = uuid();
        const response = await kit.postRepeat(company.admin, day, id);
        expect([200, 201], await response.clone().text()).toContain(response.status);
        const after = await valuedThrough(day);
        let moved = 0;
        for (const key of new Set<Key>([...moves.map((item) => item.key), ...after.keys()])) {
          const currency = currencyOf(key);
          const [was, is] = [before.get(key)?.usd ?? 0n, after.get(key)?.usd ?? 0n];
          if (!isBalance(key) || currency === "USD" || counted.has(key)) {
            expect(is, `${key}: the repeat of ${day} leaves it alone`).toBe(was);
            continue;
          }
          expect(is, `${key}: valued through ${day} at the corrected rate`).toBe(worth(held(key, day), corrected.get(`${currency}:${day}`) ?? rateOf(currency, day), DIGITS[currency]!));
          if (is !== was) moved++;
        }
        if (response.status === 201) {
          expect(moved).toBeGreaterThan(0);
          expect(await documents()).toBe(had + 1);
          expect(await app.query("SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE id = $1", [id])).toEqual([{ kind: "revaluation", day: today, valued: day }]);
          expect(await app.query("SELECT sum(usd_minor)::text AS usd, count(*) FILTER (WHERE amount_minor <> 0 AND account <> 'fx_difference')::int AS money FROM entry_lines WHERE document_id = $1", [id])).toEqual([{ usd: "0", money: 0 }]);
          count("repeat: written");
        } else {
          expect(moved).toBe(0);
          expect(await documents()).toBe(had);
          count("repeat: nothing differs");
        }
        // The same request again writes nothing; the closed month says what it said.
        const again = await kit.postRepeat(company.admin, day, id);
        expect(again.status).toBe(200);
        expect(await documents()).toBe(response.status === 201 ? had + 1 : had);
        await expectFrozen(`after the repeat of ${day}`);
        // No other day is revalued again, and nobody but the admin does it.
        if (frozen.length > 1) await kit.refused(await kit.postRepeat(company.admin, frozen.at(-2)!.through), 409, "already_closed");
        await kit.refused(await kit.postRepeat(company.owner, day), 403, "forbidden");
      };
      /** The days a closed day is revalued again on (the day of the repeat, and the closed day it is about): two and, for the first month, five days after it was closed. */
      const repeats = new Map<string, string>();

      // -----------------------------------------------------------------------------------------------------------
      // The run

      // The books begin: opening balances of every kind, one of them beyond 2^53 minor units, and a client who had paid ahead.
      await openCash("UZS", 1_500_000_000_00n, FIRST);
      await openCash("JPY", 900_000_000_000_000_000n, FIRST);
      await openCash("KWD", 123_456_789n, FIRST);
      for (const driver of drivers) await openWallet(driver, random.pick(FOREIGN), some("UZS", 300), FIRST);
      await openDebt(clients[0]!, "UZS", 36_000_000_00n, FIRST);
      await openDebt(clients[1]!, "RUB", 250_000_00n, FIRST);
      await openDebt(clients[1]!, "KWD", 9_007_199_254_740_993n, FIRST);
      await pay(clients[2]!, "UZS", 5_000_000_00n);
      await pay(clients[2]!, "JPY", 9_007_199_254_740_993n);
      // A wallet that will hold nothing and still carry cents: money in at the rate of one day, out at the rate of another.
      await openWallet(drivers[0]!, "KWD", 1_000_000n, FIRST);

      const modes: Array<"timer" | "late" | "hand" | "no rate"> = ["timer", "late", "hand", "no rate", "late"];
      let lateFor: { day: string; until: string } | null = null;
      /** A month the timer is to close: on the first turn after the days of grace that follow its last day. */
      let byTimer: { day: string; mode: "timer" | "no rate"; after: string } | null = null;
      for (const day of days) {
        today = day;
        app.setNow(noon(day));
        if (repeats.has(day)) await repeat(repeats.get(day)!);
        if (day === dayPlus(FIRST, 2)) await giveBack(drivers[0]!, "KWD", 1_000_000n);
        const monthIndex = MONTH_ENDS.indexOf(day as (typeof MONTH_ENDS)[number]);
        const mode = monthIndex === -1 ? null : modes[monthIndex]!;
        const operations = random.int(3, 6);
        for (let index = 0; index < operations; index++) {
          if (mode === "hand" && index === 2) await closeBy(day, "hand");
          await anyOperation();
        }
        if (lateFor !== null && day === lateFor.until) {
          // The server comes back days after the month ended: trips were confirmed and clients paid meanwhile.
          await closeBy(lateFor.day, "late");
          lateFor = null;
        }
        if (mode === "timer" || mode === "no rate") byTimer = { day, mode, after: dayPlus(day, grace) };
        if (mode === "late") {
          // Make sure something is revalued in between: a trip of every driver is confirmed on the days that follow.
          lateFor = { day, until: dayPlus(day, grace + random.int(3, 5)) };
        }
        if (lateFor !== null && day > lateFor.day && day < lateFor.until) for (const driver of drivers) if (random.chance(0.6)) await confirmTrip(driver);
        if (byTimer !== null) {
          // The first moment of the next day: a day of grace (the timer leaves the month open, and so do the forms), or the day the month is closed.
          app.setNow(justAfter(day));
          if (day < byTimer.after) {
            expect(await kit.tick(company), `the timer on ${dayPlus(day, 1)}`).toEqual([{ status: "in_grace", day: byTimer.day, autoFrom: dayPlus(byTimer.day, grace + 1) }]);
            expect(await kit.closedThrough(company.id)).toBe(closedThrough);
            count("in grace");
            // A trip confirmed in the days of grace: its wallet is revalued on a day after the one the closing will be dated.
            if (random.chance(0.5)) {
              today = dayPlus(day, 1);
              await confirmTrip(random.pick(drivers));
            }
          } else {
            today = dayPlus(day, 1);
            await closeBy(byTimer.day, byTimer.mode);
            byTimer = null;
          }
        }
        if (random.chance(0.2)) await expectFrozen(`on ${day}`);
      }
      expect(frozen.map((month) => month.through)).toEqual([...MONTH_ENDS]);
      await expectFrozen("at the end");

      // Every account of the journal sums to nothing in dollars, and the model and the journal agree on every balance to this day.
      expect((await app.query<{ usd: string }>("SELECT COALESCE(sum(usd_minor), 0)::text AS usd FROM entry_lines WHERE company_id = $1", [company.id]))[0]!.usd).toBe("0");
      const final = await carried(null);
      for (const key of new Set<Key>([...moves.map((item) => item.key), ...final.keys()])) expect(final.get(key)?.amount ?? 0n, `${key} at the end`).toBe(held(key, LAST));
      // An opening balance put nothing on an account of income, of an expense or of an exchange difference.
      expect(
        await app.query(
          `SELECT DISTINCT l.account FROM entry_lines l JOIN documents d ON d.id = l.document_id LEFT JOIN documents t ON t.id = d.reverses_document_id
            WHERE l.company_id = $1 AND (d.kind = 'opening_balance' OR t.kind = 'opening_balance') AND l.account NOT IN ('cash', 'driver_wallet', 'client_receivable', 'owner_equity')`,
          [company.id],
        ),
      ).toEqual([]);

      // The run did what it says it did: every kind of thing happened, and more than once.
      for (const what of ["contribution: taken", "advance: taken", "advance confirmed: taken", "return: taken", "expense: taken", "exchange: taken", "load: taken", "payment: taken", "payment in another currency: taken", "trip confirmed: taken"]) {
        expect(tally[what] ?? 0, `${what}\n${JSON.stringify(tally, null, 1)}`).toBeGreaterThan(3);
      }
      expect(Object.keys(tally).filter((what) => what.includes("(closed month): taken")).length, JSON.stringify(tally, null, 1)).toBeGreaterThan(0);
      expect(tally["revalued once more after a late closing"] ?? 0, JSON.stringify(tally, null, 1)).toBeGreaterThan(0);
      expect(tally["repeat: written"] ?? 0, JSON.stringify(tally, null, 1)).toBeGreaterThan(3);
      // Two months went by the timer: with days of grace it found each in its grace on every one of them.
      expect(tally["in grace"] ?? 0).toBe(2 * grace);
      console.log(`seed ${seed}:`, JSON.stringify(tally, null, 1));
    });
  }
});
