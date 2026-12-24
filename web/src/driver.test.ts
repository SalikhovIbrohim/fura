import { describe, expect, it } from "vitest";
import type { OptionCategory, OptionGroup, WalletMovement } from "./api";
import { couponTerm, currencyButton, givableCurrencies, groupTyped, heldWith, inButtonOrder, isFarRate, lastReading, leavesIn, localMoney, moneyNotCome, moneyOnTheWay, odometerLow, operationDays, paymentState, shortMoney, stepCoupons, wholeCoupons, wholeDollars } from "./driver";
import type { Queued } from "./outbox";

const NBSP = "\u{A0}";

describe("money and numbers in large print", () => {
  it("leaves out the cents that say nothing and puts the sign after", () => {
    expect(shortMoney("50000", 2, "USD", "ru")).toBe(`500${NBSP}$`);
    expect(shortMoney("41250", 2, "RUB", "ru")).toBe(`412.50${NBSP}₽`);
    expect(shortMoney("120000000", 2, "UZS", "ru")).toBe(`1${NBSP}200${NBSP}000${NBSP}сум`);
    expect(shortMoney("100", 2, "EUR", "uz")).toBe(`1${NBSP}EUR`);
  });

  it("rounds a whole wallet to dollars, below nothing too", () => {
    expect(wholeDollars("123450")).toBe(`1${NBSP}235${NBSP}$`);
    expect(wholeDollars("-49")).toBe(`0${NBSP}$`);
    expect(wholeDollars("-15050")).toMatch(/^[-−]151/);
  });

  it("sets the thousands apart while a number is typed, and leaves what is no number", () => {
    expect(groupTyped("415870")).toBe(`415${NBSP}870`);
    expect(groupTyped(`415${NBSP}8701`)).toBe(`4${NBSP}158${NBSP}701`);
    expect(groupTyped("1500,5")).toBe(`1${NBSP}500,5`);
    expect(groupTyped("12a")).toBe("12a");
    expect(groupTyped("")).toBe("");
  });

  it("starts with the money of the country, when the company has it", () => {
    expect(localMoney("kz", ["USD", "KZT"])).toBe("KZT");
    expect(localMoney("ru", ["USD", "KZT"])).toBe("USD");
    expect(localMoney("ru", ["KZT"])).toBe("KZT");
    expect(currencyButton("EUR")).toBeNull();
  });
});

describe("the buttons of the currencies and a rate", () => {
  it("stand in the order of the road, the unknown ones last", () => {
    expect(inButtonOrder(["USD", "CNY", "KZT", "UZS"])).toEqual(["UZS", "KZT", "USD", "CNY"]);
  });
  it("is far when it is more than a tenth off, either way, and never while there is nothing to compare", () => {
    expect(isFarRate(12_000, 12_600)).toBe(false);
    expect(isFarRate(11_000, 12_600)).toBe(true);
    expect(isFarRate(14_000, 12_600)).toBe(true);
    expect(isFarRate(0, 12_600)).toBe(false);
    expect(isFarRate(Infinity, 0)).toBe(false);
  });
});

describe("an odometer below the last one", () => {
  it("is not said while there are too few digits, and is once the button was pressed", () => {
    expect(odometerLow("4158", 415870, false)).toBe(false);
    expect(odometerLow("4158", 415870, true)).toBe(true);
    expect(odometerLow("415 869", 415870, false)).toBe(true);
    expect(odometerLow("415870", 415870, true)).toBe(false);
    expect(odometerLow("", 415870, true)).toBe(false);
  });
});

describe("what a list offers in a country", () => {
  const leaf = (id: number, nameRu: string, countries: OptionCategory["countries"]): OptionCategory => ({ id, nameRu, nameUz: nameRu, scope: "trip", proof: "none", hasFuelFields: false, hasLoadField: false, countries, noteRequired: false });
  const groups: OptionGroup[] = [
    { ...leaf(1, "Стоянка", []), subcategories: [] },
    { id: 2, nameRu: "Дорога", nameUz: "Yoʻl", subcategories: [leaf(3, "ГАИ", ["ru", "kz"]), leaf(4, "Платная", ["ru"])] },
  ];
  it("is what has no countries and what has this one, named with its heading", () => {
    expect(leavesIn(groups, "kz", "ru").map((item) => item.label)).toEqual(["Стоянка", "Дорога · ГАИ"]);
    expect(leavesIn(groups, "uz", "ru").map((item) => item.id)).toEqual([1]);
    expect(leavesIn(groups, null, "ru").map((item) => item.id)).toEqual([1, 3, 4]);
  });
  it("keeps the category an entry already has", () => {
    expect(leavesIn(groups, "uz", "ru", 4).map((item) => item.id)).toEqual([1, 4]);
  });
});

describe("what a request waits for", () => {
  const money = (state: "approved" | "issued" | "received" | "rejected") => [{ paymentRequestId: "p", state }];
  it("is the owner, then the missing money, then the driver", () => {
    expect(paymentState({ id: "p", status: "pending" }, [])).toBe("owner");
    expect(paymentState({ id: "p", status: "approved" }, money("approved"))).toBe("money");
    expect(paymentState({ id: "p", status: "approved" }, money("issued"))).toBe("money");
    expect(paymentState({ id: "p", status: "approved" }, money("received"))).toBe("pay");
    // The owner refused the money but not the diesel: he may still pay from what he has.
    expect(paymentState({ id: "p", status: "approved" }, money("rejected"))).toBe("pay");
    expect(paymentState({ id: "p", status: "approved" }, [{ paymentRequestId: "other", state: "approved" }])).toBe("pay");
    expect(paymentState({ id: "p", status: "rejected" }, [])).toBe("refused");
    expect(paymentState({ id: "p", status: "paid" }, [])).toBe("over");
  });
  it("puts a request for money in one list of the wallet or in none", () => {
    for (const state of ["pending", "approved", "issued", "denied", "received", "withdrawn", "rejected", "cancelled", "ended"] as const) expect(moneyOnTheWay({ state }) && moneyNotCome({ state })).toBe(false);
    expect(moneyNotCome({ state: "received" })).toBe(false);
    expect(moneyOnTheWay({ state: "issued" })).toBe(false);
  });
});

describe("the operations by day", () => {
  const movement = (documentId: string, docDate: string, currency: string, amountMinor: string, exchangeId: string | null = null): WalletMovement => ({ documentId, docDate, currency, amountMinor, exchangeId, kind: "x", usdMinor: "0", trip: null, expenseId: null, category: null, createdAt: docDate, createdBy: null });
  it("make an exchange one row, the side he gave first, whatever order they come in", () => {
    const days = operationDays([movement("a", "2026-12-24", "KZT", "500", "e"), movement("a", "2026-12-24", "USD", "-1", "e"), movement("b", "2026-12-23", "USD", "5")]);
    expect(days.map((day) => [day.day, day.rows.length])).toEqual([
      ["2026-12-24", 1],
      ["2026-12-23", 1],
    ]);
    expect(days[0]!.rows[0]!.movement.currency).toBe("USD");
    expect(days[0]!.rows[0]!.other?.currency).toBe("KZT");
    expect(days[1]!.rows[0]!.other).toBeNull();
  });
});

describe("coupons", () => {
  it("say how soon they end, over the end of a year too", () => {
    expect(couponTerm("2026-12-31", "2026-12-31")).toBe("today");
    expect(couponTerm("2027-01-01", "2026-12-31")).toBe("tomorrow");
    expect(couponTerm("2027-01-02", "2026-12-31")).toBe("later");
  });
  it("are whole: litres are rounded up", () => {
    expect(wholeCoupons("401000", "50000")).toEqual({ count: 9, litersMilli: "450000" });
    expect(wholeCoupons("400000", "50000")).toEqual({ count: 8, litersMilli: "400000" });
    expect(wholeCoupons(null, "50000")).toBeNull();
  });
  it("go by one with the buttons, from what is typed to the next whole one", () => {
    expect(stepCoupons("400000", "50000", 1)).toBe("450000");
    expect(stepCoupons("410000", "50000", 1)).toBe("450000");
    expect(stepCoupons("410000", "50000", -1)).toBe("400000");
    expect(stepCoupons("50000", "50000", -1)).toBe("50000");
    expect(stepCoupons(null, "50000", 1)).toBe("50000");
  });
});

describe("what waits in the phone", () => {
  const queued = (changes: Partial<Queued>): Queued => ({ id: "q", kind: "expense", path: "/", body: {}, madeAt: "", name: null, money: null, refused: null, ...changes });
  const balances = [{ currency: "USD", amountMinor: "10000", usdMinor: "0", todayUsdMinor: "0", negative: false }];
  it("changes what he holds before it is sent; what was refused does not", () => {
    const spent = queued({ money: { currency: "USD", amountMinor: "2500" } });
    expect(heldWith({ balances }, [spent], "USD")).toBe("7500");
    expect(heldWith({ balances }, [{ ...spent, refused: "locked" }], "USD")).toBe("10000");
    expect(heldWith({ balances }, [{ ...spent, kind: "money" }], "USD")).toBe("10000");
    const swap = queued({ kind: "exchange", body: { fromCurrency: "USD", fromAmountMinor: "1000", toCurrency: "KZT", toAmountMinor: "520000" } });
    expect(heldWith({ balances }, [swap], "USD")).toBe("9000");
    expect(heldWith({ balances }, [swap], "KZT")).toBe("520000");
  });
  it("counts for the last odometer", () => {
    expect(lastReading(100, [queued({ body: { odometerKm: 250 } }), queued({ body: { odometerKm: 900 }, refused: "odometer_above" })])).toBe(250);
  });
  it("offers for an exchange only what he holds", () => {
    expect(givableCurrencies(["USD", "KZT"], (code) => (code === "KZT" ? "5" : "0"))).toEqual(["KZT"]);
    expect(givableCurrencies(["USD", "KZT"], () => "0")).toEqual(["USD", "KZT"]);
  });
});
