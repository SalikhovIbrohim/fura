import { useState, type ComponentType, type ReactNode } from "react";
import { fetchAdminOverview, fetchPeriod, type AdminOverview } from "@/api";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { closesOn } from "@/month-end";
import { dayText } from "@/rates";
import { isLoaded, useFresh } from "../Cash";
import { Launch } from "../Launch";
import { MirrorsBlock } from "../Mirrors";
import { MonthEnd } from "../MonthEnd";
import { Pill } from "../driver/parts";
import { column, Row, Rows } from "../owner/parts";
import { People } from "../People";
import { Categories } from "../reference/Categories";
import { Cities, Clients, IncomeTypes, Suppliers, Trucks } from "../reference/Lists";
import { Points } from "../reference/Points";
import { Rates } from "../reference/Rates";
import { AdminHead, AdminPageProvider, Quiet } from "./parts";

function Mirrors() {
  return (
    <div className={column}>
      <AdminHead />
      <MirrorsBlock />
    </div>
  );
}

const PAGES = {
  people: { title: "section.people", Screen: People },
  trucks: { title: "reference.tab.trucks", Screen: Trucks },
  points: { title: "reference.tab.points", Screen: Points },
  clients: { title: "reference.tab.clients", Screen: Clients },
  suppliers: { title: "reference.tab.suppliers", Screen: Suppliers },
  categories: { title: "reference.tab.categories", Screen: Categories },
  closing: { title: "adm.closing", Screen: MonthEnd },
  launch: { title: "adm.launch", Screen: Launch },
  rates: { title: "reference.tab.rates", Screen: Rates },
  cities: { title: "reference.tab.cities", Screen: Cities },
  incomeTypes: { title: "reference.tab.incomeTypes", Screen: IncomeTypes },
  mirrors: { title: "adm.mirrors", Screen: Mirrors },
} as const satisfies Record<string, { title: TextKey; Screen: ComponentType }>;
export type AdminPageKey = keyof typeof PAGES;

/** A page of the admin, with the way back to the list it was opened from. */
export function AdminPage({ page, onBack }: { page: AdminPageKey; onBack: () => void }) {
  const t = useT();
  const { title, Screen } = PAGES[page];
  return (
    <AdminPageProvider value={{ title: t(title), onBack }}>
      <section className={column} aria-label={t(title)} data-page={page}>
        <Screen />
      </section>
    </AdminPageProvider>
  );
}

/** What stands behind the pages of the admin: a line for each, with how many it holds or its day. */
export function AdminMenu({ onOpen }: { onOpen: (page: AdminPageKey) => void }) {
  const t = useT();
  const overview = useFresh(fetchAdminOverview);
  const period = useFresh(fetchPeriod);
  const known: AdminOverview | null = isLoaded(overview.value) ? overview.value : null;
  const row = (page: AdminPageKey, end?: ReactNode, aside?: ReactNode) => <Row key={page} data-open={page} title={t(PAGES[page].title)} aside={aside} end={end === undefined ? undefined : <Quiet>{end}</Quiet>} onClick={() => onOpen(page)} />;
  const closing = isLoaded(period.value) ? closesOn(period.value) : null;
  return (
    <>
      <Rows>
        {row("people", known?.lists.people, known !== null && known.lists.withoutLogin > 0 ? <Pill>{t("adm.withoutLogin", { count: known.lists.withoutLogin })}</Pill> : undefined)}
        {row("trucks", known?.lists.trucks)}
        {row("points", known?.lists.points)}
      </Rows>
      <Rows>
        {row("clients", known?.lists.clients)}
        {row("suppliers", known?.lists.suppliers)}
        {row("categories", known?.lists.categories)}
      </Rows>
      <Rows>
        {row("closing", closing === null ? undefined : dayText(closing).slice(0, 5))}
        {row("launch", known === null ? undefined : known.startedOn === null ? t("adm.none") : dayText(known.startedOn))}
      </Rows>
      <Rows>{(["rates", "cities", "incomeTypes", "mirrors"] as const).map((page) => row(page))}</Rows>
    </>
  );
}

/** The section of the menu of a computer that holds the lists: the same lines, the pages open in its place. */
export function AdminSection() {
  const [page, setPage] = useState<AdminPageKey | null>(null);
  return page === null ? (
    <div className={column}>
      <AdminMenu onOpen={setPage} />
    </div>
  ) : (
    <AdminPage page={page} onBack={() => setPage(null)} />
  );
}
