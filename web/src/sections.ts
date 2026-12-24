import { ROLES, type Role } from "./api";
import type { IconName } from "@/components/icons";
import type { TextKey } from "./i18n";

type SectionInfo = {
  /** What the menu calls it. */
  label: TextKey;
  icon: IconName;
  /** Who has it. */
  roles: readonly Role[];
};

/**
 * The places of the app, in the order of the menu: one list for everybody, and the role says who sees which. A new
 * section is added here (settings stays last) and given its screen in section-screens.tsx, which does not compile
 * until it has one.
 *
 * The first section of a person is where the app opens. A driver's is the road: his trip and what he does on it; what
 * he holds and what has moved is the wallet, the next button of the bar.
 * The owner's and the admin's is the reports, which open at the summary: where the money is and what the month made.
 * The office opens at its cash desk (docs/spec.md, section 17) and keeps the home screen; the owner and the admin have no home
 * screen any more (the bottom bar of a phone holds four sections and the settings, and the summary says more than a
 * greeting did). The money on the drivers' hands has no section of its own for the owner and the admin for the same
 * reason: it is a tab of the cash desk, two taps away like everything else. So are the debts, a tab of the reports.
 *
 * The closing of the month and the launch day (the opening balances) are the admin's alone, like the people and the
 * reference lists: on a phone they open from the settings. An owner reads through which day the periods are closed
 * in his settings.
 */
export const SECTIONS = {
  desk: { label: "section.desk", icon: "cash", roles: ["office"] },
  home: { label: "section.home", icon: "home", roles: ["office"] },
  reports: { label: "section.reports", icon: "chart", roles: ["admin", "owner"] },
  road: { label: "section.road", icon: "truck", roles: ["driver"] },
  wallet: { label: "section.wallet", icon: "wallet", roles: ["driver"] },
  cash: { label: "section.cash", icon: "cash", roles: ["admin", "owner"] },
  trips: { label: "section.trips", icon: "truck", roles: ["admin", "owner"] },
  fuel: { label: "section.fuel", icon: "fuel", roles: ["admin", "owner"] },
  people: { label: "section.people", icon: "people", roles: ["admin"] },
  reference: { label: "section.reference", icon: "book", roles: ["admin"] },
  closing: { label: "section.closing", icon: "calendar", roles: ["admin"] },
  launch: { label: "section.launch", icon: "flag", roles: ["admin"] },
  settings: { label: "section.settings", icon: "settings", roles: ROLES },
} as const satisfies Record<string, SectionInfo>;

export type SectionKey = keyof typeof SECTIONS;

const ORDER = Object.keys(SECTIONS) as SectionKey[];

/** The sections of a role, in the order of the menu. */
export const sectionsOf = (role: Role): SectionKey[] => ORDER.filter((key) => (SECTIONS[key].roles as readonly Role[]).includes(role));

/** How many sections the bottom bar of a phone holds besides the settings. */
export const TAB_SLOTS = 4;

/**
 * The buttons of the bottom bar of a phone: the first sections of the person, as many as fit, and the settings last.
 * The sections that did not fit open from the settings.
 */
export function tabsOf(sections: readonly SectionKey[]): SectionKey[] {
  const others = sections.filter((key) => key !== "settings").slice(0, TAB_SLOTS);
  return sections.includes("settings") ? [...others, "settings"] : others;
}
