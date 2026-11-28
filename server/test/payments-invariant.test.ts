import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { NOON, paymentsKit, type Company, type LoadBody, type PaymentBody, type PaymentPage } from "./helpers/payments.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The invariant of the allocations under a long random run of everything a person can do: loads and payments in
 * several currencies, corrections of both, cancellations of both, manual allocations. After every step, for every
 * client and currency: what is left unpaid of the loads that stand, minus what is left unallocated of the payments
 * that stand, is the debt of the client in the journal; the journal sums to zero; no allocation exceeds either side.
 * And no step is ever answered with a fault: a refusal is a 4xx with a code.
 */
describe("the invariant of payments and allocations", () => {
  let app: TestApp;
  let kit: ReturnType<typeof paymentsKit>;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = paymentsKit(app);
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

  const DAYS = ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26"];
  const CURRENCIES = ["USD", "UZS", "RUB"] as const;
  /** A rate for every day, so that every revaluation has something to do. */
  const RATES = DAYS.flatMap((day, index) => [
    ["UZS", day, String(12000 + index * 70)],
    ["RUB", day, String(95 + index * 0.75)],
  ]) as Array<[string, string, string]>;
  /** About a thousand dollars in the minor units of a currency. */
  const SCALE: Record<string, number> = { USD: 1, UZS: 12500, RUB: 100 };

  for (const seed of [20261126, 7]) {
    it(`holds after each of 150 random operations (seed ${seed})`, { timeout: 180_000 }, async () => {
      const next = random(seed);
      const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
      const chance = (probability: number) => next() < probability;
      /** Between 50.00 and 2 000.00 dollars' worth, in whole units of the currency. */
      const amount = (currency: string) => String((50 + Math.floor(next() * 1950)) * SCALE[currency]! * 100);

      const company: Company = await kit.newCompany(`Random ${seed}`, RATES);
      const trip = await kit.startedTrip(company);
      type LiveLoad = LoadBody & { cancelled: boolean };
      type LivePayment = PaymentBody & { cancelled: boolean };
      const loads: LiveLoad[] = [];
      const payments: LivePayment[] = [];
      const standing = <Item extends { cancelled: boolean }>(items: Item[]): Item[] => items.filter((item) => !item.cancelled);
      const done: Record<string, number> = {};
      const refusals: Record<string, number> = {};

      /** The answer of a step: written (2xx), or refused with a code the step may be refused with. Never a fault. */
      const settle = async (name: string, response: Response, allowed: readonly string[] = []): Promise<boolean> => {
        const body = (await response.json()) as { error?: string };
        if (response.ok) {
          done[name] = (done[name] ?? 0) + 1;
          return true;
        }
        expect(response.status, `${name}: ${JSON.stringify(body)}`).toBeLessThan(500);
        expect(allowed, `${name} was refused with ${body.error}`).toContain(body.error);
        refusals[`${name}: ${body.error}`] = (refusals[`${name}: ${body.error}`] ?? 0) + 1;
        return false;
      };

      const settledOf = (currency: string) => {
        // A payment in another currency than the debt, now and then.
        if (!chance(0.3)) return {};
        const settledCurrency = pick(CURRENCIES.filter((code) => code !== currency));
        return { settledCurrency, settledAmountMinor: amount(settledCurrency) };
      };

      const steps: Record<string, () => Promise<void>> = {
        async load() {
          const currency = pick(CURRENCIES);
          const body = kit.loadBody(company, { clientId: pick(company.clients), loadDate: pick(DAYS), currency, amountMinor: amount(currency) });
          if (await settle("load", await kit.postLoad(company.owner, trip, body))) loads.push({ ...body, cancelled: false });
        },
        async editLoad() {
          const load = pick(standing(loads));
          if (!load) return;
          const currency = chance(0.2) ? pick(CURRENCIES) : load.currency;
          const changes = { currency, amountMinor: amount(currency), loadDate: chance(0.3) ? pick(DAYS) : load.loadDate };
          const { cancelled: _cancelled, ...body } = load;
          const edit = kit.loadEdit(body, changes);
          if (await settle("editLoad", await kit.putLoad(company.owner, load.id, edit))) Object.assign(load, changes, { documentId: edit.documentId });
        },
        async cancelLoad() {
          const load = pick(standing(loads));
          if (!load) return;
          if (await settle("cancelLoad", await kit.cancelLoad(company.owner, load.id))) load.cancelled = true;
        },
        async pay() {
          const receivedCurrency = pick(CURRENCIES);
          const body = kit.paymentBody(company, { clientId: pick(company.clients), incomeTypeId: pick(company.incomeTypes), docDate: pick(DAYS), receivedCurrency, receivedAmountMinor: amount(receivedCurrency), ...settledOf(receivedCurrency) });
          if (await settle("pay", await kit.postPayment(company.owner, body))) payments.push({ ...body, cancelled: false });
        },
        async editPayment() {
          const payment = pick(standing(payments));
          if (!payment) return;
          const receivedCurrency = chance(0.2) ? pick(CURRENCIES) : payment.receivedCurrency;
          const { settledCurrency: _currency, settledAmountMinor: _amount, cancelled: _cancelled, ...bare } = payment;
          const changed: PaymentBody = {
            ...bare,
            clientId: chance(0.2) ? pick(company.clients) : payment.clientId,
            docDate: chance(0.3) ? pick(DAYS) : payment.docDate,
            incomeTypeId: pick(company.incomeTypes),
            receivedCurrency,
            receivedAmountMinor: amount(receivedCurrency),
            ...settledOf(receivedCurrency),
          };
          const edit = kit.paymentEdit(changed);
          if (await settle("editPayment", await kit.putPayment(company.owner, payment.id, edit))) {
            delete payment.settledCurrency;
            delete payment.settledAmountMinor;
            Object.assign(payment, changed, { documentId: edit.documentId });
          }
        },
        async cancelPayment() {
          const payment = pick(standing(payments));
          if (!payment) return;
          if (await settle("cancelPayment", await kit.cancelPayment(company.owner, payment.id))) payment.cancelled = true;
        },
        async allocate() {
          const payment = pick(standing(payments));
          if (!payment) return;
          // Among every load the payment may go to, paid or not: a few of them, each with a part of what is left of the payment.
          const page = await kit.ok<PaymentPage>(await get(app, `/api/payments/${payment.id}?paid=1`, company.owner));
          let left = BigInt(page.payment.settledAmountMinor);
          const allocations: Array<{ loadId: string; amountMinor: string }> = [];
          for (const load of page.loads) {
            if (left === 0n || !chance(0.5)) continue;
            const most = BigInt(load.amountMinor) < left ? BigInt(load.amountMinor) : left;
            const part = chance(0.5) ? most : (most * BigInt(1 + Math.floor(next() * 99))) / 100n;
            if (part === 0n) continue;
            allocations.push({ loadId: load.id, amountMinor: part.toString() });
            left -= part;
          }
          await settle(allocations.length === 0 ? "clearAllocation" : "allocate", await kit.putAllocations(company.owner, payment.id, allocations));
        },
        async wrong() {
          // What must be refused, among the rest: more than the payment, more than a load, a load of another client.
          const payment = pick(standing(payments));
          const load = pick(standing(loads));
          if (!payment || !load) return;
          const tooMuch = (BigInt(load.amountMinor) + 1n).toString();
          await settle("wrong", await kit.putAllocations(company.owner, payment.id, [{ loadId: load.id, amountMinor: tooMuch }]), ["allocation_exceeds_load", "allocation_exceeds_payment", "load_mismatch"]);
          const { cancelled: _cancelled, ...body } = payment;
          await settle("wrong", await kit.postPayment(company.owner, { ...body, id: uuid(), receivedAmountMinor: "1" }), ["id_conflict"]);
        },
      };
      // Loads and payments most often; the rest often enough to matter.
      const menu = ["load", "load", "load", "pay", "pay", "pay", "editLoad", "editLoad", "editPayment", "editPayment", "cancelLoad", "cancelPayment", "allocate", "allocate", "wrong"];

      for (let step = 0; step < 150; step++) {
        const name = step < 6 ? (step % 2 === 0 ? "load" : "pay") : pick(menu);
        await steps[name]!();
        await kit.checkInvariant(company.id);
      }

      // The run did all of what it set out to do, and what it knows of the loads is what the server says of them.
      for (const name of ["load", "pay", "editLoad", "editPayment", "cancelLoad", "cancelPayment", "allocate"]) expect(done[name] ?? 0, `${name}: ${JSON.stringify({ done, refusals })}`).toBeGreaterThan(0);
      expect(Object.keys(refusals).every((key) => key.startsWith("wrong: ")), JSON.stringify(refusals)).toBe(true);
      const served = await kit.loadsOf(company, trip);
      expect(served.map((load) => [load.id, load.currency, load.amountMinor]).sort()).toEqual(
        standing(loads)
          .map((load) => [load.id, load.currency, load.amountMinor])
          .sort(),
      );
      for (const load of served) expect(BigInt(load.paidMinor) <= BigInt(load.amountMinor), load.id).toBe(true);
      // What the list of debts says of every client and currency is what the journal says.
      const list = await kit.debts(company);
      for (const debt of list.debts) {
        expect((await kit.receivable(company.id, debt.client.id))[debt.currency]).toEqual([debt.balanceMinor, debt.usdMinor]);
        expect(BigInt(debt.accruedMinor) - BigInt(debt.paidMinor), `${debt.client.id} ${debt.currency}`).toBe(BigInt(debt.balanceMinor));
      }
      expect(await app.query("SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND kind = 'revaluation'", [company.id])).not.toEqual([{ n: 0 }]);
    });
  }
});
