import { describe, expect, it } from "vitest";
import { DICTIONARY, guessLang, LANGS, translate, type TextKey } from "./i18n";

const keys = (lang: (typeof LANGS)[number]) => Object.keys(DICTIONARY[lang]).sort();
const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

describe("the dictionary", () => {
  it("has the same keys in both languages", () => {
    expect(keys("uz")).toEqual(keys("ru"));
  });

  it("has no empty text", () => {
    for (const lang of LANGS) {
      for (const [key, text] of Object.entries(DICTIONARY[lang])) {
        expect(text.trim(), `${lang}: ${key}`).not.toBe("");
      }
    }
  });

  it("asks for the same words to fill in, in both languages", () => {
    for (const key of keys("ru") as TextKey[]) {
      expect(placeholders(DICTIONARY.uz[key]), key).toEqual(placeholders(DICTIONARY.ru[key]));
    }
  });

  it("writes Uzbek in Latin script", () => {
    for (const [key, text] of Object.entries(DICTIONARY.uz)) {
      // The name of the Russian language is written in Russian in either language.
      if (key === "lang.ru") continue;
      expect(text, key).not.toMatch(/[Ѐ-ӿ]/);
    }
  });

  it("has no em-dash and no stray space at the ends", () => {
    for (const lang of LANGS) {
      for (const [key, text] of Object.entries(DICTIONARY[lang])) {
        expect(text, `${lang}: ${key}`).toBe(text.trim());
        expect(text, `${lang}: ${key}`).not.toContain("—");
      }
    }
  });
});

describe("translate", () => {
  it("gives the text of the language", () => {
    expect(translate("ru", "section.settings")).toBe("Настройки");
    expect(translate("uz", "section.settings")).toBe("Sozlamalar");
  });

  it("fills in the words in braces", () => {
    expect(translate("ru", "home.greeting", { name: "Ибрагим" })).toBe("Здравствуйте, Ибрагим!");
    expect(translate("uz", "people.added", { name: "Ali" })).toBe("Qoʻshildi: Ali");
  });

  it("leaves a word nobody gave as it stands, and does not read the filling again", () => {
    expect(translate("ru", "home.greeting")).toBe("Здравствуйте, {name}!");
    expect(translate("ru", "home.greeting", {})).toBe("Здравствуйте, {name}!");
    expect(translate("ru", "home.greeting", { name: "{name} $&" })).toBe("Здравствуйте, {name} $&!");
  });
});

describe("guessLang", () => {
  it("takes the first hint that names a language of the app", () => {
    expect(guessLang(["uz"])).toBe("uz");
    expect(guessLang([null, "uz-UZ", "ru"])).toBe("uz");
    expect(guessLang([undefined, "en-US", "ru-RU"])).toBe("ru");
    expect(guessLang(["UZ_Latn"])).toBe("uz");
  });

  it("is Russian when no hint does", () => {
    expect(guessLang([])).toBe("ru");
    expect(guessLang([null, "", "en", "kk"])).toBe("ru");
  });
});
