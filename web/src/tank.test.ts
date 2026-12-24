import { describe, expect, it } from "vitest";
import { bytesOf, fitted } from "./photo";
import { averageInSums, differenceOf, literPrice, mayCancelMove, signedLiters } from "./tank";

describe("the tank on the screen", () => {
  it("litres with their sign", () => {
    expect(["3000000", "-300500", "0", "-0"].map(signedLiters)).toEqual(["+3\u{A0}000", "−300.5", "0", "0"]);
  });
  it("the price of a litre is of the sum and the litres, and none of nothing", () => {
    expect(literPrice("3360000000", "3000000")).toBe("1120000");
    expect(literPrice("100", "3000")).toBe("33");
    for (const [amount, liters] of [[null, "1000"], ["100", null], ["100", "0"]] as const) expect(literPrice(amount, liters)).toBeNull();
    expect(averageInSums("270000", "3000000", "12650.5")).toBe(11390);
    expect(averageInSums("270000", "3000000", null)).toBeNull();
    expect(averageInSums("0", "0", "12650.5")).toBeNull();
  });
  it("the difference of a measure", () => {
    expect(differenceOf("1830000", "1850000")).toBe("-20000");
    expect(differenceOf(null, "1850000")).toBeNull();
  });
  it("who may take a move back", () => {
    const fill = { kind: "fill" as const, cancelledAt: null, paidOn: null, trip: { id: 1, number: 1, driver: "", status: "closed_by_driver" } };
    expect(mayCancelMove(fill, "owner")).toBe(false);
    expect(mayCancelMove(fill, "admin")).toBe(true);
    expect(mayCancelMove({ ...fill, trip: { ...fill.trip, status: "in_transit" } }, "owner")).toBe(true);
    expect(mayCancelMove({ ...fill, kind: "opening", trip: null }, "owner")).toBe(false);
    expect(mayCancelMove({ ...fill, kind: "arrival", trip: null, paidOn: "2026-12-24" }, "admin")).toBe(false);
  });
  it("a photo is made smaller and never larger", () => {
    expect(fitted(4000, 3000)).toEqual({ width: 1280, height: 960 });
    expect(fitted(600, 800)).toEqual({ width: 600, height: 800 });
    expect(bytesOf("data:image/jpeg;base64,QUJD")).toBe("QUJD");
  });
});
