import type { ComponentType } from "react";
import { CashSection } from "./screens/CashSection";
import { FuelSection } from "./screens/owner/Fuel";
import { Home } from "./screens/Home";
import { Launch } from "./screens/Launch";
import { MonthEnd } from "./screens/MonthEnd";
import { OfficeDesk } from "./screens/OfficeDesk";
import { People } from "./screens/People";
import { Reference } from "./screens/Reference";
import { Reports } from "./screens/Reports";
import { Settings } from "./screens/Settings";
import { Trips } from "./screens/owner/Trips";
import { Road } from "./screens/driver/Road";
import { Wallet } from "./screens/driver/Wallet";
import type { SectionKey } from "./sections";

/** The screen of every section. A screen takes what it needs from `useSession`. */
export const SECTION_SCREENS: Record<SectionKey, ComponentType> = {
  desk: OfficeDesk,
  home: Home,
  reports: Reports,
  road: Road,
  wallet: Wallet,
  cash: CashSection,
  trips: Trips,
  fuel: FuelSection,
  people: People,
  reference: Reference,
  closing: MonthEnd,
  launch: Launch,
  settings: Settings,
};
