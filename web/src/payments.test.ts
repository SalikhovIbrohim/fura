import { describe, expect, it } from "vitest";
import { checkAllocation, divide, isNegative, isZero, paymentStatusOf, rateHint, type AllocationRow, type Side } from "./payments";

const side = (currency: string, amountMinor: string, exponent = 2): Side => ({ currency, amountMinor, exponent });
/** The reference rates of a day: units per US dollar. */
const rates = (table: Record<string, string>) => (currency: string) => table[currency] ?? null;

describe("exact division", () => {
  it("gives as many digits after the point as asked for, rounded half up", () => {
    expect(divide(1n, 3n, 4)).toBe("0.3333");
    expect(divide(2n, 3n, 4)).toBe("0.6667");
    expect(divide(1n, 8n, 2)).toBe("0.13");
    expect(divide(10n, 4n, 0)).toBe("3");
    expect(divide(12345n, 1n, 2)).toBe("12345.00");
    expect(divide(1n, 1000n, 2)).toBe("0.00");
  });

  it("does not lose a digit where a floating-point number would", () => {
    // 0.1 + 0.2 and the like never come into it: whole numbers of any length.
    expect(divide(123456789012345678901234567890n, 1000000n, 4)).toBe("123456789012345678901234.5679");
    expect(divide(4000000000n * 100n, 315000n * 100n, 8)).toBe("12698.41269841");
  });
});

describe("the rate of a payment in another currency than the debt", () => {
  it("is counted per dollar when the dollar is one of the two: the worked example, 3 150.00 dollars for 40 000 000.00 soums", () => {
    const hint = rateHint(side("USD", "315000"), side("UZS", "4000000000"), rates({ UZS: "12500.00000000" }));

    expect(hint).toEqual({ base: "USD", quote: "UZS", implied: "12698.4127", reference: "12500.0000" });
  });

  it("is counted per dollar the other way round too: soums came for a debt in dollars", () => {
    const hint = rateHint(side("UZS", "1240000000"), side("USD", "100000"), rates({ UZS: "12500" }));

    expect(hint).toEqual({ base: "USD", quote: "UZS", implied: "12400.0000", reference: "12500.0000" });
  });

  it("between two other currencies takes the side with the smaller amount as the base, and crosses the two reference rates", () => {
    // 100 000.00 roubles for 13 000 000.00 soums: 130 soums a rouble; by the reference rates 12 500 / 100 = 125.
    const table = rates({ UZS: "12500", RUB: "100" });

    expect(rateHint(side("RUB", "10000000"), side("UZS", "1300000000"), table)).toEqual({ base: "RUB", quote: "UZS", implied: "130.0000", reference: "125.0000" });
    expect(rateHint(side("UZS", "1300000000"), side("RUB", "10000000"), table)).toEqual({ base: "RUB", quote: "UZS", implied: "130.0000", reference: "125.0000" });
    // A reference rate with a fraction, divided exactly: 12 650.5 / 95.37.
    expect(rateHint(side("RUB", "10000000"), side("UZS", "1300000000"), rates({ UZS: "12650.5", RUB: "95.37" }))?.reference).toBe("132.6465");
  });

  it("counts currencies with another number of digits after the point by what the amounts are, not by their digits", () => {
    // A currency without minor units: 1 000 units of it for 250.00 dollars is 4 for a dollar.
    expect(rateHint(side("USD", "25000", 2), side("JPY", "1000", 0), rates({ JPY: "4" }))).toEqual({ base: "USD", quote: "JPY", implied: "4.0000", reference: "4.0000" });
    expect(rateHint(side("KWD", "1000", 3), side("UZS", "4000000", 2), rates({}))?.implied).toBe("40000.0000");
  });

  it("has no reference when the day has no rate for one of the two, and still says what the payment makes", () => {
    expect(rateHint(side("USD", "100000"), side("UZS", "1250000000"), rates({}))).toEqual({ base: "USD", quote: "UZS", implied: "12500.0000", reference: null });
    expect(rateHint(side("RUB", "10000000"), side("UZS", "1300000000"), rates({ UZS: "12500" }))?.reference).toBeNull();
    for (const rate of ["", "0", "0.00", "abc", "-5", "1e3"]) expect(rateHint(side("USD", "100000"), side("UZS", "1250000000"), rates({ UZS: rate }))?.reference, rate).toBeNull();
  });

  it("has nothing to say for one currency, or while an amount is not there", () => {
    expect(rateHint(side("USD", "100000"), side("USD", "100000"), rates({}))).toBeNull();
    expect(rateHint(side("USD", ""), side("UZS", "1250000000"), rates({ UZS: "12500" }))).toBeNull();
    expect(rateHint(side("USD", "100000"), side("UZS", ""), rates({ UZS: "12500" }))).toBeNull();
    expect(rateHint(side("USD", "0"), side("UZS", "1250000000"), rates({ UZS: "12500" }))).toBeNull();
    expect(rateHint(side("USD", "100000"), side("UZS", "000"), rates({ UZS: "12500" }))).toBeNull();
    expect(rateHint(side("USD", "1.5"), side("UZS", "100"), rates({ UZS: "12500" }))).toBeNull();
  });

  it("keeps every digit of amounts a number cannot hold", () => {
    // 90 071 992 547 409.93 dollars (2^53 + 1 cents) for exactly a thousand times as many soums.
    const hint = rateHint(side("USD", "9007199254740993"), side("UZS", "9007199254740993000"), rates({ UZS: "1000.00000001" }));
    expect(hint).toEqual({ base: "USD", quote: "UZS", implied: "1000.0000", reference: "1000.0000" });
    expect(rateHint(side("USD", "9007199254740993"), side("UZS", "9007199254740994"), rates({}))?.implied).toBe("1.0000");
    expect(rateHint(side("USD", "3"), side("UZS", "9007199254740993"), rates({}))?.implied).toBe("3002399751580331.0000");
  });
});

describe("a manual allocation of a payment", () => {
  const rows = (...texts: Array<[string, string]>): AllocationRow[] => texts.map(([amountMinor, text], index) => ({ loadId: `load-${index + 1}`, amountMinor, text }));

  it("is what the person typed for each load, with what is left of the payment", () => {
    const check = checkAllocation("150000", 2, rows(["100000", "500"], ["100000", "1 000,00"], ["100000", ""]));

    expect(check).toEqual({
      allocations: [
        { loadId: "load-1", amountMinor: "50000" },
        { loadId: "load-2", amountMinor: "100000" },
      ],
      allocatedMinor: "150000",
      remainderMinor: "0",
      problem: null,
      loadId: null,
    });
  });

  it("gives nothing to a load whose line is empty or zero, however the zero is written", () => {
    const check = checkAllocation("150000", 2, rows(["100000", ""], ["100000", "0"], ["100000", " 0,00 "], ["100000", "0.0"], ["100000", "250.5"]));

    expect(check.allocations).toEqual([{ loadId: "load-5", amountMinor: "25050" }]);
    expect(check.remainderMinor).toBe("124950");
    expect(check.problem).toBeNull();
    // Nothing at all is the clearing of the allocation: the payment goes back to the automatic one.
    expect(checkAllocation("150000", 2, rows(["100000", ""], ["100000", "0"]))).toEqual({ allocations: [], allocatedMinor: "0", remainderMinor: "150000", problem: null, loadId: null });
    expect(checkAllocation("150000", 2, [])).toMatchObject({ allocations: [], remainderMinor: "150000", problem: null });
  });

  it("refuses an amount that is none, and names its line", () => {
    for (const text of ["abc", "-5", "1,2,3", "1.234", "12.", "1e3", "5 USD"]) {
      const check = checkAllocation("150000", 2, rows(["100000", "100"], ["100000", text]));
      expect(check.problem, text).toBe("bad_amount");
      expect(check.loadId, text).toBe("load-2");
      // What could be read is still counted, so the remainder on the screen makes sense.
      expect(check.remainderMinor, text).toBe("140000");
    }
  });

  it("refuses more than a load is, by a cent, and lets the whole load through", () => {
    expect(checkAllocation("500000", 2, rows(["100000", "1000"]))).toMatchObject({ problem: null, remainderMinor: "400000" });
    const check = checkAllocation("500000", 2, rows(["100000", "1000"], ["100000", "1000.01"]));
    expect(check).toMatchObject({ problem: "exceeds_load", loadId: "load-2", remainderMinor: "299999" });
  });

  it("refuses more in all than the payment settled, by a cent, and shows by how much", () => {
    expect(checkAllocation("150000", 2, rows(["100000", "1000"], ["100000", "500"]))).toMatchObject({ problem: null, remainderMinor: "0" });
    const check = checkAllocation("150000", 2, rows(["100000", "1000"], ["100000", "500.01"]));
    expect(check).toMatchObject({ problem: "exceeds_payment", loadId: null, allocatedMinor: "150001", remainderMinor: "-1" });
  });

  it("says the first thing to correct: a line before the sum", () => {
    const check = checkAllocation("100", 2, rows(["100000", "abc"], ["100000", "2000"], ["100000", "1000"]));
    expect(check).toMatchObject({ problem: "bad_amount", loadId: "load-1" });
    expect(checkAllocation("100", 2, rows(["100000", "2000"], ["100000", "abc"]))).toMatchObject({ problem: "exceeds_load", loadId: "load-1" });
  });

  it("counts in whole minor units of any size, never in numbers with a fraction", () => {
    // 0.1 + 0.2 is 0.30 here; and amounts past what a number holds keep their last digit.
    expect(checkAllocation("30", 2, rows(["10", "0.1"], ["20", "0.2"]))).toMatchObject({ allocatedMinor: "30", remainderMinor: "0", problem: null });
    const check = checkAllocation("9007199254740993", 2, rows(["9007199254740992", "90071992547409.92"], ["5", "0.01"]));
    expect(check).toMatchObject({ allocatedMinor: "9007199254740993", remainderMinor: "0", problem: null });
    expect(checkAllocation("9007199254740993", 2, rows(["9007199254740993", "90071992547409.93"], ["5", "0.01"]))).toMatchObject({ remainderMinor: "-1", problem: "exceeds_payment" });
    // A currency without minor units takes no fraction at all.
    expect(checkAllocation("1000", 0, rows(["600", "600"], ["400", "400"]))).toMatchObject({ remainderMinor: "0", problem: null });
    expect(checkAllocation("1000", 0, rows(["600", "600.5"]))).toMatchObject({ problem: "bad_amount", loadId: "load-1" });
  });
});

describe("how a load is paid", () => {
  it("is nothing, a part or all of it, by the server's rule", () => {
    expect(paymentStatusOf("100000", "0")).toBe("unpaid");
    expect(paymentStatusOf("100000", "1")).toBe("partial");
    expect(paymentStatusOf("100000", "99999")).toBe("partial");
    expect(paymentStatusOf("100000", "100000")).toBe("paid");
    expect(paymentStatusOf("9007199254740993", "9007199254740992")).toBe("partial");
  });

  it("minor units are read as nothing, or as below zero, by their digits", () => {
    for (const minor of ["0", "-0", "000", ""]) expect(isZero(minor), minor).toBe(true);
    for (const minor of ["1", "-1", "100"]) expect(isZero(minor), minor).toBe(false);
    expect(isNegative("-200000")).toBe(true);
    for (const minor of ["0", "-0", "200000"]) expect(isNegative(minor), minor).toBe(false);
  });
});
