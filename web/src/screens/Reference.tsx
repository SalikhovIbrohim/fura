import { useEffect, useRef, useState, type ComponentType } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { Categories } from "./reference/Categories";
import { Cities, Clients, Drivers, IncomeTypes, Suppliers, Trucks } from "./reference/Lists";
import { Points } from "./reference/Points";
import { Rates } from "./reference/Rates";

/** The lists of the section, in the order of the tabs. */
const LISTS = [
  { key: "trucks", label: "reference.tab.trucks", Screen: Trucks },
  { key: "drivers", label: "reference.tab.drivers", Screen: Drivers },
  { key: "clients", label: "reference.tab.clients", Screen: Clients },
  { key: "suppliers", label: "reference.tab.suppliers", Screen: Suppliers },
  { key: "cities", label: "reference.tab.cities", Screen: Cities },
  { key: "points", label: "reference.tab.points", Screen: Points },
  { key: "categories", label: "reference.tab.categories", Screen: Categories },
  { key: "incomeTypes", label: "reference.tab.incomeTypes", Screen: IncomeTypes },
  { key: "rates", label: "reference.tab.rates", Screen: Rates },
] as const satisfies ReadonlyArray<{ key: string; label: TextKey; Screen: ComponentType }>;

type ListKey = (typeof LISTS)[number]["key"];

/**
 * The admin's reference lists: everything people later pick from in the forms (there is no free text there), and
 * the exchange rates everything is valued by. Nine lists behind one row of tabs. The row is wider than a phone, so
 * it scrolls sideways inside its own capsule, and the page around it does not; the chosen tab is brought to the
 * middle, which also shows there is more to the side.
 */
export function Reference() {
  const t = useT();
  const [open, setOpen] = useState<ListKey>("trucks");
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const row = bar.current;
    const tab = row?.querySelector<HTMLElement>('[data-state="active"]');
    if (!row || !tab) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollTo({ left: tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2, behavior: calm ? "auto" : "smooth" });
  }, [open]);

  return (
    // One column that may shrink: the row of tabs scrolls inside it instead of widening the page.
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.reference")}>
      <Tabs value={open} onValueChange={(next) => setOpen(next as ListKey)}>
        <TabsList
          ref={bar}
          aria-label={t("reference.lists")}
          className="relative justify-start overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {LISTS.map((list) => (
            <TabsTrigger key={list.key} value={list.key} className="flex-none">
              {t(list.label)}
            </TabsTrigger>
          ))}
        </TabsList>
        {/* Only the chosen list is on the page: it is read from the server when it is opened. */}
        {LISTS.map(({ key, Screen }) => (
          <TabsContent key={key} value={key}>
            <Screen />
          </TabsContent>
        ))}
      </Tabs>
    </section>
  );
}
