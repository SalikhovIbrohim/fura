import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { businessDay, isDay, isTimeZone } from "../src/days.js";
import { BANK_BODY_LIMIT, BankError, bankUrl, divide, fetchBankRates, formatScaled, parseBankRates, parseDecimal, parseRate } from "../src/rates.js";
import { bankList, bankStub, jsonResponse } from "./helpers/bank.js";

/** The code of the BankError a call fails with, or what it gave. */
const failure = async (work: () => unknown): Promise<unknown> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BankError) return error.code;
    throw error;
  }
};

describe("exact decimals", () => {
  it("reads a plain decimal text, digit by digit", () => {
    expect(parseDecimal("145.41")).toEqual({ digits: 14541n, scale: 2 });
    expect(parseDecimal("10")).toEqual({ digits: 10n, scale: 0 });
    expect(parseDecimal("0.06")).toEqual({ digits: 6n, scale: 2 });
    expect(parseDecimal("12017.70")).toEqual({ digits: 1201770n, scale: 2 });
  });

  it("takes nothing else for a number", () => {
    for (const text of ["", " ", "-1", "+1", "1e3", "1,5", "1.", ".5", "1.2.3", "abc", "NaN", "Infinity", "0x10", " 1", "1 "]) {
      expect(parseDecimal(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("divides to a given number of places and rounds the last one half up", () => {
    const d = (text: string) => parseDecimal(text)!;
    // 1/3 = 0.333..., 2/3 = 0.666...7
    expect(formatScaled(divide(d("1"), d("3"), 8), 8)).toBe("0.33333333");
    expect(formatScaled(divide(d("2"), d("3"), 8), 8)).toBe("0.66666667");
    // Exact quotients keep their zeros.
    expect(formatScaled(divide(d("1"), d("16"), 8), 8)).toBe("0.06250000");
    expect(formatScaled(divide(d("12650.00"), d("1"), 8), 8)).toBe("12650.00000000");
    // Exactly half of the last place goes up; a hair less goes down.
    expect(formatScaled(divide(d("1.000000005"), d("1"), 8), 8)).toBe("1.00000001");
    expect(formatScaled(divide(d("1.0000000049"), d("1"), 8), 8)).toBe("1.00000000");
    expect(formatScaled(divide(d("0.000000125"), d("10"), 8), 8)).toBe("0.00000001");
    expect(formatScaled(divide(d("1"), d("3"), 0), 0)).toBe("0");
    expect(formatScaled(divide(d("5"), d("2"), 0), 0)).toBe("3");
  });

  it("is right where floating point is not", () => {
    const d = (text: string) => parseDecimal(text)!;
    // As a JavaScript number 1.000000005 is a hair under the half, and rounds down.
    expect((1.000000005).toFixed(8)).toBe("1.00000000");
    expect(formatScaled(divide(d("1.000000005"), d("1"), 8), 8)).toBe("1.00000001");
    // Twenty significant digits, where a number keeps sixteen.
    expect(formatScaled(divide(d("123456789012.12345678"), d("1"), 8), 8)).toBe("123456789012.12345678");
    expect(formatScaled(divide(d("999999999999.999999985"), d("1"), 8), 8)).toBe("999999999999.99999999");
  });
});

describe("a rate typed by a person", () => {
  it("is a positive decimal with at most eight digits after the point, given back with eight", () => {
    expect(parseRate("12650")).toBe("12650.00000000");
    expect(parseRate("12650.5")).toBe("12650.50000000");
    expect(parseRate("0.00000001")).toBe("0.00000001");
    expect(parseRate("86.99539234")).toBe("86.99539234");
    expect(parseRate("007.50")).toBe("7.50000000");
    expect(parseRate("999999999999.99999999")).toBe("999999999999.99999999");
  });

  it("is nothing else", () => {
    for (const text of ["", "0", "0.0", "0.00000000", "-1", "+1", "1e3", "12 650", "12,5", "1.", ".5", "abc", "1.123456789", "0.000000001", "1234567890123", "NaN", "12650.00 "]) {
      expect(parseRate(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("the bank's list as rates to the dollar", () => {
  const DAY = "2026-11-26";

  it("counts every currency through the soum, exactly, to eight places", () => {
    // A dollar is 12 650 soums. By hand, with long division:
    //   RUB: 12650 / 145.41                 = 86.995392338903...  -> 86.99539234
    //   KZT: 12650 / 26.22                  = 482.456140350877... -> 482.45614035
    //   CNY: 12650 / 1806.01                = 7.004390894845...   -> 7.00439089
    const rates = parseBankRates(DAY, bankList(DAY, { USD: "12650.00", RUB: "145.41", KZT: "26.22", CNY: "1806.01", EUR: "13890.11" }));

    expect(rates.day).toBe(DAY);
    expect(rates.publishedOn).toBe(DAY);
    expect(Object.fromEntries(rates.unitsPerUsd)).toEqual({
      UZS: "12650.00000000",
      RUB: "86.99539234",
      KZT: "482.45614035",
      CNY: "7.00439089",
      // 12650 / 13890.11 = 0.910719929503...
      EUR: "0.91071993",
    });
  });

  it("divides by the nominal: a rate given for 10 or for 100 units", () => {
    //   KGS, 10 units for 1373.90:   12650 / 137.390  = 92.073658927141... -> 92.07365893
    //   BYN, 100 units for 399392:   12650 / 3993.92  = 3.167314317762...  -> 3.16731432
    //   IDR, 10 units for 6.57:      12017.70 / 0.657 = 18291.780821917... -> 18291.78082192
    //   IRR, 10 units for 0.06:      12017.70 / 0.006 = 2002950 exactly
    const first = parseBankRates(DAY, bankList(DAY, { USD: "12650.00", KGS: { rate: "1373.90", nominal: "10" }, BYN: { rate: "399392.00", nominal: "100" } }));
    expect(Object.fromEntries(first.unitsPerUsd)).toEqual({ UZS: "12650.00000000", KGS: "92.07365893", BYN: "3.16731432" });

    const second = parseBankRates(DAY, bankList(DAY, { USD: "12017.70", IDR: { rate: "6.57", nominal: "10" }, IRR: { rate: "0.06", nominal: "10" } }));
    expect(Object.fromEntries(second.unitsPerUsd)).toEqual({ UZS: "12017.70000000", IDR: "18291.78082192", IRR: "2002950.00000000" });
  });

  it("divides by the nominal of the dollar too", () => {
    // 10 dollars for 120 177 soums is the same dollar as 1 for 12 017.70: 12017.70 / 146.39 = 82.093722248787... -> 82.09372225
    const rates = parseBankRates(DAY, bankList(DAY, { USD: { rate: "120177.00", nominal: "10" }, RUB: "146.39" }));

    expect(Object.fromEntries(rates.unitsPerUsd)).toEqual({ UZS: "12017.70000000", RUB: "82.09372225" });
  });

  it("rounds half up at the eighth place", () => {
    // 1.000000005 soums for a dollar, 1 soum for a unit: exactly half of the eighth place.
    expect(parseBankRates(DAY, bankList(DAY, { USD: "1.000000005", AAA: "1" })).unitsPerUsd.get("AAA")).toBe("1.00000001");
    expect(parseBankRates(DAY, bankList(DAY, { USD: { rate: "10.00000005", nominal: "10" }, AAA: "1" })).unitsPerUsd.get("AAA")).toBe("1.00000001");
    expect(parseBankRates(DAY, bankList(DAY, { USD: "1.0000000049", AAA: "1" })).unitsPerUsd.get("AAA")).toBe("1.00000000");
    // 2/3 and 1/3.
    expect(parseBankRates(DAY, bankList(DAY, { USD: "2", AAA: "3" })).unitsPerUsd.get("AAA")).toBe("0.66666667");
    expect(parseBankRates(DAY, bankList(DAY, { USD: "1", AAA: "3" })).unitsPerUsd.get("AAA")).toBe("0.33333333");
  });

  it("takes the rates of an earlier day for the day asked for: the bank repeats the last ones on a weekend", () => {
    const rates = parseBankRates("2026-11-29", bankList("2026-11-27", { USD: "12650.00", RUB: "145.41" }));

    expect(rates).toMatchObject({ day: "2026-11-29", publishedOn: "2026-11-27" });
    expect(rates.unitsPerUsd.get("RUB")).toBe("86.99539234");
  });

  it("leaves out a currency priced at zero or beyond what a rate holds, and keeps the others", () => {
    const rates = parseBankRates(
      DAY,
      bankList(DAY, {
        USD: "12650.00",
        AAA: "0",
        BBB: "0.00",
        CCC: { rate: "1", nominal: "0" },
        // 12650 / 0.00000001 has thirteen digits before the point: one more than the column holds.
        DDD: "0.00000001",
        // 12650 / 9999999999999 rounds to zero at the eighth place, and a rate is more than zero.
        EEE: "9999999999999",
        RUB: "145.41",
      }),
    );

    expect([...rates.unitsPerUsd.keys()].sort()).toEqual(["RUB", "UZS"]);
  });

  it("keeps the soum its own: a line for it in the bank's list changes nothing", () => {
    const rates = parseBankRates(DAY, bankList(DAY, { USD: "12650.00", UZS: "5" }));

    expect(Object.fromEntries(rates.unitsPerUsd)).toEqual({ UZS: "12650.00000000" });
  });

  it("refuses a list without the dollar", async () => {
    expect(() => parseBankRates(DAY, bankList(DAY, { RUB: "145.41", KZT: "26.22" }))).toThrow(BankError);
    expect(await failure(() => parseBankRates(DAY, bankList(DAY, { RUB: "145.41", KZT: "26.22" })))).toBe("no_usd");
  });

  it("refuses an empty list: the bank has no rates of that day", async () => {
    expect(await failure(() => parseBankRates(DAY, []))).toBe("no_data");
  });

  it("refuses rates dated later than the day asked for", async () => {
    expect(await failure(() => parseBankRates(DAY, bankList("2026-11-27", { USD: "12650.00" })))).toBe("wrong_day");
  });

  it("refuses a list in which any currency is dated later than the day asked for, the dollar's own date being right", async () => {
    const mixed = [...bankList(DAY, { USD: "12650.00", KZT: "26.22" }), ...bankList("2026-11-27", { RUB: "145.41" })];

    expect(await failure(() => parseBankRates(DAY, mixed))).toBe("wrong_day");
    // A line dated earlier is the last rate the bank has of that currency: it stands.
    const older = [...bankList(DAY, { USD: "12650.00" }), ...bankList("2026-11-20", { RUB: "145.41" })];
    expect(parseBankRates(DAY, older).unitsPerUsd.get("RUB")).toBe("86.99539234");
  });

  it("refuses everything that is not the list the bank publishes", async () => {
    const good = bankList(DAY, { USD: "12650.00", RUB: "145.41" }) as Array<Record<string, unknown>>;
    const withLine = (change: Record<string, unknown>) => [good[0], { ...good[1], ...change }];
    const bad: unknown[] = [
      null,
      "rates",
      42,
      { USD: "12650.00" },
      [null],
      ["USD"],
      [[]],
      withLine({ Ccy: undefined }),
      withLine({ Ccy: "rub" }),
      withLine({ Ccy: "RUBL" }),
      withLine({ Ccy: 643 }),
      // The same currency twice.
      withLine({ Ccy: "USD" }),
      withLine({ Rate: 145.41 }),
      withLine({ Rate: "145,41" }),
      withLine({ Rate: "-145.41" }),
      withLine({ Rate: "1e2" }),
      withLine({ Rate: "" }),
      withLine({ Rate: undefined }),
      withLine({ Nominal: 1 }),
      withLine({ Nominal: "one" }),
      withLine({ Nominal: undefined }),
      withLine({ Date: "2026-11-26" }),
      withLine({ Date: "31.02.2026" }),
      withLine({ Date: undefined }),
      // A dollar that costs nothing.
      [{ ...good[0], Rate: "0" }, good[1]],
      [{ ...good[0], Nominal: "0" }, good[1]],
    ];
    for (const body of bad) {
      expect(await failure(() => parseBankRates(DAY, body)), JSON.stringify(body)).toBe("bad_shape");
    }
  });
});

describe("reading the bank", () => {
  const DAY = "2026-11-26";

  it("asks the bank's archive for the day and gives the rates", async () => {
    const bank = bankStub();
    bank.answer({ USD: "12650.00", RUB: "145.41" });

    const rates = await fetchBankRates(DAY, bank.fetch);

    expect(bankUrl(DAY)).toBe("https://cbu.uz/ru/arkhiv-kursov-valyut/json/all/2026-11-26/");
    expect(bank.days).toEqual([DAY]);
    expect(Object.fromEntries(rates.unitsPerUsd)).toEqual({ UZS: "12650.00000000", RUB: "86.99539234" });
  });

  it("fails with a code when the bank cannot be reached", async () => {
    const bank = bankStub();

    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("unreachable");
  });

  it("fails with a code when the bank answers with a page instead of rates", async () => {
    const bank = bankStub();
    bank.respond(() => new Response("<!DOCTYPE html><html><body><h1>Texnik ishlar</h1></body></html>", { status: 200, headers: { "content-type": "text/html" } }));

    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("not_json");
  });

  it("fails with a code when the bank answers with an error status, whatever the body", async () => {
    const bank = bankStub();
    for (const status of [301, 403, 404, 500, 503]) {
      bank.respond(() => jsonResponse(bankList(DAY, { USD: "12650.00" }), status));
      expect(await failure(() => fetchBankRates(DAY, bank.fetch)), String(status)).toBe("bad_status");
    }
  });

  it("fails with a code when the list has no dollar, is empty, or is not a list", async () => {
    const bank = bankStub();
    bank.answer({ RUB: "145.41" });
    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("no_usd");
    bank.respond(() => jsonResponse([]));
    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("no_data");
    bank.respond(() => jsonResponse({ error: "maintenance" }));
    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("bad_shape");
  });

  it("fails when the body breaks off half way", async () => {
    const bank = bankStub();
    bank.respond(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('[{"Ccy":"USD",'));
              controller.error(new Error("connection reset"));
            },
          }),
          { status: 200 },
        ),
    );

    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("unreachable");
  });

  it("gives up on an answer far larger than the bank's list, without reading it to its end or keeping it", async () => {
    const bank = bankStub();
    const piece = new Uint8Array(64 * 1024).fill(0x20);
    const total = 64 * 1024 * 1024;
    let read = 0;
    let cancelled = false;
    // Sixty-four megabytes of blanks: JSON that never comes to anything.
    bank.respond(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (read >= total) return controller.close();
              read += piece.byteLength;
              controller.enqueue(piece.slice());
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
    );

    expect(await failure(() => fetchBankRates(DAY, bank.fetch))).toBe("too_large");

    expect(cancelled).toBe(true);
    expect(read).toBeGreaterThan(BANK_BODY_LIMIT);
    expect(read).toBeLessThan(2 * BANK_BODY_LIMIT);
  });

  it("reads a list as long as the bank's real one, and one many times longer", async () => {
    const bank = bankStub();
    // The bank lists some seventy currencies in about 25 KB; here are four thousand lines.
    const codes = Array.from({ length: 4000 }, (_unused, index) => String.fromCharCode(65 + Math.floor(index / 676) % 26, 65 + Math.floor(index / 26) % 26, 65 + (index % 26)));
    bank.answer({ USD: "12650.00", ...Object.fromEntries(codes.filter((code) => code !== "USD" && code !== "UZS").map((code) => [code, "145.41"])) });

    const rates = await fetchBankRates(DAY, bank.fetch);

    expect(rates.unitsPerUsd.size).toBeGreaterThan(3990);
    expect(rates.unitsPerUsd.get("AAA")).toBe("86.99539234");
  });

  it("gives up after the wait, and tells the request to stop", async () => {
    const bank = bankStub();
    let aborted = false;
    // A bank that never answers, and a client that would wait for ever.
    bank.respond(
      (_day, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    );
    const started = Date.now();

    expect(await failure(() => fetchBankRates(DAY, bank.fetch, { timeoutMs: 50 }))).toBe("timeout");

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborted).toBe(true);
  });

  it("gives up after the wait even when what does the request does not listen", async () => {
    const deaf: typeof fetch = () => new Promise<Response>(() => {});

    expect(await failure(() => fetchBankRates(DAY, deaf, { timeoutMs: 50 }))).toBe("timeout");
  });

  it("gives up when it is told to from outside", async () => {
    const deaf: typeof fetch = () => new Promise<Response>(() => {});
    const closing = new AbortController();
    setTimeout(() => closing.abort(), 20);

    expect(await failure(() => fetchBankRates(DAY, deaf, { signal: closing.signal }))).toBe("aborted");
    expect(await failure(() => fetchBankRates(DAY, deaf, { signal: closing.signal }))).toBe("aborted");
  });

  it("never asks the bank for what is not a day: the bank answers such a request with today's rates", async () => {
    const bank = bankStub();
    bank.answer({ USD: "12650.00" });

    for (const day of ["", "today", "2026-13-45", "2026-02-30", "26.11.2026", "2026-11-26/../x"]) {
      expect(await failure(() => fetchBankRates(day, bank.fetch)), day).toBe("bad_day");
    }
    expect(bank.days).toEqual([]);
  });
});

describe("the business day", () => {
  it("is the calendar date in the time zone, not where the server runs", () => {
    // 20:30 in London on the 26th is 01:30 on the 27th in Tashkent (UTC+5).
    const evening = new Date("2026-11-26T20:30:00Z");
    expect(businessDay(evening, "Asia/Tashkent")).toBe("2026-11-27");
    expect(businessDay(evening, "UTC")).toBe("2026-11-26");
    expect(businessDay(evening, "America/Los_Angeles")).toBe("2026-11-26");
    expect(businessDay(new Date("2026-11-26T18:59:59Z"), "Asia/Tashkent")).toBe("2026-11-26");
    expect(businessDay(new Date("2026-11-26T19:00:00Z"), "Asia/Tashkent")).toBe("2026-11-27");
    expect(businessDay(new Date("2026-12-31T19:00:00Z"), "Asia/Tashkent")).toBe("2027-01-01");
  });

  it("is in Tashkent unless said", () => {
    expect(businessDay(new Date("2026-11-26T19:00:00Z"))).toBe("2026-11-27");
  });

  it("knows a time zone from what is not one", () => {
    expect(isTimeZone("Asia/Tashkent")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Asia/Toshkent")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });

  it("knows a day from what is not one", () => {
    for (const day of ["2026-11-26", "2024-02-29", "1990-01-01", "2099-12-31"]) expect(isDay(day), day).toBe(true);
    for (const day of ["", "2026-11-31", "2026-02-30", "2025-02-29", "2026-13-01", "2026-00-10", "2026-1-5", "26.11.2026", "2026-11-26T00:00:00Z", "0000-01-01", "1989-12-31", " 2026-11-26"]) {
      expect(isDay(day), day).toBe(false);
    }
  });
});

describe("the settings of the rates", () => {
  const base = { DATABASE_URL: "postgres://safar:safar@localhost:5432/safar" };

  it("the business day is counted in Tashkent unless TIME_ZONE names another zone", () => {
    expect(loadConfig(base).timeZone).toBe("Asia/Tashkent");
    expect(loadConfig({ ...base, TIME_ZONE: "" }).timeZone).toBe("Asia/Tashkent");
    expect(loadConfig({ ...base, TIME_ZONE: " Asia/Almaty " }).timeZone).toBe("Asia/Almaty");
    expect(loadConfig({ ...base, TIME_ZONE: "UTC" }).timeZone).toBe("UTC");
  });

  it("a TIME_ZONE that is no time zone stops the server at the start, with a message that names it", () => {
    expect(() => loadConfig({ ...base, TIME_ZONE: "Asia/Toshkent" })).toThrow(/TIME_ZONE must be the name of a time zone.*Asia\/Toshkent/);
    expect(() => loadConfig({ ...base, TIME_ZONE: "+05:00 or so" })).toThrow(/TIME_ZONE/);
  });

  it("the rates are refreshed in the background unless RATES_AUTO_REFRESH=0", () => {
    expect(loadConfig(base).ratesAutoRefresh).toBe(true);
    expect(loadConfig({ ...base, RATES_AUTO_REFRESH: "1" }).ratesAutoRefresh).toBe(true);
    expect(loadConfig({ ...base, RATES_AUTO_REFRESH: "" }).ratesAutoRefresh).toBe(true);
    expect(loadConfig({ ...base, RATES_AUTO_REFRESH: "0" }).ratesAutoRefresh).toBe(false);
    expect(() => loadConfig({ ...base, RATES_AUTO_REFRESH: "no" })).toThrow(/RATES_AUTO_REFRESH must be 1 .* or 0/);
  });

  it("the months that have ended are closed in the background unless MONTH_CLOSE_AUTO=0", () => {
    expect(loadConfig(base).monthCloseAuto).toBe(true);
    expect(loadConfig({ ...base, MONTH_CLOSE_AUTO: "1" }).monthCloseAuto).toBe(true);
    expect(loadConfig({ ...base, MONTH_CLOSE_AUTO: "" }).monthCloseAuto).toBe(true);
    expect(loadConfig({ ...base, MONTH_CLOSE_AUTO: "0" }).monthCloseAuto).toBe(false);
    expect(() => loadConfig({ ...base, MONTH_CLOSE_AUTO: "off" })).toThrow(/MONTH_CLOSE_AUTO must be 1 .* or 0/);
  });

  it("a month is closed by itself five days after its last day unless MONTH_CLOSE_GRACE_DAYS says how many, from none to 27; anything else stops the server at its start", () => {
    expect(loadConfig(base).monthCloseGraceDays).toBe(5);
    expect(loadConfig({ ...base, MONTH_CLOSE_GRACE_DAYS: "" }).monthCloseGraceDays).toBe(5);
    expect(loadConfig({ ...base, MONTH_CLOSE_GRACE_DAYS: " 0 " }).monthCloseGraceDays).toBe(0);
    expect(loadConfig({ ...base, MONTH_CLOSE_GRACE_DAYS: "9" }).monthCloseGraceDays).toBe(9);
    expect(loadConfig({ ...base, MONTH_CLOSE_GRACE_DAYS: "27" }).monthCloseGraceDays).toBe(27);
    for (const wrong of ["28", "-1", "5.5", "05", "five", "1e1", "100"]) {
      expect(() => loadConfig({ ...base, MONTH_CLOSE_GRACE_DAYS: wrong }), wrong).toThrow(/MONTH_CLOSE_GRACE_DAYS must be a whole number of days from 0 .* to 27, got "/);
    }
  });
});
