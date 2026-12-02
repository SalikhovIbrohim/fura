import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, postJson, putJson, patchJson } from "./helpers/http.js";
import { attempt, rejected, uuid } from "./helpers/journal.js";
import { firstMomentAfter, lastMomentOf, monthEndKit, type Company } from "./helpers/month-end.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

describe("scratch", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;
  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
  });
  afterAll(async () => {
    await app?.close();
  });
  const RATES: ReadonlyArray<readonly [string, string, string]> = [
    ["UZS", "2026-10-01", "12000"],
    ["RUB", "2026-10-01", "100"],
  ];
  const later = <T,>(ms: number, work: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => setTimeout(() => work().then(resolve, reject), ms));

  it("I: races on the opening balances", { timeout: 120_000 }, async () => {
    kit.at("2026-10-20");
    const company = await kit.newCompany("orace", RATES);
    const incomeTypeId = await kit.incomeType(company);
    const tally: Record<string, number> = {};
    const note = (key: string) => { tally[key] = (tally[key] ?? 0) + 1; };
    const cats = await app.query<{ id: number }>("SELECT c.id::int FROM expense_categories c WHERE company_id = $1 AND allow_driver AND proof = 'none' AND NOT has_fuel_fields AND NOT has_load_field AND scope_trip AND NOT EXISTS (SELECT 1 FROM expense_categories s WHERE s.parent_id = c.id)", [company.id]);
    const cat = cats[0]?.id ?? (await kit.newCategory(company, { allowDriver: true, scopeTrip: true, proof: "none" }));
    for (let round = 0; round < 25; round++) {
      const clientId = await kit.newClient(company, `C ${round}`);
      const debt = await kit.openDebt(company, clientId, { docDate: "2026-10-20", loadDate: "2026-10-05", currency: "USD", amountMinor: "100000" });
      const how = round % 2 === 0 ? "correct" : "cancel";
      const [paid, changed] = await Promise.all([
        later(Math.random() * 6, () => postJson(app, "/api/payments", { id: uuid(), documentId: uuid(), clientId, incomeTypeId, docDate: "2026-10-20", receivedCurrency: "USD", receivedAmountMinor: "100000" }, company.owner)),
        later(Math.random() * 6, () => (how === "correct" ? kit.putDebt(company.admin, debt.id, { documentId: uuid(), docDate: "2026-10-20", loadDate: "2026-10-05", currency: "USD", amountMinor: "40000" }) : kit.cancelDebt(company.admin, debt.id))),
      ]);
      const [pb, cb] = [await paid.text(), await changed.text()];
      expect(paid.status, pb).toBeLessThan(500);
      expect(changed.status, cb).toBeLessThan(500);
      note(`debt ${how}: pay ${paid.status} change ${changed.status} ${changed.status >= 400 ? cb : ""}`);
      const state = await app.query<{ amount: string; hidden: boolean; allocated: string; live: string }>(
        `SELECT lo.amount_minor::text AS amount, d.hidden_at IS NOT NULL AS hidden,
                COALESCE((SELECT sum(a.amount_minor) FROM payment_allocations a WHERE a.load_id = lo.id), 0)::text AS allocated,
                COALESCE((SELECT sum(a.amount_minor) FROM live_payment_allocations a WHERE a.load_id = lo.id), 0)::text AS live
           FROM loads lo JOIN documents d ON d.id = lo.accrual_document_id WHERE lo.id = $1`, [debt.id]);
      const s = state[0]!;
      expect(BigInt(s.live) <= BigInt(s.amount), JSON.stringify(s)).toBe(true);
      if (s.hidden) expect(s.live, JSON.stringify(s)).toBe("0");
      // The client: what he owes in the journal is the debts that stand minus the payments that stand.
      const journal = await app.query<{ amount: string }>("SELECT COALESCE(sum(amount_minor),0)::text AS amount FROM entry_lines WHERE company_id = $1 AND account = 'client_receivable' AND client_id = $2", [company.id, clientId]);
      const expected = (s.hidden ? 0n : BigInt(s.amount)) - (paid.status === 201 ? 100000n : 0n);
      expect(journal[0]!.amount, JSON.stringify({ s, tally })).toBe(expected.toString());
    }
    for (let round = 0; round < 25; round++) {
      const driver = await kit.onRoad(company, `D ${round}`);
      const wallet = await kit.openWallet(company, driver.id, { docDate: "2026-10-20", currency: "USD", amountMinor: "100000" });
      const how = round % 2 === 0 ? "correct" : "cancel";
      const [spent, changed] = await Promise.all([
        later(Math.random() * 6, () => kit.postExpense(driver.cookie, kit.expenseBody(cat, { docDate: "2026-10-20", currency: "USD", amountMinor: "1000" }))),
        later(Math.random() * 6, () => (how === "correct" ? kit.putWallet(company.admin, wallet.id, { documentId: uuid(), docDate: "2026-10-20", driverId: driver.id, currency: "USD", amountMinor: "40000" }) : kit.cancelWallet(company.admin, wallet.id))),
      ]);
      const [sb, cb] = [await spent.text(), await changed.text()];
      expect(spent.status, sb).toBeLessThan(500);
      expect(changed.status, cb).toBeLessThan(500);
      note(`wallet ${how}: spend ${spent.status} change ${changed.status} ${changed.status >= 400 ? cb : ""}`);
      // If the correction was refused the opening stands as entered.
      const overview = await kit.opening(company);
      const row = overview.wallets.find((w) => w.driver.id === driver.id);
      if (changed.status === 409) expect(row?.amountMinor).toBe("100000");
    }
    console.log(JSON.stringify(tally, null, 1));
  });
});
