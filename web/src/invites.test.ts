import { describe, expect, it } from "vitest";
import { ApiError, errorTextKey, inviteErrorKey, withInvite } from "./api";
import { DICTIONARY, translate } from "./i18n";
import { formatDay, inviteLinkOf, shareUrl } from "./invites";

const TELEGRAM = "https://t.me/safar_fleet_bot?startapp=Zk3vQ0aB9xYtL_m-2pRw7A";
const WEB = "https://safar.example.uz/?invite=Zk3vQ0aB9xYtL_m-2pRw7A";

describe("the link to hand over", () => {
  it("is the Telegram one when there is one, the browser one otherwise", () => {
    expect(inviteLinkOf({ telegramLink: TELEGRAM, webLink: WEB })).toBe(TELEGRAM);
    expect(inviteLinkOf({ telegramLink: null, webLink: WEB })).toBe(WEB);
    expect(inviteLinkOf({ telegramLink: TELEGRAM, webLink: null })).toBe(TELEGRAM);
  });

  it("is nothing for an invite without links (used, revoked, expired)", () => {
    expect(inviteLinkOf({ telegramLink: null, webLink: null })).toBeNull();
  });
});

describe("Telegram's share page", () => {
  it("carries the link and the words, both encoded", () => {
    const text = translate("ru", "people.invite.shareText", { name: "Баходир & Co", app: "Safar" });
    const url = new URL(shareUrl(TELEGRAM, text));

    expect(`${url.origin}${url.pathname}`).toBe("https://t.me/share/url");
    expect(url.searchParams.get("url")).toBe(TELEGRAM);
    expect(url.searchParams.get("text")).toBe(text);
    // The link's own "?" and "=" do not break out of the parameter.
    expect(shareUrl(TELEGRAM, "a b")).toBe(`https://t.me/share/url?url=${encodeURIComponent(TELEGRAM)}&text=a%20b`);
  });

  it("has its words in both languages, with the name and the app", () => {
    for (const lang of ["ru", "uz"] as const) {
      const text = translate(lang, "people.invite.shareText", { name: "Ali", app: "Safar Trans" });
      expect(text).toContain("Ali");
      expect(text).toContain("Safar Trans");
      expect(text).not.toMatch(/[{}]/);
    }
  });
});

describe("a day", () => {
  it("is written with two digits for the day and the month, by the clock of the device", () => {
    expect(formatDay(new Date(2026, 11, 5, 9, 30).toISOString())).toBe("05.12.2026");
    expect(formatDay(new Date(2027, 0, 31, 23, 59).toISOString())).toBe("31.01.2027");
  });

  it("is empty for what is no moment", () => {
    expect(formatDay("soon")).toBe("");
  });
});

describe("a sign-in that an invite link did not open", () => {
  it.each(["invite_invalid", "invite_expired", "invite_revoked", "invite_used"])("%s has its own text, in both languages", (code) => {
    const key = inviteErrorKey(new ApiError(code, 403));

    expect(key).toBe(`error.${code}`);
    expect(errorTextKey(new ApiError(code, 403))).toBe(key);
    expect(DICTIONARY.ru[key!]).toMatch(/ссылк/);
    expect(DICTIONARY.uz[key!]).toMatch(/havola/);
  });

  it("is told apart from every other failure", () => {
    for (const code of ["no_access", "bad_signature", "expired", "unauthorized", "forbidden", "network", "unknown", "invite_something_new"]) {
      expect(inviteErrorKey(new ApiError(code, 403)), code).toBeNull();
    }
    expect(inviteErrorKey(new Error("invite_used"))).toBeNull();
    expect(inviteErrorKey("invite_used")).toBeNull();
  });

  it("is explained on the calm screen: a title and what to do next, in both languages", () => {
    for (const lang of ["ru", "uz"] as const) {
      expect(DICTIONARY[lang]["noAccess.invite.title"]).not.toBe("");
      expect(DICTIONARY[lang]["noAccess.invite.hint"]).toMatch(/администратора|administrator/i);
    }
  });
});

describe("the body of a sign-in", () => {
  it("carries the invite code when there is one, and nothing in its place when there is none", () => {
    expect(withInvite({ initData: "a=b" }, "Zk3vQ0aB9xYtL_m-2pRw7A")).toEqual({ initData: "a=b", invite: "Zk3vQ0aB9xYtL_m-2pRw7A" });
    expect(withInvite({ telegramId: 1001 }, null)).toEqual({ telegramId: 1001 });
    expect("invite" in withInvite({ telegramId: 1001 }, null)).toBe(false);
  });
});
