import { describe, expect, it } from "vitest";
import { fuelAmount } from "./requests";

describe("the amount of a request for fuel", () => {
  it("is the litres times the price of a litre, to the minor unit, rounded half up", () => {
    // 400 litres at 300.00 tenge: 120 000.00.
    expect(fuelAmount("400000", "30000")).toBe("12000000");
    // 412.5 litres at 1.99: 820.875 -> 820.88.
    expect(fuelAmount("412500", "199")).toBe("82088");
    expect(fuelAmount("1", "1")).toBeNull();
    expect(fuelAmount(null, "100")).toBeNull();
    expect(fuelAmount("1000", null)).toBeNull();
  });
});
