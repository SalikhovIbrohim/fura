import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { monthEndDocumentId } from "../src/month-end.js";
import { get, patchJson, postJson, putJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { firstMomentAfter, monthEndKit, type Company, type Driver } from "./helpers/month-end.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * What the review of issues 17 and 19 tried in order to close a month that should not be closed, to keep one from
 * closing, to move a closed one, or to leave the people of a company stuck: the attempts that are not in the tests
 * of the builder (month-end.test.ts, opening.test.ts), kept so that they are tried again on every change. The
 * arithmetic has a file of its own (month-end-model.test.ts).
 */
describe("the closing of the month and the opening balances, attacked", () => {
  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;

  beforeAll(async () => {
    app = await startTestApp();
    kit = monthEndKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  const END = "2026-10-31";
  const RATES: ReadonlyArray<readonly [string, string, string]> = [
    ["UZS", "2026-10-01", "12000"],
    ["RUB", "2026-10-01", "100"],
    ["UZS", END, "12500"],
    ["RUB", END, "80"],
    ["UZS", "2026-11-30", "12800"],
    ["RUB", "2026-11-30", "90"],
  ];
  const documentsOf = async (companyId: number): Promise<number> => (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM documents WHERE company_id = $1", [companyId]))[0]!.n;
  /** A request that is taken or refused with a machine code, never a fault of the server; answers the status and the code. */
  const answered = async (response: Response): Promise<string> => {
    const text = await response.text();
    expect(response.status, text).toBeLessThan(500);
    if (response.status < 300) return String(response.status);
    expect(JSON.parse(text)).toEqual({ error: expect.stringMatching(/^[a-z_]+$/) });
    return `${response.status} ${JSON.parse(text).error}`;
  };

  describe("which month is next", () => {
    it("an opening balance typed with a wrong year and then cancelled or corrected does not make a month of ten years ago the next one: the timer goes on closing the months of the company", async () => {
      // The books begin on the 10th of December. The admin types 2016 for 2026, twice, sees it and takes both back:
      // one by a cancellation, one by a correction of the day.
      kit.at("2026-12-12");
      const company = await kit.newCompany("Typo", [
        ["UZS", "2016-10-01", "3000"],
        ["UZS", "2026-12-10", "12000"],
        ["UZS", "2026-12-31", "12500"],
        ["UZS", "2027-01-31", "12600"],
      ]);
      const driver = await kit.newDriver(company, "Опечатка");
      const wrong = await kit.openCash(company, "2016-10-10", "UZS", "1200000000");
      const wallet = await kit.openWallet(company, driver.id, { docDate: "2016-10-10", currency: "UZS", amountMinor: "120000000" });
      // Until he does, the month that is next is October 2016, and it has no rate of its last day either.
      expect((await kit.status(company)).next).toMatchObject({ day: "2016-10-31", due: true, waitsFor: "no_rate" });
      await kit.ok(await kit.cancelCash(company.admin, wrong.id));
      await kit.ok(await kit.putWallet(company.admin, wallet.id, { documentId: uuid(), docDate: "2026-12-10", driverId: driver.id, currency: "UZS", amountMinor: "120000000" }));
      await kit.openCash(company, "2026-12-10", "UZS", "1200000000");

      // What stands begins in December 2026: that is the month that is next, and it is still running.
      expect((await kit.status(company)).next).toMatchObject({ day: "2026-12-31", due: false, waitsFor: null });
      expect(await kit.tick(company)).toEqual([{ status: "not_due", day: "2026-12-31" }]);
      // It closes by itself when it ends, and January after it: nobody has to close 122 months by hand first.
      app.setNow(firstMomentAfter("2026-12-31"));
      expect(await kit.tick(company)).toMatchObject([
        { status: "closed", day: "2026-12-31" },
        { status: "not_due", day: "2027-01-31" },
      ]);
      expect(await kit.closedThrough(company.id)).toBe("2026-12-31");
      const carried = await kit.carried(company.id, "2026-12-31");
      expect(carried["cash:UZS"]).toEqual(["1200000000", "96000"]);
      expect(carried[`wallet:${driver.id}:UZS`]).toEqual(["120000000", "9600"]);
      // The documents of 2016 are still in the journal, cancelled, and weigh nothing on any day.
      expect(await app.query("SELECT sum(l.usd_minor)::text AS usd, sum(l.amount_minor)::text AS amount FROM entry_lines l JOIN documents d ON d.id = l.document_id WHERE l.company_id = $1 AND d.doc_date < '2026-01-01'", [company.id])).toEqual([{ usd: "0", amount: "0" }]);
    });

    it("a company whose every document was cancelled has nothing to close, and no month is closed for it", async () => {
      kit.at("2026-12-12");
      const company = await kit.newCompany("Nothing stands", RATES);
      const wrong = await kit.openCash(company, "2026-10-10", "UZS", "1200000000");
      await kit.ok(await kit.cancelCash(company.admin, wrong.id));
      expect((await kit.status(company)).next).toBeNull();
      expect(await kit.tick(company)).toEqual([{ status: "not_due", day: null }]);
      await kit.refused(await kit.postRun(company.admin, END), 409, "stale");
      expect(await kit.closedThrough(company.id)).toBeNull();
    });

    it("a month that had ended before the server learned to close months waits for the admin, whatever was written in it and whenever; the months after that moment close by themselves", async () => {
      // The company has kept its books since October, on a server that could not close a month. The update comes on the 2nd of December.
      kit.at("2026-10-10");
      const company = await kit.newCompany("Before the update", [...RATES, ["UZS", "2026-12-31", "12900"], ["RUB", "2026-12-31", "91"]]);
      await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
      await app.query("UPDATE company_settings SET auto_close_since = '2026-12-02T05:00:00Z' WHERE company_id = $1", [company.id]);
      app.setNow(new Date("2026-12-02T05:00:20Z"));
      expect(await kit.tick(company)).toEqual([{ status: "waits_for_admin", day: END }]);
      expect(await kit.closedThrough(company.id)).toBeNull();
      expect((await kit.status(company)).next).toMatchObject({ day: END, due: true, canRun: true, waitsFor: "admin" });
      // The balances that came with the update are still entered on the launch day.
      const driver = await kit.newDriver(company, "До обновления");
      await kit.openWallet(company, driver.id, { docDate: "2026-10-10", currency: "RUB", amountMinor: "1000000" });
      expect((await kit.run(company, END)).outcome).toMatchObject({ status: "closed", day: END });
      // November had ended before the update too.
      expect(await kit.tick(company)).toEqual([{ status: "waits_for_admin", day: "2026-11-30" }]);
      expect((await kit.run(company, "2026-11-30")).outcome).toMatchObject({ status: "closed", day: "2026-11-30" });
      // December ends after it.
      app.setNow(firstMomentAfter("2026-12-31"));
      expect(await kit.tick(company)).toMatchObject([{ status: "closed", day: "2026-12-31" }, { status: "not_due" }]);

      // A month that ended on the very day of the update, before its hour, had ended: with the update at one in the
      // morning of the 1st of December (Tashkent), November waits; with it in the evening of the 30th, it does not.
      for (const [name, since, outcome] of [
        ["In the night after", "2026-11-30T20:00:00Z", "waits_for_admin"],
        ["In the evening before", "2026-11-30T18:00:00Z", "closed"],
      ] as const) {
        kit.at("2026-11-10");
        const other = await kit.newCompany(name, RATES);
        await kit.contribute(other, "2026-11-10", "UZS", "1200000000");
        await app.query("UPDATE company_settings SET auto_close_since = $2 WHERE company_id = $1", [other.id, since]);
        app.setNow(new Date("2026-11-30T20:00:20Z"));
        expect((await kit.tick(other))[0]).toMatchObject({ status: outcome, day: "2026-11-30" });
      }
    });

    it("no route moves the day the periods are closed through or the moment the closing began: the settings take neither", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Settings", RATES);
      await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
      for (const body of [{ closedThrough: END }, { closed_through: END }, { lang: "ru", closedThrough: "2099-12-31" }, { autoCloseSince: null }, { auto_close_since: null }]) {
        const response = await patchJson(app, "/api/company-settings", body, company.admin);
        await answered(response);
      }
      expect(await kit.closedThrough(company.id)).toBeNull();
      expect(JSON.stringify((await kit.ok<{ settings: object }>(await get(app, "/api/company-settings", company.admin))).settings)).not.toMatch(/closed|autoClose/i);
      // The only routes that say "month-end" are the three of the admin's screen, and one of them writes the closing.
      expect(app.routes.filter((route) => /month-end|period/.test(route.url) && route.method !== "HEAD").map((route) => `${route.method} ${route.url}`).sort()).toEqual(["GET /api/month-end", "GET /api/period", "POST /api/month-end/repeat", "POST /api/month-end/run"]);
    });
  });

  describe("the last day of the month, closed by hand at noon", () => {
    it("every form that would date a document that day is refused with a code the app has words for, nothing breaks, and the next morning everything goes on", async () => {
      kit.at("2026-10-29");
      const company = await kit.newCompany("Last day", [...RATES, ["UZS", "2026-11-01", "12500"], ["RUB", "2026-11-01", "80"]]);
      const category = await kit.newCategory(company, { allowDriver: true, allowOwner: true, scopeTrip: true, proof: "none" });
      const clientId = await kit.newClient(company, "Клиент последнего дня");
      const incomeTypeId = await kit.incomeType(company);
      const cities = (await app.query<{ id: string }>("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент П', 'Toshkent P'), ($1, 'Москва П', 'Moskva P') RETURNING id", [company.id])).map((row) => Number(row.id));
      await kit.contribute(company, "2026-10-29", "UZS", "12000000000");
      await kit.contribute(company, "2026-10-29", "USD", "1000000");
      // One driver whose trip is confirmed already (a salary to pay out), one on the road with money, one with an advance not yet confirmed.
      const paid = await kit.onRoad(company, "С зарплатой");
      await kit.ok(await kit.closeFor(company.owner, paid.tripId));
      await kit.ok(await kit.confirmTripAs(company.owner, paid.tripId));
      const driver = await kit.onRoad(company, "В рейсе");
      const taken = await kit.issued(company, driver, { docDate: "2026-10-29", currency: "UZS", amountMinor: "600000000" });
      const waiting = await kit.issue(company, driver.id, { docDate: "2026-10-29", currency: "UZS", amountMinor: "120000000" });
      const expense = await kit.spend(driver, category, { docDate: "2026-10-29", currency: "UZS", amountMinor: "1200000" });
      const contribution = uuid();
      await kit.ok(await postJson(app, "/api/cash/contributions", { id: contribution, docDate: "2026-10-29", currency: "USD", amountMinor: "5000" }, company.owner), 201);

      kit.at(END);
      // In the morning of the last day everything is as on any day.
      await kit.ok(await kit.postExpense(driver.cookie, kit.expenseBody(category, { docDate: END, currency: "UZS", amountMinor: "600000" })), 201);
      expect((await kit.run(company, END)).outcome).toMatchObject({ status: "closed", day: END });
      const documents = await documentsOf(company.id);

      const loadBody = () => ({ id: uuid(), documentId: uuid(), clientId, fromCityId: cities[0], toCityId: cities[1], loadDate: END, currency: "UZS", amountMinor: "2500000000" });
      const paymentBody = (day: string) => ({ id: uuid(), documentId: uuid(), clientId, incomeTypeId, docDate: day, receivedCurrency: "USD", receivedAmountMinor: "10000" });
      /** Every form of the app, dated `day`: [what, the request]. */
      const forms = (day: string): Array<[string, () => Promise<Response>]> => [
        ["contribution", () => postJson(app, "/api/cash/contributions", { id: uuid(), docDate: day, currency: "USD", amountMinor: "100" }, company.owner)],
        ["withdrawal", () => postJson(app, "/api/cash/withdrawals", { id: uuid(), docDate: day, currency: "USD", amountMinor: "100" }, company.owner)],
        ["opening cash", () => postJson(app, "/api/cash/opening", { id: uuid(), docDate: day, currency: "RUB", amountMinor: "100000" }, company.admin)],
        ["opening wallet", () => kit.postWallet(company.admin, kit.walletBody(paid.id, { docDate: day, currency: "RUB", amountMinor: "100000" }))],
        ["opening debt", () => kit.postDebt(company.admin, kit.debtBody(clientId, { docDate: day, loadDate: "2026-10-01", currency: "RUB", amountMinor: "100000" }))],
        ["cash expense", () => postJson(app, "/api/cash/expenses", { id: uuid(), expenseId: uuid(), docDate: day, categoryId: category, scope: "trip", tripId: driver.tripId, currency: "USD", amountMinor: "2000" }, company.owner)],
        ["advance", () => kit.postAdvance(company.owner, kit.advanceBody(driver.id, { docDate: day, currency: "USD", amountMinor: "1000" }))],
        ["return", () => kit.postReturn(company.owner, driver.id, kit.returnBody({ docDate: day, currency: "UZS", amountMinor: "100000" }))],
        ["driver expense", () => kit.postExpense(driver.cookie, kit.expenseBody(category, { docDate: day, currency: "UZS", amountMinor: "100000" }))],
        ["exchange", () => kit.postExchange(driver.cookie, kit.exchangeBody({ docDate: day, fromCurrency: "UZS", fromAmountMinor: "12500000", toCurrency: "RUB", toAmountMinor: "80000" }))],
        ["load", () => postJson(app, `/api/trips/${driver.tripId}/loads`, { ...loadBody(), loadDate: day }, company.owner)],
        ["payment", () => postJson(app, "/api/payments", paymentBody(day), company.owner)],
        ["salary payout", () => kit.postPayout(company.owner, paid.id, kit.payBody({ docDate: day, currency: "USD", amountMinor: "1000" }))],
      ];
      for (const [what, send] of forms(END)) expect(await answered(await send()), what).toBe("409 period_closed");
      // What has no day of its own and is dated today: the same answer.
      expect(await answered(await kit.confirm(driver.cookie, waiting.id)), "the driver confirms an advance").toBe("409 period_closed");
      expect(await answered(await kit.cancelAdvance(company.admin, waiting.id)), "an advance of the closed month is taken back").toBe("409 period_closed");
      expect(await answered(await kit.unconfirm(company.admin, taken.id)), "a confirmation is taken back").toBe("409 period_closed");
      expect(await answered(await postJson(app, `/api/cash/documents/${contribution}/cancel`, undefined, company.owner)), "a document of the closed month is cancelled").toBe("409 period_closed");
      expect(await answered(await putJson(app, `/api/cash/expenses/${expense.id}`, { id: uuid(), docDate: "2026-10-29", categoryId: category, scope: "trip", tripId: driver.tripId, currency: "UZS", amountMinor: "1300000" }, company.admin)), "an expense of the closed month is corrected").toBe("409 period_closed");
      // The driver ends his trip (no document), but the owner cannot confirm it before tomorrow (a salary dated today).
      await kit.ok(await kit.closeMine(driver.cookie));
      expect(await answered(await kit.confirmTripAs(company.owner, driver.tripId)), "the trip is confirmed").toBe("409 period_closed");
      expect(await documentsOf(company.id)).toBe(documents);
      // The driver is told from which day he may date a form, and it is tomorrow.
      expect((await kit.ok<{ earliestDate: string }>(await get(app, "/api/me/expense-options", driver.cookie))).earliestDate).toBe("2026-11-01");
      expect((await kit.period(company.owner)).closedThrough).toBe(END);

      // The first morning of the next month: every one of them goes through, and what waited is done.
      kit.at("2026-11-01");
      expect(await answered(await kit.confirmTripAs(company.owner, driver.tripId)), "the trip is confirmed the next morning").toBe("200");
      const again = await kit.tripOnRoad(company, driver);
      driver.tripId = again.id;
      for (const [what, send] of forms("2026-11-01")) expect(await answered(await send()), `${what}, the next morning`).toMatch(/^20[01]$/);
      expect(await answered(await kit.confirm(driver.cookie, waiting.id))).toBe("201");
      expect(await answered(await kit.unconfirm(company.admin, taken.id))).toBe("200");
      expect(await answered(await postJson(app, `/api/cash/documents/${contribution}/cancel`, undefined, company.owner))).toBe("200");
      // And the closed day says what it said: the cancellations of this morning are dated this morning.
      expect(await app.query("SELECT count(*)::int AS n FROM documents WHERE company_id = $1 AND doc_date <= $2 AND created_at > $3", [company.id, END, new Date(`${END}T12:00:00Z`)])).toEqual([{ n: 0 }]);
    });

    it("forms that race the closing are each either in the month, counted at the rate of its last day, or refused: never half, never a fault", async () => {
      for (let round = 0; round < 4; round++) {
        kit.at("2026-10-10");
        const company = await kit.newCompany(`Race ${round}`, RATES);
        const category = await kit.newCategory(company, { allowDriver: true, allowOwner: true, scopeTrip: true, proof: "none" });
        const clientId = await kit.newClient(company, `Клиент гонки ${round}`);
        const incomeTypeId = await kit.incomeType(company);
        await kit.contribute(company, "2026-10-10", "UZS", "12000000000");
        const driver = await kit.onRoad(company, `Гонщик ${round}`);
        await kit.issued(company, driver, { docDate: "2026-10-10", currency: "UZS", amountMinor: "600000000" });
        await kit.openDebt(company, clientId, { docDate: "2026-10-10", loadDate: "2026-10-05", currency: "UZS", amountMinor: "2500000000" });

        kit.at(END);
        const later = <Result>(ms: number, work: () => Promise<Result>): Promise<Result> => new Promise((resolve, reject) => setTimeout(() => work().then(resolve, reject), ms));
        const sent: Array<Promise<string>> = [];
        for (let n = 0; n < 12; n++) {
          const delay = n * 12;
          sent.push(later(delay, async () => answered(await kit.postExpense(driver.cookie, kit.expenseBody(category, { docDate: END, currency: "UZS", amountMinor: String(100000 + n) })))));
          sent.push(later(delay + 3, async () => answered(await postJson(app, "/api/payments", { id: uuid(), documentId: uuid(), clientId, incomeTypeId, docDate: END, receivedCurrency: "UZS", receivedAmountMinor: String(1000000 + n) }, company.owner))));
          sent.push(later(delay + 6, async () => answered(await postJson(app, "/api/cash/withdrawals", { id: uuid(), docDate: END, currency: "UZS", amountMinor: String(2000000 + n) }, company.owner))));
        }
        const runs = [later(40 + round * 15, () => kit.postRun(company.admin, END)), later(41 + round * 15, () => kit.postRun(company.admin, END))];
        const answers = await Promise.all(sent);
        for (const run of await Promise.all(runs)) expect(await answered(run)).toBe("200");
        for (const answer of answers) expect(["201", "409 period_closed"]).toContain(answer);

        expect(await kit.closedThrough(company.id)).toBe(END);
        // Whatever got in is in the month and counted: every balance through the day is carried at the rate of the day.
        const cents = (amount: bigint, rate: bigint): bigint => {
          const [top, bottom] = [(amount < 0n ? -amount : amount) * 100n, 100n * rate];
          const rounded = (2n * top + bottom) / (2n * bottom);
          return amount < 0n ? -rounded : rounded;
        };
        for (const [key, [amount, usd]] of Object.entries(await kit.carried(company.id, END))) expect(usd, `${key} of round ${round}`).toBe(cents(BigInt(amount), key.endsWith("UZS") ? 12500n : 80n).toString());
        expect(await app.query("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [company.id])).toEqual([]);
        // One closing, by one of the two clicks.
        expect(await app.query("SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND table_name = 'company_settings' AND after->>'closed_through' = $2 AND before->>'closed_through' IS DISTINCT FROM $2", [company.id, END])).toEqual([{ n: 1 }]);
      }
    });
  });

  describe("the run that goes by itself", () => {
    it("goes by the calendar of the installation: the same moment is the next month in Tashkent and still the last day in an installation that keeps the time of Greenwich", async () => {
      const greenwich = await startTestApp({ timeZone: "UTC" });
      try {
        const there = monthEndKit(greenwich);
        for (const [where, its, closesAt] of [
          [app, kit, "2026-10-31T19:00:00.000Z"],
          [greenwich, there, "2026-11-01T00:00:00.000Z"],
        ] as const) {
          where.setNow(new Date("2026-10-10T07:00:00Z"));
          const company = await its.newCompany("Zone", RATES);
          await its.contribute(company, "2026-10-10", "UZS", "1200000000");
          where.setNow(new Date(new Date(closesAt).getTime() - 1));
          expect(await its.tick(company)).toEqual([{ status: "not_due", day: END }]);
          // In that last millisecond a document dated the last day still goes in.
          await its.contribute(company, END, "UZS", "1250000");
          where.setNow(new Date(closesAt));
          expect((await its.tick(company))[0]).toMatchObject({ status: "closed", day: END });
          expect((await its.carried(company.id, END))["cash:UZS"]).toEqual(["1201250000", "96100"]);
        }
      } finally {
        await greenwich.close();
      }
    });

    it("takes from the bank only a rate that is the rate of the last day: an answer dated before it (a weekend) is that rate, an answer dated after it, a broken one and one without the currency leave the month open", async () => {
      // The 31st of October 2026 is a Saturday: the bank repeats what it published on Friday.
      kit.at("2026-10-10");
      const rates: ReadonlyArray<readonly [string, string, string]> = [["UZS", "2026-10-01", "12000"]];
      const waits = async (name: string): Promise<Company> => {
        kit.at("2026-10-10");
        const company = await kit.newCompany(name, rates);
        await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
        app.setNow(firstMomentAfter(END));
        return company;
      };
      try {
        const down = await waits("Bank down");
        app.bank.down();
        expect(await kit.tick(down)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);

        const broken = await waits("Bank broken");
        app.bank.respond(() => new Response("<html>502</html>", { status: 502 }));
        expect(await kit.tick(broken)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);
        app.bank.respond(() => new Response("[{", { status: 200, headers: { "content-type": "application/json" } }));
        expect(await kit.tick(broken)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);

        // The bank answers the question about the 31st with the rates of the 2nd of November: not the rate of the day.
        const ahead = await waits("Bank ahead");
        app.bank.answer({ USD: "12700", RUB: "150" }, "2026-11-02");
        expect(await kit.tick(ahead)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);
        expect(await app.query("SELECT 1 FROM rates WHERE company_id = $1 AND day = $2", [ahead.id, END])).toEqual([]);

        // It answers without the dollar, which is the currency every rate is counted through.
        const partial = await waits("Bank partial");
        app.bank.answer({ RUB: "150" });
        expect(await kit.tick(partial)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);

        // Friday's rates for Saturday: 12 500 soums for a dollar is the rate of the 31st, and every month that waited closes.
        app.bank.answer({ USD: "12500", RUB: "156.25" }, "2026-10-30");
        const turn = await app.monthEnd.tick();
        for (const company of [down, broken, ahead, partial]) {
          expect(turn.find((result) => Number(result.companyId) === company.id)!.outcomes[0]).toMatchObject({ status: "closed", day: END });
          expect((await kit.carried(company.id, END))["cash:UZS"]).toEqual(["1200000000", "96000"]);
          expect(await app.query("SELECT units_per_usd::text AS rate, source FROM rates WHERE company_id = $1 AND currency_code = 'UZS' AND day = $2", [company.id, END])).toEqual([{ rate: "12500.00000000", source: "cbu" }]);
        }
      } finally {
        app.bank.down();
      }
    });

    it("a run that dies half way leaves nothing behind: no document, no closed month, no message; the next turn does all of it once", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Crash", RATES);
      const driver = await kit.newDriver(company, "Сбой");
      await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
      await kit.hand(company, driver, "2026-10-10", "RUB", "1000000");
      await kit.settle(company.id);
      const documents = await documentsOf(company.id);
      // The process dies (here: the database refuses) at the last statement of the run, after the document is written.
      await app.query(`CREATE FUNCTION crash_month_end() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the disk is full'; END $$`);
      await app.query(`CREATE TRIGGER crash_month_end BEFORE UPDATE OF closed_through ON company_settings FOR EACH ROW WHEN (NEW.company_id = ${company.id}) EXECUTE FUNCTION crash_month_end()`);
      try {
        app.setNow(firstMomentAfter(END));
        expect(await kit.tick(company)).toEqual([]);
        expect(await kit.closedThrough(company.id)).toBeNull();
        expect(await documentsOf(company.id)).toBe(documents);
        expect((await kit.outbox(company.id)).filter((row) => row.status === "pending")).toEqual([]);
        // The month is still open: a form dated its last day goes in.
        await kit.contribute(company, END, "UZS", "1250000");
      } finally {
        await app.query("DROP TRIGGER crash_month_end ON company_settings");
        await app.query("DROP FUNCTION crash_month_end()");
      }
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: END });
      expect(await documentsOf(company.id)).toBe(documents + 2);
      expect((await kit.carried(company.id, END))["cash:UZS"]).toEqual(["1201250000", "96100"]);
      expect((await kit.outbox(company.id)).filter((row) => row.document_id === monthEndDocumentId(company.id, END)).map((row) => [row.channel, row.status]).sort()).toEqual([["sheets", "pending"], ["telegram", "pending"]]);
    });
  });

  describe("a closed month, from underneath the server", () => {
    it("the revaluation of a closing is not hidden, not deleted and not rewritten by whoever has the database, and nothing is slipped into the closed month", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Underneath", RATES);
      await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
      app.setNow(firstMomentAfter(END));
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: END });
      const documentId = monthEndDocumentId(company.id, END);
      const frozen = JSON.stringify(await app.query("SELECT d.*, l.* FROM documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.company_id = $1 ORDER BY d.seq, l.id", [company.id]));
      const refusedBySql = async (sql: string, params: unknown[] = []): Promise<void> => {
        const failure = await app.query(sql, params).then(
          () => null,
          (error: { code?: string; constraint?: string; message: string }) => error,
        );
        expect(failure, sql).not.toBeNull();
      };
      await refusedBySql("UPDATE documents SET hidden_at = now() WHERE id = $1", [documentId]);
      await refusedBySql("UPDATE documents SET doc_date = '2026-11-02' WHERE id = $1", [documentId]);
      await refusedBySql("UPDATE documents SET kind = 'owner_contribution' WHERE id = $1", [documentId]);
      await refusedBySql("DELETE FROM documents WHERE id = $1", [documentId]);
      await refusedBySql("UPDATE entry_lines SET usd_minor = 0 WHERE document_id = $1", [documentId]);
      await refusedBySql("DELETE FROM entry_lines WHERE document_id = $1", [documentId]);
      await refusedBySql("INSERT INTO entry_lines (company_id, document_id, account, currency_code, amount_minor, units_per_usd, usd_minor) VALUES ($1, $2, 'fx_difference', 'USD', 1, 1, 1)", [company.id, documentId]);
      await refusedBySql("INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, $2, 'revaluation', $3)", [uuid(), company.id, END]);
      await refusedBySql("INSERT INTO documents (id, company_id, kind, doc_date) VALUES ($1, $2, 'opening_balance', '2026-10-01')", [uuid(), company.id]);
      await refusedBySql("UPDATE company_settings SET closed_through = '2026-10-30' WHERE company_id = $1", [company.id]);
      await refusedBySql("UPDATE company_settings SET closed_through = NULL WHERE company_id = $1", [company.id]);
      expect(JSON.stringify(await app.query("SELECT d.*, l.* FROM documents d JOIN entry_lines l ON l.document_id = d.id WHERE d.company_id = $1 ORDER BY d.seq, l.id", [company.id]))).toBe(frozen);
      expect(await kit.closedThrough(company.id)).toBe(END);
    });
  });

  describe("the opening balances", () => {
    it("a wallet opened with money and overdrawn by the next expense tells the owners, like any wallet; the opening balance itself, however small, told nobody", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Overdrawn after opening", RATES);
      const category = await kit.newCategory(company, { allowDriver: true, allowOwner: true, scopeTrip: true, proof: "none" });
      const driver: Driver & { tripId: number } = await kit.onRoad(company, "Сразу в минус");
      await kit.openWallet(company, driver.id, { docDate: "2026-10-10", currency: "USD", amountMinor: "10000" });
      expect(await kit.notifications(company.id)).toEqual([]);
      await kit.spend(driver, category, { docDate: "2026-10-10", currency: "USD", amountMinor: "15000" });
      expect((await kit.notifications(company.id)).map((row) => row.kind)).toEqual(["wallet_overdrawn"]);
    });

    it("what a client had paid ahead before a month ended is revalued with the month as a debt below nothing, meets its load in the next month, and the cents left over are brought to nothing by the closing after", async () => {
      kit.at("2026-10-20");
      const company = await kit.newCompany("Paid ahead", [...RATES, ["UZS", "2026-11-05", "12600"]]);
      const clientId = await kit.newClient(company, "Заплатил вперёд");
      const incomeTypeId = await kit.incomeType(company);
      const cities = (await app.query<{ id: string }>("INSERT INTO cities (company_id, name_ru, name_uz) VALUES ($1, 'Ташкент В', 'Toshkent V'), ($1, 'Москва В', 'Moskva V') RETURNING id", [company.id])).map((row) => Number(row.id));
      const driver = await kit.onRoad(company, "Везёт оплаченное");
      // 12 000 000.00 soums on the 20th of October, at 12 000: 1 000.00 dollars in the desk, and a debt of -1 000.00.
      await kit.ok(await postJson(app, "/api/payments", { id: uuid(), documentId: uuid(), clientId, incomeTypeId, docDate: "2026-10-20", receivedCurrency: "UZS", receivedAmountMinor: "1200000000" }, company.owner), 201);
      app.setNow(firstMomentAfter(END));
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: END });
      // At 12 500 both are worth 960.00: the desk lost 40.00 and the company owes the client 40.00 less.
      expect(await kit.carried(company.id, END)).toEqual({ "cash:UZS": ["1200000000", "96000"], [`debt:${clientId}:UZS`]: ["-1200000000", "-96000"] });
      const october = await kit.figures(company.id, "2026-10-01", END);

      // The load of the 5th of November, at 12 600: 952.38 of income. The payment that waited closes it whole.
      kit.at("2026-11-05");
      const loadId = uuid();
      await kit.ok(await postJson(app, `/api/trips/${driver.tripId}/loads`, { id: loadId, documentId: uuid(), clientId, fromCityId: cities[0], toCityId: cities[1], loadDate: "2026-11-05", currency: "UZS", amountMinor: "1200000000" }, company.owner), 201);
      expect(await app.query("SELECT sum(amount_minor)::text AS paid FROM payment_allocations WHERE company_id = $1 AND load_id = $2", [company.id, loadId])).toEqual([{ paid: "1200000000" }]);
      expect((await kit.carried(company.id))[`debt:${clientId}:UZS`]).toEqual(["0", "-762"]);
      // The closing of November brings the 7.62 that nothing stands behind to nothing, and October has not moved.
      app.setNow(firstMomentAfter("2026-11-30"));
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: "2026-11-30" });
      expect((await kit.carried(company.id, "2026-11-30"))[`debt:${clientId}:UZS`]).toEqual(["0", "0"]);
      expect(await kit.figures(company.id, "2026-10-01", END)).toEqual(october);
    });

    it("a late closing writes one message per document: the closing, and one more for each later day it had to revalue again", async () => {
      kit.at("2026-10-10");
      const company = await kit.newCompany("Late and loud", [...RATES, ["UZS", "2026-11-03", "12600"], ["RUB", "2026-11-03", "85"]]);
      const driver = await kit.onRoad(company, "Поздний");
      await kit.contribute(company, "2026-10-10", "RUB", "5000000");
      await kit.issued(company, driver, { docDate: "2026-10-10", currency: "RUB", amountMinor: "1000000" });
      // The server is down over the end of the month; the trip is confirmed on the 3rd (the wallet is revalued that day).
      kit.at("2026-11-03");
      await kit.ok(await kit.closeFor(company.owner, driver.tripId));
      await kit.ok(await kit.confirmTripAs(company.owner, driver.tripId));
      await kit.settle(company.id);
      kit.at("2026-11-04");
      expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: END });
      const queued = (await kit.outbox(company.id)).filter((row) => row.status === "pending" && row.channel === "telegram");
      expect(queued).toHaveLength(2);
      // The wallet: 10 000.00 RUB, 125.00 through the 31st (at 80) and 117.65 through the 3rd (at 85), not counted twice.
      expect((await kit.carried(company.id, END))[`wallet:${driver.id}:RUB`]).toEqual(["1000000", "12500"]);
      expect((await kit.carried(company.id, "2026-11-03"))[`wallet:${driver.id}:RUB`]).toEqual(["1000000", "11765"]);
    });
  });
});
