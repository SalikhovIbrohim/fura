import { describe, expect, it } from "vitest";
import type { Expense, OptionCategory, OptionGroup } from "./api";
import { dayChoices, dayName, destinationOf, exchangeChanged, exchangeHint, formatLiters, fxTone, lastCurrency, leafOf, litersToInput, mayChangeDriverEntry, operationOfExpense, parseLiters, placeInLists, rateLine, rateTone, rememberCurrency, tripExpensesHint, withKept } from "./expenses";
import { DICTIONARY, translate } from "./i18n";

const NBSP = "\u{A0}";

describe("litres as a person types them", () => {
  it("are thousandths of a litre for the server: whole litres, a comma or a dot, up to three digits after it", () => {
    expect(parseLiters("45")).toBe("45000");
    expect(parseLiters("45,5")).toBe("45500");
    expect(parseLiters("45.5")).toBe("45500");
    expect(parseLiters("412.125")).toBe("412125");
    expect(parseLiters("0,5")).toBe("500");
    expect(parseLiters("0.001")).toBe("1");
    expect(parseLiters("007")).toBe("7000");
  });

  it("drop the blanks between the digits, of every kind a phone puts there", () => {
    expect(parseLiters("1 200")).toBe("1200000");
    expect(parseLiters(`1${NBSP}200,5`)).toBe("1200500");
    expect(parseLiters("  40  ")).toBe("40000");
  });

  it("are refused when they are no litres: nothing, zero, a sign, letters, two points, a fourth digit after the point", () => {
    for (const text of ["", " ", "0", "0,0", "0.000", "-5", "+5", "abc", "45л", "1.2.3", "1,2,3", "45,", ",5", "45.1234", "1e3", "٤٥"]) {
      expect(parseLiters(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("are refused above what the server takes: 999 999.999 litres", () => {
    expect(parseLiters("999999,999")).toBe("999999999");
    expect(parseLiters("1000000")).toBeNull();
    expect(parseLiters("12345678")).toBeNull();
  });

  it("are never a fraction of a computer: 0.29 is 290 thousandths, and no less", () => {
    expect(parseLiters("0.29")).toBe("290");
    expect(parseLiters("1.005")).toBe("1005");
    expect(parseLiters("57,29")).toBe("57290");
  });
});

describe("litres of the server to read and to edit", () => {
  it("lose the zeros that say nothing, and keep the thousands apart by a space that does not break", () => {
    expect(formatLiters("45500")).toBe("45.5");
    expect(formatLiters("45000")).toBe("45");
    expect(formatLiters("412125")).toBe("412.125");
    expect(formatLiters("500")).toBe("0.5");
    expect(formatLiters("1")).toBe("0.001");
    expect(formatLiters("1200000")).toBe(`1${NBSP}200`);
    expect(formatLiters("1200500")).toBe(`1${NBSP}200.5`);
  });

  it("go back into the field as they are read, the digits not grouped, and come out of it the same", () => {
    for (const milli of ["45500", "45000", "412125", "500", "1", "1200000", "999999999"]) {
      expect(parseLiters(litersToInput(milli)), milli).toBe(milli);
    }
    expect(litersToInput("1200500")).toBe("1200.5");
  });

  it("are nothing when the text is not thousandths of the server", () => {
    for (const text of ["", "abc", "-5", "4.5"]) {
      expect(formatLiters(text), text).toBe("");
      expect(litersToInput(text), text).toBe("");
    }
  });
});

const leaf = (id: number, nameRu: string, changes: Partial<OptionCategory> = {}): OptionCategory => ({ id, nameRu, nameUz: `${nameRu} uz`, scope: "trip", proof: "none", hasFuelFields: false, hasLoadField: false, ...changes });
/** What the server offers a driver on the road: every place is that of his trip, its truck or the company. */
const ON_ROAD: OptionGroup[] = [
  { id: 1, nameRu: "Топливо", nameUz: "Yoqilgʻi", subcategories: [leaf(11, "Дизель", { hasFuelFields: true, proof: "photo_or_video" }), leaf(12, "AdBlue", { hasFuelFields: true, proof: "photo_or_video" })] },
  { ...leaf(2, "Шины", { proof: "photo" }), subcategories: [] },
  { ...leaf(3, "Питание"), subcategories: [] },
  { ...leaf(4, "Комиссия диспетчера", { hasLoadField: true }), subcategories: [] },
  { ...leaf(5, "Мойка", { scope: "truck" }), subcategories: [] },
  { ...leaf(6, "Другое"), subcategories: [] },
];
/** And one who is not: what is left is what the company carries. */
const AT_BASE: OptionGroup[] = [{ ...leaf(6, "Другое", { scope: "company" }), subcategories: [] }];

describe("the category an expense goes to, in the two lists of the driver's form", () => {
  it("is the line picked, when that line has nothing under it", () => {
    expect(leafOf(ON_ROAD, "3", "")).toMatchObject({ id: 3, nameRu: "Питание", scope: "trip" });
    expect(leafOf(ON_ROAD, "5", "")).toMatchObject({ id: 5, scope: "truck" });
    // A subcategory that was picked under another line means nothing here.
    expect(leafOf(ON_ROAD, "3", "11")).toMatchObject({ id: 3 });
  });

  it("is the subcategory picked under a heading, and nothing until one is picked", () => {
    expect(leafOf(ON_ROAD, "1", "")).toBeNull();
    expect(leafOf(ON_ROAD, "1", "11")).toMatchObject({ id: 11, nameRu: "Дизель", hasFuelFields: true });
    // A subcategory of another heading is none of this one.
    expect(leafOf(ON_ROAD, "1", "3")).toBeNull();
  });

  it("is nothing while no line is picked, or the line is not in the lists", () => {
    expect(leafOf(ON_ROAD, "", "")).toBeNull();
    expect(leafOf(ON_ROAD, "99", "")).toBeNull();
    expect(leafOf([], "3", "")).toBeNull();
  });

  it("follows what the server offers by the trip: at the base the categories of a trip are simply not there", () => {
    expect(leafOf(AT_BASE, "3", "")).toBeNull();
    expect(leafOf(AT_BASE, "1", "11")).toBeNull();
    // What is tied to everything goes to the company, and the form says what the server said.
    expect(leafOf(AT_BASE, "6", "")).toMatchObject({ id: 6, scope: "company" });
    expect(leafOf(ON_ROAD, "6", "")).toMatchObject({ id: 6, scope: "trip" });
  });

  it("is found back by its id, for the form of a correction: its line, and itself under it", () => {
    expect(placeInLists(ON_ROAD, 3)).toEqual({ categoryId: "3", subcategoryId: "" });
    expect(placeInLists(ON_ROAD, 12)).toEqual({ categoryId: "1", subcategoryId: "12" });
    // A heading is not a place an expense has.
    expect(placeInLists(ON_ROAD, 1)).toBeNull();
    expect(placeInLists(ON_ROAD, 99)).toBeNull();
    expect(placeInLists(AT_BASE, 3)).toBeNull();
  });

  it("stays in the lists for an expense that has it, whatever has become of it since", () => {
    const kept = leaf(77, "Старая категория", { scope: "truck" });
    const lists = withKept(ON_ROAD, kept);
    expect(lists).toHaveLength(ON_ROAD.length + 1);
    expect(placeInLists(lists, 77)).toEqual({ categoryId: "77", subcategoryId: "" });
    expect(leafOf(lists, "77", "")).toMatchObject({ id: 77, scope: "truck" });
    // One the lists offer anyway is not added twice, as a line or as a subcategory; and nothing kept adds nothing.
    expect(withKept(ON_ROAD, leaf(3, "Питание"))).toEqual(ON_ROAD);
    expect(withKept(ON_ROAD, leaf(11, "Дизель"))).toEqual(ON_ROAD);
    expect(withKept(ON_ROAD, null)).toEqual(ON_ROAD);
    expect(withKept(ON_ROAD, null)).not.toBe(ON_ROAD);
  });
});

describe("where an expense will go, said under the form", () => {
  const trip = { number: 14, truckPlate: "01 A 123 BC" };

  it("is the trip by its number and truck, the truck alone, or the company", () => {
    expect(destinationOf("trip", trip)).toEqual({ key: "expense.goes.trip", params: { number: 14, plate: "01 A 123 BC" } });
    expect(destinationOf("truck", trip)).toEqual({ key: "expense.goes.truck", params: { plate: "01 A 123 BC" } });
    expect(destinationOf("company", trip)).toEqual({ key: "expense.goes.company" });
    expect(destinationOf("company", null)).toEqual({ key: "expense.goes.company" });
  });

  it("reads as a sentence in both languages", () => {
    const text = (lang: "ru" | "uz", scope: "trip" | "truck" | "company") => {
      const { key, params } = destinationOf(scope, trip);
      return translate(lang, key, params);
    };
    expect(text("ru", "trip")).toBe("Расход попадёт в рейс № 14 · 01 A 123 BC");
    expect(text("ru", "truck")).toBe("Расход попадёт на фуру 01 A 123 BC, без рейса");
    expect(text("ru", "company")).toBe("Расход попадёт на компанию, без рейса");
    expect(text("uz", "trip")).toBe("Xarajat № 14 reysga yoziladi · 01 A 123 BC");
    expect(text("uz", "company")).toBe("Xarajat kompaniyaga yoziladi, reyssiz");
  });

  it("never names a trip that is not there: without one, a place of a trip or a truck falls back to the company", () => {
    expect(destinationOf("trip", null)).toEqual({ key: "expense.goes.company" });
    expect(destinationOf("truck", null)).toEqual({ key: "expense.goes.company" });
  });
});

describe("the days a driver may date an entry", () => {
  it("are today and the days back to the earliest the server allows, newest first", () => {
    expect(dayChoices("2026-11-24", "2026-11-26")).toEqual(["2026-11-26", "2026-11-25", "2026-11-24"]);
    expect(dayChoices("2026-11-26", "2026-11-26")).toEqual(["2026-11-26"]);
    // Across the end of a month and of a year.
    expect(dayChoices("2026-02-27", "2026-03-01")).toEqual(["2026-03-01", "2026-02-28", "2026-02-27"]);
    expect(dayChoices("2025-12-31", "2026-01-01")).toEqual(["2026-01-01", "2025-12-31"]);
  });

  it("are fourteen at most, however long the trip has been on the road", () => {
    const days = dayChoices("2026-09-01", "2026-11-26");
    expect(days).toHaveLength(14);
    expect(days[0]).toBe("2026-11-26");
    expect(days.at(-1)).toBe("2026-11-13");
  });

  it("are today alone when the bounds leave nothing (a period closed through today)", () => {
    expect(dayChoices("2026-11-27", "2026-11-26")).toEqual(["2026-11-26"]);
  });

  it("keep the day an entry being corrected has, in its place by date", () => {
    expect(dayChoices("2026-11-25", "2026-11-26", "2026-11-20")).toEqual(["2026-11-26", "2026-11-25", "2026-11-20"]);
    expect(dayChoices("2026-11-24", "2026-11-26", "2026-11-25")).toEqual(["2026-11-26", "2026-11-25", "2026-11-24"]);
    expect(dayChoices("2026-11-24", "2026-11-26", null)).toEqual(["2026-11-26", "2026-11-25", "2026-11-24"]);
  });

  it("are called today and yesterday, and nothing special before that", () => {
    expect(dayName("2026-11-26", "2026-11-26")).toBe("today");
    expect(dayName("2026-11-25", "2026-11-26")).toBe("yesterday");
    expect(dayName("2026-11-24", "2026-11-26")).toBeNull();
    expect(dayName("2026-02-28", "2026-03-01")).toBe("yesterday");
    expect(dayName("2026-11-27", "2026-11-26")).toBeNull();
  });
});

describe("the rate of an exchange, as its two amounts make it", () => {
  const rates: Record<string, string> = { RUB: "95.00000000", UZS: "12650.55500000", KZT: "478.12500000" };
  const reference = (currency: string): string | null => (currency === "USD" ? "1" : (rates[currency] ?? null));
  const side = (currency: string, amountMinor: string) => ({ currency, amountMinor, exponent: 2 });

  it("is a line to read: one unit of the base in units of the other, without the zeros that say nothing", () => {
    expect(rateLine("USD", "RUB", "93.0000")).toBe(`1${NBSP}USD = 93${NBSP}RUB`);
    expect(rateLine("RUB", "KZT", "5.2526")).toBe(`1${NBSP}RUB = 5.2526${NBSP}KZT`);
    expect(rateLine("USD", "UZS", "12650.5550")).toBe(`1${NBSP}USD = 12${NBSP}650.555${NBSP}UZS`);
  });

  it("600.00 dollars for 55 800.00 roubles at a reference of 95: 93 roubles for a dollar, worse than 95", () => {
    expect(exchangeHint(side("USD", "60000"), side("RUB", "5580000"), reference)).toEqual({ implied: `1${NBSP}USD = 93${NBSP}RUB`, reference: `1${NBSP}USD = 95${NBSP}RUB`, tone: "worse" });
  });

  it("the worked example of the data model: 100.00 dollars for 9 000.00 roubles is 90 against 95", () => {
    expect(exchangeHint(side("USD", "10000"), side("RUB", "900000"), reference)).toEqual({ implied: `1${NBSP}USD = 90${NBSP}RUB`, reference: `1${NBSP}USD = 95${NBSP}RUB`, tone: "worse" });
  });

  it("the dollar is the base whichever way the exchange goes; giving roubles, fewer of them for a dollar is the better rate", () => {
    // 9 400.00 roubles for 100.00 dollars: 94 for a dollar, when the reference is 95.
    expect(exchangeHint(side("RUB", "940000"), side("USD", "10000"), reference)).toEqual({ implied: `1${NBSP}USD = 94${NBSP}RUB`, reference: `1${NBSP}USD = 95${NBSP}RUB`, tone: "better" });
    expect(exchangeHint(side("RUB", "960000"), side("USD", "10000"), reference)).toMatchObject({ implied: `1${NBSP}USD = 96${NBSP}RUB`, tone: "worse" });
    expect(exchangeHint(side("USD", "10000"), side("RUB", "960000"), reference)).toMatchObject({ implied: `1${NBSP}USD = 96${NBSP}RUB`, tone: "better" });
  });

  it("without the dollar the smaller amount is the base, and the reference is one rate over the other, exactly", () => {
    // 10 000.00 RUB for 52 000.00 KZT: 5.2 for a rouble; 478.125 / 95 = 5.03289...
    expect(exchangeHint(side("RUB", "1000000"), side("KZT", "5200000"), reference)).toEqual({ implied: `1${NBSP}RUB = 5.2${NBSP}KZT`, reference: `1${NBSP}RUB = 5.0329${NBSP}KZT`, tone: "better" });
    expect(exchangeHint(side("KZT", "5200000"), side("RUB", "1000000"), reference)).toMatchObject({ implied: `1${NBSP}RUB = 5.2${NBSP}KZT`, tone: "worse" });
  });

  it("at exactly the reference rate it is neither better nor worse", () => {
    expect(exchangeHint(side("USD", "10000"), side("RUB", "950000"), reference)).toMatchObject({ tone: "same" });
    // 1 265 055.50 soums for 100.00 dollars at 12 650.555.
    expect(exchangeHint(side("USD", "10000"), side("UZS", "126505550"), reference)).toEqual({ implied: `1${NBSP}USD = 12${NBSP}650.555${NBSP}UZS`, reference: `1${NBSP}USD = 12${NBSP}650.555${NBSP}UZS`, tone: "same" });
  });

  it("is exact where a computer's fractions are not: amounts of eighteen digits, and a third of a unit", () => {
    expect(exchangeHint(side("USD", "300"), side("RUB", "100"), reference)).toMatchObject({ implied: `1${NBSP}USD = 0.3333${NBSP}RUB` });
    expect(exchangeHint(side("USD", "100000000000000000"), side("UZS", "999999999999999999"), reference)).toMatchObject({ implied: `1${NBSP}USD = 10${NBSP}UZS` });
    expect(exchangeHint(side("USD", "10000"), side("UZS", "126505551"), reference)).toMatchObject({ implied: `1${NBSP}USD = 12${NBSP}650.5551${NBSP}UZS`, tone: "better" });
  });

  it("says the rate and no more when the day has no reference rate for one of the two", () => {
    expect(exchangeHint(side("USD", "10000"), side("CNY", "72000"), reference)).toEqual({ implied: `1${NBSP}USD = 7.2${NBSP}CNY`, reference: null, tone: null });
  });

  it("is nothing while there is nothing to say: one currency, or an amount that is not there", () => {
    expect(exchangeHint(side("USD", "10000"), side("USD", "10000"), reference)).toBeNull();
    expect(exchangeHint(side("USD", ""), side("RUB", "900000"), reference)).toBeNull();
    expect(exchangeHint(side("USD", "10000"), side("RUB", "0"), reference)).toBeNull();
  });

  it("a rate the server worked out is compared the same way, for the one who gave the currency named", () => {
    const rate = { base: "USD", quote: "RUB", actual: "93.0000", reference: "95.0000" };
    expect(rateTone(rate, "USD")).toBe("worse");
    expect(rateTone(rate, "RUB")).toBe("better");
    expect(rateTone({ ...rate, actual: "95.0000" }, "USD")).toBe("same");
    // 9.9999 is below 10.0000 as a number, though not as a text.
    expect(rateTone({ base: "RUB", actual: "9.9999", reference: "10.0000" }, "RUB")).toBe("worse");
  });

  it("what an exchange lost against the reference rate is a loss above zero, a gain below, and nothing at zero", () => {
    expect(fxTone("1263")).toBe("loss");
    expect(fxTone("-39")).toBe("gain");
    expect(fxTone("0")).toBe("none");
    expect(fxTone("-0")).toBe("none");
  });

  it("the words around it are there in both languages", () => {
    expect(translate("ru", "exchange.rate.yours", { rate: rateLine("USD", "RUB", "93.0000") })).toBe(`Ваш курс: 1${NBSP}USD = 93${NBSP}RUB`);
    expect(translate("ru", "exchange.rate.reference", { rate: rateLine("USD", "RUB", "95.0000") })).toBe(`Эталонный курс: 1${NBSP}USD = 95${NBSP}RUB`);
    expect(translate("uz", "exchange.rate.yours", { rate: rateLine("USD", "RUB", "93.0000") })).toBe(`Sizning kursingiz: 1${NBSP}USD = 93${NBSP}RUB`);
    expect(DICTIONARY.ru["exchange.rate.worse"]).toBe("Это хуже эталонного курса.");
  });
});

describe("a correction of an exchange", () => {
  const exchange = { docDate: "2026-11-26", fromCurrency: "USD", fromAmountMinor: "10000", toCurrency: "RUB", toAmountMinor: "900000" };

  it("is sent only when it says something the exchange does not say already", () => {
    expect(exchangeChanged(exchange, { ...exchange })).toBe(false);
    expect(exchangeChanged(exchange, { ...exchange, toAmountMinor: "910000" })).toBe(true);
    expect(exchangeChanged(exchange, { ...exchange, fromAmountMinor: "9900" })).toBe(true);
    expect(exchangeChanged(exchange, { ...exchange, toCurrency: "UZS" })).toBe(true);
    expect(exchangeChanged(exchange, { ...exchange, fromCurrency: "KZT" })).toBe(true);
    expect(exchangeChanged(exchange, { ...exchange, docDate: "2026-11-25" })).toBe(true);
  });
});

describe("an expense a driver paid, in the shape the form of the cash desk corrects", () => {
  const expense: Expense = {
    id: "e1",
    documentId: "d1",
    docDate: "2026-11-26",
    category: { id: 11, nameRu: "Дизель", nameUz: "Dizel", parent: { id: 1, nameRu: "Топливо", nameUz: "Yoqilgʻi" }, systemCode: null },
    paidFrom: "wallet",
    driver: { id: 7, name: "Сардор" },
    scope: "trip",
    trip: { id: 3, number: 14 },
    truck: { id: 5, plate: "01 A 123 BC" },
    loadId: null,
    currency: "RUB",
    amountMinor: "3800000",
    usdMinor: "40000",
    proofStatus: "waiting",
    proofCount: 0,
    fuel: { litersMilli: "412500", odometerKm: 184250 },
    createdAt: "2026-11-26T07:00:00.000Z",
    createdBy: "Сардор",
    hiddenAt: null,
  };

  it("is its current document: a driver's expense, the amount as what it did to the wallet, the driver named", () => {
    expect(operationOfExpense(expense)).toMatchObject({ id: "d1", kind: "driver_expense", expenseId: "e1", docDate: "2026-11-26", currency: "RUB", amountMinor: "-3800000", usdMinor: "-40000", scope: "trip", trip: { id: 3, number: 14 }, driver: { id: 7, name: "Сардор" }, category: { id: 11 }, hiddenAt: null, reverses: null });
  });

  it("an expense of the cash desk is one of the cash desk", () => {
    expect(operationOfExpense({ ...expense, paidFrom: "cash", driver: null })).toMatchObject({ kind: "cash_expense", driver: null });
  });
});

describe("who corrects and cancels what a driver entered, on the screens of the owner and the admin", () => {
  it("the admin alone: the owner reads an expense from a wallet and an exchange and has no action on them", () => {
    expect(mayChangeDriverEntry("admin")).toBe(true);
    expect(mayChangeDriverEntry("owner")).toBe(false);
    expect(mayChangeDriverEntry("office")).toBe(false);
    expect(mayChangeDriverEntry("driver")).toBe(false);
  });

  it("the line under the expenses of a trip tells the owner who does, and the admin where", () => {
    expect(tripExpensesHint("admin")).toBe("trips.expenses.hint");
    expect(tripExpensesHint("owner")).toBe("trips.expenses.hint.owner");
    expect(translate("ru", tripExpensesHint("owner"))).toBe("Расход из кассы исправляют здесь, через его меню. Расход из кошелька водителя исправляет сам водитель, пока рейс в пути, после этого только админ.");
    expect(translate("uz", tripExpensesHint("owner"))).toContain("faqat admin");
    expect(DICTIONARY.uz["trips.expenses.hint.owner"]).not.toBe(DICTIONARY.ru["trips.expenses.hint.owner"]);
    // Once the driver has closed the trip the owner corrects none of them; the admin still does, all of them.
    expect(tripExpensesHint("owner", false)).toBe("trips.expenses.hint.closed");
    expect(tripExpensesHint("admin", false)).toBe("trips.expenses.hint");
    expect(translate("ru", tripExpensesHint("owner", false))).toBe("Рейс закрыт водителем: его расходы теперь исправляет только администратор.");
  });
});

describe("the currency the driver used last on this device", () => {
  const memory = () => {
    const kept = new Map<string, string>();
    return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
  };

  it("is the one the next form starts with, while it is still one he may pick", () => {
    const storage = memory();
    expect(lastCurrency(["USD", "RUB", "UZS"], storage)).toBe("USD");
    rememberCurrency("RUB", storage);
    expect(lastCurrency(["USD", "RUB", "UZS"], storage)).toBe("RUB");
    // Switched off since: the first of those in use.
    expect(lastCurrency(["USD", "UZS"], storage)).toBe("USD");
    expect(lastCurrency([], storage)).toBe("");
  });

  it("is simply the first one on a device that keeps nothing, or refuses to", () => {
    const broken = {
      getItem: () => {
        throw new Error("no storage");
      },
      setItem: () => {
        throw new Error("no storage");
      },
    };
    expect(lastCurrency(["USD", "RUB"], null)).toBe("USD");
    expect(lastCurrency(["USD", "RUB"], broken)).toBe("USD");
    expect(() => rememberCurrency("RUB", broken)).not.toThrow();
    expect(() => rememberCurrency("RUB", null)).not.toThrow();
  });
});
