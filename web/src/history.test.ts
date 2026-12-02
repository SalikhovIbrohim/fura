import { describe, expect, it } from "vitest";
import { changeLines, stepLines, stepTitleKey, type HistoryFields } from "./history";
import { DICTIONARY } from "./i18n";

const NBSP = "\u{A0}";
/** The lines with ordinary spaces: the screen keeps a number and its unit on one line, a test reads the words. */
const plain = (lines: string[]): string[] => lines.map((line) => line.replaceAll(NBSP, " "));
const exponentOf = (currency: string): number => (currency === "JPY" ? 0 : 2);

const other = { nameRu: "Другое", nameUz: "Boshqa", parent: null };
const brakes = { nameRu: "Тормоза", nameUz: "Tormozlar", parent: { nameRu: "Ремонт", nameUz: "Taʼmirlash" } };
const tashkent = { nameRu: "Ташкент", nameUz: "Toshkent" };
const moscow = { nameRu: "Москва", nameUz: "Moskva" };
const almaty = { nameRu: "Алматы", nameUz: "Almati" };

describe("what changed between two versions of an entry, in plain words", () => {
  it("the amount: the two figures and the currency once", () => {
    const [before, after]: [HistoryFields, HistoryFields] = [{ amount: { currency: "UZS", amountMinor: "50000000" } }, { amount: { currency: "UZS", amountMinor: "70000000" } }];
    expect(plain(changeLines(before, after, "ru"))).toEqual(["сумма 500 000.00 → 700 000.00 UZS"]);
    expect(plain(changeLines(before, after, "uz"))).toEqual(["summa 500 000.00 → 700 000.00 UZS"]);
  });

  it("the currency: each side with its own, by the digits each currency has", () => {
    const [before, after]: [HistoryFields, HistoryFields] = [{ amount: { currency: "USD", amountMinor: "10000" } }, { amount: { currency: "JPY", amountMinor: "15500" } }];
    expect(plain(changeLines(before, after, "ru", exponentOf))).toEqual(["сумма 100.00 USD → 15 500 JPY"]);
    expect(plain(changeLines(before, after, "uz", exponentOf))).toEqual(["summa 100.00 USD → 15 500 JPY"]);
    // The same figure in another currency is a change too.
    expect(plain(changeLines({ amount: { currency: "USD", amountMinor: "10000" } }, { amount: { currency: "RUB", amountMinor: "10000" } }, "ru"))).toEqual(["сумма 100.00 USD → 100.00 RUB"]);
  });

  it("the category: with the category above it when it is a subcategory", () => {
    expect(changeLines({ category: other }, { category: brakes }, "ru")).toEqual(["категория Другое → Ремонт · Тормоза"]);
    expect(changeLines({ category: other }, { category: brakes }, "uz")).toEqual(["toifa Boshqa → Taʼmirlash · Tormozlar"]);
  });

  it("the date of the operation, and the day of a load", () => {
    expect(changeLines({ docDate: "2026-11-25" }, { docDate: "2026-11-26" }, "ru")).toEqual(["дата 25.11.2026 → 26.11.2026"]);
    expect(changeLines({ docDate: "2026-11-25" }, { docDate: "2026-11-26" }, "uz")).toEqual(["sana 25.11.2026 → 26.11.2026"]);
    expect(changeLines({ loadDate: "2026-11-01" }, { loadDate: "2026-11-03" }, "ru")).toEqual(["дата груза 01.11.2026 → 03.11.2026"]);
  });

  it("the cities of a load, each on a line of its own, in the language of the screen", () => {
    const [before, after]: [HistoryFields, HistoryFields] = [{ fromCity: tashkent, toCity: moscow }, { fromCity: tashkent, toCity: almaty }];
    expect(changeLines(before, after, "ru")).toEqual(["куда Москва → Алматы"]);
    expect(changeLines(before, after, "uz")).toEqual(["qayerga Moskva → Almati"]);
    expect(changeLines({ fromCity: tashkent, toCity: moscow }, { fromCity: moscow, toCity: tashkent }, "ru")).toEqual(["откуда Ташкент → Москва", "куда Москва → Ташкент"]);
  });

  it("the litres and the odometer of a fuel expense", () => {
    const [before, after]: [HistoryFields, HistoryFields] = [{ litersMilli: "50000", odometerKm: 412900 }, { litersMilli: "62500", odometerKm: 413010 }];
    expect(plain(changeLines(before, after, "ru"))).toEqual(["литры 50 → 62.5 л", "одометр 412 900 → 413 010 км"]);
    expect(plain(changeLines(before, after, "uz"))).toEqual(["litr 50 → 62.5 l", "odometr 412 900 → 413 010 km"]);
  });

  it("several things at once, in a steady order: the money first; and nothing for what stayed as it was", () => {
    const before: HistoryFields = { docDate: "2026-11-25", amount: { currency: "USD", amountMinor: "10000" }, category: other, driver: "Сардор", trip: 31, truck: "01 A 123 BC", proof: "not_required" };
    const after: HistoryFields = { docDate: "2026-11-26", amount: { currency: "USD", amountMinor: "15000" }, category: brakes, driver: "Сардор", trip: 31, truck: "01 A 123 BC", proof: "waiting" };
    expect(plain(changeLines(before, after, "ru"))).toEqual(["сумма 100.00 → 150.00 USD", "категория Другое → Ремонт · Тормоза", "дата 25.11.2026 → 26.11.2026", "доказательство не нужно → ждёт"]);
    expect(changeLines(before, before, "ru")).toEqual([]);
    expect(changeLines({}, {}, "uz")).toEqual([]);
  });

  it("an entry as it was first recorded: every field it has, a line each", () => {
    const recorded: HistoryFields = { docDate: "2026-11-26", amount: { currency: "RUB", amountMinor: "475000" }, category: brakes, driver: "Сардор", trip: 31, truck: "01 A 123 BC", litersMilli: "70000", odometerKm: 412900, proof: "waiting" };
    expect(plain(changeLines(null, recorded, "ru"))).toEqual(["сумма: 4 750.00 RUB", "категория: Ремонт · Тормоза", "дата: 26.11.2026", "водитель: Сардор", "рейс: № 31", "фура: 01 A 123 BC", "литры: 70 л", "одометр: 412 900 км", "доказательство: ждёт"]);
    expect(plain(changeLines(null, recorded, "uz"))).toEqual(["summa: 4 750.00 RUB", "toifa: Taʼmirlash · Tormozlar", "sana: 26.11.2026", "haydovchi: Сардор", "reys: № 31", "fura: 01 A 123 BC", "litr: 70 l", "odometr: 412 900 km", "dalil: kutilmoqda"]);
    // What is not so is not said: no proof asked, an advance not confirmed yet.
    expect(plain(changeLines(null, { amount: { currency: "USD", amountMinor: "50000" }, proof: "not_required", confirmed: false }, "ru"))).toEqual(["сумма: 500.00 USD"]);
  });

  it("a payment, an exchange, the salary and the steps of a trip, the confirmation of an advance", () => {
    expect(plain(changeLines({ received: { currency: "USD", amountMinor: "315000" }, settled: { currency: "UZS", amountMinor: "4000000000" } }, { received: { currency: "USD", amountMinor: "320000" }, settled: { currency: "UZS", amountMinor: "4000000000" } }, "ru"))).toEqual(["получено 3 150.00 → 3 200.00 USD"]);
    expect(plain(changeLines({ given: { currency: "USD", amountMinor: "10000" }, got: { currency: "RUB", amountMinor: "900000" } }, { given: { currency: "USD", amountMinor: "10000" }, got: { currency: "RUB", amountMinor: "950000" } }, "uz"))).toEqual(["oldi 9 000.00 → 9 500.00 RUB"]);
    expect(plain(changeLines({ salaryMinor: "35000", status: "closed_by_driver" }, { salaryMinor: "40000", status: "confirmed" }, "ru"))).toEqual(["зарплата 350.00 → 400.00 USD", "рейс Ждёт подтверждения → Подтверждён"]);
    expect(plain(changeLines({ odometerEndKm: null }, { odometerEndKm: 101500 }, "ru"))).toEqual(["одометр в конце: 101 500 км"]);
    expect(plain(changeLines({ odometerEndKm: 101500 }, { odometerEndKm: 101900 }, "uz"))).toEqual(["oxiridagi odometr 101 500 → 101 900 km"]);
    expect(changeLines({ incomeType: { nameRu: "Наличные", nameUz: "Naqd" } }, { incomeType: { nameRu: "Поступление на счёт", nameUz: "Hisobga tushum" } }, "ru")).toEqual(["тип прихода Наличные → Поступление на счёт"]);
    expect(changeLines({ confirmed: false }, { confirmed: true }, "ru")).toEqual(["водитель подтвердил получение"]);
    expect(changeLines({ confirmed: true }, { confirmed: false }, "uz")).toEqual(["tasdiq bekor qilindi"]);
    expect(changeLines({ proof: "waiting" }, { proof: "received" }, "uz")).toEqual(["dalil kutilmoqda → olindi"]);
    // A field that is gone says so.
    expect(plain(changeLines({ amount: { currency: "USD", amountMinor: "40000" }, salaryMinor: "40000" }, { salaryMinor: "0" }, "ru"))).toEqual(["сумма 400.00 USD → нет", "зарплата 400.00 → 0.00 USD"]);
  });

  it("a cancellation is one word, whatever the entry was; the other steps tell their changes", () => {
    expect(stepLines({ type: "cancelled", before: null, after: null }, "ru")).toEqual(["отменено"]);
    expect(stepLines({ type: "cancelled", before: null, after: null }, "uz")).toEqual(["bekor qilindi"]);
    expect(plain(stepLines({ type: "corrected", before: { amount: { currency: "USD", amountMinor: "100" } }, after: { amount: { currency: "USD", amountMinor: "200" } } }, "ru"))).toEqual(["сумма 1.00 → 2.00 USD"]);
    expect(plain(stepLines({ type: "created", before: null, after: { amount: { currency: "USD", amountMinor: "100" } } }, "uz"))).toEqual(["summa: 1.00 USD"]);
  });

  it("every step has a name in both languages", () => {
    for (const type of ["created", "corrected", "changed", "cancelled"] as const) {
      for (const lang of ["ru", "uz"] as const) expect(DICTIONARY[lang][stepTitleKey(type)], `${lang} ${type}`).toBeTruthy();
    }
  });
});
