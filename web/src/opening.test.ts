import { describe, expect, it } from "vitest";
import { errorTextKey, ApiError } from "./api";
import { DICTIONARY, type TextKey } from "./i18n";
import { IN_USE_TEXT, OPENING_KINDS, dayIsFixed, defaultDay, entryCount, formProblem, leftOf, type OpeningForm } from "./opening";

const overview = { today: "2026-11-10", closedThrough: null as string | null, launchDate: null as string | null };
const form = (changes: Partial<OpeningForm> = {}): OpeningForm => ({ kind: "cash", docDate: "2026-11-01", loadDate: "2026-11-01", partyId: "", currency: "UZS", amountMinor: "1200000000", ...changes });

describe("the day a new opening balance is offered with", () => {
  it("is today for the first balance, and the launch day for those after it", () => {
    expect(defaultDay(overview)).toBe("2026-11-10");
    expect(defaultDay({ ...overview, launchDate: "2026-11-01" })).toBe("2026-11-01");
  });

  it("is today when the launch day is in a closed period: a new balance cannot be dated there", () => {
    expect(defaultDay({ ...overview, closedThrough: "2026-10-31", launchDate: "2026-10-01" })).toBe("2026-11-10");
    expect(defaultDay({ ...overview, closedThrough: "2026-10-31", launchDate: "2026-11-01" })).toBe("2026-11-01");
  });
});

describe("the day of a balance that is corrected", () => {
  it("stays as it is once its period is closed", () => {
    expect(dayIsFixed({ docDate: "2026-10-01" }, { ...overview, closedThrough: "2026-10-31" })).toBe(true);
    expect(dayIsFixed({ docDate: "2026-10-31" }, { ...overview, closedThrough: "2026-10-31" })).toBe(true);
    expect(dayIsFixed({ docDate: "2026-11-01" }, { ...overview, closedThrough: "2026-10-31" })).toBe(false);
    expect(dayIsFixed({ docDate: "2026-10-01" }, overview)).toBe(false);
  });
});

describe("what a form of an opening balance refuses before it is sent", () => {
  it("lets through a balance of the cash desk, of a wallet and of a client that says everything", () => {
    expect(formProblem(form(), overview, false)).toBeNull();
    expect(formProblem(form({ kind: "wallet", partyId: "7" }), overview, false)).toBeNull();
    expect(formProblem(form({ kind: "debt", partyId: "3", loadDate: "2026-09-12" }), overview, false)).toBeNull();
  });

  it("refuses a day after today, a day of a closed period and no day at all", () => {
    expect(formProblem(form({ docDate: "2026-11-11" }), overview, false)).toBe("cash.badDate");
    expect(formProblem(form({ docDate: "" }), overview, false)).toBe("cash.badDate");
    expect(formProblem(form({ docDate: "2026-10-31" }), { ...overview, closedThrough: "2026-10-31" }, false)).toBe("cash.badDate");
  });

  it("does not ask about a day that stays as it is", () => {
    expect(formProblem(form({ docDate: "2026-10-01" }), { ...overview, closedThrough: "2026-10-31" }, true)).toBeNull();
  });

  it("asks a wallet for its driver and a debt for its client; the cash desk for neither", () => {
    expect(formProblem(form({ kind: "wallet" }), overview, false)).toBe("launch.badDriver");
    expect(formProblem(form({ kind: "debt" }), overview, false)).toBe("launch.badClient");
    expect(formProblem(form({ kind: "cash" }), overview, false)).toBeNull();
  });

  it("asks a debt for the day it arose: the launch day or earlier", () => {
    expect(formProblem(form({ kind: "debt", partyId: "3", loadDate: "2026-11-02" }), overview, false)).toBe("launch.badLoadDate");
    expect(formProblem(form({ kind: "debt", partyId: "3", loadDate: "" }), overview, false)).toBe("launch.badLoadDate");
    expect(formProblem(form({ kind: "debt", partyId: "3", loadDate: "2026-11-01" }), overview, false)).toBeNull();
    // The day a wallet or the desk "arose" is not asked.
    expect(formProblem(form({ kind: "wallet", partyId: "7", loadDate: "" }), overview, false)).toBeNull();
  });

  it("asks for a currency and an amount", () => {
    expect(formProblem(form({ currency: "" }), overview, false)).toBe("cash.badCurrency");
    expect(formProblem(form({ amountMinor: null }), overview, false)).toBe("cash.badAmount");
  });
});

describe("what is left of an opening debt", () => {
  it("is the debt less what was paid of it, as whole numbers of any size", () => {
    expect(leftOf({ amountMinor: "1200000000", paidMinor: "0" })).toBe("1200000000");
    expect(leftOf({ amountMinor: "1200000000", paidMinor: "500000000" })).toBe("700000000");
    expect(leftOf({ amountMinor: "9007199254740993", paidMinor: "1" })).toBe("9007199254740992");
    expect(leftOf({ amountMinor: "100", paidMinor: "100" })).toBe("0");
    expect(leftOf({ amountMinor: "100", paidMinor: "150" })).toBe("0");
  });
});

describe("the words of the launch screen", () => {
  it("say why a balance is corrected no more, for each kind, in both languages", () => {
    for (const kind of OPENING_KINDS) {
      expect(DICTIONARY.ru[IN_USE_TEXT[kind]], kind).toBeTruthy();
      expect(DICTIONARY.uz[IN_USE_TEXT[kind]], kind).toBeTruthy();
    }
  });

  it("have a text for every refusal of the server the launch screen and the closing can run into", () => {
    const codes = ["opening_in_use", "already_hidden", "period_closed", "id_conflict", "inactive", "future_date", "no_rate", "not_found", "bad_request", "stale", "not_due", "month_due", "already_closed", "forbidden"];
    const general: TextKey = errorTextKey(new ApiError("something_nobody_knows", 409));
    for (const code of codes) {
      const key = errorTextKey(new ApiError(code, 409));
      expect(key, code).not.toBe(general);
      expect(DICTIONARY.ru[key], code).toBeTruthy();
      expect(DICTIONARY.uz[key], code).toBeTruthy();
    }
  });

  it("count what was entered", () => {
    expect(entryCount({ cash: [], wallets: [], debts: [] })).toBe(0);
  });
});
