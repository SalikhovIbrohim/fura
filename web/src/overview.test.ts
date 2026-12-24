import { describe, expect, it } from "vitest";
import { DICTIONARY, translate } from "./i18n";
import { addUp, daysKey, monthAgainst, monthName, monthShort, profitChange, shares, shortPlate, smooth, todoKey } from "./overview";

const months = (...minors: string[]) => minors.map((profitUsdMinor, index) => ({ month: `2026-${String(index + 1).padStart(2, "0")}`, profitUsdMinor }));

describe("the line of the profit", () => {
  it("goes through every month and is flat at a top and at a bottom, so it never shows a figure that was not there", () => {
    expect(smooth([[0, 10], [30, 40], [60, 10]])).toBe("M0,10C10,20 20,40 30,40C40,40 50,20 60,10");
    expect(smooth([[0, 5], [30, 5]])).toBe("M0,5C10,5 20,5 30,5");
    expect(smooth([[0, 5]])).toBe("M0,5");
    expect(smooth([])).toBe("");
  });

  it("compares a month with the one before only when a percent says something", () => {
    expect(profitChange(months("10000", "13700"), 1)).toBe(37);
    expect(profitChange(months("10000", "5000"), 1)).toBe(-50);
    expect(profitChange(months("10000", "0"), 1)).toBe(-100);
    expect(profitChange(months("10000", "5000"), 0)).toBeNull();
    expect(profitChange(months("0", "5000"), 1)).toBeNull();
    expect(profitChange(months("-100", "5000"), 1)).toBeNull();
    expect(profitChange(months("10000", "-1"), 1)).toBeNull();
  });
});

describe("the words of the first screen", () => {
  it("calls a truck by the three digits of its plate, or by the whole of it", () => {
    expect(shortPlate("01 714 KBA")).toBe("714");
    expect(shortPlate("01 A 123 BC")).toBe("123");
    expect(shortPlate("60123AB")).toBe("60123AB");
  });

  it("counts days as each language does", () => {
    const ru = (count: number) => translate("ru", daysKey(count), { count });
    expect([1, 2, 5, 11, 12, 21, 22, 25, 111].map(ru)).toEqual(["1 день", "2 дня", "5 дней", "11 дней", "12 дней", "21 день", "22 дня", "25 дней", "111 дней"]);
    expect(translate("uz", daysKey(3), { count: 3 })).toBe("3 kun");
  });

  it("has every month in the three forms and both languages", () => {
    for (let month = 1; month <= 12; month++) {
      const at = `2026-${String(month).padStart(2, "0")}-15`;
      for (const lang of ["ru", "uz"] as const) for (const key of [monthName(at), monthShort(at), monthAgainst(at)]) expect(DICTIONARY[lang][key], `${lang} ${key}`).toBeTruthy();
    }
  });
});

describe("the money of the first screen", () => {
  it("adds up whole cents, however large", () => {
    expect(addUp(["9007199254740993", "-3"])).toBe("9007199254740990");
    expect(addUp([])).toBe("0");
  });

  it("gives each part its width: none below zero, and one that is there is always seen", () => {
    expect(shares(["750", "0", "250"])).toEqual([0.75, 0, 0.25]);
    expect(shares(["100000", "-500", "1"])).toEqual([100000 / 100001, 0, 0.015]);
    expect(shares(["0", "0", "0"])).toEqual([0, 0, 0]);
  });
});

it("tells every matter from every other", () => {
  const paper = { kind: "paper", truckId: 1, plate: "", until: "2026-12-10", daysLeft: 3 } as const;
  const keys = [todoKey({ ...paper, paper: "insurance" }), todoKey({ ...paper, paper: "inspection" }), todoKey({ ...paper, truckId: 2, paper: "insurance" }), todoKey({ kind: "confirmTrip", tripId: 1, plate: "" }), todoKey({ kind: "buildTrip", tripId: null, truckId: 1, plate: "", going: false, days: 1 })];
  expect(new Set(keys).size).toBe(keys.length);
});
