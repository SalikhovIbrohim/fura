import { useCallback, useEffect, useState } from "react";
import {
  clientsApi,
  createExportLink,
  errorTextKey,
  fetchCurrencies,
  fetchDebtsReport,
  fetchDriverSalaries,
  fetchExpensesReport,
  fetchOverview,
  fetchSupplierDebts,
  fetchTrucksReport,
  type CallTodo,
  type Currency,
  type ExpensesReport,
  type Paper,
  type ReportName,
  type ReportPeriod,
  type SupplierDebt,
  type Todo,
} from "@/api";
import { magnitude } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { exponentIn, shortMoney, wholeDollars } from "@/driver";
import type { TextKey, Translate } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { addUp, monthName } from "@/overview";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { absoluteUrl, downloadWay, exportRequest, keepReportsView, PERIOD_PRESETS, periodOfView, periodProblem, presetPeriod, REPORT_TABS, reportsViewOf, signOf, withCustom, withPreset, type PeriodPreset, type ReportsView, type ReportTab } from "@/reports";
import { useSession } from "@/session";
import { inTelegram, telegramDownloadFile, telegramFileAbilities, telegramOpenLink } from "@/telegram";
import { isLoaded, useFresh } from "./Cash";
import { ClientPage } from "./Debts";
import { Window } from "./driver/parts";
import { OwnerHome, WealthSheet, type MoneyPlace } from "./owner/Home";
import { column, FewRows, FoldedRows, Hero, Row, Rows, SectionTitle, SwipeTabs } from "./owner/parts";
import { CallSheet, PaperForm, RepairsPage, TruckPage } from "./owner/Truck";
import { LoadState, useLoaded } from "./reference/parts";
import { SupplierSheet } from "./Requests";

/**
 * The reports of the owner and the admin (docs/spec.md, section 27), where both start: the first screen, the profit by
 * truck, who owes whom, what was spent. Nothing is counted here: every figure is the server's, from the journal.
 *
 * The trucks and the expenses are of a period, one for both; its name on the screen opens the sheet where another is
 * picked and the files for Excel are asked for. The tab, the period and the page of a truck are remembered while the
 * page lives (@/reports): the person who went to a trip from the page of a truck comes back to that page.
 */

/** What is open over the tabs: a page in their place. The page of a truck is kept in the view. */
type Page = null | { kind: "client"; id: number } | { kind: "repairs" };
type Sheet = null | { kind: "wealth" } | { kind: "period" } | { kind: "call"; call: CallTodo } | { kind: "paper"; truck: { id: number; plate: string }; paper: Paper; until: string } | { kind: "supplier"; debt: SupplierDebt };

export function Reports() {
  const t = useT();
  const { me, target, clearTarget, openTarget } = useSession();
  const owner = `${me.company.id}:${me.user.id}`;
  // A link or a row of another section opens the page it names; the way back leads to the tabs, as from any other page.
  const [view, setView] = useState<ReportsView>(() => {
    const kept = reportsViewOf(owner);
    return target?.kind === "truck" ? { ...kept, truckId: target.id } : target?.kind === "client" ? { ...kept, tab: "debts", truckId: null } : kept;
  });
  const [page, setPage] = useState<Page>(() => (target?.kind === "client" ? { kind: "client", id: target.id } : null));
  const [sheet, setSheet] = useState<Sheet>(null);
  useEffect(() => {
    if (target?.kind === "truck" || target?.kind === "client") clearTarget();
  }, [target, clearTarget]);
  useEffect(() => keepReportsView(owner, view), [owner, view]);
  const overview = useFresh(fetchOverview);
  const [currencies] = useLoaded(fetchCurrencies);
  const known = Array.isArray(currencies) ? currencies : [];
  // The debts are read anew once an intermediary has been paid.
  const [version, setVersion] = useState(0);
  const { tab, preset } = view;
  const today = isLoaded(overview.value) ? overview.value.today : null;
  const period = today === null ? null : periodOfView(view, today);

  const top = () => window.scrollTo(0, 0);
  const setTab = (next: string) => {
    setView((was) => ({ ...was, tab: next as ReportTab }));
    top();
  };
  const openTruck = (truckId: number | null) => {
    setView((was) => ({ ...was, truckId }));
    top();
  };
  const openPage = (next: Page) => {
    setPage(next);
    top();
  };
  /** Back to the tabs: what was changed on the page is seen on them. */
  const back = useCallback(() => {
    setPage(null);
    setView((was) => ({ ...was, truckId: null }));
    overview.refresh();
    window.scrollTo(0, 0);
  }, [overview.refresh]);
  // From the page of a truck opened on the page of the repairs, back to the repairs.
  const fromTruck = useCallback(() => {
    setView((was) => ({ ...was, truckId: null }));
    overview.refresh();
    window.scrollTo(0, 0);
  }, [overview.refresh]);

  const onTodo = (item: Todo) => {
    switch (item.kind) {
      case "confirm":
      case "denied":
        return openTarget({ kind: "requests" });
      case "confirmTrip":
        return openTarget({ kind: "trip", id: item.tripId });
      case "buildTrip":
        return openTarget(item.tripId === null ? { kind: "build", id: item.truckId } : { kind: "trip", id: item.tripId });
      case "call":
        return setSheet({ kind: "call", call: item });
      case "paper":
        return setSheet({ kind: "paper", truck: { id: item.truckId, plate: item.plate }, paper: item.paper, until: item.until });
      case "coupons":
        return openTarget({ kind: "fuel" });
      case "tank":
        return openTarget({ kind: "tank" });
    }
  };
  const onPlace = (place: MoneyPlace) => (place === "clients" ? setTab("debts") : openTarget({ kind: place === "cash" ? "desks" : "drivers" }));
  const closeSheet = () => {
    setSheet(null);
    overview.refresh();
  };

  if (view.truckId !== null) return <TruckPage id={view.truckId} onBack={fromTruck} />;
  if (page?.kind === "client") return <ClientPage id={page.id} onBack={back} />;
  if (page?.kind === "repairs" && today !== null) return <RepairsPage period={presetPeriod("month", today)} onTruck={openTruck} onBack={back} />;

  const pickPeriod = () => setSheet({ kind: "period" });
  return (
    <div className={column} data-reports>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label={t("reports.tabs")}>
          {REPORT_TABS.map((name) => (
            <TabsTrigger key={name} value={name} data-report-tab={name} className="min-w-0 flex-auto px-1.5 text-[14.5px]">
              {t(`reports.tab.${name}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <SwipeTabs tabs={REPORT_TABS} active={tab} onChange={setTab}>
          <TabsContent value={tab} className="grid grid-cols-[minmax(0,1fr)] gap-3" data-report={tab}>
            <LoadState value={overview.value} onRetry={overview.reload} />
            {isLoaded(overview.value) && tab === "summary" && <OwnerHome overview={overview.value} onTruck={openTruck} onTodo={onTodo} onPlace={onPlace} onWealth={() => setSheet({ kind: "wealth" })} onRepairs={() => openPage({ kind: "repairs" })} />}
            {period !== null && tab === "trucks" && <TrucksTab period={period} preset={preset} onPeriod={pickPeriod} onTruck={openTruck} />}
            {period !== null && tab === "expenses" && <ExpensesTab period={period} preset={preset} onPeriod={pickPeriod} currencies={known} />}
            {tab === "debts" && <DebtsTab key={version} currencies={known} onClient={(id) => openPage({ kind: "client", id })} onSupplier={(debt) => setSheet({ kind: "supplier", debt })} onDriver={(id) => openTarget({ kind: "driver", id })} />}
          </TabsContent>
        </SwipeTabs>
      </Tabs>

      <Window open={sheet !== null} page={sheet?.kind === "paper"} onClose={() => setSheet(null)}>
        {sheet?.kind === "wealth" && isLoaded(overview.value) && <WealthSheet money={overview.value.money} />}
        {sheet?.kind === "call" && today !== null && <CallSheet call={sheet.call} today={today} onDone={closeSheet} />}
        {sheet?.kind === "paper" && today !== null && known.length > 0 && <PaperForm truck={sheet.truck} paper={sheet.paper} until={sheet.until} today={today} currencies={known} onDone={closeSheet} onClose={() => setSheet(null)} />}
        {sheet?.kind === "supplier" && (
          <SupplierSheet
            debt={sheet.debt}
            currencies={known}
            onDone={() => {
              closeSheet();
              setVersion((now) => now + 1);
            }}
          />
        )}
        {sheet?.kind === "period" && period !== null && (
          <>
            <DialogTitle className="text-[21px]">{t("reports.period")}</DialogTitle>
            <DialogDescription className="sr-only">{t("reports.period")}</DialogDescription>
            <PeriodPicker preset={preset} period={period} onPreset={(next) => setView((was) => withPreset(was, next, period))} onCustom={(next) => setView((was) => withCustom(was, next))} />
            {tab === "trucks" ? (
              <>
                <ExcelButton report="trucks" label="period.trucks" period={period} />
                <ExcelButton report="trips" label="period.trips" period={period} />
              </>
            ) : (
              <ExcelButton report="expenses" label="period.expenses" period={period} />
            )}
          </>
        )}
      </Window>
    </div>
  );
}

/** A period in a word or two: a month by its name, a year by its number, anything else by its days. */
function periodText(preset: PeriodPreset, period: ReportPeriod, t: Translate): string {
  if (preset === "month" || preset === "lastMonth") return t(monthName(period.from));
  return preset === "year" ? period.from.slice(0, 4) : t("reports.period.span", { from: dayText(period.from), to: dayText(period.to) });
}

/** The name of the period, which opens the sheet where another is picked. */
const PeriodButton = ({ label, text, onClick }: { label: string; text: string; onClick: () => void }) => (
  <button type="button" className="flex w-fit cursor-pointer items-center gap-1 rounded-md text-left" aria-label={label} onClick={onClick} data-action="period">
    {text}
    <Icon name="chevronDown" size={15} stroke={2.2} />
  </button>
);

const nothing = (text: string) => <p className="px-1 text-[15px] text-muted-foreground">{text}</p>;
/** Half a dollar and more is a figure; less is dust of the rates. */
const seen = (minor: string) => Math.abs(Number(minor)) >= 50;
const byUsd = (a: { usdMinor: string }, b: { usdMinor: string }) => Number(b.usdMinor) - Number(a.usdMinor);

type OfPeriod = { period: ReportPeriod; preset: PeriodPreset; onPeriod: () => void };

/** The profit by truck: the bars are of one scale, a loss is red. A press opens the page of the truck. */
function TrucksTab({ period, preset, onPeriod, onTruck }: OfPeriod & { onTruck: (id: number) => void }) {
  const t = useT();
  const fetcher = useCallback(() => fetchTrucksReport({ from: period.from, to: period.to }), [period.from, period.to]);
  const { value, reload } = useFresh(fetcher);
  const report = isLoaded(value) ? value : null;
  const span = periodText(preset, period, t);
  const rows = [...(report?.trucks ?? [])].filter((row) => row.truck.isActive || seen(row.profitUsdMinor)).sort((a, b) => Number(b.profitUsdMinor) - Number(a.profitUsdMinor));
  const longest = Math.max(1, ...rows.map((row) => Math.abs(Number(row.profitUsdMinor))));
  return (
    <>
      <SectionTitle>
        <PeriodButton label={t("period.pick", { period: span })} text={`${t("trucks.profit")}, ${span}`} onClick={onPeriod} />
      </SectionTitle>
      <LoadState value={value} onRetry={reload} />
      {report !== null && rows.length === 0 && nothing(t("reports.trucks.empty"))}
      {rows.length > 0 && (
        <Rows label={t("trucks.profit")}>
          {rows.map(({ truck, profitUsdMinor }) => (
            <Row key={truck.id} data-truck={truck.id} title={truck.plate} end={wholeDollars(profitUsdMinor)} bar={{ part: Math.abs(Number(profitUsdMinor)) / longest, bad: signOf(profitUsdMinor) < 0 }} onClick={() => onTruck(truck.id)} />
          ))}
        </Rows>
      )}
    </>
  );
}

type CategoryGroup = ExpensesReport["categories"][number];

function ExpensesTab({ period, preset, onPeriod, currencies }: OfPeriod & { currencies: readonly Currency[] }) {
  const t = useT();
  const lang = useLang();
  const fetcher = useCallback(() => fetchExpensesReport({ from: period.from, to: period.to }), [period.from, period.to]);
  const { value, reload } = useFresh(fetcher);
  const [open, setOpen] = useState<CategoryGroup | null>(null);
  const report = isLoaded(value) ? value : null;
  const span = periodText(preset, period, t);
  const rows = [...(report?.categories ?? [])].sort(byUsd);
  const longest = Math.max(1, ...rows.map((row) => Math.abs(Number(row.usdMinor))));
  const paid = (sums: { amounts: CategoryGroup["amounts"] }) => sums.amounts.map((amount) => shortMoney(amount.amountMinor, exponentIn(currencies, amount.currency), amount.currency, lang)).join(" + ");
  return (
    <>
      {report === null && (
        <SectionTitle>
          <PeriodButton label={t("period.pick", { period: span })} text={span} onClick={onPeriod} />
        </SectionTitle>
      )}
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          <Hero label={<PeriodButton label={t("period.pick", { period: span })} text={t("expenses.hero", { period: span })} onClick={onPeriod} />} value={wholeDollars(report.totals.usdMinor)} />
          {rows.length === 0 ? (
            nothing(t("reports.expenses.empty"))
          ) : (
            <FewRows
              label={t("reports.tab.expenses")}
              rows={rows.map((group) => (
                <Row
                  key={group.category.id}
                  data-category={group.category.id}
                  title={localName(group.category, lang)}
                  end={wholeDollars(group.usdMinor)}
                  bar={{ part: Math.max(0, Number(group.usdMinor)) / longest }}
                  onClick={() => setOpen(group)}
                />
              ))}
            />
          )}
        </>
      )}
      {/* What a category is made of, and in what money it was paid. */}
      <Window open={open !== null} onClose={() => setOpen(null)}>
        {open !== null && (
          <>
            <DialogTitle className="text-[21px]">{localName(open.category, lang)}</DialogTitle>
            <DialogDescription className="text-[17px] font-semibold text-foreground tabular-nums">{wholeDollars(open.usdMinor)}</DialogDescription>
            <Rows>
              {open.subcategories.length === 0 ? (
                <Row title={paid(open)} />
              ) : (
                open.subcategories.map((sub) => <Row key={sub.category?.id ?? "none"} title={sub.category === null ? t("expenses.other") : localName(sub.category, lang)} text={paid(sub)} end={wholeDollars(sub.usdMinor)} />)
              )}
            </Rows>
          </>
        )}
      </Window>
    </>
  );
}

/** Who owes whom: the clients to us, and we to the intermediaries and to the drivers their salary. */
function DebtsTab({ currencies, onClient, onSupplier, onDriver }: { currencies: readonly Currency[]; onClient: (id: number) => void; onSupplier: (debt: SupplierDebt) => void; onDriver: (id: number) => void }) {
  const t = useT();
  const lang = useLang();
  const { value, reload } = useFresh(fetchDebtsReport);
  const [clients] = useLoaded(clientsApi.fetch);
  const suppliers = useFresh(fetchSupplierDebts);
  const [salaries] = useLoaded(fetchDriverSalaries);
  const report = isLoaded(value) ? value : null;
  const all = [...(report?.clients ?? [])].sort(byUsd);
  const owe = all.filter((row) => seen(row.usdMinor) && signOf(row.usdMinor) > 0);
  const ahead = all.filter((row) => seen(row.usdMinor) && signOf(row.usdMinor) < 0).reverse();
  const free = (Array.isArray(clients) ? clients : []).filter((client) => client.isActive && ![...owe, ...ahead].some((row) => row.client.id === client.id));
  const debts = Array.isArray(suppliers.value) ? suppliers.value : [];
  const due = salaries !== null && typeof salaries === "object" ? salaries.drivers.filter((row) => seen(row.salary.payableUsdMinor) && signOf(row.salary.payableUsdMinor) > 0) : [];
  return (
    <>
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          <Hero label={t("owe.clients")} value={wholeDollars(addUp(owe.map((row) => row.usdMinor)))} />
          {owe.length > 0 && (
            <FewRows
              label={t("owe.clients")}
              rows={owe.map((row) => (
                <Row
                  key={row.client.id}
                  data-client={row.client.id}
                  title={row.client.name}
                  text={row.rows.some((item) => item.overdue) ? <span className="text-warning">{t("debts.badge.overdue").toLowerCase()}</span> : undefined}
                  end={wholeDollars(row.usdMinor)}
                  onClick={() => onClient(row.client.id)}
                />
              ))}
            />
          )}
          <FoldedRows folded={t("owe.free", { count: free.length })} title={t("owe.freeTitle")} rows={free.map((client) => <Row key={client.id} data-client={client.id} title={client.name} onClick={() => onClient(client.id)} />)} />
          {ahead.length > 0 && (
            <>
              <SectionTitle>{t("owe.ahead")}</SectionTitle>
              <FewRows label={t("owe.ahead")} rows={ahead.map((row) => <Row key={row.client.id} data-client={row.client.id} title={row.client.name} end={wholeDollars(magnitude(row.usdMinor))} onClick={() => onClient(row.client.id)} />)} />
            </>
          )}
          {debts.length + due.length > 0 && (
            <>
              <SectionTitle>{t("owe.we")}</SectionTitle>
              <FewRows
                label={t("owe.we")}
                rows={[
                  ...debts.map((debt) => (
                    <Row
                      key={`s${debt.supplier.id}`}
                      data-supplier={debt.supplier.id}
                      title={debt.supplier.name}
                      end={debt.totals.map((total) => shortMoney(total.amountMinor, exponentIn(currencies, total.currency), total.currency, lang)).join(" + ")}
                      onClick={() => onSupplier(debt)}
                    />
                  )),
                  ...due.map((row) => <Row key={`d${row.driver.id}`} data-driver={row.driver.id} title={row.driver.name} aside={t("owe.salary")} end={wholeDollars(row.salary.payableUsdMinor)} onClick={() => onDriver(row.driver.id)} />),
                ]}
              />
            </>
          )}
          <ExcelButton report="debts" label="period.debts" />
        </>
      )}
    </>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The period and the files

/**
 * The file of a report. The app asks the server for a link that needs no session (good for ten minutes), then hands
 * it to whatever saves files on this device: Telegram's downloader, the phone's browser, or this browser itself
 * (see `downloadWay`).
 */
function ExcelButton({ report, label, period = null }: { report: ReportName; label: TextKey; period?: ReportPeriod | null }) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);

  async function download() {
    if (busy) return;
    setBusy(true);
    try {
      const link = await createExportLink(exportRequest(report, lang, period));
      const url = absoluteUrl(link.url, window.location.origin);
      const way = downloadWay({ inTelegram: inTelegram(), ...telegramFileAbilities() });
      if (way === "telegramDownload" && telegramDownloadFile(url, link.fileName)) toast(t("reports.excel.telegram"));
      else if (way !== "browser" && telegramOpenLink(url)) toast(t("reports.excel.browser"));
      else {
        // The server names the file and says it is one to save: the page stays where it is.
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = link.fileName;
        anchor.rel = "noopener";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        toast(t("reports.excel.started"));
      }
    } catch (error) {
      if (lost(error)) return;
      const reread = refused(error);
      if (reread) await reread;
      toast(t(errorTextKey(error)), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button type="button" variant="outline" disabled={busy} data-excel={report} onClick={() => void download()}>
      <Icon name="download" size={18} />
      {busy ? t("reports.excel.preparing") : t(label)}
    </Button>
  );
}

const PRESET_LABEL: Record<PeriodPreset, TextKey> = {
  month: "reports.period.month",
  lastMonth: "reports.period.lastMonth",
  quarter: "reports.period.quarter",
  year: "reports.period.year",
  custom: "reports.period.custom",
};

/**
 * The period: one of the ready spans, or two days picked by hand. The days of the span are always said under the
 * list. Two days that do not make a period (the first after the last, more than five years) are said so and change
 * nothing: the report stays of the last good period, and the days of that period are said under the refusal, since
 * the two fields no longer show them.
 */
function PeriodPicker({ preset, period, onPreset, onCustom }: { preset: PeriodPreset; period: ReportPeriod; onPreset: (preset: PeriodPreset) => void; onCustom: (period: ReportPeriod) => void }) {
  const t = useT();
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState(period.to);
  useEffect(() => {
    if (preset !== "custom") {
      setFrom(period.from);
      setTo(period.to);
    }
  }, [preset, period.from, period.to]);
  const problem = preset === "custom" ? periodProblem(from, to) : null;
  const pick = (nextFrom: string, nextTo: string) => {
    setFrom(nextFrom);
    setTo(nextTo);
    if (periodProblem(nextFrom, nextTo) === null) onCustom({ from: nextFrom, to: nextTo });
  };
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2" role="group" aria-label={t("reports.period")} data-period={`${period.from}:${period.to}`}>
      <Select name="period" aria-label={t("reports.period")} value={preset} onChange={(next) => onPreset(next as PeriodPreset)} options={PERIOD_PRESETS.map((value) => ({ value, label: t(PRESET_LABEL[value]) }))} />
      {preset === "custom" ? (
        <div className="grid grid-cols-2 gap-2">
          <Label className="grid min-w-0 gap-1 text-[13px] text-muted-foreground">
            {t("reports.period.from")}
            <Input type="date" name="from" required value={from} max={to || undefined} className="px-2.5" onChange={(event) => pick(event.target.value, to)} />
          </Label>
          <Label className="grid min-w-0 gap-1 text-[13px] text-muted-foreground">
            {t("reports.period.to")}
            <Input type="date" name="to" required value={to} min={from || undefined} className="px-2.5" onChange={(event) => pick(from, event.target.value)} />
          </Label>
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">{t("reports.period.span", { from: dayText(period.from), to: dayText(period.to) })}</p>
      )}
      {problem !== null && (
        <>
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(problem)}
          </p>
          <p className="text-[13px] text-muted-foreground">{t("reports.period.shown", { from: dayText(period.from), to: dayText(period.to) })}</p>
        </>
      )}
    </div>
  );
}
