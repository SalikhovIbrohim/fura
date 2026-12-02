import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonthEnd, monthEndDocumentId } from "../src/month-end.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { CHECK, attempt, insertReversal, uuid } from "./helpers/journal.js";
import { firstMomentAfter, lastMomentOf, monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { cents } from "./helpers/spending.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The end of a month (issue 17): the balances kept in another currency are brought to the rate of the last day, the
 * difference goes to the exchange difference of the company, and the period is closed for good.
 */
describe("the closing of the month", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  /** The rates of October: the soum weakens from 12 000 to 12 500, the rouble strengthens from 100 to 80. */
  const OCTOBER: ReadonlyArray<readonly [string, string, string]> = [
    ["UZS", "2026-10-01", "12000"],
    ["RUB", "2026-10-01", "100"],
    ["UZS", "2026-10-31", "12500"],
    ["RUB", "2026-10-31", "80"],
  ];
  const END = "2026-10-31";

  type Fleet = { company: Company; driver: Driver; clientId: number };

  /**
   * A company that began on the 10th of October with a balance of every kind:
   *   the desk    12 000 000.00 UZS (1 000.00 dollars at 12 000) and 40 000.00 RUB (400.00 at 100)
   *   a wallet    10 000.00 RUB handed to the driver (100.00)
   *   a debt      25 000 000.00 UZS a client owes (2 083.33)
   * At the rates of the 31st: the soums of the desk are worth 960.00 (40.00 lost), its roubles 500.00 (100.00 gained),
   * the wallet 125.00 (25.00 gained), the debt 2 000.00 (83.33 lost). All together: 1.67 gained.
   */
  const october = async (name: string, rates = OCTOBER): Promise<Fleet> => {
    kit.at("2026-10-10");
    const company = await kit.newCompany(name, rates);
    const driver = await kit.newDriver(company, `Водитель ${name}`);
    const clientId = await kit.newClient(company, `Клиент ${name}`);
    await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
    await kit.contribute(company, "2026-10-10", "RUB", "5000000");
    await kit.hand(company, driver, "2026-10-10", "RUB", "1000000");
    await kit.openDebt(company, clientId, { docDate: "2026-10-10", loadDate: "2026-10-05", currency: "UZS", amountMinor: "2500000000" });
    return { company, driver, clientId };
  };
  const before = (fleet: Fleet) => ({
    "cash:RUB": ["4000000", "40000"],
    "cash:UZS": ["1200000000", "100000"],
    [`wallet:${fleet.driver.id}:RUB`]: ["1000000", "10000"],
    [`debt:${fleet.clientId}:UZS`]: ["2500000000", "208333"],
  });
  const after = (fleet: Fleet) => ({
    "cash:RUB": ["4000000", "50000"],
    "cash:UZS": ["1200000000", "96000"],
    [`wallet:${fleet.driver.id}:RUB`]: ["1000000", "12500"],
    [`debt:${fleet.clientId}:UZS`]: ["2500000000", "200000"],
  });
  const lines = (fleet: Fleet) => [
    { account: "cash", currency: "RUB", amount: "0", rate: "80.00000000", usd: "10000", driver: null, client: null },
    { account: "cash", currency: "UZS", amount: "0", rate: "12500.00000000", usd: "-4000", driver: null, client: null },
    { account: "driver_wallet", currency: "RUB", amount: "0", rate: "80.00000000", usd: "2500", driver: fleet.driver.id, client: null },
    { account: "client_receivable", currency: "UZS", amount: "0", rate: "12500.00000000", usd: "-8333", driver: null, client: fleet.clientId },
    { account: "fx_difference", currency: "USD", amount: "-167", rate: "1.00000000", usd: "-167", driver: null, client: null },
  ];
  /** Every balance of a company is carried at what its amount is worth at the rates given, by an arithmetic of the test's own. */
  const expectValuedAt = async (companyId: number, rates: Record<string, string>, through?: string) => {
    for (const [key, [amount, usd]] of Object.entries(await kit.carried(companyId, through))) {
      const currency = key.split(":").at(-1)!;
      expect(usd, `${key}: ${amount} at ${rates[currency]}`).toBe(amount === "0" ? "0" : cents(BigInt(amount), rates[currency]!).toString());
    }
  };
  const closingsOf = (companyId: number) =>
    app.query<{ day: string; by: number | null }>(
      `SELECT after->>'closed_through' AS day, user_id::int AS by FROM audit_log
        WHERE company_id = $1 AND table_name = 'company_settings' AND after->>'closed_through' IS DISTINCT FROM before->>'closed_through' ORDER BY id`,
      [companyId],
    );

  describe("the run that goes by itself", () => {
    it("closes the month on the first turn after its last day has ended, dated on that day at the rate of that day, in one document", async () => {
      const fleet = await october("Itself");
      const { company } = fleet;
      expect(await kit.carried(company.id)).toEqual(before(fleet));

      // The last day runs until midnight in the time zone of the installation: what is dated "today" still comes in.
      app.setNow(lastMomentOf(END));
      expect(await kit.tick(company)).toEqual([{ status: "not_due", day: END }]);
      expect(await kit.closedThrough(company.id)).toBeNull();
      expect(await kit.revaluationRows(company.id)).toEqual([]);

      app.setNow(firstMomentAfter(END));
      const documentId = monthEndDocumentId(company.id, END);
      expect(await kit.tick(company)).toEqual([
        { status: "closed", day: END, documentId },
        { status: "not_due", day: "2026-11-30" },
      ]);
      expect(await kit.closedThrough(company.id)).toBe(END);
      // One document, of nobody, dated and valued on the last day of the month.
      expect(await kit.revaluationRows(company.id)).toEqual([{ id: documentId, day: END, valued: END, by: null }]);
      expect(await kit.revaluationLines(documentId)).toEqual(lines(fleet));
      expect(await kit.carried(company.id)).toEqual(after(fleet));
      await expectValuedAt(company.id, { UZS: "12500", RUB: "80" });
      expect(await kit.journalSum(company.id)).toBe("0");
      expect(await closingsOf(company.id)).toEqual([{ day: END, by: null }]);

      // The next turn, and the one after: nothing more to do, nothing written twice.
      expect(await kit.tick(company)).toEqual([{ status: "not_due", day: "2026-11-30" }]);
      kit.at("2026-11-20");
      expect(await kit.tick(company)).toEqual([{ status: "not_due", day: "2026-11-30" }]);
      expect(await kit.revaluationRows(company.id)).toHaveLength(1);
      expect(await closingsOf(company.id)).toHaveLength(1);

      // The month is closed for good: nothing more is dated in it, by anybody.
      await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: END, currency: "USD", amountMinor: "100" }, company.owner), 409, "period_closed");
      await kit.ok(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: "2026-11-01", currency: "USD", amountMinor: "100" }, company.owner), 201);
    });

    it("a server that was down on the last day, and for months, closes every month it missed at its next start: oldest first, each on its own day at the rate of that day", async () => {
      kit.at("2026-08-10");
      const company = await kit.newCompany("Down", [
        ["UZS", "2026-08-01", "12000"],
        ["RUB", "2026-08-01", "100"],
        ["UZS", "2026-08-31", "12100"],
        ["RUB", "2026-08-31", "100"],
        // Nothing moved in September: the month has no document, and is closed all the same.
        ["UZS", "2026-09-30", "12100"],
        ["RUB", "2026-09-30", "100"],
        ["UZS", "2026-10-31", "12500"],
        ["RUB", "2026-10-31", "80"],
        // The rates of the day the server came back: no run may count by them.
        ["UZS", "2026-11-05", "13000"],
        ["RUB", "2026-11-05", "50"],
      ]);
      await kit.contribute(company, "2026-08-10", "UZS", "1200000000");
      await kit.contribute(company, "2026-08-10", "RUB", "5000000");

      kit.at("2026-11-05");
      const [august, october] = [monthEndDocumentId(company.id, "2026-08-31"), monthEndDocumentId(company.id, END)];
      expect(await kit.tick(company)).toEqual([
        { status: "closed", day: "2026-08-31", documentId: august },
        { status: "closed", day: "2026-09-30", documentId: null },
        { status: "closed", day: END, documentId: october },
        { status: "not_due", day: "2026-11-30" },
      ]);
      expect(await kit.revaluationRows(company.id)).toEqual([
        { id: august, day: "2026-08-31", valued: "2026-08-31", by: null },
        { id: october, day: END, valued: END, by: null },
      ]);
      // 12 000 000.00 UZS: 1 000.00 at 12 000, 991.74 at 12 100, 960.00 at 12 500.
      expect(await kit.revaluationLines(august)).toEqual([
        { account: "cash", currency: "UZS", amount: "0", rate: "12100.00000000", usd: "-826", driver: null, client: null },
        { account: "fx_difference", currency: "USD", amount: "826", rate: "1.00000000", usd: "826", driver: null, client: null },
      ]);
      expect(await kit.revaluationLines(october)).toEqual([
        { account: "cash", currency: "RUB", amount: "0", rate: "80.00000000", usd: "12500", driver: null, client: null },
        { account: "cash", currency: "UZS", amount: "0", rate: "12500.00000000", usd: "-3174", driver: null, client: null },
        { account: "fx_difference", currency: "USD", amount: "-9326", rate: "1.00000000", usd: "-9326", driver: null, client: null },
      ]);
      expect(await closingsOf(company.id)).toEqual([
        { day: "2026-08-31", by: null },
        { day: "2026-09-30", by: null },
        { day: END, by: null },
      ]);
      // Each month's balance stands at the rate of its own last day.
      await expectValuedAt(company.id, { UZS: "12100", RUB: "100" }, "2026-08-31");
      await expectValuedAt(company.id, { UZS: "12100", RUB: "100" }, "2026-09-30");
      await expectValuedAt(company.id, { UZS: "12500", RUB: "80" }, END);
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("does not close a month while a currency that has a balance has no rate of the last day: it asks the bank for that day, says so to the admin, tries again, and closes when the rate is there", async () => {
      const fleet = await october("No rate", [
        ["UZS", "2026-10-01", "12000"],
        ["RUB", "2026-10-01", "100"],
        // Set by hand: the bank's rate never goes over it.
        ["RUB", END, "80"],
      ]);
      const { company } = fleet;
      app.bank.down();
      const asked = app.bank.days.length;
      kit.at("2026-11-02");
      expect(await kit.tick(company)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);
      expect(app.bank.days.slice(asked)).toContain(END);
      expect(await kit.closedThrough(company.id)).toBeNull();
      expect(await kit.revaluationRows(company.id)).toEqual([]);
      expect(await kit.carried(company.id)).toEqual(before(fleet));

      // The admin is told which rate is missing, and cannot close the month by hand either.
      const waiting = await kit.status(company);
      expect(waiting.next).toMatchObject({ day: END, due: true, canRun: true, waitsFor: "no_rate", missingRates: ["UZS"] });
      expect(waiting.next!.preview.lines.find((line) => line.kind === "cash" && line.currency === "UZS")).toMatchObject({ amountMinor: "1200000000", usdMinor: "100000", unitsPerUsd: null, targetUsdMinor: null, differenceUsdMinor: null });
      await kit.refused(await kit.postRun(company.admin, END), 409, "no_rate");
      expect(await kit.closedThrough(company.id)).toBeNull();

      // The month stays open meanwhile: its documents still come in.
      await kit.contribute(company, "2026-10-30", "USD", "100");
      expect(await kit.tick(company)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);

      // The bank answers for the day (12 600 soums and 140 soums a rouble): the rate that was missing is stored as the bank's, the one set by hand stays.
      app.bank.answer({ USD: "12600", RUB: "140" });
      const documentId = monthEndDocumentId(company.id, END);
      expect(await kit.tick(company)).toEqual([
        { status: "closed", day: END, documentId },
        { status: "not_due", day: "2026-11-30" },
      ]);
      expect(await app.query("SELECT currency_code AS currency, units_per_usd::text AS rate, source, created_by FROM rates WHERE company_id = $1 AND day = $2 ORDER BY currency_code", [company.id, END])).toEqual([
        { currency: "RUB", rate: "80.00000000", source: "manual", created_by: null },
        { currency: "UZS", rate: "12600.00000000", source: "cbu", created_by: null },
      ]);
      // 12 000 000.00 UZS at 12 600 is 952.38; 25 000 000.00 is 1 984.13.
      expect((await kit.revaluationLines(documentId)).map((line) => [line.account, line.currency, line.rate, line.usd])).toEqual([
        ["cash", "RUB", "80.00000000", "10000"],
        ["cash", "UZS", "12600.00000000", "-4762"],
        ["driver_wallet", "RUB", "80.00000000", "2500"],
        ["client_receivable", "UZS", "12600.00000000", "-9920"],
        ["fx_difference", "USD", "1.00000000", "2182"],
      ]);
      await expectValuedAt(company.id, { UZS: "12600", RUB: "80" }, END);
      app.bank.down();
    });

    it("closes a month the admin gave the missing rate by hand", async () => {
      const { company } = await october("By hand rate", [
        ["UZS", "2026-10-01", "12000"],
        ["RUB", "2026-10-01", "100"],
        ["RUB", END, "80"],
      ]);
      app.bank.down();
      kit.at("2026-11-03");
      expect(await kit.tick(company)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);
      await kit.ok(await putJson(app, "/api/rates", { currency: "UZS", day: END, unitsPerUsd: "12500" }, company.admin));
      expect((await kit.tick(company))[0]).toEqual({ status: "closed", day: END, documentId: monthEndDocumentId(company.id, END) });
      await expectValuedAt(company.id, { UZS: "12500", RUB: "80" }, END);
    });

    it("a month with no balances in another currency, a company with no documents at all, and one company's trouble: each gets what it needs and nothing else", async () => {
      kit.at("2026-10-10");
      const dollars = await kit.newCompany("Dollars only");
      await kit.contribute(dollars, "2026-10-10", "USD", "100000");
      const empty = await kit.newCompany("Empty");
      const troubled = await october("Troubled", [
        ["UZS", "2026-10-01", "12000"],
        ["RUB", "2026-10-01", "100"],
      ]);
      app.bank.down();

      kit.at("2026-11-01");
      // Nothing to revalue: no document, and the month is closed all the same.
      expect(await kit.tick(dollars)).toEqual([
        { status: "closed", day: END, documentId: null },
        { status: "not_due", day: "2026-11-30" },
      ]);
      expect(await kit.closedThrough(dollars.id)).toBe(END);
      expect(await kit.revaluationRows(dollars.id)).toEqual([]);
      await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: END, currency: "USD", amountMinor: "100" }, dollars.owner), 409, "period_closed");

      // No documents: no month to close, now or in a year.
      expect(await kit.tick(empty)).toEqual([{ status: "not_due", day: null }]);
      expect(await kit.closedThrough(empty.id)).toBeNull();
      expect((await kit.status(empty)).next).toBeNull();
      await kit.refused(await kit.postRun(empty.admin, END), 409, "stale");

      // The company that lacks a rate did not stop the others, and waits.
      expect(await kit.tick(troubled.company)).toEqual([{ status: "no_rate", day: END, currencies: ["RUB", "UZS"] }]);
    });

    it("leaves to the admin a month that had ended before the books of the company were first written, and goes by itself from the month they were written in", async () => {
      // The launch day is in the past: the opening balances of the 15th of September are entered on the 5th of November.
      kit.at("2026-11-05");
      const company = await kit.newCompany("Backdated", [
        ["UZS", "2026-09-01", "12000"],
        ["UZS", "2026-09-30", "12100"],
        ["UZS", END, "12500"],
        ["UZS", "2026-11-30", "12800"],
      ]);
      await kit.openCash(company, "2026-09-15", "UZS", "1200000000");
      // Ten minutes later the timer turns: September has ended long ago, and the admin is still entering it.
      expect(await kit.tick(company)).toEqual([{ status: "waits_for_admin", day: "2026-09-30" }]);
      expect(await kit.closedThrough(company.id)).toBeNull();
      const driver = await kit.newDriver(company, "Позже");
      await kit.openWallet(company, driver.id, { docDate: "2026-09-15", currency: "UZS", amountMinor: "120000000" });
      expect((await kit.status(company)).next).toMatchObject({ day: "2026-09-30", due: true, canRun: true, waitsFor: "admin", missingRates: [] });

      // He closes September when he is done, and October after it; November then closes by itself.
      expect((await kit.run(company, "2026-09-30")).outcome).toEqual({ status: "closed", day: "2026-09-30", documentId: monthEndDocumentId(company.id, "2026-09-30") });
      expect(await kit.tick(company)).toEqual([{ status: "waits_for_admin", day: END }]);
      expect((await kit.run(company, END)).outcome).toMatchObject({ status: "closed", day: END });
      expect(await kit.tick(company)).toEqual([{ status: "not_due", day: "2026-11-30" }]);
      kit.at("2026-12-01");
      expect((await kit.status(company)).next).toMatchObject({ day: "2026-11-30", waitsFor: "auto_off" });
      expect(await kit.tick(company)).toEqual([
        { status: "closed", day: "2026-11-30", documentId: monthEndDocumentId(company.id, "2026-11-30") },
        { status: "not_due", day: "2026-12-31" },
      ]);
      expect((await closingsOf(company.id)).map((row) => [row.day, row.by === null])).toEqual([
        ["2026-09-30", false],
        [END, false],
        ["2026-11-30", true],
      ]);
      await expectValuedAt(company.id, { UZS: "12800" });
    });

    it("two turns, two processes and two clicks at the same moment write one document and close the month once", async () => {
      const fleet = await october("At once");
      const { company } = fleet;
      app.setNow(firstMomentAfter(END));
      // A second process on the same database: a server started twice by mistake.
      const pool = new pg.Pool({ connectionString: app.databaseUrl });
      const quiet = { info: () => {}, warn: () => {}, error: () => {} };
      const others = [1, 2, 3].map(() => createMonthEnd({ pool, now: () => firstMomentAfter(END), timeZone: "Asia/Tashkent", fetchImpl: app.bank.fetch, log: quiet }));
      try {
        const [clicks, turns] = await Promise.all([
          Promise.all([kit.postRun(company.admin, END), kit.postRun(company.admin, END)]),
          Promise.all([app.monthEnd.tick(), app.monthEnd.tick(), ...others.map((other) => other.tick())]),
        ]);
        const documentId = monthEndDocumentId(company.id, END);
        for (const response of clicks) expect((await kit.ok<{ outcome: unknown }>(response)).outcome).toEqual({ status: "closed", day: END, documentId });
        for (const turn of turns) {
          const outcomes = turn.find((result) => Number(result.companyId) === company.id)!.outcomes;
          expect(outcomes.at(-1)).toEqual({ status: "not_due", day: "2026-11-30" });
        }
        expect(await kit.revaluationRows(company.id)).toMatchObject([{ id: documentId, day: END }]);
        expect(await kit.revaluationLines(documentId)).toEqual(lines(fleet));
        expect(await kit.carried(company.id)).toEqual(after(fleet));
        expect(await closingsOf(company.id)).toHaveLength(1);
        expect(await kit.journalSum(company.id)).toBe("0");
      } finally {
        await pool.end();
      }
    });

    it("an installation that does not go to the bank (RATES_AUTO_REFRESH=0) does not go there for a month-end either: the month waits for the rate the admin types", async () => {
      const offline = await startTestApp({ monthEndAsksBank: false });
      try {
        const own = monthEndKit(offline);
        offline.setNow(new Date("2026-10-10T07:00:00Z"));
        const company = await own.newCompany("Offline", [["UZS", "2026-10-01", "12000"]]);
        await own.contribute(company, "2026-10-10", "UZS", "1200000000");
        // The bank would answer; nobody asks it.
        offline.bank.answer({ USD: "12600" });
        const asked = offline.bank.days.length;
        offline.setNow(firstMomentAfter(END));
        expect(await own.tick(company)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);
        await own.refused(await own.postRun(company.admin, END), 409, "no_rate");
        expect(offline.bank.days.length).toBe(asked);
        expect(await own.closedThrough(company.id)).toBeNull();
        expect(await offline.query("SELECT 1 FROM rates WHERE company_id = $1 AND day = $2", [company.id, END])).toEqual([]);

        await own.ok(await putJson(offline, "/api/rates", { currency: "UZS", day: END, unitsPerUsd: "12500" }, company.admin));
        expect((await own.run(company, END)).outcome).toEqual({ status: "closed", day: END, documentId: monthEndDocumentId(company.id, END) });
        expect(await own.carried(company.id)).toEqual({ "cash:UZS": ["1200000000", "96000"] });
        expect(offline.bank.days.length).toBe(asked);
      } finally {
        await offline.close();
      }
    });

    it("runs on a timer of the server when asked to, and stops with it", async () => {
      expect(app.monthEnd.running).toBe(false);
      const timed = await startTestApp({ monthClose: { firstAfterMs: 20, everyMs: 40 } });
      try {
        const own = monthEndKit(timed);
        timed.setNow(new Date("2026-10-10T07:00:00Z"));
        const company = await own.newCompany("Timed", OCTOBER);
        await own.contribute(company, "2026-10-10", "UZS", "1200000000");
        expect(timed.monthEnd.running).toBe(true);
        expect((await own.status(company)).auto).toBe(true);
        timed.setNow(firstMomentAfter(END));
        const deadline = Date.now() + 10_000;
        while ((await own.closedThrough(company.id)) === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await own.closedThrough(company.id)).toBe(END);
        expect(await own.carried(company.id)).toEqual({ "cash:UZS": ["1200000000", "96000"] });
        // A month that ended and is closed by itself waits for nothing.
        timed.setNow(new Date("2026-11-30T19:00:00Z"));
        expect((await own.status(company)).next).toMatchObject({ day: "2026-11-30", due: true });
      } finally {
        await timed.close();
      }
      expect(timed.monthEnd.running).toBe(false);
    });
  });

  describe("the run by the admin's hand", () => {
    it("closes the month from the morning of its last day on, not before, once, and names the admin", async () => {
      const fleet = await october("By hand");
      const { company } = fleet;
      kit.at("2026-10-30");
      await kit.refused(await kit.postRun(company.admin, END), 409, "not_due");
      // A month that is not the next one, a day that is no day.
      await kit.refused(await kit.postRun(company.admin, "2026-11-30"), 409, "stale");
      await kit.refused(await kit.postRun(company.admin, "2026-09-30"), 409, "stale");
      await kit.refused(await kit.postRun(company.admin, "2026-10-32"), 400, "bad_request");
      await kit.refused(await kit.postRun(company.admin, 20261031), 400, "bad_request");
      expect(await kit.closedThrough(company.id)).toBeNull();

      kit.at(END);
      const documentId = monthEndDocumentId(company.id, END);
      const ran = await kit.run(company, END);
      expect(ran.outcome).toEqual({ status: "closed", day: END, documentId });
      expect(ran.status).toMatchObject({ today: END, closedThrough: END, next: { day: "2026-11-30", due: false, canRun: false }, last: { day: END, closedBy: "Админ", byItself: false }, canRepeat: false });
      expect(await kit.revaluationRows(company.id)).toEqual([{ id: documentId, day: END, valued: END, by: company.adminUserId }]);
      expect(await kit.revaluationLines(documentId)).toEqual(lines(fleet));
      expect(await closingsOf(company.id)).toEqual([{ day: END, by: company.adminUserId }]);
      // The day is closed from that moment: the evening's documents are dated tomorrow.
      await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: END, currency: "USD", amountMinor: "100" }, company.owner), 409, "period_closed");

      // The second click, and the second window: the month is closed, which is what was asked; nothing is written again.
      expect((await kit.run(company, END)).outcome).toEqual({ status: "closed", day: END, documentId });
      expect(await kit.revaluationRows(company.id)).toHaveLength(1);
      expect(await closingsOf(company.id)).toHaveLength(1);
      await kit.refused(await kit.postRun(company.admin, "2026-11-30"), 409, "not_due");
      await kit.refused(await kit.postRun(company.admin, "2026-12-31"), 409, "stale");
    });

    it("shows what the next run will do before it does it, and what the last one did after", async () => {
      const fleet = await october("Preview");
      const { company, driver, clientId } = fleet;
      // The month is still running: the balances as of today at the rate in force today, for the eye only.
      kit.at("2026-10-20");
      const running = await kit.status(company);
      expect(running).toMatchObject({ today: "2026-10-20", closedThrough: null, auto: false, last: null, canRepeat: false });
      expect(running.next).toMatchObject({ day: END, autoFrom: "2026-11-01", due: false, canRun: false, waitsFor: null, missingRates: [] });
      expect(running.next!.preview).toMatchObject({ asOf: "2026-10-20", provisional: true, totalUsdMinor: "0" });
      expect(running.next!.preview.lines.map((line) => [line.kind, line.currency, line.unitsPerUsd, line.differenceUsdMinor])).toEqual([
        ["cash", "RUB", "100.00000000", "0"],
        ["cash", "UZS", "12000.00000000", "0"],
        ["wallet", "RUB", "100.00000000", "0"],
        ["debt", "UZS", "12000.00000000", "0"],
      ]);

      // On the last day and after it: the balances of that day at its rate, which is what the run writes.
      kit.at("2026-11-02");
      const due = await kit.status(company);
      expect(due.next).toMatchObject({ day: END, autoFrom: "2026-11-01", due: true, canRun: true, waitsFor: "auto_off", missingRates: [] });
      expect(due.next!.preview).toEqual({
        asOf: END,
        provisional: false,
        totalUsdMinor: "167",
        lines: [
          { kind: "cash", driver: null, client: null, currency: "RUB", amountMinor: "4000000", usdMinor: "40000", unitsPerUsd: "80.00000000", targetUsdMinor: "50000", differenceUsdMinor: "10000" },
          { kind: "cash", driver: null, client: null, currency: "UZS", amountMinor: "1200000000", usdMinor: "100000", unitsPerUsd: "12500.00000000", targetUsdMinor: "96000", differenceUsdMinor: "-4000" },
          { kind: "wallet", driver: { id: driver.id, name: driver.name }, client: null, currency: "RUB", amountMinor: "1000000", usdMinor: "10000", unitsPerUsd: "80.00000000", targetUsdMinor: "12500", differenceUsdMinor: "2500" },
          { kind: "debt", driver: null, client: { id: clientId, name: "Клиент Preview" }, currency: "UZS", amountMinor: "2500000000", usdMinor: "208333", unitsPerUsd: "12500.00000000", targetUsdMinor: "200000", differenceUsdMinor: "-8333" },
        ],
      });
      // A document of November does not change what the run of October will write.
      await kit.contribute(company, "2026-11-02", "UZS", "100000000");
      expect((await kit.status(company)).next!.preview).toEqual(due.next!.preview);

      const { status } = await kit.run(company, END);
      const written = due.next!.preview.lines.map((line) => ({ ...line, amountMinor: null, usdMinor: null, targetUsdMinor: null }));
      expect(status.last).toMatchObject({ day: END, closedBy: "Админ", byItself: false, repeats: [], document: { id: monthEndDocumentId(company.id, END), docDate: END, valueDate: END, createdBy: "Админ", totalUsdMinor: "167", lines: written } });
      expect(Number.isNaN(Date.parse(status.last!.closedAt!))).toBe(false);
      expect(status).toMatchObject({ closedThrough: END, canRepeat: true, next: { day: "2026-11-30", due: false, canRun: false } });
    });
  });

  describe("the arithmetic", () => {
    it("is the one of the revaluation of a wallet at the confirmation of a trip and of a debt before a payment: a balance they brought to the rate of the day gets no line", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Same", OCTOBER);
      const [confirmed, plain] = [await kit.onRoad(company, "Подтверждён"), await kit.newDriver(company, "Просто")];
      const [paying, owing] = [await kit.newClient(company, "Платит"), await kit.newClient(company, "Должен")];
      await kit.contribute(company, "2026-10-10", "RUB", "2000000");
      for (const driver of [confirmed, plain]) await kit.hand(company, driver, "2026-10-10", "RUB", "1000000");
      for (const clientId of [paying, owing]) await kit.openDebt(company, clientId, { docDate: "2026-10-10", loadDate: "2026-10-05", currency: "UZS", amountMinor: "2500000000" });

      // On the last day itself: a trip is confirmed (its driver's wallet is revalued), and a client pays a part (his debt is revalued first).
      kit.at(END);
      await kit.ok(await kit.closeMine(confirmed.cookie));
      const { answer } = await kit.confirmed(company, confirmed.tripId);
      expect(answer.revaluationDocumentId).not.toBeNull();
      await kit.pay(company, paying, { docDate: END, receivedCurrency: "UZS", receivedAmountMinor: "1250000000" });
      expect(await kit.carried(company.id)).toMatchObject({ [`wallet:${confirmed.id}:RUB`]: ["1000000", "12500"], [`wallet:${plain.id}:RUB`]: ["1000000", "10000"], [`debt:${paying}:UZS`]: ["1250000000", "100000"], [`debt:${owing}:UZS`]: ["2500000000", "208333"] });

      await kit.run(company, END);
      // The month-end lines: the balances nobody had revalued, and the soums the payment brought into the desk at that day's rate get none.
      expect((await kit.revaluationLines(monthEndDocumentId(company.id, END))).map((line) => [line.account, line.currency, line.driver ?? line.client, line.usd])).toEqual([
        ["driver_wallet", "RUB", plain.id, "2500"],
        ["client_receivable", "UZS", owing, "-8333"],
        ["fx_difference", "USD", null, "5833"],
      ]);
      // Whoever revalued them, the two wallets and the two debts are carried at the same rate.
      expect(await kit.carried(company.id)).toMatchObject({ [`wallet:${confirmed.id}:RUB`]: ["1000000", "12500"], [`wallet:${plain.id}:RUB`]: ["1000000", "12500"], [`debt:${paying}:UZS`]: ["1250000000", "100000"], [`debt:${owing}:UZS`]: ["2500000000", "200000"] });
      await expectValuedAt(company.id, { UZS: "12500", RUB: "80" });
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("brings to nothing a balance of no amount that still carries cents, and needs no rate of the day for it", async () => {
      kit.at("2026-10-10");
      // No rate of the 31st at all.
      const company = await kit.newCompany("Emptied", [
        ["RUB", "2026-10-01", "100"],
        ["RUB", "2026-10-20", "80"],
      ]);
      const driver = await kit.newDriver(company, "Вернул");
      await kit.contribute(company, "2026-10-10", "RUB", "1000000");
      await kit.hand(company, driver, "2026-10-10", "RUB", "1000000");
      // He gives all of it back when the rouble is at 80: the wallet holds no roubles and is carried at -25.00.
      kit.at("2026-10-20");
      await kit.giveBack(company, driver.id, { docDate: "2026-10-20", currency: "RUB", amountMinor: "1000000" });
      await kit.cashMove(company, "withdrawals", { docDate: "2026-10-20", currency: "RUB", amountMinor: "1000000" });
      expect(await kit.carried(company.id)).toEqual({ "cash:RUB": ["0", "0"], [`wallet:${driver.id}:RUB`]: ["0", "-2500"] });

      app.bank.down();
      kit.at("2026-11-01");
      const documentId = monthEndDocumentId(company.id, END);
      expect((await kit.tick(company))[0]).toEqual({ status: "closed", day: END, documentId });
      expect(await kit.revaluationLines(documentId)).toEqual([
        { account: "driver_wallet", currency: "RUB", amount: "0", rate: "80.00000000", usd: "2500", driver: driver.id, client: null },
        { account: "fx_difference", currency: "USD", amount: "-2500", rate: "1.00000000", usd: "-2500", driver: null, client: null },
      ]);
      expect(await kit.carried(company.id)).toEqual({ "cash:RUB": ["0", "0"], [`wallet:${driver.id}:RUB`]: ["0", "0"] });
    });

    it("counts nothing twice when it comes after a revaluation of a later day: the balance is revalued once more on that day, from what it now is", async () => {
      const fleet = await october("Late", [...OCTOBER, ["UZS", "2026-11-03", "12800"], ["RUB", "2026-11-03", "90"]]);
      const { company, driver, clientId } = fleet;
      const trip = await kit.tripOnRoad(company, driver);
      // The server is down over the end of the month. On the 3rd of November, with October still open, a trip is
      // confirmed (the wallet is revalued at the rate of the 3rd) and the client pays a part (so is his debt).
      kit.at("2026-11-03");
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.confirmed(company, trip.id);
      await kit.pay(company, clientId, { docDate: "2026-11-03", receivedCurrency: "UZS", receivedAmountMinor: "500000000" });
      // 10 000.00 RUB at 90 is 111.11; 20 000 000.00 UZS at 12 800 is 1 562.50.
      expect(await kit.carried(company.id)).toMatchObject({ [`wallet:${driver.id}:RUB`]: ["1000000", "11111"], [`debt:${clientId}:UZS`]: ["2000000000", "156250"] });
      const earlier = await kit.revaluationRows(company.id);
      expect(earlier.map((row) => row.day)).toEqual(["2026-11-03", "2026-11-03"]);

      kit.at("2026-11-05");
      const documentId = monthEndDocumentId(company.id, END);
      expect((await kit.tick(company))[0]).toEqual({ status: "closed", day: END, documentId });
      // October gets the lines it would have had on time...
      expect(await kit.revaluationLines(documentId)).toEqual(lines(fleet));
      expect(await kit.carried(company.id, END)).toEqual(after(fleet));
      // ...and the wallet and the debt, which the 3rd had counted from the balance of before, are counted again on the 3rd.
      const rows = await kit.revaluationRows(company.id);
      expect(rows.map((row) => [row.day, row.valued])).toEqual([["2026-11-03", "2026-11-03"], ["2026-11-03", "2026-11-03"], [END, END], ["2026-11-03", "2026-11-03"]]);
      expect((await kit.revaluationLines(rows.at(-1)!.id)).map((line) => [line.account, line.currency, line.usd])).toEqual([
        ["driver_wallet", "RUB", "-2500"],
        ["client_receivable", "UZS", "8333"],
        ["fx_difference", "USD", "-5833"],
      ]);
      expect(await kit.carried(company.id)).toMatchObject({ [`wallet:${driver.id}:RUB`]: ["1000000", "11111"], [`debt:${clientId}:UZS`]: ["2000000000", "156250"] });
      expect(await kit.journalSum(company.id)).toBe("0");
      // The same turn again writes nothing.
      await kit.tick(company);
      expect(await kit.revaluationRows(company.id)).toHaveLength(4);
    });
  });

  describe("a closed month", () => {
    it("never opens again: a document of it corrected afterwards lands in the current month with the day it is valued on, and the figures of the closed month do not move", async () => {
      const fleet = await october("Closed");
      const { company, driver, clientId } = fleet;
      const food = await kit.categoryId(company, "Связь и офис");
      kit.at("2026-10-20");
      const expense = await kit.cashExpense(company, food, { docDate: "2026-10-12", currency: "UZS", amountMinor: "120000000" });
      const payment = await kit.pay(company, clientId, { docDate: "2026-10-15", receivedCurrency: "UZS", receivedAmountMinor: "600000000" });
      const advance = await kit.hand(company, driver, "2026-10-16", "RUB", "500000");
      kit.at("2026-11-01");
      await kit.tick(company);
      expect(await kit.closedThrough(company.id)).toBe(END);
      const closed = await kit.figures(company.id, "2026-01-01", END);
      const balances = await kit.carried(company.id, END);
      const documents = await kit.count("documents WHERE company_id = $1 AND doc_date <= $2", [company.id, END]);
      const linesBefore = await app.query("SELECT l.* FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND d.doc_date <= $2 ORDER BY l.id", [company.id, END]);

      // Corrections and cancellations of October, made on the 10th of November.
      kit.at("2026-11-10");
      await kit.ok(await putJson(app, `/api/cash/expenses/${expense.expenseId}`, { id: uuid(), docDate: "2026-10-12", categoryId: food, scope: "company", currency: "UZS", amountMinor: "240000000" }, company.owner));
      const corrected = { documentId: uuid(), clientId, incomeTypeId: await kit.incomeType(company), docDate: "2026-10-15", receivedCurrency: "UZS", receivedAmountMinor: "300000000" };
      await kit.ok(await putJson(app, `/api/payments/${payment.id}`, corrected, company.owner));
      await kit.ok(await kit.unconfirm(company.admin, advance.id));
      await kit.ok(await kit.cancelAdvance(company.owner, advance.id));

      // Everything of it is dated in November; what it is valued by is October.
      const later = await app.query<{ kind: string; day: string; valued: string }>(
        "SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued FROM documents WHERE company_id = $1 AND created_at >= $2 ORDER BY seq",
        [company.id, new Date("2026-11-10T07:00:00Z")],
      );
      expect(later.length).toBeGreaterThanOrEqual(6);
      for (const row of later) expect(row.day, JSON.stringify(row)).toBe("2026-11-10");
      expect(later.filter((row) => row.kind !== "revaluation").map((row) => row.valued).sort()).toEqual(expect.arrayContaining(["2026-10-12", "2026-10-15", "2026-10-16"]));
      // The corrected expense is valued at the rate of its own day: 2 400 000.00 UZS at 12 000 is 200.00.
      expect((await kit.fullLines((await kit.expenseRow(expense.expenseId))!.document_id)).map((line) => [line.account, line.rate, line.usd]).sort()).toEqual([
        ["cash", "12000.00000000", "-20000"],
        ["expense", "12000.00000000", "20000"],
      ]);

      // The closed month: the same documents, the same lines, the same figures, the same balances.
      expect(await kit.figures(company.id, "2026-01-01", END)).toEqual(closed);
      expect(await kit.carried(company.id, END)).toEqual(balances);
      expect(await kit.count("documents WHERE company_id = $1 AND doc_date <= $2", [company.id, END])).toBe(documents);
      expect(await app.query("SELECT l.* FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND d.doc_date <= $2 ORDER BY l.id", [company.id, END])).toEqual(linesBefore);
      expect(await kit.closedThrough(company.id)).toBe(END);
      expect(await kit.journalSum(company.id)).toBe("0");

      // What the corrections left carried at the rates of October is set right by the end of November.
      await kit.rate(company.id, "UZS", "2026-11-30", "12800");
      await kit.rate(company.id, "RUB", "2026-11-30", "90");
      kit.at("2026-12-01");
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: "2026-11-30" });
      await expectValuedAt(company.id, { UZS: "12800", RUB: "90" });
      expect(await kit.figures(company.id, "2026-01-01", END)).toEqual(closed);
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("the day the periods are closed through never goes back, and nothing is dated in a closed period, whoever asks the database", async () => {
      const { company } = await october("Forward");
      kit.at("2026-11-01");
      await kit.tick(company);
      const pool = new pg.Pool({ connectionString: app.databaseUrl });
      try {
        expect(await attempt(pool, (client) => client.query("UPDATE company_settings SET closed_through = '2026-09-30' WHERE company_id = $1", [company.id]))).toEqual({ code: CHECK, constraint: "company_settings_closed_forward" });
        expect(await attempt(pool, (client) => client.query("UPDATE company_settings SET closed_through = NULL WHERE company_id = $1", [company.id]))).toEqual({ code: CHECK, constraint: "company_settings_closed_forward" });
        expect((await attempt(pool, (client) => client.query("INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, $2, 'owner_contribution', $3)", [uuid(), company.id, END]))).code).not.toBe("accepted");
      } finally {
        await pool.end();
      }
      expect(await kit.closedThrough(company.id)).toBe(END);
    });

    it("a revaluation is not reversed: not by any route, and not in the database", async () => {
      const { company } = await october("Kept");
      kit.at("2026-11-01");
      await kit.tick(company);
      const documentId = monthEndDocumentId(company.id, END);
      for (const cookie of [company.admin, company.owner]) {
        await kit.refused(await postJson(app, `/api/cash/documents/${documentId}/cancel`, undefined, cookie), 404, "not_found");
      }
      const pool = new pg.Pool({ connectionString: app.databaseUrl });
      try {
        expect(await attempt(pool, (client) => insertReversal(client, company.id, documentId, uuid(), "2026-11-01"))).toEqual({ code: CHECK, constraint: "documents_reversal_target" });
      } finally {
        await pool.end();
      }
      expect(await app.query("SELECT hidden_at, replaced_by_document_id FROM documents WHERE id = $1", [documentId])).toEqual([{ hidden_at: null, replaced_by_document_id: null }]);
    });
  });

  describe("a wrong rate", () => {
    /** October closed at its rates on the 1st of November; today is the 5th. */
    const closedOctober = async (name: string): Promise<Fleet> => {
      const fleet = await october(name, [...OCTOBER, ["UZS", "2026-11-30", "12800"], ["RUB", "2026-11-30", "90"]]);
      kit.at("2026-11-01");
      await kit.tick(fleet.company);
      kit.at("2026-11-05");
      return fleet;
    };

    it("is corrected by revaluing the closed day again while the next month is running: a document of today valued on that day brings every balance to the corrected rate, once", async () => {
      const fleet = await closedOctober("Repeat");
      const { company, driver, clientId } = fleet;
      const closed = await kit.figures(company.id, "2026-01-01", END);
      expect(await kit.status(company)).toMatchObject({ canRepeat: true, last: { day: END, byItself: true, closedBy: null, repeats: [] } });

      // The rates are as they were: there is nothing to repeat, and nothing is written.
      expect(await kit.ok<{ documentId: string | null }>(await kit.postRepeat(company.admin, END))).toMatchObject({ documentId: null });
      expect(await kit.revaluationRows(company.id)).toHaveLength(1);

      // The soum of the 31st was 12 000, not 12 500. The admin corrects the rate and revalues the day again.
      await kit.ok(await putJson(app, "/api/rates", { currency: "UZS", day: END, unitsPerUsd: "12000" }, company.admin));
      const id = uuid();
      const answer = await kit.ok<{ documentId: string; status: Awaited<ReturnType<typeof kit.status>> }>(await kit.postRepeat(company.admin, END, id), 201);
      expect(answer.documentId).toBe(id);
      expect((await kit.revaluationRows(company.id)).at(-1)).toEqual({ id, day: "2026-11-05", valued: END, by: company.adminUserId });
      // 12 000 000.00 UZS back to 1 000.00 (40.00 more), 25 000 000.00 UZS back to 2 083.33 (83.33 more); the roubles were right.
      expect(await kit.revaluationLines(id)).toEqual([
        { account: "cash", currency: "UZS", amount: "0", rate: "12000.00000000", usd: "4000", driver: null, client: null },
        { account: "client_receivable", currency: "UZS", amount: "0", rate: "12000.00000000", usd: "8333", driver: null, client: clientId },
        { account: "fx_difference", currency: "USD", amount: "-12333", rate: "1.00000000", usd: "-12333", driver: null, client: null },
      ]);
      expect(await kit.carried(company.id)).toEqual({ ...after(fleet), "cash:UZS": ["1200000000", "100000"], [`debt:${clientId}:UZS`]: ["2500000000", "208333"] });
      expect(answer.status.last!.repeats).toMatchObject([{ id, docDate: "2026-11-05", valueDate: END, createdBy: "Админ", totalUsdMinor: "12333" }]);

      // The closed month did not move: the correction is a document of November.
      expect(await kit.figures(company.id, "2026-01-01", END)).toEqual(closed);
      expect(await kit.closedThrough(company.id)).toBe(END);

      // The same request again (its answer was lost): what it wrote. Another one: nothing more differs.
      expect(await kit.ok<{ documentId: string }>(await kit.postRepeat(company.admin, END, id))).toMatchObject({ documentId: id });
      expect(await kit.ok<{ documentId: string | null }>(await kit.postRepeat(company.admin, END))).toMatchObject({ documentId: null });
      expect(await kit.revaluationRows(company.id)).toHaveLength(2);

      // Corrected once more, to 12 250: the second repeat counts from what the first left.
      await kit.ok(await putJson(app, "/api/rates", { currency: "UZS", day: END, unitsPerUsd: "12250" }, company.admin));
      const second = uuid();
      await kit.ok(await kit.postRepeat(company.admin, END, second), 201);
      expect((await kit.revaluationLines(second)).map((line) => [line.account, line.usd])).toEqual([
        ["cash", "-2041"],
        ["client_receivable", "-4251"],
        ["fx_difference", "6292"],
      ]);
      expect(await kit.carried(company.id)).toMatchObject({ "cash:UZS": ["1200000000", "97959"], [`debt:${clientId}:UZS`]: ["2500000000", "204082"], [`wallet:${driver.id}:RUB`]: ["1000000", "12500"] });

      // The end of November counts from the whole balance, whatever the repeats did.
      kit.at("2026-12-01");
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: "2026-11-30" });
      await expectValuedAt(company.id, { UZS: "12800", RUB: "90" });
      expect(await kit.figures(company.id, "2026-01-01", END)).toEqual(closed);
      expect(await kit.journalSum(company.id)).toBe("0");
    });

    it("leaves alone a balance an ordinary revaluation has counted since: that one took the whole balance", async () => {
      const fleet = await october("Repeat late", [...OCTOBER, ["UZS", "2026-11-03", "12800"], ["RUB", "2026-11-03", "90"]]);
      const { company, driver } = fleet;
      const trip = await kit.tripOnRoad(company, driver);
      kit.at("2026-11-01");
      await kit.tick(company);
      // The 3rd of November: the trip is confirmed, the wallet is revalued at 90.
      kit.at("2026-11-03");
      await kit.ok(await kit.closeMine(driver.cookie));
      await kit.confirmed(company, trip.id);
      expect((await kit.carried(company.id))[`wallet:${driver.id}:RUB`]).toEqual(["1000000", "11111"]);

      // The rouble of the 31st is corrected from 80 to 100: the desk is revalued again, the wallet is not.
      kit.at("2026-11-05");
      await kit.ok(await putJson(app, "/api/rates", { currency: "RUB", day: END, unitsPerUsd: "100" }, company.admin));
      const id = uuid();
      await kit.ok(await kit.postRepeat(company.admin, END, id), 201);
      expect((await kit.revaluationLines(id)).map((line) => [line.account, line.currency, line.usd])).toEqual([
        ["cash", "RUB", "-10000"],
        ["fx_difference", "USD", "10000"],
      ]);
      expect(await kit.carried(company.id)).toMatchObject({ "cash:RUB": ["4000000", "40000"], [`wallet:${driver.id}:RUB`]: ["1000000", "11111"] });
    });

    it("is refused for another day than the last closed one, on the closed day itself, once the next month has ended, and with an id that is some other document's", async () => {
      const fleet = await october("Repeat refused", [...OCTOBER, ["UZS", "2026-11-30", "12800"], ["RUB", "2026-11-30", "90"]]);
      const { company } = fleet;
      // Nothing is closed yet.
      kit.at(END);
      await kit.refused(await kit.postRepeat(company.admin, END), 409, "stale");
      await kit.run(company, END);
      // Closed today: nothing can be dated today any more, so the correction waits for tomorrow.
      await kit.ok(await putJson(app, "/api/rates", { currency: "UZS", day: END, unitsPerUsd: "12000" }, company.admin));
      await kit.refused(await kit.postRepeat(company.admin, END), 409, "period_closed");
      expect((await kit.status(company)).canRepeat).toBe(false);

      kit.at("2026-11-05");
      await kit.refused(await kit.postRepeat(company.admin, "2026-11-30"), 409, "stale");
      await kit.refused(await kit.postRepeat(company.admin, "2026-09-30"), 409, "already_closed");
      await kit.refused(await kit.postRepeat(company.admin, "2026-10-32"), 400, "bad_request");
      await kit.refused(await postJson(app, "/api/month-end/repeat", { id: "nope", day: END }, company.admin), 400, "bad_request");
      // The id of the revaluation of the month itself, and of a document of another kind.
      await kit.refused(await kit.postRepeat(company.admin, END, monthEndDocumentId(company.id, END)), 409, "id_conflict");
      const contribution = await kit.contribute(company, "2026-11-05", "USD", "100");
      await kit.refused(await kit.postRepeat(company.admin, END, contribution.id), 409, "id_conflict");
      expect(await kit.revaluationRows(company.id)).toHaveLength(1);

      // November has ended: its own closing is what corrects now.
      kit.at("2026-12-01");
      expect((await kit.status(company)).canRepeat).toBe(false);
      await kit.refused(await kit.postRepeat(company.admin, END), 409, "month_due");
      expect(await kit.revaluationRows(company.id)).toHaveLength(1);
      expect((await kit.run(company, "2026-11-30")).outcome).toMatchObject({ status: "closed", day: "2026-11-30" });
      await expectValuedAt(company.id, { UZS: "12800", RUB: "90" });
      await kit.refused(await kit.postRepeat(company.admin, END), 409, "already_closed");
    });
  });

  describe("who is let in", () => {
    it("only the admin sees the closing and runs it; the owner sees which month is closed; nobody of another company sees or changes anything", async () => {
      const fleet = await october("Rights");
      const { company, driver } = fleet;
      const other = await october("Rights other");
      kit.at("2026-11-02");
      const everything = async () => ({ closed: await kit.closedThrough(company.id), revaluations: await kit.revaluationRows(company.id), carried: await kit.carried(company.id), rates: await kit.count("rates WHERE company_id = $1", [company.id]) });
      const untouched = await everything();

      for (const [who, cookie, status] of [["nobody", undefined, 401], ["a driver", driver.cookie, 403], ["the office", company.office, 403], ["the owner", company.owner, 403]] as const) {
        const error = status === 401 ? "unauthorized" : "forbidden";
        expect((await get(app, "/api/month-end", cookie)).status, who).toBe(status);
        await kit.refused(await get(app, "/api/month-end", cookie), status, error);
        await kit.refused(await kit.postRun(cookie, END), status, error);
        await kit.refused(await kit.postRepeat(cookie, END), status, error);
      }
      for (const [cookie, status] of [[undefined, 401], [driver.cookie, 403], [company.office, 403]] as const) expect((await get(app, "/api/period", cookie)).status).toBe(status);
      // (The server of a test does not close months by itself: no day is named for the month that is next.)
      for (const cookie of [company.owner, company.admin]) expect(await kit.period(cookie)).toEqual({ today: "2026-11-02", closedThrough: null, next: { day: END, due: true, autoCloseOn: null } });
      expect(await everything()).toEqual(untouched);

      // The admin of another company closes his own month: ours stays as it was, and he is shown nothing of ours.
      const theirs = await kit.run(other.company, END);
      expect(theirs.outcome).toEqual({ status: "closed", day: END, documentId: monthEndDocumentId(other.company.id, END) });
      expect(JSON.stringify(theirs.status)).not.toContain(`Клиент Rights"`);
      expect(theirs.status.last!.document!.lines.map((line) => line.driver?.id ?? line.client?.id ?? null)).toEqual([null, null, other.driver.id, other.clientId]);
      expect(await everything()).toEqual(untouched);
      expect(await kit.period(other.company.owner)).toEqual({ today: "2026-11-02", closedThrough: END, next: { day: "2026-11-30", due: false, autoCloseOn: null } });
      expect(await kit.period(company.owner)).toEqual({ today: "2026-11-02", closedThrough: null, next: { day: END, due: true, autoCloseOn: null } });
      // His repeat is of his own closed day, never of ours.
      kit.at("2026-11-03");
      await kit.ok(await putJson(app, "/api/rates", { currency: "UZS", day: END, unitsPerUsd: "12000" }, other.company.admin));
      await kit.ok(await kit.postRepeat(other.company.admin, END), 201);
      expect(await everything()).toEqual(untouched);
      expect((await kit.status(company)).last).toBeNull();
    });

    it("a request from another site changes nothing", async () => {
      const { company } = await october("Origin");
      kit.at("2026-11-02");
      const foreign = { origin: "https://evil.example" };
      await kit.refused(await postJson(app, "/api/month-end/run", { day: END }, company.admin, foreign), 403, "forbidden");
      await kit.refused(await postJson(app, "/api/month-end/repeat", { id: uuid(), day: END }, company.admin, foreign), 403, "forbidden");
      expect(await kit.closedThrough(company.id)).toBeNull();
      await kit.ok(await postJson(app, "/api/month-end/run", { day: END }, company.admin, { origin: app.baseUrl }));
      expect(await kit.closedThrough(company.id)).toBe(END);
    });
  });

  describe("the mirrors and the notifications", () => {
    for (const language of ["ru", "uz"] as const) {
      it(`the closing of a month is one message in the group and one row in the sheet, however many balances it revalued, in ${language}`, async () => {
        const fleet = await october(`Mirror ${language}`);
        const { company } = fleet;
        // More balances: nine more wallets and nine more debts.
        for (let n = 0; n < 9; n++) {
          await kit.hand(company, await kit.newDriver(company, `Ещё ${language} ${n}`), "2026-10-10", "RUB", "100000");
          await kit.openDebt(company, await kit.newClient(company, `Ещё клиент ${language} ${n}`), { docDate: "2026-10-10", loadDate: "2026-10-05", currency: "UZS", amountMinor: "250000000" });
        }
        await kit.ok(await patchJson(app, "/api/company-settings", { lang: language }, company.admin));
        const chatId = await kit.bind(company);
        const sheetId = await kit.nameSheet(company);
        await kit.settle(company.id);
        const messages = kit.groupSent(chatId).length;

        kit.at("2026-11-01");
        const documentId = monthEndDocumentId(company.id, END);
        expect((await kit.tick(company))[0]).toEqual({ status: "closed", day: END, documentId });
        expect((await kit.revaluationLines(documentId)).length).toBe(23);
        const queued = (await kit.outbox(company.id)).filter((row) => row.status === "pending");
        expect(queued.map((row) => [row.channel, row.event, row.document_id]).sort()).toEqual([
          ["sheets", "created", documentId],
          ["telegram", "created", documentId],
        ]);
        await app.outbox.tick();
        const said = kit.groupSent(chatId).slice(messages);
        expect(said).toHaveLength(1);
        // The desk: 31 000.00 RUB gain 77.50, the soums lose 40.00. The wallets: 25.00 and nine times 2.50. The debts: -83.33 and nine times -8.33.
        expect(said[0]!.text!.split("\n")).toEqual(
          language === "ru"
            ? ["Месяц закрыт: переоценка остатков", "На дату: 31.10.2026", "Касса: +37.50 USD", "Кошельки водителей: +47.50 USD", "Долги клиентов: -158.30 USD", "Курсовая разница: -73.30 USD"]
            : ["Oy yopildi: qoldiqlar qayta baholandi", "Sana holatiga: 31.10.2026", "Kassa: +37.50 USD", "Haydovchilar hamyonlari: +47.50 USD", "Mijozlar qarzlari: -158.30 USD", "Kurs farqi: -73.30 USD"],
        );
        if (language === "uz") expect(said[0]!.text).not.toMatch(/[А-Яа-яЁё]/);
        expect(app.google.rows(sheetId)!.filter((cells) => cells.at(-1) === documentId)).toHaveLength(1);
        // The sheet got that row and the row of its titles, and nothing per balance.
        expect(app.google.rows(sheetId)!.length).toBe(2);

        // The repeat of the admin is one message too, and says what it is.
        kit.at("2026-11-05");
        await kit.ok(await putJson(app, "/api/rates", { currency: "RUB", day: END, unitsPerUsd: "100" }, company.admin));
        await kit.ok(await kit.postRepeat(company.admin, END), 201);
        await app.outbox.tick();
        const again = kit.groupSent(chatId).slice(messages + 1);
        expect(again).toHaveLength(1);
        expect(again[0]!.text!.split("\n")).toEqual(
          language === "ru"
            ? ["Повторная переоценка закрытого месяца", "На дату: 31.10.2026", "Касса: -77.50 USD", "Кошельки водителей: -47.50 USD", "Курсовая разница: -125.00 USD", "Внёс: Админ"]
            : ["Yopilgan oyni takroriy qayta baholash", "Sana holatiga: 31.10.2026", "Kassa: -77.50 USD", "Haydovchilar hamyonlari: -47.50 USD", "Kurs farqi: -125.00 USD", "Kiritdi: Админ"],
        );
      });
    }

    it("a revaluation never tells the owners of an overdrawn wallet, however far it takes the wallet below nothing", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Quiet", OCTOBER);
      const driver = await kit.newDriver(company, "В минусе");
      // He spends 5 000.00 roubles he was never handed: the owners are told, once, by the expense.
      await kit.spend(driver, await kit.categoryId(company, "Другое"), { docDate: "2026-10-10", currency: "RUB", amountMinor: "500000" });
      const told = await kit.notifications(company.id);
      expect(told.map((row) => row.kind)).toEqual(["wallet_overdrawn"]);

      // At the end of the month the rouble is dearer: the wallet is worth -62.50 and not -50.00.
      kit.at("2026-11-01");
      const documentId = monthEndDocumentId(company.id, END);
      expect((await kit.tick(company))[0]).toEqual({ status: "closed", day: END, documentId });
      expect((await kit.revaluationLines(documentId))[0]).toMatchObject({ account: "driver_wallet", usd: "-1250", driver: driver.id });
      expect(await kit.notifications(company.id)).toEqual(told);
      // Nor does the repeat of the admin.
      kit.at("2026-11-02");
      await kit.ok(await putJson(app, "/api/rates", { currency: "RUB", day: END, unitsPerUsd: "50" }, company.admin));
      await kit.ok(await kit.postRepeat(company.admin, END), 201);
      expect((await kit.carried(company.id))[`wallet:${driver.id}:RUB`]).toEqual(["-500000", "-10000"]);
      expect(await kit.notifications(company.id)).toEqual(told);
    });
  });
});
