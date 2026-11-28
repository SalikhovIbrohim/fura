import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revaluationId } from "../src/payments.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { insertLoad, uuid } from "./helpers/journal.js";
import { NOON, TODAY, paymentsKit, type ClientDebt, type Company, type Debts, type LoadBody, type Payment, type PaymentBody, type PaymentPage } from "./helpers/payments.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";
import pg from "pg";

const NIL = "00000000-0000-0000-0000-000000000000";

describe("payments and debts of clients", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let kit: ReturnType<typeof paymentsKit>;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    kit = paymentsKit(app);
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  const documentsOf = (companyId: number) => app.query<{ id: string; kind: string; day: string; hidden: boolean }>("SELECT id, kind, to_char(doc_date, 'YYYY-MM-DD') AS day, hidden_at IS NOT NULL AS hidden FROM documents WHERE company_id = $1 ORDER BY seq", [companyId]);

  describe("the worked example of the data model: a debt in soums paid in dollars", () => {
    it("revalues the debt on the day of the payment, then writes the payment; the debt is nothing in soums and nothing in dollars; a retry changes nothing", async () => {
      // The load is accrued at 12 000, the payment comes on a day with the rate 12 500.
      const company = await kit.newCompany("Worked", [
        ["UZS", "2026-11-20", "12000"],
        ["UZS", "2026-11-26", "12500"],
      ]);
      const trip = await kit.startedTrip(company);
      const [client] = company.clients as [number];
      // 40 000 000.00 UZS at 12 000: the client owes 3 333.33 dollars.
      const load = await kit.addLoad(company, trip, { loadDate: "2026-11-20", currency: "UZS", amountMinor: "4000000000" });
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["4000000000", "333333"] });

      // 3 150.00 dollars come for the whole debt.
      const body = kit.paymentBody(company, { receivedCurrency: "USD", receivedAmountMinor: "315000", settledCurrency: "UZS", settledAmountMinor: "4000000000" });
      const payment = (await kit.ok<{ payment: Payment }>(await kit.postPayment(company.owner, body), 201)).payment;

      // First the revaluation: 40 000 000.00 at 12 500 are 3 200.00, the debt is carried at 3 333.33: 133.33 down.
      expect(await kit.linesOf(revaluationId(body.documentId))).toEqual([
        { account: "client_receivable", currency: "UZS", amount: "0", rate: "12500.00000000", usd: "-13333", client, load: null },
        { account: "fx_difference", currency: "USD", amount: "13333", rate: "1.00000000", usd: "13333", client: null, load: null },
      ]);
      // Then the payment: cash +3 150.00, the debt -3 200.00, the exchange difference +50.00.
      expect(await kit.linesOf(body.documentId)).toEqual([
        { account: "cash", currency: "USD", amount: "315000", rate: "1.00000000", usd: "315000", client: null, load: null },
        { account: "client_receivable", currency: "UZS", amount: "-4000000000", rate: "12500.00000000", usd: "-320000", client, load: null },
        { account: "fx_difference", currency: "USD", amount: "5000", rate: "1.00000000", usd: "5000", client: null, load: null },
      ]);
      // In the order of the data model: the accrual, the revaluation, the payment.
      expect((await documentsOf(company.id)).map((document) => [document.kind, document.day])).toEqual([
        ["load_accrual", "2026-11-20"],
        ["revaluation", TODAY],
        ["client_payment", TODAY],
      ]);
      // The debt of the client: nothing in soums and nothing in dollars.
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.debtLine(company, client, "UZS")).toBeUndefined();
      expect((await kit.debtOf(company, client)).currencies.map(({ loads: _loads, payments: _payments, ...figures }) => figures)).toEqual([
        { currency: "UZS", accruedMinor: "4000000000", paidMinor: "4000000000", balanceMinor: "0", usdMinor: "0", unallocatedMinor: "0" },
      ]);
      expect(payment).toEqual({
        id: body.id,
        documentId: body.documentId,
        docDate: TODAY,
        client: { id: client, name: "Клиент Один" },
        incomeType: { id: company.incomeTypes[0], nameRu: "Наличные", nameUz: "Naqd pul" },
        receivedCurrency: "USD",
        receivedAmountMinor: "315000",
        settledCurrency: "UZS",
        settledAmountMinor: "4000000000",
        usdMinor: "315000",
        fxUsdMinor: "5000",
        allocatedMinor: "4000000000",
        unallocatedMinor: "0",
        allocations: [{ loadId: load.id, amountMinor: "4000000000" }],
        hiddenAt: null,
      });
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "4000000000"]]);
      // The cash desk has the dollars, and the exchange difference of the company is 183.33 dollars of loss.
      const cash = await kit.ok<{ balances: Array<{ currency: string; amountMinor: string; hasMovements: boolean }> }>(await get(app, "/api/cash", company.owner));
      expect(cash.balances.filter((balance) => balance.hasMovements).map((balance) => [balance.currency, balance.amountMinor])).toEqual([["USD", "315000"]]);
      expect(await app.query("SELECT sum(usd_minor)::int AS fx FROM entry_lines WHERE company_id = $1 AND account = 'fx_difference' AND trip_id IS NULL", [company.id])).toEqual([{ fx: 18333 }]);

      // The same request again: answered with what is there, and nothing is written. Not even a second revaluation.
      const before = await kit.everything(company.id);
      for (const cookie of [company.owner, company.admin]) {
        expect((await kit.ok<{ payment: Payment }>(await kit.postPayment(cookie, body), 200)).payment).toEqual(payment);
      }
      expect(await kit.everything(company.id)).toEqual(before);
      await kit.checkInvariant(company.id);
    });

    it("a part of such a debt: the revaluation is of the whole balance, the payment takes off its part at the rate of the day", async () => {
      const company = await kit.newCompany("Worked part", [
        ["UZS", "2026-11-20", "12000"],
        ["UZS", "2026-11-26", "12500"],
      ]);
      const trip = await kit.startedTrip(company);
      const [client] = company.clients as [number];
      const load = await kit.addLoad(company, trip, { loadDate: "2026-11-20", currency: "UZS", amountMinor: "4000000000" });

      // 1 000.00 dollars for 12 600 000.00 soums of the debt: the client was given 12 600 for a dollar.
      const body = await kit.pay(company, { receivedCurrency: "USD", receivedAmountMinor: "100000", settledCurrency: "UZS", settledAmountMinor: "1260000000" });

      // 12 600 000.00 at 12 500 are 1 008.00 dollars: 8.00 of loss on the exchange.
      expect((await kit.linesOf(body.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd])).toEqual([
        ["cash", "USD", "100000", "100000"],
        ["client_receivable", "UZS", "-1260000000", "-100800"],
        ["fx_difference", "USD", "800", "800"],
      ]);
      // What is left, 27 400 000.00, is carried at the rate of the day: 2 192.00 dollars.
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["2740000000", "219200"] });
      expect(await kit.debtLine(company, client, "UZS")).toMatchObject({ accruedMinor: "4000000000", paidMinor: "1260000000", balanceMinor: "2740000000", usdMinor: "219200", unallocatedMinor: "0", unpaidLoads: 1 });
      expect(await kit.paidOf(company, trip, load)).toEqual([["partial", "1260000000"]]);

      // The rest on the same day: no second revaluation (the balance is at the rate of the day already), and the debt closes to the cent.
      const rest = await kit.pay(company, { receivedCurrency: "UZS", receivedAmountMinor: "2740000000" });
      expect(await app.query("SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND kind = 'revaluation'", [company.id])).toEqual([{ n: 1 }]);
      expect(await app.query("SELECT 1 FROM documents WHERE id = $1", [revaluationId(rest.documentId)])).toEqual([]);
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "0"] });
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "4000000000"]]);
      await kit.checkInvariant(company.id);
    });

    it("a payment and then its load cancelled leave the revaluation behind: cents on a balance of nothing, which is no debt, and the next revaluation takes them off", async () => {
      const company = await kit.newCompany("Left behind", [
        ["UZS", "2026-11-20", "12000"],
        ["UZS", "2026-11-26", "12500"],
      ]);
      const trip = await kit.startedTrip(company);
      const [client] = company.clients as [number];
      const load = await kit.addLoad(company, trip, { loadDate: "2026-11-20", currency: "UZS", amountMinor: "4000000000" });
      const body = await kit.pay(company, { receivedCurrency: "USD", receivedAmountMinor: "315000", settledCurrency: "UZS", settledAmountMinor: "4000000000" });

      // The payment is cancelled: the debt is back, carried at the rate of the day of the revaluation (3 200.00).
      await kit.ok(await kit.cancelPayment(company.owner, body.id));
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["4000000000", "320000"] });
      expect(await kit.debtLine(company, client, "UZS")).toMatchObject({ balanceMinor: "4000000000", usdMinor: "320000", unpaidLoads: 1 });
      // The load is cancelled too: nothing is owed, and the 133.33 of the revaluation are still in the journal.
      await kit.ok(await kit.cancelLoad(company.owner, load.id));
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "-13333"] });
      expect(await kit.debtLine(company, client, "UZS")).toBeUndefined();
      expect((await kit.debts(company)).totals).toEqual({ owedUsdMinor: "0", prepaidUsdMinor: "0", usdMinor: "0", currencies: [] });
      expect((await kit.debtOf(company, client)).currencies).toEqual([]);

      // The next payment of a debt of this client in soums revalues the balance as it stands, and the cents are gone.
      await kit.addLoad(company, trip, { currency: "UZS", amountMinor: "1250000000" });
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["1250000000", "86667"] });
      const next = await kit.pay(company, { receivedCurrency: "UZS", receivedAmountMinor: "1250000000" });
      expect((await kit.linesOf(revaluationId(next.documentId))).map((line) => [line.account, line.amount, line.usd])).toEqual([
        ["client_receivable", "0", "13333"],
        ["fx_difference", "-13333", "-13333"],
      ]);
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "0"] });
      await kit.checkInvariant(company.id);
    });

    it("money that came in soums for a debt in dollars: no revaluation, the difference is the company's", async () => {
      const company = await kit.newCompany("Other way");
      const trip = await kit.startedTrip(company);
      const [client] = company.clients as [number];
      const load = await kit.addLoad(company, trip, { amountMinor: "100000" });

      // 12 400 000.00 soums for the 1 000.00 dollars: at 12 500 they are 992.00 dollars.
      const body = await kit.pay(company, { receivedCurrency: "UZS", receivedAmountMinor: "1240000000", settledCurrency: "USD", settledAmountMinor: "100000" });

      expect((await kit.linesOf(body.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd])).toEqual([
        ["cash", "UZS", "1240000000", "99200"],
        ["client_receivable", "USD", "-100000", "-100000"],
        ["fx_difference", "USD", "800", "800"],
      ]);
      expect(await app.query("SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND kind = 'revaluation'", [company.id])).toEqual([{ n: 0 }]);
      expect(await kit.receivable(company.id, client)).toEqual({ USD: ["0", "0"] });
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "100000"]]);
      expect((await kit.paymentOf(company, body.id)).fxUsdMinor).toBe("800");
    });
  });

  describe("a payment in the currency of the debt", () => {
    let company: Company;
    let trip: number;
    /** A client of its own for every test: the debts of one do not get in the way of another. */
    const fresh = async (): Promise<number> => kit.newClient(company.id, `Клиент ${uuid().slice(0, 8)}`);

    beforeAll(async () => {
      company = await kit.newCompany("Same");
      trip = await kit.startedTrip(company);
    });

    it("in full: the load is paid, the debt is gone, the money is in the cash desk", async () => {
      const clientId = await fresh();
      const load = await kit.addLoad(company, trip, { clientId, amountMinor: "250000" });
      expect(await kit.paidOf(company, trip, load)).toEqual([["unpaid", "0"]]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "250000", paidMinor: "0", balanceMinor: "250000", usdMinor: "250000", unallocatedMinor: "0", unpaidLoads: 1, oldestUnpaidDate: TODAY, oldestDays: 0, overdue: false });

      const body = kit.paymentBody(company, { clientId, receivedAmountMinor: "250000" });
      const payment = (await kit.ok<{ payment: Payment }>(await kit.postPayment(company.owner, body), 201)).payment;

      expect(payment).toMatchObject({ settledCurrency: "USD", settledAmountMinor: "250000", usdMinor: "250000", fxUsdMinor: "0", allocatedMinor: "250000", unallocatedMinor: "0", allocations: [{ loadId: load.id, amountMinor: "250000" }] });
      // Dr cash / Cr the debt of the client; the line of the debt names the client and no load.
      expect(await kit.linesOf(body.documentId)).toEqual([
        { account: "cash", currency: "USD", amount: "250000", rate: "1.00000000", usd: "250000", client: null, load: null },
        { account: "client_receivable", currency: "USD", amount: "-250000", rate: "1.00000000", usd: "-250000", client: clientId, load: null },
      ]);
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "250000"]]);
      expect(await kit.debtLine(company, clientId)).toBeUndefined();
      expect(await kit.receivable(company.id, clientId)).toEqual({ USD: ["0", "0"] });
      // The payment is mirrored like every document, and its row says who recorded it.
      expect(await app.query("SELECT channel, event FROM outbox_messages WHERE document_id = $1 ORDER BY channel", [body.documentId])).toEqual([
        { channel: "sheets", event: "created" },
        { channel: "telegram", event: "created" },
      ]);
      expect(await app.query("SELECT created_by::int AS by, doc_kind FROM payments WHERE id = $1", [body.id])).toEqual([{ by: company.ownerUserId, doc_kind: "client_payment" }]);
    });

    it("a part of it goes to the loads oldest first, across three of them", async () => {
      const clientId = await fresh();
      // Recorded out of order: the day of the load decides, not the order of writing.
      const second = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21", amountMinor: "100000" });
      const third = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-22", amountMinor: "100000" });
      const first = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", amountMinor: "100000" });

      const body = await kit.pay(company, { clientId, receivedAmountMinor: "250000" });

      expect(await kit.paidOf(company, trip, first, second, third)).toEqual([
        ["paid", "100000"],
        ["paid", "100000"],
        ["partial", "50000"],
      ]);
      expect(await kit.heldBy(company, body, first, second, third)).toEqual({ pairs: ["100000", "100000", "50000"], unallocated: "0" });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "300000", paidMinor: "250000", balanceMinor: "50000", unallocatedMinor: "0", unpaidLoads: 1, oldestUnpaidDate: "2026-11-22", oldestDays: 4 });
      // The page of the client has the load that is left, with what is paid of it.
      const page = await kit.debtOf(company, clientId);
      expect(page.currencies).toHaveLength(1);
      expect(page.currencies[0]!.loads.map((load) => [load.id, load.amountMinor, load.paidMinor, load.remainderMinor, load.days])).toEqual([[third.id, "100000", "50000", "50000", 4]]);
      expect(page.currencies[0]!.payments.map((payment) => [payment.id, payment.allocatedMinor, payment.unallocatedMinor])).toEqual([[body.id, "250000", "0"]]);

      // A second payment finishes the third load and the rest of it waits.
      const next = await kit.pay(company, { clientId, receivedAmountMinor: "80000" });
      expect(await kit.paidOf(company, trip, third)).toEqual([["paid", "100000"]]);
      expect(await kit.heldBy(company, next, third)).toEqual({ pairs: ["50000"], unallocated: "30000" });
      await kit.checkInvariant(company.id);
    });

    it("more than the debt: what is left of the payment is a prepayment, and the balance of the client goes below zero", async () => {
      const clientId = await fresh();
      const load = await kit.addLoad(company, trip, { clientId, amountMinor: "300000" });

      const body = await kit.pay(company, { clientId, receivedAmountMinor: "500000" });

      expect(await kit.heldBy(company, body, load)).toEqual({ pairs: ["300000"], unallocated: "200000" });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "300000", paidMinor: "500000", balanceMinor: "-200000", usdMinor: "-200000", unallocatedMinor: "200000", unpaidLoads: 0, oldestUnpaidDate: null, oldestDays: null, overdue: false });
      expect(await kit.receivable(company.id, clientId)).toEqual({ USD: ["-200000", "-200000"] });
    });

    it("ahead of any load: the prepayment closes the loads as they are created, the oldest payment first", async () => {
      const clientId = await fresh();
      const early = await kit.pay(company, { clientId, docDate: "2026-11-24", receivedAmountMinor: "100000" });
      const late = await kit.pay(company, { clientId, docDate: "2026-11-25", receivedAmountMinor: "50000" });
      expect(await kit.heldBy(company, early)).toEqual({ pairs: [], unallocated: "100000" });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "0", paidMinor: "150000", balanceMinor: "-150000", unallocatedMinor: "150000", unpaidLoads: 0 });

      // A load of 600.00: paid at once, out of the earlier payment.
      const small = kit.loadBody(company, { clientId, amountMinor: "60000" });
      const created = (await kit.ok<{ load: { paymentStatus: string; paidMinor: string } }>(await kit.postLoad(company.owner, trip, small), 201)).load;
      expect(created).toMatchObject({ paymentStatus: "paid", paidMinor: "60000" });
      expect(await kit.heldBy(company, early, small)).toEqual({ pairs: ["60000"], unallocated: "40000" });
      expect(await kit.heldBy(company, late, small)).toEqual({ pairs: ["0"], unallocated: "50000" });

      // A load of 1 200.00: the rest of the first payment, all of the second, and 300.00 are still owed.
      const large = await kit.addLoad(company, trip, { clientId, amountMinor: "120000" });
      expect(await kit.paidOf(company, trip, small, large)).toEqual([
        ["paid", "60000"],
        ["partial", "90000"],
      ]);
      expect(await kit.heldBy(company, early, small, large)).toEqual({ pairs: ["60000", "40000"], unallocated: "0" });
      expect(await kit.heldBy(company, late, small, large)).toEqual({ pairs: ["0", "50000"], unallocated: "0" });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "180000", paidMinor: "150000", balanceMinor: "30000", unallocatedMinor: "0", unpaidLoads: 1 });

      // The same load sent again changes nothing.
      const before = await kit.everything(company.id);
      await kit.ok(await kit.postLoad(company.owner, trip, small), 200);
      expect(await kit.everything(company.id)).toEqual(before);
      await kit.checkInvariant(company.id);
    });

    it("a prepayment in one currency does not close a load in another", async () => {
      const clientId = await fresh();
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });

      const load = await kit.addLoad(company, trip, { clientId, currency: "UZS", amountMinor: "1250000000" });

      expect(await kit.paidOf(company, trip, load)).toEqual([["unpaid", "0"]]);
      expect(await kit.heldBy(company, body, load)).toEqual({ pairs: ["0"], unallocated: "100000" });
      expect((await kit.debts(company)).debts.filter((debt) => debt.client.id === clientId).map((debt) => [debt.currency, debt.balanceMinor, debt.unallocatedMinor, debt.unpaidLoads])).toEqual([
        ["UZS", "1250000000", "0", 1],
        ["USD", "-100000", "100000", 0],
      ]);
      // The owner corrects the payment: it settled the debt in soums (docs/data-model.md, 5.5).
      await kit.ok(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { settledCurrency: "UZS", settledAmountMinor: "1250000000" })));
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "1250000000"]]);
      expect((await kit.debts(company)).debts.filter((debt) => debt.client.id === clientId)).toEqual([]);
      await kit.checkInvariant(company.id);
    });

    it("a load made larger takes the prepayment, a load made smaller gives it back to the next load", async () => {
      const clientId = await fresh();
      const first = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", amountMinor: "100000" });
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "150000" });
      expect(await kit.heldBy(company, body, first)).toEqual({ pairs: ["100000"], unallocated: "50000" });

      // 1 000.00 becomes 1 400.00: the load takes 400.00 of the 500.00 that waited.
      const larger = kit.loadEdit(first, { amountMinor: "140000" });
      expect((await kit.ok<{ load: { paymentStatus: string; paidMinor: string } }>(await kit.putLoad(company.owner, first.id, larger))).load).toMatchObject({ paymentStatus: "paid", paidMinor: "140000" });
      expect(await kit.heldBy(company, body, first)).toEqual({ pairs: ["140000"], unallocated: "10000" });

      // A second load takes the last 100.00.
      const second = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21", amountMinor: "100000" });
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["paid", "140000"],
        ["partial", "10000"],
      ]);

      // 1 400.00 becomes 800.00, below what is allocated: allocated anew inside the request, never a refusal.
      const smaller = kit.loadEdit(first, { amountMinor: "80000" });
      expect((await kit.ok<{ load: { paymentStatus: string; paidMinor: string } }>(await kit.putLoad(company.owner, first.id, smaller))).load).toMatchObject({ paymentStatus: "paid", paidMinor: "80000" });
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["paid", "80000"],
        ["partial", "70000"],
      ]);
      expect(await kit.heldBy(company, body, first, second)).toEqual({ pairs: ["80000", "70000"], unallocated: "0" });
      // Smaller, but not below what is allocated: nothing moves.
      const allocations = (await kit.everything(company.id)).allocations;
      await kit.ok(await kit.putLoad(company.owner, second.id, kit.loadEdit(second, { amountMinor: "70000" })));
      expect((await kit.everything(company.id)).allocations).toEqual(allocations);
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["paid", "80000"],
        ["paid", "70000"],
      ]);
      expect(await kit.debtLine(company, clientId)).toBeUndefined();
      await kit.checkInvariant(company.id);
    });

    it("a load moved to another currency lets go of what paid it; the payments wait for a load in their currency", async () => {
      const clientId = await fresh();
      const load = await kit.addLoad(company, trip, { clientId, amountMinor: "100000" });
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "100000"]]);

      await kit.ok(await kit.putLoad(company.owner, load.id, kit.loadEdit(load, { currency: "UZS", amountMinor: "1250000000" })));

      expect(await kit.paidOf(company, trip, load)).toEqual([["unpaid", "0"]]);
      expect(await kit.heldBy(company, body, load)).toEqual({ pairs: ["0"], unallocated: "100000" });
      // And back: the dollars close it again.
      await kit.ok(await kit.putLoad(company.owner, load.id, kit.loadEdit(load, { currency: "USD", amountMinor: "100000" })));
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "100000"]]);
      await kit.checkInvariant(company.id);
    });

    it("a cancelled load frees what paid it: the money moves to the next unpaid load, or waits", async () => {
      const clientId = await fresh();
      const first = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", amountMinor: "100000" });
      const second = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21", amountMinor: "70000" });
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["paid", "100000"],
        ["unpaid", "0"],
      ]);

      const cancelled = (await kit.ok<{ load: { paymentStatus: string; paidMinor: string; hiddenAt: string | null } }>(await kit.cancelLoad(company.owner, first.id))).load;

      // Nothing of a cancelled load counts as paid; its row of the junction stays, and counts for nothing.
      expect(cancelled).toMatchObject({ paymentStatus: "unpaid", paidMinor: "0" });
      expect(cancelled.hiddenAt).not.toBeNull();
      expect(await kit.paidOf(company, trip, second)).toEqual([["paid", "70000"]]);
      expect(await kit.heldBy(company, body, first, second)).toEqual({ pairs: ["0", "70000"], unallocated: "30000" });
      expect(await app.query("SELECT amount_minor::int AS amount FROM payment_allocations WHERE load_id = $1", [first.id])).toEqual([{ amount: 100000 }]);
      expect(await app.query("SELECT count(*)::int AS n FROM live_payment_allocations WHERE load_id = $1", [first.id])).toEqual([{ n: 0 }]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "70000", paidMinor: "100000", balanceMinor: "-30000", unallocatedMinor: "30000", unpaidLoads: 0 });
      await kit.checkInvariant(company.id);
    });

    it("a cancelled payment stops counting: its loads are unpaid again, or taken by what another payment has left", async () => {
      const clientId = await fresh();
      const first = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", amountMinor: "100000" });
      const second = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21", amountMinor: "100000" });
      const one = await kit.pay(company, { clientId, docDate: "2026-11-24", receivedAmountMinor: "150000" });
      const two = await kit.pay(company, { clientId, docDate: "2026-11-25", receivedAmountMinor: "120000" });
      expect(await kit.heldBy(company, one, first, second)).toEqual({ pairs: ["100000", "50000"], unallocated: "0" });
      expect(await kit.heldBy(company, two, first, second)).toEqual({ pairs: ["0", "50000"], unallocated: "70000" });

      const cancelled = (await kit.ok<{ payment: Payment }>(await kit.cancelPayment(company.owner, one.id))).payment;

      expect(cancelled).toMatchObject({ id: one.id, allocatedMinor: "0", unallocatedMinor: "0", allocations: [] });
      expect(cancelled.hiddenAt).not.toBeNull();
      // The second payment had 700.00 left: it goes to the oldest load that is unpaid now.
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["partial", "70000"],
        ["partial", "50000"],
      ]);
      expect(await kit.heldBy(company, two, first, second)).toEqual({ pairs: ["70000", "50000"], unallocated: "0" });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "200000", paidMinor: "120000", balanceMinor: "80000", unallocatedMinor: "0", unpaidLoads: 2 });
      // The reversal is in the journal, on the day of the payment, and the mirror is told.
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE reverses_document_id = $1", [one.documentId])).toEqual([{ day: "2026-11-24" }]);
      expect(await app.query("SELECT count(*)::int AS n FROM outbox_messages WHERE document_id = $1 AND event = 'hidden'", [one.documentId])).toEqual([{ n: 2 }]);
      // A second cancellation, a correction and a redistribution of a cancelled payment are refused.
      await kit.refused(await kit.cancelPayment(company.admin, one.id), 409, "already_hidden");
      await kit.refused(await kit.putPayment(company.owner, one.id, kit.paymentEdit(one, { receivedAmountMinor: "1" })), 409, "already_hidden");
      await kit.refused(await kit.putAllocations(company.owner, one.id, []), 409, "already_hidden");
      // The page of the client lists the payments that stand.
      expect((await kit.debtOf(company, clientId)).currencies[0]!.payments.map((payment) => payment.id)).toEqual([two.id]);
      await kit.checkInvariant(company.id);
    });
  });

  describe("the correction of a payment", () => {
    let company: Company;
    let trip: number;
    const fresh = async (): Promise<number> => kit.newClient(company.id, `Клиент ${uuid().slice(0, 8)}`);
    const documentOf = async (id: string) => (await app.query<{ day: string; valued: string; hidden: boolean; replaced_by: string | null }>("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued, hidden_at IS NOT NULL AS hidden, replaced_by_document_id AS replaced_by FROM documents WHERE id = $1", [id]))[0];

    beforeAll(async () => {
      company = await kit.newCompany("Fix");
      trip = await kit.startedTrip(company);
    });

    it("of the amount: the old document is reversed, a new one is written, the payment points at it and is allocated by what it is now", async () => {
      const clientId = await fresh();
      const first = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", amountMinor: "100000" });
      const second = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21", amountMinor: "100000" });
      const body = await kit.pay(company, { clientId, docDate: "2026-11-24", receivedAmountMinor: "150000" });
      expect(await kit.heldBy(company, body, first, second)).toEqual({ pairs: ["100000", "50000"], unallocated: "0" });

      // 1 500.00 was 2 500.00: the second load is paid, and 500.00 wait.
      const more = kit.paymentEdit(body, { receivedAmountMinor: "250000" });
      const corrected = (await kit.ok<{ payment: Payment }>(await kit.putPayment(company.owner, body.id, more))).payment;

      expect(corrected).toMatchObject({ id: body.id, documentId: more.documentId, docDate: "2026-11-24", receivedAmountMinor: "250000", settledAmountMinor: "250000", allocatedMinor: "200000", unallocatedMinor: "50000" });
      expect(await documentOf(body.documentId)).toEqual({ day: "2026-11-24", valued: "2026-11-24", hidden: true, replaced_by: more.documentId });
      expect(await documentOf(more.documentId)).toEqual({ day: "2026-11-24", valued: "2026-11-24", hidden: false, replaced_by: null });
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE reverses_document_id = $1", [body.documentId])).toEqual([{ day: "2026-11-24" }]);
      expect((await kit.linesOf(more.documentId)).map((line) => [line.account, line.amount, line.client])).toEqual([
        ["cash", "250000", null],
        ["client_receivable", "-250000", clientId],
      ]);
      expect(await app.query("SELECT document_id, received_amount_minor::int AS received, settled_amount_minor::int AS settled FROM payments WHERE id = $1", [body.id])).toEqual([{ document_id: more.documentId, received: 250000, settled: 250000 }]);
      // The history keeps what the payment said before, and who changed it.
      const history = await app.query<{ before: { received_amount_minor: number; document_id: string }; user_id: string }>("SELECT before, user_id FROM audit_log WHERE table_name = 'payments' AND row_id = $1 AND before IS NOT NULL ORDER BY id", [body.id]);
      expect(history.map((entry) => [entry.before.received_amount_minor, entry.before.document_id, Number(entry.user_id)])).toEqual([[150000, body.documentId, company.ownerUserId]]);
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["paid", "100000"],
        ["paid", "100000"],
      ]);

      // The same correction again: answered with what is there. With another content: refused.
      const before = await kit.everything(company.id);
      expect((await kit.ok<{ payment: Payment }>(await kit.putPayment(company.admin, body.id, more))).payment).toEqual(corrected);
      await kit.refused(await kit.putPayment(company.owner, body.id, { ...more, receivedAmountMinor: "250001" }), 409, "id_conflict");
      await kit.refused(await kit.putPayment(company.owner, body.id, { ...more, incomeTypeId: company.incomeTypes[1] }), 409, "id_conflict");
      // The id of the document the payment was created with, or of any other document, is taken.
      await kit.refused(await kit.putPayment(company.owner, body.id, { ...more, documentId: body.documentId, receivedAmountMinor: "1" }), 409, "id_conflict");
      await kit.refused(await kit.putPayment(company.owner, body.id, { ...more, documentId: first.documentId, receivedAmountMinor: "1" }), 409, "id_conflict");
      expect(await kit.everything(company.id)).toEqual(before);

      // 2 500.00 becomes 600.00, below what is allocated of it: allocated anew, oldest load first. Never a refusal.
      const less = kit.paymentEdit(body, { receivedAmountMinor: "60000" });
      expect((await kit.ok<{ payment: Payment }>(await kit.putPayment(company.owner, body.id, less))).payment).toMatchObject({ documentId: less.documentId, allocatedMinor: "60000", unallocatedMinor: "0", allocations: [{ loadId: first.id, amountMinor: "60000" }] });
      expect(await kit.paidOf(company, trip, first, second)).toEqual([
        ["partial", "60000"],
        ["unpaid", "0"],
      ]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "200000", paidMinor: "60000", balanceMinor: "140000", unallocatedMinor: "0", unpaidLoads: 2 });
      // The versions of the payment, as the cash desk shows the history of an operation.
      const versions = await kit.ok<{ versions: Array<{ id: string; kind: string; amountMinor: string; client: { id: number } | null; paymentId: string | null }> }>(await get(app, `/api/cash/documents/${less.documentId}/history`, company.owner));
      expect(versions.versions.map((version) => [version.id, version.kind, version.amountMinor, version.client?.id, version.paymentId])).toEqual([
        [body.documentId, "client_payment", "150000", clientId, null],
        [more.documentId, "client_payment", "250000", clientId, null],
        [less.documentId, "client_payment", "60000", clientId, body.id],
      ]);
      await kit.checkInvariant(company.id);
    });

    it("of the client: its allocations go first, the loads of the old client are free for his other payments, the new client's loads are paid", async () => {
      const [one, two] = [await fresh(), await fresh()];
      const loadOne = await kit.addLoad(company, trip, { clientId: one, amountMinor: "100000" });
      const early = await kit.addLoad(company, trip, { clientId: two, loadDate: "2026-11-20", amountMinor: "40000" });
      const late = await kit.addLoad(company, trip, { clientId: two, loadDate: "2026-11-21", amountMinor: "80000" });
      const wrong = await kit.pay(company, { clientId: one, docDate: "2026-11-24", receivedAmountMinor: "100000" });
      const other = await kit.pay(company, { clientId: one, docDate: "2026-11-25", receivedAmountMinor: "30000" });
      expect(await kit.heldBy(company, wrong, loadOne)).toEqual({ pairs: ["100000"], unallocated: "0" });
      expect(await kit.heldBy(company, other, loadOne)).toEqual({ pairs: ["0"], unallocated: "30000" });

      // The money was the second client's.
      const edit = kit.paymentEdit(wrong, { clientId: two });
      const corrected = (await kit.ok<{ payment: Payment }>(await kit.putPayment(company.owner, wrong.id, edit))).payment;

      expect(corrected.client.id).toBe(two);
      expect(corrected.allocations).toEqual(
        [
          { loadId: early.id, amountMinor: "40000" },
          { loadId: late.id, amountMinor: "60000" },
        ].sort((a, b) => a.loadId.localeCompare(b.loadId)),
      );
      expect(await kit.paidOf(company, trip, loadOne, early, late)).toEqual([
        ["partial", "30000"],
        ["paid", "40000"],
        ["partial", "60000"],
      ]);
      expect(await kit.heldBy(company, other, loadOne)).toEqual({ pairs: ["30000"], unallocated: "0" });
      // The journal: the debt of the first client is back, the debt of the second is smaller.
      expect(await kit.receivable(company.id, one)).toEqual({ USD: ["70000", "70000"] });
      expect(await kit.receivable(company.id, two)).toEqual({ USD: ["20000", "20000"] });
      expect((await kit.linesOf(edit.documentId)).map((line) => [line.account, line.amount, line.client])).toEqual([
        ["cash", "100000", null],
        ["client_receivable", "-100000", two],
      ]);
      expect(await app.query("SELECT client_id::int AS client FROM payment_allocations WHERE payment_id = $1", [wrong.id])).toEqual([{ client: two }, { client: two }]);
      // A client that is switched off or of nobody is not a client to move a payment to.
      const gone = await fresh();
      await app.query("UPDATE clients SET is_active = false WHERE id = $1", [gone]);
      await kit.refused(await kit.putPayment(company.owner, wrong.id, kit.paymentEdit(wrong, { clientId: gone })), 409, "inactive");
      await kit.refused(await kit.putPayment(company.owner, wrong.id, kit.paymentEdit(wrong, { clientId: 999_999_999 })), 404, "not_found");
      await kit.checkInvariant(company.id);
    });

    it("of the settled currency: the debt in the new currency is revalued on the day of the payment, as before a new payment", async () => {
      const clientId = await fresh();
      // 12 500 000.00 UZS on the 20th at 12 000: 1 041.67 dollars. The payment was recorded as dollars paid ahead.
      const load = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", currency: "UZS", amountMinor: "1250000000" });
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });
      expect(await kit.receivable(company.id, clientId)).toEqual({ USD: ["-100000", "-100000"], UZS: ["1250000000", "104167"] });

      const edit = kit.paymentEdit(body, { settledCurrency: "UZS", settledAmountMinor: "1250000000" });
      const corrected = (await kit.ok<{ payment: Payment }>(await kit.putPayment(company.owner, body.id, edit))).payment;

      // At 12 500 the debt is worth 1 000.00: 41.67 down, in a revaluation named after the new document.
      expect((await kit.linesOf(revaluationId(edit.documentId))).map((line) => [line.account, line.currency, line.amount, line.usd])).toEqual([
        ["client_receivable", "UZS", "0", "-4167"],
        ["fx_difference", "USD", "4167", "4167"],
      ]);
      // The dollars are worth exactly the debt at the rate of the day: no exchange difference, two lines.
      expect((await kit.linesOf(edit.documentId)).map((line) => [line.account, line.currency, line.amount, line.usd])).toEqual([
        ["cash", "USD", "100000", "100000"],
        ["client_receivable", "UZS", "-1250000000", "-100000"],
      ]);
      expect(corrected).toMatchObject({ settledCurrency: "UZS", settledAmountMinor: "1250000000", fxUsdMinor: "0", allocations: [{ loadId: load.id, amountMinor: "1250000000" }] });
      expect(await kit.receivable(company.id, clientId)).toEqual({ USD: ["0", "0"], UZS: ["0", "0"] });
      // A currency the company does not have, one it has switched off, and one without a rate.
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'BYN'", [company.id]);
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { settledCurrency: "XXX", settledAmountMinor: "5" })), 400, "bad_request");
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { receivedCurrency: "BYN" })), 409, "inactive");
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { settledCurrency: "BYN", settledAmountMinor: "5" })), 409, "inactive");
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { receivedCurrency: "KZT" })), 409, "no_rate");
      await kit.checkInvariant(company.id);
    });

    it("of the day, in an open period: the new document is dated and valued on the new day", async () => {
      const clientId = await fresh();
      // 12 500 000.00 UZS paid ahead today: 1 000.00 dollars at 12 500.
      const body = await kit.pay(company, { clientId, receivedCurrency: "UZS", receivedAmountMinor: "1250000000" });
      expect((await kit.paymentOf(company, body.id)).usdMinor).toBe("100000");

      const edit = kit.paymentEdit(body, { docDate: "2026-11-24" });
      const corrected = (await kit.ok<{ payment: Payment }>(await kit.putPayment(company.owner, body.id, edit))).payment;

      // On the 24th the rate was 12 000: 1 041.67 dollars.
      expect(corrected).toMatchObject({ docDate: "2026-11-24", usdMinor: "104167" });
      expect(await documentOf(edit.documentId)).toEqual({ day: "2026-11-24", valued: "2026-11-24", hidden: false, replaced_by: null });
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE reverses_document_id = $1", [body.documentId])).toEqual([{ day: TODAY }]);
      // Not into the future.
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { docDate: "2026-11-27" })), 409, "future_date");
      await kit.checkInvariant(company.id);
    });

    it("of the income type alone: no document is written, the row changes and the history keeps what it said", async () => {
      const clientId = await fresh();
      const body = await kit.pay(company, { clientId });
      const before = await kit.everything(company.id);

      const corrected = (await kit.ok<{ payment: Payment }>(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { incomeTypeId: company.incomeTypes[1] })))).payment;

      expect(corrected).toMatchObject({ documentId: body.documentId, incomeType: { id: company.incomeTypes[1], nameRu: "Поступление на счёт" } });
      const after = await kit.everything(company.id);
      expect({ documents: after.documents, lines: after.lines, allocations: after.allocations }).toEqual({ documents: before.documents, lines: before.lines, allocations: before.allocations });
      expect(await app.query("SELECT (before ->> 'income_type_id')::int AS was, (after ->> 'income_type_id')::int AS is FROM audit_log WHERE table_name = 'payments' AND row_id = $1 AND before IS NOT NULL", [body.id])).toEqual([
        { was: company.incomeTypes[0], is: company.incomeTypes[1] },
      ]);
      // Nothing changed at all: nothing is written.
      const off = await kit.idOf("INSERT INTO income_types (company_id, name_ru, name_uz, is_active) VALUES ($1, 'Старый', 'Eski', false) RETURNING id", [company.id]);
      const settled = await kit.everything(company.id);
      await kit.ok(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { incomeTypeId: company.incomeTypes[1] })));
      expect(await kit.everything(company.id)).toEqual(settled);
      // An income type that is switched off, or nobody's.
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { incomeTypeId: off })), 409, "inactive");
      await kit.refused(await kit.putPayment(company.owner, body.id, kit.paymentEdit(body, { incomeTypeId: 999_999_999 })), 404, "not_found");
      expect(await kit.everything(company.id)).toEqual(settled);
    });

    it("in a closed period: nothing is dated in it, a correction lands on today and keeps the rates of its day, the day itself cannot change", async () => {
      const closed = await kit.newCompany("Fix closed");
      const closedTrip = await kit.startedTrip(closed);
      const [debtor, other] = closed.clients as [number, number];
      // 25 000 000.00 UZS on the 20th at 12 000: 2 083.33 dollars.
      const load = await kit.addLoad(closed, closedTrip, { clientId: debtor, loadDate: "2026-11-20", currency: "UZS", amountMinor: "2500000000" });
      // On the 21st, 1 000.00 dollars for 12 300 000.00 of it: 1 025.00 at 12 000, 25.00 of loss.
      const body = await kit.pay(closed, { clientId: debtor, docDate: "2026-11-21", receivedAmountMinor: "100000", settledCurrency: "UZS", settledAmountMinor: "1230000000" });
      const dollars = await kit.pay(closed, { clientId: other, docDate: "2026-11-22", receivedAmountMinor: "5000" });
      expect((await kit.linesOf(body.documentId)).map((line) => [line.account, line.usd])).toEqual([
        ["cash", "100000"],
        ["client_receivable", "-102500"],
        ["fx_difference", "2500"],
      ]);
      // The month is closed through the 22nd (ticket 17 will do it).
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [closed.id]);
      const inClosed = () => app.query("SELECT account, sum(l.usd_minor)::int AS usd FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND d.doc_date <= '2026-11-22' GROUP BY account ORDER BY account", [closed.id]);
      const closedBefore = await inClosed();

      // No payment is dated in the closed period, and a payment of it does not move to another day.
      const before = await kit.everything(closed.id);
      await kit.refused(await kit.postPayment(closed.owner, kit.paymentBody(closed, { clientId: debtor, docDate: "2026-11-22" })), 409, "period_closed");
      await kit.refused(await kit.postPayment(closed.owner, kit.paymentBody(closed, { clientId: debtor, docDate: "2026-11-22", receivedCurrency: "UZS", receivedAmountMinor: "100" })), 409, "period_closed");
      await kit.refused(await kit.putPayment(closed.owner, body.id, kit.paymentEdit(body, { docDate: "2026-11-25" })), 409, "period_closed");
      await kit.refused(await kit.putPayment(closed.owner, body.id, kit.paymentEdit(body, { docDate: "2026-11-25", settledAmountMinor: "1250000000" })), 409, "period_closed");
      expect(await kit.everything(closed.id)).toEqual(before);

      // It settled 12 500 000.00, not 12 300 000.00: the correction is dated today and valued on the 21st, at 12 000.
      const edit = kit.paymentEdit(body, { settledAmountMinor: "1250000000" });
      const corrected = (await kit.ok<{ payment: Payment }>(await kit.putPayment(closed.owner, body.id, edit))).payment;

      expect(corrected).toMatchObject({ docDate: TODAY, settledAmountMinor: "1250000000", fxUsdMinor: "4167", allocations: [{ loadId: load.id, amountMinor: "1250000000" }] });
      expect(await documentOf(edit.documentId)).toEqual({ day: TODAY, valued: "2026-11-21", hidden: false, replaced_by: null });
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE reverses_document_id = $1", [body.documentId])).toEqual([{ day: TODAY, valued: "2026-11-21" }]);
      expect((await kit.linesOf(edit.documentId)).map((line) => [line.account, line.rate, line.usd])).toEqual([
        ["cash", "1.00000000", "100000"],
        ["client_receivable", "12000.00000000", "-104167"],
        ["fx_difference", "1.00000000", "4167"],
      ]);
      // No revaluation at the rate of today: the payment is not valued at today.
      expect(await app.query("SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND kind = 'revaluation'", [closed.id])).toEqual([{ n: 0 }]);
      // The closed period reads as it did; what the correction changed, 16.67 dollars, is in today.
      expect(await inClosed()).toEqual(closedBefore);
      expect(await kit.receivable(closed.id, debtor)).toEqual({ UZS: ["1250000000", "104166"] });
      // The payment is of today now, in an open period: it moves like any other.
      await kit.ok(await kit.putPayment(closed.owner, body.id, kit.paymentEdit(body, { docDate: "2026-11-25", settledAmountMinor: "1250000000" })));

      // A cancellation of a payment of the closed period is dated today as well.
      await kit.ok(await kit.cancelPayment(closed.owner, dollars.id));
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS day FROM documents WHERE reverses_document_id = $1", [dollars.documentId])).toEqual([{ day: TODAY }]);
      expect(await inClosed()).toEqual(closedBefore);
      await kit.checkInvariant(closed.id);
    });
  });

  describe("a payment dated before a revaluation of the same debt", () => {
    // 40 000 000.00 UZS accrued on the 10th at 12 000 (3 333.33 dollars); the rate is 12 200 on the 15th and 12 500 on the 20th.
    const RATES = [
      ["UZS", "2026-11-10", "12000"],
      ["UZS", "2026-11-15", "12200"],
      ["UZS", "2026-11-20", "12500"],
    ] as const;
    const fx = async (companyId: number) => (await app.query<{ fx: number }>("SELECT COALESCE(sum(usd_minor), 0)::int AS fx FROM entry_lines WHERE company_id = $1 AND account = 'fx_difference'", [companyId]))[0]!.fx;
    const revaluations = (companyId: number) =>
      app.query<{ day: string; usd: string }>(
        `SELECT to_char(d.doc_date, 'YYYY-MM-DD') AS day, l.usd_minor::text AS usd
           FROM documents d JOIN entry_lines l ON l.document_id = d.id AND l.account = 'client_receivable'
          WHERE d.company_id = $1 AND d.kind = 'revaluation' ORDER BY d.seq`,
        [companyId],
      );

    it("a second payment recorded with an earlier day than the first: the later revaluation is counted again, and the debt ends at nothing in soums and in dollars", async () => {
      const company = await kit.newCompany("Backdated", RATES);
      const trip = await kit.startedTrip(company);
      const [client] = company.clients as [number];
      await kit.addLoad(company, trip, { loadDate: "2026-11-10", currency: "UZS", amountMinor: "4000000000" });
      // Half of it on the 20th: the debt goes from 3 333.33 to 3 200.00 (133.33 down), 1 600.00 are paid, 1 600.00 are left.
      await kit.pay(company, { docDate: "2026-11-20", receivedCurrency: "UZS", receivedAmountMinor: "2000000000" });
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["2000000000", "160000"] });

      // The other half, recorded afterwards with the 15th. On that day the debt was 40 000 000.00: at 12 200 it is
      // 3 278.69 (54.64 down), and 20 000 000.00 of it are 1 639.34.
      const second = await kit.pay(company, { docDate: "2026-11-15", receivedCurrency: "UZS", receivedAmountMinor: "2000000000" });

      // The revaluation of the 20th was counted from 40 000 000.00, and by then only 20 000 000.00 were owed: it is
      // counted again on its own day, from the balance as it is now (nothing), and gives the 93.98 back.
      expect(await revaluations(company.id)).toEqual([
        { day: "2026-11-20", usd: "-13333" },
        { day: "2026-11-15", usd: "-5464" },
        { day: "2026-11-20", usd: "9398" },
      ]);
      expect((await app.query("SELECT kind FROM documents WHERE id = $1", [revaluationId(revaluationId(second.documentId))]))[0]).toEqual({ kind: "revaluation" });
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "0"] });
      // What the company lost on the rate: 3 333.33 accrued, 1 600.00 and 1 639.34 received.
      expect(await fx(company.id)).toBe(333333 - 160000 - 163934);

      // The same payment sent again writes nothing, not a third revaluation either.
      const before = await kit.everything(company.id);
      await kit.ok(await kit.postPayment(company.owner, second), 200);
      expect(await kit.everything(company.id)).toEqual(before);
      await kit.checkInvariant(company.id);
    });

    it("a payment moved to an earlier day by a correction: the revaluation of its old day is not counted twice", async () => {
      const company = await kit.newCompany("Moved back", RATES);
      const trip = await kit.startedTrip(company);
      const [client] = company.clients as [number];
      await kit.addLoad(company, trip, { loadDate: "2026-11-10", currency: "UZS", amountMinor: "4000000000" });
      const body = await kit.pay(company, { docDate: "2026-11-20", receivedCurrency: "UZS", receivedAmountMinor: "4000000000" });
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "0"] });

      // It was paid on the 15th, not on the 20th.
      const edit = kit.paymentEdit(body, { docDate: "2026-11-15" });
      await kit.ok(await kit.putPayment(company.owner, body.id, edit));

      // The revaluation of the 20th (133.33 down) stays in the journal, as revaluations do; the one that follows it
      // on the same day takes it back, because on the 20th nothing is owed any more.
      expect(await revaluations(company.id)).toEqual([
        { day: "2026-11-20", usd: "-13333" },
        { day: "2026-11-15", usd: "-5464" },
        { day: "2026-11-20", usd: "13333" },
      ]);
      expect(await kit.receivable(company.id, client)).toEqual({ UZS: ["0", "0"] });
      // 3 333.33 accrued, 3 278.69 received at the rate of the 15th: 54.64 lost, and not 187.97.
      expect(await fx(company.id)).toBe(333333 - 327869);

      // The same correction sent again writes nothing.
      const before = await kit.everything(company.id);
      await kit.ok(await kit.putPayment(company.owner, body.id, edit));
      expect(await kit.everything(company.id)).toEqual(before);
      await kit.checkInvariant(company.id);
    });

    it("a payment with no revaluation after it gets none: the day's own revaluation is all there is", async () => {
      const company = await kit.newCompany("In order", RATES);
      const trip = await kit.startedTrip(company);
      await kit.addLoad(company, trip, { loadDate: "2026-11-10", currency: "UZS", amountMinor: "4000000000" });
      await kit.pay(company, { docDate: "2026-11-15", receivedCurrency: "UZS", receivedAmountMinor: "2000000000" });
      const last = await kit.pay(company, { docDate: "2026-11-20", receivedCurrency: "UZS", receivedAmountMinor: "2000000000" });
      expect((await revaluations(company.id)).map((row) => row.day)).toEqual(["2026-11-15", "2026-11-20"]);
      expect(await app.query("SELECT 1 FROM documents WHERE id = $1", [revaluationId(revaluationId(last.documentId))])).toEqual([]);
      expect(await kit.receivable(company.id, company.clients[0]!)).toEqual({ UZS: ["0", "0"] });
    });
  });

  describe("the manual allocation of a payment", () => {
    let company: Company;
    let trip: number;
    const fresh = async (): Promise<number> => kit.newClient(company.id, `Клиент ${uuid().slice(0, 8)}`);
    /** Three loads of 1 000.00 on three days, and two payments: 1 000.00 on the first load, 1 500.00 on the second and half of the third. */
    const scene = async () => {
      const clientId = await fresh();
      const loads = [
        await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20" }),
        await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21" }),
        await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-22" }),
      ] as [LoadBody, LoadBody, LoadBody];
      const one = await kit.pay(company, { clientId, docDate: "2026-11-24", receivedAmountMinor: "100000" });
      const two = await kit.pay(company, { clientId, docDate: "2026-11-25", receivedAmountMinor: "150000" });
      return { clientId, loads, one, two };
    };

    beforeAll(async () => {
      company = await kit.newCompany("Manual");
      trip = await kit.startedTrip(company);
    });

    it("puts the payment where the person says; what it lets go of and what it takes over is allocated anew for the other payments", async () => {
      const { loads, one, two } = await scene();
      expect(await kit.heldBy(company, one, ...loads)).toEqual({ pairs: ["100000", "0", "0"], unallocated: "0" });
      expect(await kit.heldBy(company, two, ...loads)).toEqual({ pairs: ["0", "100000", "50000"], unallocated: "0" });

      // The second payment was for the third load, and for half of the first.
      const moved = (
        await kit.ok<{ payment: Payment }>(
          await kit.putAllocations(company.owner, two.id, [
            { loadId: loads[2].id, amountMinor: "100000" },
            { loadId: loads[0].id, amountMinor: "50000" },
          ]),
        )
      ).payment;

      expect(moved).toMatchObject({ id: two.id, allocatedMinor: "150000", unallocatedMinor: "0" });
      expect(await kit.heldBy(company, two, ...loads)).toEqual({ pairs: ["50000", "0", "100000"], unallocated: "0" });
      // The first payment gave up half of the first load, and that half went to the second load, which was let go.
      expect(await kit.heldBy(company, one, ...loads)).toEqual({ pairs: ["50000", "50000", "0"], unallocated: "0" });
      expect(await kit.paidOf(company, trip, ...loads)).toEqual([
        ["paid", "100000"],
        ["partial", "50000"],
        ["paid", "100000"],
      ]);
      // The set that was replaced is in the history, with who replaced it.
      const history = await app.query<{ before: Array<{ load_id: string; amount_minor: number }> | null; after: Array<{ load_id: string; amount_minor: number }> | null; user_id: string | null }>(
        "SELECT before, after, user_id FROM audit_log WHERE table_name = 'payment_allocations' AND row_id = $1 ORDER BY id",
        [two.id],
      );
      const sets = history.map((entry) => ({ before: entry.before?.map((row) => [row.load_id, row.amount_minor]) ?? null, after: entry.after?.map((row) => [row.load_id, row.amount_minor]) ?? null }));
      const byLoad = (pairs: Array<[string, number]>) => [...pairs].sort((a, b) => a[0].localeCompare(b[0]));
      expect(sets.at(-2)).toEqual({
        before: byLoad([
          [loads[1].id, 100000],
          [loads[2].id, 50000],
        ]),
        after: null,
      });
      expect(sets.at(-1)).toEqual({
        before: null,
        after: byLoad([
          [loads[0].id, 50000],
          [loads[2].id, 100000],
        ]),
      });
      expect(Number(history.at(-1)!.user_id)).toBe(company.ownerUserId);
      await kit.checkInvariant(company.id);
    });

    it("leaves unallocated what the person left so, until it is cleared: then the payment is allocated automatically again", async () => {
      const { loads, one, two } = await scene();

      // Only 300.00 of the second payment, on the third load.
      await kit.ok(await kit.putAllocations(company.owner, two.id, [{ loadId: loads[2].id, amountMinor: "30000" }]));

      expect(await kit.heldBy(company, two, ...loads)).toEqual({ pairs: ["0", "0", "30000"], unallocated: "120000" });
      expect(await kit.heldBy(company, one, ...loads)).toEqual({ pairs: ["100000", "0", "0"], unallocated: "0" });
      expect(await kit.paidOf(company, trip, ...loads)).toEqual([
        ["paid", "100000"],
        ["unpaid", "0"],
        ["partial", "30000"],
      ]);

      // Cleared: nothing by hand any more, the oldest unpaid load first.
      const cleared = (await kit.ok<{ payment: Payment }>(await kit.putAllocations(company.admin, two.id, []))).payment;
      expect(cleared).toMatchObject({ allocatedMinor: "150000", unallocatedMinor: "0" });
      expect(await kit.heldBy(company, two, ...loads)).toEqual({ pairs: ["0", "100000", "50000"], unallocated: "0" });
      // The same set sent twice changes nothing but the history.
      const pairs = [
        { loadId: loads[1].id, amountMinor: "100000" },
        { loadId: loads[2].id, amountMinor: "50000" },
      ];
      const before = (await kit.everything(company.id)).allocations;
      await kit.ok(await kit.putAllocations(company.owner, two.id, pairs));
      expect((await kit.everything(company.id)).allocations).toEqual(before);
      await kit.checkInvariant(company.id);
    });

    it("refuses more than the payment, more than a load, and a load that does not go with the payment; nothing is changed", async () => {
      const { clientId, loads, two } = await scene();
      const stranger = await fresh();
      const strangersLoad = await kit.addLoad(company, trip, { clientId: stranger });
      const soums = await kit.addLoad(company, trip, { clientId, currency: "UZS", amountMinor: "1250000000" });
      const cancelled = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-23" });
      await kit.ok(await kit.cancelLoad(company.owner, cancelled.id));
      const rival = await kit.newCompany("Manual rival");
      const rivalLoad = await kit.addLoad(rival, await kit.startedTrip(rival));
      const before = { mine: await kit.everything(company.id), theirs: await kit.everything(rival.id) };
      const put = (allocations: Array<{ loadId: string; amountMinor: string }>) => kit.putAllocations(company.owner, two.id, allocations);

      // More than the 1 500.00 the payment settled, in one load or in all of them together.
      await kit.refused(
        await put([
          { loadId: loads[0].id, amountMinor: "100000" },
          { loadId: loads[1].id, amountMinor: "50001" },
        ]),
        409,
        "allocation_exceeds_payment",
      );
      // More than the 1 000.00 the load is.
      await kit.refused(await put([{ loadId: loads[0].id, amountMinor: "100001" }]), 409, "allocation_exceeds_load");
      // A load of another client, a load in another currency, a cancelled load, a load of another company, no load at all.
      await kit.refused(await put([{ loadId: strangersLoad.id, amountMinor: "100" }]), 409, "load_mismatch");
      await kit.refused(await put([{ loadId: soums.id, amountMinor: "100" }]), 409, "load_mismatch");
      await kit.refused(await put([{ loadId: cancelled.id, amountMinor: "100" }]), 409, "load_cancelled");
      await kit.refused(await put([{ loadId: rivalLoad.id, amountMinor: "100" }]), 404, "not_found");
      await kit.refused(await put([{ loadId: uuid(), amountMinor: "100" }]), 404, "not_found");
      // What is no allocation at all.
      await kit.refused(
        await put([
          { loadId: loads[0].id, amountMinor: "100" },
          { loadId: loads[0].id, amountMinor: "200" },
        ]),
        400,
        "bad_request",
      );
      for (const amountMinor of ["0", "-1", "1.5", "", "abc", "1e3"]) await kit.refused(await put([{ loadId: loads[0].id, amountMinor }]), 400, "bad_request");
      await kit.refused(await put([{ loadId: NIL, amountMinor: "100" }]), 400, "bad_request");
      await kit.refused(await put([{ loadId: loads[0].id, amountMinor: "100", extra: 1 } as never]), 400, "bad_request");
      await kit.refused(await putJson(app, `/api/payments/${two.id}/allocations`, {}, company.owner), 400, "bad_request");
      await kit.refused(await putJson(app, `/api/payments/${two.id}/allocations`, { allocations: "all" }, company.owner), 400, "bad_request");
      await kit.refused(await kit.putAllocations(company.owner, uuid(), []), 404, "not_found");

      expect({ mine: await kit.everything(company.id), theirs: await kit.everything(rival.id) }).toEqual(before);
    });

    it("the page of a payment offers the loads it may go to: the unpaid ones and its own, and the paid ones when asked", async () => {
      const { loads, one, two } = await scene();

      const page = await kit.ok<PaymentPage>(await get(app, `/api/payments/${two.id}`, company.owner));

      expect(page.payment).toMatchObject({ id: two.id, allocatedMinor: "150000" });
      expect(page).toMatchObject({ today: TODAY, closedThrough: null, dueDays: 30 });
      // The first load is paid in full by the other payment: not offered unless asked for.
      expect(page.loads.map((load) => [load.id, load.amountMinor, load.paidMinor, load.remainderMinor, load.allocatedMinor, load.trip?.id, load.fromCity?.nameRu, load.toCity?.nameUz])).toEqual([
        [loads[1].id, "100000", "100000", "0", "100000", trip, "Ташкент", "Moskva"],
        [loads[2].id, "100000", "50000", "50000", "50000", trip, "Ташкент", "Moskva"],
      ]);
      const all = await kit.ok<PaymentPage>(await get(app, `/api/payments/${two.id}?paid=1`, company.owner));
      expect(all.loads.map((load) => [load.id, load.allocatedMinor])).toEqual([
        [loads[0].id, "0"],
        [loads[1].id, "100000"],
        [loads[2].id, "50000"],
      ]);
      expect((await kit.ok<PaymentPage>(await get(app, `/api/payments/${one.id}`, company.admin))).loads.map((load) => load.id)).toEqual([loads[0].id, loads[2].id]);
      await kit.refused(await get(app, `/api/payments/${uuid()}`, company.owner), 404, "not_found");
      await kit.refused(await get(app, "/api/payments/not-an-id", company.owner), 400, "bad_request");
      await kit.refused(await get(app, `/api/payments/${two.id}?paid=yes`, company.owner), 400, "bad_request");
    });
  });

  describe("who may", () => {
    let company: Company;
    let trip: number;
    let load: LoadBody;
    let payment: PaymentBody;

    beforeAll(async () => {
      company = await kit.newCompany("Roles");
      trip = await kit.startedTrip(company);
      load = await kit.addLoad(company, trip, { amountMinor: "500000" });
      payment = await kit.pay(company);
    });

    /** Every route of this ticket, as a call with a cookie (or none). The changes are sent so that they change nothing they should not. */
    const routes = (): Array<[string, (cookie: string | undefined) => Promise<Response>, number]> => [
      ["GET /api/clients/debts", (cookie) => get(app, "/api/clients/debts", cookie), 200],
      ["GET /api/clients/:id/debt", (cookie) => get(app, `/api/clients/${company.clients[0]}/debt`, cookie), 200],
      ["GET /api/payments/:id", (cookie) => get(app, `/api/payments/${payment.id}`, cookie), 200],
      ["POST /api/payments", (cookie) => kit.postPayment(cookie, kit.paymentBody(company, { receivedAmountMinor: "100" })), 201],
      ["PUT /api/payments/:id", (cookie) => kit.putPayment(cookie, payment.id, kit.paymentEdit(payment, { receivedAmountMinor: String(100000 + Math.floor(Math.random() * 1000)) })), 200],
      ["PUT /api/payments/:id/allocations", (cookie) => kit.putAllocations(cookie, payment.id, [{ loadId: load.id, amountMinor: "100" }]), 200],
      ["POST /api/payments/:id/cancel", async (cookie) => kit.cancelPayment(cookie, cookie === undefined || cookie === company.driver || cookie === company.office ? payment.id : (await kit.pay(company, { receivedAmountMinor: "100" })).id), 200],
    ];

    it("the owner and the admin read and write", async () => {
      for (const cookie of [company.owner, company.admin]) {
        for (const [name, call, status] of routes()) expect((await call(cookie)).status, name).toBe(status);
      }
    });

    it("a driver and the office: 403 on every route, and nothing is written", async () => {
      const before = await kit.everything(company.id);
      for (const cookie of [company.driver, company.office]) {
        for (const [name, call] of routes()) {
          const response = await call(cookie);
          expect(await response.json(), name).toEqual({ error: "forbidden" });
          expect(response.status, name).toBe(403);
        }
      }
      expect(await kit.everything(company.id)).toEqual(before);
    });

    it("nobody without a session: 401 on every route", async () => {
      const before = await kit.everything(company.id);
      for (const [name, call] of routes()) {
        const response = await call(undefined);
        expect(await response.json(), name).toEqual({ error: "unauthorized" });
        expect(response.status, name).toBe(401);
      }
      expect(await kit.everything(company.id)).toEqual(before);
    });

    it("a page of another site cannot write with the owner's cookie: the Origin check holds for the routes of payments", async () => {
      const before = await kit.everything(company.id);
      const foreign = { origin: "https://evil.example" };

      expect((await postJson(app, "/api/payments", kit.paymentBody(company), company.owner, foreign)).status).toBe(403);
      expect((await putJson(app, `/api/payments/${payment.id}`, kit.paymentEdit(payment, { receivedAmountMinor: "7" }), company.owner, foreign)).status).toBe(403);
      expect((await putJson(app, `/api/payments/${payment.id}/allocations`, { allocations: [] }, company.owner, foreign)).status).toBe(403);
      expect((await postJson(app, `/api/payments/${payment.id}/cancel`, undefined, company.owner, foreign)).status).toBe(403);
      expect(await kit.everything(company.id)).toEqual(before);
      // The app's own origin is let through.
      expect((await postJson(app, "/api/payments", kit.paymentBody(company, { receivedAmountMinor: "100" }), company.owner, { origin: app.baseUrl })).status).toBe(201);
    });
  });

  describe("two companies", () => {
    let mine: Company;
    let theirs: Company;
    let their: { trip: number; load: LoadBody; payment: PaymentBody };
    let my: { trip: number; load: LoadBody; payment: PaymentBody };

    beforeAll(async () => {
      mine = await kit.newCompany("Mine");
      theirs = await kit.newCompany("Theirs");
      const prepare = async (company: Company) => {
        const trip = await kit.startedTrip(company);
        const load = await kit.addLoad(company, trip, { amountMinor: "300000" });
        const payment = await kit.pay(company, { receivedAmountMinor: "100000" });
        return { trip, load, payment };
      };
      my = await prepare(mine);
      their = await prepare(theirs);
    });

    it("each sees its own debts and payments and no other", async () => {
      for (const cookie of [mine.owner, mine.admin]) {
        const list = await kit.ok<Debts>(await get(app, "/api/clients/debts", cookie));
        expect(list.debts.map((debt) => [debt.client.id, debt.balanceMinor])).toEqual([[mine.clients[0], "200000"]]);
        expect(list.totals).toEqual({ owedUsdMinor: "200000", prepaidUsdMinor: "0", usdMinor: "200000", currencies: [{ currency: "USD", balanceMinor: "200000", usdMinor: "200000" }] });
        expect(JSON.stringify(list)).not.toContain(String(their.load.id));
        const operations = await kit.ok<{ operations: Array<{ id: string }> }>(await get(app, "/api/cash/operations", cookie));
        expect(operations.operations.map((operation) => operation.id)).toEqual([my.payment.documentId]);
      }
    });

    it("an id of the other company in the path is no id at all: 404, and nothing happens to the other company", async () => {
      const before = { mine: await kit.everything(mine.id), theirs: await kit.everything(theirs.id) };

      for (const cookie of [mine.owner, mine.admin]) {
        await kit.refused(await get(app, `/api/clients/${theirs.clients[0]}/debt`, cookie), 404, "not_found");
        await kit.refused(await get(app, `/api/payments/${their.payment.id}`, cookie), 404, "not_found");
        await kit.refused(await kit.putPayment(cookie, their.payment.id, kit.paymentEdit(my.payment, { receivedAmountMinor: "1" })), 404, "not_found");
        await kit.refused(await kit.cancelPayment(cookie, their.payment.id), 404, "not_found");
        await kit.refused(await kit.putAllocations(cookie, their.payment.id, []), 404, "not_found");
        await kit.refused(await kit.putAllocations(cookie, their.payment.id, [{ loadId: my.load.id, amountMinor: "1" }]), 404, "not_found");
        // Through the cash desk as well: the document of their payment is no document of ours.
        await kit.refused(await postJson(app, `/api/cash/documents/${their.payment.documentId}/cancel`, undefined, cookie), 404, "not_found");
        await kit.refused(await get(app, `/api/cash/documents/${their.payment.documentId}/history`, cookie), 404, "not_found");
      }

      expect({ mine: await kit.everything(mine.id), theirs: await kit.everything(theirs.id) }).toEqual(before);
    });

    it("an id of the other company in the body is no id either: its client, its income type and its loads are not found", async () => {
      const before = { mine: await kit.everything(mine.id), theirs: await kit.everything(theirs.id) };

      await kit.refused(await kit.postPayment(mine.owner, kit.paymentBody(mine, { clientId: theirs.clients[0] })), 404, "not_found");
      await kit.refused(await kit.postPayment(mine.owner, kit.paymentBody(mine, { incomeTypeId: theirs.incomeTypes[0] })), 404, "not_found");
      await kit.refused(await kit.putPayment(mine.owner, my.payment.id, kit.paymentEdit(my.payment, { clientId: theirs.clients[0] })), 404, "not_found");
      await kit.refused(await kit.putPayment(mine.owner, my.payment.id, kit.paymentEdit(my.payment, { incomeTypeId: theirs.incomeTypes[1] })), 404, "not_found");
      await kit.refused(await kit.putAllocations(mine.owner, my.payment.id, [{ loadId: their.load.id, amountMinor: "100" }]), 404, "not_found");

      expect({ mine: await kit.everything(mine.id), theirs: await kit.everything(theirs.id) }).toEqual(before);
    });

    it("an id the other company has used is taken, and the answer says nothing more: 409 id_conflict", async () => {
      const before = { mine: await kit.everything(mine.id), theirs: await kit.everything(theirs.id) };

      // The very same body the other company sent, the id of its payment, the id of its document.
      await kit.refused(await kit.postPayment(mine.owner, their.payment), 409, "id_conflict");
      await kit.refused(await kit.postPayment(mine.owner, kit.paymentBody(mine, { id: their.payment.id })), 409, "id_conflict");
      await kit.refused(await kit.postPayment(mine.owner, kit.paymentBody(mine, { documentId: their.payment.documentId })), 409, "id_conflict");
      await kit.refused(await kit.putPayment(mine.owner, my.payment.id, kit.paymentEdit(my.payment, { documentId: their.payment.documentId, receivedAmountMinor: "1" })), 409, "id_conflict");

      expect({ mine: await kit.everything(mine.id), theirs: await kit.everything(theirs.id) }).toEqual(before);
    });

    it("the same client paying both companies owes each its own", async () => {
      await kit.pay(theirs, { receivedAmountMinor: "200000" });
      expect((await kit.debts(theirs)).debts).toEqual([]);
      expect((await kit.debts(mine)).debts.map((debt) => debt.balanceMinor)).toEqual(["200000"]);
      await kit.checkInvariant(mine.id);
      await kit.checkInvariant(theirs.id);
    });
  });

  describe("what is no payment", () => {
    let company: Company;
    let existing: PaymentBody;
    let load: LoadBody;

    beforeAll(async () => {
      company = await kit.newCompany("Refusals");
      load = await kit.addLoad(company, await kit.startedTrip(company));
      existing = await kit.pay(company, { receivedAmountMinor: "100" });
    });

    it("400 bad_request: a body that is not a payment, and nothing is written", async () => {
      const before = await kit.everything(company.id);
      const body = kit.paymentBody(company);
      const post = (changes: object, without: string[] = []) => {
        const sent: Record<string, unknown> = { ...kit.paymentBody(company), ...changes };
        for (const name of without) delete sent[name];
        return kit.postPayment(company.owner, sent);
      };

      for (const name of ["id", "documentId", "clientId", "incomeTypeId", "docDate", "receivedCurrency", "receivedAmountMinor"]) await kit.refused(await post({}, [name]), 400, "bad_request");
      for (const id of [NIL, "1", "ABCDEF00-0000-4000-8000-000000000000", 7]) {
        await kit.refused(await post({ id }), 400, "bad_request");
        await kit.refused(await post({ documentId: id }), 400, "bad_request");
      }
      for (const amount of ["0", "-5", "1.5", "1e3", "", " 5", "abc", 5, "1234567890123456789"]) {
        await kit.refused(await post({ receivedAmountMinor: amount }), 400, "bad_request");
        await kit.refused(await post({ settledCurrency: "UZS", settledAmountMinor: amount }), 400, "bad_request");
      }
      for (const currency of ["usd", "US", "USDT", "", 840, "XXX"]) await kit.refused(await post({ receivedCurrency: currency }), 400, "bad_request");
      for (const day of ["2026-02-30", "26.11.2026", "2026-11-26T00:00:00Z", "", 20261126]) await kit.refused(await post({ docDate: day }), 400, "bad_request");
      for (const id of [0, -1, 1.5, "1", null]) {
        await kit.refused(await post({ clientId: id }), 400, "bad_request");
        await kit.refused(await post({ incomeTypeId: id }), 400, "bad_request");
      }
      // Another currency than what came asks for the amount it settled; one currency has one amount.
      await kit.refused(await post({ settledCurrency: "UZS" }), 400, "bad_request");
      await kit.refused(await post({ settledCurrency: "USD", settledAmountMinor: "99999" }), 400, "bad_request");
      await kit.refused(await post({ settledAmountMinor: "99999" }), 400, "bad_request");
      // No free text, and nothing the form does not know.
      await kit.refused(await post({ note: "за ноябрь" }), 400, "bad_request");
      await kit.refused(await kit.postPayment(company.owner, [body]), 400, "bad_request");
      await kit.refused(await kit.putPayment(company.owner, existing.id, { ...kit.paymentEdit(existing), id: existing.id }), 400, "bad_request");
      await kit.refused(await kit.putPayment(company.owner, "not-an-id", kit.paymentEdit(existing)), 400, "bad_request");
      await kit.refused(await kit.cancelPayment(company.owner, NIL), 400, "bad_request");
      await kit.refused(await get(app, "/api/clients/debts?currency=usd", company.owner), 400, "bad_request");
      await kit.refused(await get(app, "/api/clients/debts?overdue=yes", company.owner), 400, "bad_request");
      await kit.refused(await get(app, "/api/clients/debts?page=2", company.owner), 400, "bad_request");
      await kit.refused(await get(app, "/api/clients/abc/debt", company.owner), 400, "bad_request");

      expect(await kit.everything(company.id)).toEqual(before);
    });

    it("the settled side may be said in full when it is the same as what came", async () => {
      const body = kit.paymentBody(company, { receivedAmountMinor: "700", settledCurrency: "USD", settledAmountMinor: "700" });
      expect((await kit.ok<{ payment: Payment }>(await kit.postPayment(company.owner, body), 201)).payment).toMatchObject({ settledCurrency: "USD", settledAmountMinor: "700" });
      // And the same payment sent without it is the same payment.
      const { settledCurrency: _currency, settledAmountMinor: _amount, ...bare } = body;
      await kit.ok(await kit.postPayment(company.owner, bare), 200);
    });

    it("404 and 409: what the lists do not have, what is switched off, a day that cannot be, an id that is taken", async () => {
      const gone = await kit.newClient(company.id, "Ушёл");
      await app.query("UPDATE clients SET is_active = false WHERE id = $1", [gone]);
      const off = await kit.idOf("INSERT INTO income_types (company_id, name_ru, name_uz, is_active) VALUES ($1, 'Старый', 'Eski', false) RETURNING id", [company.id]);
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'BYN'", [company.id]);
      const before = await kit.everything(company.id);
      const post = (changes: Partial<PaymentBody>) => kit.postPayment(company.owner, kit.paymentBody(company, changes));

      await kit.refused(await post({ clientId: 999_999_999 }), 404, "not_found");
      await kit.refused(await post({ incomeTypeId: 999_999_999 }), 404, "not_found");
      await kit.refused(await kit.putPayment(company.owner, uuid(), kit.paymentEdit(existing)), 404, "not_found");
      await kit.refused(await kit.cancelPayment(company.owner, uuid()), 404, "not_found");
      await kit.refused(await get(app, "/api/clients/999999999/debt", company.owner), 404, "not_found");
      await kit.refused(await post({ clientId: gone }), 409, "inactive");
      await kit.refused(await post({ incomeTypeId: off }), 409, "inactive");
      await kit.refused(await post({ receivedCurrency: "BYN" }), 409, "inactive");
      await kit.refused(await post({ settledCurrency: "BYN", settledAmountMinor: "100" }), 409, "inactive");
      // Tomorrow; and a currency that has no reference rate yet, on either side.
      await kit.refused(await post({ docDate: "2026-11-27" }), 409, "future_date");
      await kit.refused(await post({ docDate: "2026-11-27", receivedCurrency: "UZS" }), 409, "future_date");
      await kit.refused(await post({ receivedCurrency: "KZT" }), 409, "no_rate");
      await kit.refused(await post({ settledCurrency: "KZT", settledAmountMinor: "100" }), 409, "no_rate");
      await kit.refused(await post({ receivedCurrency: "UZS", docDate: "2026-09-30" }), 409, "no_rate");
      // An amount that is worth less than half a cent is not money to record.
      await kit.refused(await post({ receivedCurrency: "UZS", receivedAmountMinor: "50" }), 400, "bad_request");
      // The id of a payment that is there, with another document; the id of its document, with another content; the id of a document of something else.
      await kit.refused(await post({ id: existing.id }), 409, "id_conflict");
      await kit.refused(await post({ documentId: existing.documentId }), 409, "id_conflict");
      await kit.refused(await kit.postPayment(company.owner, { ...existing, receivedAmountMinor: "101" }), 409, "id_conflict");
      await kit.refused(await kit.postPayment(company.owner, { ...existing, incomeTypeId: company.incomeTypes[1] }), 409, "id_conflict");
      await kit.refused(await kit.postPayment(company.owner, { ...existing, clientId: company.clients[1] }), 409, "id_conflict");
      await kit.refused(await post({ documentId: load.documentId }), 409, "id_conflict");
      await kit.refused(await post({ id: load.id, documentId: load.documentId }), 409, "id_conflict");

      expect(await kit.everything(company.id)).toEqual(before);
    });

    it("two identical requests at the same moment record one payment", async () => {
      const body = kit.paymentBody(company, { clientId: company.clients[2], receivedCurrency: "UZS", receivedAmountMinor: "1250000000" });
      await kit.addLoad(company, await kit.startedTrip(company), { clientId: company.clients[2], loadDate: "2026-11-20", currency: "UZS", amountMinor: "2500000000" });

      const answers = await Promise.all(Array.from({ length: 6 }, () => kit.postPayment(company.owner, body)));

      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
      expect(await app.query("SELECT count(*)::int AS n FROM payments WHERE id = $1", [body.id])).toEqual([{ n: 1 }]);
      // One revaluation, one payment, and the debt as one payment leaves it: 12 500 000.00 at 12 500.
      expect(await app.query("SELECT kind, count(*)::int AS n FROM documents WHERE id IN ($1, $2) GROUP BY kind ORDER BY kind", [body.documentId, revaluationId(body.documentId)])).toEqual([
        { kind: "client_payment", n: 1 },
        { kind: "revaluation", n: 1 },
      ]);
      expect(await kit.receivable(company.id, company.clients[2]!)).toEqual({ UZS: ["1250000000", "100000"] });
      await kit.checkInvariant(company.id);
    });
  });

  describe("the list of debts", () => {
    it("says who owes how much and for how long; a moved clock makes a debt overdue", async () => {
      const company = await kit.newCompany("Aging");
      const trip = await kit.startedTrip(company);
      const [old, recent, ahead] = company.clients as [number, number, number];
      // The first client: a load of the 20th of October (37 days ago), one of the 27th (30 days ago), half of the first paid.
      const first = await kit.addLoad(company, trip, { clientId: old, loadDate: "2026-10-20", amountMinor: "100000" });
      const second = await kit.addLoad(company, trip, { clientId: old, loadDate: "2026-10-27", amountMinor: "200000" });
      await kit.pay(company, { clientId: old, receivedAmountMinor: "50000" });
      // The second: 25 000 000.00 UZS of the 27th of October at 12 000, nothing paid.
      await kit.addLoad(company, trip, { clientId: recent, loadDate: "2026-10-27", currency: "UZS", amountMinor: "2500000000" });
      // The third paid 300.00 ahead.
      await kit.pay(company, { clientId: ahead, receivedAmountMinor: "30000" });

      const list = await kit.debts(company);

      expect(list).toMatchObject({ today: TODAY, closedThrough: null, dueDays: 30 });
      // The longest unpaid first.
      expect(list.debts).toEqual([
        { client: { id: old, name: "Клиент Один" }, currency: "USD", accruedMinor: "300000", paidMinor: "50000", balanceMinor: "250000", usdMinor: "250000", unallocatedMinor: "0", unpaidLoads: 2, oldestUnpaidDate: "2026-10-20", oldestDays: 37, overdue: true },
        { client: { id: recent, name: "Клиент Два" }, currency: "UZS", accruedMinor: "2500000000", paidMinor: "0", balanceMinor: "2500000000", usdMinor: "208333", unallocatedMinor: "0", unpaidLoads: 1, oldestUnpaidDate: "2026-10-27", oldestDays: 30, overdue: false },
        { client: { id: ahead, name: "Клиент Три" }, currency: "USD", accruedMinor: "0", paidMinor: "30000", balanceMinor: "-30000", usdMinor: "-30000", unallocatedMinor: "30000", unpaidLoads: 0, oldestUnpaidDate: null, oldestDays: null, overdue: false },
      ]);
      // In dollars, at what the journal carries the debts at: owed 2 500.00 + 2 083.33, paid ahead 300.00.
      expect(list.totals).toEqual({
        owedUsdMinor: "458333",
        prepaidUsdMinor: "30000",
        usdMinor: "428333",
        currencies: [
          { currency: "USD", balanceMinor: "220000", usdMinor: "220000" },
          { currency: "UZS", balanceMinor: "2500000000", usdMinor: "208333" },
        ],
      });
      // The filters: one currency; the overdue alone.
      expect((await kit.debts(company, "?currency=UZS")).debts.map((debt) => debt.client.id)).toEqual([recent]);
      expect((await kit.debts(company, "?currency=UZS")).totals).toMatchObject({ owedUsdMinor: "208333", prepaidUsdMinor: "0", usdMinor: "208333" });
      expect((await kit.debts(company, "?currency=RUB")).debts).toEqual([]);
      const overdue = await kit.debts(company, "?overdue=1");
      expect(overdue.debts.map((debt) => debt.client.id)).toEqual([old]);
      expect(overdue.totals).toEqual({ owedUsdMinor: "250000", prepaidUsdMinor: "0", usdMinor: "250000", currencies: [{ currency: "USD", balanceMinor: "250000", usdMinor: "250000" }] });
      expect((await kit.debts(company, "?overdue=1&currency=UZS")).debts).toEqual([]);
      expect((await kit.debts(company, "?overdue=0")).debts).toHaveLength(3);
      // The page of the first client: each load with its own age and whether it is overdue.
      const page = await kit.debtOf(company, old);
      expect(page.client).toEqual({ id: old, name: "Клиент Один", isActive: true });
      expect(page.currencies[0]!.loads.map((load) => [load.id, load.kind, load.trip?.id, load.remainderMinor, load.days, load.overdue])).toEqual([
        [first.id, "trip", trip, "50000", 37, true],
        [second.id, "trip", trip, "200000", 30, false],
      ]);

      // A day later the load of the 27th is 31 days old: longer than the 30 a client has.
      app.setNow(new Date(NOON.getTime() + 24 * 60 * 60 * 1000));
      try {
        const tomorrow = await kit.debts(company);
        expect(tomorrow.today).toBe("2026-11-27");
        expect(tomorrow.debts.map((debt) => [debt.client.id, debt.oldestDays, debt.overdue])).toEqual([
          [old, 38, true],
          [recent, 31, true],
          [ahead, null, false],
        ]);
        expect((await kit.debts(company, "?overdue=1")).debts.map((debt) => debt.client.id)).toEqual([old, recent]);
        expect((await kit.debtOf(company, old)).currencies[0]!.loads.map((load) => [load.days, load.overdue])).toEqual([
          [38, true],
          [31, true],
        ]);
        // The company gives its clients ten days, or forty: the same loads, another answer.
        await app.query("UPDATE company_settings SET payment_due_days = 40 WHERE company_id = $1", [company.id]);
        expect((await kit.debts(company)).debts.map((debt) => debt.overdue)).toEqual([false, false, false]);
        expect((await kit.debts(company)).dueDays).toBe(40);
        await app.query("UPDATE company_settings SET payment_due_days = 0 WHERE company_id = $1", [company.id]);
        expect((await kit.debts(company, "?overdue=1")).debts.map((debt) => debt.client.id)).toEqual([old, recent]);
      } finally {
        app.setNow(NOON);
      }
      // Paid in full, the first client is not in the list any more, and the oldest load of the list is the next one.
      await app.query("UPDATE company_settings SET payment_due_days = 30 WHERE company_id = $1", [company.id]);
      await kit.pay(company, { clientId: old, receivedAmountMinor: "50000" });
      expect(await kit.debtLine(company, old)).toMatchObject({ unpaidLoads: 1, oldestUnpaidDate: "2026-10-27", oldestDays: 30, overdue: false });
      await kit.pay(company, { clientId: old, receivedAmountMinor: "200000" });
      expect(await kit.debtLine(company, old)).toBeUndefined();
      expect((await kit.debtOf(company, old)).currencies.map((currency) => [currency.currency, currency.balanceMinor, currency.loads.length, currency.payments.length])).toEqual([["USD", "0", 0, 3]]);
      await kit.checkInvariant(company.id);
    });

    it("a debt of the day the books began (a load of kind 'opening') is paid and aged like any other", async () => {
      const company = await kit.newCompany("Opening");
      const trip = await kit.startedTrip(company);
      const [clientId] = company.clients as [number];
      // Ticket 19 will record these; here the row is written as that ticket will write it: no trip, no route.
      const client = await pool.connect();
      let opening: { id: string; documentId: string };
      try {
        await client.query("BEGIN");
        opening = await insertLoad(client, company.id, { tripId: null, clientId, day: "2026-10-01", amount: 70000 });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const later = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", amountMinor: "100000" });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "170000", balanceMinor: "170000", unpaidLoads: 2, oldestUnpaidDate: "2026-10-01", oldestDays: 56, overdue: true });

      // The oldest first: the opening debt, then the load of the trip.
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });

      const page = await kit.ok<PaymentPage>(await get(app, `/api/payments/${body.id}`, company.owner));
      expect(page.payment.allocations).toEqual(
        [
          { loadId: opening.id, amountMinor: "70000" },
          { loadId: later.id, amountMinor: "30000" },
        ].sort((a, b) => a.loadId.localeCompare(b.loadId)),
      );
      expect(page.loads.map((load) => [load.id, load.kind, load.trip, load.fromCity, load.toCity, load.paidMinor, load.allocatedMinor])).toEqual([
        [opening.id, "opening", null, null, null, "70000", "70000"],
        [later.id, "trip", { id: trip, number: expect.any(Number) }, expect.objectContaining({ nameRu: "Ташкент" }), expect.objectContaining({ nameRu: "Москва" }), "30000", "30000"],
      ]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ balanceMinor: "70000", unpaidLoads: 1, oldestUnpaidDate: "2026-11-20", oldestDays: 6, overdue: false });
      // By hand: all of it on the load of the trip; the opening debt is unpaid again and shows on the page of the client.
      await kit.ok(await kit.putAllocations(company.owner, body.id, [{ loadId: later.id, amountMinor: "100000" }]));
      const debt: ClientDebt = await kit.debtOf(company, clientId);
      expect(debt.currencies[0]!.loads.map((load) => [load.id, load.kind, load.trip, load.fromCity, load.remainderMinor, load.days, load.overdue])).toEqual([[opening.id, "opening", null, null, "70000", 56, true]]);
      await kit.checkInvariant(company.id);
    });
  });

  describe("the cash desk", () => {
    it("counts the payments of clients, lists them with their client, and cancels them as their own route does", async () => {
      const company = await kit.newCompany("Desk");
      const trip = await kit.startedTrip(company);
      const [clientId] = company.clients as [number];
      const load = await kit.addLoad(company, trip, { clientId, amountMinor: "100000" });
      const dollars = await kit.pay(company, { clientId, docDate: "2026-11-25", receivedAmountMinor: "60000" });
      // 5 000 000.00 soums came for 400.00 dollars of the debt.
      const soums = await kit.pay(company, { clientId, receivedCurrency: "UZS", receivedAmountMinor: "500000000", settledCurrency: "USD", settledAmountMinor: "40000" });
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "100000"]]);

      const cash = await kit.ok<{ balances: Array<{ currency: string; amountMinor: string; usdMinor: string; hasMovements: boolean }>; totalUsdMinor: string }>(await get(app, "/api/cash", company.owner));
      expect(cash.balances.filter((balance) => balance.hasMovements).map((balance) => [balance.currency, balance.amountMinor, balance.usdMinor])).toEqual([
        ["USD", "60000", "60000"],
        ["UZS", "500000000", "40000"],
      ]);
      expect(cash.totalUsdMinor).toBe("100000");
      type Operation = { id: string; kind: string; docDate: string; currency: string; amountMinor: string; usdMinor: string; client: { id: number; name: string } | null; paymentId: string | null; expenseId: string | null; hiddenAt: string | null; reverses: { id: string; kind: string } | null };
      const list = async (query = "") => (await kit.ok<{ operations: Operation[] }>(await get(app, `/api/cash/operations${query}`, company.owner))).operations;
      // Newest first: what came into the desk, in the currency it came in, and from whom.
      expect((await list()).map((operation) => [operation.id, operation.kind, operation.docDate, operation.currency, operation.amountMinor, operation.usdMinor, operation.client, operation.paymentId, operation.expenseId])).toEqual([
        [soums.documentId, "client_payment", TODAY, "UZS", "500000000", "40000", { id: clientId, name: "Клиент Один" }, soums.id, null],
        [dollars.documentId, "client_payment", "2026-11-25", "USD", "60000", "60000", { id: clientId, name: "Клиент Один" }, dollars.id, null],
      ]);

      // Cancelled from the list of the desk: the payment is cancelled, and the load is unpaid by that much again.
      const cancelled = (await kit.ok<{ operation: Operation }>(await postJson(app, `/api/cash/documents/${dollars.documentId}/cancel`, undefined, company.owner))).operation;
      expect(cancelled.hiddenAt).not.toBeNull();
      expect((await kit.paymentOf(company, dollars.id)).hiddenAt).not.toBeNull();
      expect(await kit.paidOf(company, trip, load)).toEqual([["partial", "40000"]]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ balanceMinor: "60000", unpaidLoads: 1 });
      await kit.refused(await postJson(app, `/api/cash/documents/${dollars.documentId}/cancel`, undefined, company.owner), 409, "already_hidden");
      // With the hidden ones: the cancelled payment and its reversal, which names the client as well.
      expect((await list("?hidden=1")).map((operation) => [operation.kind, operation.amountMinor, operation.client?.id, operation.reverses?.kind ?? null])).toEqual([
        ["client_payment", "500000000", clientId, null],
        ["reversal", "-60000", clientId, "client_payment"],
        ["client_payment", "60000", clientId, null],
      ]);
      // A revaluation moves no money and is not an operation of the desk.
      const debtInSoums = await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20", currency: "UZS", amountMinor: "1200000000" });
      const paid = await kit.pay(company, { clientId, receivedCurrency: "UZS", receivedAmountMinor: "1200000000" });
      expect(await app.query("SELECT kind FROM documents WHERE id = $1", [revaluationId(paid.documentId)])).toEqual([{ kind: "revaluation" }]);
      expect((await list()).map((operation) => operation.kind)).toEqual(["client_payment", "client_payment"]);
      expect(await kit.paidOf(company, trip, debtInSoums)).toEqual([["paid", "1200000000"]]);
      await kit.checkInvariant(company.id);
    });
  });

  describe("at the same moment", () => {
    let company: Company;
    let trip: number;
    const fresh = async (): Promise<number> => kit.newClient(company.id, `Клиент ${uuid().slice(0, 8)}`);

    beforeAll(async () => {
      company = await kit.newCompany("Racing");
      trip = await kit.startedTrip(company);
    });

    it("payments racing for one load: all are recorded, the load is paid once, the rest of the money waits", async () => {
      const clientId = await fresh();
      const load = await kit.addLoad(company, trip, { clientId, amountMinor: "100000" });
      const bodies = Array.from({ length: 8 }, () => kit.paymentBody(company, { clientId, receivedAmountMinor: "30000" }));

      const answers = await Promise.all(bodies.map((body) => kit.postPayment(company.owner, body)));

      expect(answers.map((answer) => answer.status)).toEqual(bodies.map(() => 201));
      expect(await kit.paidOf(company, trip, load)).toEqual([["paid", "100000"]]);
      // 8 x 300.00 came, 1 000.00 closed the load, 1 400.00 are paid ahead.
      expect(await kit.debtLine(company, clientId)).toMatchObject({ accruedMinor: "100000", paidMinor: "240000", balanceMinor: "-140000", unallocatedMinor: "140000", unpaidLoads: 0 });
      await kit.checkInvariant(company.id);
    });

    it("a payment and a load of one client recorded at the same moment do not miss each other", async () => {
      const clients = await Promise.all(Array.from({ length: 6 }, fresh));

      const answers = await Promise.all(clients.flatMap((clientId) => [kit.postPayment(company.owner, kit.paymentBody(company, { clientId, receivedAmountMinor: "70000" })), kit.postLoad(company.owner, trip, kit.loadBody(company, { clientId, amountMinor: "100000" }))]));

      expect(answers.map((answer) => answer.status)).toEqual(answers.map(() => 201));
      // Whichever came first, the 700.00 are on the load: nobody is left with both a prepayment and an unpaid load.
      for (const clientId of clients) expect(await kit.debtLine(company, clientId), String(clientId)).toMatchObject({ balanceMinor: "30000", unallocatedMinor: "0", unpaidLoads: 1 });
      await kit.checkInvariant(company.id);
    });

    it("everything about one client at once: loads, payments, corrections, cancellations and manual allocations; nothing is answered with a fault", async () => {
      const clientId = await fresh();
      const loads = [await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-20" }), await kit.addLoad(company, trip, { clientId, loadDate: "2026-11-21" })] as [LoadBody, LoadBody];
      const [one, two] = [await kit.pay(company, { clientId, receivedAmountMinor: "100000" }), await kit.pay(company, { clientId, receivedAmountMinor: "100000" })];

      for (let round = 0; round < 6; round++) {
        const answers = await Promise.all([
          // Two payments over the same two loads, named in opposite order.
          kit.putAllocations(company.owner, one.id, [
            { loadId: loads[0].id, amountMinor: "50000" },
            { loadId: loads[1].id, amountMinor: "50000" },
          ]),
          kit.putAllocations(company.admin, two.id, [
            { loadId: loads[1].id, amountMinor: "50000" },
            { loadId: loads[0].id, amountMinor: "50000" },
          ]),
          kit.putLoad(company.owner, loads[0].id, kit.loadEdit(loads[0], { amountMinor: String(100000 - round * 10000) })),
          kit.putPayment(company.admin, two.id, kit.paymentEdit(two, { receivedAmountMinor: String(100000 + round * 5000) })),
          kit.postPayment(company.owner, kit.paymentBody(company, { clientId, receivedAmountMinor: "10000" })),
          kit.postLoad(company.owner, trip, kit.loadBody(company, { clientId, amountMinor: "20000" })),
        ]);
        // A refusal with a code is an answer (a manual allocation may find its load smaller than it was told); a fault is not.
        for (const answer of answers) expect([200, 201, 409]).toContain(answer.status);
        await kit.checkInvariant(company.id);
      }
      await kit.ok(await kit.cancelLoad(company.owner, loads[1].id));
      await kit.checkInvariant(company.id);
    });

    it("the same correction and the same cancellation sent many times at once: written once", async () => {
      const clientId = await fresh();
      await kit.addLoad(company, trip, { clientId, amountMinor: "100000" });
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });
      const edit = kit.paymentEdit(body, { receivedAmountMinor: "60000" });

      const corrections = await Promise.all(Array.from({ length: 5 }, () => kit.putPayment(company.owner, body.id, edit)));
      expect(corrections.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
      expect(await app.query("SELECT count(*)::int AS n FROM documents WHERE reverses_document_id = $1", [body.documentId])).toEqual([{ n: 1 }]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ balanceMinor: "40000" });

      const cancellations = await Promise.all(Array.from({ length: 5 }, () => kit.cancelPayment(company.owner, body.id)));
      expect(cancellations.map((answer) => answer.status).sort()).toEqual([200, 409, 409, 409, 409]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ balanceMinor: "100000", paidMinor: "0" });
      await kit.checkInvariant(company.id);
    });

    /** Waits until this many requests of the server are waiting for a lock of the database. */
    const waiting = async (count: number): Promise<void> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const [row] = await app.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (row!.n >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`${count} requests never came to wait for a lock`);
    };
    /** Holds a row from another connection until `release` is called: what a request that needs the row waits for. */
    const hold = async (sql: string, params: unknown[]): Promise<() => Promise<void>> => {
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query(sql, params);
      return async () => {
        await holder.query("COMMIT");
        holder.release();
      };
    };

    it("a commission moved from one load of a client to another while a payment of the client is allocated: no deadlock, both are written", async () => {
      const clientId = await fresh();
      const category = await kit.idOf("SELECT id FROM expense_categories WHERE company_id = $1 AND has_load_field", [company.id]);
      const pair = [await kit.addLoad(company, trip, { clientId, amountMinor: "100000" }), await kit.addLoad(company, trip, { clientId, amountMinor: "100000" })];
      // The allocation locks the loads in the order of their ids: the commission goes from the first of them to the second.
      const [lower, higher] = pair.sort((a, b) => (a.id < b.id ? -1 : 1)) as [LoadBody, LoadBody];
      const expense = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: category, scope: "trip", tripId: trip, loadId: lower.id, currency: "USD", amountMinor: "1000" };
      await kit.ok(await postJson(app, "/api/cash/expenses", expense, company.owner), 201);

      // The correction of the expense is stopped where it is about to reverse its document, with the load it moves
      // to locked already; the payment then comes to allocate over both loads; then the correction goes on.
      const release = await hold("SELECT 1 FROM documents WHERE id = $1 FOR UPDATE", [expense.id]);
      const { expenseId, ...rest } = expense;
      const moved = putJson(app, `/api/cash/expenses/${expenseId}`, { ...rest, id: uuid(), loadId: higher.id }, company.owner);
      await waiting(1);
      const paid = kit.postPayment(company.owner, kit.paymentBody(company, { clientId, receivedAmountMinor: "150000" }));
      await waiting(2);
      await release();

      expect([(await moved).status, (await paid).status]).toEqual([200, 201]);
      expect(await app.query("SELECT load_id FROM expenses WHERE id = $1", [expenseId])).toEqual([{ load_id: higher.id }]);
      expect(await kit.debtLine(company, clientId)).toMatchObject({ balanceMinor: "50000", unallocatedMinor: "0", unpaidLoads: 1 });
      await kit.checkInvariant(company.id);
    });

    it("a payment cancelled from the cash desk by a document that a correction replaces meanwhile: the corrected payment is not cancelled in its place", async () => {
      const clientId = await fresh();
      const body = await kit.pay(company, { clientId, receivedAmountMinor: "100000" });
      const edit = kit.paymentEdit(body, { receivedAmountMinor: "60000" });

      // Both wait for the client; the correction came first and goes first.
      const release = await hold("SELECT 1 FROM clients WHERE id = $1 FOR UPDATE", [clientId]);
      const corrected = kit.putPayment(company.owner, body.id, edit);
      await waiting(1);
      const cancelled = postJson(app, `/api/cash/documents/${body.documentId}/cancel`, undefined, company.admin);
      await waiting(2);
      await release();

      expect((await corrected).status).toBe(200);
      // The document the admin named is hidden already, by the correction: that is the answer, as it is one moment later.
      await kit.refused(await cancelled, 409, "already_hidden");
      expect(await kit.paymentOf(company, body.id)).toMatchObject({ documentId: edit.documentId, receivedAmountMinor: "60000", hiddenAt: null });
      expect(await kit.debtLine(company, clientId)).toMatchObject({ balanceMinor: "-60000" });
      // Named by the document it has now, it is cancelled.
      await kit.ok(await postJson(app, `/api/cash/documents/${edit.documentId}/cancel`, undefined, company.admin));
      expect((await kit.paymentOf(company, body.id)).hiddenAt).not.toBeNull();
      await kit.checkInvariant(company.id);
    });
  });
});
