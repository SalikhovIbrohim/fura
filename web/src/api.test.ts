import { describe, expect, it } from "vitest";
import { ApiError, errorCodeOf, errorTextKey, isApiError } from "./api";
import { DICTIONARY } from "./i18n";

describe("the code of a failed answer", () => {
  it("is the one the server gave", () => {
    expect(errorCodeOf(409, { error: "last_admin" })).toBe("last_admin");
    expect(errorCodeOf(403, { error: "no_access" })).toBe("no_access");
  });

  it("comes from the status when the body has none", () => {
    expect(errorCodeOf(400, null)).toBe("bad_request");
    expect(errorCodeOf(401, {})).toBe("unauthorized");
    expect(errorCodeOf(403, { error: "" })).toBe("forbidden");
    expect(errorCodeOf(404, "Not Found")).toBe("not_found");
    expect(errorCodeOf(404, { error: 404 })).toBe("not_found");
  });

  it("is unknown for anything else", () => {
    expect(errorCodeOf(500, null)).toBe("unknown");
    expect(errorCodeOf(502, "<html>")).toBe("unknown");
  });
});

describe("the text of an error", () => {
  it("is the dictionary's for every code of the contract", () => {
    for (const code of [
      "bad_signature",
      "expired",
      "no_access",
      "unauthorized",
      "forbidden",
      "bad_request",
      "already_member",
      "last_admin",
      // The reference lists.
      "duplicate",
      "not_a_driver",
      "already_linked",
      "driver_card_linked",
      "too_deep",
      "system_category",
      "system_parent",
      // The exchange rates.
      "bank_unavailable",
    ]) {
      expect(errorTextKey(new ApiError(code, 400)), code).toBe(`error.${code}`);
      expect(errorTextKey(code), code).toBe(`error.${code}`);
    }
  });

  it("says there is no connection when the server was not reached", () => {
    expect(errorTextKey(new ApiError("network", 0))).toBe("error.network");
  });

  it("is the general one for a code the app does not know, and for anything that is not an API error", () => {
    expect(errorTextKey(new ApiError("something_new", 418))).toBe("error.unknown");
    expect(errorTextKey(new ApiError("unknown", 500))).toBe("error.unknown");
    expect(errorTextKey(new TypeError("boom"))).toBe("error.unknown");
    expect(errorTextKey(undefined)).toBe("error.unknown");
    // A name every object has is not a code.
    expect(errorTextKey(new ApiError("constructor", 400))).toBe("error.unknown");
    expect(errorTextKey(new ApiError("toString", 400))).toBe("error.unknown");
  });

  it("always names a text that both languages have", () => {
    for (const code of ["last_admin", "network", "nonsense", "system_parent", "bank_unavailable"]) {
      const key = errorTextKey(code);
      expect(DICTIONARY.ru[key]).toBeTruthy();
      expect(DICTIONARY.uz[key]).toBeTruthy();
    }
  });
});

describe("isApiError", () => {
  it("is true only for an API error with that code", () => {
    expect(isApiError(new ApiError("no_access", 403), "no_access")).toBe(true);
    expect(isApiError(new ApiError("forbidden", 403), "no_access")).toBe(false);
    expect(isApiError(new Error("no_access"), "no_access")).toBe(false);
  });
});
