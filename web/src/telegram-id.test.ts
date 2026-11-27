import { describe, expect, it } from "vitest";
import { launchUser, parseTelegramId } from "./telegram-id";

describe("parseTelegramId", () => {
  it("takes digits, as text", () => {
    expect(parseTelegramId("123456789")).toBe("123456789");
    expect(parseTelegramId("  123 456 789 ")).toBe("123456789");
  });

  it("keeps an id larger than a number holds exactly", () => {
    expect(parseTelegramId("9007199254740993")).toBe("9007199254740993");
  });

  it("takes ids up to the largest the server keeps, and none above", () => {
    expect(parseTelegramId("9223372036854775807")).toBe("9223372036854775807");
    expect(parseTelegramId("9223372036854775806")).toBe("9223372036854775806");
    expect(parseTelegramId("9 223 372 036 854 775 807")).toBe("9223372036854775807");
    expect(parseTelegramId("1000000000000000000")).toBe("1000000000000000000");
    // One above the largest: 19 digits still, but more than 64 bits hold.
    expect(parseTelegramId("9223372036854775808")).toBeNull();
    expect(parseTelegramId("9999999999999999999")).toBeNull();
    // 20 digits.
    expect(parseTelegramId("10000000000000000000")).toBeNull();
    expect(parseTelegramId("12345678901234567890")).toBeNull();
  });

  it("refuses what is not an id", () => {
    for (const text of ["", " ", "0", "012", "-5", "12.5", "1e5", "abc", "@name", "12a", "123456789012345678901"]) {
      expect(parseTelegramId(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("launchUser", () => {
  const initData = (user: string) => new URLSearchParams({ query_id: "AAH", user, auth_date: "1700000000", hash: "ab" }).toString();

  it("reads the id and the language from Telegram's launch data", () => {
    const data = initData(JSON.stringify({ id: 279058397, first_name: "Vladislav", language_code: "uz", allows_write_to_pm: true }));
    expect(launchUser(data)).toEqual({ id: "279058397", languageCode: "uz" });
  });

  it("does not round a large id", () => {
    expect(launchUser(initData('{"id":9007199254740993,"first_name":"A"}'))).toEqual({ id: "9007199254740993", languageCode: null });
  });

  it("knows nobody when the data has no user", () => {
    expect(launchUser("auth_date=1&hash=ab")).toEqual({ id: null, languageCode: null });
    expect(launchUser("")).toEqual({ id: null, languageCode: null });
    expect(launchUser(initData("not json"))).toEqual({ id: null, languageCode: null });
  });
});
