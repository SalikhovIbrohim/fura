import { describe, expect, it } from "vitest";
import type { Category, CategoryNode, CategorySettings } from "./api";
import { amountToInput, choiceOf, dayAfter, dayProblem, formatAmount, magnitude, MAX_AMOUNT_DIGITS, newId, parseAmount, pickableCategories } from "./cash";

describe("parseAmount: what a person typed, as minor units of the currency", () => {
  it("takes whole amounts", () => {
    expect(parseAmount("1500", 2)).toBe("150000");
    expect(parseAmount("7", 2)).toBe("700");
    expect(parseAmount("007", 2)).toBe("700");
    expect(parseAmount("1000000", 2)).toBe("100000000");
  });

  it("takes a decimal part after a dot or a comma, as many digits as the currency has or fewer", () => {
    expect(parseAmount("1500.50", 2)).toBe("150050");
    expect(parseAmount("1500,50", 2)).toBe("150050");
    expect(parseAmount("1500.5", 2)).toBe("150050");
    expect(parseAmount("1500,05", 2)).toBe("150005");
    expect(parseAmount("0.01", 2)).toBe("1");
    expect(parseAmount("0,9", 2)).toBe("90");
    expect(parseAmount("12345.67", 2)).toBe("1234567");
  });

  it("is exact where a decimal fraction is not", () => {
    // 0.29 * 100, 1.15 * 100 and 4.35 * 100 are all a hair off as floating-point numbers.
    expect(parseAmount("0.29", 2)).toBe("29");
    expect(parseAmount("1.15", 2)).toBe("115");
    expect(parseAmount("4.35", 2)).toBe("435");
    expect(parseAmount("1234567.89", 2)).toBe("123456789");
  });

  it("goes by the digits the currency has after the point", () => {
    // No minor units at all; three digits of them; four.
    expect(parseAmount("1500", 0)).toBe("1500");
    expect(parseAmount("1500.5", 0)).toBeNull();
    expect(parseAmount("1,5", 0)).toBeNull();
    expect(parseAmount("1.234", 3)).toBe("1234");
    expect(parseAmount("1,2", 3)).toBe("1200");
    expect(parseAmount("0.0001", 4)).toBe("1");
    expect(parseAmount("12.3456", 4)).toBe("123456");
  });

  it("drops the blanks a person or a phone puts between the digits", () => {
    expect(parseAmount(" 1 500 ", 2)).toBe("150000");
    expect(parseAmount("1 000 000,50", 2)).toBe("100000050");
    // The no-break space and the narrow one, as a formatted amount pasted back has them.
    expect(parseAmount("1\u{A0}000\u{A0}000.50", 2)).toBe("100000050");
    expect(parseAmount("12\u{202F}345,67", 2)).toBe("1234567");
    expect(parseAmount("\t1500\n", 2)).toBe("150000");
  });

  it("reads the other mark as a separator of thousands when both a comma and a dot are there", () => {
    expect(parseAmount("1,234.56", 2)).toBe("123456");
    expect(parseAmount("1.234,56", 2)).toBe("123456");
    expect(parseAmount("1,234,567.89", 2)).toBe("123456789");
    expect(parseAmount("1.234.567,89", 2)).toBe("123456789");
    expect(parseAmount("12 345,6", 2)).toBe("1234560");
    // Groups that are not thousands, or the same mark twice, are not an amount.
    expect(parseAmount("12,34.56", 2)).toBeNull();
    expect(parseAmount("1,2345.67", 2)).toBeNull();
    expect(parseAmount("1,234,56", 2)).toBeNull();
    expect(parseAmount("1.234.56", 2)).toBeNull();
    expect(parseAmount(",234.56", 2)).toBeNull();
  });

  it("refuses more digits after the point than the currency has, instead of guessing", () => {
    // "1.234" could be one and a bit or a thousand and more: neither is recorded.
    expect(parseAmount("1.234", 2)).toBeNull();
    expect(parseAmount("1,234", 2)).toBeNull();
    expect(parseAmount("1500.505", 2)).toBeNull();
    expect(parseAmount("0.001", 2)).toBeNull();
    expect(parseAmount("1500.500", 2)).toBeNull();
  });

  it("refuses what is not an amount to record", () => {
    for (const text of ["", " ", "0", "0.00", "0,0", "-5", "+5", "−5", "abc", "12a", "1e3", "0x10", "1..2", "1,,2", ".", ",", "12.", "12,", ".5", ",50", "$100", "100 USD", "١٢٣", "1_000", "1'000", "NaN", "Infinity"]) {
      expect(parseAmount(text, 2), JSON.stringify(text)).toBeNull();
    }
  });

  it("keeps amounts beyond what a JavaScript number holds, to the last digit", () => {
    // 2^53 + 1 is the first whole number a number cannot hold; as tiyin it is 90 071 992 547 409.93.
    expect(parseAmount("90071992547409.93", 2)).toBe("9007199254740993");
    expect(Number("9007199254740993")).not.toBe(9007199254740993n);
    expect(parseAmount("90 071 992 547 409,93", 2)).toBe("9007199254740993");
    expect(parseAmount("9007199254740993", 0)).toBe("9007199254740993");
    // Eighteen digits of minor units is the most the server takes.
    expect(parseAmount("9999999999999999.99", 2)).toBe("999999999999999999");
    expect(parseAmount("9999999999999999.99", 2)).toHaveLength(MAX_AMOUNT_DIGITS);
    expect(parseAmount("10000000000000000", 2)).toBeNull();
    expect(parseAmount("10000000000000000.00", 2)).toBeNull();
    expect(parseAmount("999999999999999999", 0)).toBe("999999999999999999");
    expect(parseAmount("1000000000000000000", 0)).toBeNull();
    expect(parseAmount("9".repeat(40), 2)).toBeNull();
  });
});

describe("formatAmount: minor units of the server, to read", () => {
  it("shows every digit after the point and sets the thousands apart", () => {
    expect(formatAmount("150000", 2)).toBe("1\u{A0}500.00");
    expect(formatAmount("150050", 2)).toBe("1\u{A0}500.50");
    expect(formatAmount("5", 2)).toBe("0.05");
    expect(formatAmount("0", 2)).toBe("0.00");
    expect(formatAmount("99", 2)).toBe("0.99");
    expect(formatAmount("100", 2)).toBe("1.00");
    expect(formatAmount("123456789", 2)).toBe("1\u{A0}234\u{A0}567.89");
    expect(formatAmount("500000000", 2)).toBe("5\u{A0}000\u{A0}000.00");
  });

  it("goes by the digits the currency has after the point", () => {
    expect(formatAmount("1500", 0)).toBe("1\u{A0}500");
    expect(formatAmount("0", 0)).toBe("0");
    expect(formatAmount("1234", 3)).toBe("1.234");
    expect(formatAmount("1", 4)).toBe("0.0001");
    expect(formatAmount("123456789", 4)).toBe("12\u{A0}345.6789");
  });

  it("puts a real minus before an amount below zero, and none before zero", () => {
    expect(formatAmount("-150050", 2)).toBe("\u{2212}1\u{A0}500.50");
    expect(formatAmount("-5", 2)).toBe("\u{2212}0.05");
    expect(formatAmount("-0", 2)).toBe("0.00");
    expect(formatAmount("-1500", 0)).toBe("\u{2212}1\u{A0}500");
  });

  it("keeps amounts beyond what a JavaScript number holds, to the last digit", () => {
    expect(formatAmount("9007199254740993", 2)).toBe("90\u{A0}071\u{A0}992\u{A0}547\u{A0}409.93");
    expect(formatAmount("-9007199254740993", 2)).toBe("\u{2212}90\u{A0}071\u{A0}992\u{A0}547\u{A0}409.93");
    expect(formatAmount("999999999999999999", 2)).toBe("9\u{A0}999\u{A0}999\u{A0}999\u{A0}999\u{A0}999.99");
    expect(formatAmount("123456789012345678901234567890", 2)).toBe("1\u{A0}234\u{A0}567\u{A0}890\u{A0}123\u{A0}456\u{A0}789\u{A0}012\u{A0}345\u{A0}678.90");
  });

  it("is empty for what is not minor units", () => {
    for (const text of ["", "12.5", "abc", "1e5", "--5", " 5", "5 "]) expect(formatAmount(text, 2), JSON.stringify(text)).toBe("");
  });

  it("is read back by parseAmount as the same amount", () => {
    for (const exponent of [0, 2, 3, 4]) {
      for (const minor of ["1", "99", "100", "150050", "123456789", "9007199254740993", "999999999999999999"]) {
        expect(parseAmount(formatAmount(minor, exponent), exponent), `${minor} / ${exponent}`).toBe(minor);
        expect(parseAmount(amountToInput(minor, exponent), exponent), `${minor} / ${exponent}`).toBe(minor);
      }
    }
  });
});

describe("amountToInput: minor units of the server, for the field a person edits", () => {
  it("is plain digits, without the zeros that say nothing and without a sign", () => {
    expect(amountToInput("150000", 2)).toBe("1500");
    expect(amountToInput("150050", 2)).toBe("1500.50");
    expect(amountToInput("5", 2)).toBe("0.05");
    expect(amountToInput("1234567", 2)).toBe("12345.67");
    expect(amountToInput("1500", 0)).toBe("1500");
    expect(amountToInput("1234", 3)).toBe("1.234");
    expect(amountToInput("9007199254740993", 2)).toBe("90071992547409.93");
    expect(amountToInput("abc", 2)).toBe("");
  });

  it("the magnitude of an operation is its amount without the sign", () => {
    expect(magnitude("-1234567")).toBe("1234567");
    expect(magnitude("1234567")).toBe("1234567");
    expect(amountToInput(magnitude("-1234567"), 2)).toBe("12345.67");
  });
});

describe("the categories an expense form offers", () => {
  const settings: CategorySettings = { allowDriver: true, allowOwner: true, scopeTrip: true, scopeTruck: true, scopeCompany: false, proof: "none", hasFuelFields: false, hasLoadField: false, driverMode: "wallet", countries: [], noteRequired: false };
  let nextId = 1;
  const sub = (parentId: number, nameRu: string, changes: Partial<Category> = {}): Category => ({ id: nextId++, parentId, nameRu, nameUz: nameRu, systemCode: null, isActive: true, ...settings, ...changes });
  const category = (nameRu: string, changes: Partial<Category> = {}, subcategories: Array<[string, Partial<Category>?]> = []): CategoryNode => {
    const id = nextId++;
    return { id, parentId: null, nameRu, nameUz: nameRu, systemCode: null, isActive: true, ...settings, ...changes, subcategories: subcategories.map(([name, own]) => sub(id, name, { ...changes, ...own })) };
  };
  // The starting set of a company, in short, and what an admin may have made of it.
  const tree: CategoryNode[] = [
    category("Топливо", {}, [["Дизель"], ["AdBlue"]]),
    category("Ремонт", {}, [["Двигатель"], ["Тормоза", { isActive: false }], ["Мойка", { allowOwner: false }], ["Аренда бокса", { scopeTrip: false, scopeTruck: false, scopeCompany: true }]]),
    category("Шины"),
    category("Дорога и граница", { scopeTruck: false }, [["Платные дороги"], ["Граница"]]),
    category("Питание", { allowOwner: false, scopeTruck: false }),
    category("Страховка", { allowDriver: false, scopeTrip: false }),
    category("Связь и офис", { allowDriver: false, scopeTrip: false, scopeTruck: false, scopeCompany: true }),
    category("Выключенная", { isActive: false }, [["Её подкатегория"]]),
    category("Без действующих подкатегорий", {}, [["Старая", { isActive: false }]]),
    category("Зарплата", { allowDriver: false, allowOwner: false, scopeTruck: false, systemCode: "salary" }),
    category("Другое", { scopeCompany: true, systemCode: "other" }),
  ];
  /** The choices in short: "Ремонт: Двигатель, Тормоза" for a category with subcategories, "Шины" for a leaf. */
  const short = (...args: Parameters<typeof pickableCategories>) =>
    pickableCategories(...args).map((choice) => (choice.subcategories.length === 0 ? choice.category.nameRu : `${choice.category.nameRu}: ${choice.subcategories.map((item) => item.nameRu).join(", ")}`));
  const idOf = (nameRu: string): number => [...tree, ...tree.flatMap((node) => node.subcategories)].find((item) => item.nameRu === nameRu)!.id;

  it("for the owner and a truck: the leaves the owner may pick that are tied to a truck", () => {
    expect(short(tree, "owner", "truck")).toEqual(["Топливо: Дизель, AdBlue", "Ремонт: Двигатель", "Шины", "Страховка", "Без действующих подкатегорий", "Другое"]);
  });

  it("for the owner and the company: those tied to the company", () => {
    // A subcategory has settings of its own: the box of the repairs is the company's, the rest of the repairs is not.
    expect(short(tree, "owner", "company")).toEqual(["Ремонт: Аренда бокса", "Связь и офис", "Другое"]);
  });

  it("for a driver and a trip: what a driver may pick in a trip", () => {
    expect(short(tree, "driver", "trip")).toEqual(["Топливо: Дизель, AdBlue", "Ремонт: Двигатель, Мойка", "Шины", "Дорога и граница: Платные дороги, Граница", "Питание", "Без действующих подкатегорий", "Другое"]);
    expect(short(tree, "driver", "company")).toEqual(["Ремонт: Аренда бокса", "Другое"]);
    expect(short(tree, "owner", "trip")).toEqual(["Топливо: Дизель, AdBlue", "Ремонт: Двигатель", "Шины", "Дорога и граница: Платные дороги, Граница", "Без действующих подкатегорий", "Другое"]);
  });

  it("for the one who moves an expense a driver paid: every leaf tied to the place, whoever picks it in a form of his own", () => {
    // The insurance is the owner's to pick and the food the driver's: both are places a driver's expense may be moved to.
    expect(short(tree, "anyone", "truck")).toEqual(["Топливо: Дизель, AdBlue", "Ремонт: Двигатель, Мойка", "Шины", "Страховка", "Без действующих подкатегорий", "Другое"]);
    expect(short(tree, "anyone", "trip")).toEqual(["Топливо: Дизель, AdBlue", "Ремонт: Двигатель, Мойка", "Шины", "Дорога и граница: Платные дороги, Граница", "Питание", "Без действующих подкатегорий", "Другое"]);
    expect(short(tree, "anyone", "company")).toEqual(["Ремонт: Аренда бокса", "Связь и офис", "Другое"]);
    // Everything either of the two may pick, and nothing more: the place still decides.
    for (const scope of ["trip", "truck", "company"] as const) {
      const leaves = (who: "owner" | "driver" | "anyone") => pickableCategories(tree, who, scope).flatMap((choice) => (choice.subcategories.length === 0 ? [choice.category.id] : choice.subcategories.map((item) => item.id)));
      expect(new Set(leaves("anyone")), scope).toEqual(new Set([...leaves("owner"), ...leaves("driver")]));
    }
  });

  it("never the salary, never a category that is switched off, nor a subcategory of one", () => {
    for (const who of ["owner", "driver", "anyone"] as const) {
      for (const scope of ["trip", "truck", "company"] as const) {
        const names = pickableCategories(tree, who, scope).flatMap((choice) => [choice.category.nameRu, ...choice.subcategories.map((item) => item.nameRu)]);
        expect(names, `${who} ${scope}`).not.toContain("Зарплата");
        expect(names, `${who} ${scope}`).not.toContain("Выключенная");
        expect(names, `${who} ${scope}`).not.toContain("Её подкатегория");
        expect(names, `${who} ${scope}`).not.toContain("Тормоза");
        expect(names, `${who} ${scope}`).not.toContain("Старая");
      }
    }
  });

  it("a category whose subcategories are all out of use is itself the leaf; one with subcategories in use is not", () => {
    const choices = pickableCategories(tree, "owner", "truck");

    expect(choices.find((choice) => choice.category.nameRu === "Без действующих подкатегорий")!.subcategories).toEqual([]);
    expect(choices.find((choice) => choice.category.nameRu === "Ремонт")!.subcategories.map((item) => item.nameRu)).toEqual(["Двигатель"]);
    // The repairs themselves are not tied to the company; one of their subcategories is.
    expect(pickableCategories(tree, "owner", "company").find((choice) => choice.category.nameRu === "Ремонт")!.subcategories.map((item) => item.nameRu)).toEqual(["Аренда бокса"]);
  });

  it("is empty for an empty tree, and keeps the order of the tree", () => {
    expect(pickableCategories([], "owner", "truck")).toEqual([]);
    const names = pickableCategories(tree, "owner", "truck").map((choice) => choice.category.id);
    expect(names).toEqual([...names].sort((a, b) => tree.findIndex((node) => node.id === a) - tree.findIndex((node) => node.id === b)));
  });

  it("keeps the leaf an expense being corrected has, whatever has become of it since", () => {
    // A subcategory that was switched off, one of a category that was switched off, a category the owner may not pick any more.
    expect(short(tree, "owner", "truck", idOf("Тормоза"))).toContain("Ремонт: Двигатель, Тормоза");
    expect(short(tree, "owner", "truck", idOf("Её подкатегория"))).toContain("Выключенная: Её подкатегория");
    expect(short(tree, "owner", "truck", idOf("Питание"))).toContain("Питание");
    expect(short(tree, "owner", "truck", idOf("Выключенная"))).toContain("Выключенная");
    // A category that was a leaf when the expense was written and has subcategories now is still offered as itself.
    expect(short(tree, "owner", "truck", idOf("Ремонт"))).toContain("Ремонт");
    // Nothing else comes with it.
    expect(short(tree, "owner", "truck", idOf("Тормоза")).filter((line) => !line.startsWith("Ремонт"))).toEqual(short(tree, "owner", "truck").filter((line) => !line.startsWith("Ремонт")));
    expect(short(tree, "owner", "truck", 999_999)).toEqual(short(tree, "owner", "truck"));
  });

  it("choiceOf finds the two lists a leaf stands in", () => {
    const choices = pickableCategories(tree, "owner", "truck");

    expect(choiceOf(choices, idOf("Дизель"))).toEqual({ categoryId: idOf("Топливо"), subcategoryId: idOf("Дизель") });
    expect(choiceOf(choices, idOf("Шины"))).toEqual({ categoryId: idOf("Шины"), subcategoryId: null });
    // A category that is not a leaf, and a leaf that is not offered.
    expect(choiceOf(choices, idOf("Ремонт"))).toBeNull();
    expect(choiceOf(choices, idOf("Питание"))).toBeNull();
  });
});

describe("newId", () => {
  it("makes a UUID the server takes: lower case, version 4", () => {
    for (let round = 0; round < 50; round++) {
      expect(newId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it("makes a new one every time", () => {
    expect(new Set(Array.from({ length: 200 }, newId)).size).toBe(200);
  });

  it("does the same by hand where the browser has no randomUUID", () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      const ids = Array.from({ length: 50 }, newId);
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(new Set(ids).size).toBe(50);
    } finally {
      Object.defineProperty(crypto, "randomUUID", { value: original, configurable: true });
    }
  });
});

describe("the day of an operation", () => {
  it("dayAfter is the next day of the calendar", () => {
    expect(dayAfter("2026-10-31")).toBe("2026-11-01");
    expect(dayAfter("2026-12-31")).toBe("2027-01-01");
    expect(dayAfter("2028-02-28")).toBe("2028-02-29");
    expect(dayAfter("2026-02-28")).toBe("2026-03-01");
    expect(dayAfter("2026-11-25")).toBe("2026-11-26");
  });

  it("is not after today and not in a closed period", () => {
    expect(dayProblem("2026-11-26", "2026-11-26", null)).toBeNull();
    expect(dayProblem("2026-11-01", "2026-11-26", "2026-10-31")).toBeNull();
    expect(dayProblem("2026-11-27", "2026-11-26", null)).toBe("future");
    expect(dayProblem("2026-10-31", "2026-11-26", "2026-10-31")).toBe("closed");
    expect(dayProblem("2026-10-01", "2026-11-26", "2026-10-31")).toBe("closed");
    expect(dayProblem("", "2026-11-26", null)).toBe("bad");
    expect(dayProblem("26.11.2026", "2026-11-26", null)).toBe("bad");
  });
});
