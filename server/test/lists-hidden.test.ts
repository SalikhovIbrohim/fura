import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, TODAY, type Company, type Driver } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Lists and counters hold what stands: a cancelled entry and the reversal that cancelled it are in none of them.
 * Sums never filter: a hidden document and its reversal are a pair that comes to nothing, so every figure is the
 * same whether it is read from the list or from the whole journal. One test per list: an entry is recorded, another
 * is recorded and cancelled, a third is corrected (which hides a version of it), and the list and its figures are
 * held against the journal.
 */
describe("lists leave out what was cancelled, and the figures still agree with the journal", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let driver: Driver;
  let trip: { id: number; number: number; truckId: number; plate: string };
  let food: number;
  let tolls: number;
  let other: number;
  let client: number;
  let cities: number[];
  let incomeType: number;

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Lists");
    driver = await kit.newDriver(company, "Списочный");
    trip = await kit.tripOnRoad(company, driver, { salaryMinor: "0" });
    [food, tolls, other] = [await kit.categoryId(company, "Питание"), await kit.categoryId(company, "Платные дороги"), await kit.categoryId(company, "Другое")];
    const one = async (sql: string, params: unknown[]): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
    client = await one("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент списка') RETURNING id", [company.id]);
    cities = [await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент', 'Toshkent') RETURNING id", [company.id]), await one("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Москва', 'Moskva') RETURNING id", [company.id])];
    incomeType = await one("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [company.id]);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** The sum of the US cents of an account over the WHOLE journal of the company, hidden documents and reversals and all. */
  const journal = async (account: string, where = "", params: unknown[] = []): Promise<string> =>
    (await app.query<{ usd: string }>(`SELECT COALESCE(sum(l.usd_minor), 0)::text AS usd FROM entry_lines l WHERE l.company_id = $1 AND l.account = $2 ${where}`, [company.id, account, ...params]))[0]!.usd;
  const cashExpense = async (changes: Record<string, unknown> = {}) => {
    const body = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: tolls, scope: "trip", tripId: trip.id, currency: "USD", amountMinor: "1000", ...changes };
    await kit.ok(await postJson(app, "/api/cash/expenses", body, company.owner), 201);
    return body;
  };
  const cancelDocument = async (id: string, cookie = company.owner) => kit.ok(await postJson(app, `/api/cash/documents/${id}/cancel`, undefined, cookie));

  it("the expenses of the owner's list, with its count and its total", async () => {
    const kept = await kit.spend(driver, food, { amountMinor: "1100" });
    const cancelled = await kit.spend(driver, food, { amountMinor: "2200" });
    await kit.ok(await kit.cancelExpense(driver.cookie, cancelled.id, cancelled.documentId));
    const corrected = await kit.spend(driver, food, { amountMinor: "3300" });
    await kit.ok(await kit.putExpense(driver.cookie, corrected.id, kit.expenseEdit(corrected, { amountMinor: "3400" })));
    const fromCash = await cashExpense({ amountMinor: "500" });
    const gone = await cashExpense({ amountMinor: "600" });
    await cancelDocument(gone.id);

    const list = await kit.expenses(company.owner, `?tripId=${trip.id}`);

    expect(list.expenses.map((expense) => [expense.id, expense.amountMinor]).sort()).toEqual(
      [
        [kept.id, "1100"],
        [corrected.id, "3400"],
        [fromCash.expenseId, "500"],
      ].sort(),
    );
    expect(list.totals).toEqual({ count: 3, usdMinor: "5000" });
    // The same figure from every line of the trip's expenses in the journal, cancelled and reversed ones included.
    expect(await journal("expense", "AND l.trip_id = $3", [trip.id])).toBe(list.totals.usdMinor);
    expect((await kit.expenses(company.owner, `?driverId=${driver.id}`)).totals).toEqual({ count: 2, usdMinor: "4500" });
    expect(await journal("expense", "AND l.driver_id = $3", [driver.id])).toBe("4500");
  });

  it("the driver's own list of expenses", async () => {
    const before = (await kit.myExpenses(driver.cookie, "?limit=200")).expenses;
    const cancelled = await kit.spend(driver, food, { amountMinor: "700" });
    expect((await kit.myExpenses(driver.cookie, "?limit=200")).expenses).toHaveLength(before.length + 1);

    await kit.ok(await kit.cancelExpense(driver.cookie, cancelled.id, cancelled.documentId));

    const after = (await kit.myExpenses(driver.cookie, "?limit=200")).expenses;
    expect(after.map((expense) => expense.id).sort()).toEqual(before.map((expense) => expense.id).sort());
    expect(after.every((expense) => !expense.cancelled)).toBe(true);
    const listed = after.reduce((sum, expense) => sum + BigInt(expense.usdMinor), 0n);
    expect(await journal("expense", "AND l.driver_id = $3", [driver.id])).toBe(String(listed));
  });

  it("the expenses that wait in \"other\" for the admin to move them", async () => {
    const waiting = await kit.spend(driver, other, { amountMinor: "150" });
    const cancelled = await kit.spend(driver, other, { amountMinor: "250" });
    const fromCash = await cashExpense({ categoryId: other, amountMinor: "350" });
    const cashGone = await cashExpense({ categoryId: other, amountMinor: "450" });
    await kit.ok(await kit.cancelExpense(driver.cookie, cancelled.id, cancelled.documentId));
    await cancelDocument(cashGone.id);

    const list = await kit.expenses(company.admin, "?other=1");

    // Both kinds are there to be moved: what a driver paid and what the cash desk paid.
    expect(list.expenses.map((expense) => [expense.id, expense.paidFrom]).sort()).toEqual(
      [
        [waiting.id, "wallet"],
        [fromCash.expenseId, "cash"],
      ].sort(),
    );
    expect(list.totals).toEqual({ count: 2, usdMinor: "500" });
    expect(await journal("expense", "AND l.category_id = $3", [other])).toBe("500");
    // Moved to where it belongs, an expense leaves the list, and the figures move with it.
    await kit.ok(await putJson(app, `/api/cash/expenses/${fromCash.expenseId}`, { id: uuid(), docDate: TODAY, categoryId: tolls, scope: "trip", tripId: trip.id, currency: "USD", amountMinor: "350" }, company.admin));
    expect((await kit.expenses(company.admin, "?other=1")).totals).toEqual({ count: 1, usdMinor: "150" });
    expect(await journal("expense", "AND l.category_id = $3", [other])).toBe("150");
  });

  it("the exchanges, for the owner and for the driver, with what they lost against the reference rate", async () => {
    // 100.00 dollars for 9 000.00 roubles at a rate of 95: 94.74 dollars, 5.26 lost.
    const kept = await kit.exchange(driver);
    const cancelled = await kit.exchange(driver, { toAmountMinor: "800000" });
    await kit.ok(await kit.cancelExchange(driver.cookie, cancelled.id, cancelled.documentId));

    const list = await kit.exchanges(company.owner, `?driverId=${driver.id}`);

    expect(list.exchanges.map((exchange) => exchange.id)).toEqual([kept.id]);
    expect(list.totals).toEqual({ count: 1, fxUsdMinor: "526" });
    expect(await journal("fx_difference", "AND l.trip_id = $3", [trip.id])).toBe("526");
    expect((await kit.myExchanges(driver.cookie)).exchanges.map((exchange) => [exchange.id, exchange.cancelled])).toEqual([[kept.id, false]]);
  });

  it("the operations of the cash desk and its balance", async () => {
    const stays = { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "900000" };
    const goes = { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "123456" };
    await kit.ok(await postJson(app, "/api/cash/contributions", stays, company.owner), 201);
    await kit.ok(await postJson(app, "/api/cash/contributions", goes, company.owner), 201);
    await cancelDocument(goes.id);

    const list = await kit.ok<{ operations: Array<{ id: string; kind: string; usdMinor: string; hiddenAt: string | null }> }>(await get(app, "/api/cash/operations?limit=200", company.owner));

    expect(list.operations.map((operation) => operation.id)).toContain(stays.id);
    expect(list.operations.map((operation) => operation.id)).not.toContain(goes.id);
    expect(list.operations.every((operation) => operation.hiddenAt === null && operation.kind !== "reversal")).toBe(true);
    // What the list shows adds up to the balance, and the balance is the sum over every line of the account.
    const listed = list.operations.reduce((sum, operation) => sum + BigInt(operation.usdMinor), 0n);
    const cash = await kit.ok<{ totalUsdMinor: string }>(await get(app, "/api/cash", company.owner));
    expect(cash.totalUsdMinor).toBe(String(listed));
    expect(await journal("cash")).toBe(cash.totalUsdMinor);
    // Asked for, the cancelled one and its reversal are shown, and take nothing from the balance.
    const all = await kit.ok<{ operations: Array<{ id: string; kind: string; usdMinor: string }> }>(await get(app, "/api/cash/operations?limit=200&hidden=1", company.owner));
    expect(all.operations.filter((operation) => operation.id === goes.id || operation.kind === "reversal").length).toBeGreaterThanOrEqual(2);
    expect(String(all.operations.reduce((sum, operation) => sum + BigInt(operation.usdMinor), 0n))).toBe(cash.totalUsdMinor);
  });

  it("the advances, and what waits for the drivers' confirmation", async () => {
    const waits = await kit.issue(company, driver.id, { amountMinor: "40000" });
    const gone = await kit.issue(company, driver.id, { amountMinor: "70000" });
    await kit.ok(await kit.cancelAdvance(company.owner, gone.id));

    const pending = (await kit.advances(company, "?status=pending&limit=200")).advances.filter((advance) => advance.driver.id === driver.id);

    expect(pending.map((advance) => [advance.id, advance.amountMinor])).toEqual([[waits.id, "40000"]]);
    expect((await kit.advances(company, "?status=cancelled&limit=200")).advances.map((advance) => advance.id)).toContain(gone.id);
    const page = await kit.driverPage(company, driver.id);
    expect(page.advances.map((advance) => advance.id)).toEqual([waits.id]);
    expect(page.wallet.pendingUsdMinor).toBe("40000");
    expect(await journal("advance_pending", "AND l.driver_id = $3", [driver.id])).toBe("40000");
    expect((await kit.myWallet(driver.cookie)).advances.map((advance) => advance.id)).toEqual([waits.id]);
    await kit.ok(await kit.cancelAdvance(company.owner, waits.id));
  });

  it("the movements of a wallet", async () => {
    const stays = await kit.giveBack(company, driver.id, { amountMinor: "300" });
    const goes = await kit.giveBack(company, driver.id, { amountMinor: "999" });
    await cancelDocument(goes.documentId);

    const page = await kit.driverPage(company, driver.id, "?limit=200");

    expect(page.movements.map((movement) => movement.documentId)).toContain(stays.documentId);
    expect(page.movements.map((movement) => movement.documentId)).not.toContain(goes.documentId);
    expect(page.movements.every((movement) => movement.kind !== "reversal")).toBe(true);
    // The movements that are listed add up to what the journal carries the wallet at.
    const listed = page.movements.reduce((sum, movement) => sum + BigInt(movement.usdMinor), 0n);
    expect(page.wallet.carryingUsdMinor).toBe(String(listed));
    expect(await journal("driver_wallet", "AND l.driver_id = $3", [driver.id])).toBe(String(listed));
    expect((await kit.myWallet(driver.cookie, "?limit=200")).movements.map((movement) => movement.documentId)).toEqual(page.movements.map((movement) => movement.documentId));
  });

  it("the entries of a salary; and a payout or an offset sent again after it was cancelled says that it was", async () => {
    const paid = await kit.payout(company, driver.id, { amountMinor: "5000" });
    const payoutGone = await kit.payout(company, driver.id, { amountMinor: "6000" });
    const offsetGone = await kit.offset(company, driver.id, { amountMinor: "7000" });
    await cancelDocument(payoutGone.documentId);
    await kit.ok(await kit.cancelOffset(company.owner, driver.id, offsetGone.documentId));

    const page = await kit.salaryPage(company, driver.id);

    expect(page.entries.map((entry) => entry.documentId)).toEqual([paid.documentId]);
    expect(page.entries.every((entry) => (entry as unknown as { cancelled: boolean }).cancelled === false)).toBe(true);
    expect(page.salary).toEqual({ accruedUsdMinor: "0", paidUsdMinor: "5000", payableUsdMinor: "-5000" });
    // To pay is minus the whole account; the entries that are listed add up to it.
    expect(await journal("driver_payable", "AND l.driver_id = $3", [driver.id])).toBe("5000");
    expect(String(page.entries.reduce((sum, entry) => sum + BigInt(entry.usdMinor), 0n))).toBe(page.salary.payableUsdMinor);
    expect((await kit.mySalary(driver.cookie)).entries.map((entry) => entry.documentId)).toEqual([paid.documentId]);

    // The same request again, after the cancellation: nothing is written, and the answer does not pass the entry off as standing.
    const { entry: _first, salary: _salary, ...payoutBody } = payoutGone;
    const { entry: _second, salary: _other, ...offsetBody } = offsetGone;
    const [payoutAgain, offsetAgain] = [await kit.ok<{ entry: { documentId: string; cancelled: boolean } }>(await kit.postPayout(company.owner, driver.id, payoutBody)), await kit.ok<{ entry: { documentId: string; cancelled: boolean } }>(await kit.postOffset(company.owner, driver.id, offsetBody))];
    expect(payoutAgain.entry).toMatchObject({ documentId: payoutGone.documentId, cancelled: true });
    expect(offsetAgain.entry).toMatchObject({ documentId: offsetGone.documentId, cancelled: true });
    expect(payoutGone.entry).toMatchObject({ cancelled: false });
    expect((await kit.salaryPage(company, driver.id)).salary).toEqual(page.salary);
  });

  it("the page of a trip and the list of trips: loads, expenses, exchanges and the figures", async () => {
    const load = { id: uuid(), documentId: uuid(), clientId: client, fromCityId: cities[0], toCityId: cities[1], loadDate: TODAY, currency: "USD", amountMinor: "200000" };
    const gone = { ...load, id: uuid(), documentId: uuid(), amountMinor: "777700" };
    await kit.ok(await postJson(app, `/api/trips/${trip.id}/loads`, load, company.owner), 201);
    await kit.ok(await postJson(app, `/api/trips/${trip.id}/loads`, gone, company.owner), 201);
    await kit.ok(await postJson(app, `/api/loads/${gone.id}/cancel`, undefined, company.owner));

    const page = await kit.page(company, trip.id);

    expect(page.loads.map((item) => [item.id, item.amountMinor])).toEqual([[load.id, "200000"]]);
    expect(page.trip).toMatchObject({ loadsCount: 1 });
    const shown = { expenses: page.expenses.reduce((sum, expense) => sum + BigInt(expense.usdMinor), 0n) };
    expect(page.totals.incomeUsdMinor).toBe("200000");
    expect(page.totals.expensesUsdMinor).toBe(String(shown.expenses));
    // Each figure of the trip is the whole account in the journal, with nothing left out.
    expect(await journal("income", "AND l.trip_id = $3", [trip.id])).toBe("-200000");
    expect(await journal("expense", "AND l.trip_id = $3", [trip.id])).toBe(page.totals.expensesUsdMinor);
    expect(page.expenses.every((expense) => expense.hiddenAt === null)).toBe(true);
    const listed = (await kit.ok<{ trips: Array<{ id: number; loadsCount: number; totals: unknown }> }>(await get(app, "/api/trips", company.owner))).trips.find((item) => item.id === trip.id)!;
    expect(listed).toMatchObject({ loadsCount: 1, totals: page.totals });
    // The driver's own list of trips counts what he recorded and still stands.
    const mine = (await kit.myTrips(driver.cookie)).find((item) => item.id === trip.id)!;
    const own = (await kit.myExpenses(driver.cookie, `?tripId=${trip.id}&limit=200`)).expenses;
    expect(mine.expensesCount).toBe(own.length);
    expect(mine.expensesUsdMinor).toBe(String(own.reduce((sum, expense) => sum + BigInt(expense.usdMinor), 0n)));
    expect(mine.exchangesCount).toBe((await kit.myExchanges(driver.cookie, `?tripId=${trip.id}`)).exchanges.length);
  });

  it("the debts of clients: the loads that are owed and the payments that stand", async () => {
    type DebtPage = { currencies: Array<{ currency: string; accruedMinor: string; paidMinor: string; balanceMinor: string; loads: Array<{ id: string }>; payments: Array<{ id: string }> }> };
    const pay = async (amountMinor: string) => {
      const payment = { id: uuid(), documentId: uuid(), clientId: client, incomeTypeId: incomeType, docDate: TODAY, receivedCurrency: "USD", receivedAmountMinor: amountMinor };
      await kit.ok(await postJson(app, "/api/payments", payment, company.owner), 201);
      return payment;
    };
    const stays = await pay("50000");
    const goes = await pay("60000");
    await kit.ok(await postJson(app, `/api/payments/${goes.id}/cancel`, undefined, company.owner));

    const debt = (await kit.ok<DebtPage>(await get(app, `/api/clients/${client}/debt`, company.owner))).currencies.find((item) => item.currency === "USD")!;

    // The load of 2 000.00 that stands (the cancelled one of the test above is not owed), and the payment that stands.
    expect(debt.payments.map((payment) => payment.id)).toEqual([stays.id]);
    expect(debt.loads).toHaveLength(1);
    expect(debt).toMatchObject({ accruedMinor: "200000", paidMinor: "50000", balanceMinor: "150000" });
    expect(await journal("client_receivable", "AND l.client_id = $3", [client])).toBe("150000");
    const debts = await kit.ok<{ debts: Array<{ client: { id: number }; balanceMinor: string }> }>(await get(app, "/api/clients/debts", company.owner));
    expect(debts.debts.filter((item) => item.client.id === client).map((item) => item.balanceMinor)).toEqual(["150000"]);
  });

  it("the journal of the company sums to nothing after all of it", async () => {
    expect(await kit.journalSum(company.id)).toBe("0");
  });
});
