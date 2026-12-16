import { describe, expect, it } from "vitest";
import { ApiError, type Advance, type Trip, type Wallet } from "./api";
import { DICTIONARY } from "./i18n";
import { advanceChanged, confirmRefusal, daysOnRoad, defaultTripId, isEmptyWallet, money, movementKey, pendingCardKey, returnCurrency, signedMoney, tripChoices } from "./wallet";

const NBSP = "\u{A0}";

const trip = (id: number, driverId: number, status: Trip["status"]): Pick<Trip, "id" | "number" | "status" | "truck" | "driver"> => ({
  id,
  number: 100 + id,
  status,
  truck: { id: 50 + id, plate: `01 A ${id} BC` },
  driver: { id: driverId, name: `Водитель ${driverId}` },
});

const wallet = (balances: Array<[string, string]>, pending: Array<[string, string]> = []): Wallet => ({
  balances: balances.map(([currency, amountMinor]) => ({ currency, amountMinor, usdMinor: amountMinor, todayUsdMinor: amountMinor, negative: amountMinor.startsWith("-") })),
  pending: pending.map(([currency, amountMinor]) => ({ currency, amountMinor, usdMinor: amountMinor })),
  netUsdMinor: "0",
  carryingUsdMinor: "0",
  pendingUsdMinor: "0",
  overdrawn: false,
});

describe("what a movement of a wallet is called", () => {
  it("is the name of its kind: an advance received, a return to the cash desk", () => {
    expect(DICTIONARY.ru[movementKey("advance_confirm")]).toBe("Получен аванс");
    expect(DICTIONARY.ru[movementKey("wallet_return")]).toBe("Возврат в кассу");
    expect(DICTIONARY.uz[movementKey("advance_confirm")]).toBe("Avans olindi");
    expect(DICTIONARY.uz[movementKey("wallet_return")]).toBe("Kassaga qaytarildi");
  });

  it("is an expense, and an exchange with its side said: what the driver gave, what he got", () => {
    expect(DICTIONARY.ru[movementKey("driver_expense")]).toBe("Расход");
    expect(DICTIONARY.uz[movementKey("driver_expense")]).toBe("Xarajat");
    // The balance the driver held on the launch day.
    expect(DICTIONARY.ru[movementKey("opening_balance")]).toBe("Начальный остаток");
    expect(DICTIONARY.uz[movementKey("opening_balance")]).toBe("Boshlangʻich qoldiq");
    expect(DICTIONARY.ru[movementKey("exchange")]).toBe("Обмен валюты");
    expect(DICTIONARY.ru[movementKey("exchange", "-10000")]).toBe("Обмен: отдал");
    expect(DICTIONARY.ru[movementKey("exchange", "900000")]).toBe("Обмен: получил");
    expect(DICTIONARY.uz[movementKey("exchange", "-10000")]).toBe("Ayirboshlash: berdim");
    expect(DICTIONARY.uz[movementKey("exchange", "900000")]).toBe("Ayirboshlash: oldim");
    // The sign matters to an exchange alone, and nothing at all has no side.
    expect(movementKey("exchange", "0")).toBe("wallet.movement.exchange");
    expect(movementKey("driver_expense", "-500")).toBe("wallet.movement.driver_expense");
    expect(movementKey("advance_confirm", "500")).toBe("wallet.movement.advance_confirm");
  });

  it("is an offset of the salary when the wallet paid one", () => {
    expect(movementKey("salary_offset", "-900000")).toBe("wallet.movement.salary_offset");
    expect(DICTIONARY.ru[movementKey("salary_offset")]).toBe("Зачёт в зарплату");
    expect(DICTIONARY.uz[movementKey("salary_offset")]).toBe("Ish haqi hisobiga");
  });

  it("is 'an operation' for a kind the app has no name for yet: it is shown, not dropped", () => {
    for (const kind of ["month_end", "salary_payout", "", "toString", "__proto__"]) {
      expect(movementKey(kind), kind).toBe("wallet.movement.other");
    }
    expect(DICTIONARY.ru["wallet.movement.other"]).toBe("Операция");
  });
});

describe("money with its sign", () => {
  it("reads a movement with a plus for money in and a real minus for money out", () => {
    expect(signedMoney("50000", 2, "USD")).toBe(`+500.00${NBSP}USD`);
    expect(signedMoney("-125000000", 2, "UZS")).toBe(`\u{2212}1${NBSP}250${NBSP}000.00${NBSP}UZS`);
    expect(signedMoney("0", 2, "USD")).toBe(`0.00${NBSP}USD`);
    expect(signedMoney("-0", 2, "USD")).toBe(`0.00${NBSP}USD`);
  });

  it("reads a balance without a plus, and below zero with a minus", () => {
    expect(money("800000000", 2, "UZS")).toBe(`8${NBSP}000${NBSP}000.00${NBSP}UZS`);
    expect(money("-10000", 2, "USD")).toBe(`\u{2212}100.00${NBSP}USD`);
    // Larger than a JavaScript number holds exactly: the text is taken apart by its digits.
    expect(money("900719925474099312", 2, "UZS")).toBe(`9${NBSP}007${NBSP}199${NBSP}254${NBSP}740${NBSP}993.12${NBSP}UZS`);
  });
});

describe("the trips an advance may name", () => {
  const trips = [trip(1, 7, "created"), trip(2, 7, "in_transit"), trip(3, 8, "in_transit"), trip(4, 7, "closed_by_driver"), trip(5, 7, "confirmed"), trip(6, 7, "created")];

  it("are the driver's own that are created or on the road, the one on the road first", () => {
    expect(tripChoices(trips, 7).map((item) => item.id)).toEqual([2, 6, 1]);
    expect(tripChoices(trips, 8).map((item) => item.id)).toEqual([3]);
    expect(tripChoices(trips, 9)).toEqual([]);
  });

  it("keep the trip the advance names already, though it is closed, and never another driver's", () => {
    expect(tripChoices(trips, 7, 4).map((item) => item.id)).toEqual([2, 6, 4, 1]);
    expect(tripChoices(trips, 7, 3).map((item) => item.id)).toEqual([2, 6, 1]);
  });

  it("start a new advance at the trip on the road, as the server would, and at no trip when there is none", () => {
    expect(defaultTripId(tripChoices(trips, 7))).toBe(2);
    expect(defaultTripId(tripChoices([trip(1, 7, "created")], 7))).toBeNull();
    expect(defaultTripId([])).toBeNull();
  });
});

describe("what a correction of an advance changes", () => {
  const advance: Pick<Advance, "driver" | "trip" | "docDate" | "currency" | "amountMinor"> = { driver: { id: 7, name: "Сардор" }, trip: { id: 2, number: 14 }, docDate: "2026-11-26", currency: "UZS", amountMinor: "1000000000" };
  const same = { driverId: 7, tripId: 2, docDate: "2026-11-26", currency: "UZS", amountMinor: "1000000000" };

  it("is nothing when the form says what the advance says: nothing is sent", () => {
    expect(advanceChanged(advance, same)).toBe(false);
    expect(advanceChanged({ ...advance, trip: null }, { ...same, tripId: null })).toBe(false);
  });

  it("is something when any of the five differs", () => {
    expect(advanceChanged(advance, { ...same, driverId: 8 })).toBe(true);
    expect(advanceChanged(advance, { ...same, tripId: null })).toBe(true);
    expect(advanceChanged(advance, { ...same, tripId: 3 })).toBe(true);
    expect(advanceChanged({ ...advance, trip: null }, same)).toBe(true);
    expect(advanceChanged(advance, { ...same, docDate: "2026-11-25" })).toBe(true);
    expect(advanceChanged(advance, { ...same, currency: "USD" })).toBe(true);
    expect(advanceChanged(advance, { ...same, amountMinor: "1000000001" })).toBe(true);
  });
});

describe("the currency a return starts with", () => {
  const currencies = [
    { code: "USD", isActive: true },
    { code: "RUB", isActive: true },
    { code: "UZS", isActive: true },
    { code: "KZT", isActive: false },
  ];

  it("is the first the driver holds more than nothing of", () => {
    expect(returnCurrency(wallet([["USD", "-10000"], ["RUB", "0"], ["UZS", "800000000"]]), currencies)).toBe("UZS");
    expect(returnCurrency(wallet([["USD", "5000"], ["UZS", "800000000"]]), currencies)).toBe("USD");
  });

  it("is the first currency in use when he holds nothing, or only what is switched off or below zero", () => {
    expect(returnCurrency(wallet([]), currencies)).toBe("USD");
    expect(returnCurrency(wallet([["KZT", "500000"]]), currencies)).toBe("USD");
    expect(returnCurrency(wallet([["RUB", "-100"]]), currencies)).toBe("USD");
    expect(returnCurrency(wallet([]), [])).toBe("");
  });
});

describe("an empty wallet", () => {
  it("holds nothing and awaits nothing", () => {
    expect(isEmptyWallet(wallet([]))).toBe(true);
    expect(isEmptyWallet(wallet([["USD", "100"]]))).toBe(false);
    expect(isEmptyWallet(wallet([], [["USD", "100"]]))).toBe(false);
  });
});

describe("the card of an advance that waits for the driver", () => {
  it("is another card once the advance was corrected: the question about the old amount is not answered for the new one", () => {
    const shown = { id: "a1", issueDocumentId: "d1" };
    expect(pendingCardKey(shown)).toBe(pendingCardKey({ ...shown }));
    expect(pendingCardKey({ id: "a1", issueDocumentId: "d2" })).not.toBe(pendingCardKey(shown));
    expect(pendingCardKey({ id: "a2", issueDocumentId: "d1" })).not.toBe(pendingCardKey(shown));
  });

  it("goes when the issue was cancelled or is not his any more, is read again when it was corrected, and shows any other refusal", () => {
    expect(confirmRefusal(new ApiError("advance_cancelled", 409))).toBe("gone");
    expect(confirmRefusal(new ApiError("not_found", 404))).toBe("gone");
    expect(confirmRefusal(new ApiError("advance_changed", 409))).toBe("changed");
    for (const code of ["id_conflict", "period_closed", "no_driver_card", "network", "unknown"]) expect(confirmRefusal(new ApiError(code, 409)), code).toBe("error");
    expect(confirmRefusal(new Error("anything else"))).toBe("error");
  });

  it("says in both languages that the advance was corrected and is to be looked at again", () => {
    expect(DICTIONARY.ru["wallet.changed"]).toMatch(/исправили/);
    expect(DICTIONARY.uz["wallet.changed"]).toMatch(/tuzatildi/);
  });
});

describe("the day of the road", () => {
  it("counts the day he left as the first, and never less than one", () => {
    expect(daysOnRoad("2026-12-16", new Date(2026, 11, 16, 23, 50))).toBe(1);
    expect(daysOnRoad("2026-12-14", new Date(2026, 11, 16, 0, 5))).toBe(3);
    expect(daysOnRoad("2026-11-30", new Date(2026, 11, 2, 12))).toBe(3);
    expect(daysOnRoad("2026-12-20", new Date(2026, 11, 16, 12))).toBe(1);
  });
});
