import { describe, expect, it } from "vitest";
import { ROLES } from "./api";
import { SECTIONS, sectionsOf, TAB_SLOTS, tabsOf, type SectionKey } from "./sections";

describe("the sections of a role", () => {
  it("gives the admin the home, the people and the settings", () => {
    expect(sectionsOf("admin")).toEqual(["home", "people", "settings"]);
  });

  it("gives the owner, the driver and the office the home and the settings", () => {
    expect(sectionsOf("owner")).toEqual(["home", "settings"]);
    expect(sectionsOf("driver")).toEqual(["home", "settings"]);
    expect(sectionsOf("office")).toEqual(["home", "settings"]);
  });

  it("keeps the people for the admin alone", () => {
    expect(SECTIONS.people.roles).toEqual(["admin"]);
  });

  it("starts every role at the home and ends it at the settings", () => {
    for (const role of ROLES) {
      const sections = sectionsOf(role);
      expect(sections[0], role).toBe("home");
      expect(sections.at(-1), role).toBe("settings");
    }
  });
});

describe("the bottom bar of a phone", () => {
  it("holds every section while they fit", () => {
    expect(tabsOf(sectionsOf("admin"))).toEqual(["home", "people", "settings"]);
    expect(tabsOf(sectionsOf("driver"))).toEqual(["home", "settings"]);
  });

  it("holds the first sections and the settings when there are more than fit", () => {
    // Names of sections to come: the bar does not care what they are.
    const many = ["home", "a", "b", "c", "d", "e", "settings"] as SectionKey[];
    const tabs = tabsOf(many);
    expect(tabs).toEqual(["home", "a", "b", "c", "settings"]);
    expect(tabs).toHaveLength(TAB_SLOTS + 1);
  });
});
