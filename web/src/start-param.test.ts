import { describe, expect, it } from "vitest";
import { inviteCodeFrom } from "./invite-code";
import { sectionsOf } from "./sections";
import { parseStartTarget, sectionOfTarget, startTargetFrom } from "./start-param";

const INVITE = "Zk3vQ0aB9xYtL_m-2pRw7A";
/** Telegram's launch data, as much of it as matters here: a query string, the code in `start_param`. */
const launch = (startParam?: string) =>
  new URLSearchParams([
    ["user", '{"id":1001,"first_name":"Test","language_code":"ru"}'],
    ...(startParam === undefined ? [] : [["start_param", startParam]]),
    ["auth_date", "1767000000"],
    ["hash", "ab".repeat(32)],
  ]).toString();

describe("the screen a code names", () => {
  it("is a trip, a driver or a client by its id", () => {
    expect(parseStartTarget("trip-41")).toEqual({ kind: "trip", id: 41 });
    expect(parseStartTarget("driver-7")).toEqual({ kind: "driver", id: 7 });
    expect(parseStartTarget("requests")).toEqual({ kind: "requests" });
    expect(sectionOfTarget({ kind: "requests" }, sectionsOf("owner"))).toBe("cash");
    expect(sectionOfTarget({ kind: "coupons" }, sectionsOf("driver"))).toBe("road");
    expect(sectionOfTarget({ kind: "desk" }, sectionsOf("office"))).toBe("desk");
    expect(sectionOfTarget({ kind: "wallet" }, sectionsOf("owner"))).toBeNull();
    expect(parseStartTarget("client-123456789012")).toEqual({ kind: "client", id: 123456789012 });
  });

  it("is nothing for what is no such code", () => {
    for (const text of ["", "trip", "trip-", "trip-0", "trip-041", "trip-4.1", "trip--4", "Trip-4", "trip-4 ", " trip-4", "load-4", "trip-4-5", "driver-1234567890123", "trip-4a", INVITE, "promo", null, undefined]) {
      expect(parseStartTarget(text), String(text)).toBeNull();
    }
  });
});

describe("the screen a page was opened for", () => {
  it("is the start_param of Telegram's launch data", () => {
    expect(startTargetFrom("https://safar.example.uz/", launch("trip-41"))).toEqual({ kind: "trip", id: 41 });
    expect(startTargetFrom(`https://safar.example.uz/#tgWebAppData=${encodeURIComponent(launch("driver-7"))}&tgWebAppVersion=8.0`, launch("driver-7"))).toEqual({ kind: "driver", id: 7 });
  });

  it("is tgWebAppStartParam of the address Telegram opened, in the query or in the fragment", () => {
    expect(startTargetFrom("https://safar.example.uz/?tgWebAppStartParam=client-9", launch())).toEqual({ kind: "client", id: 9 });
    expect(startTargetFrom("https://safar.example.uz/#tgWebAppData=x&tgWebAppStartParam=trip-3", null)).toEqual({ kind: "trip", id: 3 });
  });

  it("takes the launch data first, then the query, then the fragment, and passes over what is no such code", () => {
    const both = "https://safar.example.uz/?tgWebAppStartParam=driver-2#tgWebAppStartParam=client-3";
    expect(startTargetFrom(both, launch("trip-1"))).toEqual({ kind: "trip", id: 1 });
    expect(startTargetFrom(both, launch())).toEqual({ kind: "driver", id: 2 });
    expect(startTargetFrom(both, launch("promo"))).toEqual({ kind: "driver", id: 2 });
    expect(startTargetFrom("https://safar.example.uz/#tgWebAppStartParam=client-3", null)).toEqual({ kind: "client", id: 3 });
  });

  it("is nothing without a link, for an address that cannot be read, and for an ordinary query", () => {
    expect(startTargetFrom("https://safar.example.uz/", null)).toBeNull();
    expect(startTargetFrom("https://safar.example.uz/", launch())).toBeNull();
    expect(startTargetFrom("not an address", null)).toBeNull();
    // Only Telegram hands a start parameter: "?open=" or "?invite=" of a link somebody typed opens nothing.
    expect(startTargetFrom("https://safar.example.uz/?open=trip-4&invite=trip-4", null)).toBeNull();
  });
});

describe("an invite and a screen", () => {
  it("are never taken for each other: an invite code names no screen, and the code of a screen is no invite", () => {
    // The page was opened by an invite link: the reader of invites has it, the reader of screens has nothing.
    expect(inviteCodeFrom("https://safar.example.uz/", launch(INVITE))).toBe(INVITE);
    expect(startTargetFrom("https://safar.example.uz/", launch(INVITE))).toBeNull();
    expect(inviteCodeFrom(`https://safar.example.uz/?tgWebAppStartParam=${INVITE}`, null)).toBe(INVITE);
    expect(startTargetFrom(`https://safar.example.uz/?tgWebAppStartParam=${INVITE}`, null)).toBeNull();
    // The page was opened by a notification of the bot: the other way round.
    for (const code of ["trip-41", "driver-7", "client-123456789012"]) {
      expect(startTargetFrom("https://safar.example.uz/", launch(code))).not.toBeNull();
      expect(inviteCodeFrom("https://safar.example.uz/", launch(code))).toBeNull();
      expect(inviteCodeFrom(`https://safar.example.uz/?tgWebAppStartParam=${code}&invite=${code}`, null)).toBeNull();
    }
    // An invite in "?invite=" still works when Telegram's start parameter names a screen.
    expect(inviteCodeFrom(`https://safar.example.uz/?invite=${INVITE}`, launch("trip-41"))).toBe(INVITE);
    // The longest code of a screen is shorter than the shortest invite code.
    expect("driver-123456789012".length).toBeLessThan(22);
  });
});

describe("the section of a screen", () => {
  it("is the trips for a trip, the cash desk for a driver, the reports for a client and a truck, for the owner and the admin", () => {
    for (const role of ["owner", "admin"] as const) {
      expect(sectionOfTarget({ kind: "trip", id: 1 }, sectionsOf(role))).toBe("trips");
      expect(sectionOfTarget({ kind: "driver", id: 1 }, sectionsOf(role))).toBe("cash");
      expect(sectionOfTarget({ kind: "client", id: 1 }, sectionsOf(role))).toBe("reports");
      expect(sectionOfTarget({ kind: "truck", id: 1 }, sectionsOf(role))).toBe("reports");
      expect(sectionOfTarget({ kind: "build", id: 1 }, sectionsOf(role))).toBe("trips");
    }
  });

  it("is none for a person who has no such section, and none without a target", () => {
    for (const role of ["driver", "office"] as const) {
      for (const kind of ["trip", "driver", "client"] as const) expect(sectionOfTarget({ kind, id: 1 }, sectionsOf(role))).toBeNull();
    }
    expect(sectionOfTarget(null, sectionsOf("owner"))).toBeNull();
  });
});
