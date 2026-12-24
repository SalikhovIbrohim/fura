import { describe, expect, it } from "vitest";
import { differenceOf } from "./settlements";

describe("what a driver brought against what was due", () => {
  const rates = [
    { currency: "USD", unitsPerUsd: "1" },
    { currency: "RUB", unitsPerUsd: "95" },
  ];
  const usd = (amountMinor: string) => ({ currency: "USD", amountMinor });
  const rub = (amountMinor: string) => ({ currency: "RUB", amountMinor });
  const of = (due: { currency: string; amountMinor: string }[], got: typeof due) => differenceOf(due, got, rates, () => 2);

  it("adds up within a dollar, in whatever currency it came", () => {
    expect(of([usd("10000")], [usd("10000")])).toEqual({ adds: true });
    expect(of([usd("10000")], [usd("9950")])).toEqual({ adds: true });
    expect(of([usd("10000")], [rub("950000")])).toEqual({ adds: true });
  });

  it("says how much is missing or over, in its own currency, and in dollars when several differ", () => {
    expect(of([usd("10000")], [usd("7000")])).toEqual({ adds: false, less: true, money: usd("3000") });
    expect(of([rub("950000")], [rub("1900000")])).toEqual({ adds: false, less: false, money: rub("950000") });
    expect(of([usd("10000")], [rub("475000")])).toEqual({ adds: false, less: true, money: usd("5000") });
  });
});
