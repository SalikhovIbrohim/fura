import { describe, expect, it } from "vitest";
import { cleanName } from "../src/names.js";
import { NUL_NAMES, UNSEEN_NAMES, codePoints } from "./helpers/names.js";

describe("a name typed by a person", () => {
  it("is stored without the blanks around it", () => {
    expect(cleanName("Sardor")).toBe("Sardor");
    expect(cleanName("  Sardor Aliev \t")).toBe("Sardor Aliev");
    expect(cleanName("\u{A0}Мега Трейд\u{A0}")).toBe("Мега Трейд");
    // The characters of no width that come along with pasted text.
    expect(cleanName("\u{FEFF}01 A 123 BC\u{200B}")).toBe("01 A 123 BC");
    expect(cleanName("\u{200B} Toshkent \u{2060}")).toBe("Toshkent");
  });

  it("keeps what is inside it as it was typed", () => {
    expect(cleanName("01  A 123 BC")).toBe("01  A 123 BC");
    expect(cleanName("Oʻzbekiston yoʻllari")).toBe("Oʻzbekiston yoʻllari");
    // A joiner inside a word belongs to the word (Persian, emoji), and so does what ends an emoji.
    expect(cleanName("می\u{200C}خواهم")).toBe("می\u{200C}خواهم");
    expect(cleanName("Ali \u{2764}\u{FE0F}")).toBe("Ali \u{2764}\u{FE0F}");
    expect(cleanName("x")).toBe("x");
    expect(cleanName("-")).toBe("-");
  });

  it.each(UNSEEN_NAMES.map((name) => [codePoints(name), name]))("is no name when it is empty to the eye: %s", (_title, name) => {
    expect(cleanName(name)).toBeNull();
  });

  it("is no name when it is empty", () => {
    expect(cleanName("")).toBeNull();
  });

  it.each(NUL_NAMES.map((name) => [codePoints(name), name]))("is no name with the NUL character in it: %s", (_title, name) => {
    expect(cleanName(name)).toBeNull();
  });
});
