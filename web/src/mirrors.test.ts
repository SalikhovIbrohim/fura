import { describe, expect, it } from "vitest";
import type { MirrorsStatus, QueueStatus } from "./api";
import { DICTIONARY, type TextKey } from "./i18n";
import { STATE_TEXT, channelStateOf, confirmProblemOf, dayOf, formatMoment, isSinceDay, localToday, parseDueDays, problemTextOf, setupTextOf, sinceChoice } from "./mirrors";

const queue = (changes: Partial<QueueStatus> = {}): QueueStatus => ({ lastSuccessAt: null, pending: 0, failed: 0, skipped: 0, skippedSince: null, problem: null, oldestFailure: null, ...changes });
const status = (telegram: Partial<MirrorsStatus["telegram"]> = {}, sheets: Partial<MirrorsStatus["sheets"]> = {}): MirrorsStatus => ({
  telegram: { configured: false, botConfigured: true, groupBound: false, topics: false, ...queue(), ...telegram },
  sheets: { configured: false, keyConfigured: false, sheetNamed: false, serviceAccountEmail: null, ...queue(), ...sheets },
  notifications: { pending: 0, failed: 0, lastSuccessAt: null, notStarted: [] },
});

describe("how a channel stands", () => {
  it("is off while it is not configured, whatever its queue holds", () => {
    expect(channelStateOf({ configured: false, ...queue({ skipped: 40, failed: 2, problem: "forbidden" }) })).toBe("off");
  });

  it("names what matters most first: what holds it up, then what was given up, then what waits", () => {
    expect(channelStateOf({ configured: true, ...queue({ problem: "forbidden", failed: 3, pending: 9 }) })).toBe("problem");
    expect(channelStateOf({ configured: true, ...queue({ failed: 3, pending: 9 }) })).toBe("failed");
    expect(channelStateOf({ configured: true, ...queue({ pending: 9 }) })).toBe("waiting");
    expect(channelStateOf({ configured: true, ...queue({ skipped: 100 }) })).toBe("ok");
    expect(channelStateOf({ configured: true, ...queue() })).toBe("ok");
  });

  it("has words for every state, in both languages", () => {
    for (const key of Object.values(STATE_TEXT)) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
    }
  });
});

describe("what holds a channel up", () => {
  it("is said in the channel's own words for the codes the server gives", () => {
    expect(problemTextOf("telegram", "forbidden")).toBe("mirrors.problem.telegram.forbidden");
    expect(problemTextOf("telegram", "no_topic_rights")).toBe("mirrors.problem.telegram.noTopicRights");
    expect(problemTextOf("sheets", "forbidden")).toBe("mirrors.problem.sheets.forbidden");
    expect(problemTextOf("sheets", "unauthorized")).toBe("mirrors.problem.sheets.unauthorized");
    expect(problemTextOf("sheets", "not_found")).toBe("mirrors.problem.sheets.notFound");
    expect(problemTextOf("telegram", "rate_limited")).toBe(problemTextOf("sheets", "rate_limited"));
  });

  it("is said in general words for a code the app does not know, and never by a key that is not in the dictionary", () => {
    expect(problemTextOf("telegram", "something_new")).toBe("mirrors.problem.other");
    expect(problemTextOf("sheets", "toString")).toBe("mirrors.problem.other");
    const codes = ["forbidden", "unauthorized", "not_found", "unreachable", "rate_limited", "refused", "no_topic_rights", "internal", "no_document"];
    for (const channel of ["telegram", "sheets"] as const) {
      for (const code of codes) {
        const key: TextKey = problemTextOf(channel, code);
        expect(DICTIONARY.ru[key], `${channel} ${code}`).toBeTruthy();
        expect(DICTIONARY.uz[key], `${channel} ${code}`).toBeTruthy();
      }
    }
  });
});

describe("what a channel still needs", () => {
  it("is the bot first and the command /bind then, for Telegram", () => {
    expect(setupTextOf(status({ botConfigured: false }), "telegram")).toBe("mirrors.setup.telegram.noBot");
    expect(setupTextOf(status({ botConfigured: true }), "telegram")).toBe("mirrors.setup.telegram.bind");
    expect(setupTextOf(status({ configured: true, groupBound: true }), "telegram")).toBeNull();
  });

  it("is the key on the server first and the spreadsheet then, for the sheet", () => {
    expect(setupTextOf(status({}, { keyConfigured: false, sheetNamed: true }), "sheets")).toBe("mirrors.setup.sheets.noKey");
    expect(setupTextOf(status({}, { keyConfigured: true }), "sheets")).toBe("mirrors.setup.sheets.name");
    expect(setupTextOf(status({}, { configured: true, keyConfigured: true, sheetNamed: true }), "sheets")).toBeNull();
  });
});

describe("the day of 'send what was skipped since'", () => {
  it("offers today, never the oldest day: one tap must not send everything that was ever skipped", () => {
    const old = new Date(2024, 2, 3, 12, 0, 0).toISOString();
    expect(sinceChoice(old, "2026-11-26")).toEqual({ value: "2026-11-26", min: "2024-03-03" });
    expect(sinceChoice(null, "2026-11-26")).toEqual({ value: "2026-11-26", min: "2026-11-26" });
  });

  it("knows the day of the oldest skipped event, by the calendar of the device, and never after today", () => {
    const noon = new Date(2026, 10, 20, 12, 0, 0);
    expect(dayOf(noon.toISOString(), "2026-11-26")).toBe("2026-11-20");
    expect(dayOf(null, "2026-11-26")).toBe("2026-11-26");
    expect(dayOf("not a moment", "2026-11-26")).toBe("2026-11-26");
    expect(dayOf(new Date(2027, 0, 5, 12).toISOString(), "2026-11-26")).toBe("2026-11-26");
    expect(localToday(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });

  it("shows a moment by the clock of the device, and nothing for what is no moment", () => {
    expect(formatMoment(new Date(2026, 10, 5, 9, 7).toISOString())).toBe("05.11.2026 09:07");
    expect(formatMoment(null)).toBe("");
    expect(formatMoment("yesterday")).toBe("");
  });

  it("is a day the calendar has, not after today", () => {
    expect(isSinceDay("2026-11-26", "2026-11-26")).toBe(true);
    expect(isSinceDay("2026-01-01", "2026-11-26")).toBe(true);
    for (const bad of ["2026-11-27", "2026-02-30", "2026-13-01", "26.11.2026", "", "2026-1-1"]) expect(isSinceDay(bad, "2026-11-26"), bad).toBe(false);
  });
});

describe("the days a client has to pay", () => {
  it("are a whole number from 0 to 3650", () => {
    expect(parseDueDays("30")).toBe(30);
    expect(parseDueDays(" 0 ")).toBe(0);
    expect(parseDueDays("3650")).toBe(3650);
    for (const bad of ["", "3651", "-1", "1.5", "30 дней", "1e2", "99999"]) expect(parseDueDays(bad), bad).toBeNull();
  });
});

describe("why a driver cannot confirm an advance", () => {
  it("is nothing for a driver with a working access", () => {
    expect(confirmProblemOf({ hasAccount: true, canConfirm: true })).toBeNull();
  });

  it("is a card nobody is linked to, or an account whose access is closed", () => {
    expect(confirmProblemOf({ hasAccount: false, canConfirm: false })).toBe("noAccount");
    expect(confirmProblemOf({ hasAccount: true, canConfirm: false })).toBe("noAccess");
  });
});
