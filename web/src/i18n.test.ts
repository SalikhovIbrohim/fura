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

describe("the words of the exchange rates", () => {
  const rateKeys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => key.startsWith("rates.") || key === "reference.tab.rates" || key === "error.bank_unavailable");

  it("are there in both languages, each a text of its own", () => {
    expect(rateKeys.length).toBeGreaterThanOrEqual(20);
    for (const key of rateKeys) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      // Translated, not copied: only the formula "1 $ = ..." reads the same in both.
      if (key !== "rates.perDollar") expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the list, the two sources of a rate and the way back to the bank's", () => {
    expect(translate("ru", "reference.tab.rates")).toBe("Курсы валют");
    expect(translate("ru", "rates.source.cbu")).toBe("ЦБ");
    expect(translate("ru", "rates.source.manual")).toBe("вручную");
    expect(translate("ru", "rates.reset")).toBe("Вернуть курс ЦБ");
    expect(translate("ru", "rates.refresh")).toBe("Обновить с сайта ЦБ");
    expect(translate("uz", "rates.perDollar", { rate: "12 650", currency: "UZS" })).toBe("1 $ = 12 650 UZS");
  });

  it("say why a subcategory cannot go under a system category, in both languages", () => {
    expect(translate("ru", "error.system_parent")).toBe("В системную категорию нельзя добавить подкатегорию.");
    expect(translate("uz", "error.system_parent")).toBe("Tizim toifasiga kichik toifa qoʻshib boʻlmaydi.");
  });
});

describe("the words of the cash desk", () => {
  const cashKeys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => key.startsWith("cash.") || key === "section.cash");
  const errorKeys: TextKey[] = ["error.no_rate", "error.period_closed", "error.future_date", "error.id_conflict", "error.already_hidden", "error.category_not_allowed", "error.inactive"];

  it("are there in both languages, each a text of its own", () => {
    expect(cashKeys.length).toBeGreaterThanOrEqual(60);
    for (const key of [...cashKeys, ...errorKeys]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      // Translated, not copied: only an amount in dollars reads the same in both.
      if (key !== "cash.usd") expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the section, the four actions and every kind of operation", () => {
    expect(translate("ru", "section.cash")).toBe("Касса");
    expect((["expense", "contribution", "withdrawal", "opening"] as const).map((action) => translate("ru", `cash.action.${action}`))).toEqual(["Расход", "Взнос", "Изъятие", "Начальный остаток"]);
    for (const kind of ["opening_balance", "owner_contribution", "owner_withdrawal", "cash_expense"] as const) {
      expect(translate("ru", `cash.kind.${kind}`), kind).toBeTruthy();
      expect(translate("uz", `cash.kind.${kind}`), kind).toBeTruthy();
    }
    expect(translate("ru", "cash.kind.reversal", { what: "Шины" })).toBe("Отмена: Шины");
    expect(translate("uz", "cash.kind.reversal", { what: "Shinalar" })).toBe("Bekor qilish: Shinalar");
  });

  it("have a text for every refusal of the server the cash desk can run into", async () => {
    const { errorTextKey } = await import("./api");
    for (const code of ["no_rate", "period_closed", "future_date", "id_conflict", "already_hidden", "category_not_allowed", "inactive"]) {
      expect(errorTextKey(code), code).toBe(`error.${code}`);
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
