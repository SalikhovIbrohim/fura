import { describe, expect, it } from "vitest";
import { centsToDollars, dollarsToCents, formatDollars, MAX_CENTS } from "./money";

describe("dollarsToCents", () => {
  it("takes whole dollars", () => {
    expect(dollarsToCents("300")).toBe(30000);
    expect(dollarsToCents("0")).toBe(0);
    expect(dollarsToCents("7")).toBe(700);
    expect(dollarsToCents("007")).toBe(700);
  });

  it("takes cents after a point or a comma, one digit or two", () => {
    expect(dollarsToCents("300.50")).toBe(30050);
    expect(dollarsToCents("300,50")).toBe(30050);
    expect(dollarsToCents("300.5")).toBe(30050);
    expect(dollarsToCents("300.05")).toBe(30005);
    expect(dollarsToCents("0.01")).toBe(1);
    expect(dollarsToCents("0,9")).toBe(90);
  });

  it("is exact where a decimal fraction is not", () => {
    // 0.29 * 100, 1.15 * 100 and 4.35 * 100 are all a hair off as floating-point numbers.
    expect(dollarsToCents("0.29")).toBe(29);
    expect(dollarsToCents("1.15")).toBe(115);
    expect(dollarsToCents("4.35")).toBe(435);
    expect(dollarsToCents("1234567.89")).toBe(123456789);
  });

  it("drops the spaces a person types around and between the digits", () => {
    expect(dollarsToCents(" 1 500 ")).toBe(150000);
    expect(dollarsToCents("1 500,25")).toBe(150025);
  });

  it("takes amounts up to the largest the server keeps, and none above", () => {
    expect(dollarsToCents("100000000")).toBe(MAX_CENTS);
    expect(dollarsToCents("100000000.00")).toBe(MAX_CENTS);
    expect(dollarsToCents("100000000.01")).toBeNull();
    expect(dollarsToCents("999999999999")).toBeNull();
    expect(dollarsToCents("1000000000000")).toBeNull();
  });

  it("refuses what is not an amount", () => {
    for (const text of ["", " ", "-5", "+5", "abc", "12a", "1e3", "1.234", "1,500", "1.2.3", ".5", "5.", "$300", "300$", "1 500.123"]) {
      expect(dollarsToCents(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("centsToDollars", () => {
  it("writes whole dollars without cents, and cents with two digits", () => {
    expect(centsToDollars(0)).toBe("0");
    expect(centsToDollars(30000)).toBe("300");
    expect(centsToDollars(30050)).toBe("300.50");
    expect(centsToDollars(30005)).toBe("300.05");
    expect(centsToDollars(5)).toBe("0.05");
    expect(centsToDollars(99)).toBe("0.99");
    expect(centsToDollars(MAX_CENTS)).toBe("100000000");
  });

  it("gives back what dollarsToCents takes: cents to dollars and back are the same cents", () => {
    for (const cents of [0, 1, 9, 10, 99, 100, 101, 29, 115, 435, 30050, 123456789, MAX_CENTS - 1, MAX_CENTS]) {
      expect(dollarsToCents(centsToDollars(cents)), String(cents)).toBe(cents);
      expect(dollarsToCents(formatDollars(cents)), String(cents)).toBe(cents);
    }
  });
});

describe("formatDollars", () => {
  it("sets the thousands apart by a space that does not break the line, and leaves the cents alone", () => {
    expect(formatDollars(30000)).toBe("300");
    expect(formatDollars(150000)).toBe("1 500");
    expect(formatDollars(150050)).toBe("1 500.50");
    expect(formatDollars(123456789)).toBe("1 234 567.89");
    expect(formatDollars(100012345)).toBe("1 000 123.45");
    expect(formatDollars(0)).toBe("0");
  });
});
