import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { errorTextKey, REPORTS, type Me } from "./api";
import { DICTIONARY, type TextKey } from "./i18n";
import {
  absoluteUrl,
  daysIn,
  downloadWay,
  exportRequest,
  FIRST_VIEW,
  hasPeriod,
  isDay,
  keepReportsView,
  negated,
  PERIOD_MAX_DAYS,
  PERIOD_PRESETS,
  periodOfView,
  periodProblem,
  presetPeriod,
  reportsViewOf,
  signOf,
  singleCurrency,
  tripRowKey,
  withCustom,
  withExpensesOf,
  withPreset,
  type ReportsView,
} from "./reports";
import { Reports } from "./screens/Reports";
import { SessionProvider, type Session } from "./session";

describe("the period of a report", () => {
  it("counts the ready spans as whole calendar spans from the day of the server", () => {
    expect(presetPeriod("month", "2026-11-26")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(presetPeriod("lastMonth", "2026-11-26")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(presetPeriod("quarter", "2026-11-26")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(presetPeriod("year", "2026-11-26")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
  });

  it("goes over the turn of a year and knows a leap February", () => {
    expect(presetPeriod("lastMonth", "2027-01-05")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(presetPeriod("quarter", "2027-01-05")).toEqual({ from: "2027-01-01", to: "2027-03-31" });
    expect(presetPeriod("month", "2028-02-10")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(presetPeriod("month", "2027-02-10")).toEqual({ from: "2027-02-01", to: "2027-02-28" });
    expect(presetPeriod("lastMonth", "2028-03-31")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(presetPeriod("quarter", "2026-06-30")).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(presetPeriod("month", "2026-12-31")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });

  it("takes for a day only a real day of the calendar from 1990 on", () => {
    for (const day of ["2026-11-26", "2028-02-29", "1990-01-01"]) expect(isDay(day), day).toBe(true);
    for (const day of ["", "2026-11", "2026-11-31", "2027-02-29", "2026-13-01", "2026-00-10", "1989-12-31", "26-11-2026", "2026-11-26T00:00", " 2026-11-26"]) expect(isDay(day), day).toBe(false);
  });

  it("counts the days of a period with both ends", () => {
    expect(daysIn({ from: "2026-11-26", to: "2026-11-26" })).toBe(1);
    expect(daysIn({ from: "2026-10-01", to: "2026-10-31" })).toBe(31);
    expect(daysIn({ from: "2024-01-01", to: "2028-12-31" })).toBe(PERIOD_MAX_DAYS);
  });

  it("says what is wrong with two days picked by hand, with the words the server's refusals have", () => {
    expect(periodProblem("2026-10-01", "2026-10-31")).toBeNull();
    expect(periodProblem("2026-10-31", "2026-10-31")).toBeNull();
    expect(periodProblem("", "2026-10-31")).toBe("reports.period.incomplete");
    expect(periodProblem("2026-10-01", "")).toBe("reports.period.incomplete");
    expect(periodProblem("2026-02-30", "2026-10-31")).toBe("reports.period.incomplete");
    expect(periodProblem("2026-11-01", "2026-10-31")).toBe("error.bad_period");
    // Five years with their two leap days is the longest the server takes; a day more is refused.
    expect(periodProblem("2024-01-01", "2028-12-31")).toBeNull();
    expect(periodProblem("2024-01-01", "2029-01-01")).toBe("error.period_too_long");
    expect(errorTextKey("bad_period")).toBe("error.bad_period");
    expect(errorTextKey("period_too_long")).toBe("error.period_too_long");
  });

  it("has words in both languages for a file of the trips that would be too long", () => {
    expect(errorTextKey("report_too_large")).toBe("error.report_too_large");
    for (const lang of ["ru", "uz"] as const) expect(DICTIONARY[lang]["error.report_too_large"].length, lang).toBeGreaterThan(20);
  });

  it("offers this month first and the days by hand last", () => {
    expect(PERIOD_PRESETS).toEqual(["month", "lastMonth", "quarter", "year", "custom"]);
  });
});

describe("the view the reports were left with", () => {
  const october = { from: "2026-10-01", to: "2026-10-31" };
  const left: ReportsView = { tab: "trips", preset: "lastMonth", custom: null, filter: { truckId: 4 }, openedTrip: 12 };
  /** The buttons of the tabs as the screen draws them for a person: which report each is, and whether it is the open one. */
  const tabsFor = (companyId: number, userId: number): Record<string, boolean> => {
    const me = { user: { id: userId, name: "Owner", lang: "ru" }, company: { id: companyId, name: "Fleet", appName: "Logistics" }, role: "owner" } as unknown as Me;
    const session = { me, sections: ["reports"], tabs: ["reports"], open: () => {}, target: null } as unknown as Session;
    const html = renderToString(createElement(SessionProvider, { value: session }, createElement(Reports)));
    const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map(([tag]) => [/data-report-tab="(\w+)"/.exec(tag)?.[1] ?? "?", tag.includes('aria-selected="true"')] as const);
    return Object.fromEntries(tabs);
  };
  const only = (name: string) => ({ summary: false, trucks: false, trips: false, expenses: false, debts: false, [name]: true });

  it("opens on the summary of this month, with every expense and no trip opened", () => {
    expect(FIRST_VIEW).toEqual({ tab: "summary", preset: "month", custom: null, filter: {}, openedTrip: null });
    expect(reportsViewOf("1:1")).toEqual(FIRST_VIEW);
    expect(periodOfView(FIRST_VIEW, "2026-11-26")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("is found again by the same person in the same company, and by nobody else", () => {
    keepReportsView("3:7", left);
    expect(reportsViewOf("3:7")).toEqual(left);
    // Another person in the same window, or the same person in another company, starts from the beginning: the
    // filter by a truck of one company is never asked of another.
    expect(reportsViewOf("3:8")).toEqual(FIRST_VIEW);
    expect(reportsViewOf("4:7")).toEqual(FIRST_VIEW);
    expect(reportsViewOf("3:7")).toEqual(left);
    keepReportsView("4:7", FIRST_VIEW);
    expect(reportsViewOf("3:7")).toEqual(FIRST_VIEW);
  });

  it("is what the screen opens with for the person who comes back from the page of a trip", () => {
    keepReportsView("3:7", left);
    expect(tabsFor(3, 7)).toEqual(only("trips"));
    expect(tabsFor(3, 8)).toEqual(only("summary"));
    keepReportsView("3:7", { ...left, tab: "debts" });
    expect(tabsFor(3, 7)).toEqual(only("debts"));
    keepReportsView("3:7", FIRST_VIEW);
    expect(tabsFor(3, 7)).toEqual(only("summary"));
  });

  it("keeps a ready span as a span, so that it moves with the calendar, and the days picked by hand as days", () => {
    expect(periodOfView(left, "2026-11-26")).toEqual(october);
    expect(periodOfView(left, "2026-12-01")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    const byHand = withCustom(withPreset(left, "custom", october), { from: "2026-09-15", to: "2026-10-14" });
    expect(periodOfView(byHand, "2026-11-26")).toEqual({ from: "2026-09-15", to: "2026-10-14" });
    expect(periodOfView(byHand, "2027-03-01")).toEqual({ from: "2026-09-15", to: "2026-10-14" });
    // The days by hand that were never picked are this month.
    expect(periodOfView({ ...FIRST_VIEW, preset: "custom" }, "2026-11-26")).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("starts the days by hand from the period that was on the screen", () => {
    expect(withPreset(left, "custom", october)).toEqual({ ...left, preset: "custom", custom: october, openedTrip: null });
    // Going back to a ready span does not forget them.
    const back = withPreset(withPreset(left, "custom", october), "year", october);
    expect(back).toEqual({ ...left, preset: "year", custom: october, openedTrip: null });
  });

  it("closes the lines of a trip when the period changes, and only then", () => {
    expect(withPreset(left, "quarter", october).openedTrip).toBeNull();
    expect(withCustom({ ...left, preset: "custom" }, october).openedTrip).toBeNull();
    expect(withExpensesOf(left, 9)).toEqual({ ...left, tab: "expenses", filter: { truckId: 9 } });
    expect(withExpensesOf(left, 9).openedTrip).toBe(12);
  });
});

describe("the request for the file of a report", () => {
  const period = { from: "2026-10-01", to: "2026-10-31" };

  it("carries the period only for the reports that have one", () => {
    expect(REPORTS.filter(hasPeriod)).toEqual(["trucks", "trips", "expenses"]);
    expect(exportRequest("trucks", "ru", period)).toEqual({ report: "trucks", lang: "ru", from: "2026-10-01", to: "2026-10-31" });
    expect(exportRequest("trips", "uz", period)).toEqual({ report: "trips", lang: "uz", from: "2026-10-01", to: "2026-10-31" });
    // The summary and the debts are of today: a period sent with them would be refused.
    expect(exportRequest("summary", "ru", period)).toEqual({ report: "summary", lang: "ru" });
    expect(exportRequest("debts", "uz", period)).toEqual({ report: "debts", lang: "uz" });
    expect(exportRequest("summary", "ru", null)).toEqual({ report: "summary", lang: "ru" });
  });

  it("carries the truck and the driver only for the expenses", () => {
    expect(exportRequest("expenses", "ru", period, { truckId: 7 })).toEqual({ report: "expenses", lang: "ru", from: "2026-10-01", to: "2026-10-31", truckId: 7 });
    expect(exportRequest("expenses", "ru", period, { truckId: 7, driverId: 3 })).toEqual({ report: "expenses", lang: "ru", from: "2026-10-01", to: "2026-10-31", truckId: 7, driverId: 3 });
    expect(exportRequest("expenses", "uz", period, {})).toEqual({ report: "expenses", lang: "uz", from: "2026-10-01", to: "2026-10-31" });
    expect(exportRequest("trucks", "ru", period, { truckId: 7, driverId: 3 })).toEqual({ report: "trucks", lang: "ru", from: "2026-10-01", to: "2026-10-31" });
  });
});

describe("the way a file reaches the device", () => {
  it("is Telegram's downloader where there is one, the phone's browser in an older Telegram, and the browser itself outside Telegram", () => {
    expect(downloadWay({ inTelegram: true, canDownloadFile: true, canOpenLink: true })).toBe("telegramDownload");
    expect(downloadWay({ inTelegram: true, canDownloadFile: false, canOpenLink: true })).toBe("telegramLink");
    expect(downloadWay({ inTelegram: true, canDownloadFile: false, canOpenLink: false })).toBe("browser");
    // The script of Telegram is on the page in a browser as well: what it can do there means nothing.
    expect(downloadWay({ inTelegram: false, canDownloadFile: true, canOpenLink: true })).toBe("browser");
    expect(downloadWay({ inTelegram: false, canDownloadFile: false, canOpenLink: false })).toBe("browser");
  });

  it("makes of the server's path a whole address, the ticket untouched", () => {
    const path = "/api/reports/export/trucks?from=2026-10-01&to=2026-10-31&lang=ru&ticket=12.1795000000.abc-DEF_123";
    expect(absoluteUrl(path, "https://logistics.example")).toBe(`https://logistics.example${path}`);
  });
});

describe("a signed figure", () => {
  it("is read as below zero, nothing or above without becoming a number", () => {
    expect(signOf("0")).toBe(0);
    expect(signOf("-0")).toBe(0);
    expect(signOf("000")).toBe(0);
    expect(signOf("1")).toBe(1);
    expect(signOf("-1")).toBe(-1);
    expect(signOf("9007199254740993123")).toBe(1);
    expect(signOf("-9007199254740993123")).toBe(-1);
  });

  it("turns an expense into what it takes off the profit, and never writes a minus before nothing", () => {
    expect(negated("50000")).toBe("-50000");
    expect(negated("-1250")).toBe("1250");
    expect(negated("0")).toBe("0");
    expect(negated("-0")).toBe("0");
    expect(negated("9007199254740993123")).toBe("-9007199254740993123");
  });

  it("shows the own amount of a sum only when it is in one currency", () => {
    const uzs = { currency: "UZS", amountMinor: "120000000", usdMinor: "9600" };
    expect(singleCurrency([uzs])).toBe(uzs);
    expect(singleCurrency([uzs, { currency: "USD", amountMinor: "2000", usdMinor: "2000" }])).toBeNull();
    expect(singleCurrency([])).toBeNull();
  });
});

describe("the words of the reports", () => {
  it("names every report and every period in both languages", () => {
    for (const lang of ["ru", "uz"] as const) {
      for (const report of REPORTS) expect(DICTIONARY[lang][`reports.tab.${report}` as TextKey], `${lang}: ${report}`).toBeTruthy();
      for (const preset of PERIOD_PRESETS) expect(DICTIONARY[lang][`reports.period.${preset}` as TextKey], `${lang}: ${preset}`).toBeTruthy();
      for (const kind of ["load", "expense", "salary", "exchange"] as const) expect(DICTIONARY[lang][tripRowKey(kind)], `${lang}: ${kind}`).toBeTruthy();
    }
    expect(DICTIONARY.ru["reports.tab.summary"]).toBe("Сводка");
    expect(DICTIONARY.uz["reports.tab.summary"]).toBe("Xulosa");
    expect(DICTIONARY.ru["reports.expenses.none"]).toBe("без подкатегории");
  });

  it("keeps the same places to fill in both languages", () => {
    const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const key of Object.keys(DICTIONARY.ru) as TextKey[]) {
      if (!key.startsWith("reports.")) continue;
      expect(holes(DICTIONARY.uz[key]), key).toEqual(holes(DICTIONARY.ru[key]));
    }
  });
});
