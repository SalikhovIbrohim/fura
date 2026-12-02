import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { CHECK, attempt, insertDocument, insertLine, uuid } from "./helpers/journal.js";
import { monthEndKit, type Company, type Driver, type OpeningDebt, type OpeningWallet } from "./helpers/month-end.js";
import type { ClientDebt, Debts } from "./helpers/payments.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The opening balances (issue 19): what the books start from on the launch day. The cash desk, the wallets of the
 * drivers and the debts of the clients, each against the capital of the owner, none of it income or expense.
 */
describe("the opening balances of the launch day", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  const LAUNCH = "2026-10-01";
  const RATES: ReadonlyArray<readonly [string, string, string]> = [
    ["UZS", LAUNCH, "12000"],
    ["RUB", LAUNCH, "100"],
    ["UZS", "2026-10-31", "12500"],
    ["RUB", "2026-10-31", "80"],
  ];
  type Fleet = { company: Company; drivers: [Driver, Driver]; clients: [number, number] };

  /** A company two days after its launch day, with two drivers and two clients and nothing in the books. */
  const launched = async (name: string): Promise<Fleet> => {
    kit.at("2026-10-03");
    const company = await kit.newCompany(name, RATES);
    return { company, drivers: [await kit.newDriver(company, `Первый ${name}`), await kit.newDriver(company, `Второй ${name}`)], clients: [await kit.newClient(company, `Клиент А ${name}`), await kit.newClient(company, `Клиент Б ${name}`)] };
  };
  const clientDebt = async (company: Company, clientId: number): Promise<ClientDebt> => kit.ok(await get(app, `/api/clients/${clientId}/debt`, company.owner));
  const debtsOf = async (company: Company): Promise<Debts> => kit.ok(await get(app, "/api/clients/debts", company.owner));
  const documentRow = async (id: string) =>
    (await app.query<{ kind: string; day: string; valued: string; hidden: boolean; replaced_by: string | null; by: number | null }>(
      "SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued, hidden_at IS NOT NULL AS hidden, replaced_by_document_id AS replaced_by, created_by::int AS by FROM documents WHERE id = $1",
      [id],
    ))[0];
  const linesOf = (documentId: string) =>
    app.query<{ account: string; currency: string; amount: string; rate: string; usd: string; driver: number | null; client: number | null; load: string | null }>(
      "SELECT account, currency_code AS currency, amount_minor::text AS amount, units_per_usd::text AS rate, usd_minor::text AS usd, driver_id::int AS driver, client_id::int AS client, load_id AS load FROM entry_lines WHERE document_id = $1 ORDER BY id",
      [documentId],
    );
  /** Everything a company holds that an opening balance could change. */
  const everything = async (companyId: number) => ({
    documents: await app.query("SELECT id, kind, hidden_at IS NOT NULL AS hidden, replaced_by_document_id FROM documents WHERE company_id = $1 ORDER BY seq", [companyId]),
    lines: await kit.count("entry_lines WHERE company_id = $1", [companyId]),
    loads: await app.query("SELECT id, client_id, load_date, amount_minor, currency_code, accrual_document_id FROM loads WHERE company_id = $1 ORDER BY id", [companyId]),
    allocations: await kit.count("payment_allocations WHERE company_id = $1", [companyId]),
  });

  describe("the launch screen", () => {
    it("takes the cash desk, the wallets and the debts of the launch day, each against the capital of the owner at the rate of that day, and shows them with their totals", async () => {
      const { company, drivers, clients } = await launched("Screen");
      expect(await kit.opening(company)).toEqual({
        today: "2026-10-03",
        closedThrough: null,
        launchDate: null,
        cash: [],
        wallets: [],
        debts: [],
        totals: { cash: { usdMinor: "0", currencies: [] }, wallets: { usdMinor: "0", currencies: [] }, debts: { usdMinor: "0", currencies: [] }, usdMinor: "0" },
      });

      const cash = [await kit.openCash(company, LAUNCH, "USD", "500000"), await kit.openCash(company, LAUNCH, "UZS", "1200000000")];
      const wallets = [await kit.openWallet(company, drivers[0].id, { docDate: LAUNCH, currency: "USD", amountMinor: "20000" }), await kit.openWallet(company, drivers[1].id, { docDate: LAUNCH, currency: "RUB", amountMinor: "1000000" })];
      const debts = [
        await kit.openDebt(company, clients[0], { docDate: LAUNCH, loadDate: "2026-08-20", currency: "USD", amountMinor: "100000" }),
        await kit.openDebt(company, clients[1], { docDate: LAUNCH, loadDate: "2026-09-10", currency: "UZS", amountMinor: "2500000000" }),
        await kit.openDebt(company, clients[0], { docDate: LAUNCH, loadDate: "2026-09-25", currency: "UZS", amountMinor: "600000000" }),
      ];

      const screen = await kit.opening(company);
      const entry = { docDate: LAUNCH, inUse: false, createdBy: "Админ", createdAt: expect.any(String) };
      expect(screen).toEqual({
        today: "2026-10-03",
        closedThrough: null,
        launchDate: LAUNCH,
        cash: [
          { ...entry, documentId: cash[0]!.id, currency: "USD", amountMinor: "500000", usdMinor: "500000" },
          { ...entry, documentId: cash[1]!.id, currency: "UZS", amountMinor: "1200000000", usdMinor: "100000" },
        ],
        wallets: [
          { ...entry, documentId: wallets[0]!.id, currency: "USD", amountMinor: "20000", usdMinor: "20000", driver: { id: drivers[0].id, name: drivers[0].name } },
          { ...entry, documentId: wallets[1]!.id, currency: "RUB", amountMinor: "1000000", usdMinor: "10000", driver: { id: drivers[1].id, name: drivers[1].name } },
        ],
        debts: [
          { ...entry, id: debts[0]!.id, documentId: debts[0]!.documentId, currency: "USD", amountMinor: "100000", usdMinor: "100000", client: { id: clients[0], name: "Клиент А Screen" }, loadDate: "2026-08-20", paidMinor: "0" },
          { ...entry, id: debts[1]!.id, documentId: debts[1]!.documentId, currency: "UZS", amountMinor: "2500000000", usdMinor: "208333", client: { id: clients[1], name: "Клиент Б Screen" }, loadDate: "2026-09-10", paidMinor: "0" },
          { ...entry, id: debts[2]!.id, documentId: debts[2]!.documentId, currency: "UZS", amountMinor: "600000000", usdMinor: "50000", client: { id: clients[0], name: "Клиент А Screen" }, loadDate: "2026-09-25", paidMinor: "0" },
        ],
        totals: {
          cash: { usdMinor: "600000", currencies: [{ currency: "USD", amountMinor: "500000", usdMinor: "500000" }, { currency: "UZS", amountMinor: "1200000000", usdMinor: "100000" }] },
          wallets: { usdMinor: "30000", currencies: [{ currency: "USD", amountMinor: "20000", usdMinor: "20000" }, { currency: "RUB", amountMinor: "1000000", usdMinor: "10000" }] },
          debts: { usdMinor: "358333", currencies: [{ currency: "USD", amountMinor: "100000", usdMinor: "100000" }, { currency: "UZS", amountMinor: "3100000000", usdMinor: "258333" }] },
          usdMinor: "988333",
        },
      });

      // The journal: every one is a document of kind "opening_balance" of the launch day, a debit against the capital of the owner.
      expect(await documentRow(wallets[1]!.id)).toEqual({ kind: "opening_balance", day: LAUNCH, valued: LAUNCH, hidden: false, replaced_by: null, by: company.adminUserId });
      expect(await linesOf(wallets[1]!.id)).toEqual([
        { account: "driver_wallet", currency: "RUB", amount: "1000000", rate: "100.00000000", usd: "10000", driver: drivers[1].id, client: null, load: null },
        { account: "owner_equity", currency: "RUB", amount: "-1000000", rate: "100.00000000", usd: "-10000", driver: null, client: null, load: null },
      ]);
      expect(await documentRow(debts[1]!.documentId)).toMatchObject({ kind: "opening_balance", day: LAUNCH, valued: LAUNCH });
      expect(await linesOf(debts[1]!.documentId)).toEqual([
        { account: "client_receivable", currency: "UZS", amount: "2500000000", rate: "12000.00000000", usd: "208333", driver: null, client: clients[1], load: debts[1]!.id },
        { account: "owner_equity", currency: "UZS", amount: "-2500000000", rate: "12000.00000000", usd: "-208333", driver: null, client: null, load: null },
      ]);
      // The debt is a load of kind "opening": no trip, no cities, its own day.
      expect(await app.query("SELECT kind, trip_id, from_city_id, to_city_id, to_char(load_date, 'YYYY-MM-DD') AS day, accrual_kind, created_by::int AS by FROM loads WHERE id = $1", [debts[1]!.id])).toEqual([
        { kind: "opening", trip_id: null, from_city_id: null, to_city_id: null, day: "2026-09-10", accrual_kind: "opening_balance", by: company.adminUserId },
      ]);
      // No income and no expense anywhere: the four accounts, and the capital of the owner is all of it.
      expect(await kit.figures(company.id, "2026-01-01", "2026-12-31")).toEqual({ cash: "600000", client_receivable: "358333", driver_wallet: "30000", owner_equity: "-988333" });
      expect(await kit.journalSum(company.id)).toBe("0");

      // The screens of every day show the same figures: the wallets, the debts, the driver's own wallet.
      const walletsPage = await kit.wallets(company);
      expect(walletsPage.drivers.map((row) => [row.driver.id, row.wallet.balances.map((balance) => [balance.currency, balance.amountMinor, balance.usdMinor])]).sort()).toEqual([
        [drivers[0].id, [["USD", "20000", "20000"]]],
        [drivers[1].id, [["RUB", "1000000", "10000"]]],
      ]);
      expect((await kit.myWallet(drivers[1].cookie)).movements.map((movement) => [movement.kind, movement.docDate, movement.currency, movement.amountMinor])).toEqual([["opening_balance", LAUNCH, "RUB", "1000000"]]);
      expect((await debtsOf(company)).debts.map((debt) => [debt.client.id, debt.currency, debt.balanceMinor, debt.usdMinor, debt.unpaidLoads, debt.oldestUnpaidDate])).toEqual(
        expect.arrayContaining([
          [clients[0], "USD", "100000", "100000", 1, "2026-08-20"],
          [clients[0], "UZS", "600000000", "50000", 1, "2026-09-25"],
          [clients[1], "UZS", "2500000000", "208333", 1, "2026-09-10"],
        ]),
      );
      // The list of the cash desk has the two of the desk, and none of the wallets or of the debts.
      const operations = await kit.ok<{ operations: Array<{ id: string; kind: string }> }>(await get(app, "/api/cash/operations", company.owner));
      expect(operations.operations.map((operation) => operation.id).sort()).toEqual(cash.map((body) => body.id).sort());
      await kit.refused(await postJson(app, `/api/cash/documents/${wallets[0]!.id}/cancel`, undefined, company.admin), 404, "not_found");
      await kit.refused(await postJson(app, `/api/cash/documents/${debts[0]!.documentId}/cancel`, undefined, company.admin), 404, "not_found");
    });

    it("an opening debt has the age of the day it arose, is overdue by it, and the owners are told of it like of any load", async () => {
      const { company, clients } = await launched("Aged");
      await kit.ok(await patchJson(app, "/api/company-settings", { paymentDueDays: 30 }, company.admin));
      const old = await kit.openDebt(company, clients[0], { docDate: LAUNCH, loadDate: "2026-08-20", currency: "USD", amountMinor: "100000" });
      const recent = await kit.openDebt(company, clients[1], { docDate: LAUNCH, loadDate: "2026-09-25", currency: "USD", amountMinor: "100000" });
      const [first, second] = [await clientDebt(company, clients[0]), await clientDebt(company, clients[1])];
      expect(first.currencies[0]!.loads.map((load) => [load.id, load.kind, load.trip, load.loadDate, load.days, load.overdue, load.remainderMinor])).toEqual([[old.id, "opening", null, "2026-08-20", 44, true, "100000"]]);
      expect(second.currencies[0]!.loads.map((load) => [load.id, load.kind, load.loadDate, load.days, load.overdue])).toEqual([[recent.id, "opening", "2026-09-25", 8, false]]);
      expect((await debtsOf(company)).debts.map((debt) => [debt.client.id, debt.oldestDays, debt.overdue])).toEqual(expect.arrayContaining([[clients[0], 44, true], [clients[1], 8, false]]));

      await kit.ok(await postJson(app, "/api/notifications/overdue-check", undefined, company.owner));
      const told = (await kit.notifications(company.id)).filter((row) => row.kind === "payment_overdue");
      expect(told.map((row) => row.load_id)).toEqual([old.id]);
    });

    it("the payments of a client close his opening debts with his other loads, oldest first; what he had paid ahead is a payment that waits for a debt", async () => {
      const { company, clients } = await launched("Paid");
      const [clientId] = clients;
      // Paid ahead before the launch: a payment with nothing to close. It is no opening balance.
      const ahead = await kit.pay(company, clientId, { docDate: "2026-10-02", receivedCurrency: "USD", receivedAmountMinor: "30000" });
      expect((await debtsOf(company)).debts.find((debt) => debt.client.id === clientId)).toMatchObject({ currency: "USD", balanceMinor: "-30000", unallocatedMinor: "30000" });
      expect((await kit.opening(company)).debts).toEqual([]);

      // A debt entered now takes what was paid ahead at once.
      const august = await kit.ok<{ debt: OpeningDebt }>(await kit.postDebt(company.admin, kit.debtBody(clientId, { docDate: LAUNCH, loadDate: "2026-08-20", amountMinor: "100000" })), 201);
      expect(august.debt).toMatchObject({ amountMinor: "100000", paidMinor: "30000", inUse: true });
      // An older one entered after it: nothing is left unallocated to take.
      const july = await kit.openDebt(company, clientId, { docDate: LAUNCH, loadDate: "2026-07-01", amountMinor: "50000" });
      // A load of a trip of today.
      const driver = await kit.newDriver(company, "Рейсовый");
      const trip = await kit.newTrip(company, driver.id);
      const city = async (name: string) => Number((await app.query<{ id: string }>("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, $2, $2) RETURNING id", [company.id, name]))[0]!.id);
      const load = { id: uuid(), documentId: uuid(), clientId, fromCityId: await city("Откуда"), toCityId: await city("Куда"), loadDate: "2026-10-03", currency: "USD", amountMinor: "40000" };
      await kit.ok(await postJson(app, `/api/trips/${trip.id}/loads`, load, company.owner), 201);
      const paid = async () => (await clientDebt(company, clientId)).currencies[0]!.loads.map((item) => [item.id, item.kind, item.paidMinor]);
      expect(await paid()).toEqual([[july.id, "opening", "0"], [august.debt.id, "opening", "30000"], [load.id, "trip", "0"]]);

      // 60.00 more: the oldest first. July takes 50.00, August the 10.00 that is left.
      await kit.pay(company, clientId, { docDate: "2026-10-03", receivedCurrency: "USD", receivedAmountMinor: "6000" });
      expect(await paid()).toEqual([[july.id, "opening", "6000"], [august.debt.id, "opening", "30000"], [load.id, "trip", "0"]]);
      await kit.pay(company, clientId, { docDate: "2026-10-03", receivedCurrency: "USD", receivedAmountMinor: "54000" });
      expect(await paid()).toEqual([[august.debt.id, "opening", "40000"], [load.id, "trip", "0"]]);
      const page = await clientDebt(company, clientId);
      expect(page.currencies[0]).toMatchObject({ accruedMinor: "190000", paidMinor: "90000", balanceMinor: "100000", unallocatedMinor: "0" });
      // 70.00 more: the opening debt of August first (60.00), then the load of the trip (10.00).
      await kit.pay(company, clientId, { docDate: "2026-10-03", receivedCurrency: "USD", receivedAmountMinor: "70000" });
      expect(await paid()).toEqual([[load.id, "trip", "10000"]]);
      await kit.pay(company, clientId, { docDate: "2026-10-03", receivedCurrency: "USD", receivedAmountMinor: "30000" });
      expect((await clientDebt(company, clientId)).currencies[0]).toMatchObject({ balanceMinor: "0", unallocatedMinor: "0" });
      // The income of the company is the load of the trip alone: the old debts were never income.
      expect((await kit.figures(company.id, "2026-01-01", "2026-12-31")).income).toBe("-40000");
      expect((await kit.opening(company)).debts.map((debt) => [debt.id, debt.paidMinor, debt.inUse])).toEqual([[august.debt.id, "100000", true], [july.id, "50000", true]]);
    });
  });

  describe("a correction, until the first operation", () => {
    it("of a wallet: the amount, the currency, the driver and the day, through the journal; refused once money of that currency has moved in that driver's wallet, allowed again when that is cancelled", async () => {
      const { company, drivers } = await launched("Wallet");
      const [driver, other] = drivers;
      const body = await kit.openWallet(company, driver.id, { docDate: LAUNCH, currency: "RUB", amountMinor: "1000000" });

      // Corrected: another amount, another driver, another day.
      const first = uuid();
      const corrected = await kit.ok<{ wallet: OpeningWallet }>(await kit.putWallet(company.admin, body.id, { documentId: first, docDate: "2026-10-02", driverId: other.id, currency: "UZS", amountMinor: "240000000" }));
      expect(corrected.wallet).toMatchObject({ documentId: first, docDate: "2026-10-02", currency: "UZS", amountMinor: "240000000", usdMinor: "20000", driver: { id: other.id }, inUse: false });
      expect(await documentRow(body.id)).toMatchObject({ hidden: true, replaced_by: first });
      expect(await kit.totals(company.id, "driver_wallet", driver.id)).toEqual({ RUB: ["0", "0"] });
      expect(await kit.totals(company.id, "driver_wallet", other.id)).toEqual({ UZS: ["240000000", "20000"] });
      expect((await kit.opening(company)).wallets.map((wallet) => wallet.documentId)).toEqual([first]);
      // The same correction again (its answer was lost): the same answer. The old version is corrected no more.
      expect((await kit.ok<{ wallet: OpeningWallet }>(await kit.putWallet(company.admin, body.id, { documentId: first, docDate: "2026-10-02", driverId: other.id, currency: "UZS", amountMinor: "240000000" }))).wallet.documentId).toBe(first);
      await kit.refused(await kit.putWallet(company.admin, body.id, { documentId: uuid(), docDate: LAUNCH, driverId: driver.id, currency: "RUB", amountMinor: "1" }), 409, "already_hidden");
      await kit.refused(await kit.cancelWallet(company.admin, body.id), 409, "already_hidden");

      // Money of another currency in his wallet, and money of this currency in another driver's wallet, are no operation with it.
      await kit.openCash(company, LAUNCH, "UZS", "1200000000");
      await kit.openCash(company, LAUNCH, "USD", "100000");
      await kit.hand(company, other, "2026-10-03", "USD", "5000");
      await kit.hand(company, driver, "2026-10-03", "UZS", "1000000");
      expect((await kit.opening(company)).wallets[0]).toMatchObject({ documentId: first, inUse: false });
      const second = uuid();
      await kit.ok(await kit.putWallet(company.admin, first, { documentId: second, docDate: LAUNCH, driverId: other.id, currency: "UZS", amountMinor: "120000000" }));

      // The first operation with it: he spends soums. From then on it is history.
      const expense = await kit.spend(other, await kit.categoryId(company, "Другое"), { docDate: "2026-10-03", currency: "UZS", amountMinor: "100000" });
      expect((await kit.opening(company)).wallets[0]).toMatchObject({ documentId: second, inUse: true });
      const untouched = await everything(company.id);
      await kit.refused(await kit.putWallet(company.admin, second, { documentId: uuid(), docDate: LAUNCH, driverId: other.id, currency: "UZS", amountMinor: "1" }), 409, "opening_in_use");
      await kit.refused(await kit.cancelWallet(company.admin, second), 409, "opening_in_use");
      expect(await everything(company.id)).toEqual(untouched);

      // The expense is cancelled: nothing was done with the balance after all.
      await kit.ok(await kit.cancelExpense(other.cookie, expense.id, expense.documentId));
      expect((await kit.opening(company)).wallets[0]).toMatchObject({ documentId: second, inUse: false });
      await kit.ok(await kit.cancelWallet(company.admin, second));
      expect((await kit.opening(company)).wallets).toEqual([]);
      expect(await kit.totals(company.id, "driver_wallet", other.id)).toEqual({ USD: ["5000", "5000"], UZS: ["0", "0"] });
      await kit.refused(await kit.cancelWallet(company.admin, second), 409, "already_hidden");
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("of the cash desk: the amount, the currency and the day; refused once money of that currency has moved through the desk, by the launch screen and by the list of the desk alike", async () => {
      const { company } = await launched("Desk");
      const usd = await kit.openCash(company, LAUNCH, "USD", "500000");
      const uzs = await kit.openCash(company, LAUNCH, "UZS", "1200000000");

      const first = uuid();
      const corrected = await kit.ok<{ cash: { documentId: string; amountMinor: string; usdMinor: string; inUse: boolean } }>(await kit.putCash(company.admin, uzs.id, { documentId: first, docDate: LAUNCH, currency: "UZS", amountMinor: "2400000000" }));
      expect(corrected.cash).toMatchObject({ documentId: first, amountMinor: "2400000000", usdMinor: "200000", inUse: false });
      expect(await kit.totals(company.id, "cash")).toEqual({ USD: ["500000", "500000"], UZS: ["2400000000", "200000"] });

      // A contribution in dollars: the dollars of the desk are in use, the soums are not.
      await kit.contribute(company, "2026-10-03", "USD", "1000");
      expect((await kit.opening(company)).cash.map((cash) => [cash.currency, cash.inUse])).toEqual([["USD", true], ["UZS", false]]);
      await kit.refused(await kit.putCash(company.admin, usd.id, { documentId: uuid(), docDate: LAUNCH, currency: "USD", amountMinor: "1" }), 409, "opening_in_use");
      await kit.refused(await kit.cancelCash(company.admin, usd.id), 409, "opening_in_use");
      for (const cookie of [company.admin, company.owner]) await kit.refused(await postJson(app, `/api/cash/documents/${usd.id}/cancel`, undefined, cookie), 409, "opening_in_use");
      // A balance may be corrected INTO a currency that is in use: the soums become dollars, as a new opening balance in dollars could be entered.
      const second = uuid();
      await kit.ok(await kit.putCash(company.admin, first, { documentId: second, docDate: LAUNCH, currency: "USD", amountMinor: "200000" }));
      expect(await kit.totals(company.id, "cash")).toEqual({ USD: ["701000", "701000"], UZS: ["0", "0"] });
      // Which is then in use like the other.
      await kit.refused(await kit.cancelCash(company.admin, second), 409, "opening_in_use");

      // A wallet's opening balance is not the desk's, and the other way round.
      await kit.refused(await kit.putWallet(company.admin, usd.id, { documentId: uuid(), docDate: LAUNCH, driverId: 1, currency: "USD", amountMinor: "1" }), 404, "not_found");
      await kit.refused(await kit.cancelWallet(company.admin, usd.id), 404, "not_found");
      await kit.refused(await kit.cancelCash(company.admin, uuid()), 404, "not_found");
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("of a debt: the amount, the currency, both days; refused once a payment is allocated to it, allowed again when the payment is cancelled", async () => {
      const { company, clients } = await launched("Debt");
      const [clientId] = clients;
      const body = await kit.openDebt(company, clientId, { docDate: LAUNCH, loadDate: "2026-08-20", currency: "USD", amountMinor: "100000" });

      // The day it arose alone: the row changes, the journal does not.
      const same = { documentId: uuid(), docDate: LAUNCH, loadDate: "2026-08-10", currency: "USD", amountMinor: "100000" };
      expect((await kit.ok<{ debt: OpeningDebt }>(await kit.putDebt(company.admin, body.id, same))).debt).toMatchObject({ id: body.id, documentId: body.documentId, loadDate: "2026-08-10" });
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(1);

      // The amount and the currency: the document is replaced, and the debt points at the new one.
      const first = uuid();
      const corrected = await kit.ok<{ debt: OpeningDebt }>(await kit.putDebt(company.admin, body.id, { documentId: first, docDate: LAUNCH, loadDate: "2026-08-10", currency: "UZS", amountMinor: "600000000" }));
      expect(corrected.debt).toMatchObject({ id: body.id, documentId: first, currency: "UZS", amountMinor: "600000000", usdMinor: "50000", loadDate: "2026-08-10", paidMinor: "0", inUse: false });
      expect(await documentRow(body.documentId)).toMatchObject({ hidden: true, replaced_by: first });
      expect(await app.query("SELECT amount_minor::text AS amount, currency_code AS currency, accrual_document_id AS document FROM loads WHERE id = $1", [body.id])).toEqual([{ amount: "600000000", currency: "UZS", document: first }]);
      expect((await linesOf(first))[0]).toMatchObject({ account: "client_receivable", client: clientId, load: body.id, amount: "600000000", usd: "50000" });
      // The same correction again: the same answer, nothing new. With other figures under the same id: refused.
      expect((await kit.ok<{ debt: OpeningDebt }>(await kit.putDebt(company.admin, body.id, { documentId: first, docDate: LAUNCH, loadDate: "2026-08-10", currency: "UZS", amountMinor: "600000000" }))).debt.documentId).toBe(first);
      await kit.refused(await kit.putDebt(company.admin, body.id, { documentId: first, docDate: LAUNCH, loadDate: "2026-08-10", currency: "UZS", amountMinor: "1" }), 409, "id_conflict");
      // The day it arose is never after the launch day.
      await kit.refused(await kit.putDebt(company.admin, body.id, { documentId: uuid(), docDate: LAUNCH, loadDate: "2026-10-02", currency: "UZS", amountMinor: "600000000" }), 400, "bad_request");

      // A payment of a part: the debt is in use.
      const payment = await kit.pay(company, clientId, { docDate: "2026-10-03", receivedCurrency: "UZS", receivedAmountMinor: "120000000" });
      expect((await kit.opening(company)).debts[0]).toMatchObject({ paidMinor: "120000000", inUse: true });
      const untouched = await everything(company.id);
      await kit.refused(await kit.putDebt(company.admin, body.id, { documentId: uuid(), docDate: LAUNCH, loadDate: "2026-08-10", currency: "UZS", amountMinor: "700000000" }), 409, "opening_in_use");
      await kit.refused(await kit.putDebt(company.admin, body.id, { documentId: uuid(), docDate: LAUNCH, loadDate: "2026-08-01", currency: "UZS", amountMinor: "600000000" }), 409, "opening_in_use");
      await kit.refused(await kit.cancelDebt(company.admin, body.id), 409, "opening_in_use");
      expect(await everything(company.id)).toEqual(untouched);

      // The payment is cancelled: the debt can be cancelled, and is gone from the debts of the client.
      await kit.ok(await postJson(app, `/api/payments/${payment.id}/cancel`, undefined, company.owner));
      expect((await kit.opening(company)).debts[0]).toMatchObject({ paidMinor: "0", inUse: false });
      await kit.ok(await kit.cancelDebt(company.admin, body.id));
      expect((await kit.opening(company)).debts).toEqual([]);
      expect((await debtsOf(company)).debts.filter((debt) => debt.client.id === clientId && debt.balanceMinor !== "0")).toEqual([]);
      await kit.refused(await kit.cancelDebt(company.admin, body.id), 409, "already_hidden");
      await kit.refused(await kit.putDebt(company.admin, body.id, { documentId: uuid(), docDate: LAUNCH, loadDate: "2026-08-10", currency: "UZS", amountMinor: "1" }), 409, "already_hidden");
      await kit.refused(await kit.cancelDebt(company.admin, uuid()), 404, "not_found");
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("a load of a trip is not an opening debt: the launch screen neither corrects nor cancels it", async () => {
      const { company, drivers } = await launched("Trip load");
      const trip = await kit.newTrip(company, drivers[0].id);
      const loadId = await kit.newLoad(company, trip.id, { loadDate: "2026-10-03" });
      await kit.refused(await kit.putDebt(company.admin, loadId, { documentId: uuid(), docDate: LAUNCH, loadDate: LAUNCH, currency: "USD", amountMinor: "1" }), 404, "not_found");
      await kit.refused(await kit.cancelDebt(company.admin, loadId), 404, "not_found");
      expect((await kit.opening(company)).debts).toEqual([]);
    });
  });

  describe("what a request may say", () => {
    it("the same request again writes nothing new, and an id that is taken is not reused for something else", async () => {
      const { company, drivers, clients } = await launched("Twice");
      const wallet = kit.walletBody(drivers[0].id, { docDate: LAUNCH });
      const created = await kit.ok<{ wallet: OpeningWallet }>(await kit.postWallet(company.admin, wallet), 201);
      expect(await kit.ok<{ wallet: OpeningWallet }>(await kit.postWallet(company.admin, wallet), 200)).toEqual(created);
      await kit.refused(await kit.postWallet(company.admin, { ...wallet, amountMinor: "1" }), 409, "id_conflict");
      const debt = kit.debtBody(clients[0], { docDate: LAUNCH, loadDate: "2026-09-01" });
      const [one, two] = await Promise.all([kit.postDebt(company.admin, debt), kit.postDebt(company.admin, debt)]);
      expect([one.status, two.status].sort()).toEqual([200, 201]);
      expect(await kit.ok<{ debt: OpeningDebt }>(await kit.postDebt(company.admin, debt), 200)).toEqual({ debt: (await kit.opening(company)).debts[0] });
      await kit.refused(await kit.postDebt(company.admin, { ...debt, amountMinor: "1" }), 409, "id_conflict");
      // The id of the debt with the document of another, and the other way round.
      await kit.refused(await kit.postDebt(company.admin, { ...debt, documentId: uuid() }), 409, "id_conflict");
      await kit.refused(await kit.postDebt(company.admin, { ...debt, id: uuid() }), 409, "id_conflict");
      await kit.refused(await kit.postDebt(company.admin, kit.debtBody(clients[0], { docDate: LAUNCH, documentId: wallet.id })), 409, "id_conflict");
      expect(await kit.count("documents WHERE company_id = $1", [company.id])).toBe(2);
      expect(await kit.count("loads WHERE company_id = $1", [company.id])).toBe(1);
    });

    it("only what the lists hold and what the calendar allows: no unknown driver, client or currency, no day in the future or in a closed period, no amount of nothing", async () => {
      const { company, drivers, clients } = await launched("Checked");
      const other = await launched("Checked other");
      kit.at("2026-10-03");
      const untouched = await everything(company.id);
      const wallet = (changes: object) => kit.postWallet(company.admin, { ...kit.walletBody(drivers[0].id, { docDate: LAUNCH }), ...changes });
      const debt = (changes: object) => kit.postDebt(company.admin, { ...kit.debtBody(clients[0], { docDate: LAUNCH, loadDate: "2026-09-01" }), ...changes });
      for (const call of [wallet, debt]) {
        await kit.refused(await call({ amountMinor: "0" }), 400, "bad_request");
        await kit.refused(await call({ amountMinor: "-100" }), 400, "bad_request");
        await kit.refused(await call({ amountMinor: 100 }), 400, "bad_request");
        await kit.refused(await call({ amountMinor: "1.5" }), 400, "bad_request");
        await kit.refused(await call({ currency: "EUR" }), 400, "bad_request");
        await kit.refused(await call({ currency: "usd" }), 400, "bad_request");
        await kit.refused(await call({ docDate: "2026-02-30" }), 400, "bad_request");
        await kit.refused(await call({ docDate: "2026-10-04" }), 409, "future_date");
        await kit.refused(await call({ note: "free text" }), 400, "bad_request");
        await kit.refused(await call({ id: "not-an-id" }), 400, "bad_request");
      }
      await kit.refused(await debt({ loadDate: "2026-10-02" }), 400, "bad_request");
      await kit.refused(await debt({ loadDate: "2026-09-31" }), 400, "bad_request");
      // A driver and a client of another company are, from here, nobody.
      await kit.refused(await wallet({ driverId: other.drivers[0].id }), 404, "not_found");
      await kit.refused(await debt({ clientId: other.clients[0] }), 404, "not_found");
      await kit.refused(await wallet({ driverId: 999_999_999 }), 404, "not_found");
      // Somebody taken out of use is not picked.
      await app.query("UPDATE clients SET is_active = false WHERE id = $1", [clients[1]]);
      await kit.refused(await debt({ clientId: clients[1] }), 409, "inactive");
      // A currency without a rate of the launch day or before it.
      await kit.refused(await wallet({ currency: "RUB", docDate: "2026-09-30" }), 409, "no_rate");
      expect(await everything(company.id)).toEqual(untouched);

      // A period that is closed takes no opening balance.
      await kit.openCash(company, LAUNCH, "UZS", "1200000000");
      kit.at("2026-11-02");
      await kit.run(company, "2026-10-31");
      await kit.refused(await wallet({}), 409, "period_closed");
      await kit.refused(await debt({}), 409, "period_closed");
      await kit.ok(await wallet({ docDate: "2026-11-01" }), 201);
    });

    it("a balance entered in a period that is closed since keeps its day: its correction is a document of today valued on the launch day, and the closed month does not move", async () => {
      const { company, drivers, clients } = await launched("Closed since");
      const wallet = await kit.openWallet(company, drivers[0].id, { docDate: LAUNCH, currency: "RUB", amountMinor: "1000000" });
      const debt = await kit.openDebt(company, clients[0], { docDate: LAUNCH, loadDate: "2026-09-01", currency: "UZS", amountMinor: "2500000000" });
      kit.at("2026-11-02");
      await kit.run(company, "2026-10-31");
      const closed = await kit.figures(company.id, "2026-01-01", "2026-10-31");
      // The revaluation of the month end moved no money: the balances are still not in use.
      expect((await kit.opening(company)).wallets[0]).toMatchObject({ inUse: false });
      expect(await kit.opening(company)).toMatchObject({ closedThrough: "2026-10-31", launchDate: LAUNCH });

      // Another day is refused; the same day with another amount lands on today.
      await kit.refused(await kit.putWallet(company.admin, wallet.id, { documentId: uuid(), docDate: "2026-10-02", driverId: drivers[0].id, currency: "RUB", amountMinor: "1000000" }), 409, "period_closed");
      await kit.refused(await kit.putDebt(company.admin, debt.id, { documentId: uuid(), docDate: "2026-11-01", loadDate: "2026-09-01", currency: "UZS", amountMinor: "2500000000" }), 409, "period_closed");
      const [newWallet, newDebt] = [uuid(), uuid()];
      await kit.ok(await kit.putWallet(company.admin, wallet.id, { documentId: newWallet, docDate: LAUNCH, driverId: drivers[0].id, currency: "RUB", amountMinor: "2000000" }));
      await kit.ok(await kit.putDebt(company.admin, debt.id, { documentId: newDebt, docDate: LAUNCH, loadDate: "2026-09-01", currency: "UZS", amountMinor: "1200000000" }));
      expect(await documentRow(newWallet)).toMatchObject({ kind: "opening_balance", day: "2026-11-02", valued: LAUNCH });
      expect(await documentRow(newDebt)).toMatchObject({ kind: "opening_balance", day: "2026-11-02", valued: LAUNCH });
      // At the rate of the launch day: 20 000.00 RUB at 100, 12 000 000.00 UZS at 12 000.
      expect((await linesOf(newWallet))[0]).toMatchObject({ amount: "2000000", rate: "100.00000000", usd: "20000" });
      expect((await linesOf(newDebt))[0]).toMatchObject({ amount: "1200000000", rate: "12000.00000000", usd: "100000" });
      expect(await kit.figures(company.id, "2026-01-01", "2026-10-31")).toEqual(closed);
      expect((await kit.opening(company)).wallets[0]).toMatchObject({ documentId: newWallet, docDate: "2026-11-02", amountMinor: "2000000" });
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("the database lets a document of the opening balances carry nothing but the desk, a wallet, a debt and the capital of the owner", async () => {
      const { company } = await launched("Database");
      const pool = new pg.Pool({ connectionString: app.databaseUrl });
      try {
        for (const account of ["income", "expense", "fx_difference", "driver_payable", "advance_pending"]) {
          const refused = await attempt(pool, async (client) => {
            const id = uuid();
            await insertDocument(client, company.id, id, "opening_balance", LAUNCH);
            await insertLine(client, company.id, id, "cash", "USD", 10000, 1, 10000);
            await insertLine(client, company.id, id, account, "USD", -10000, 1, -10000);
          });
          expect(refused, account).toEqual({ code: CHECK, constraint: "entry_lines_opening_account_check" });
        }
        expect(
          await attempt(pool, async (client) => {
            const id = uuid();
            await insertDocument(client, company.id, id, "opening_balance", LAUNCH);
            await insertLine(client, company.id, id, "cash", "USD", 10000, 1, 10000);
            await insertLine(client, company.id, id, "owner_equity", "USD", -10000, 1, -10000);
          }),
        ).toMatchObject({ code: "accepted" });
      } finally {
        await pool.end();
      }
    });
  });

  describe("who is let in", () => {
    type Prepared = { fleet: Fleet; wallet: { id: string }; cash: { id: string }; debt: { id: string } };
    const routes: Array<{ name: string; call: (cookie: string | undefined, prepared: Prepared, headers?: Record<string, string>) => Promise<Response>; changes: boolean }> = [
      { name: "GET /api/opening", call: (cookie) => get(app, "/api/opening", cookie), changes: false },
      { name: "POST /api/opening/wallets", call: (cookie, { fleet }, headers) => postJson(app, "/api/opening/wallets", kit.walletBody(fleet.drivers[1].id, { docDate: LAUNCH }), cookie, headers), changes: true },
      { name: "PUT /api/opening/wallets/:id", call: (cookie, { fleet, wallet }, headers) => putJson(app, `/api/opening/wallets/${wallet.id}`, { documentId: uuid(), docDate: LAUNCH, driverId: fleet.drivers[0].id, currency: "USD", amountMinor: "7" }, cookie, headers), changes: true },
      { name: "POST /api/opening/wallets/:id/cancel", call: (cookie, { wallet }, headers) => postJson(app, `/api/opening/wallets/${wallet.id}/cancel`, undefined, cookie, headers), changes: true },
      { name: "PUT /api/opening/cash/:id", call: (cookie, { cash }, headers) => putJson(app, `/api/opening/cash/${cash.id}`, { documentId: uuid(), docDate: LAUNCH, currency: "USD", amountMinor: "7" }, cookie, headers), changes: true },
      { name: "POST /api/opening/cash/:id/cancel", call: (cookie, { cash }, headers) => postJson(app, `/api/opening/cash/${cash.id}/cancel`, undefined, cookie, headers), changes: true },
      { name: "POST /api/opening/debts", call: (cookie, { fleet }, headers) => postJson(app, "/api/opening/debts", kit.debtBody(fleet.clients[1], { docDate: LAUNCH }), cookie, headers), changes: true },
      { name: "PUT /api/opening/debts/:id", call: (cookie, { debt }, headers) => putJson(app, `/api/opening/debts/${debt.id}`, { documentId: uuid(), docDate: LAUNCH, loadDate: LAUNCH, currency: "USD", amountMinor: "7" }, cookie, headers), changes: true },
      { name: "POST /api/opening/debts/:id/cancel", call: (cookie, { debt }, headers) => postJson(app, `/api/opening/debts/${debt.id}/cancel`, undefined, cookie, headers), changes: true },
    ];
    let prepared: Prepared;
    let stranger: Fleet;

    beforeAll(async () => {
      const fleet = await launched("Rights");
      stranger = await launched("Rights stranger");
      prepared = {
        fleet,
        wallet: await kit.openWallet(fleet.company, fleet.drivers[0].id, { docDate: LAUNCH }),
        cash: await kit.openCash(fleet.company, LAUNCH, "USD", "500000"),
        debt: await kit.openDebt(fleet.company, fleet.clients[0], { docDate: LAUNCH }),
      };
    });

    it.each(routes)("$name: nobody without a session (401); not a driver, not the office and not the owner (403); nothing changes", async (route) => {
      const { company, drivers } = prepared.fleet;
      kit.at("2026-10-03");
      const untouched = await everything(company.id);
      await kit.refused(await route.call(undefined, prepared), 401, "unauthorized");
      await kit.refused(await route.call("safar_session=not-a-session", prepared), 401, "unauthorized");
      for (const cookie of [drivers[0].cookie, company.office, company.owner]) await kit.refused(await route.call(cookie, prepared), 403, "forbidden");
      expect(await everything(company.id)).toEqual(untouched);
    });

    it.each(routes.filter((route) => route.changes))("$name: a request from another site is refused, and nothing changes", async (route) => {
      const { company } = prepared.fleet;
      kit.at("2026-10-03");
      const untouched = await everything(company.id);
      await kit.refused(await route.call(company.admin, prepared, { origin: "https://evil.example" }), 403, "forbidden");
      expect(await everything(company.id)).toEqual(untouched);
    });

    it("the admin of another company sees none of it and changes none of it", async () => {
      const { company, drivers, clients } = prepared.fleet;
      kit.at("2026-10-03");
      const untouched = await everything(company.id);
      const admin = stranger.company.admin;
      expect(await kit.opening(stranger.company)).toMatchObject({ launchDate: null, cash: [], wallets: [], debts: [], totals: { usdMinor: "0" } });
      await kit.refused(await kit.putWallet(admin, prepared.wallet.id, { documentId: uuid(), docDate: LAUNCH, driverId: stranger.drivers[0].id, currency: "USD", amountMinor: "7" }), 404, "not_found");
      await kit.refused(await kit.cancelWallet(admin, prepared.wallet.id), 404, "not_found");
      await kit.refused(await kit.putCash(admin, prepared.cash.id, { documentId: uuid(), docDate: LAUNCH, currency: "USD", amountMinor: "7" }), 404, "not_found");
      await kit.refused(await kit.cancelCash(admin, prepared.cash.id), 404, "not_found");
      await kit.refused(await kit.putDebt(admin, prepared.debt.id, { documentId: uuid(), docDate: LAUNCH, loadDate: LAUNCH, currency: "USD", amountMinor: "7" }), 404, "not_found");
      await kit.refused(await kit.cancelDebt(admin, prepared.debt.id), 404, "not_found");
      await kit.refused(await kit.postWallet(admin, kit.walletBody(drivers[1].id, { docDate: LAUNCH })), 404, "not_found");
      await kit.refused(await kit.postDebt(admin, kit.debtBody(clients[1], { docDate: LAUNCH })), 404, "not_found");
      // His own driver corrected into ours: no such driver.
      const own = await kit.openWallet(stranger.company, stranger.drivers[0].id, { docDate: LAUNCH });
      await kit.refused(await kit.putWallet(admin, own.id, { documentId: uuid(), docDate: LAUNCH, driverId: drivers[1].id, currency: "USD", amountMinor: "7" }), 404, "not_found");
      // The ids of our documents are taken for him too: nothing of his is written under them.
      await kit.refused(await kit.postWallet(admin, kit.walletBody(stranger.drivers[0].id, { docDate: LAUNCH, id: prepared.wallet.id })), 409, "id_conflict");
      await kit.refused(await kit.postDebt(admin, kit.debtBody(stranger.clients[0], { docDate: LAUNCH, id: prepared.debt.id })), 409, "id_conflict");
      expect(await everything(company.id)).toEqual(untouched);
      expect((await kit.opening(stranger.company)).wallets.map((wallet) => wallet.documentId)).toEqual([own.id]);
      expect(JSON.stringify(await kit.opening(stranger.company))).not.toContain("Rights\"");
    });
  });

  describe("the mirrors and the notifications", () => {
    for (const language of ["ru", "uz"] as const) {
      it(`every opening balance is one message in the group that says whose it is, in ${language}`, async () => {
        const { company, drivers, clients } = await launched(`Mirror ${language}`);
        await kit.ok(await patchJson(app, "/api/company-settings", { lang: language }, company.admin));
        const chatId = await kit.bind(company);
        await kit.settle(company.id);
        const sent = kit.groupSent(chatId).length;
        const cash = await kit.openCash(company, LAUNCH, "UZS", "1200000000");
        const wallet = await kit.openWallet(company, drivers[0].id, { docDate: LAUNCH, currency: "RUB", amountMinor: "1000000" });
        const debt = await kit.openDebt(company, clients[0], { docDate: LAUNCH, loadDate: "2026-08-20", currency: "USD", amountMinor: "100000" });
        expect((await kit.outbox(company.id, "telegram")).filter((row) => row.status === "pending").map((row) => [row.event, row.document_id])).toEqual([
          ["created", cash.id],
          ["created", wallet.id],
          ["created", debt.documentId],
        ]);
        await app.outbox.tick();
        const said = kit.groupSent(chatId).slice(sent).map((item) => item.text!.split("\n"));
        const ru = language === "ru";
        expect(said).toEqual([
          [ru ? "Начальный остаток" : "Boshlangʻich qoldiq", ru ? "Сумма: 12 000 000.00 UZS (≈ 1 000.00 USD)" : "Summa: 12 000 000.00 UZS (≈ 1 000.00 USD)", ru ? "Дата: 01.10.2026" : "Sana: 01.10.2026", ru ? "Внёс: Админ" : "Kiritdi: Админ"],
          [ru ? "Начальный остаток" : "Boshlangʻich qoldiq", ru ? "Сумма: 10 000.00 RUB (≈ 100.00 USD)" : "Summa: 10 000.00 RUB (≈ 100.00 USD)", ru ? `Водитель: ${drivers[0].name}` : `Haydovchi: ${drivers[0].name}`, ru ? "Дата: 01.10.2026" : "Sana: 01.10.2026", ru ? "Внёс: Админ" : "Kiritdi: Админ"],
          [ru ? "Начальный остаток" : "Boshlangʻich qoldiq", ru ? "Сумма: 1 000.00 USD" : "Summa: 1 000.00 USD", ru ? `Клиент: Клиент А Mirror ${language}` : `Mijoz: Клиент А Mirror ${language}`, ru ? "Дата: 01.10.2026" : "Sana: 01.10.2026", ru ? "Внёс: Админ" : "Kiritdi: Админ"],
        ]);
      });
    }

    it("an opening balance, its correction and its cancellation never tell the owners of an overdrawn wallet", async () => {
      const { company, drivers } = await launched("Quiet");
      const [driver] = drivers;
      // He has spent soums he was never handed: the owners are told, once, by the expense.
      await kit.spend(driver, await kit.categoryId(company, "Другое"), { docDate: "2026-10-03", currency: "UZS", amountMinor: "240000000" });
      const told = await kit.notifications(company.id);
      expect(told.map((row) => row.kind)).toEqual(["wallet_overdrawn"]);

      // The dollars he held on the launch day are entered, corrected down and cancelled: the wallet stays below nothing all along.
      const wallet = await kit.openWallet(company, driver.id, { docDate: LAUNCH, currency: "USD", amountMinor: "10000" });
      const corrected = uuid();
      await kit.ok(await kit.putWallet(company.admin, wallet.id, { documentId: corrected, docDate: LAUNCH, driverId: driver.id, currency: "USD", amountMinor: "5000" }));
      expect((await kit.wallets(company)).drivers.find((row) => row.driver.id === driver.id)!.wallet).toMatchObject({ netUsdMinor: "-15000", overdrawn: true });
      await kit.ok(await kit.cancelWallet(company.admin, corrected));
      expect(await kit.notifications(company.id)).toEqual(told);
    });
  });
});
