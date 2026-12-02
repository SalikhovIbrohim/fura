import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoCloseDay, monthEndDocumentId } from "../src/month-end.js";
import { get, postJson } from "./helpers/http.js";
import { uuid } from "./helpers/journal.js";
import { monthEndKit, type Company } from "./helpers/month-end.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

/**
 * The days of grace of the closing of the month (MONTH_CLOSE_GRACE_DAYS). A closed month never opens again, and what
 * belongs to a month is not all entered by its last midnight. So the server closes the month ending on D by itself
 * only once N whole days have passed since D in the time zone of the installation: on the day D + N + 1, dated D, at
 * the rate of D. Until then the month is open as it was on its last day. The server of a test has no days of grace
 * unless it asks (that is every other file of the tests: grace 0, the month closed right after D); the real server
 * waits five days unless told otherwise.
 */
describe("the days of grace before a month is closed by itself", () => {
  const END = "2026-10-31";
  const RATES: ReadonlyArray<readonly [string, string, string]> = [
    ["UZS", "2026-10-01", "12000"],
    ["RUB", "2026-10-01", "100"],
    ["UZS", END, "12500"],
    ["RUB", END, "80"],
    ["UZS", "2026-11-03", "12700"],
    ["RUB", "2026-11-03", "85"],
    ["UZS", "2026-11-30", "12800"],
    ["RUB", "2026-11-30", "90"],
  ];
  /** The first moment of a day in Tashkent (UTC+5), and the last moment of the day before it. */
  const startOf = (day: string): Date => new Date(new Date(`${day}T00:00:00.000Z`).getTime() - 5 * 3_600_000);
  const endBefore = (day: string): Date => new Date(startOf(day).getTime() - 1);
  const noon = (day: string): Date => new Date(`${day}T07:00:00Z`);

  /** The timer is on, as on the real server (the screens then name the day it closes a month), with waits no test lives to see: the tests turn it by hand. */
  const TIMER = { firstAfterMs: 3_600_000, everyMs: 3_600_000 };

  let app: TestApp;
  let kit: ReturnType<typeof monthEndKit>;
  const logged: Array<{ msg: string; companyId?: string; day?: string }> = [];

  beforeAll(async () => {
    const logStream = new Writable({
      write(chunk, _encoding, done) {
        for (const line of String(chunk).split("\n")) if (line.trim() !== "") logged.push(JSON.parse(line));
        done();
      },
    });
    app = await startTestApp({ monthClose: TIMER, monthCloseGraceDays: 5, logStream });
    kit = monthEndKit(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  const cents = (amount: bigint, rate: bigint): string => {
    const [top, bottom] = [(amount < 0n ? -amount : amount) * 100n, 100n * rate];
    const rounded = (2n * top + bottom) / (2n * bottom);
    return (amount < 0n ? -rounded : rounded).toString();
  };
  const october = async (name: string, rates = RATES): Promise<Company> => {
    app.setNow(noon("2026-10-10"));
    const company = await kit.newCompany(name, rates);
    await kit.contribute(company, "2026-10-10", "UZS", "1200000000");
    return company;
  };

  it("the day a month is closed by itself is the day after N whole days have passed since its last day", () => {
    expect(autoCloseDay("2026-10-31", 0)).toBe("2026-11-01");
    expect(autoCloseDay("2026-10-31", 5)).toBe("2026-11-06");
    expect(autoCloseDay("2026-12-31", 5)).toBe("2027-01-06");
    expect(autoCloseDay("2028-02-29", 1)).toBe("2028-03-02");
    // The longest wait there may be still ends before the month after has: the 28th of February is its last day.
    expect(autoCloseDay("2027-01-31", 27)).toBe("2027-02-28");
  });

  it("the timer does not close the month on any of the five days after its last one, and closes it on the sixth, dated the last day at the rate of that day; what was dated in the month meanwhile is in it", async () => {
    const company = await october("Grace");
    const driver = await kit.onRoad(company, "В дороге");
    const category = await kit.newCategory(company, { allowDriver: true, allowOwner: true, scopeTrip: true, proof: "none" });
    await kit.issued(company, driver, { docDate: "2026-10-10", currency: "RUB", amountMinor: "1000000" });

    // While the month runs, and on its last day: the screens name the day already.
    app.setNow(noon("2026-10-20"));
    expect(await kit.tick(company)).toEqual([{ status: "not_due", day: END }]);
    expect(await kit.status(company)).toMatchObject({ graceDays: 5, next: { day: END, autoFrom: "2026-11-06", due: false, canRun: false, waitsFor: null } });
    app.setNow(endBefore("2026-11-01"));
    expect(await kit.tick(company)).toEqual([{ status: "not_due", day: END }]);

    // The five days: the 1st to the 5th of November, from the first moment of the first to the last moment of the last.
    const asked = app.bank.days.length;
    for (const [moment, today] of [
      [startOf("2026-11-01"), "2026-11-01"],
      [noon("2026-11-01"), "2026-11-01"],
      [noon("2026-11-02"), "2026-11-02"],
      [noon("2026-11-03"), "2026-11-03"],
      [noon("2026-11-04"), "2026-11-04"],
      [noon("2026-11-05"), "2026-11-05"],
      [endBefore("2026-11-06"), "2026-11-05"],
    ] as const) {
      app.setNow(moment);
      expect(await kit.tick(company), today).toEqual([{ status: "in_grace", day: END, autoFrom: "2026-11-06" }]);
      expect(await kit.closedThrough(company.id), today).toBeNull();
      expect(await kit.status(company), today).toMatchObject({ today, closedThrough: null, next: { day: END, autoFrom: "2026-11-06", due: true, canRun: true, waitsFor: "grace", missingRates: [] } });
      // The owner reads the same day in his settings; the server names it, the app does not count it.
      expect(await kit.period(company.owner), today).toEqual({ today, closedThrough: null, next: { day: END, due: true, autoCloseOn: "2026-11-06" } });
    }
    // Nothing was asked of the bank and nothing written meanwhile.
    expect(app.bank.days.slice(asked)).toEqual([]);
    expect(await kit.revaluationRows(company.id)).toEqual([]);

    // On the 3rd of November what belongs to October is still entered, by everybody, dated in October: the driver
    // types the expense of the 30th, the owner the money of the 31st, the admin a balance of the launch day.
    app.setNow(noon("2026-11-03"));
    await kit.spend(driver, category, { docDate: "2026-10-30", currency: "RUB", amountMinor: "200000" });
    await kit.contribute(company, END, "UZS", "50000000");
    await kit.openCash(company, "2026-10-10", "RUB", "4000000");
    expect((await kit.ok<{ earliestDate: string | null }>(await get(app, "/api/me/expense-options", driver.cookie))).earliestDate).not.toBe("2026-11-01");
    // And a document of November, which the closing must not take into October.
    await kit.contribute(company, "2026-11-03", "UZS", "127000000");

    // The sixth day: closed, by itself, dated the 31st of October at the rates of the 31st.
    app.setNow(startOf("2026-11-06"));
    const documentId = monthEndDocumentId(company.id, END);
    expect(await kit.tick(company)).toEqual([
      { status: "closed", day: END, documentId },
      { status: "not_due", day: "2026-11-30" },
    ]);
    expect(await kit.closedThrough(company.id)).toBe(END);
    expect(await app.query("SELECT kind, to_char(doc_date, 'YYYY-MM-DD') AS day, to_char(value_date, 'YYYY-MM-DD') AS valued, created_by FROM documents WHERE id = $1", [documentId])).toEqual([{ kind: "revaluation", day: END, valued: END, created_by: null }]);
    // The month holds what was entered in the days of grace: 12 500 000.00 soums and 30 000.00 roubles in the desk,
    // 8 000.00 roubles in the wallet, each at the rate of the 31st (12 500 and 80).
    const carried = await kit.carried(company.id, END);
    expect(carried).toEqual({
      "cash:UZS": ["1250000000", cents(1250000000n, 12500n)],
      "cash:RUB": ["3000000", cents(3000000n, 80n)],
      [`wallet:${driver.id}:RUB`]: ["800000", cents(800000n, 80n)],
    });
    expect(carried["cash:UZS"]![1]).toBe("100000");
    // The figures of October say the expense of the 30th; the money of the 3rd of November is in November.
    const figures = await kit.figures(company.id, "2026-10-01", END);
    expect(JSON.stringify(figures)).toContain("expense");
    expect((await kit.carried(company.id))["cash:UZS"]![0]).toBe("1377000000");
    // From now on October takes nothing, and the screens say what is next.
    await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: END, currency: "USD", amountMinor: "100" }, company.owner), 409, "period_closed");
    expect(await kit.status(company)).toMatchObject({ closedThrough: END, next: { day: "2026-11-30", autoFrom: "2026-12-06", due: false, waitsFor: null }, last: { day: END, byItself: true } });
    expect(await kit.period(company.owner)).toEqual({ today: "2026-11-06", closedThrough: END, next: { day: "2026-11-30", due: false, autoCloseOn: "2026-12-06" } });
  });

  it("the admin closes the month by hand on its last day or on any day of grace, without waiting; the timer then finds nothing to do", async () => {
    const early = await october("By hand on the day");
    app.setNow(noon("2026-10-30"));
    await kit.refused(await kit.postRun(early.admin, END), 409, "not_due");
    app.setNow(noon(END));
    expect((await kit.run(early, END)).outcome).toMatchObject({ status: "closed", day: END });

    const during = await october("By hand in the grace");
    app.setNow(noon("2026-11-02"));
    expect(await kit.tick(during)).toEqual([{ status: "in_grace", day: END, autoFrom: "2026-11-06" }]);
    expect((await kit.run(during, END)).outcome).toEqual({ status: "closed", day: END, documentId: monthEndDocumentId(during.id, END) });
    expect((await kit.carried(during.id, END))["cash:UZS"]).toEqual(["1200000000", "96000"]);
    expect(await kit.tick(during)).toEqual([{ status: "not_due", day: "2026-11-30" }]);
    await kit.refused(await postJson(app, "/api/cash/contributions", { id: uuid(), docDate: END, currency: "USD", amountMinor: "100" }, during.owner), 409, "period_closed");
  });

  it("a trip confirmed in the days of grace revalues its wallet on that day; the closing that comes after counts the month at the rate of its last day and the wallet once", async () => {
    const company = await october("Grace and a trip");
    const driver = await kit.onRoad(company, "Вернулся");
    await kit.contribute(company, "2026-10-10", "RUB", "5000000");
    await kit.issued(company, driver, { docDate: "2026-10-10", currency: "RUB", amountMinor: "1000000" });
    app.setNow(noon("2026-11-03"));
    await kit.ok(await kit.closeFor(company.owner, driver.tripId));
    await kit.ok(await kit.confirmTripAs(company.owner, driver.tripId));
    app.setNow(startOf("2026-11-06"));
    expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: END });
    // 10 000.00 roubles: 125.00 through the 31st (at 80), 117.65 through the 3rd (at 85).
    expect((await kit.carried(company.id, END))[`wallet:${driver.id}:RUB`]).toEqual(["1000000", "12500"]);
    expect((await kit.carried(company.id, "2026-11-03"))[`wallet:${driver.id}:RUB`]).toEqual(["1000000", "11765"]);
    expect(await app.query("SELECT document_id FROM entry_lines WHERE company_id = $1 GROUP BY document_id HAVING sum(usd_minor) <> 0", [company.id])).toEqual([]);
  });

  it("months that waited together are closed oldest first, each only once its own days of grace have passed", async () => {
    // The server stood still from the 20th of October to the 3rd of December.
    const company = await october("Two months");
    app.setNow(noon("2026-12-03"));
    expect(await kit.tick(company)).toEqual([
      { status: "closed", day: END, documentId: monthEndDocumentId(company.id, END) },
      { status: "in_grace", day: "2026-11-30", autoFrom: "2026-12-06" },
    ]);
    expect(await kit.closedThrough(company.id)).toBe(END);
    // November is still open for what belongs to it.
    await kit.contribute(company, "2026-11-30", "UZS", "128000000");
    app.setNow(endBefore("2026-12-06"));
    expect(await kit.tick(company)).toEqual([{ status: "in_grace", day: "2026-11-30", autoFrom: "2026-12-06" }]);
    app.setNow(startOf("2026-12-06"));
    expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: "2026-11-30" });
    expect((await kit.carried(company.id, "2026-11-30"))["cash:UZS"]).toEqual(["1328000000", cents(1328000000n, 12800n)]);
  });

  it("the days of grace only put the turn off: a month that waits for the admin waits for him from its first day, and a month without a rate waits for the rate once they have passed, with one line in the log of the server per day", async () => {
    // A month that had ended before the server learned to close months: the admin's, days of grace or not.
    const old = await october("Grace, before the update");
    await app.query("UPDATE company_settings SET auto_close_since = '2026-11-02T05:00:00Z' WHERE company_id = $1", [old.id]);
    app.setNow(noon("2026-11-02"));
    expect(await kit.tick(old)).toEqual([{ status: "waits_for_admin", day: END }]);
    expect((await kit.status(old)).next).toMatchObject({ day: END, waitsFor: "admin" });
    expect(await kit.period(old.owner)).toEqual({ today: "2026-11-02", closedThrough: null, next: { day: END, due: true, autoCloseOn: null } });
    app.setNow(noon("2026-11-20"));
    expect(await kit.tick(old)).toEqual([{ status: "waits_for_admin", day: END }]);

    // A month without a rate of its last day. In the days of grace the list beside says which rate is missing, and
    // nobody goes to the bank for it; from the sixth day on the month waits for the rate.
    const company = await october("Grace, no rate", [["UZS", "2026-10-01", "12000"]]);
    app.bank.down();
    const asked = app.bank.days.length;
    app.setNow(noon("2026-11-04"));
    expect(await kit.tick(company)).toEqual([{ status: "in_grace", day: END, autoFrom: "2026-11-06" }]);
    expect((await kit.status(company)).next).toMatchObject({ waitsFor: "grace", missingRates: ["UZS"] });
    expect(app.bank.days.slice(asked)).toEqual([]);
    const linesOf = () => logged.filter((line) => line.companyId === String(company.id) && /no reference rate of the day/.test(line.msg));
    expect(linesOf()).toEqual([]);

    app.setNow(startOf("2026-11-06"));
    for (let turn = 0; turn < 4; turn++) expect(await kit.tick(company)).toEqual([{ status: "no_rate", day: END, currencies: ["UZS"] }]);
    expect(app.bank.days.slice(asked)).toContain(END);
    expect((await kit.status(company)).next).toMatchObject({ waitsFor: "no_rate", missingRates: ["UZS"] });
    // Four turns of the timer on the 6th: one line. Three more on the 7th: one more. And so every day it waits.
    expect(linesOf()).toHaveLength(1);
    app.setNow(endBefore("2026-11-07"));
    await kit.tick(company);
    expect(linesOf()).toHaveLength(1);
    app.setNow(startOf("2026-11-07"));
    for (let turn = 0; turn < 3; turn++) await kit.tick(company);
    expect(linesOf()).toHaveLength(2);
    app.setNow(noon("2026-11-09"));
    await kit.tick(company);
    expect(linesOf()).toHaveLength(3);
    expect(linesOf().at(-1)).toMatchObject({ level: 40, day: END, currencies: ["UZS"] });
    // The month is still open all this while, and closes at the rate of its last day when the rate is there.
    await kit.contribute(company, END, "UZS", "50000000");
    await kit.rate(company.id, "UZS", END, "12500");
    expect((await kit.tick(company))[0]).toMatchObject({ status: "closed", day: END });
    expect((await kit.carried(company.id, END))["cash:UZS"]).toEqual(["1250000000", "100000"]);
    await kit.tick(company);
    expect(linesOf()).toHaveLength(3);
  });

  it("the days are days of the calendar of the installation: with two days of grace the month closes at the first moment of the 3rd where the installation is, in Tashkent and by the time of Greenwich", async () => {
    for (const [timeZone, closesAt] of [
      ["Asia/Tashkent", "2026-11-02T19:00:00.000Z"],
      ["UTC", "2026-11-03T00:00:00.000Z"],
      ["America/New_York", "2026-11-03T05:00:00.000Z"],
    ] as const) {
      const there = await startTestApp({ timeZone, monthClose: TIMER, monthCloseGraceDays: 2 });
      try {
        const its = monthEndKit(there);
        there.setNow(new Date("2026-10-10T12:00:00Z"));
        const company = await its.newCompany(`Zone ${timeZone}`, RATES);
        await its.contribute(company, "2026-10-10", "UZS", "1200000000");
        there.setNow(new Date(new Date(closesAt).getTime() - 1));
        expect(await its.tick(company), timeZone).toEqual([{ status: "in_grace", day: END, autoFrom: "2026-11-03" }]);
        expect((await its.period(company.owner)).next, timeZone).toEqual({ day: END, due: true, autoCloseOn: "2026-11-03" });
        // In that last millisecond a document dated the last day of October still goes in.
        await its.contribute(company, END, "UZS", "50000000");
        there.setNow(new Date(closesAt));
        expect((await its.tick(company))[0], timeZone).toMatchObject({ status: "closed", day: END });
        expect((await its.carried(company.id, END))["cash:UZS"], timeZone).toEqual(["1250000000", "100000"]);
      } finally {
        await there.close();
      }
    }
  });

  it("without days of grace the month is closed as before: on the first turn after its last day is over", async () => {
    const before = await startTestApp({ monthClose: TIMER, monthCloseGraceDays: 0 });
    try {
      const its = monthEndKit(before);
      before.setNow(noon("2026-10-10"));
      const company = await its.newCompany("No grace", RATES);
      await its.contribute(company, "2026-10-10", "UZS", "1200000000");
      before.setNow(noon("2026-10-20"));
      expect(await its.status(company)).toMatchObject({ auto: true, graceDays: 0, next: { day: END, autoFrom: "2026-11-01" } });
      expect(await its.period(company.owner)).toEqual({ today: "2026-10-20", closedThrough: null, next: { day: END, due: false, autoCloseOn: "2026-11-01" } });
      before.setNow(endBefore("2026-11-01"));
      expect(await its.tick(company)).toEqual([{ status: "not_due", day: END }]);
      before.setNow(startOf("2026-11-01"));
      expect(await its.tick(company)).toEqual([
        { status: "closed", day: END, documentId: monthEndDocumentId(company.id, END) },
        { status: "not_due", day: "2026-11-30" },
      ]);
      expect((await its.carried(company.id, END))["cash:UZS"]).toEqual(["1200000000", "96000"]);
    } finally {
      await before.close();
    }
  });
});
