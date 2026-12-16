import { describe, expect, it } from "vitest";
import { ROLES } from "./api";
import { DICTIONARY } from "./i18n";
import { SECTIONS, sectionsOf, TAB_SLOTS, tabsOf, type SectionKey } from "./sections";

describe("the sections of a role", () => {
  it("gives the admin the reports, the cash desk, the trips, the debts, the people, the reference lists, the closing of the month, the launch day and the settings", () => {
    expect(sectionsOf("admin")).toEqual(["reports", "cash", "trips", "debts", "people", "reference", "closing", "launch", "settings"]);
  });

  it("gives the owner the reports, the cash desk, the trips, the debts and the settings", () => {
    expect(sectionsOf("owner")).toEqual(["reports", "cash", "trips", "debts", "settings"]);
  });

  it("keeps the reports for the owner and the admin: the office and a driver never see them, and they are where both start", () => {
    expect(SECTIONS.reports.roles).toEqual(["admin", "owner"]);
    for (const role of ["driver", "office"] as const) expect(sectionsOf(role), role).not.toContain("reports");
    // The first screen of both is the summary: no home with nothing on it before the figures.
    for (const role of ["admin", "owner"] as const) {
      expect(sectionsOf(role)[0], role).toBe("reports");
      expect(sectionsOf(role), role).not.toContain("home");
      expect(tabsOf(sectionsOf(role)), role).toContain("reports");
    }
    expect(SECTIONS.home.roles).toEqual(["office"]);
    expect(DICTIONARY.ru[SECTIONS.reports.label]).toBe("Отчёты");
    expect(DICTIONARY.uz[SECTIONS.reports.label]).toBe("Hisobotlar");
  });

  it("gives the driver the road, the wallet and the settings, and the office its desk, the home and the settings", () => {
    expect(sectionsOf("driver")).toEqual(["road", "wallet", "settings"]);
    expect(sectionsOf("office")).toEqual(["desk", "home", "settings"]);
  });

  it("keeps the road and the wallet for the driver: the road is his first section, and nobody else has them", () => {
    expect(SECTIONS.wallet.roles).toEqual(["driver"]);
    expect(SECTIONS.road.roles).toEqual(["driver"]);
    expect(sectionsOf("driver")[0]).toBe("road");
    for (const role of ROLES.filter((item) => item !== "driver")) {
      expect(sectionsOf(role), role).not.toContain("wallet");
      expect(sectionsOf(role), role).not.toContain("road");
    }
    // A driver has nothing of what the others see of the money: no cash desk, no trips with their income, no debts.
    for (const key of ["home", "reports", "cash", "trips", "debts", "people", "reference"] as const) expect(sectionsOf("driver"), key).not.toContain(key);
  });

  it("gives the owner and the admin no section of their own for the drivers: the bar of a phone is full, they are a tab of the cash desk", () => {
    expect(Object.keys(SECTIONS)).not.toContain("drivers");
    for (const role of ["admin", "owner"] as const) {
      expect(tabsOf(sectionsOf(role)), role).toHaveLength(TAB_SLOTS + 1);
      expect(tabsOf(sectionsOf(role)), role).toContain("cash");
    }
    expect(DICTIONARY.ru["cash.tab.drivers"]).toBe("Водители");
    expect(DICTIONARY.uz["cash.tab.drivers"]).toBe("Haydovchilar");
  });

  it("keeps the cash desk for the owner and the admin", () => {
    expect(SECTIONS.cash.roles).toEqual(["admin", "owner"]);
    for (const role of ["driver", "office"] as const) expect(sectionsOf(role), role).not.toContain("cash");
  });

  it("keeps the trips for the owner and the admin: a driver and the office have no such section", () => {
    expect(SECTIONS.trips.roles).toEqual(["admin", "owner"]);
    for (const role of ["driver", "office"] as const) expect(sectionsOf(role), role).not.toContain("trips");
    // Right after the cash desk: on the bottom bar of a phone for both.
    for (const role of ["admin", "owner"] as const) expect(sectionsOf(role).indexOf("trips"), role).toBe(sectionsOf(role).indexOf("cash") + 1);
  });

  it("keeps the debts of the clients for the owner and the admin: a driver never sees them, and the office has no screens", () => {
    expect(SECTIONS.debts.roles).toEqual(["admin", "owner"]);
    for (const role of ["driver", "office"] as const) expect(sectionsOf(role), role).not.toContain("debts");
    // Right after the trips: on the bottom bar of a phone for both.
    for (const role of ["admin", "owner"] as const) {
      expect(sectionsOf(role).indexOf("debts"), role).toBe(sectionsOf(role).indexOf("trips") + 1);
      expect(tabsOf(sectionsOf(role)), role).toContain("debts");
    }
  });

  it("keeps the people and the reference lists for the admin alone", () => {
    expect(SECTIONS.people.roles).toEqual(["admin"]);
    expect(SECTIONS.reference.roles).toEqual(["admin"]);
    for (const role of ROLES.filter((item) => item !== "admin")) {
      expect(sectionsOf(role), role).not.toContain("people");
      expect(sectionsOf(role), role).not.toContain("reference");
    }
  });

  it("keeps the closing of the month and the launch day for the admin alone: an owner reads the closed period in his settings", () => {
    expect(SECTIONS.closing.roles).toEqual(["admin"]);
    expect(SECTIONS.launch.roles).toEqual(["admin"]);
    for (const role of ROLES.filter((item) => item !== "admin")) {
      expect(sectionsOf(role), role).not.toContain("closing");
      expect(sectionsOf(role), role).not.toContain("launch");
    }
    expect(DICTIONARY.ru[SECTIONS.closing.label]).toBe("Закрытие");
    expect(DICTIONARY.uz[SECTIONS.closing.label]).toBe("Oyni yopish");
    expect(DICTIONARY.ru[SECTIONS.launch.label]).toBe("Запуск");
    expect(DICTIONARY.uz[SECTIONS.launch.label]).toBe("Boshlanish");
  });

  it("names every section with a text both languages have", () => {
    for (const key of Object.keys(SECTIONS) as SectionKey[]) {
      expect(DICTIONARY.ru[SECTIONS[key].label], key).toBeTruthy();
      expect(DICTIONARY.uz[SECTIONS[key].label], key).toBeTruthy();
    }
    expect(DICTIONARY.ru[SECTIONS.reference.label]).toBe("Справочники");
    expect(DICTIONARY.ru[SECTIONS.cash.label]).toBe("Касса");
    expect(DICTIONARY.uz[SECTIONS.cash.label]).toBe("Kassa");
    expect(DICTIONARY.ru[SECTIONS.trips.label]).toBe("Рейсы");
    expect(DICTIONARY.uz[SECTIONS.trips.label]).toBe("Reyslar");
    expect(DICTIONARY.ru[SECTIONS.debts.label]).toBe("Долги");
    expect(DICTIONARY.uz[SECTIONS.debts.label]).toBe("Qarzlar");
    expect(DICTIONARY.ru[SECTIONS.wallet.label]).toBe("Кошелёк");
    expect(DICTIONARY.uz[SECTIONS.wallet.label]).toBe("Hamyon");
  });

  it("starts a driver at the road, the office at its desk, the owner and the admin at the reports, and ends every role at the settings", () => {
    const first = { driver: "road", office: "desk", owner: "reports", admin: "reports" } as const;
    for (const role of ROLES) {
      const sections = sectionsOf(role);
      expect(sections[0], role).toBe(first[role]);
      expect(sections.at(-1), role).toBe("settings");
    }
  });
});

describe("the bottom bar of a phone", () => {
  it("holds every section while they fit", () => {
    expect(tabsOf(sectionsOf("owner"))).toEqual(["reports", "cash", "trips", "debts", "settings"]);
    expect(tabsOf(sectionsOf("office"))).toEqual(["desk", "home", "settings"]);
    expect(tabsOf(sectionsOf("driver"))).toEqual(["road", "wallet", "settings"]);
  });

  it("names every section in a word short enough for its button on a phone 360 wide, in both languages", () => {
    // A button of a bar of four is some 80 pixels wide and its print is small: a dozen letters is where a word
    // starts to be cut off. "Справочники" (11) is seen whole; the Uzbek "Maʼlumotnomalar" (15) was not.
    for (const lang of ["ru", "uz"] as const) {
      for (const key of Object.keys(SECTIONS) as SectionKey[]) {
        const label = DICTIONARY[lang][SECTIONS[key].label];
        expect([...label].length, `${lang}: ${label}`).toBeLessThanOrEqual(11);
        // One word or two short ones: nothing that would need a second line.
        expect(label.split(" ").length, `${lang}: ${label}`).toBeLessThanOrEqual(2);
      }
    }
    expect(DICTIONARY.uz[SECTIONS.reference.label]).toBe("Roʻyxatlar");
  });

  it("holds the admin's first four sections and the settings; the people, the reference lists, the closing and the launch day open from the settings", () => {
    const sections = sectionsOf("admin");
    const tabs = tabsOf(sections);

    expect(tabs).toEqual(["reports", "cash", "trips", "debts", "settings"]);
    expect(sections.filter((key) => !tabs.includes(key))).toEqual(["people", "reference", "closing", "launch"]);
  });

  it("holds the first sections and the settings when there are more than fit", () => {
    // Names of sections to come: the bar does not care what they are.
    const many = ["home", "a", "b", "c", "d", "e", "settings"] as SectionKey[];
    const tabs = tabsOf(many);
    expect(tabs).toEqual(["home", "a", "b", "c", "settings"]);
    expect(tabs).toHaveLength(TAB_SLOTS + 1);
  });
});
