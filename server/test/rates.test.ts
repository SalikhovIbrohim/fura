import { spawnSync } from "node:child_process";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "../src/db.js";
import { BankError, NoRateError, rateOn, refreshAllRates, refreshCompanyRates, startRatesRefresh } from "../src/rates.js";
import { bankList, jsonResponse, type BankQuote } from "./helpers/bank.js";
import { get, postJson, putJson, signInAs } from "./helpers/http.js";
import { startTestApp, type TestApp } from "./helpers/test-app.js";

const FOREIGN_KEY = "23503";
const UNIQUE = "23505";
const CHECK = "23514";
const NOT_NULL = "23502";

/** Noon in Tashkent on Thursday the 26th of November 2026. */
const NOON = new Date("2026-11-26T07:00:00Z");
const TODAY = "2026-11-26";
const YESTERDAY = "2026-11-25";
const TOMORROW = "2026-11-27";

/** What the bank publishes, and what a dollar buys by it (see bank-rates.test.ts for the long division). */
const QUOTES: Record<string, BankQuote | string> = {
  USD: "12650.00",
  EUR: "13890.11",
  RUB: "145.41",
  KZT: "26.22",
  KGS: { rate: "1373.90", nominal: "10" },
  CNY: "1806.01",
  BYN: { rate: "399392.00", nominal: "100" },
};
const BY_BANK: Record<string, string> = {
  UZS: "12650.00000000",
  BYN: "3.16731432",
  CNY: "7.00439089",
  KGS: "92.07365893",
  KZT: "482.45614035",
  RUB: "86.99539234",
};
/** The currencies of a company that have a rate, in the order of the list: the soum first, then by code. */
const CURRENCIES = ["UZS", "BYN", "CNY", "KGS", "KZT", "RUB"];

type RateItem = { currency: string; unitsPerUsd: string | null; day: string | null; source: string | null };
type RatesBody = { day: string; stale: boolean; lastFetchedAt: string | null; rates: RateItem[] };
type StoredRate = { currency_code: string; day: string; units_per_usd: string; source: string; created_by: string | null; updated_by: string | null; created_at: Date; updated_at: Date };
type Company = { id: number; adminUserId: number; admin: string };

describe("reference exchange rates", () => {
  let app: TestApp;
  let pool: pg.Pool;
  let nextTelegramId = 5000;

  /** A company of its own for a test, with its admin signed in: what one test stores, another does not find. */
  const newCompany = async (name = "Fleet"): Promise<Company> => {
    const company = await app.admin.createCompany(`${name} ${nextTelegramId}`);
    const telegramId = nextTelegramId++;
    const member = await app.admin.addMember(company.id, telegramId, "Admin", "admin");
    return { id: company.id, adminUserId: member.userId, admin: await signInAs(app, telegramId) };
  };
  const member = async (company: Company, role: "admin" | "owner" | "driver" | "office"): Promise<string> => {
    const telegramId = nextTelegramId++;
    await app.admin.addMember(company.id, telegramId, `A ${role}`, role);
    return signInAs(app, telegramId);
  };

  const stored = (companyId: number) =>
    app.query<StoredRate>(
      `SELECT currency_code, to_char(day, 'YYYY-MM-DD') AS day, units_per_usd::text AS units_per_usd, source, created_by, updated_by, created_at, updated_at
         FROM rates WHERE company_id = $1 ORDER BY day, currency_code`,
      [companyId],
    );
  /** The stored rates in short: {"2026-11-26 RUB": "86.99539234 cbu"}. */
  const storedShort = async (companyId: number) => Object.fromEntries((await stored(companyId)).map((row) => [`${row.day} ${row.currency_code}`, `${row.units_per_usd} ${row.source}`]));
  const fetches = async (companyId: number) =>
    (await app.query<{ last_fetched_at: Date | null; last_error: string | null; last_error_at: Date | null }>("SELECT last_fetched_at, last_error, last_error_at FROM rate_fetches WHERE company_id = $1", [companyId]))[0];
  const history = (companyId: number, rowId?: string) =>
    app.query<{ row_id: string; user_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
      `SELECT row_id, user_id, before, after FROM audit_log WHERE company_id = $1 AND table_name = 'rates' ${rowId ? "AND row_id = $2" : ""} ORDER BY id`,
      rowId ? [companyId, rowId] : [companyId],
    );
  /** A rate written straight into the table, as an earlier day's refresh or correction left it. */
  const seed = (companyId: number, currency: string, day: string, rate: string, source = "cbu") =>
    app.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, $2, $3, $4, $5)", [companyId, currency, day, rate, source]);

  const ratesOf = async (cookie: string, day?: string): Promise<RatesBody> => {
    const response = await get(app, `/api/rates${day ? `?day=${day}` : ""}`, cookie);
    expect(response.status).toBe(200);
    return response.json();
  };
  const rateOf = async (cookie: string, currency: string, day?: string) => (await ratesOf(cookie, day)).rates.find((rate) => rate.currency === currency);
  const refused = async (response: Response, status: number, error: string) => {
    expect(await response.json()).toEqual({ error });
    expect(response.status).toBe(status);
  };
  const bankFailure = async (work: Promise<unknown>): Promise<string> => {
    const error = await work.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(BankError);
    return (error as BankError).code;
  };
  /** The code and the constraint of the refusal of the database, or "accepted". */
  const rejected = async (sql: string, params: unknown[] = []) => {
    try {
      await pool.query(sql, params);
    } catch (error) {
      return { code: (error as { code?: string }).code, constraint: (error as { constraint?: string }).constraint };
    }
    return { code: "accepted", constraint: undefined };
  };

  beforeAll(async () => {
    app = await startTestApp();
    pool = new pg.Pool({ connectionString: app.databaseUrl });
    app.setNow(NOON);
  });

  afterEach(() => {
    app.setNow(NOON);
    app.bank.down();
    app.bank.days.length = 0;
  });

  afterAll(async () => {
    await pool?.end();
    await app?.close();
  });

  describe("refreshCompanyRates", () => {
    it("stores the bank's rates of the day for every currency of the company but the dollar, as the system", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);

      const result = await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON);

      expect(result).toEqual({ day: TODAY, publishedOn: TODAY, stored: ["BYN", "CNY", "KGS", "KZT", "RUB", "UZS"], missing: [] });
      expect(app.bank.days).toEqual([TODAY]);
      const rows = await stored(company.id);
      expect(Object.fromEntries(rows.map((row) => [row.currency_code, row.units_per_usd]))).toEqual(BY_BANK);
      for (const row of rows) {
        expect(row).toMatchObject({ day: TODAY, source: "cbu", created_by: null, updated_by: null, created_at: NOON, updated_at: NOON });
      }
      // Never a row for the dollar, nor for a currency the company does not have (the bank lists the euro).
      expect(rows.map((row) => row.currency_code)).not.toContain("USD");
      expect(rows.map((row) => row.currency_code)).not.toContain("EUR");
      expect(await fetches(company.id)).toEqual({ last_fetched_at: NOON, last_error: null, last_error_at: null });
    });

    it("changes nothing when it is done again: the same rows, and no new history", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);
      await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON);
      const before = { rows: await stored(company.id), history: await history(company.id) };
      expect(before.history).toHaveLength(6);

      const later = new Date(NOON.getTime() + 3 * 60 * 60 * 1000);
      for (let turn = 0; turn < 3; turn++) await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, later);

      expect(await stored(company.id)).toEqual(before.rows);
      expect(await history(company.id)).toEqual(before.history);
      // Only the moment of the last reading moves.
      expect((await fetches(company.id))?.last_fetched_at).toEqual(later);
    });

    it("takes the bank's new value when the bank changes its rate of the day", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);
      await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON);
      const later = new Date(NOON.getTime() + 60_000);

      app.bank.answer({ ...QUOTES, RUB: "146.39" });
      await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, later);

      // 12650 / 146.39 = 86.413006352892...
      expect(await storedShort(company.id)).toMatchObject({ [`${TODAY} RUB`]: "86.41300635 cbu", [`${TODAY} KZT`]: `${BY_BANK.KZT} cbu` });
      const rub = (await stored(company.id)).find((row) => row.currency_code === "RUB")!;
      expect(rub).toMatchObject({ created_at: NOON, updated_at: later });
      const changes = await history(company.id, `RUB:${TODAY}`);
      expect(changes).toHaveLength(2);
      expect(changes[1]).toMatchObject({ user_id: null, before: { units_per_usd: 86.99539234 }, after: { units_per_usd: 86.41300635 } });
    });

    it("never writes over a rate set by hand", async () => {
      const company = await newCompany();
      expect((await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "90.5" }, company.admin)).status).toBe(200);
      app.bank.answer(QUOTES);

      for (let turn = 0; turn < 2; turn++) await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON);

      expect(await storedShort(company.id)).toEqual({
        [`${TODAY} BYN`]: `${BY_BANK.BYN} cbu`,
        [`${TODAY} CNY`]: `${BY_BANK.CNY} cbu`,
        [`${TODAY} KGS`]: `${BY_BANK.KGS} cbu`,
        [`${TODAY} KZT`]: `${BY_BANK.KZT} cbu`,
        [`${TODAY} RUB`]: "90.50000000 manual",
        [`${TODAY} UZS`]: `${BY_BANK.UZS} cbu`,
      });
      // Not even its history was touched.
      expect(await history(company.id, `RUB:${TODAY}`)).toHaveLength(1);
      // The hand-set rate is of its day only: the next day takes the bank's again.
      app.bank.answer(QUOTES);
      await refreshCompanyRates(pool, company.id, TOMORROW, app.bank.fetch, new Date(NOON.getTime() + 24 * 60 * 60 * 1000));
      expect(await storedShort(company.id)).toMatchObject({ [`${TODAY} RUB`]: "90.50000000 manual", [`${TOMORROW} RUB`]: `${BY_BANK.RUB} cbu` });
    });

    it("stores the rates under the day asked for when the bank repeats those of an earlier day (a weekend)", async () => {
      const company = await newCompany();
      // Sunday the 29th: the bank answers with Friday's rates, dated Friday.
      app.bank.answer(QUOTES, "2026-11-27");

      const result = await refreshCompanyRates(pool, company.id, "2026-11-29", app.bank.fetch, new Date("2026-11-29T07:00:00Z"));

      expect(result).toMatchObject({ day: "2026-11-29", publishedOn: "2026-11-27" });
      expect(app.bank.days).toEqual(["2026-11-29"]);
      const rows = await stored(company.id);
      expect(rows.map((row) => row.day)).toEqual(Array(6).fill("2026-11-29"));
      expect(Object.fromEntries(rows.map((row) => [row.currency_code, row.units_per_usd]))).toEqual(BY_BANK);
    });

    it("leaves a currency the company has switched off without a rate, and says which one the bank did not list", async () => {
      const company = await newCompany();
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [company.id]);
      const { BYN: _none, ...withoutByn } = QUOTES;
      app.bank.answer(withoutByn);

      const result = await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON);

      expect(result).toMatchObject({ stored: ["CNY", "KZT", "RUB", "UZS"], missing: ["BYN"] });
      expect((await stored(company.id)).map((row) => row.currency_code)).toEqual(["CNY", "KZT", "RUB", "UZS"]);
      // Read, so not stale; and the note says what was not there.
      expect(await fetches(company.id)).toEqual({ last_fetched_at: NOON, last_error: "missing:BYN", last_error_at: NOON });
    });

    it.each([
      ["the bank cannot be reached", () => app.bank.down(), "unreachable"],
      ["the bank answers with a page of HTML", () => app.bank.respond(() => new Response("<html><body>Texnik ishlar</body></html>", { status: 200, headers: { "content-type": "text/html" } })), "not_json"],
      ["the bank's list has no dollar", () => app.bank.answer({ RUB: "145.41", KZT: "26.22" }), "no_usd"],
      ["the bank answers with an error", () => app.bank.respond(() => jsonResponse({ message: "Server Error" }, 500)), "bad_status"],
      ["the bank answers with an empty list", () => app.bank.respond(() => jsonResponse([])), "no_data"],
      ["the bank's list is of a later day", () => app.bank.answer(QUOTES, TOMORROW), "wrong_day"],
      ["the bank answers with far more than its list", () => app.bank.respond(() => new Response(`[${" ".repeat(3_000_000)}]`, { status: 200 })), "too_large"],
    ])("stores nothing and remembers why when %s", async (_what, arrange, code) => {
      const company = await newCompany();
      app.bank.answer(QUOTES);
      await refreshCompanyRates(pool, company.id, YESTERDAY, app.bank.fetch, new Date(NOON.getTime() - 24 * 60 * 60 * 1000));
      const before = await stored(company.id);
      arrange();

      expect(await bankFailure(refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON))).toBe(code);

      expect(await stored(company.id)).toEqual(before);
      // The last good reading stays; the failure is noted next to it.
      expect(await fetches(company.id)).toEqual({ last_fetched_at: new Date(NOON.getTime() - 24 * 60 * 60 * 1000), last_error: code, last_error_at: NOON });
    });

    it("remembers a failure of a company that was never read, and a later success keeps the note of it", async () => {
      const company = await newCompany();

      await bankFailure(refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON));
      expect(await fetches(company.id)).toEqual({ last_fetched_at: null, last_error: "unreachable", last_error_at: NOON });

      const later = new Date(NOON.getTime() + 60_000);
      app.bank.answer(QUOTES);
      await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, later);
      expect(await fetches(company.id)).toEqual({ last_fetched_at: later, last_error: "unreachable", last_error_at: NOON });
    });

    it("refreshes every company with one request to the bank", async () => {
      const first = await newCompany();
      const second = await newCompany();
      app.bank.answer(QUOTES);

      const result = await refreshAllRates(pool, TODAY, app.bank.fetch, NOON);

      expect(app.bank.days).toEqual([TODAY]);
      expect(result.failed).toEqual([]);
      expect(result.companies).toBeGreaterThanOrEqual(2);
      for (const company of [first, second]) expect(await stored(company.id)).toHaveLength(6);
    });
  });

  describe("rateOn", () => {
    let company: Company;

    beforeAll(async () => {
      company = await newCompany();
      await seed(company.id, "UZS", "2026-11-20", "12600");
      await seed(company.id, "UZS", "2026-11-24", "12640.5", "manual");
      await seed(company.id, "UZS", TODAY, "12650");
      await seed(company.id, "RUB", "2026-11-24", "86.99539234");
    });

    it("gives the rate of the day itself, as a decimal string", async () => {
      expect(await rateOn(pool, company.id, "UZS", TODAY)).toBe("12650.00000000");
      expect(await rateOn(pool, company.id, "UZS", "2026-11-24")).toBe("12640.50000000");
      expect(await rateOn(pool, company.id, "RUB", "2026-11-24")).toBe("86.99539234");
    });

    it("gives the rate of the nearest earlier day when the day has none", async () => {
      expect(await rateOn(pool, company.id, "UZS", YESTERDAY)).toBe("12640.50000000");
      expect(await rateOn(pool, company.id, "UZS", "2026-11-23")).toBe("12600.00000000");
      expect(await rateOn(pool, company.id, "UZS", "2026-11-21")).toBe("12600.00000000");
      // Long after the last rate, too: never a later one.
      expect(await rateOn(pool, company.id, "UZS", "2027-06-01")).toBe("12650.00000000");
      expect(await rateOn(pool, company.id, "RUB", TODAY)).toBe("86.99539234");
    });

    it("gives 1 for the dollar, which has no rows", async () => {
      expect(await rateOn(pool, company.id, "USD", TODAY)).toBe("1");
      expect(await rateOn(pool, company.id, "USD", "1999-01-01")).toBe("1");
    });

    it("throws no_rate when there is no rate on the day or before it", async () => {
      const failure = await rateOn(pool, company.id, "UZS", "2026-11-19").then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(NoRateError);
      expect(failure).toMatchObject({ code: "no_rate", currency: "UZS", day: "2026-11-19" });

      await expect(rateOn(pool, company.id, "RUB", "2026-11-23")).rejects.toMatchObject({ code: "no_rate" });
      // A currency that never had a rate, and one that does not exist.
      await expect(rateOn(pool, company.id, "KZT", TODAY)).rejects.toBeInstanceOf(NoRateError);
      await expect(rateOn(pool, company.id, "XXX", TODAY)).rejects.toBeInstanceOf(NoRateError);
    });

    it("never gives the rate of another company", async () => {
      const other = await newCompany("Other");
      await seed(other.id, "UZS", TODAY, "13000");

      expect(await rateOn(pool, other.id, "UZS", TODAY)).toBe("13000.00000000");
      expect(await rateOn(pool, company.id, "UZS", TODAY)).toBe("12650.00000000");
      await expect(rateOn(pool, other.id, "RUB", TODAY)).rejects.toBeInstanceOf(NoRateError);
      await expect(rateOn(pool, 999_999, "UZS", TODAY)).rejects.toBeInstanceOf(NoRateError);
    });

    it("reads inside the transaction it is given, and sees what that transaction wrote", async () => {
      const other = await newCompany("Other");

      const rate = await withTransaction(pool, null, async (client) => {
        await client.query("INSERT INTO rates (company_id, currency_code, day, units_per_usd, source) VALUES ($1, 'KZT', $2, 482.45614035, 'cbu')", [other.id, TODAY]);
        return rateOn(client, other.id, "KZT", TODAY);
      });

      expect(rate).toBe("482.45614035");
    });

    it("refuses what is not a day, without asking the database", async () => {
      for (const day of ["", "today", "2026-02-30", "26.11.2026"]) {
        await expect(rateOn(pool, company.id, "UZS", day), day).rejects.toBeInstanceOf(RangeError);
      }
    });
  });

  describe("GET /api/rates", () => {
    it("gives every currency of the company but the dollar, the soum first, with nothing while no rate is known", async () => {
      const company = await newCompany();

      const body = await ratesOf(company.admin);

      expect(body).toEqual({
        day: TODAY,
        stale: true,
        lastFetchedAt: null,
        rates: CURRENCIES.map((currency) => ({ currency, unitsPerUsd: null, day: null, source: null })),
      });
    });

    it("gives the rate in force on the day: of that day or of the nearest earlier one, with the day it is of", async () => {
      const company = await newCompany();
      await seed(company.id, "UZS", "2026-11-20", "12600");
      await seed(company.id, "UZS", "2026-11-24", "12640.5", "manual");
      await seed(company.id, "UZS", TODAY, "12650");
      await seed(company.id, "RUB", "2026-11-24", "86.99539234");

      expect((await ratesOf(company.admin)).rates).toEqual([
        { currency: "UZS", unitsPerUsd: "12650.00000000", day: TODAY, source: "cbu" },
        { currency: "BYN", unitsPerUsd: null, day: null, source: null },
        { currency: "CNY", unitsPerUsd: null, day: null, source: null },
        { currency: "KGS", unitsPerUsd: null, day: null, source: null },
        { currency: "KZT", unitsPerUsd: null, day: null, source: null },
        { currency: "RUB", unitsPerUsd: "86.99539234", day: "2026-11-24", source: "cbu" },
      ]);
      expect(await rateOf(company.admin, "UZS", YESTERDAY)).toEqual({ currency: "UZS", unitsPerUsd: "12640.50000000", day: "2026-11-24", source: "manual" });
      expect(await rateOf(company.admin, "UZS", "2026-11-22")).toEqual({ currency: "UZS", unitsPerUsd: "12600.00000000", day: "2026-11-20", source: "cbu" });
      expect(await rateOf(company.admin, "UZS", "2026-11-19")).toEqual({ currency: "UZS", unitsPerUsd: null, day: null, source: null });
      expect(await rateOf(company.admin, "RUB", "2026-11-23")).toEqual({ currency: "RUB", unitsPerUsd: null, day: null, source: null });
      // A day to come has the last rate there is.
      expect(await rateOf(company.admin, "UZS", "2027-01-15")).toMatchObject({ unitsPerUsd: "12650.00000000", day: TODAY });
      expect((await ratesOf(company.admin, YESTERDAY)).day).toBe(YESTERDAY);
    });

    it("takes today from the clock, in the time zone of the business and not of the server", async () => {
      const company = await newCompany();

      // 23:59 in Tashkent on the 26th, then midnight: 19:00 in London.
      app.setNow(new Date("2026-11-26T18:59:00Z"));
      expect((await ratesOf(company.admin)).day).toBe("2026-11-26");
      app.setNow(new Date("2026-11-26T19:00:00Z"));
      expect((await ratesOf(company.admin)).day).toBe("2026-11-27");
    });

    it("does not list the dollar, nor a currency the company has switched off", async () => {
      const company = await newCompany();
      await seed(company.id, "KGS", TODAY, "92.07365893");
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [company.id]);

      expect((await ratesOf(company.admin)).rates.map((rate) => rate.currency)).toEqual(["UZS", "BYN", "CNY", "KZT", "RUB"]);
    });

    it("says the rates are stale until they are read from the bank, and again 36 hours after the last reading", async () => {
      const company = await newCompany();
      expect(await ratesOf(company.admin)).toMatchObject({ stale: true, lastFetchedAt: null });

      app.bank.answer(QUOTES);
      expect((await postJson(app, "/api/rates/refresh", undefined, company.admin)).status).toBe(200);
      expect(await ratesOf(company.admin)).toMatchObject({ stale: false, lastFetchedAt: NOON.toISOString() });

      const hours = (count: number, extraMs = 0) => new Date(NOON.getTime() + count * 60 * 60 * 1000 + extraMs);
      app.setNow(hours(35));
      expect(await ratesOf(company.admin)).toMatchObject({ stale: false, lastFetchedAt: NOON.toISOString() });
      app.setNow(hours(36));
      expect((await ratesOf(company.admin)).stale).toBe(false);
      app.setNow(hours(36, 1));
      expect(await ratesOf(company.admin)).toMatchObject({ stale: true, lastFetchedAt: NOON.toISOString() });

      // A try that failed does not make them fresh; one that worked does.
      app.bank.down();
      await refused(await postJson(app, "/api/rates/refresh", undefined, company.admin), 502, "bank_unavailable");
      expect((await ratesOf(company.admin)).stale).toBe(true);
      app.bank.answer(QUOTES);
      expect((await postJson(app, "/api/rates/refresh", undefined, company.admin)).status).toBe(200);
      expect(await ratesOf(company.admin)).toMatchObject({ stale: false, lastFetchedAt: hours(36, 1).toISOString() });
    });

    it("refuses what is not a day", async () => {
      const company = await newCompany();

      for (const day of ["today", "2026-02-30", "2026-13-01", "26.11.2026", "2026-11-2", "", "2026-11-26T00:00:00Z"]) {
        await refused(await get(app, `/api/rates?day=${encodeURIComponent(day)}`, company.admin), 400, "bad_request");
      }
    });
  });

  describe("PUT /api/rates", () => {
    it("sets a rate by hand for a day, and the list shows it", async () => {
      const company = await newCompany();

      const response = await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "12700.5" }, company.admin);

      expect(response.status).toBe(200);
      const rate = { currency: "UZS", unitsPerUsd: "12700.50000000", day: TODAY, source: "manual" };
      expect(await response.json()).toEqual({ rate });
      expect(await rateOf(company.admin, "UZS")).toEqual(rate);
      expect(await stored(company.id)).toEqual([
        expect.objectContaining({ currency_code: "UZS", day: TODAY, units_per_usd: "12700.50000000", source: "manual", created_by: String(company.adminUserId), updated_by: String(company.adminUserId) }),
      ]);
    });

    it("replaces the rate of that day, the bank's or one set by hand before, and leaves the other days alone", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);
      await refreshCompanyRates(pool, company.id, YESTERDAY, app.bank.fetch, NOON);
      await refreshCompanyRates(pool, company.id, TODAY, app.bank.fetch, NOON);

      expect((await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "90" }, company.admin)).status).toBe(200);
      expect(await rateOf(company.admin, "RUB")).toEqual({ currency: "RUB", unitsPerUsd: "90.00000000", day: TODAY, source: "manual" });
      expect((await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "91.12345678" }, company.admin)).status).toBe(200);

      expect(await storedShort(company.id)).toMatchObject({
        [`${YESTERDAY} RUB`]: `${BY_BANK.RUB} cbu`,
        [`${TODAY} RUB`]: "91.12345678 manual",
        [`${TODAY} KZT`]: `${BY_BANK.KZT} cbu`,
      });
      expect(await stored(company.id)).toHaveLength(12);
    });

    it("sets a rate for a day in the past, which the days after it then take until they have their own", async () => {
      const company = await newCompany();

      expect((await putJson(app, "/api/rates", { currency: "KZT", day: "2026-11-10", unitsPerUsd: "480" }, company.admin)).status).toBe(200);

      expect(await rateOf(company.admin, "KZT")).toEqual({ currency: "KZT", unitsPerUsd: "480.00000000", day: "2026-11-10", source: "manual" });
      expect(await rateOf(company.admin, "KZT", "2026-11-09")).toMatchObject({ unitsPerUsd: null });
    });

    it("keeps every digit of a long rate", async () => {
      const company = await newCompany();

      for (const unitsPerUsd of ["0.00000001", "999999999999.99999999", "123456789012.12345678"]) {
        const response = await putJson(app, "/api/rates", { currency: "CNY", day: TODAY, unitsPerUsd }, company.admin);
        expect(response.status, unitsPerUsd).toBe(200);
        expect((await response.json()).rate.unitsPerUsd).toBe(unitsPerUsd);
        expect(await rateOn(pool, company.id, "CNY", TODAY)).toBe(unitsPerUsd);
      }
    });

    it("refuses the dollar, a currency the company does not have or has switched off, and one that does not exist", async () => {
      const company = await newCompany();
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [company.id]);
      // A currency of the world's list that this company was never given.
      await app.query("DELETE FROM company_currencies WHERE company_id = $1 AND currency_code = 'BYN'", [company.id]);

      for (const currency of ["USD", "KGS", "BYN", "XXX", "usd", "uzs", "", "UZSS", 860, null]) {
        await refused(await putJson(app, "/api/rates", { currency, day: TODAY, unitsPerUsd: "100" }, company.admin), 400, "bad_request");
      }
      expect(await stored(company.id)).toEqual([]);
    });

    it("refuses a rate that is not a positive decimal with at most eight digits after the point", async () => {
      const company = await newCompany();

      for (const unitsPerUsd of ["0", "0.0", "-1", "-0.5", "+5", "abc", "", " ", "1e3", "12 650", "12,5", "1.", ".5", "1.123456789", "0.000000001", "1234567890123", "NaN", "Infinity", "0x10", 12650, 12650.5, null, true, ["12650"]]) {
        await refused(await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd }, company.admin), 400, "bad_request");
      }
      expect(await stored(company.id)).toEqual([]);
    });

    it("refuses a day in the future, by the calendar of the business, and what is not a day", async () => {
      const company = await newCompany();

      for (const day of [TOMORROW, "2027-01-01", "2026-02-30", "2026-13-01", "26.11.2026", "today", "", 20261126, null]) {
        await refused(await putJson(app, "/api/rates", { currency: "UZS", day, unitsPerUsd: "12650" }, company.admin), 400, "bad_request");
      }
      expect(await stored(company.id)).toEqual([]);

      // Tomorrow comes at midnight in Tashkent, five hours before it does in London.
      app.setNow(new Date("2026-11-26T18:59:00Z"));
      await refused(await putJson(app, "/api/rates", { currency: "UZS", day: TOMORROW, unitsPerUsd: "12650" }, company.admin), 400, "bad_request");
      app.setNow(new Date("2026-11-26T19:00:00Z"));
      expect((await putJson(app, "/api/rates", { currency: "UZS", day: TOMORROW, unitsPerUsd: "12650" }, company.admin)).status).toBe(200);
    });

    it("refuses a body with a field missing or one too many", async () => {
      const company = await newCompany();
      const good = { currency: "UZS", day: TODAY, unitsPerUsd: "12650" };

      for (const body of [{}, { currency: "UZS", day: TODAY }, { currency: "UZS", unitsPerUsd: "1" }, { day: TODAY, unitsPerUsd: "1" }, { ...good, source: "cbu" }, { ...good, companyId: 1 }, { ...good, createdBy: 1 }]) {
        await refused(await putJson(app, "/api/rates", body, company.admin), 400, "bad_request");
      }
      expect(await stored(company.id)).toEqual([]);
    });

    it("has no way to delete a rate", async () => {
      const company = await newCompany();
      await seed(company.id, "UZS", TODAY, "12650", "manual");

      for (const path of ["/api/rates", `/api/rates/UZS/${TODAY}`, `/api/rates?currency=UZS&day=${TODAY}`]) {
        const response = await fetch(`${app.baseUrl}${path}`, { method: "DELETE", headers: { cookie: company.admin } });
        expect(response.status, path).toBe(404);
      }
      expect(await stored(company.id)).toHaveLength(1);
    });
  });

  describe("POST /api/rates/reset", () => {
    it("puts the bank's rate of that day back in place of the one set by hand", async () => {
      const company = await newCompany();
      await putJson(app, "/api/rates", { currency: "RUB", day: YESTERDAY, unitsPerUsd: "90" }, company.admin);
      app.bank.answer(QUOTES);

      const response = await postJson(app, "/api/rates/reset", { currency: "RUB", day: YESTERDAY }, company.admin);

      expect(response.status).toBe(200);
      const rate = { currency: "RUB", unitsPerUsd: BY_BANK.RUB, day: YESTERDAY, source: "cbu" };
      expect(await response.json()).toEqual({ rate });
      // The bank was asked for that day, not for today.
      expect(app.bank.days).toEqual([YESTERDAY]);
      expect(await rateOf(company.admin, "RUB", YESTERDAY)).toEqual(rate);
      // Only that one row: the other currencies were not stored along the way, and nothing says "read from the bank".
      expect(await storedShort(company.id)).toEqual({ [`${YESTERDAY} RUB`]: `${BY_BANK.RUB} cbu` });
      expect(await fetches(company.id)).toBeUndefined();
      const changes = await history(company.id, `RUB:${YESTERDAY}`);
      expect(changes).toHaveLength(2);
      expect(changes[1]).toMatchObject({ user_id: String(company.adminUserId), before: { source: "manual", units_per_usd: 90 }, after: { source: "cbu", units_per_usd: 86.99539234 } });
    });

    it("answers bank_unavailable and keeps the rate set by hand when the bank cannot be read", async () => {
      const company = await newCompany();
      await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "90" }, company.admin);

      for (const arrange of [
        () => app.bank.down(),
        () => app.bank.respond(() => new Response("<html></html>", { status: 200 })),
        () => app.bank.answer({ RUB: "145.41" }),
        () => app.bank.respond(() => jsonResponse([])),
        // The bank answers, but lists no rouble.
        () => app.bank.answer({ USD: "12650.00", KZT: "26.22" }),
      ]) {
        arrange();
        await refused(await postJson(app, "/api/rates/reset", { currency: "RUB", day: TODAY }, company.admin), 502, "bank_unavailable");
      }
      expect(await storedShort(company.id)).toEqual({ [`${TODAY} RUB`]: "90.00000000 manual" });
    });

    it("gives a day that had no rate of its own the bank's", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);

      expect((await postJson(app, "/api/rates/reset", { currency: "KZT", day: "2026-11-10" }, company.admin)).status).toBe(200);

      expect(await storedShort(company.id)).toEqual({ "2026-11-10 KZT": `${BY_BANK.KZT} cbu` });
    });

    it("refuses the dollar, an unknown or switched-off currency, a day in the future and what is not a day, without asking the bank", async () => {
      const company = await newCompany();
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'KGS'", [company.id]);
      app.bank.answer(QUOTES);

      for (const body of [
        { currency: "USD", day: TODAY },
        { currency: "KGS", day: TODAY },
        { currency: "XXX", day: TODAY },
        { currency: "rub", day: TODAY },
        { currency: "RUB", day: TOMORROW },
        { currency: "RUB", day: "2026-02-30" },
        { currency: "RUB", day: "yesterday" },
        { currency: "RUB" },
        { day: TODAY },
        {},
        { currency: "RUB", day: TODAY, unitsPerUsd: "90" },
      ]) {
        await refused(await postJson(app, "/api/rates/reset", body, company.admin), 400, "bad_request");
      }
      expect(app.bank.days).toEqual([]);
      expect(await stored(company.id)).toEqual([]);
    });
  });

  describe("POST /api/rates/refresh", () => {
    it("reads today's rates from the bank now and answers with the list, in the name of the admin", async () => {
      const company = await newCompany();
      await seed(company.id, "UZS", YESTERDAY, "12640");
      app.bank.answer(QUOTES);

      const response = await postJson(app, "/api/rates/refresh", undefined, company.admin);

      expect(response.status).toBe(200);
      const body: RatesBody = await response.json();
      expect(body).toEqual({
        day: TODAY,
        stale: false,
        lastFetchedAt: NOON.toISOString(),
        rates: CURRENCIES.map((currency) => ({ currency, unitsPerUsd: BY_BANK[currency], day: TODAY, source: "cbu" })),
      });
      expect(await ratesOf(company.admin)).toEqual(body);
      expect(app.bank.days).toEqual([TODAY]);
      const rows = (await stored(company.id)).filter((row) => row.day === TODAY);
      expect(rows).toHaveLength(6);
      for (const row of rows) expect(row).toMatchObject({ created_by: String(company.adminUserId), updated_by: String(company.adminUserId) });
      const todays = (await history(company.id)).filter((row) => row.row_id.endsWith(TODAY));
      expect(todays.map((row) => row.user_id)).toEqual(Array(6).fill(String(company.adminUserId)));
    });

    it("keeps a rate set by hand for today", async () => {
      const company = await newCompany();
      await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "12700" }, company.admin);
      app.bank.answer(QUOTES);

      const body: RatesBody = await (await postJson(app, "/api/rates/refresh", undefined, company.admin)).json();

      expect(body.rates[0]).toEqual({ currency: "UZS", unitsPerUsd: "12700.00000000", day: TODAY, source: "manual" });
      expect(body.rates[5]).toEqual({ currency: "RUB", unitsPerUsd: BY_BANK.RUB, day: TODAY, source: "cbu" });
    });

    it.each([
      ["cannot be reached", () => app.bank.down()],
      ["answers with a page of HTML", () => app.bank.respond(() => new Response("<!DOCTYPE html><title>502 Bad Gateway</title>", { status: 200, headers: { "content-type": "text/html" } }))],
      ["lists no dollar", () => app.bank.answer({ RUB: "145.41", KZT: "26.22" })],
      ["answers with an error", () => app.bank.respond(() => new Response("Bad Gateway", { status: 502 }))],
    ])("answers bank_unavailable and changes nothing when the bank %s", async (_what, arrange) => {
      const company = await newCompany();
      await seed(company.id, "UZS", YESTERDAY, "12640");
      const before = await ratesOf(company.admin);
      arrange();

      await refused(await postJson(app, "/api/rates/refresh", undefined, company.admin), 502, "bank_unavailable");

      expect(await ratesOf(company.admin)).toEqual(before);
      expect(await stored(company.id)).toHaveLength(1);
    });

    it("answers with a machine code and no word of what went wrong inside", async () => {
      const company = await newCompany();
      app.bank.respond(() => {
        throw new Error("getaddrinfo ENOTFOUND cbu.uz");
      });

      const response = await postJson(app, "/api/rates/refresh", undefined, company.admin);

      expect(await response.text()).toBe('{"error":"bank_unavailable"}');
    });
  });

  describe("who may do what", () => {
    let company: Company;
    let cookies: Record<"admin" | "owner" | "driver" | "office", string>;
    const writes = (cookie?: string) => [
      () => putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "13000" }, cookie),
      () => postJson(app, "/api/rates/reset", { currency: "UZS", day: TODAY }, cookie),
      () => postJson(app, "/api/rates/refresh", undefined, cookie),
      // Bad input from someone who may not ask at all is still refused as such: nothing about the route is told.
      () => putJson(app, "/api/rates", { nonsense: true }, cookie),
    ];

    beforeAll(async () => {
      company = await newCompany();
      cookies = { admin: company.admin, owner: await member(company, "owner"), driver: await member(company, "driver"), office: await member(company, "office") };
      await seed(company.id, "UZS", TODAY, "12650");
    });

    it("the admin reads and changes the rates", async () => {
      app.bank.answer(QUOTES);

      expect((await get(app, "/api/rates", cookies.admin)).status).toBe(200);
      expect((await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "12660" }, cookies.admin)).status).toBe(200);
      expect((await postJson(app, "/api/rates/reset", { currency: "UZS", day: TODAY }, cookies.admin)).status).toBe(200);
      expect((await postJson(app, "/api/rates/refresh", undefined, cookies.admin)).status).toBe(200);
    });

    it("the owner reads the rates and changes nothing", async () => {
      app.bank.answer({ ...QUOTES, USD: "13000.00" });
      const before = await ratesOf(cookies.admin);

      expect(await ratesOf(cookies.owner)).toEqual(before);
      expect((await ratesOf(cookies.owner, YESTERDAY)).day).toBe(YESTERDAY);
      for (const write of writes(cookies.owner)) await refused(await write(), 403, "forbidden");

      expect(await ratesOf(cookies.admin)).toEqual(before);
      expect(app.bank.days).toEqual([]);
    });

    it.each(["driver", "office"] as const)("a member with the role %s neither reads nor changes the rates", async (role) => {
      app.bank.answer({ ...QUOTES, USD: "13000.00" });
      const before = await ratesOf(cookies.admin);

      await refused(await get(app, "/api/rates", cookies[role]), 403, "forbidden");
      await refused(await get(app, `/api/rates?day=${YESTERDAY}`, cookies[role]), 403, "forbidden");
      await refused(await get(app, "/api/rates?day=nonsense", cookies[role]), 403, "forbidden");
      for (const write of writes(cookies[role])) await refused(await write(), 403, "forbidden");

      expect(await ratesOf(cookies.admin)).toEqual(before);
      expect(app.bank.days).toEqual([]);
    });

    it("nobody gets or changes anything without signing in", async () => {
      app.bank.answer({ ...QUOTES, USD: "13000.00" });
      const before = await ratesOf(cookies.admin);

      await refused(await get(app, "/api/rates"), 401, "unauthorized");
      for (const write of writes()) await refused(await write(), 401, "unauthorized");
      for (const write of writes("safar_session=not-a-session")) await refused(await write(), 401, "unauthorized");

      expect(await ratesOf(cookies.admin)).toEqual(before);
      expect(app.bank.days).toEqual([]);
    });

    it("an admin whose access was taken away changes nothing more", async () => {
      const second = await member(company, "admin");
      const userId = (await (await get(app, "/api/me", second)).json()).user.id;
      await app.query("UPDATE memberships SET is_active = false WHERE company_id = $1 AND user_id = $2", [company.id, userId]);

      for (const write of writes(second)) await refused(await write(), 401, "unauthorized");
    });

    it("a request from another site is refused, as every request that changes something is", async () => {
      const response = await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "13000" }, cookies.admin, { origin: "https://evil.example" });

      await refused(response, 403, "forbidden");
    });
  });

  describe("two companies", () => {
    it("never see or change each other's rates", async () => {
      const first = await newCompany("First");
      const second = await newCompany("Second");
      await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "12700" }, first.admin);

      // The second company has no rate of its own to show, and what it sets is its own.
      expect(await rateOf(second.admin, "UZS")).toEqual({ currency: "UZS", unitsPerUsd: null, day: null, source: null });
      expect((await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "13100" }, second.admin)).status).toBe(200);
      expect(await rateOf(first.admin, "UZS")).toMatchObject({ unitsPerUsd: "12700.00000000", source: "manual" });
      expect(await rateOf(second.admin, "UZS")).toMatchObject({ unitsPerUsd: "13100.00000000", source: "manual" });

      // Its refresh and its reset store for itself alone.
      app.bank.answer(QUOTES);
      expect((await postJson(app, "/api/rates/refresh", undefined, second.admin)).status).toBe(200);
      expect((await postJson(app, "/api/rates/reset", { currency: "UZS", day: TODAY }, second.admin)).status).toBe(200);
      expect(await storedShort(first.id)).toEqual({ [`${TODAY} UZS`]: "12700.00000000 manual" });
      expect(await stored(second.id)).toHaveLength(6);
      expect(await rateOf(second.admin, "UZS")).toMatchObject({ unitsPerUsd: BY_BANK.UZS, source: "cbu" });
      expect(await ratesOf(first.admin)).toMatchObject({ stale: true, lastFetchedAt: null });
      expect(await ratesOf(second.admin)).toMatchObject({ stale: false });

      // And the history of each names its own admin only.
      expect(new Set((await history(first.id)).map((row) => row.user_id))).toEqual(new Set([String(first.adminUserId)]));
      expect(new Set((await history(second.id)).map((row) => row.user_id))).toEqual(new Set([String(second.adminUserId)]));
    });

    it("each works with its own currencies: one that switched a currency off does not take it from the other", async () => {
      const first = await newCompany("First");
      const second = await newCompany("Second");
      await app.query("UPDATE company_currencies SET is_active = false WHERE company_id = $1 AND currency_code = 'RUB'", [first.id]);

      await refused(await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "90" }, first.admin), 400, "bad_request");
      expect((await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "90" }, second.admin)).status).toBe(200);
      expect((await ratesOf(first.admin)).rates.map((rate) => rate.currency)).not.toContain("RUB");
      expect(await stored(first.id)).toEqual([]);
    });
  });

  describe("the database", () => {
    let company: Company;
    let other: Company;
    const INSERT = "INSERT INTO rates (company_id, currency_code, day, units_per_usd, source)";

    beforeAll(async () => {
      company = await newCompany();
      other = await newCompany("Other");
      // A currency of the world's list that the first company was never given; the other one has it.
      await app.query("DELETE FROM company_currencies WHERE company_id = $1 AND currency_code = 'BYN'", [company.id]);
    });

    it("refuses a rate of the dollar: it is 1 by definition", async () => {
      expect(await rejected(`${INSERT} VALUES ($1, 'USD', $2, 1, 'manual')`, [company.id, TODAY])).toEqual({ code: CHECK, constraint: "rates_not_usd_check" });
      expect(await rejected(`${INSERT} VALUES ($1, 'USD', $2, 1.02, 'cbu')`, [company.id, TODAY])).toEqual({ code: CHECK, constraint: "rates_not_usd_check" });
      // Nor by renaming a row.
      await pool.query(`${INSERT} VALUES ($1, 'KGS', '2026-01-05', 87, 'cbu')`, [company.id]);
      expect(await rejected("UPDATE rates SET currency_code = 'USD' WHERE company_id = $1 AND currency_code = 'KGS'", [company.id])).toEqual({ code: CHECK, constraint: "rates_not_usd_check" });
    });

    it("refuses a rate of zero or less, and a row without a rate", async () => {
      for (const rate of ["0", "-1", "-0.00000001", "0.000000001"]) {
        expect(await rejected(`${INSERT} VALUES ($1, 'UZS', $2, $3, 'manual')`, [company.id, TODAY, rate]), rate).toEqual({ code: CHECK, constraint: "rates_units_per_usd_check" });
      }
      expect((await rejected(`${INSERT} VALUES ($1, 'UZS', $2, NULL, 'manual')`, [company.id, TODAY])).code).toBe(NOT_NULL);
      // More than the column holds is an error, never a silent cut.
      expect((await rejected(`${INSERT} VALUES ($1, 'UZS', $2, 1000000000000, 'manual')`, [company.id, TODAY])).code).toBe("22003");
      await pool.query(`${INSERT} VALUES ($1, 'UZS', '2026-01-05', 12000, 'cbu')`, [company.id]);
      expect(await rejected("UPDATE rates SET units_per_usd = 0 WHERE company_id = $1 AND currency_code = 'UZS'", [company.id])).toEqual({ code: CHECK, constraint: "rates_units_per_usd_check" });
    });

    it("refuses a currency that is not enabled for the company, and a company or a currency that is not there", async () => {
      expect(await rejected(`${INSERT} VALUES ($1, 'BYN', $2, 3.17, 'cbu')`, [company.id, TODAY])).toEqual({ code: FOREIGN_KEY, constraint: "rates_currency_fkey" });
      expect(await rejected(`${INSERT} VALUES ($1, 'XXX', $2, 5, 'cbu')`, [company.id, TODAY])).toEqual({ code: FOREIGN_KEY, constraint: "rates_currency_fkey" });
      expect((await rejected(`${INSERT} VALUES (999999, 'UZS', $1, 12650, 'cbu')`, [TODAY])).code).toBe(FOREIGN_KEY);
      expect((await rejected(`${INSERT} VALUES (NULL, 'UZS', $1, 12650, 'cbu')`, [TODAY])).code).toBe(NOT_NULL);
      // Enabled for one company is not enabled for the other.
      expect((await rejected(`${INSERT} VALUES ($1, 'BYN', $2, 3.17, 'cbu')`, [other.id, TODAY])).code).toBe("accepted");
      expect(await rejected(`${INSERT} VALUES ($1, 'BYN', $2, 3.17, 'cbu')`, [company.id, TODAY])).toEqual({ code: FOREIGN_KEY, constraint: "rates_currency_fkey" });
      // A rate cannot be moved to a company that does not have its currency, nor renamed into such a currency.
      expect(await rejected("UPDATE rates SET company_id = $1 WHERE company_id = $2 AND currency_code = 'BYN'", [company.id, other.id])).toEqual({ code: FOREIGN_KEY, constraint: "rates_currency_fkey" });
      await pool.query(`${INSERT} VALUES ($1, 'CNY', '2026-01-05', 7, 'cbu')`, [company.id]);
      expect(await rejected("UPDATE rates SET currency_code = 'BYN' WHERE company_id = $1 AND currency_code = 'CNY'", [company.id])).toEqual({ code: FOREIGN_KEY, constraint: "rates_currency_fkey" });
      // And the currency of a rate cannot be taken from under it.
      expect((await rejected("DELETE FROM company_currencies WHERE company_id = $1 AND currency_code = 'BYN'", [other.id])).code).toBe(FOREIGN_KEY);
    });

    it("refuses a source it does not know, a second rate of one currency on one day, and a row without a day", async () => {
      expect(await rejected(`${INSERT} VALUES ($1, 'KZT', $2, 480, 'guess')`, [company.id, TODAY])).toEqual({ code: CHECK, constraint: "rates_source_check" });
      expect((await rejected(`${INSERT} VALUES ($1, 'KZT', $2, 480, NULL)`, [company.id, TODAY])).code).toBe(NOT_NULL);
      expect((await rejected(`${INSERT} VALUES ($1, 'KZT', NULL, 480, 'cbu')`, [company.id])).code).toBe(NOT_NULL);
      await pool.query(`${INSERT} VALUES ($1, 'KZT', $2, 480, 'cbu')`, [company.id, TODAY]);
      expect(await rejected(`${INSERT} VALUES ($1, 'KZT', $2, 481, 'manual')`, [company.id, TODAY])).toEqual({ code: UNIQUE, constraint: "rates_pkey" });
      // Another day, another company: accepted.
      expect((await rejected(`${INSERT} VALUES ($1, 'KZT', $2, 481, 'manual')`, [company.id, YESTERDAY])).code).toBe("accepted");
      expect((await rejected(`${INSERT} VALUES ($1, 'KZT', $2, 481, 'manual')`, [other.id, TODAY])).code).toBe("accepted");
    });

    it("refuses an author or an editor who is not a member of the company", async () => {
      expect(await rejected(`INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, created_by) VALUES ($1, 'CNY', $2, 7, 'manual', $3)`, [company.id, TODAY, other.adminUserId])).toEqual({
        code: FOREIGN_KEY,
        constraint: "rates_created_by_fkey",
      });
      expect(await rejected(`INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, updated_by) VALUES ($1, 'CNY', $2, 7, 'manual', $3)`, [company.id, TODAY, other.adminUserId])).toEqual({
        code: FOREIGN_KEY,
        constraint: "rates_updated_by_fkey",
      });
      expect(
        (await rejected(`INSERT INTO rates (company_id, currency_code, day, units_per_usd, source, created_by, updated_by) VALUES ($1, 'CNY', $2, 7, 'manual', $3, $3)`, [company.id, TODAY, company.adminUserId])).code,
      ).toBe("accepted");
    });

    it("keeps eight digits after the point, exactly", async () => {
      await pool.query(`${INSERT} VALUES ($1, 'RUB', $2, '3.16731432', 'cbu')`, [company.id, TODAY]);
      await pool.query(`${INSERT} VALUES ($1, 'RUB', $2, '123456789012.12345678', 'cbu')`, [company.id, YESTERDAY]);

      expect((await pool.query("SELECT units_per_usd::text AS rate FROM rates WHERE company_id = $1 AND currency_code = 'RUB' ORDER BY day", [company.id])).rows).toEqual([
        { rate: "123456789012.12345678" },
        { rate: "3.16731432" },
      ]);
    });

    it("keeps one note per company of when its rates were read, and an error only together with its moment", async () => {
      const fresh = await newCompany();
      const FETCH = "INSERT INTO rate_fetches (company_id, last_fetched_at, last_error, last_error_at)";

      expect((await rejected(`${FETCH} VALUES (999999, now(), NULL, NULL)`)).code).toBe(FOREIGN_KEY);
      expect(await rejected(`${FETCH} VALUES ($1, NULL, 'timeout', NULL)`, [fresh.id])).toEqual({ code: CHECK, constraint: "rate_fetches_error_check" });
      expect(await rejected(`${FETCH} VALUES ($1, NULL, NULL, now())`, [fresh.id])).toEqual({ code: CHECK, constraint: "rate_fetches_error_check" });
      expect((await rejected(`${FETCH} VALUES ($1, now(), 'timeout', now())`, [fresh.id])).code).toBe("accepted");
      expect(await rejected(`${FETCH} VALUES ($1, now(), NULL, NULL)`, [fresh.id])).toEqual({ code: UNIQUE, constraint: "rate_fetches_pkey" });
    });
  });

  describe("the history of changes", () => {
    it("names the admin who set a rate by hand and who put the bank's back, with the rate before and after", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);

      await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "90" }, company.admin);
      await putJson(app, "/api/rates", { currency: "RUB", day: TODAY, unitsPerUsd: "91.5" }, company.admin);
      await postJson(app, "/api/rates/reset", { currency: "RUB", day: TODAY }, company.admin);

      const rows = await history(company.id);
      expect(rows.map((row) => row.row_id)).toEqual(Array(3).fill(`RUB:${TODAY}`));
      expect(rows.map((row) => row.user_id)).toEqual(Array(3).fill(String(company.adminUserId)));
      expect(rows[0]).toMatchObject({ before: null, after: { company_id: company.id, currency_code: "RUB", day: TODAY, units_per_usd: 90, source: "manual", created_by: company.adminUserId } });
      expect(rows[1]).toMatchObject({ before: { units_per_usd: 90, source: "manual" }, after: { units_per_usd: 91.5, source: "manual" } });
      expect(rows[2]).toMatchObject({ before: { units_per_usd: 91.5, source: "manual" }, after: { units_per_usd: 86.99539234, source: "cbu" } });
    });

    it("names nobody for what the system stored, and the admin for what the admin's refresh stored", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);

      await refreshCompanyRates(pool, company.id, YESTERDAY, app.bank.fetch, NOON);
      await postJson(app, "/api/rates/refresh", undefined, company.admin);

      const rows = await history(company.id);
      expect(rows).toHaveLength(12);
      expect(rows.filter((row) => row.row_id.endsWith(YESTERDAY)).map((row) => row.user_id)).toEqual(Array(6).fill(null));
      expect(rows.filter((row) => row.row_id.endsWith(TODAY)).map((row) => row.user_id)).toEqual(Array(6).fill(String(company.adminUserId)));
      expect(rows.every((row) => row.before === null && row.after?.source === "cbu")).toBe(true);
    });

    it("keeps nothing of a change that changed nothing, or of one that was refused", async () => {
      const company = await newCompany();
      await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "12700" }, company.admin);
      const before = { rows: await stored(company.id), history: await history(company.id) };
      expect(before.history).toHaveLength(1);

      app.setNow(new Date(NOON.getTime() + 60_000));
      // The same rate again, written another way.
      expect((await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "12700.000" }, company.admin)).status).toBe(200);
      await putJson(app, "/api/rates", { currency: "UZS", day: TODAY, unitsPerUsd: "0" }, company.admin);
      await putJson(app, "/api/rates", { currency: "USD", day: TODAY, unitsPerUsd: "1" }, company.admin);
      await postJson(app, "/api/rates/reset", { currency: "UZS", day: TODAY }, company.admin);

      expect(await stored(company.id)).toEqual(before.rows);
      expect(await history(company.id)).toEqual(before.history);
    });
  });

  describe("the background refresh", () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const until = async (condition: () => boolean | Promise<boolean>, what: string) => {
      const deadline = Date.now() + 5_000;
      while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`Waited five seconds for ${what}`);
        await wait(10);
      }
    };

    it("does not run under a test that did not ask for it: the bank is never asked", async () => {
      const company = await newCompany();
      app.bank.answer(QUOTES);

      await wait(150);

      expect(app.bank.days).toEqual([]);
      expect(await stored(company.id)).toEqual([]);
    });

    it("does not fire while it waits its five seconds, and is gone when the app closes", async () => {
      const other = await startTestApp({ ratesAutoRefresh: true });
      try {
        await other.admin.createCompany("Waiting");
        other.bank.answer(QUOTES);
        await wait(150);
        expect(other.bank.days).toEqual([]);
      } finally {
        const started = Date.now();
        await other.close();
        expect(Date.now() - started).toBeLessThan(3_000);
      }
      await wait(100);
      expect(other.bank.days).toEqual([]);
    });

    it("stores today's rates of every company shortly after the start and again on every turn, as the system", async () => {
      const other = await startTestApp({ ratesAutoRefresh: { firstAfterMs: 30, everyMs: 60 } });
      try {
        other.setNow(NOON);
        const first = await other.admin.createCompany("First");
        const second = await other.admin.createCompany("Second");
        other.bank.answer(QUOTES);

        const count = async (day: string) => (await other.query<{ n: number }>("SELECT count(*)::int AS n FROM rates WHERE day = $1", [day]))[0]!.n;
        await until(async () => (await count(TODAY)) === 12, "the rates of both companies");

        const rows = await other.query<{ company_id: string; created_by: string | null; source: string }>("SELECT DISTINCT company_id, created_by, source FROM rates ORDER BY company_id");
        expect(rows).toEqual([
          { company_id: String(first.id), created_by: null, source: "cbu" },
          { company_id: String(second.id), created_by: null, source: "cbu" },
        ]);
        expect(new Set(other.bank.days)).toEqual(new Set([TODAY]));

        // The next day by the clock of the app: the next turn stores that day's.
        other.setNow(new Date(NOON.getTime() + 24 * 60 * 60 * 1000));
        await until(async () => (await count(TOMORROW)) === 12, "the rates of the next day");
        expect(await count(TODAY)).toBe(12);
      } finally {
        await other.close();
      }
    });

    it("logs a failure in one line without a stack, goes on serving, and tries again on the next turn", async () => {
      const lines: Array<Record<string, unknown>> = [];
      const logStream = new Writable({
        write(chunk: Buffer, _encoding, done) {
          for (const line of chunk.toString().split("\n").filter(Boolean)) lines.push(JSON.parse(line));
          done();
        },
      });
      const other = await startTestApp({ ratesAutoRefresh: { firstAfterMs: 20, everyMs: 40 }, logStream });
      try {
        other.setNow(NOON);
        const company = await other.admin.createCompany("Unlucky");
        const failures = () => lines.filter((line) => line.msg === "Rates: the bank's rates were not refreshed");
        // The bank is down, then answers with a page instead of rates.
        await until(() => failures().some((line) => line.reason === "unreachable"), "the first failure in the log");
        other.bank.respond(() => new Response("<html>502</html>", { status: 200 }));
        await until(() => failures().some((line) => line.reason === "not_json"), "the second failure in the log");

        for (const line of failures()) {
          expect(line.level).toBe(40);
          expect(Object.keys(line).sort()).toEqual(["hostname", "level", "msg", "pid", "reason", "time"]);
          expect(JSON.stringify(line)).not.toMatch(/stack|\bat \w|Error:/);
        }
        expect(lines.filter((line) => Number(line.level) >= 50)).toEqual([]);
        // The server is alive, and the failure is remembered for the company.
        expect((await get(other, "/api/health")).status).toBe(200);
        expect((await other.query<{ last_error: string }>("SELECT last_error FROM rate_fetches WHERE company_id = $1", [company.id]))[0]?.last_error).toBe("not_json");

        // The bank is back: the next turn stores the rates.
        other.bank.answer(QUOTES);
        await until(async () => (await other.query("SELECT 1 FROM rates WHERE company_id = $1", [company.id])).length === 6, "the rates after the bank came back");
      } finally {
        await other.close();
      }
      const asked = other.bank.days.length;
      await wait(150);
      expect(other.bank.days.length).toBe(asked);
    });

    it("survives a database that is gone: the failure is a line in the log", async () => {
      const warnings: Array<{ details: object; message: string }> = [];
      const broken = new pg.Pool({ connectionString: "postgres://nobody:nothing@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
      broken.on("error", () => {});
      const refresh = startRatesRefresh({
        pool: broken,
        fetchImpl: app.bank.fetch,
        now: () => NOON,
        timeZone: "Asia/Tashkent",
        log: { warn: (details, message) => warnings.push({ details, message }) },
        firstAfterMs: 10,
        everyMs: 10_000,
      });
      try {
        await until(() => warnings.length > 0, "the failure in the log");
        expect(warnings[0]!.message).toBe("Rates: the bank's rates were not refreshed");
        expect(Object.keys(warnings[0]!.details)).toEqual(["reason"]);
        expect(app.bank.days).toEqual([]);
      } finally {
        await refresh.stop();
        await broken.end();
      }
    });

    it("gives up a request that is under way when the app closes, instead of waiting for the bank", async () => {
      // The first turn may come before the company is there, and has nothing to ask the bank for: the next one asks.
      const other = await startTestApp({ ratesAutoRefresh: { firstAfterMs: 10, everyMs: 40 } });
      let asked = false;
      let aborted = false;
      try {
        await other.admin.createCompany("Closing");
        // A bank that never answers.
        other.bank.respond(
          (_day, init) =>
            new Promise<Response>((_resolve, reject) => {
              asked = true;
              init?.signal?.addEventListener("abort", () => {
                aborted = true;
                reject(new Error("aborted"));
              });
            }),
        );
        await until(() => asked, "the request to the bank");
      } finally {
        const started = Date.now();
        await other.close();
        expect(Date.now() - started).toBeLessThan(3_000);
      }
      expect(aborted).toBe(true);
    });

    it("does not hold the process open: a program that starts the app and does nothing more ends by itself", () => {
      const serverDir = fileURLToPath(new URL("../", import.meta.url));

      const run = spawnSync(process.execPath, ["--import", "tsx", "test/helpers/idle-app.ts"], {
        cwd: serverDir,
        env: { ...process.env, DATABASE_URL: app.appDatabaseUrl },
        encoding: "utf8",
        // With a timer that held the process, it would sit here until killed: the refresh comes every three hours.
        timeout: 20_000,
      });

      expect(run.stderr).toBe("");
      expect(run.stdout).toBe("ready\n");
      expect(run.status).toBe(0);
      expect(run.signal).toBeNull();
    }, 30_000);
  });
});
