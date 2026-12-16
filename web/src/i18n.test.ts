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

describe("the words of trips and loads", () => {
  const tripKeys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => key.startsWith("trips.") || key === "section.trips");
  const cashKeys: TextKey[] = ["cash.field.trip", "cash.field.load", "cash.badTrip", "cash.badLoad", "cash.noTrips", "cash.noLoads", "cash.tripOf"];
  const errorCodes = ["wrong_status", "trip_in_use", "truck_busy", "driver_busy", "number_taken", "client_fixed", "load_cancelled", "load_in_use"];

  it("are there in both languages, each a text of its own", () => {
    expect(tripKeys.length).toBeGreaterThanOrEqual(80);
    for (const key of [...tripKeys, ...cashKeys, ...errorCodes.map((code) => `error.${code}` as TextKey)]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the section, the four states of a trip and the action that sends it on its way", () => {
    expect(translate("ru", "section.trips")).toBe("Рейсы");
    expect(translate("uz", "section.trips")).toBe("Reyslar");
    expect((["created", "in_transit", "closed_by_driver", "confirmed"] as const).map((status) => translate("ru", `trips.status.${status}`))).toEqual(["Создан", "В пути", "Ждёт подтверждения", "Подтверждён"]);
    expect((["created", "in_transit", "closed_by_driver", "confirmed"] as const).map((status) => translate("uz", `trips.status.${status}`))).toEqual(["Yaratilgan", "Yoʻlda", "Tasdiq kutmoqda", "Tasdiqlangan"]);
    expect(translate("ru", "trips.new")).toBe("Новый рейс");
    expect(translate("ru", "trips.start")).toBe("В путь");
    expect(translate("ru", "trips.title", { number: 14 })).toBe("Рейс № 14");
    expect(translate("uz", "trips.title", { number: 14 })).toBe("Reys № 14");
  });

  it("name the parts of the page of a trip: the loads, the expenses and the five figures", () => {
    expect((["trips.loads", "trips.expenses", "trips.expenses.add", "trips.loads.add"] as const).map((key) => translate("ru", key))).toEqual(["Грузы", "Расходы", "Добавить расход", "Добавить груз"]);
    for (const figure of ["income", "expenses", "salary", "fx", "profit"] as const) {
      expect(translate("ru", `trips.totals.${figure}`), figure).toBeTruthy();
      expect(translate("uz", `trips.totals.${figure}`), figure).toBeTruthy();
    }
    expect(translate("ru", "trips.paid.unpaid")).toBe("Не оплачен");
    expect(translate("ru", "cash.tripOption", { number: 14, plate: "01 A 123 BC", driver: "Сардор" })).toBe("Рейс № 14 · 01 A 123 BC · Сардор");
    expect(translate("ru", "reference.scope.trip")).toBe("Рейс");
    expect(translate("uz", "reference.scope.trip")).toBe("Reys");
  });

  it("have a text for every refusal of the server trips and loads can run into", async () => {
    const { errorTextKey } = await import("./api");
    for (const code of errorCodes) expect(errorTextKey(code), code).toBe(`error.${code}`);
  });
});

describe("the words of payments and debts", () => {
  const keys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => /^(debts|payments|allocation)\./.test(key) || key === "section.debts");
  const others: TextKey[] = ["cash.kind.client_payment", "trips.paid.unpaid", "trips.paid.partial", "trips.paid.paid", "trips.paid.amount", "trips.numberLimit", "trips.numbersUsedUp"];
  const errorCodes = ["number_limit", "load_mismatch", "allocation_exceeds_load", "allocation_exceeds_payment", "load_cancelled", "already_hidden", "period_closed", "no_rate", "inactive", "id_conflict"];

  it("are there in both languages, each a text of its own", () => {
    expect(keys.length).toBeGreaterThanOrEqual(90);
    for (const key of [...keys, ...others, ...errorCodes.map((code) => `error.${code}` as TextKey)]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      // Translated, not copied.
      expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the section, the action and the three things done with a payment", () => {
    expect(translate("ru", "section.debts")).toBe("Долги");
    expect(translate("uz", "section.debts")).toBe("Qarzlar");
    expect(translate("ru", "debts.pay")).toBe("Оплата");
    expect(translate("ru", "payments.menu.allocate")).toBe("Распределить");
    expect((["edit", "allocate", "cancel"] as const).map((action) => translate("uz", `payments.menu.${action}`))).toEqual(["Toʻlovni oʻzgartirish", "Taqsimlash", "Toʻlovni bekor qilish"]);
    expect(translate("ru", "payments.otherCurrency")).toBe("Долг в другой валюте");
    expect(translate("ru", "cash.kind.client_payment")).toBe("Оплата от клиента");
  });

  it("say how a load is paid, in three words and an amount", () => {
    expect((["unpaid", "partial", "paid"] as const).map((status) => translate("ru", `trips.paid.${status}`))).toEqual(["Не оплачен", "Оплачен частично", "Оплачен"]);
    expect((["unpaid", "partial", "paid"] as const).map((status) => translate("uz", `trips.paid.${status}`))).toEqual(["Toʻlanmagan", "Qisman toʻlangan", "Toʻlangan"]);
    expect(translate("ru", "trips.paid.amount", { amount: "600.00 USD" })).toBe("Оплачено: 600.00 USD");
  });

  it("fill in the rate of a payment in two currencies and the age of a debt", () => {
    expect(translate("ru", "payments.rate.implied", { base: "USD", quote: "UZS", rate: "12 698.4127" })).toBe("Курс этой оплаты: 1 USD = 12 698.4127 UZS");
    expect(translate("ru", "payments.rate.reference", { date: "26.11.2026", base: "USD", quote: "UZS", rate: "12 500" })).toBe("Эталонный курс на 26.11.2026: 1 USD = 12 500 UZS");
    expect(translate("uz", "payments.rate.reference", { date: "26.11.2026", base: "USD", quote: "UZS", rate: "12 500" })).toBe("26.11.2026 kungi etalon kurs: 1 USD = 12 500 UZS");
    expect(translate("ru", "debts.oldest", { days: 37 })).toBe("Самый старый неоплаченный груз: 37 дн.");
    expect(translate("uz", "debts.oldest", { days: 37 })).toBe("Eng eski toʻlanmagan yuk: 37 kun");
  });

  it("have a text for every refusal of the server payments and allocations can run into, and for each thing the form of an allocation refuses itself", async () => {
    const { errorTextKey } = await import("./api");
    for (const code of errorCodes) expect(errorTextKey(code), code).toBe(`error.${code}`);
    for (const problem of ["bad_amount", "exceeds_load", "exceeds_payment"] as const) {
      expect(translate("ru", `allocation.${problem}`), problem).toBeTruthy();
      expect(translate("uz", `allocation.${problem}`), problem).toBeTruthy();
    }
  });

  it("give the limit of the numbers of trips a text of its own, apart from a number that is none", () => {
    expect(translate("ru", "trips.numberLimit")).toContain("999 999");
    expect(translate("uz", "trips.numberLimit")).toContain("999 999");
    expect(translate("ru", "trips.numberLimit")).not.toBe(translate("ru", "trips.badNumber"));
    expect(translate("ru", "error.number_limit")).toContain("999 999");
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

describe("the words of advances and the wallet", () => {
  const keys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => /^(wallet|drivers|advance|return)\./.test(key) || key === "section.wallet");
  const others: TextKey[] = ["cash.kind.advance_issue", "cash.kind.wallet_return", "cash.tabs", "cash.tab.desk", "cash.tab.drivers", "cash.menu.advanceHint", "trips.advance"];
  const errorCodes = ["confirmed", "not_confirmed", "advance_cancelled", "advance_changed", "trip_mismatch", "no_driver_card"];

  it("are there in both languages, each a text of its own", () => {
    expect(keys.length).toBeGreaterThanOrEqual(90);
    for (const key of [...keys, ...others, ...errorCodes.map((code) => `error.${code}` as TextKey)]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the driver's section, his one button and the two answers of the second step", () => {
    expect(translate("ru", "section.wallet")).toBe("Кошелёк");
    expect(translate("uz", "section.wallet")).toBe("Hamyon");
    expect(translate("ru", "wallet.confirm")).toBe("Получил, подтверждаю");
    expect(translate("ru", "wallet.confirm.yes")).toBe("Да, получил");
    expect(translate("ru", "wallet.confirm.no")).toBe("Нет");
    expect(translate("uz", "wallet.confirm")).toBe("Oldim, tasdiqlayman");
    expect(translate("uz", "wallet.confirm.yes")).toBe("Ha, oldim");
    expect(translate("ru", "wallet.noTrip")).toBe("Нет рейса в пути");
    expect(translate("ru", "wallet.trip", { number: 14, plate: "01 A 123 BC" })).toBe("Рейс № 14 · 01 A 123 BC");
  });

  it("name the owner's two actions, and the two new operations of the cash desk", () => {
    expect(translate("ru", "drivers.issue")).toBe("Выдать аванс");
    expect(translate("ru", "drivers.return")).toBe("Возврат в кассу");
    expect(translate("ru", "trips.advance")).toBe("Выдать аванс");
    expect(translate("ru", "cash.kind.advance_issue")).toBe("Аванс водителю");
    expect(translate("ru", "cash.kind.wallet_return")).toBe("Возврат от водителя");
    expect(translate("ru", "cash.kind.reversal", { what: translate("ru", "cash.kind.advance_issue") })).toBe("Отмена: Аванс водителю");
  });

  it("have a text for every refusal of the server an advance or a wallet can run into", async () => {
    const { errorTextKey } = await import("./api");
    for (const code of [...errorCodes, "inactive", "wrong_status", "id_conflict", "already_hidden", "period_closed", "future_date", "no_rate"]) {
      expect(errorTextKey(code), code).toBe(`error.${code}`);
    }
  });

  it("no longer promise the driver a wallet for later: he has it", () => {
    expect(Object.keys(DICTIONARY.ru)).not.toContain("home.later.driver");
    for (const lang of ["ru", "uz"] as const) {
      expect(DICTIONARY[lang]["home.later.owner"], lang).not.toMatch(/аванс|avans/i);
      expect(DICTIONARY[lang]["home.later.admin"], lang).not.toMatch(/аванс|avans/i);
    }
  });
});

describe("the words of driver expenses and exchanges", () => {
  const keys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => /^(expense|exchange|entry|odometer|other)\./.test(key));
  const others: TextKey[] = [
    "cash.kind.driver_expense",
    "cash.tab.other",
    "wallet.actions",
    "wallet.action.expense",
    "wallet.action.exchange",
    "wallet.movement.driver_expense",
    "wallet.movement.exchange",
    "wallet.movement.exchange.gave",
    "wallet.movement.exchange.got",
    "trips.exchanges",
    "trips.exchanges.empty",
    "drivers.expenses",
    "drivers.expenses.empty",
    "drivers.expenses.total",
    "drivers.exchanges.empty",
    "drivers.exchanges.total",
  ];
  const errorCodes = ["no_trip", "locked", "changed", "date_too_early", "already_set", "fuel_required"];
  /** Figures and units read the same in both languages. */
  const same: TextKey[] = ["expense.field.odometer"];

  it("are there in both languages, each a text of its own", () => {
    expect(keys.length).toBeGreaterThanOrEqual(80);
    for (const key of [...keys, ...others, ...errorCodes.map((code) => `error.${code}` as TextKey)]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      if (!same.includes(key)) expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the driver's two actions, and what a movement of the wallet is called", () => {
    expect(translate("ru", "wallet.action.expense")).toBe("Записать расход");
    expect(translate("ru", "wallet.action.exchange")).toBe("Обмен валюты");
    expect(translate("uz", "wallet.action.expense")).toBe("Xarajat yozish");
    expect(translate("uz", "wallet.action.exchange")).toBe("Valyuta ayirboshlash");
    expect(translate("ru", "expense.new.title")).toBe("Расход");
    expect(translate("ru", "exchange.gave")).toBe("Отдал");
    expect(translate("ru", "exchange.got")).toBe("Получил");
    expect(translate("ru", "trips.exchanges")).toBe("Обмены");
  });

  it("say what to send to the bot, and mark an expense that waits for it", () => {
    expect(translate("ru", "expense.proof.sendPhotoOrVideo")).toBe("Отправьте боту фото или видео");
    expect(translate("ru", "expense.proof.sendPhoto")).toBe("Отправьте боту фото");
    expect(translate("ru", "expense.proof.waiting")).toBe("Ждёт доказательства");
    expect(translate("uz", "expense.proof.waiting")).toBe("Dalil kutilmoqda");
    expect(translate("uz", "expense.proof.sendPhotoOrVideo")).toBe("Botga foto yoki video yuboring");
  });

  it("fill in the litres, the place of an expense and what an exchange lost", () => {
    expect(translate("ru", "expense.liters", { value: "412.5" })).toBe("412.5 л");
    expect(translate("uz", "expense.liters", { value: "412.5" })).toBe("412.5 l");
    expect(translate("ru", "expense.paidBy.wallet", { name: "Сардор" })).toBe("из кошелька: Сардор");
    expect(translate("ru", "exchange.fx.loss", { amount: "12.63 $" })).toBe("потеря 12.63 $");
    expect(translate("ru", "exchange.fx.gain", { amount: "0.39 $" })).toBe("выгода 0.39 $");
    expect(translate("ru", "odometer.prompt.text", { number: 14 })).toBe("Рейс № 14. Введите показание одометра в километрах.");
    expect(translate("ru", "drivers.expenses.total", { count: 3, amount: "457.46 $" })).toBe("3 шт. · 457.46 $");
  });

  it("name the admin's tab and the action that moves an expense out of \"other\"", () => {
    expect(translate("ru", "cash.tab.other")).toBe("Разнести");
    expect(translate("ru", "expense.menu.move")).toBe("Разнести");
    expect(translate("ru", "cash.kind.driver_expense")).toBe("Расход водителя");
  });

  it("have a text for every refusal of the server an expense or an exchange can run into", async () => {
    const { errorTextKey } = await import("./api");
    for (const code of [...errorCodes, "inactive", "wrong_status", "id_conflict", "already_hidden", "period_closed", "future_date", "no_rate", "category_not_allowed", "load_cancelled", "trip_mismatch", "no_driver_card"]) {
      expect(errorTextKey(code), code).toBe(`error.${code}`);
    }
  });
});

describe("the words of the closing of a trip and of the salary", () => {
  const keys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => /^(close|mySalary|myTrips|salary|trips\.confirm|trips\.close|trips\.salary|trips\.filter)\./.test(key));
  const others: TextKey[] = ["trips.closed", "trips.confirmed", "trips.closedHint", "trips.closedHint.admin", "trips.expenses.hint.closed", "trips.waiting.empty", "trips.field.odometerEnd", "trips.detail.distance", "cash.kind.salary_payout", "wallet.movement.salary_offset", "drivers.totals.payable"];
  const errorCodes = ["already_confirmed", "odometer_start_missing", "odometer_below_start"];
  it("are there in both languages, each a text of its own", () => {
    expect(keys.length).toBeGreaterThanOrEqual(100);
    for (const key of [...keys, ...others, ...errorCodes.map((code) => `error.${code}` as TextKey)]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the driver's action, its second step and what he reads afterwards", () => {
    expect(translate("ru", "close.action")).toBe("Прибыл");
    expect(translate("uz", "close.action")).toBe("Yetib keldim");
    expect(translate("ru", "close.question", { number: 14 })).toBe("Вы прибыли? Рейс № 14 окончен?");
    expect(translate("ru", "close.yes")).toBe("Да, прибыл");
    expect(translate("uz", "close.yes")).toBe("Ha, yetib keldim");
    expect(`${translate("ru", "close.waiting.title", { number: 14 })}. ${translate("ru", "close.waiting.text")}`).toBe("Рейс № 14: вы прибыли. Ждёт подтверждения владельца. После подтверждения начислится зарплата.");
    expect(translate("ru", "close.summary.expensesValue", { count: 3, amount: "457.46 $" })).toBe("3 шт. на 457.46 $");
    expect(translate("uz", "close.summary.expensesValue", { count: 3, amount: "457.46 $" })).toBe("3 ta, jami 457.46 $");
    expect(translate("ru", "close.belowStart", { value: "250 000" })).toBe("Это меньше, чем в начале рейса (250 000 км). Проверьте цифры.");
    expect(translate("ru", "close.confirmed.salary", { amount: "350.00 $" })).toBe("Начислена зарплата: 350.00 $");
  });

  it("name the owner's state, his checklist and his action", () => {
    expect(translate("ru", "trips.status.closed_by_driver")).toBe("Ждёт подтверждения");
    expect(translate("ru", "trips.filter.waiting")).toBe("Ждут подтверждения");
    expect(translate("ru", "trips.filter.count", { label: "Ждут подтверждения", count: 2 })).toBe("Ждут подтверждения: 2");
    expect(translate("uz", "trips.filter.count", { label: "Tasdiq kutmoqda", count: 2 })).toBe("Tasdiq kutmoqda: 2 ta");
    expect(translate("ru", "trips.confirm.action")).toBe("Подтвердить рейс");
    expect(translate("uz", "trips.confirm.action")).toBe("Reysni tasdiqlash");
    expect(translate("ru", "trips.confirm.question", { number: 14 })).toBe("Подтвердить рейс № 14?");
    expect(translate("ru", "trips.confirm.question.text", { amount: "350.00 $" })).toContain("начислится зарплата 350.00 $");
    expect(translate("ru", "trips.confirm.proof.count", { count: 1 })).toBe("Ждут доказательства: 1. Подтверждению это не мешает.");
    expect(translate("ru", "trips.salary.edit")).toBe("Исправить зарплату");
  });

  it("name the salary of a driver: what is left, what he owes, and the two ways to pay", () => {
    expect((["salary.accrued", "salary.paid", "salary.payable", "salary.debt"] as const).map((key) => translate("ru", key))).toEqual(["Начислено", "Выплачено", "К выплате", "Долг водителя"]);
    expect((["salary.pay", "salary.offset"] as const).map((key) => translate("ru", key))).toEqual(["Выплатить из кассы", "Зачесть из кошелька"]);
    expect((["salary.pay", "salary.offset"] as const).map((key) => translate("uz", key))).toEqual(["Kassadan toʻlash", "Hamyondan hisobga olish"]);
    expect(translate("ru", "salary.kind.salary_accrual", { number: 14 })).toBe("Начисление за рейс № 14");
    expect(translate("ru", "mySalary.debt")).toBe("Вы должны компании");
    expect(translate("ru", "cash.kind.salary_payout")).toBe("Выплата зарплаты");
  });

  it("have a text for every refusal of the server the closing can run into", async () => {
    const { errorTextKey } = await import("./api");
    for (const code of [...errorCodes, "wrong_status", "no_trip", "id_conflict", "already_hidden", "period_closed", "future_date", "no_rate", "not_found", "forbidden"]) {
      expect(errorTextKey(code), code).toBe(`error.${code}`);
    }
  });
});

describe("the words of the closing of the month and of the launch day", () => {
  const keys = (Object.keys(DICTIONARY.ru) as TextKey[]).filter((key) => /^(closing|launch)\./.test(key));
  const others: TextKey[] = ["section.closing", "section.launch", "wallet.movement.opening_balance"];
  const errorCodes = ["opening_in_use", "stale", "not_due", "month_due", "already_closed"];

  it("are there in both languages, each a text of its own", () => {
    expect(keys.length).toBeGreaterThanOrEqual(100);
    for (const key of [...keys, ...others, ...errorCodes.map((code) => `error.${code}` as TextKey)]) {
      expect(DICTIONARY.ru[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).toBeTruthy();
      expect(DICTIONARY.uz[key], key).not.toBe(DICTIONARY.ru[key]);
    }
  });

  it("name the two sections of the admin, the three kinds of balance and the button that closes a month", () => {
    expect(translate("ru", "section.closing")).toBe("Закрытие");
    expect(translate("uz", "section.closing")).toBe("Oyni yopish");
    expect(translate("ru", "section.launch")).toBe("Запуск");
    expect(translate("uz", "section.launch")).toBe("Boshlanish");
    expect(translate("ru", "closing.kind.wallet")).toBe("Кошельки водителей");
    expect(translate("uz", "closing.kind.debt")).toBe("Mijozlar qarzlari");
    expect(translate("ru", "closing.run", { day: "31.10.2026" })).toBe("Закрыть месяц по 31.10.2026");
    expect(translate("uz", "closing.run", { day: "31.10.2026" })).toBe("31.10.2026 gacha boʻlgan oyni yopish");
  });

  it("fill in the day of a closing, the currencies that lack a rate and what is left of an opening debt", () => {
    expect(translate("ru", "closing.period.through", { day: "30.11.2026" })).toBe("Закрыто по 30.11.2026");
    expect(translate("ru", "closing.missingRates", { day: "31.10.2026", currencies: "RUB, UZS" })).toContain("Нет курса на 31.10.2026: RUB, UZS.");
    expect(translate("uz", "closing.missingRates", { day: "31.10.2026", currencies: "RUB, UZS" })).toContain("31.10.2026 sanasiga kurs yoʻq: RUB, UZS.");
    expect(translate("ru", "launch.debt.paid", { paid: "6 000 000.00 UZS", left: "0.00 UZS" })).toBe("оплачено 6 000 000.00 UZS, осталось 0.00 UZS");
    expect(translate("uz", "launch.debt.since", { day: "20.09.2026" })).toBe("qarz 20.09.2026 dan beri");
  });
});
