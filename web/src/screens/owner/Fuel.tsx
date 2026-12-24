import { useCallback, useState } from "react";
import { fetchCash, fetchCurrencies, fetchDieselReport } from "@/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { wholeDollars } from "@/driver";
import { formatLiters } from "@/expenses";
import { useT } from "@/i18n-context";
import { monthName } from "@/overview";
import { presetPeriod } from "@/reports";
import { isLoaded, useFresh } from "../Cash";
import { CouponRequests } from "../Coupons";
import { DieselForm } from "../Diesel";
import { Window } from "../driver/parts";
import { LoadState, useLoaded } from "../reference/parts";
import { column, Dock, FewRows, Hero, Row, SwipeTabs } from "./parts";

const TABS = ["coupons", "sale"] as const;
type Tab = (typeof TABS)[number];

/** The section of the diesel (docs/spec.md, sections 23 and 27): the coupons in stock, and what was drained in Tashkent and sold. */
export function FuelSection() {
  const t = useT();
  const [tab, setTab] = useState<Tab>("coupons");
  return (
    <div className={column}>
      <Tabs value={tab} onValueChange={(next) => setTab(next as Tab)}>
        <TabsList aria-label={t("fuel.tabs")}>
          {TABS.map((name) => (
            <TabsTrigger key={name} value={name}>
              {t(`fuel.tab.${name}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <SwipeTabs tabs={TABS} active={tab} onChange={setTab}>
          <TabsContent value={tab} className="grid grid-cols-[minmax(0,1fr)] gap-3">
            {tab === "coupons" ? <CouponRequests part="stock" /> : <Sales />}
          </TabsContent>
        </SwipeTabs>
      </Tabs>
    </div>
  );
}

function Sales() {
  const t = useT();
  const desk = useFresh(fetchCash);
  const today = isLoaded(desk.value) ? desk.value.today : null;
  return (
    <>
      <LoadState value={desk.value} onRetry={desk.reload} />
      {isLoaded(desk.value) && today !== null && <SalesOf key={today} cash={desk.value} today={today} />}
    </>
  );
}

function SalesOf({ cash, today }: { cash: { today: string; closedThrough: string | null }; today: string }) {
  const t = useT();
  const fetcher = useCallback(() => fetchDieselReport(presetPeriod("month", today)), [today]);
  const { value, reload, refresh } = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState(false);
  const report = isLoaded(value) ? value : null;
  return (
    <>
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          <Hero label={t("fuel.sold", { period: t(monthName(today)) })} value={wholeDollars(report.incomeUsdMinor)} />
          {report.trucks.length === 0 ? (
            <p className="px-1 text-[15px] text-muted-foreground">{t("fuel.sale.none")}</p>
          ) : (
            <FewRows label={t("fuel.tab.sale")} rows={report.trucks.map((row) => <Row key={row.truck.id} title={row.truck.plate} aside={t("truck.liters", { value: formatLiters(row.litersMilli) })} end={wholeDollars(row.incomeUsdMinor)} />)} />
          )}
        </>
      )}
      <Dock label={t("fuel.sale.new")} disabled={!Array.isArray(currencies)} onClick={() => setOpen(true)} data-action="diesel" />
      <Window open={open} onClose={() => setOpen(false)}>
        {open && Array.isArray(currencies) && (
          <DieselForm
            cash={cash}
            currencies={currencies}
            onDone={() => {
              setOpen(false);
              toast(t("diesel.saved"));
              refresh();
            }}
          />
        )}
      </Window>
    </>
  );
}
