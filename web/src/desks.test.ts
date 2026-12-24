import { describe, expect, it } from "vitest";
import type { CashOperation, DeskTransfer, MoneyRequest, PaymentRequest } from "./api";
import { addedUp, byDay, freeInMain, hasTwin, moreForPayment, shownOperations, transferSign } from "./desks";

const transfer = (over: Partial<DeskTransfer>): DeskTransfer => ({ id: "t", from: null, to: { id: 1, name: "Офис" }, currency: "USD", amountMinor: "100", status: "pending", createdAt: "", createdBy: null, decidedAt: null, ...over });
const expense = { kind: "cash_expense", docDate: "2026-12-24", currency: "USD", amountMinor: "-500", hiddenAt: null, replacedBy: null, category: { id: 7 }, truck: { id: 3 }, trip: null } as unknown as CashOperation;

describe("the desks of the owner", () => {
  it("adds the money of the desks up by currency, the dollar first, and leaves out what comes to nothing", () => {
    expect(addedUp([[{ currency: "UZS", amountMinor: "9007199254740993" }, { currency: "KZT", amountMinor: "5" }], [{ currency: "USD", amountMinor: "-1" }, { currency: "KZT", amountMinor: "-5" }, { currency: "UZS", amountMinor: "2" }]])).toEqual([
      { currency: "USD", amountMinor: "-1" },
      { currency: "UZS", amountMinor: "9007199254740995" },
    ]);
  });

  it("counts what is on its way out of the owner's desk as given", () => {
    const board = { main: [{ currency: "USD", amountMinor: "1000" }], transfers: [transfer({}), transfer({ amountMinor: "300" }), transfer({ currency: "UZS" }), transfer({ from: { id: 1, name: "Офис" }, to: null })] };
    expect([freeInMain(board, "USD"), freeInMain(board, "UZS"), freeInMain(board, "KZT")]).toEqual(["600", "-100", "0"]);
  });

  it("knows the same entry written twice, and no other", () => {
    const entry = { kind: "cash_expense" as const, docDate: "2026-12-24", currency: "USD", amountMinor: "500", categoryId: 7, truckId: 3, tripId: null };
    expect(hasTwin([expense], entry)).toBe(true);
    for (const other of [{ docDate: "2026-12-23" }, { amountMinor: "501" }, { categoryId: 8 }, { truckId: 4 }, { currency: "KZT" }, { tripId: 1 }]) expect(hasTwin([expense], { ...entry, ...other })).toBe(false);
    expect(hasTwin([{ ...expense, hiddenAt: "2026-12-24T10:00:00Z" }], entry)).toBe(false);
    // An expense of a trip is known by its trip: the truck is the trip's own.
    expect(hasTwin([{ ...expense, trip: { id: 1, number: 1 } }], { ...entry, truckId: null, tripId: 1 })).toBe(true);
  });

  it("shows a cancelled entry, but neither a corrected one nor a reversal; an opening balance to the admin alone", () => {
    const rows = [expense, { ...expense, hiddenAt: "x" }, { ...expense, hiddenAt: "x", replacedBy: "d" }, { ...expense, kind: "reversal" as const }, { ...expense, kind: "opening_balance" as const }];
    expect([shownOperations(rows, false).length, shownOperations(rows, true).length]).toEqual([2, 3]);
  });

  it("puts rows under their days, and says which way a transfer went", () => {
    expect(byDay(["a1", "a2", "b1"], (row) => row[0]!)).toEqual([{ day: "a", rows: ["a1", "a2"] }, { day: "b", rows: ["b1"] }]);
    expect([transferSign(transfer({}), 1), transferSign(transfer({}), null), transferSign(transfer({ to: null }), null)]).toEqual(["in", "out", "in"]);
  });

  it("says what a driver lacks for a payment, as the server will ask for it", () => {
    const payment = (id: string, amountMinor: string, status: PaymentRequest["status"] = "pending", driver = 1) => ({ id, status, amountMinor, currency: "RUB", driver: { id: driver, name: "" } }) as PaymentRequest;
    const coming = { driver: { id: 1, name: "" }, currency: "RUB", paymentRequestId: "b", state: "approved", amountMinor: "300" } as MoneyRequest;
    const diesel = payment("a", "1000");
    expect(moreForPayment(diesel, "400", [], [diesel])).toBe("600");
    expect(moreForPayment(diesel, "2000", [], [diesel])).toBe("0");
    expect(moreForPayment(diesel, "-50", [], [diesel])).toBe("1000");
    // Another payment takes 700 of it, and 300 is on its way for that one.
    expect(moreForPayment(diesel, "800", [coming, { ...coming, paymentRequestId: null }], [diesel, payment("b", "700", "approved"), payment("c", "900", "approved", 2)])).toBe("600");
  });
});
