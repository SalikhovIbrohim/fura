import { describe, expect, it } from "vitest";
import { dayText, formatRate, isOfDay, momentText, parseRate, rateToInput } from "./rates";

const NBSP = "\u{A0}";

describe("parseRate", () => {
  it("takes a whole number and a decimal, with a dot or with a comma", () => {
    expect(parseRate("12650")).toBe("12650");
    expect(parseRate("12650.5")).toBe("12650.5");
    expect(parseRate("12650,5")).toBe("12650.5");
    expect(parseRate("86.99539234")).toBe("86.99539234");
    expect(parseRate("86,99539234")).toBe("86.99539234");
    expect(parseRate("0.5")).toBe("0.5");
    expect(parseRate("0,00000001")).toBe("0.00000001");
  });

  it("drops the blanks a person types around and between the digits", () => {
    expect(parseRate(" 12 650 ")).toBe("12650");
    expect(parseRate("12 650,50")).toBe("12650.5");
    expect(parseRate(`12${NBSP}650.5`)).toBe("12650.5");
    expect(parseRate("1 234 567.25")).toBe("1234567.25");
    expect(parseRate("\t482.4561\n")).toBe("482.4561");
  });

  it("drops the zeros that say nothing", () => {
    expect(parseRate("12650.00")).toBe("12650");
    expect(parseRate("12650,50")).toBe("12650.5");
    expect(parseRate("012650")).toBe("12650");
    expect(parseRate("0012.0300")).toBe("12.03");
    expect(parseRate("0.10")).toBe("0.1");
    expect(parseRate("12650.00000000")).toBe("12650");
  });

  it("keeps every digit: a rate is never made a floating-point number", () => {
    // Twenty significant digits; a number would keep sixteen of them.
    expect(parseRate("123456789012.12345678")).toBe("123456789012.12345678");
    expect(parseRate("999 999 999 999,99999999")).toBe("999999999999.99999999");
    // 0.1 + 0.2 territory.
    expect(parseRate("0.30000001")).toBe("0.30000001");
    expect(parseRate("4.35")).toBe("4.35");
  });

  it("refuses zero and what is not a positive decimal", () => {
    for (const text of ["", " ", "0", "0.0", "0,00", "000", "-1", "-12650", "+5", "abc", "12a", "a12", "1e3", "1E3", "NaN", "Infinity", "0x10", "12650$", "$12650", "12650 сум", "١٢٦٥٠"]) {
      expect(parseRate(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("refuses two points, a point with nothing on one side, and digits grouped by points or commas", () => {
    for (const text of ["1.2.3", "1,2,3", "12,650.50", "12.650,50", "1..5", "1,,5", ".", ",", ".5", ",5", "5.", "5,", "1 . 5 . 2"]) {
      expect(parseRate(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("refuses more digits than the server keeps: eight after the point, twelve before it", () => {
    expect(parseRate("1.123456789")).toBeNull();
    expect(parseRate("0,000000001")).toBeNull();
    expect(parseRate("1234567890123")).toBeNull();
    expect(parseRate("1234567890123.5")).toBeNull();
    expect(parseRate("1.12345678")).toBe("1.12345678");
    expect(parseRate("123456789012")).toBe("123456789012");
  });
});

describe("rateToInput", () => {
  it("gives the rate of the server without the zeros at its end, the digits not grouped", () => {
    expect(rateToInput("12650.00000000")).toBe("12650");
    expect(rateToInput("12650.50000000")).toBe("12650.5");
    expect(rateToInput("86.99539234")).toBe("86.99539234");
    expect(rateToInput("0.00012000")).toBe("0.00012");
    expect(rateToInput("0.00000001")).toBe("0.00000001");
    expect(rateToInput("123456789012.12345678")).toBe("123456789012.12345678");
    expect(rateToInput("7")).toBe("7");
  });

  it("gives back what parseRate takes: nothing is lost on the way to the field and back", () => {
    for (const rate of ["12650.00000000", "12650.50000000", "86.99539234", "0.00012000", "999999999999.99999999", "3.16731432", "482.45614035"]) {
      expect(parseRate(rateToInput(rate)), rate).toBe(rateToInput(rate));
    }
  });
});

describe("formatRate", () => {
  it("drops the zeros at the end", () => {
    expect(formatRate("7.00439089")).toBe("7.00439089");
    expect(formatRate("92.07365000")).toBe("92.07365");
    expect(formatRate("482.50000000")).toBe("482.5");
    expect(formatRate("90.00000000")).toBe("90");
    expect(formatRate("0.00012000")).toBe("0.00012");
    expect(formatRate("0.00000001")).toBe("0.00000001");
    // The zeros of a round number are not at its end.
    expect(formatRate("100.00000000")).toBe("100");
    expect(formatRate("1000.00000000")).toBe(`1${NBSP}000`);
  });

  it("sets the thousands apart by a space that does not break the line, before the point only", () => {
    expect(formatRate("12650.00000000")).toBe(`12${NBSP}650`);
    expect(formatRate("12650.50000000")).toBe(`12${NBSP}650.5`);
    expect(formatRate("2002950.00000000")).toBe(`2${NBSP}002${NBSP}950`);
    expect(formatRate("18291.78082192")).toBe(`18${NBSP}291.78082192`);
    expect(formatRate("999.99999999")).toBe("999.99999999");
    expect(formatRate("123456789012.12345678")).toBe(`123${NBSP}456${NBSP}789${NBSP}012.12345678`);
  });

  it("takes a rate written without its zeros too", () => {
    expect(formatRate("12650")).toBe(`12${NBSP}650`);
    expect(formatRate("12650.5")).toBe(`12${NBSP}650.5`);
  });

  it("is read back by parseRate as the same rate", () => {
    for (const rate of ["12650.00000000", "12650.50000000", "2002950.00000000", "86.99539234", "123456789012.12345678"]) {
      expect(parseRate(formatRate(rate)), rate).toBe(rateToInput(rate));
    }
  });
});

describe("dayText", () => {
  it("writes a day as people here do", () => {
    expect(dayText("2026-11-26")).toBe("26.11.2026");
    expect(dayText("2027-01-05")).toBe("05.01.2027");
  });
});

describe("momentText", () => {
  it("writes a moment as a date and a time of this place", () => {
    // Built from local parts, so the test reads the same in any time zone.
    expect(momentText(new Date(2026, 10, 26, 12, 5).toISOString())).toBe("26.11.2026 12:05");
    expect(momentText(new Date(2027, 0, 3, 0, 0).toISOString())).toBe("03.01.2027 00:00");
  });

  it("is empty for what is not a moment", () => {
    expect(momentText("")).toBe("");
    expect(momentText("yesterday")).toBe("");
  });
});

describe("isOfDay", () => {
  it("lets rates onto the screen only under the date they are of", () => {
    const todays = { day: "2026-11-28", stale: false, lastFetchedAt: null, rates: [] };

    expect(isOfDay(todays, "2026-11-28")).toBe(true);
    // The bank was slow, and the person has picked the 20th meanwhile: today's rates do not go under that date.
    expect(isOfDay(todays, "2026-11-20")).toBe(false);
    // Nor before the screen knows its day.
    expect(isOfDay(todays, "")).toBe(false);
  });
});
