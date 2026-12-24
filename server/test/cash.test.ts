import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { get, postJson, putJson, signInAs } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/** Noon in Tashkent on Thursday the 26th of November 2026. */
const NOON = new Date("2026-11-26T07:00:00Z");
const TODAY = "2026-11-26";
const TOMORROW = "2026-11-27";

type Named = { id: number; nameRu: string; nameUz: string };
type Operation = {
  id: string;
  seq: string;
  kind: string;
  docDate: string;
  currency: string;
  amountMinor: string;
  usdMinor: string;
  expenseId: string | null;
  scope: string | null;
  category: (Named & { parent: Named | null }) | null;
  truck: { id: number; plate: string } | null;
  trip: { id: number; number: number } | null;
  loadId: string | null;
  createdBy: string | null;
  createdAt: string;
  hiddenAt: string | null;
  hiddenBy: string | null;
  replacedBy: string | null;
  reverses: { id: string; kind: string } | null;
};
type Balance = { currency: string; amountMinor: string; usdMinor: string; negative: boolean; hasMovements: boolean };
type Cash = { today: string; closedThrough: string | null; balances: Balance[]; totalUsdMinor: string };
type Fleet = {
  id: number;
  admin: string;
  owner: string;
  driver: string;
  office: string;
  ownerUserId: number;
  adminUserId: number;
  truckId: number;
  plate: string;
  /** The categories of the starting set by their Russian names. */
  category: Record<string, number>;
};
type ExpenseBody = { id: string; expenseId: string; docDate: string; categoryId: number; scope: string; truckId?: number | null; currency: string; amountMinor: string };

const NIL = "00000000-0000-0000-0000-000000000000";

describe("the cash desk", () => {
  let app: TestApp;
  let fleet: Fleet;
  let rival: Fleet;
  let nextTelegramId = 9000;

  const idOf = async (sql: string, params: unknown[] = []): Promise<number> => Number((await app.query<{ id: string }>(sql, params))[0]!.id);
  const count = async (sql: string, params: unknown[] = []): Promise<number> => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) AS rows`, params))[0]!.n;
  const rate = (companyId: number, currency: string, day: string, unitsPerUsd: string) =>
    app.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, $2, $3, $4, 'manual')", [companyId, currency, day, unitsPerUsd]);

  /** A company with a member of every role signed in, a truck, the starting categories and the rates the tests count by. */
  const newFleet = async (name: string): Promise<Fleet> => {
    const id = (await app.admin.createCompany(`${name} ${nextTelegramId}`)).id;
    const member = async (role: "admin" | "owner" | "driver" | "office", memberName: string) => {
      const telegramId = nextTelegramId++;
      const added = await app.admin.addMember(id, telegramId, memberName, role);
      return { userId: added.userId, cookie: await signInAs(app, telegramId) };
    };
    const [admin, owner, driver, office] = [await member("admin", "Админ"), await member("owner", "Владелец"), await member("driver", "Водитель"), await member("office", "Офис")];
    await rate(id, "UZS", "2026-11-20", "12650.5");
    await rate(id, "UZS", "2026-11-25", "12700");
    await rate(id, "RUB", "2026-11-10", "95");
    await rate(id, "RUB", "2026-11-26", "95.37");
    const plate = `01 A ${String(nextTelegramId).slice(-3)} AA`;
    const categories = await app.query<{ id: string; name_ru: string }>("SELECT id, name_ru FROM expense_categories WHERE company_id = $1", [id]);
    return {
      id,
      admin: admin.cookie,
      owner: owner.cookie,
      driver: driver.cookie,
      office: office.cookie,
      adminUserId: admin.userId,
      ownerUserId: owner.userId,
      truckId: await idOf("INSERT INTO trucks (company_id, plate, trailer_type) VALUES ($1, $2, 'tent') RETURNING id", [id, plate]),
      plate,
      category: Object.fromEntries(categories.map((row) => [row.name_ru, Number(row.id)])),
    };
  };

  const moneyBody = (currency: string, amountMinor: string, docDate = TODAY) => ({ id: uuid(), docDate, currency, amountMinor });
  /** An expense of tyres on the truck, unless said otherwise. */
  const expenseBody = (of: Fleet, changes: Partial<ExpenseBody> = {}): ExpenseBody => ({
    id: uuid(),
    expenseId: uuid(),
    docDate: TODAY,
    categoryId: of.category["Шины"]!,
    scope: "truck",
    truckId: of.truckId,
    currency: "USD",
    amountMinor: "5000",
    ...changes,
  });
  const editBody = (body: ExpenseBody, changes: Partial<ExpenseBody> = {}) => {
    const { expenseId: _expense, ...rest } = { ...body, id: uuid(), ...changes };
    return rest;
  };

  const posted = async (response: Response, status = 201): Promise<Operation> => {
    const body = await response.json();
    expect(body.error, JSON.stringify(body)).toBeUndefined();
    expect(response.status).toBe(status);
    return body.operation;
  };
  const refused = async (response: Response, status: number, error: string) => {
    expect(await response.json()).toEqual({ error });
    expect(response.status).toBe(status);
  };
  const opening = (cookie: string, body: object) => postJson(app, "/api/cash/opening", body, cookie);
  const contribute = (cookie: string, body: object) => postJson(app, "/api/cash/contributions", body, cookie);
  const withdraw = (cookie: string, body: object) => postJson(app, "/api/cash/withdrawals", body, cookie);
  const spend = (cookie: string, body: object) => postJson(app, "/api/cash/expenses", body, cookie);
  const edit = (cookie: string, expenseId: string, body: object) => putJson(app, `/api/cash/expenses/${expenseId}`, body, cookie);
  const cancel = (cookie: string, id: string) => postJson(app, `/api/cash/documents/${id}/cancel`, undefined, cookie);
  const cashOf = async (cookie: string): Promise<Cash> => {
    const response = await get(app, "/api/cash", cookie);
    expect(response.status).toBe(200);
    return response.json();
  };
  /** The balances that are not empty, in short: {"UZS": "500000000 / 39524"}. */
  const balancesOf = async (cookie: string) => Object.fromEntries((await cashOf(cookie)).balances.filter((balance) => balance.hasMovements).map((balance) => [balance.currency, `${balance.amountMinor} / ${balance.usdMinor}`]));
  const operationsOf = async (cookie: string, query = ""): Promise<{ operations: Operation[]; nextBefore: string | null }> => {
    const response = await get(app, `/api/cash/operations${query}`, cookie);
    expect(response.status).toBe(200);
    return response.json();
  };
  const historyOf = async (cookie: string, id: string): Promise<Operation[]> => {
    const response = await get(app, `/api/cash/documents/${id}/history`, cookie);
    expect(response.status).toBe(200);
    return (await response.json()).versions;
  };
  const expenseRow = async (expenseId: string) => (await app.query<Record<string, unknown>>("SELECT document_id, category_id::int AS category_id, scope, truck_id::int AS truck_id, amount_minor::text AS amount_minor, currency_code, paid_from, doc_kind, proof_status, driver_id FROM expenses WHERE id = $1", [expenseId]))[0];
  /** Whatever the journal of a company holds, in numbers: for "nothing was written". */
  const journalOf = async (companyId: number) => ({
    documents: await count("SELECT 1 FROM documents WHERE company_id = $1", [companyId]),
    lines: await count("SELECT 1 FROM entry_lines WHERE company_id = $1", [companyId]),
    expenses: await count("SELECT 1 FROM expenses WHERE company_id = $1", [companyId]),
    outbox: await count("SELECT 1 FROM outbox_messages WHERE company_id = $1", [companyId]),
    hidden: await count("SELECT 1 FROM documents WHERE company_id = $1 AND hidden_at IS NOT NULL", [companyId]),
  });

  beforeAll(async () => {
    app = await startTestApp();
    app.setNow(NOON);
    fleet = await newFleet("Fleet");
    rival = await newFleet("Rival");
  });

  afterAll(async () => {
    await app?.close();
  });

  describe("who may use it", () => {
    /** What the routes that aim at something need to be there: an expense and a contribution, recorded by the owner. */
    type Prepared = { expense: ExpenseBody; contributionId: string };
    const prepare = async (): Promise<Prepared> => {
      const expense = expenseBody(fleet);
      await posted(await spend(fleet.owner, expense));
      return { expense, contributionId: (await posted(await contribute(fleet.owner, moneyBody("USD", "100")))).id };
    };
    /** Every route of the cash desk, as a request with whatever cookie. */
    const routes: Array<{ name: string; ok: number; call: (cookie: string | undefined, prepared: Prepared) => Promise<Response> }> = [
      { name: "GET /api/cash", ok: 200, call: (cookie) => get(app, "/api/cash", cookie) },
      { name: "GET /api/cash/operations", ok: 200, call: (cookie) => get(app, "/api/cash/operations", cookie) },
      { name: "POST /api/cash/opening", ok: 201, call: (cookie) => postJson(app, "/api/cash/opening", moneyBody("USD", "100000"), cookie) },
      { name: "POST /api/cash/contributions", ok: 201, call: (cookie) => postJson(app, "/api/cash/contributions", moneyBody("USD", "100000"), cookie) },
      { name: "POST /api/cash/withdrawals", ok: 201, call: (cookie) => postJson(app, "/api/cash/withdrawals", moneyBody("USD", "100"), cookie) },
      { name: "POST /api/cash/expenses", ok: 201, call: (cookie) => postJson(app, "/api/cash/expenses", expenseBody(fleet), cookie) },
      { name: "PUT /api/cash/expenses/:expenseId", ok: 200, call: (cookie, { expense }) => putJson(app, `/api/cash/expenses/${expense.expenseId}`, editBody(expense, { amountMinor: "6000" }), cookie) },
      { name: "POST /api/cash/documents/:id/cancel", ok: 200, call: (cookie, { contributionId }) => postJson(app, `/api/cash/documents/${contributionId}/cancel`, undefined, cookie) },
      { name: "GET /api/cash/documents/:id/history", ok: 200, call: (cookie, { contributionId }) => get(app, `/api/cash/documents/${contributionId}/history`, cookie) },
    ];
    /** The journal and the forms of the company, row for row. */
    const everything = async () => ({
      documents: await app.query("SELECT id, hidden_at, replaced_by_document_id FROM documents WHERE company_id = $1 ORDER BY seq", [fleet.id]),
      lines: await count("SELECT 1 FROM entry_lines WHERE company_id = $1", [fleet.id]),
      expenses: await app.query("SELECT * FROM expenses WHERE company_id = $1 ORDER BY id", [fleet.id]),
      outbox: await count("SELECT 1 FROM outbox_messages WHERE company_id = $1", [fleet.id]),
    });

    it("the list above is every route the server has under /api/cash", async () => {
      // The server's own table of routes, read from a second instance of the app on the same database.
      const direct = await buildApp({ databaseUrl: app.appDatabaseUrl });
      try {
        await direct.ready();
        const tree = direct.printRoutes({ commonPrefix: false }).split("\n");
        const from = tree.findIndex((line) => /^[├└]── \/api\/cash /.test(line));
        expect(from).toBeGreaterThanOrEqual(0);
        const under = tree.slice(from + 1);
        const until = under.findIndex((line) => /^[├└]── /.test(line));
        const lines = [tree[from]!, ...under.slice(0, until === -1 ? under.length : until)];
        const methods = lines.flatMap((line) => (/\(([A-Z, ]+)\)/.exec(line)?.[1] ?? "").split(", ").filter((method) => method !== "" && method !== "HEAD"));

        expect(methods.sort()).toEqual(routes.map((route) => route.name.split(" ")[0]).sort());
      } finally {
        await direct.close();
      }
    });

    it.each(routes)("$name: the owner and the admin", async (route) => {
      for (const cookie of [fleet.owner, fleet.admin]) {
        const response = await route.call(cookie, await prepare());
        expect((await response.json()).error).toBeUndefined();
        expect(response.status).toBe(route.ok);
      }
    });

    it.each(routes)("$name: nobody without a session (401), not a driver and not the office (403); nothing changes", async (route) => {
      const prepared = await prepare();
      const before = await everything();

      await refused(await route.call(undefined, prepared), 401, "unauthorized");
      await refused(await route.call("safar_session=not-a-session", prepared), 401, "unauthorized");
      await refused(await route.call(fleet.driver, prepared), 403, "forbidden");
      await refused(await route.call(fleet.office, prepared), 403, "forbidden");

      expect(await everything()).toEqual(before);
    });

    it("a request that changes the desk from another site is refused, whoever is signed in", async () => {
      const before = await journalOf(fleet.id);

      const response = await postJson(app, "/api/cash/contributions", moneyBody("USD", "100"), fleet.owner, { origin: "https://evil.example" });

      await refused(response, 403, "forbidden");
      expect(await journalOf(fleet.id)).toEqual(before);
      expect((await postJson(app, "/api/cash/contributions", moneyBody("USD", "100"), fleet.owner, { origin: app.baseUrl })).status).toBe(201);
    });
  });

  describe("an operation", () => {
    it("the opening balance and a contribution bring money in: Dr cash / Cr owner_equity", async () => {
      const company = await newFleet("Lines");
      const first = moneyBody("UZS", "500000000", "2026-11-20");
      const second = moneyBody("USD", "100000");

      const opened = await posted(await opening(company.owner, first));
      const contributed = await posted(await contribute(company.admin, second));

      expect(opened).toEqual({
        id: first.id,
        seq: expect.stringMatching(/^[0-9]+$/),
        kind: "opening_balance",
        docDate: "2026-11-20",
        currency: "UZS",
        // 5 000 000.00 UZS at 12 650.5 are 395.24 dollars.
        amountMinor: "500000000",
        usdMinor: "39524",
        expenseId: null,
        scope: null,
        category: null,
        truck: null,
        trip: null,
        loadId: null,
        paymentId: null,
        client: null,
        advanceId: null,
        driver: null,
        note: null,
        createdBy: "Владелец",
        createdAt: NOON.toISOString(),
        hiddenAt: null,
        hiddenBy: null,
        replacedBy: null,
        reverses: null,
      });
      expect(contributed).toMatchObject({ id: second.id, kind: "owner_contribution", docDate: TODAY, currency: "USD", amountMinor: "100000", usdMinor: "100000", createdBy: "Админ" });
      const lines = await app.query(
        "SELECT d.kind, l.account, l.currency_code, l.amount_minor::text AS amount, l.units_per_usd::text AS rate, l.usd_minor::text AS usd FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 ORDER BY l.id",
        [company.id],
      );
      expect(lines).toEqual([
        { kind: "opening_balance", account: "cash", currency_code: "UZS", amount: "500000000", rate: "12650.50000000", usd: "39524" },
        { kind: "opening_balance", account: "owner_equity", currency_code: "UZS", amount: "-500000000", rate: "12650.50000000", usd: "-39524" },
        { kind: "owner_contribution", account: "cash", currency_code: "USD", amount: "100000", rate: "1.00000000", usd: "100000" },
        { kind: "owner_contribution", account: "owner_equity", currency_code: "USD", amount: "-100000", rate: "1.00000000", usd: "-100000" },
      ]);
      expect(await app.query("SELECT created_by::int AS created_by FROM documents WHERE company_id = $1 ORDER BY seq", [company.id])).toEqual([{ created_by: company.ownerUserId }, { created_by: company.adminUserId }]);
    });

    it("a withdrawal takes money out: Dr owner_equity / Cr cash", async () => {
      const company = await newFleet("Out");
      const body = moneyBody("USD", "20000");

      const withdrawn = await posted(await withdraw(company.owner, body));

      expect(withdrawn).toMatchObject({ id: body.id, kind: "owner_withdrawal", currency: "USD", amountMinor: "-20000", usdMinor: "-20000" });
      expect(await app.query("SELECT account, amount_minor::text AS amount FROM entry_lines WHERE document_id = $1 ORDER BY id", [body.id])).toEqual([
        { account: "owner_equity", amount: "20000" },
        { account: "cash", amount: "-20000" },
      ]);
    });

    it("an expense on a truck: Dr expense (category, truck) / Cr cash, and the form of the expense", async () => {
      const company = await newFleet("Truck");
      const body = expenseBody(company, { currency: "RUB", amountMinor: "1234567" });

      const spent = await posted(await spend(company.owner, body));

      expect(spent).toMatchObject({
        id: body.id,
        kind: "cash_expense",
        currency: "RUB",
        // 12 345.67 RUB at 95.37 are 129.45 dollars.
        amountMinor: "-1234567",
        usdMinor: "-12945",
        expenseId: body.expenseId,
        scope: "truck",
        category: { id: company.category["Шины"], nameRu: "Шины", nameUz: "Shinalar", parent: null },
        truck: { id: company.truckId, plate: company.plate },
      });
      expect(await app.query("SELECT account, amount_minor::text AS amount, usd_minor::text AS usd, category_id::int AS category_id, truck_id::int AS truck_id FROM entry_lines WHERE document_id = $1 ORDER BY id", [body.id])).toEqual([
        { account: "expense", amount: "1234567", usd: "12945", category_id: company.category["Шины"], truck_id: company.truckId },
        { account: "cash", amount: "-1234567", usd: "-12945", category_id: null, truck_id: null },
      ]);
      expect(await app.query("SELECT kind, truck_id::int AS truck_id FROM documents WHERE id = $1", [body.id])).toEqual([{ kind: "cash_expense", truck_id: company.truckId }]);
      expect(await expenseRow(body.expenseId)).toEqual({
        document_id: body.id,
        category_id: company.category["Шины"],
        scope: "truck",
        truck_id: company.truckId,
        amount_minor: "1234567",
        currency_code: "RUB",
        paid_from: "cash",
        doc_kind: "cash_expense",
        proof_status: "not_required",
        driver_id: null,
      });
    });

    it("an expense on the company names no truck; a subcategory is shown with its category", async () => {
      const company = await newFleet("Office");
      const office = expenseBody(company, { categoryId: company.category["Связь и офис"]!, scope: "company", truckId: null, currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" });
      const engine = expenseBody(company, { categoryId: company.category["Двигатель"]! });

      const spent = await posted(await spend(company.owner, office));
      const repaired = await posted(await spend(company.owner, engine));

      // 250 000.00 UZS at 12 700 are 19.685... dollars: 19.69.
      expect(spent).toMatchObject({ scope: "company", truck: null, amountMinor: "-25000000", usdMinor: "-1969", category: { nameRu: "Связь и офис", parent: null } });
      expect(await app.query("SELECT truck_id FROM entry_lines WHERE document_id = $1 AND account = 'expense'", [office.id])).toEqual([{ truck_id: null }]);
      expect(await expenseRow(office.expenseId)).toMatchObject({ scope: "company", truck_id: null });
      expect(repaired.category).toEqual({ id: company.category["Двигатель"], nameRu: "Двигатель", nameUz: "Dvigatel", parent: { id: company.category["Ремонт"], nameRu: "Ремонт", nameUz: "Taʼmirlash" } });
      // `truckId` may also simply be left out.
      const { truckId: _none, ...withoutTruck } = expenseBody(company, { categoryId: company.category["Связь и офис"]!, scope: "company" });
      expect((await spend(company.owner, withoutTruck)).status).toBe(201);
    });

    it("an amount beyond what a JavaScript number holds is kept to the last unit", async () => {
      const company = await newFleet("Huge");
      // 2^53 + 1 tiyin.
      const body = moneyBody("UZS", "9007199254740993");

      const opened = await posted(await opening(company.owner, body));

      expect(opened).toMatchObject({ amountMinor: "9007199254740993", usdMinor: "709228287775" });
      expect((await cashOf(company.owner)).balances.find((balance) => balance.currency === "UZS")).toMatchObject({ amountMinor: "9007199254740993", usdMinor: "709228287775" });
      expect((await cashOf(company.owner)).totalUsdMinor).toBe("709228287775");
    });
  });

  describe("the balance", () => {
    it("after a run of operations in three currencies is what a hand calculation says", async () => {
      const company = await newFleet("Sum");
      const { owner } = company;
      // No movement yet: every currency of the company, each at zero.
      const empty = await cashOf(owner);
      expect(empty.balances.map((balance) => balance.currency)).toEqual(["USD", "BYN", "CNY", "KGS", "KZT", "RUB", "UZS"]);
      expect(empty.balances.every((balance) => balance.amountMinor === "0" && balance.usdMinor === "0" && !balance.negative && !balance.hasMovements)).toBe(true);
      expect(empty).toMatchObject({ today: TODAY, closedThrough: null, totalUsdMinor: "0" });

      // a. Opening balance: 1 000.00 USD.
      await posted(await opening(owner, moneyBody("USD", "100000", "2026-11-20")));
      // b. Opening balance: 5 000 000.00 UZS at 12 650.5 = 395.2412... -> 395.24.
      await posted(await opening(owner, moneyBody("UZS", "500000000", "2026-11-20")));
      // c. Contribution: 50 000.00 RUB at 95.37 = 524.2738... -> 524.27.
      await posted(await contribute(owner, moneyBody("RUB", "5000000")));
      expect(await balancesOf(owner)).toEqual({ USD: "100000 / 100000", UZS: "500000000 / 39524", RUB: "5000000 / 52427" });

      // d. Tyres on the truck: 12 345.67 RUB at 95.37 = 129.4502... -> 129.45.
      const tyres = expenseBody(company, { currency: "RUB", amountMinor: "1234567" });
      await posted(await spend(owner, tyres));
      // e. The office, on the company: 250 000.00 UZS at 12 700 (the 25th) = 19.6850... -> 19.69.
      const office = expenseBody(company, { categoryId: company.category["Связь и офис"]!, scope: "company", truckId: null, currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" });
      await posted(await spend(owner, office));
      // f. Withdrawal: 200.00 USD.
      await posted(await withdraw(owner, moneyBody("USD", "20000")));
      expect(await balancesOf(owner)).toEqual({ USD: "80000 / 80000", UZS: "475000000 / 37555", RUB: "3765433 / 39482" });
      expect((await cashOf(owner)).totalUsdMinor).toBe(String(80000 + 37555 + 39482));

      // g. The tyres were 10 000.00 RUB, not 12 345.67: 10 000.00 at 95.37 = 104.8547... -> 104.85.
      await posted(await edit(owner, tyres.expenseId, editBody(tyres, { amountMinor: "1000000" })), 200);
      // h. The office expense is cancelled.
      await posted(await cancel(owner, office.id), 200);

      // USD: 1 000.00 - 200.00. UZS: the opening balance alone. RUB: 50 000.00 - 10 000.00; 524.27 - 104.85.
      expect(await balancesOf(owner)).toEqual({ USD: "80000 / 80000", UZS: "500000000 / 39524", RUB: "4000000 / 41942" });
      const cash = await cashOf(owner);
      expect(cash.totalUsdMinor).toBe("161466");
      expect(cash.balances.filter((balance) => balance.hasMovements).map((balance) => balance.currency)).toEqual(["USD", "RUB", "UZS"]);
      expect(cash.balances.some((balance) => balance.negative)).toBe(false);
      // The admin reads the same desk; the journal as a whole is still nothing.
      expect(await cashOf(company.admin)).toEqual(cash);
      expect(await app.query("SELECT sum(usd_minor)::int AS total FROM entry_lines WHERE company_id = $1", [company.id])).toEqual([{ total: 0 }]);
    });

    it("may go below zero: an expense is recorded before where the money came from, and the currency is marked", async () => {
      const company = await newFleet("Minus");

      await posted(await spend(company.owner, expenseBody(company, { currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" })));
      await posted(await withdraw(company.owner, moneyBody("USD", "100")));

      const cash = await cashOf(company.owner);
      expect(cash.balances.filter((balance) => balance.hasMovements)).toEqual([
        { currency: "USD", amountMinor: "-100", usdMinor: "-100", negative: true, hasMovements: true },
        { currency: "UZS", amountMinor: "-25000000", usdMinor: "-1969", negative: true, hasMovements: true },
      ]);
      expect(cash.totalUsdMinor).toBe("-2069");

      // The money is recorded afterwards: the mark goes.
      await posted(await contribute(company.owner, moneyBody("UZS", "30000000", "2026-11-25")));
      expect((await cashOf(company.owner)).balances.find((balance) => balance.currency === "UZS")).toMatchObject({ amountMinor: "5000000", negative: false });
    });

    it("lists a currency that was switched off for as long as money in it stands in the desk", async () => {
      const company = await newFleet("Off");
      await posted(await contribute(company.owner, moneyBody("RUB", "5000000")));
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code IN ('RUB', 'KZT')", [company.id]);

      const currencies = (await cashOf(company.owner)).balances.map((balance) => balance.currency);

      expect(currencies).toContain("RUB");
      expect(currencies).not.toContain("KZT");
      await refused(await contribute(company.owner, moneyBody("RUB", "100")), 409, "inactive");
    });

    it("says the day the forms start from and the day the periods are closed through", async () => {
      const company = await newFleet("Days");
      await app.query("UPDATE company_settings SET closed_through = '2026-10-31' WHERE company_id = $1", [company.id]);

      expect(await cashOf(company.owner)).toMatchObject({ today: TODAY, closedThrough: "2026-10-31" });

      // The day is that of the installation's time zone, not of the machine: late evening in UTC is tomorrow in Tashkent.
      app.setNow(new Date("2026-11-26T20:30:00Z"));
      try {
        expect((await cashOf(company.owner)).today).toBe(TOMORROW);
      } finally {
        app.setNow(NOON);
      }
    });
  });

  describe("the list of operations", () => {
    let company: Fleet;
    let ids: Record<string, string>;
    let tyres: ExpenseBody;
    let office: ExpenseBody;

    beforeAll(async () => {
      company = await newFleet("List");
      const { owner } = company;
      tyres = expenseBody(company, { currency: "RUB", amountMinor: "1234567", docDate: "2026-11-26" });
      office = expenseBody(company, { categoryId: company.category["Связь и офис"]!, scope: "company", truckId: null, currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" });
      // Written in this order; dated as said.
      ids = {
        usd: (await posted(await opening(owner, moneyBody("USD", "100000", "2026-11-20")))).id,
        uzs: (await posted(await opening(owner, moneyBody("UZS", "500000000", "2026-11-20")))).id,
        rub: (await posted(await contribute(owner, moneyBody("RUB", "5000000", "2026-11-26")))).id,
        tyres: (await posted(await spend(owner, tyres))).id,
        office: (await posted(await spend(owner, office))).id,
        out: (await posted(await withdraw(owner, moneyBody("USD", "20000", "2026-11-24")))).id,
      };
    });

    it("is newest first: by the day of the operation, then by the order of writing", async () => {
      const { operations, nextBefore } = await operationsOf(company.owner);

      expect(operations.map((operation) => operation.id)).toEqual([ids.tyres, ids.rub, ids.office, ids.out, ids.uzs, ids.usd]);
      expect(operations.map((operation) => `${operation.docDate} ${operation.kind} ${operation.amountMinor} ${operation.currency}`)).toEqual([
        "2026-11-26 cash_expense -1234567 RUB",
        "2026-11-26 owner_contribution 5000000 RUB",
        "2026-11-25 cash_expense -25000000 UZS",
        "2026-11-24 owner_withdrawal -20000 USD",
        "2026-11-20 opening_balance 500000000 UZS",
        "2026-11-20 opening_balance 100000 USD",
      ]);
      expect(nextBefore).toBeNull();
      expect(operations.find((operation) => operation.id === ids.tyres)).toMatchObject({ expenseId: tyres.expenseId, category: { nameRu: "Шины" }, truck: { plate: company.plate }, createdBy: "Владелец", createdAt: NOON.toISOString() });
      expect(await operationsOf(company.admin)).toEqual({ operations, nextBefore });
    });

    it("is read page by page with the cursor of the page before, without a gap or a repeat", async () => {
      const seen: string[] = [];
      let query = "?limit=4";
      const sizes: number[] = [];
      for (let page = 0; page < 5; page++) {
        const { operations, nextBefore } = await operationsOf(company.owner, query);
        sizes.push(operations.length);
        seen.push(...operations.map((operation) => operation.id));
        if (nextBefore === null) break;
        expect(nextBefore).toMatch(/^\d{4}-\d{2}-\d{2}:\d+$/);
        query = `?limit=4&before=${encodeURIComponent(nextBefore)}`;
      }

      expect(sizes).toEqual([4, 2]);
      expect(seen).toEqual([ids.tyres, ids.rub, ids.office, ids.out, ids.uzs, ids.usd]);
      // A page that ends exactly at the end says there is nothing after it.
      expect((await operationsOf(company.owner, "?limit=6")).nextBefore).toBeNull();
      expect((await operationsOf(company.owner, "?limit=5")).nextBefore).not.toBeNull();
      const one = await operationsOf(company.owner, "?limit=1");
      expect(one.operations.map((operation) => operation.id)).toEqual([ids.tyres]);
    });

    it("is narrowed to the days asked for, both ends included", async () => {
      const days = async (query: string) => (await operationsOf(company.owner, query)).operations.map((operation) => operation.id);

      expect(await days("?from=2026-11-25")).toEqual([ids.tyres, ids.rub, ids.office]);
      expect(await days("?to=2026-11-24")).toEqual([ids.out, ids.uzs, ids.usd]);
      expect(await days("?from=2026-11-24&to=2026-11-25")).toEqual([ids.office, ids.out]);
      expect(await days("?from=2026-11-27")).toEqual([]);
      expect(await days("?from=2026-11-20&to=2026-11-26&limit=2")).toEqual([ids.tyres, ids.rub]);
    });

    it("refuses a query that is not one", async () => {
      for (const query of ["?limit=0", "?limit=201", "?limit=ten", "?limit=-1", "?from=2026-02-30", "?to=yesterday", "?before=12", "?before=2026-13-01:5", "?hidden=yes", "?page=2"]) {
        await refused(await get(app, `/api/cash/operations${query}`, company.owner), 400, "bad_request");
      }
      expect((await get(app, "/api/cash/operations?limit=200&hidden=0", company.owner)).status).toBe(200);
    });

    it("leaves out what was cancelled or corrected, and the reversals, unless asked for them", async () => {
      const corrected = await posted(await edit(company.owner, tyres.expenseId, editBody(tyres, { amountMinor: "1000000" })), 200);
      await posted(await cancel(company.admin, ids.office!), 200);

      const live = (await operationsOf(company.owner)).operations;
      const all = (await operationsOf(company.owner, "?hidden=1")).operations;

      expect(live.map((operation) => operation.id)).toEqual([corrected.id, ids.rub, ids.out, ids.uzs, ids.usd]);
      expect(live.every((operation) => operation.hiddenAt === null && operation.kind !== "reversal")).toBe(true);
      expect(all).toHaveLength(9);
      const short = all.map((operation) => `${operation.docDate} ${operation.kind}${operation.reverses ? ` of ${operation.reverses.kind}` : ""} ${operation.amountMinor} ${operation.currency}${operation.hiddenAt ? " hidden" : ""}`);
      expect(short).toEqual([
        "2026-11-26 cash_expense -1000000 RUB",
        "2026-11-26 reversal of cash_expense 1234567 RUB",
        "2026-11-26 cash_expense -1234567 RUB hidden",
        "2026-11-26 owner_contribution 5000000 RUB",
        "2026-11-25 reversal of cash_expense 25000000 UZS",
        "2026-11-25 cash_expense -25000000 UZS hidden",
        "2026-11-24 owner_withdrawal -20000 USD",
        "2026-11-20 opening_balance 500000000 UZS",
        "2026-11-20 opening_balance 100000 USD",
      ]);
      // What is on the full list sums to the balance, currency by currency: nothing needs a filter.
      const sums: Record<string, bigint> = {};
      for (const operation of all) sums[operation.currency] = (sums[operation.currency] ?? 0n) + BigInt(operation.amountMinor);
      expect(sums).toEqual({ USD: 80000n, UZS: 500000000n, RUB: 4000000n });
      // The hidden say who hid them and when, and what replaced them; the reversals say what they reverse.
      const old = all.find((operation) => operation.id === ids.tyres)!;
      expect(old).toMatchObject({ hiddenBy: "Владелец", hiddenAt: NOON.toISOString(), replacedBy: corrected.id, expenseId: null });
      expect(all.find((operation) => operation.id === ids.office)).toMatchObject({ hiddenBy: "Админ", replacedBy: null, expenseId: office.expenseId });
      expect(all.find((operation) => operation.reverses?.id === ids.tyres)).toMatchObject({ kind: "reversal", category: { nameRu: "Шины" }, truck: { plate: company.plate }, createdBy: "Владелец" });
      expect(corrected).toMatchObject({ expenseId: tyres.expenseId, hiddenAt: null });
    });
  });

  describe("a correction of an expense", () => {
    it("reverses the old document, writes a new one, and re-points the expense, which keeps its id", async () => {
      const company = await newFleet("Edit");
      const body = expenseBody(company, { currency: "RUB", amountMinor: "1234567" });
      await posted(await spend(company.owner, body));
      const change = editBody(body, { amountMinor: "1000000", categoryId: company.category["Двигатель"]!, docDate: "2026-11-25" });
      app.setNow(new Date("2026-11-26T08:00:00Z"));

      const corrected = await posted(await edit(company.admin, body.expenseId, change), 200).finally(() => app.setNow(NOON));

      expect(corrected).toMatchObject({
        id: change.id,
        kind: "cash_expense",
        docDate: "2026-11-25",
        // 10 000.00 RUB at 95, the rate in force on the 25th: 105.26.
        amountMinor: "-1000000",
        usdMinor: "-10526",
        expenseId: body.expenseId,
        category: { nameRu: "Двигатель", parent: { nameRu: "Ремонт" } },
        createdBy: "Админ",
        createdAt: "2026-11-26T08:00:00.000Z",
        hiddenAt: null,
      });
      expect(await expenseRow(body.expenseId)).toMatchObject({ document_id: change.id, category_id: company.category["Двигатель"], amount_minor: "1000000", currency_code: "RUB", scope: "truck", truck_id: company.truckId });
      expect(await count("SELECT 1 FROM expenses WHERE company_id = $1", [company.id])).toBe(1);
      // The old document: hidden by its reversal (of its own date and rate), replaced by the new one.
      const documents = await app.query("SELECT id, kind, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, hidden_by::int AS hidden_by, replaced_by_document_id AS replaced_by, reverses_document_id AS reverses FROM documents WHERE company_id = $1 ORDER BY seq", [company.id]);
      expect(documents).toEqual([
        { id: body.id, kind: "cash_expense", doc_date: TODAY, hidden_by: company.adminUserId, replaced_by: change.id, reverses: null },
        { id: expect.any(String), kind: "reversal", doc_date: TODAY, hidden_by: null, replaced_by: null, reverses: body.id },
        { id: change.id, kind: "cash_expense", doc_date: "2026-11-25", hidden_by: null, replaced_by: null, reverses: null },
      ]);
      expect(await balancesOf(company.owner)).toEqual({ RUB: "-1000000 / -10526" });
    });

    it("may change everything a person picked: the scope, the truck, the currency", async () => {
      const company = await newFleet("Everything");
      const body = expenseBody(company, { categoryId: company.category["Другое"]!, currency: "RUB", amountMinor: "1234567" });
      await posted(await spend(company.owner, body));

      const corrected = await posted(await edit(company.owner, body.expenseId, editBody(body, { scope: "company", truckId: null, currency: "UZS", amountMinor: "25000000" })), 200);

      expect(corrected).toMatchObject({ scope: "company", truck: null, currency: "UZS", amountMinor: "-25000000", usdMinor: "-1969" });
      expect(await expenseRow(body.expenseId)).toMatchObject({ scope: "company", truck_id: null, currency_code: "UZS", amount_minor: "25000000" });
      expect(await app.query("SELECT truck_id FROM documents WHERE id = $1", [corrected.id])).toEqual([{ truck_id: null }]);
      expect(await balancesOf(company.owner)).toEqual({ RUB: "0 / 0", UZS: "-25000000 / -1969" });
    });

    it("the history shows the versions, oldest first, with who and when; from any of them", async () => {
      const company = await newFleet("History");
      const body = expenseBody(company, { amountMinor: "5000" });
      await posted(await spend(company.owner, body));
      app.setNow(new Date("2026-11-26T08:00:00Z"));
      const second = await posted(await edit(company.admin, body.expenseId, editBody(body, { amountMinor: "6000" })), 200);
      app.setNow(new Date("2026-11-26T09:00:00Z"));
      const third = await posted(await edit(company.owner, body.expenseId, editBody(body, { amountMinor: "7000" })), 200);
      app.setNow(new Date("2026-11-26T10:00:00Z"));
      await posted(await cancel(company.admin, third.id), 200);
      app.setNow(NOON);

      const versions = await historyOf(company.owner, second.id);

      expect(versions.map((version) => `${version.amountMinor} by ${version.createdBy} at ${version.createdAt.slice(11, 16)}; hidden by ${version.hiddenBy} at ${version.hiddenAt?.slice(11, 16)}; replaced: ${version.replacedBy !== null}`)).toEqual([
        "-5000 by Владелец at 07:00; hidden by Админ at 08:00; replaced: true",
        "-6000 by Админ at 08:00; hidden by Владелец at 09:00; replaced: true",
        "-7000 by Владелец at 09:00; hidden by Админ at 10:00; replaced: false",
      ]);
      expect(versions.map((version) => version.id)).toEqual([body.id, second.id, third.id]);
      expect(versions.map((version) => version.replacedBy)).toEqual([second.id, third.id, null]);
      for (const id of [body.id, third.id]) expect(await historyOf(company.admin, id)).toEqual(versions);
      // An operation that was never corrected is a history of one.
      const lonely = await posted(await contribute(company.owner, moneyBody("USD", "100")));
      expect((await historyOf(company.owner, lonely.id)).map((version) => version.id)).toEqual([lonely.id]);
      // The form still points at the last version, the cancelled one: that is how it is known as cancelled.
      expect(await expenseRow(body.expenseId)).toMatchObject({ document_id: third.id, amount_minor: "7000" });
    });

    it("of an expense of a closed period lands on today, and the closed period reads as before", async () => {
      const company = await newFleet("Closed");
      const body = expenseBody(company, { currency: "UZS", amountMinor: "25000000", docDate: "2026-11-20" });
      await posted(await spend(company.owner, body));
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);

      // The form still carries the old date.
      const corrected = await posted(await edit(company.owner, body.expenseId, editBody(body, { amountMinor: "30000000" })), 200);

      expect(corrected.docDate).toBe(TODAY);
      // 300 000.00 UZS at 12 650.5, the rate of the 20th, not at today's 12 700: 23.71.
      expect(corrected.usdMinor).toBe("-2371");
      const all = (await operationsOf(company.owner, "?hidden=1")).operations;
      expect(all.map((operation) => `${operation.docDate} ${operation.kind} ${operation.amountMinor} ${operation.usdMinor}`)).toEqual([
        `${TODAY} cash_expense -30000000 -2371`,
        // The reversal: today's date, the rate of the 20th.
        `${TODAY} reversal 25000000 1976`,
        "2026-11-20 cash_expense -25000000 -1976",
      ]);
      expect((await operationsOf(company.owner, "?hidden=1&to=2026-11-22")).operations.map((operation) => operation.amountMinor)).toEqual(["-25000000"]);

      // A cancellation of a document of a closed period is dated today as well.
      const closing = await newFleet("Closed too");
      const old = moneyBody("USD", "100");
      const tyres = expenseBody(closing, { currency: "UZS", amountMinor: "10000000", docDate: "2026-11-20" });
      await posted(await contribute(closing.owner, { ...old, docDate: "2026-11-21" }));
      // 100 000.00 UZS at 12 650.5: 7.90.
      expect((await posted(await spend(closing.owner, tyres))).usdMinor).toBe("-790");
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [closing.id]);
      await posted(await cancel(closing.owner, old.id), 200);
      // A correction that changes what the expense is for, and not the money, moves no dollars into the open period
      // (at today's 12 700 the same soums would be 7.87).
      const moved = await posted(await edit(closing.owner, tyres.expenseId, editBody(tyres, { categoryId: closing.category["Страховка"]! })), 200);
      expect(moved).toMatchObject({ docDate: TODAY, amountMinor: "-10000000", usdMinor: "-790" });
      expect(await balancesOf(closing.owner)).toEqual({ USD: "0 / 0", UZS: "-10000000 / -790" });
      // And so does a second one, of the document the first one wrote: it is dated today, in an open period, and is
      // still valued as the expense was on the 20th.
      const back = await posted(await edit(closing.owner, tyres.expenseId, editBody(tyres, { docDate: TODAY, categoryId: closing.category["Шины"]! })), 200);
      expect(back).toMatchObject({ docDate: TODAY, amountMinor: "-10000000", usdMinor: "-790" });
      expect(await balancesOf(closing.owner)).toEqual({ USD: "0 / 0", UZS: "-10000000 / -790" });
      expect(await app.query("SELECT to_char(doc_date, 'YYYY-MM-DD') AS doc_date FROM documents WHERE reverses_document_id = $1", [old.id])).toEqual([{ doc_date: TODAY }]);
    });

    it("keeps a category or a truck that was switched off since, while the correction leaves it as it was", async () => {
      const company = await newFleet("Kept");
      const body = expenseBody(company, { amountMinor: "5000" });
      await posted(await spend(company.owner, body));
      await app.query("UPDATE expense_categories SET is_active = false WHERE id = $1", [company.category["Шины"]]);
      await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [company.truckId]);

      // The amount alone: fine.
      const corrected = await posted(await edit(company.owner, body.expenseId, editBody(body, { amountMinor: "6000" })), 200);
      expect(corrected).toMatchObject({ amountMinor: "-6000", category: { nameRu: "Шины" }, truck: { id: company.truckId } });

      // But nothing new goes to them: a new expense, or an expense moved there.
      await refused(await spend(company.owner, expenseBody(company)), 409, "inactive");
      const elsewhere = expenseBody(company, { categoryId: company.category["Связь и офис"]!, scope: "company", truckId: null });
      await posted(await spend(company.owner, elsewhere));
      await refused(await edit(company.owner, elsewhere.expenseId, editBody(elsewhere, { categoryId: company.category["Другое"]!, scope: "truck", truckId: company.truckId })), 409, "inactive");
      await refused(await edit(company.owner, elsewhere.expenseId, editBody(elsewhere, { categoryId: company.category["Шины"]!, scope: "truck", truckId: company.truckId })), 409, "inactive");
      expect(await expenseRow(elsewhere.expenseId)).toMatchObject({ document_id: elsewhere.id, scope: "company" });
    });

    it("asked twice with the same new document is one correction; the answer is the same", async () => {
      const company = await newFleet("Twice");
      const body = expenseBody(company, { amountMinor: "5000" });
      await posted(await spend(company.owner, body));
      const change = editBody(body, { amountMinor: "6000" });
      const first = await posted(await edit(company.owner, body.expenseId, change), 200);
      const before = await journalOf(company.id);
      const history = await count("SELECT 1 FROM audit_log WHERE company_id = $1 AND table_name = 'expenses'", [company.id]);

      const second = await posted(await edit(company.owner, body.expenseId, change), 200);

      expect(second).toEqual(first);
      expect(await journalOf(company.id)).toEqual(before);
      expect(await count("SELECT 1 FROM audit_log WHERE company_id = $1 AND table_name = 'expenses'", [company.id])).toBe(history);
      // The same new id with another content is refused, and so is the id of the expense's first document.
      await refused(await edit(company.owner, body.expenseId, { ...change, amountMinor: "7000" }), 409, "id_conflict");
      const third = await posted(await edit(company.owner, body.expenseId, editBody(body, { amountMinor: "8000" })), 200);
      await refused(await edit(company.owner, body.expenseId, { ...change, amountMinor: "6000" }), 409, "id_conflict");
      await refused(await edit(company.owner, body.expenseId, { ...editBody(body), id: body.id }), 409, "id_conflict");
      expect(await expenseRow(body.expenseId)).toMatchObject({ document_id: third.id, amount_minor: "8000" });
    });
  });

  describe("a cancellation", () => {
    it("reverses the document; the expense stays pointing at it, and that is how it is known as cancelled", async () => {
      const company = await newFleet("Cancel");
      const body = expenseBody(company, { currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" });
      await posted(await spend(company.owner, body));
      app.setNow(new Date("2026-11-26T08:00:00Z"));

      const cancelled = await posted(await cancel(company.admin, body.id), 200).finally(() => app.setNow(NOON));

      expect(cancelled).toMatchObject({ id: body.id, hiddenAt: "2026-11-26T08:00:00.000Z", hiddenBy: "Админ", replacedBy: null, expenseId: body.expenseId });
      expect(await expenseRow(body.expenseId)).toMatchObject({ document_id: body.id, amount_minor: "25000000" });
      // The reversal: the date and the rate of the original.
      expect(await app.query("SELECT to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, l.account, l.amount_minor::text AS amount, l.units_per_usd::text AS rate, l.usd_minor::text AS usd FROM documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.reverses_document_id = $1 ORDER BY l.id", [body.id])).toEqual([
        { doc_date: "2026-11-25", account: "expense", amount: "-25000000", rate: "12700.00000000", usd: "-1969" },
        { doc_date: "2026-11-25", account: "cash", amount: "25000000", rate: "12700.00000000", usd: "1969" },
      ]);
      expect(await balancesOf(company.owner)).toEqual({ UZS: "0 / 0" });
      expect((await operationsOf(company.owner)).operations).toEqual([]);
    });

    it("works for every kind of operation of the desk, once", async () => {
      const company = await newFleet("Kinds");
      const made = [
        await posted(await opening(company.owner, moneyBody("USD", "100000"))),
        await posted(await contribute(company.owner, moneyBody("USD", "5000"))),
        await posted(await withdraw(company.owner, moneyBody("USD", "300"))),
        await posted(await spend(company.owner, expenseBody(company))),
      ];

      // The opening balance is no longer cancelled once money of its currency has moved through the desk (opening.ts):
      // it goes last, when the operations after it are cancelled themselves.
      await refused(await cancel(company.owner, made[0]!.id), 409, "opening_in_use");
      for (const operation of [...made.slice(1), made[0]!]) {
        expect((await posted(await cancel(company.owner, operation.id), 200)).hiddenAt).not.toBeNull();
        await refused(await cancel(company.owner, operation.id), 409, "already_hidden");
      }

      expect(await balancesOf(company.owner)).toEqual({ USD: "0 / 0" });
      expect(await count("SELECT 1 FROM documents WHERE company_id = $1 AND kind = 'reversal'", [company.id])).toBe(4);
    });

    it("a cancelled expense is not corrected, and a reversal is neither cancelled nor has a history", async () => {
      const company = await newFleet("Done");
      const body = expenseBody(company);
      await posted(await spend(company.owner, body));
      await posted(await cancel(company.owner, body.id), 200);
      const reversal = (await app.query<{ id: string }>("SELECT id FROM documents WHERE reverses_document_id = $1", [body.id]))[0]!.id;

      await refused(await edit(company.owner, body.expenseId, editBody(body, { amountMinor: "6000" })), 409, "already_hidden");
      await refused(await cancel(company.owner, reversal), 404, "not_found");
      await refused(await get(app, `/api/cash/documents/${reversal}/history`, company.owner), 404, "not_found");
      expect(await expenseRow(body.expenseId)).toMatchObject({ document_id: body.id, amount_minor: "5000" });
    });

    it("a cancellation and a correction of one expense at the same moment leave one of the two, never a mix", async () => {
      const company = await newFleet("Race");
      for (let round = 0; round < 8; round++) {
        const body = expenseBody(company, { amountMinor: "5000" });
        await posted(await spend(company.owner, body));
        const change = editBody(body, { amountMinor: "6000" });

        const [cancelled, corrected] = await Promise.all([cancel(company.owner, body.id), edit(company.admin, body.expenseId, change)]);

        const statuses = [cancelled.status, corrected.status];
        const row = await expenseRow(body.expenseId);
        const documents = await app.query<{ id: string; kind: string; hidden: boolean; replaced_by: string | null }>(
          "SELECT id, kind, hidden_at IS NOT NULL AS hidden, replaced_by_document_id AS replaced_by FROM documents WHERE id IN ($1, $2) OR reverses_document_id IN ($1, $2) ORDER BY seq",
          [body.id, change.id],
        );
        if (corrected.status === 200) {
          // The correction won: the cancellation found the document hidden already.
          expect(statuses, `round ${round}`).toEqual([409, 200]);
          expect(await cancelled.json()).toEqual({ error: "already_hidden" });
          expect(row).toMatchObject({ document_id: change.id, amount_minor: "6000" });
          expect(documents.map((document) => `${document.kind}${document.hidden ? " hidden" : ""}`)).toEqual(["cash_expense hidden", "reversal", "cash_expense"]);
          expect(documents[0]!.replaced_by).toBe(change.id);
        } else {
          // The cancellation won: the correction found nothing to correct, and wrote nothing.
          expect(statuses, `round ${round}`).toEqual([200, 409]);
          expect(await corrected.json()).toEqual({ error: "already_hidden" });
          expect(row).toMatchObject({ document_id: body.id, amount_minor: "5000" });
          expect(documents.map((document) => `${document.kind}${document.hidden ? " hidden" : ""}`)).toEqual(["cash_expense hidden", "reversal"]);
          expect(documents[0]!.replaced_by).toBeNull();
        }
      }
      // Whichever way each round went: every hidden document has its one reversal, and the desk is what is left.
      expect(await count("SELECT 1 FROM documents d WHERE d.company_id = $1 AND d.hidden_at IS NOT NULL AND (SELECT count(*) FROM documents r WHERE r.reverses_document_id = d.id) <> 1", [company.id])).toBe(0);
      const live = await app.query<{ total: string }>("SELECT COALESCE(sum(e.amount_minor), 0)::text AS total FROM expenses e JOIN documents d ON d.id = e.document_id WHERE e.company_id = $1 AND d.hidden_at IS NULL", [company.id]);
      expect(await balancesOf(company.owner)).toEqual({ USD: `-${live[0]!.total} / -${live[0]!.total}`.replace("-0 / -0", "0 / 0") });
    });

    it("two corrections of one expense at the same moment go one after the other: both are in the chain", async () => {
      const company = await newFleet("Two edits");
      const body = expenseBody(company, { amountMinor: "5000" });
      await posted(await spend(company.owner, body));
      const changes = [editBody(body, { amountMinor: "6000" }), editBody(body, { amountMinor: "7000" })];

      const answers = await Promise.all(changes.map((change) => edit(company.owner, body.expenseId, change)));

      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      const row = await expenseRow(body.expenseId);
      const versions = await historyOf(company.owner, body.id);
      expect(versions).toHaveLength(3);
      // The last of the chain is what the expense says and what the desk holds.
      expect(versions.at(-1)).toMatchObject({ id: row!.document_id, hiddenAt: null, amountMinor: `-${row!.amount_minor}` });
      expect(await balancesOf(company.owner)).toEqual({ USD: `-${row!.amount_minor} / -${row!.amount_minor}` });
    });
  });

  describe("the same request twice", () => {
    it("records one operation: 201 the first time, 200 with the same answer after it", async () => {
      const company = await newFleet("Retry");
      const bodies: Array<[(cookie: string, body: object) => Promise<Response>, object]> = [
        [opening, moneyBody("UZS", "500000000", "2026-11-20")],
        [contribute, moneyBody("USD", "5000")],
        [withdraw, moneyBody("USD", "300")],
        [spend, expenseBody(company)],
      ];
      for (const [send, body] of bodies) {
        const first = await posted(await send(company.owner, body), 201);
        const before = await journalOf(company.id);

        // The answer was lost; the app sends the form again, and a second time for good measure, as another member.
        const second = await posted(await send(company.owner, body), 200);
        const third = await posted(await send(company.admin, body), 200);

        expect(second).toEqual(first);
        expect(third).toEqual(first);
        expect(await journalOf(company.id)).toEqual(before);
      }
      expect(await balancesOf(company.owner)).toEqual({ USD: "-300 / -300", UZS: "500000000 / 39524" });
    });

    it("a double tap, both requests at the same moment, is one operation too", async () => {
      const company = await newFleet("Double");
      for (let round = 0; round < 20; round++) {
        const body = expenseBody(company, { amountMinor: "5000" });

        const answers = await Promise.all([spend(company.owner, body), spend(company.owner, body), spend(company.admin, body), spend(company.owner, body)]);

        expect(answers.map((answer) => answer.status).sort(), `round ${round}`).toEqual([200, 200, 200, 201]);
        const operations = await Promise.all(answers.map(async (answer) => (await answer.json()).operation));
        for (const operation of operations) expect(operation).toEqual(operations[0]);
      }
      expect(await journalOf(company.id)).toMatchObject({ documents: 20, lines: 40, expenses: 20, outbox: 40 });
      expect(await balancesOf(company.owner)).toEqual({ USD: "-100000 / -100000" });
    });

    it("two different documents for one expense id at the same moment: one expense is recorded, the other request is id_conflict", async () => {
      const company = await newFleet("Clash");
      for (let round = 0; round < 15; round++) {
        const body = expenseBody(company, { amountMinor: "5000" });

        const answers = await Promise.all([spend(company.owner, body), spend(company.owner, { ...body, id: uuid(), amountMinor: "7000" }), spend(company.admin, { ...body, id: uuid(), amountMinor: "9000" })]);

        expect(answers.map((answer) => answer.status).sort(), `round ${round}`).toEqual([201, 409, 409]);
        for (const answer of answers.filter((item) => item.status === 409)) expect(await answer.json()).toEqual({ error: "id_conflict" });
      }
      // Each refused request left nothing: no document without its expense.
      expect(await journalOf(company.id)).toMatchObject({ documents: 15, lines: 30, expenses: 15, outbox: 30 });
    });

    it("is answered the same after the world has moved on: a rate corrected, a category switched off, the operation corrected", async () => {
      const company = await newFleet("Later");
      const body = expenseBody(company, { currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" });
      const first = await posted(await spend(company.owner, body));
      await app.query("UPDATE rates SET units_per_usd = 13000 WHERE company_id = $1 AND currency_code = 'UZS' AND day = '2026-11-25'", [company.id]);
      await app.query("UPDATE trucks SET is_active = false WHERE id = $1", [company.truckId]);

      expect(await posted(await spend(company.owner, body), 200)).toEqual(first);

      // Corrected since: the first request, sent again, is still the request that was recorded, and changes nothing.
      const corrected = await posted(await edit(company.owner, body.expenseId, editBody(body, { amountMinor: "30000000" })), 200);
      const again = await posted(await spend(company.owner, body), 200);
      expect(again).toMatchObject({ id: body.id, amountMinor: "-25000000", replacedBy: corrected.id });
      expect(await expenseRow(body.expenseId)).toMatchObject({ document_id: corrected.id, amount_minor: "30000000" });
    });

    it("with the same id and another content is refused: id_conflict, and nothing changes", async () => {
      const company = await newFleet("Conflict");
      const money = moneyBody("USD", "5000");
      const expense = expenseBody(company);
      await posted(await contribute(company.owner, money));
      await posted(await spend(company.owner, expense));
      const before = await journalOf(company.id);
      const conflict = async (response: Response) => refused(response, 409, "id_conflict");

      await conflict(await contribute(company.owner, { ...money, amountMinor: "5001" }));
      await conflict(await contribute(company.owner, { ...money, currency: "UZS" }));
      await conflict(await contribute(company.owner, { ...money, docDate: "2026-11-25" }));
      // The same body through another route is another operation under a used id.
      await conflict(await opening(company.owner, money));
      await conflict(await withdraw(company.owner, money));
      await conflict(await spend(company.owner, { ...expense, amountMinor: "5001" }));
      await conflict(await spend(company.owner, { ...expense, categoryId: company.category["Другое"] }));
      await conflict(await spend(company.owner, { ...expense, scope: "company", truckId: null, categoryId: company.category["Другое"] }));
      // The document of one expense under the id of another expense, and the other way round.
      await conflict(await spend(company.owner, { ...expense, expenseId: uuid() }));
      await conflict(await spend(company.owner, { ...expense, id: uuid() }));
      // An id of the desk used by an operation of another kind.
      await conflict(await spend(company.owner, { ...expense, id: money.id, expenseId: uuid() }));

      expect(await journalOf(company.id)).toEqual(before);
      expect(await balancesOf(company.owner)).toEqual({ USD: "0 / 0" });
    });
  });

  describe("what is refused", () => {
    it("400 bad_request: a body that is not the form", async () => {
      const before = await journalOf(fleet.id);
      const money = moneyBody("USD", "5000");
      const badMoney: object[] = [
        {},
        { ...money, id: undefined },
        { ...money, id: "not-a-uuid" },
        { ...money, id: money.id.toUpperCase() },
        // The nil UUID: what a client that could not make an id sends for every operation.
        { ...money, id: NIL },
        { ...money, amountMinor: "0" },
        { ...money, amountMinor: "-5000" },
        { ...money, amountMinor: "50.5" },
        { ...money, amountMinor: "50,5" },
        { ...money, amountMinor: "05000" },
        { ...money, amountMinor: " 5000" },
        { ...money, amountMinor: "1e5" },
        { ...money, amountMinor: 5000 },
        { ...money, amountMinor: "1234567890123456789" },
        { ...money, amountMinor: "" },
        { ...money, currency: "usd" },
        { ...money, currency: "US" },
        { ...money, currency: "XXX" },
        { ...money, docDate: "2026-02-30" },
        { ...money, docDate: "26.11.2026" },
        { ...money, docDate: "" },
        { ...money, note: 7 },
        { ...money, comment: "free text" },
        { ...money, usdMinor: "1" },
      ];
      for (const path of ["opening", "contributions", "withdrawals"]) {
        for (const body of badMoney) await refused(await postJson(app, `/api/cash/${path}`, body, fleet.owner), 400, "bad_request");
      }
      const expense = expenseBody(fleet);
      const badExpense: object[] = [
        { ...expense, expenseId: undefined },
        { ...expense, expenseId: "x" },
        { ...expense, expenseId: NIL },
        { ...expense, id: NIL },
        { ...expense, categoryId: undefined },
        { ...expense, categoryId: "5" },
        { ...expense, categoryId: 0 },
        { ...expense, categoryId: 1.5 },
        { ...expense, scope: "trip" },
        { ...expense, scope: "fleet" },
        { ...expense, scope: undefined },
        // Tied to a truck and naming none; tied to the company and naming one.
        { ...expense, truckId: null },
        { ...expense, truckId: undefined },
        { ...expense, scope: "company", categoryId: fleet.category["Другое"] },
        { ...expense, truckId: "7" },
        { ...expense, amountMinor: "0" },
        { ...expense, comment: "шины для 01 A" },
        { ...expense, driverId: 1 },
        { ...expense, tripId: 1 },
      ];
      for (const body of badExpense) await refused(await spend(fleet.owner, body), 400, "bad_request");
      const existing = expenseBody(fleet);
      await posted(await spend(fleet.owner, existing));
      // The first four are about the ids of a new expense; a correction names its expense in the path.
      for (const body of badExpense.slice(4)) {
        const { expenseId: _id, ...rest } = body as ExpenseBody;
        await refused(await edit(fleet.owner, existing.expenseId, { ...rest, id: uuid() }), 400, "bad_request");
      }
      await refused(await edit(fleet.owner, "not-a-uuid", editBody(existing)), 400, "bad_request");
      await refused(await edit(fleet.owner, existing.expenseId, { ...editBody(existing), expenseId: existing.expenseId }), 400, "bad_request");
      await refused(await edit(fleet.owner, NIL, editBody(existing)), 400, "bad_request");
      await refused(await edit(fleet.owner, existing.expenseId, editBody(existing, { id: NIL })), 400, "bad_request");
      await refused(await cancel(fleet.owner, "not-a-uuid"), 400, "bad_request");
      await refused(await cancel(fleet.owner, NIL), 400, "bad_request");
      await refused(await get(app, "/api/cash/documents/42/history", fleet.owner), 400, "bad_request");
      await refused(await get(app, `/api/cash/documents/${NIL}/history`, fleet.owner), 400, "bad_request");

      expect(await journalOf(fleet.id)).toEqual({ ...before, documents: before.documents + 1, lines: before.lines + 2, expenses: before.expenses + 1, outbox: before.outbox + 2 });
    });

    it("400 bad_request: an amount worth less than half a cent", async () => {
      const company = await newFleet("Small");

      // 0.40 RUB at 95.37 is 0.42 of a cent.
      await refused(await contribute(company.owner, moneyBody("RUB", "40")), 400, "bad_request");
      // 0.48 RUB is half a cent and a bit: a cent.
      expect((await posted(await contribute(company.owner, moneyBody("RUB", "48")))).usdMinor).toBe("1");
    });

    it("409 no_rate: a currency without a reference rate on that day or before it", async () => {
      const before = await journalOf(fleet.id);

      // The tenge has no rate at all; the soum has none before the 20th.
      await refused(await contribute(fleet.owner, moneyBody("KZT", "5000000")), 409, "no_rate");
      await refused(await opening(fleet.owner, moneyBody("UZS", "500000000", "2026-11-19")), 409, "no_rate");
      await refused(await spend(fleet.owner, expenseBody(fleet, { currency: "KZT" })), 409, "no_rate");
      const expense = expenseBody(fleet);
      await posted(await spend(fleet.owner, expense));
      await refused(await edit(fleet.owner, expense.expenseId, editBody(expense, { currency: "KZT" })), 409, "no_rate");

      // The refused correction kept nothing: the expense is as it was, and not hidden.
      expect(await expenseRow(expense.expenseId)).toMatchObject({ document_id: expense.id, currency_code: "USD" });
      expect(await journalOf(fleet.id)).toEqual({ ...before, documents: before.documents + 1, lines: before.lines + 2, expenses: before.expenses + 1, outbox: before.outbox + 2 });
    });

    it("409 future_date: a day after today", async () => {
      await refused(await contribute(fleet.owner, moneyBody("USD", "5000", TOMORROW)), 409, "future_date");
      await refused(await spend(fleet.owner, expenseBody(fleet, { docDate: "2027-01-01" })), 409, "future_date");
      const expense = expenseBody(fleet);
      await posted(await spend(fleet.owner, expense));
      await refused(await edit(fleet.owner, expense.expenseId, editBody(expense, { docDate: TOMORROW })), 409, "future_date");
      expect(await expenseRow(expense.expenseId)).toMatchObject({ document_id: expense.id });
    });

    it("409 period_closed: a day in a closed period", async () => {
      const company = await newFleet("Closed");
      const open = expenseBody(company, { docDate: "2026-11-24" });
      await posted(await spend(company.owner, open));
      await app.query("UPDATE company_settings SET closed_through = '2026-11-22' WHERE company_id = $1", [company.id]);

      await refused(await opening(company.owner, moneyBody("USD", "5000", "2026-11-22")), 409, "period_closed");
      await refused(await contribute(company.owner, moneyBody("USD", "5000", "2026-11-01")), 409, "period_closed");
      await refused(await withdraw(company.owner, moneyBody("USD", "5000", "2026-11-22")), 409, "period_closed");
      await refused(await spend(company.owner, expenseBody(company, { docDate: "2026-11-20" })), 409, "period_closed");
      // An expense of the open period is not moved into the closed one.
      await refused(await edit(company.owner, open.expenseId, editBody(open, { docDate: "2026-11-22" })), 409, "period_closed");
      expect(await expenseRow(open.expenseId)).toMatchObject({ document_id: open.id });
      expect((await contribute(company.owner, moneyBody("USD", "5000", "2026-11-23"))).status).toBe(201);
    });

    it("409 category_not_allowed: a category that is not a leaf, not the owner's, or not tied to what the expense is tied to", async () => {
      const before = await journalOf(fleet.id);
      const refusedCategory = async (name: string, scope: "truck" | "company") =>
        refused(await spend(fleet.owner, expenseBody(fleet, { categoryId: fleet.category[name]!, scope, truckId: scope === "truck" ? fleet.truckId : null })), 409, "category_not_allowed");

      // Repairs have subcategories: the expense goes to one of them.
      await refusedCategory("Ремонт", "truck");
      // Meals are the driver's alone.
      await refusedCategory("Питание", "truck");
      // The insurance is of a truck, the office of the company, tolls of a trip.
      await refusedCategory("Страховка", "company");
      await refusedCategory("Связь и офис", "truck");
      await refusedCategory("Платные дороги", "truck");
      await refusedCategory("Комиссия диспетчера", "company");
      // Nobody enters the salary.
      await refusedCategory("Зарплата", "truck");
      const expense = expenseBody(fleet);
      await posted(await spend(fleet.owner, expense));
      await refused(await edit(fleet.owner, expense.expenseId, editBody(expense, { categoryId: fleet.category["Ремонт"]! })), 409, "category_not_allowed");
      // The same category, moved to a scope it is not tied to.
      await refused(await edit(fleet.owner, expense.expenseId, editBody(expense, { scope: "company", truckId: null })), 409, "category_not_allowed");

      expect(await expenseRow(expense.expenseId)).toMatchObject({ document_id: expense.id, scope: "truck" });
      expect(await journalOf(fleet.id)).toEqual({ ...before, documents: before.documents + 1, lines: before.lines + 2, expenses: before.expenses + 1, outbox: before.outbox + 2 });
    });

    it("409 inactive: a category, its category, a truck or a currency that was switched off", async () => {
      const company = await newFleet("Inactive");
      const truck = await idOf("INSERT INTO trucks (company_id, plate, trailer_type, is_active) VALUES ($1, '99 Z 999 ZZ', 'ref', false) RETURNING id", [company.id]);
      await app.query("UPDATE expense_categories SET is_active = false WHERE company_id = $1 AND name_ru IN ('Шины', 'Ремонт', 'Тормоза')", [company.id]);
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'RUB'", [company.id]);
      const other = { categoryId: company.category["Другое"]! };

      await refused(await spend(company.owner, expenseBody(company)), 409, "inactive");
      await refused(await spend(company.owner, expenseBody(company, { categoryId: company.category["Тормоза"]! })), 409, "inactive");
      // The subcategory is in use, its category is not.
      await refused(await spend(company.owner, expenseBody(company, { categoryId: company.category["Двигатель"]! })), 409, "inactive");
      await refused(await spend(company.owner, expenseBody(company, { ...other, truckId: truck })), 409, "inactive");
      await refused(await spend(company.owner, expenseBody(company, { ...other, currency: "RUB" })), 409, "inactive");
      for (const send of [opening, contribute, withdraw]) await refused(await send(company.owner, moneyBody("RUB", "5000")), 409, "inactive");
      expect(await journalOf(company.id)).toMatchObject({ documents: 0, expenses: 0 });
      expect((await spend(company.owner, expenseBody(company, other))).status).toBe(201);
    });

    it("404 not_found: a category, a truck, an expense or a document that is not there", async () => {
      const before = await journalOf(fleet.id);
      const expense = expenseBody(fleet);

      await refused(await spend(fleet.owner, { ...expense, categoryId: 999_999 }), 404, "not_found");
      await refused(await spend(fleet.owner, { ...expense, truckId: 999_999 }), 404, "not_found");
      await refused(await edit(fleet.owner, uuid(), editBody(expense)), 404, "not_found");
      await refused(await cancel(fleet.owner, uuid()), 404, "not_found");
      await refused(await get(app, `/api/cash/documents/${uuid()}/history`, fleet.owner), 404, "not_found");

      expect(await journalOf(fleet.id)).toEqual(before);
    });

    it("409 already_hidden: an operation that was cancelled or corrected already", async () => {
      const company = await newFleet("Hidden");
      const expense = expenseBody(company);
      await posted(await spend(company.owner, expense));
      const corrected = await posted(await edit(company.owner, expense.expenseId, editBody(expense, { amountMinor: "6000" })), 200);

      // The first version was corrected: it is not cancelled any more. The current one is, once.
      await refused(await cancel(company.owner, expense.id), 409, "already_hidden");
      await posted(await cancel(company.owner, corrected.id), 200);
      await refused(await cancel(company.owner, corrected.id), 409, "already_hidden");
      await refused(await edit(company.owner, expense.expenseId, editBody(expense, { amountMinor: "7000" })), 409, "already_hidden");
      expect(await count("SELECT 1 FROM documents WHERE company_id = $1 AND kind = 'reversal'", [company.id])).toBe(2);
    });
  });

  describe("two companies", () => {
    let own: ExpenseBody;
    let theirs: ExpenseBody;
    let theirMoney: { id: string };

    beforeAll(async () => {
      own = expenseBody(fleet);
      theirs = expenseBody(rival, { currency: "UZS", amountMinor: "25000000", docDate: "2026-11-25" });
      theirMoney = moneyBody("USD", "777700");
      await posted(await spend(fleet.owner, own));
      await posted(await spend(rival.owner, theirs));
      await posted(await contribute(rival.owner, theirMoney));
    });

    it("each sees its own desk and its own operations", async () => {
      const mine = (await operationsOf(fleet.admin, "?hidden=1&limit=200")).operations.map((operation) => operation.id);
      const others = (await operationsOf(rival.admin, "?hidden=1&limit=200")).operations.map((operation) => operation.id);

      expect(mine).toContain(own.id);
      expect(mine).not.toContain(theirs.id);
      expect(mine).not.toContain(theirMoney.id);
      expect(others.sort()).toEqual([theirs.id, theirMoney.id].sort());
      expect(await balancesOf(rival.owner)).toEqual({ USD: "777700 / 777700", UZS: "-25000000 / -1969" });
      expect(JSON.stringify(await cashOf(fleet.admin))).not.toContain("777700");
    });

    it("an id of the other company in the path is no id at all: 404, and nothing happens to the other company", async () => {
      const before = await journalOf(rival.id);

      for (const cookie of [fleet.admin, fleet.owner]) {
        await refused(await cancel(cookie, theirs.id), 404, "not_found");
        await refused(await cancel(cookie, theirMoney.id), 404, "not_found");
        await refused(await get(app, `/api/cash/documents/${theirs.id}/history`, cookie), 404, "not_found");
        await refused(await edit(cookie, theirs.expenseId, editBody(own, { amountMinor: "1" })), 404, "not_found");
      }

      expect(await journalOf(rival.id)).toEqual(before);
      expect(await expenseRow(theirs.expenseId)).toMatchObject({ document_id: theirs.id, amount_minor: "25000000" });
    });

    it("an id of the other company in the body is no id either: its category and its truck are not found", async () => {
      const before = await journalOf(fleet.id);

      await refused(await spend(fleet.admin, expenseBody(fleet, { categoryId: rival.category["Шины"]! })), 404, "not_found");
      await refused(await spend(fleet.admin, expenseBody(fleet, { truckId: rival.truckId })), 404, "not_found");
      await refused(await edit(fleet.admin, own.expenseId, editBody(own, { categoryId: rival.category["Шины"]! })), 404, "not_found");
      await refused(await edit(fleet.admin, own.expenseId, editBody(own, { truckId: rival.truckId })), 404, "not_found");

      expect(await journalOf(fleet.id)).toEqual(before);
      expect(await expenseRow(own.expenseId)).toMatchObject({ document_id: own.id, truck_id: fleet.truckId });
      expect(await count("SELECT 1 FROM entry_lines WHERE company_id = $1 AND (truck_id = $2 OR category_id = $3)", [fleet.id, rival.truckId, rival.category["Шины"]])).toBe(0);
    });

    it("an id the other company has used is taken, and the answer says nothing more: 409 id_conflict", async () => {
      const before = { mine: await journalOf(fleet.id), theirs: await journalOf(rival.id) };

      // The very same body the other company sent: not answered with their operation.
      await refused(await contribute(fleet.owner, theirMoney), 409, "id_conflict");
      await refused(await spend(fleet.owner, expenseBody(fleet, { id: theirs.id })), 409, "id_conflict");
      await refused(await spend(fleet.owner, expenseBody(fleet, { expenseId: theirs.expenseId })), 409, "id_conflict");
      await refused(await edit(fleet.owner, own.expenseId, editBody(own, { id: theirs.id })), 409, "id_conflict");

      expect({ mine: await journalOf(fleet.id), theirs: await journalOf(rival.id) }).toEqual(before);
      expect(await expenseRow(own.expenseId)).toMatchObject({ document_id: own.id });
    });
  });

  describe("the mirrors and the history", () => {
    it("every event is queued once per channel: created for what is written, hidden for what is cancelled or corrected", async () => {
      const company = await newFleet("Mirror");
      const money = moneyBody("USD", "5000");
      const expense = expenseBody(company);
      await posted(await contribute(company.owner, money));
      await posted(await contribute(company.owner, money), 200);
      await posted(await spend(company.owner, expense));
      const change = editBody(expense, { amountMinor: "6000" });
      await posted(await edit(company.owner, expense.expenseId, change), 200);
      await posted(await edit(company.owner, expense.expenseId, change), 200);
      await posted(await cancel(company.owner, money.id), 200);
      await refused(await cancel(company.owner, money.id), 409, "already_hidden");

      const rows = await app.query<{ document_id: string; channel: string; event: string; status: string; attempts: number; created_by: number }>(
        "SELECT document_id, channel, event, status, attempts, created_by::int AS created_by FROM outbox_messages WHERE company_id = $1 ORDER BY id",
        [company.id],
      );

      const short = rows.map((row) => `${row.event} ${row.channel} ${{ [money.id]: "contribution", [expense.id]: "expense", [change.id]: "corrected expense" }[row.document_id]}`);
      expect(short).toEqual([
        "created telegram contribution",
        "created sheets contribution",
        "created telegram expense",
        "created sheets expense",
        "hidden telegram expense",
        "hidden sheets expense",
        "created telegram corrected expense",
        "created sheets corrected expense",
        "hidden telegram contribution",
        "hidden sheets contribution",
      ]);
      expect(rows.every((row) => row.status === "pending" && row.attempts === 0 && row.created_by === company.ownerUserId)).toBe(true);
    });

    it("a refused request queues nothing", async () => {
      const company = await newFleet("Quiet");

      await refused(await contribute(company.owner, moneyBody("KZT", "5000")), 409, "no_rate");
      await refused(await spend(company.owner, expenseBody(company, { categoryId: company.category["Ремонт"]! })), 409, "category_not_allowed");

      expect(await journalOf(company.id)).toEqual({ documents: 0, lines: 0, expenses: 0, outbox: 0, hidden: 0 });
    });

    it("the history of the expenses keeps what a correction changed, with who changed it", async () => {
      const company = await newFleet("Audit");
      const expense = expenseBody(company, { amountMinor: "5000" });
      await posted(await spend(company.owner, expense));
      const change = editBody(expense, { amountMinor: "6000", categoryId: company.category["Другое"]!, scope: "company", truckId: null });
      await posted(await edit(company.admin, expense.expenseId, change), 200);
      await posted(await cancel(company.owner, change.id), 200);

      const history = await app.query("SELECT user_id::int AS user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = 'expenses' AND row_id = $2 ORDER BY id", [company.id, expense.expenseId]);

      // Written, corrected; the cancellation does not touch the form.
      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({ user_id: company.ownerUserId, before: null, after: { id: expense.expenseId, document_id: expense.id, amount_minor: 5000, category_id: company.category["Шины"], scope: "truck", truck_id: company.truckId } });
      expect(history[1]).toMatchObject({
        user_id: company.adminUserId,
        before: { document_id: expense.id, amount_minor: 5000, category_id: company.category["Шины"], scope: "truck", truck_id: company.truckId },
        after: { document_id: change.id, amount_minor: 6000, category_id: company.category["Другое"], scope: "company", truck_id: null },
      });
    });
  });
});
