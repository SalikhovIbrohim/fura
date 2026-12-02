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
 * The first section of a person is where the app opens. A driver's is the wallet: what he was handed, what he holds.
 * The others open at the home screen. The money on the drivers' hands has no section of its own for the owner and the
 * admin: the bottom bar of a phone is full (four sections and the settings), so it is a tab of the cash desk, two taps
 * away like everything else.
 *
 * The closing of the month and the launch day (the opening balances) are the admin's alone, like the people and the
 * reference lists: on a phone they open from the settings. An owner reads through which day the periods are closed
 * in his settings.
 */
export const SECTIONS = {
  home: { label: "section.home", icon: "home", roles: ["admin", "owner", "office"] },
  wallet: { label: "section.wallet", icon: "wallet", roles: ["driver"] },
  cash: { label: "section.cash", icon: "cash", roles: ["admin", "owner"] },
  trips: { label: "section.trips", icon: "truck", roles: ["admin", "owner"] },
  debts: { label: "section.debts", icon: "debts", roles: ["admin", "owner"] },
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
