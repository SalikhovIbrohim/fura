import { describe, expect, it } from "vitest";
import { inviteCodeFrom, mayRestoreSession, signInWithInvite, withoutInviteParam } from "./invite-code";

const CODE = "Zk3vQ0aB9xYtL_m-2pRw7A";
const OTHER = "AAAAAAAAAAAAAAAAAAAAAA";
/** Telegram's launch data, as much of it as matters here: a query string, the code in `start_param`. */
const launch = (startParam?: string) =>
  new URLSearchParams([
    ["user", '{"id":1001,"first_name":"Test","language_code":"ru"}'],
    ...(startParam === undefined ? [] : [["start_param", startParam]]),
    ["auth_date", "1767000000"],
    ["hash", "ab".repeat(32)],
  ]).toString();

describe("the invite code a page was opened with", () => {
  it("is the start_param of Telegram's launch data", () => {
    expect(inviteCodeFrom("https://safar.example.uz/", launch(CODE))).toBe(CODE);
    expect(inviteCodeFrom(`https://safar.example.uz/#tgWebAppData=${encodeURIComponent(launch(CODE))}&tgWebAppVersion=8.0`, launch(CODE))).toBe(CODE);
  });

  it("is tgWebAppStartParam of the address Telegram opened, in the query or in the fragment", () => {
    expect(inviteCodeFrom(`https://safar.example.uz/?tgWebAppStartParam=${CODE}`, launch())).toBe(CODE);
    expect(inviteCodeFrom(`https://safar.example.uz/#tgWebAppData=x&tgWebAppStartParam=${CODE}`, null)).toBe(CODE);
  });

  it("is ?invite= of an ordinary link", () => {
    expect(inviteCodeFrom(`https://safar.example.uz/?invite=${CODE}`, null)).toBe(CODE);
    expect(inviteCodeFrom(`http://localhost:5173/?lang=uz&invite=${CODE}#top`, null)).toBe(CODE);
  });

  it("takes the launch data first, then Telegram's address, then ?invite=", () => {
    const both = `https://safar.example.uz/?invite=${OTHER}&tgWebAppStartParam=${CODE}`;
    expect(inviteCodeFrom(both, launch("B".repeat(22)))).toBe("B".repeat(22));
    expect(inviteCodeFrom(both, launch())).toBe(CODE);
    expect(inviteCodeFrom(both, null)).toBe(CODE);
    expect(inviteCodeFrom(`https://safar.example.uz/?invite=${OTHER}`, launch())).toBe(OTHER);
  });

  it("passes over what is not a code, and goes on to the next place", () => {
    // A start parameter of some other use, and a link cut short.
    expect(inviteCodeFrom(`https://safar.example.uz/?invite=${CODE}`, launch("promo"))).toBe(CODE);
    expect(inviteCodeFrom("https://safar.example.uz/?invite=short", null)).toBeNull();
    expect(inviteCodeFrom(`https://safar.example.uz/?invite=${CODE}%20`, null)).toBeNull();
    expect(inviteCodeFrom(`https://safar.example.uz/?invite=${"x".repeat(65)}`, null)).toBeNull();
    expect(inviteCodeFrom("https://safar.example.uz/?invite=", null)).toBeNull();
  });

  it("is nothing without a link", () => {
    expect(inviteCodeFrom("https://safar.example.uz/", null)).toBeNull();
    expect(inviteCodeFrom("https://safar.example.uz/", launch())).toBeNull();
    expect(inviteCodeFrom("not an address", null)).toBeNull();
    expect(inviteCodeFrom("not an address", "not launch data")).toBeNull();
  });
});

describe("the address without the invite", () => {
  it("loses ?invite= and keeps the rest", () => {
    expect(withoutInviteParam(`https://safar.example.uz/?invite=${CODE}`)).toBe("/");
    expect(withoutInviteParam(`https://safar.example.uz/people?lang=uz&invite=${CODE}&x=1#tgWebAppData=abc`)).toBe("/people?lang=uz&x=1#tgWebAppData=abc");
  });

  it("is left alone when there is no invite in it", () => {
    expect(withoutInviteParam("https://safar.example.uz/?lang=uz#top")).toBeNull();
    expect(withoutInviteParam("not an address")).toBeNull();
  });
});

describe("an invite and a session that still stands", () => {
  it("a browser asks for the earlier sign-in only when there is no invite to send", () => {
    expect(mayRestoreSession(null)).toBe(true);
    expect(mayRestoreSession(CODE)).toBe(false);
  });
});

describe("a sign-in that carries the invite", () => {
  /** What the page keeps, as `pendingInvite` and `forgetInvite` see it. */
  const kept = (code: string | null) => {
    const box = { code };
    return { box, read: () => box.code, forget: () => void (box.code = null) };
  };

  it("sends the code and forgets it once the sign-in has let the person in", async () => {
    const { box, read, forget } = kept(CODE);
    const sent: Array<string | null> = [];

    const result = await signInWithInvite(async (invite) => (sent.push(invite), "me"), read, forget);

    expect([result, sent, box.code]).toEqual(["me", [CODE], null]);
  });

  it("keeps the code when the sign-in fails, so the next try sends it again", async () => {
    const { box, read, forget } = kept(CODE);

    await expect(signInWithInvite(() => Promise.reject(new Error("network")), read, forget)).rejects.toThrow("network");

    expect(box.code).toBe(CODE);
  });

  it("sends null without an invite, and forgets nothing", async () => {
    const { read } = kept(null);
    let forgotten = false;

    await signInWithInvite(async (invite) => expect(invite).toBeNull(), read, () => void (forgotten = true));

    expect(forgotten).toBe(false);
  });

  it("does not forget a code that replaced the one it sent", async () => {
    const { box, read, forget } = kept(CODE);

    await signInWithInvite(async () => void (box.code = OTHER), read, forget);

    expect(box.code).toBe(OTHER);
  });
});
