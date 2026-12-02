import { describe, expect, it } from "vitest";
import type { MonthEndLine, MonthEndStatus } from "./api";
import { DICTIONARY, type TextKey } from "./i18n";
import { BALANCE_KINDS, KIND_TEXT, NEXT_TEXT, canClose, changesAnything, groupLines, nextStateOf, nextTextOf, partyOf, periodNextTextOf, signOf, signedUsd, sumMinor } from "./month-end";

type Next = NonNullable<MonthEndStatus["next"]>;

const next = (changes: Partial<Next> = {}): Next => ({
  day: "2026-10-31",
  autoFrom: "2026-11-01",
  due: false,
  canRun: false,
  waitsFor: null,
  missingRates: [],
  preview: { asOf: "2026-10-20", provisional: true, lines: [], totalUsdMinor: "0" },
  ...changes,
});
const status = (changes: Partial<Next> | null, auto = true): Pick<MonthEndStatus, "next" | "auto"> => ({ auto, next: changes === null ? null : next(changes) });
const line = (changes: Partial<MonthEndLine> = {}): MonthEndLine => ({
  kind: "cash",
  driver: null,
  client: null,
  currency: "UZS",
  amountMinor: "1260000000",
  usdMinor: "100000",
  unitsPerUsd: "12500",
  targetUsdMinor: "100800",
  differenceUsdMinor: "800",
  ...changes,
});

describe("how the next closing stands", () => {
  it("is nothing while the company has no documents", () => {
    expect(nextStateOf(status(null))).toBe("none");
    expect(canClose(status(null))).toBe(false);
  });

  it("is a running month until its last day, the last day on that day, and a month that has ended after it", () => {
    expect(nextStateOf(status({}))).toBe("running");
    expect(nextStateOf(status({ canRun: true }))).toBe("lastDay");
    expect(nextStateOf(status({ canRun: true, due: true }))).toBe("soon");
    // In its days of grace the month is open and the server names the day it closes it; the admin may close it now.
    expect(nextStateOf(status({ canRun: true, due: true, waitsFor: "grace", autoFrom: "2026-11-06" }))).toBe("grace");
    expect(nextTextOf(status({ canRun: true, due: true, waitsFor: "grace", autoFrom: "2026-11-06" }))).toBe("closing.next.grace");
    expect(canClose(status({ canRun: true, due: true, waitsFor: "grace" }))).toBe(true);
    expect(canClose(status({ canRun: true, due: true, waitsFor: "grace", missingRates: ["UZS"] }))).toBe(false);
  });

  it("the settings say when the next month is closed by itself, with the day the server named: before that day, once it has come, and when the month is the admin's to close", () => {
    const period = (today: string, next: { day: string; due: boolean; autoCloseOn: string | null } | null) => ({ today, next });
    expect(periodNextTextOf(period("2026-10-20", null))).toBeNull();
    // While the month runs and in its days of grace: the day is named.
    expect(periodNextTextOf(period("2026-10-20", { day: "2026-10-31", due: false, autoCloseOn: "2026-11-06" }))).toBe("closing.period.next.auto");
    expect(periodNextTextOf(period("2026-11-05", { day: "2026-10-31", due: true, autoCloseOn: "2026-11-06" }))).toBe("closing.period.next.auto");
    // The day has come and the month is still there: within minutes, or it waits for a rate.
    expect(periodNextTextOf(period("2026-11-06", { day: "2026-10-31", due: true, autoCloseOn: "2026-11-06" }))).toBe("closing.period.next.due");
    expect(periodNextTextOf(period("2026-11-09", { day: "2026-10-31", due: true, autoCloseOn: "2026-11-06" }))).toBe("closing.period.next.due");
    // The server will not close it: said once the month has ended, not while it runs.
    expect(periodNextTextOf(period("2026-11-02", { day: "2026-10-31", due: true, autoCloseOn: null }))).toBe("closing.period.next.byHand");
    expect(periodNextTextOf(period("2026-10-20", { day: "2026-10-31", due: false, autoCloseOn: null }))).toBeNull();
    for (const key of ["closing.period.next.auto", "closing.period.next.due", "closing.period.next.byHand", "closing.next.grace"] as const) {
      for (const lang of ["ru", "uz"] as const) expect(DICTIONARY[lang][key], `${lang} ${key}`).toContain("{day}");
    }
    for (const lang of ["ru", "uz"] as const) for (const key of ["closing.period.next.auto", "closing.next.grace", "closing.next.running", "closing.next.lastDay"] as const) expect(DICTIONARY[lang][key], `${lang} ${key}`).toContain("{from}");
  });

  it("says what a month that has ended waits for", () => {
    expect(nextStateOf(status({ canRun: true, due: true, waitsFor: "no_rate", missingRates: ["RUB"] }))).toBe("noRate");
    expect(nextStateOf(status({ canRun: true, due: true, waitsFor: "admin" }))).toBe("admin");
    expect(nextStateOf(status({ canRun: true, due: true, waitsFor: "auto_off" }))).toBe("autoOff");
  });

  it("offers the button from the last day on, and not while a rate of that day is missing", () => {
    expect(canClose(status({}))).toBe(false);
    expect(canClose(status({ canRun: true }))).toBe(true);
    expect(canClose(status({ canRun: true, due: true, waitsFor: "admin" }))).toBe(true);
    expect(canClose(status({ canRun: true, due: true, waitsFor: "no_rate", missingRates: ["RUB"] }))).toBe(false);
    // The last day itself, with a rate the bank has not published yet.
    expect(canClose(status({ canRun: true, missingRates: ["UZS"] }))).toBe(false);
  });

  it("has a sentence for every state, and another for a server that does not close months by itself", () => {
    expect(nextTextOf(status({}))).toBe("closing.next.running");
    expect(nextTextOf(status({}, false))).toBe("closing.next.running.byHand");
    expect(nextTextOf(status({ canRun: true }))).toBe("closing.next.lastDay");
    expect(nextTextOf(status({ canRun: true }, false))).toBe("closing.next.lastDay.byHand");
    expect(nextTextOf(status({ canRun: true, due: true, waitsFor: "auto_off" }, false))).toBe("closing.next.autoOff");
    expect(nextTextOf(status({ canRun: true, due: true, waitsFor: "no_rate" }, false))).toBe("closing.next.noRate");
    expect(nextTextOf(status(null, false))).toBe("closing.next.none");

    const keys: TextKey[] = [...Object.values(NEXT_TEXT), "closing.next.running.byHand", "closing.next.lastDay.byHand", ...Object.values(KIND_TEXT)];
    for (const key of keys) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });
});

describe("the lines of a revaluation", () => {
  const driver = { id: 7, name: "Алишер" };
  const client = { id: 3, name: "Клиент" };
  const lines = [
    line({ kind: "debt", client, differenceUsdMinor: "-15830" }),
    line({ kind: "wallet", driver, currency: "RUB", differenceUsdMinor: "2750" }),
    line({ kind: "cash", differenceUsdMinor: "3750" }),
    line({ kind: "wallet", driver, differenceUsdMinor: "2000" }),
  ];

  it("come by their kind, in the order of the screen, each kind with what it gains", () => {
    const groups = groupLines(lines);
    expect(groups.map((group) => group.kind)).toEqual([...BALANCE_KINDS]);
    expect(groups.map((group) => group.differenceUsdMinor)).toEqual(["3750", "4750", "-15830"]);
    expect(groups[1]!.lines.map((item) => item.currency)).toEqual(["RUB", "UZS"]);
    expect(groups.every((group) => !group.unknown)).toBe(true);
  });

  it("leave out a kind that has no balance", () => {
    expect(groupLines(lines.filter((item) => item.kind !== "wallet")).map((group) => group.kind)).toEqual(["cash", "debt"]);
    expect(groupLines([])).toEqual([]);
  });

  it("say when a line has no rate yet: the sum is of the others", () => {
    const [group] = groupLines([line({ differenceUsdMinor: "500" }), line({ currency: "RUB", unitsPerUsd: null, targetUsdMinor: null, differenceUsdMinor: null })]);
    expect(group).toMatchObject({ differenceUsdMinor: "500", unknown: true });
  });

  it("name the driver of a wallet and the client of a debt; the cash desk has nobody", () => {
    expect(partyOf(line({ kind: "wallet", driver }))).toBe("Алишер");
    expect(partyOf(line({ kind: "debt", client }))).toBe("Клиент");
    expect(partyOf(line())).toBeNull();
  });

  it("change something when a balance differs or waits for its rate, and nothing when every balance is where it is carried", () => {
    expect(changesAnything(lines)).toBe(true);
    expect(changesAnything([line({ differenceUsdMinor: "0" })])).toBe(false);
    expect(changesAnything([line({ differenceUsdMinor: null })])).toBe(true);
    expect(changesAnything([])).toBe(false);
  });
});

describe("sums and signs", () => {
  it("adds cents as whole numbers of any size", () => {
    expect(sumMinor(["3750", "4750", "-15830"])).toBe("-7330");
    expect(sumMinor(["9007199254740993", "9007199254740993"])).toBe("18014398509481986");
    expect(sumMinor([])).toBe("0");
    expect(sumMinor([null, "12", "abc", "1.5"])).toBe("12");
  });

  it("reads a difference with its sign, and nothing at all without one", () => {
    expect(signedUsd("3750")).toBe("+37.50");
    expect(signedUsd("-7330")).toBe("\u{2212}73.30");
    expect(signedUsd("0")).toBe("0.00");
    expect(signedUsd("-0")).toBe("0.00");
    expect(signedUsd("123456789")).toBe("+1\u{A0}234\u{A0}567.89");
  });

  it("says which way a difference goes", () => {
    expect(signOf("1")).toBe("gain");
    expect(signOf("-1")).toBe("loss");
    expect(signOf("0")).toBe("none");
    expect(signOf(null)).toBe("none");
  });
});
