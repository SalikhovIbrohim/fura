import type { ComponentType } from "react";
import { Cash } from "./screens/Cash";
import { Home } from "./screens/Home";
import { People } from "./screens/People";
import { Reference } from "./screens/Reference";
import { Settings } from "./screens/Settings";
import type { SectionKey } from "./sections";

/** The screen of every section. A screen takes what it needs from `useSession`. */
export const SECTION_SCREENS: Record<SectionKey, ComponentType> = {
  home: Home,
  cash: Cash,
  people: People,
  reference: Reference,
  settings: Settings,
};
