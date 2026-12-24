import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOON, RATES, TODAY, type Company } from "./helpers/advances.js";
import { closingKit } from "./helpers/closing.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * Cash desks (docs/spec.md, section 17): an office member records through a desk of his own, hands the money to the
 * owner by a transfer the owner confirms, and sees neither the owner's desk nor a profit.
 */
describe("cash desks of the office", () => {
  let app: TestApp;
  let kit: ReturnType<typeof closingKit>;
  let company: Company;
  let officeUserId: number;
  let deskId: number;
  let client: number;
  let incomeType: number;
  let general: number;
  let names = 0;

  type Money = { currency: string; amountMinor: string };
  type Overview = { main: Money[]; desks: Array<{ id: number; name: string; balances: Money[] }>; transfers: Array<{ id: string }> };
  type OwnDesk = { desk: { id: number }; balances: Money[]; transfers: Array<{ id: string; status: string }>; operations: Array<{ id: string; kind: string }> };
  const userOf = async (of: Company, role: string) => Number((await app.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE company_id = $1 AND role = $2 ORDER BY user_id LIMIT 1", [of.id, role]))[0]!.user_id);
  const overview = async (cookie: string) => kit.ok<Overview>(await get(app, "/api/desks", cookie));
  const own = async (cookie: string = company.office) => kit.ok<OwnDesk>(await get(app, "/api/office/desk", cookie));
  const usd = (balances: Money[]) => balances.find((item) => item.currency === "USD")?.amountMinor ?? "0";
  const mainUsd = async () => usd((await overview(company.owner)).main);
  const pay = (cookie: string, amountMinor: string, of: { client: number; incomeType: number } = { client, incomeType }) => {
    const body = { id: uuid(), documentId: uuid(), clientId: of.client, incomeTypeId: of.incomeType, docDate: TODAY, receivedCurrency: "USD", receivedAmountMinor: amountMinor };
    return { body, sent: postJson(app, "/api/payments", body, cookie) };
  };
  const send = (cookie: string, body: object) => postJson(app, "/api/desk-transfers", body, cookie);
  const decide = (cookie: string, id: string, what: "confirm" | "cancel") => postJson(app, `/api/desk-transfers/${id}/${what}`, undefined, cookie);
  const refuse = async (sql: string, values: unknown[]) => {
    try {
      await app.query(sql, values);
      return "accepted";
    } catch (error) {
      return (error as { constraint?: string }).constraint;
    }
  };

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    kit = closingKit(app);
    company = await kit.newCompany("Desks");
    officeUserId = await userOf(company, "office");
    client = Number((await app.query<{ id: string }>("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент') RETURNING id", [company.id]))[0]!.id);
    incomeType = Number((await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [company.id]))[0]!.id);
    general = await kit.newCategory(company, { allowOwner: true, scopeCompany: true });
  });

  afterAll(async () => {
    await app?.close();
  });

  it("without a desk the office records nothing; the admin gives a desk to an office member, to nobody else, and only one", async () => {
    expect((await kit.ok<{ desk: null }>(await get(app, "/api/office/desk", company.office))).desk).toBeNull();
    expect((await get(app, "/api/office/desk", company.owner)).status).toBe(403);
    expect((await get(app, "/api/office/options", company.office)).status).toBe(403);
    expect((await pay(company.office, "100").sent).status).toBe(403);
    expect((await send(company.office, { id: uuid(), currency: "USD", amountMinor: "1" })).status).toBe(403);

    expect((await postJson(app, "/api/desks", { name: "Касса оперативника", userId: officeUserId }, company.owner)).status).toBe(403);
    expect(await (await postJson(app, "/api/desks", { name: "Не офис", userId: company.ownerUserId }, company.admin)).json()).toEqual({ error: "not_office" });
    const stranger = await kit.newCompany("Desks elsewhere");
    expect((await postJson(app, "/api/desks", { name: "Чужой", userId: officeUserId }, stranger.admin)).status).toBe(404);
    deskId = (await kit.ok<{ desk: { id: number } }>(await postJson(app, "/api/desks", { name: "Касса оперативника", userId: officeUserId }, company.admin), 201)).desk.id;
    expect(await (await postJson(app, "/api/desks", { name: "Вторая", userId: officeUserId }, company.admin)).json()).toEqual({ error: "desk_exists" });
    // The database says the same to whoever writes past the server.
    expect(await refuse("INSERT INTO cash_desks (company_id, name, user_id) VALUES ($1, 'x', $2)", [company.id, company.ownerUserId])).toBe("cash_desks_office");
    expect(await refuse("UPDATE cash_desks SET user_id = $2 WHERE id = $1", [deskId, company.ownerUserId])).toBe("cash_desks_immutable");
    expect(await refuse("DELETE FROM cash_desks WHERE id = $1", [deskId])).toBe("cash_desks_immutable");

    expect((await own()).desk.id).toBe(deskId);
    expect((await overview(company.owner)).desks.map((desk) => desk.id)).toEqual([deskId]);
    expect((await overview(stranger.owner)).desks).toEqual([]);
    // Switched off, it is no desk; switched on again, it is.
    await kit.ok(await patchJson(app, `/api/desks/${deskId}`, { isActive: false }, company.admin));
    expect((await kit.ok<{ desk: null }>(await get(app, "/api/office/desk", company.office))).desk).toBeNull();
    expect((await patchJson(app, `/api/desks/${deskId}`, { isActive: true }, stranger.admin)).status).toBe(404);
    await kit.ok(await patchJson(app, `/api/desks/${deskId}`, { isActive: true }, company.admin));
  });

  it("what the office records goes through its desk: a payment in, an advance and an expense out, a return in; the owner's desk is the rest", async () => {
    await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: TODAY, currency: "USD", amountMinor: "500000" }, company.owner), 201);
    expect(await mainUsd()).toBe("500000");

    const payment = pay(company.office, "100000");
    await kit.ok(await payment.sent, 201);
    expect(usd((await own()).balances)).toBe("100000");
    expect(await mainUsd()).toBe("500000");
    expect(await app.query("SELECT cash_desk_id::int AS desk FROM desk_documents WHERE document_id = $1", [payment.body.documentId])).toEqual([{ desk: deskId }]);

    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    await kit.tripOnRoad(company, driver);
    const advance = kit.advanceBody(driver.id, { amountMinor: "30000" });
    await kit.ok(await kit.postAdvance(company.office, advance), 201);
    await kit.ok(await kit.confirm(driver.cookie, advance.id), 201);
    expect(usd((await own()).balances)).toBe("70000");
    await kit.ok(await kit.postReturn(company.office, driver.id, kit.returnBody({ amountMinor: "5000" })), 201);
    expect(usd((await own()).balances)).toBe("75000");

    const expense = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: general, scope: "company", currency: "USD", amountMinor: "2000" };
    await kit.ok(await postJson(app, "/api/cash/expenses", expense, company.office), 201);
    expect(usd((await own()).balances)).toBe("73000");
    // The owner's own operations do not touch it, and the two desks add up to the cash of the company.
    await kit.ok(await pay(company.owner, "40000").sent, 201);
    expect(usd((await own()).balances)).toBe("73000");
    expect(await mainUsd()).toBe("540000");
    const cash = await kit.ok<{ balances: Array<{ currency: string; amountMinor: string }> }>(await get(app, "/api/cash", company.owner));
    expect(usd(cash.balances)).toBe("613000");
    expect((await own()).operations.map((item) => item.kind).sort()).toEqual(["advance_issue", "cash_expense", "client_payment", "wallet_return"]);

    // The owner corrects the office's expense and cancels its payment: the desk follows, not the owner's.
    const corrected = uuid();
    await kit.ok(await putJson(app, `/api/cash/expenses/${expense.expenseId}`, { id: corrected, docDate: TODAY, categoryId: general, scope: "company", currency: "USD", amountMinor: "3000" }, company.owner));
    expect(usd((await own()).balances)).toBe("72000");
    expect(await app.query("SELECT cash_desk_id::int AS desk FROM desk_documents WHERE document_id = $1", [corrected])).toEqual([{ desk: deskId }]);
    // Cancelling the payment would take out of the desk more than it holds now: refused, whoever asks (migration 0021).
    await kit.refused(await postJson(app, `/api/payments/${payment.body.id}/cancel`, undefined, company.owner), 409, "not_enough");
    expect(usd((await own()).balances)).toBe("72000");
    expect(await mainUsd()).toBe("540000");
    // The office corrects and cancels nothing, and reads nothing of the owner's.
    expect((await putJson(app, `/api/cash/expenses/${expense.expenseId}`, { id: uuid(), docDate: TODAY, categoryId: general, scope: "company", currency: "USD", amountMinor: "1" }, company.office)).status).toBe(403);
    expect((await postJson(app, `/api/cash/documents/${corrected}/cancel`, undefined, company.office)).status).toBe(403);
    for (const path of ["/api/cash", "/api/cash/operations", "/api/desks", "/api/reports/summary", "/api/trips", "/api/clients/debts"]) expect((await get(app, path, company.office)).status, path).toBe(403);
    expect(await refuse("UPDATE desk_documents SET cash_desk_id = cash_desk_id WHERE document_id = $1", [corrected])).toBe("desk_documents_immutable");
  });

  it("the forms of the office pick from its options: names only, nothing of the money", async () => {
    const options = await kit.ok<Record<string, unknown[]>>(await get(app, "/api/office/options", company.office));
    expect(options.clients).toEqual([{ id: client, name: "Клиент" }]);
    expect((options.categories as Array<{ id: number }>).map((item) => item.id)).toContain(general);
    expect((options.incomeTypes as Array<{ id: number }>).map((item) => item.id)).toContain(incomeType);
    expect(JSON.stringify(options)).not.toMatch(/Minor|profit|salary/i);
    expect((await get(app, "/api/office/options", company.owner)).status).toBe(403);
  });

  it("a transfer counts once the receiver confirms it: the office hands money to the owner, the owner to the office", async () => {
    const [before, mainBefore] = [BigInt(usd((await own()).balances)), BigInt(await mainUsd())];
    expect(before).toBe(72000n);
    expect(await (await send(company.office, { id: uuid(), currency: "USD", amountMinor: "72001" })).json()).toEqual({ error: "not_enough" });
    // The office names no desk; the owner must.
    expect((await send(company.office, { id: uuid(), toDeskId: deskId, currency: "USD", amountMinor: "1" })).status).toBe(400);
    expect((await send(company.owner, { id: uuid(), currency: "USD", amountMinor: "1" })).status).toBe(400);

    const id = uuid();
    const body = { id, currency: "USD", amountMinor: "50000" };
    await kit.ok(await send(company.office, body), 201);
    expect((await send(company.office, body)).status).toBe(200);
    // Sent, not confirmed: still in the desk of the sender, but not to be sent twice.
    expect(BigInt(usd((await own()).balances))).toBe(before);
    expect(await (await send(company.office, { id: uuid(), currency: "USD", amountMinor: "30000" })).json()).toEqual({ error: "not_enough" });
    expect((await overview(company.owner)).transfers.map((item) => item.id)).toEqual([id]);
    expect((await decide(company.office, id, "confirm")).status).toBe(403);
    await kit.ok(await decide(company.owner, id, "confirm"));
    await kit.ok(await decide(company.owner, id, "confirm"));
    expect(BigInt(usd((await own()).balances))).toBe(before - 50000n);
    expect(BigInt(await mainUsd())).toBe(mainBefore + 50000n);
    expect(await (await decide(company.office, id, "cancel")).json()).toEqual({ error: "already_decided" });

    // The other way, and a transfer taken back while it waits.
    const back = uuid();
    await kit.ok(await send(company.owner, { id: back, toDeskId: deskId, currency: "USD", amountMinor: "10000" }), 201);
    expect((await decide(company.owner, back, "confirm")).status).toBe(403);
    await kit.ok(await decide(company.office, back, "confirm"));
    expect(BigInt(usd((await own()).balances))).toBe(before - 40000n);
    const taken = uuid();
    await kit.ok(await send(company.owner, { id: taken, toDeskId: deskId, currency: "USD", amountMinor: "999" }), 201);
    await kit.ok(await decide(company.admin, taken, "cancel"));
    expect(await (await decide(company.office, taken, "confirm")).json()).toEqual({ error: "already_decided" });
    expect(BigInt(usd((await own()).balances))).toBe(before - 40000n);

    // Another company, a driver, and the database.
    const stranger = await kit.newCompany("Transfers elsewhere");
    expect((await decide(stranger.owner, back, "cancel")).status).toBe(404);
    expect((await send(stranger.owner, { id: uuid(), toDeskId: deskId, currency: "USD", amountMinor: "1" })).status).toBe(404);
    const driver = await kit.newDriver(company, `Водитель ${++names}`);
    expect((await send(driver.cookie, { id: uuid(), currency: "USD", amountMinor: "1" })).status).toBe(403);
    expect(await refuse("UPDATE desk_transfers SET status = 'pending', decided_at = NULL, decided_by = NULL WHERE id = $1", [id])).toBe("desk_transfers_immutable");
    expect(await refuse("DELETE FROM desk_transfers WHERE id = $1", [id])).toBe("desk_transfers_immutable");
    expect(await refuse("INSERT INTO desk_transfers (id, company_id, currency_code, amount_minor) VALUES ($1, $2, 'USD', 1)", [uuid(), company.id])).toBe("desk_transfers_sides_check");
    expect(await refuse("INSERT INTO desk_transfers (id, company_id, to_desk_id, currency_code, amount_minor) VALUES ($1, $2, $3, 'USD', 1)", [uuid(), stranger.id, deskId])).toBe("desk_transfers_to_fkey");
  });
  it("a desk does not go below zero: nothing leaves it beyond what it holds, money on its way to the owner is not spent twice, and two requests at once do not pass together", async () => {
    const fresh = await kit.newCompany("Desks zero");
    const desk = (await kit.ok<{ desk: { id: number } }>(await postJson(app, "/api/desks", { name: "Пустая касса", userId: await userOf(fresh, "office") }, fresh.admin), 201)).desk.id;
    const theirClient = Number((await app.query<{ id: string }>("INSERT INTO clients (company_id, name) VALUES ($1, 'Клиент') RETURNING id", [fresh.id]))[0]!.id);
    const theirIncome = Number((await app.query<{ id: string }>("SELECT id FROM income_types WHERE company_id = $1 ORDER BY id LIMIT 1", [fresh.id]))[0]!.id);
    const category = await kit.newCategory(fresh, { allowOwner: true, scopeCompany: true });
    const driver = await kit.newDriver(fresh, `Водитель ${++names}`);
    await kit.tripOnRoad(fresh, driver);
    const held = async (currency = "USD") => (await own(fresh.office)).balances.find((item) => item.currency === currency)?.amountMinor ?? "0";
    const expenseOf = (amountMinor: string, currency = "USD") => ({ id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: category, scope: "company", currency, amountMinor });
    const spend = (cookie: string, body: object) => postJson(app, "/api/cash/expenses", body, cookie);
    const documents = () => kit.count("documents WHERE company_id = $1", [fresh.id]);

    // An empty desk: no expense, no money to a driver; nothing is written, and the owner's desk is not held by this.
    const before = await documents();
    await kit.refused(await spend(fresh.office, expenseOf("500000")), 409, "not_enough");
    await kit.refused(await kit.postAdvance(fresh.office, kit.advanceBody(driver.id, { amountMinor: "30000" })), 409, "not_enough");
    expect(await documents()).toBe(before);
    expect(await held()).toBe("0");
    await kit.ok(await spend(fresh.owner, expenseOf("100")), 201);

    // What it holds may leave it, to the last cent and not a cent more; another currency is another pocket.
    await kit.ok(await pay(fresh.office, "100000", { client: theirClient, incomeType: theirIncome }).sent, 201);
    await kit.refused(await spend(fresh.office, expenseOf("100001")), 409, "not_enough");
    await kit.refused(await spend(fresh.office, expenseOf("1000000", "UZS")), 409, "not_enough");
    const first = expenseOf("10000");
    await kit.ok(await spend(fresh.office, first), 201);
    // The same request again is answered as the first time, and takes nothing more.
    expect((await spend(fresh.office, first)).status).toBe(200);
    expect(await held()).toBe("90000");

    // Money sent to the owner and not confirmed yet is not the desk's to spend.
    const transfer = uuid();
    await kit.ok(await send(fresh.office, { id: transfer, currency: "USD", amountMinor: "60000" }), 201);
    await kit.refused(await spend(fresh.office, expenseOf("30001")), 409, "not_enough");
    await kit.refused(await kit.postAdvance(fresh.office, kit.advanceBody(driver.id, { amountMinor: "30001" })), 409, "not_enough");
    const advance = kit.advanceBody(driver.id, { amountMinor: "10000" });
    await kit.ok(await kit.postAdvance(fresh.office, advance), 201);
    await kit.ok(await decide(fresh.owner, transfer, "confirm"));
    expect(await held()).toBe("20000");

    // Two requests at the same moment: 20 000 is there, each asks for 15 000, one passes.
    const both = await Promise.all([spend(fresh.office, expenseOf("15000")), spend(fresh.office, expenseOf("15000"))]);
    expect(both.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await held()).toBe("5000");
    // And an expense against a transfer: 5 000 is there, one of the two takes it.
    const race = await Promise.all([spend(fresh.office, expenseOf("4000")), send(fresh.office, { id: uuid(), currency: "USD", amountMinor: "4000" })]);
    expect(race.map((response) => response.status).sort()).toEqual([201, 409]);

    // A correction and a cancellation are judged by what they leave, whoever makes them.
    await kit.refused(await putJson(app, `/api/cash/expenses/${first.expenseId}`, { id: uuid(), docDate: TODAY, categoryId: category, scope: "company", currency: "USD", amountMinor: "90000" }, fresh.owner), 409, "not_enough");
    await kit.ok(await putJson(app, `/api/cash/expenses/${first.expenseId}`, { id: uuid(), docDate: TODAY, categoryId: category, scope: "company", currency: "USD", amountMinor: "9000" }, fresh.owner));
    // Cancelling what took money out brings it back, and is never refused.
    await kit.ok(await kit.cancelAdvance(fresh.owner, advance.id));
    await kit.checkInvariant(fresh.id);
    // The database says the same to whoever writes past the server.
    expect(await refuse("INSERT INTO desk_transfers (id, company_id, from_desk_id, currency_code, amount_minor) VALUES ($1, $2, $3, 'USD', 99999999)", [uuid(), fresh.id, desk])).toBe("cash_desks_not_enough");
  });

  it("the owner sees each desk with its dollars, what went through it, and the comment he wrote (docs/spec.md, section 29)", async () => {
    const fresh = await kit.newCompany("Desks of the owner");
    const elsewhere = await kit.newCompany("Desks of another owner");
    const desk = (await kit.ok<{ desk: { id: number } }>(await postJson(app, "/api/desks", { name: "Офис", userId: await userOf(fresh, "office") }, fresh.admin), 201)).desk.id;
    const category = await kit.newCategory(fresh, { allowOwner: true, scopeCompany: true });
    type Board = { totalUsdMinor: string; mainUsdMinor: string; desks: Array<{ usdMinor: string }> };
    type Listed = { operations: Array<{ id: string; note: string | null; desk: { id: number; name: string } | null }> };
    const board = async (cookie: string) => kit.ok<Board>(await get(app, "/api/desks", cookie));
    const listed = async (query: string, cookie = fresh.owner) => (await kit.ok<Listed>(await get(app, `/api/cash/operations${query}`, cookie))).operations;
    const put = (path: string, body: object) => postJson(app, `/api/cash/${path}`, { id: uuid(), docDate: TODAY, currency: "USD", ...body }, fresh.owner);

    await kit.ok(await put("contributions", { amountMinor: "100000", note: "  с карты\n Ташкент " }), 201);
    const dividend = await kit.ok<{ operation: { id: string; note: string } }>(await put("withdrawals", { amountMinor: "10000", note: "за ноябрь" }), 201);
    expect(dividend.operation.note).toBe("за ноябрь");
    // An amount in sums, half of which goes to the office: the desks add up to the total to the cent.
    await kit.ok(await put("contributions", { currency: "UZS", amountMinor: "126505001" }), 201);
    for (const [currency, amountMinor] of [["USD", "30000"], ["UZS", "63252500"]]) {
      const id = uuid();
      await kit.ok(await send(fresh.owner, { id, toDeskId: desk, currency, amountMinor }), 201);
      await kit.ok(await decide(fresh.office, id, "confirm"));
    }
    const spent = { id: uuid(), expenseId: uuid(), docDate: TODAY, categoryId: category, scope: "company", currency: "USD", amountMinor: "500", note: "бумага" };
    await kit.ok(await postJson(app, "/api/cash/expenses", spent, fresh.office), 201);
    const now = await board(fresh.owner);
    expect(BigInt(now.mainUsdMinor) + BigInt(now.desks[0]!.usdMinor)).toBe(BigInt(now.totalUsdMinor));
    expect(now.totalUsdMinor).toBe((await kit.ok<{ totalUsdMinor: string }>(await get(app, "/api/cash", fresh.owner))).totalUsdMinor);
    expect(BigInt(now.desks[0]!.usdMinor)).toBeGreaterThan(29_500n);

    // What went through one desk, and through the owner's.
    expect((await listed(`?desk=${desk}`)).map(({ id, note, desk: through }) => ({ id, note, through }))).toEqual([{ id: spent.id, note: "бумага", through: { id: desk, name: "Офис" } }]);
    expect((await listed("?desk=main")).map((item) => [item.note, item.desk])).toEqual([[null, null], ["за ноябрь", null], ["с карты Ташкент", null]]);
    expect(await listed("")).toHaveLength(4);
    const moved = async (query: string, cookie: string) => (await kit.ok<{ transfers: unknown[] }>(await get(app, `/api/desk-transfers?desk=${query}`, cookie))).transfers.length;
    expect([await moved("main", fresh.owner), await moved(String(desk), fresh.admin)]).toEqual([2, 2]);

    // Nothing of it is another company's, and none of it the office's.
    expect([await listed(`?desk=${desk}`, elsewhere.owner), await moved(String(desk), elsewhere.owner), await moved("main", elsewhere.owner)]).toEqual([[], 0, 0]);
    expect((await get(app, "/api/desk-transfers?desk=main", fresh.office)).status).toBe(403);
    expect((await get(app, "/api/cash/operations?desk=x", fresh.owner)).status).toBe(400);

    // The comment of an expense is corrected with it, and stays when a correction says nothing of it.
    const correct = async (body: object) => (await kit.ok<{ operation: { note: string | null } }>(await putJson(app, `/api/cash/expenses/${spent.expenseId}`, { id: uuid(), docDate: TODAY, categoryId: category, scope: "company", currency: "USD", amountMinor: "400", ...body }, fresh.owner))).operation.note;
    expect([await correct({}), await correct({ note: "картон" }), await correct({ note: "" })]).toEqual(["бумага", "картон", null]);

    // An opening balance has no comment, and the database keeps the comment as it was written.
    expect((await put("opening", { amountMinor: "1", note: "x" })).status).toBe(400);
    expect((await put("withdrawals", { amountMinor: "1", note: "x".repeat(201) })).status).toBe(400);
    expect(await refuse("UPDATE documents SET note = 'иначе' WHERE id = $1", [dividend.operation.id])).toBe("documents_immutable");
    const write = (kind: string, note: string) => refuse("INSERT INTO documents (id, company_id, kind, doc_date, note) VALUES ($1, $2, $3, $4, $5)", [uuid(), fresh.id, kind, TODAY, note]);
    expect([await write("cash_expense", "x"), await write("owner_withdrawal", " ")]).toEqual(["documents_note_kind_check", "documents_note_check"]);
    await kit.checkInvariant(fresh.id);
  });
});
