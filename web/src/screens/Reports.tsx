import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  createExportLink,
  driversApi,
  errorTextKey,
  fetchCurrencies,
  fetchDebtsReport,
  fetchExpensesReport,
  fetchSummaryReport,
  fetchTripRows,
  fetchTripsReport,
  fetchDieselReport,
  fetchTrucksReport,
  trucksApi,
  type Currency,
  type ExpenseSums,
  type ExpensesFilter,
  type PeriodProfit,
  type ReportDebtRow,
  type ReportMoney,
  type ReportName,
  type ReportPeriod,
  type ReportTrip,
  type SummaryReport,
  type TripRow,
  type TruckFigures,
} from "@/api";
import { formatAmount, magnitude } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { formatLiters } from "@/expenses";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { absoluteUrl, downloadWay, exportRequest, keepReportsView, negated, PERIOD_PRESETS, periodOfView, periodProblem, reportsViewOf, signOf, singleCurrency, tripRowKey, withCustom, withExpensesOf, withPreset, type PeriodPreset, type ReportsView } from "@/reports";
import { useSession } from "@/session";
import { inTelegram, telegramDownloadFile, telegramFileAbilities, telegramOpenLink } from "@/telegram";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { listClass, LoadState, useLoaded } from "./reference/parts";

/**
 * The reports of the owner and the admin: the summary (where the money is, what the month made), the profit of the
 * trucks, the trips, the expenses by category, the debts of the clients. Each is read from the server when its tab
 * is opened, and each has its file for Excel. Nothing is counted here: every figure is the server's, from the journal.
 *
 * The period is one for the three reports that have one: a person who looks at the trucks of last month and then
 * opens the trips sees the trips of last month. It is counted from the server's "today", which the summary brings.
 *
 * The tab, the period, the filter of the expenses and the trip whose lines are open are remembered while the page
 * lives (@/reports): a row here opens the page of a trip, a driver or a client in another section, and the person
 * who comes back finds the report he left.
 */
export function Reports() {
  const { me } = useSession();
  const owner = `${me.company.id}:${me.user.id}`;
  const [view, setView] = useState<ReportsView>(() => reportsViewOf(owner));
  useEffect(() => keepReportsView(owner, view), [owner, view]);
  const { tab, preset, filter } = view;
  const setTab = useCallback((next: ReportName) => setView((was) => ({ ...was, tab: next })), []);
  const setFilter = useCallback((next: ExpensesFilter) => setView((was) => ({ ...was, filter: next })), []);
  const setOpenedTrip = useCallback((next: number | null) => setView((was) => ({ ...was, openedTrip: next })), []);
  const summary = useFresh(fetchSummaryReport);
  const [currencies] = useLoaded(fetchCurrencies);
  const known = Array.isArray(currencies) ? currencies : [];
  const today = isLoaded(summary.value) ? summary.value.today : null;
  const period = today === null ? null : periodOfView(view, today);
  const picker = period !== null && (
    <PeriodPicker preset={preset} period={period} onPreset={(next) => setView((was) => withPreset(was, next, period))} onCustom={(next) => setView((was) => withCustom(was, next))} />
  );
  const openExpensesOf = useCallback((truckId: number) => {
    setView((was) => withExpensesOf(was, truckId));
    window.scrollTo(0, 0);
  }, []);

  return (
    // One column that may shrink: nothing inside widens the page.
    <div className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" data-reports>
      <Tabs value={tab} onValueChange={(next) => setTab(next as ReportName)}>
        <ReportTabs active={tab} />
        <TabsContent value="summary">
          <Screen report="summary">
            <LoadState value={summary.value} onRetry={summary.reload} />
            {isLoaded(summary.value) && <Summary report={summary.value} currencies={known} />}
          </Screen>
        </TabsContent>
        {(["trucks", "trips", "expenses"] as const).map((name) => (
          <TabsContent key={name} value={name}>
            <Screen report={name}>
              {period === null ? (
                <LoadState value={summary.value} onRetry={summary.reload} />
              ) : (
                <>
                  {picker}
                  {name === "trucks" && <Trucks period={period} onExpenses={openExpensesOf} />}
                  {name === "trips" && <Trips period={period} currencies={known} opened={view.openedTrip} onOpened={setOpenedTrip} />}
                  {name === "expenses" && <Expenses period={period} filter={filter} onFilter={setFilter} currencies={known} />}
                </>
              )}
            </Screen>
          </TabsContent>
        ))}
        <TabsContent value="debts">
          <Screen report="debts">
            <Debts currencies={known} />
          </Screen>
        </TabsContent>
      </Tabs>
    </div>
  );
}

const TAB_LABEL: Record<ReportName, TextKey> = {
  summary: "reports.tab.summary",
  trucks: "reports.tab.trucks",
  trips: "reports.tab.trips",
  expenses: "reports.tab.expenses",
  debts: "reports.tab.debts",
};

/**
 * The five tabs. Five words do not fit across a phone 360 wide (least of all in Uzbek), so the row scrolls sideways
 * inside itself, never the page, and the chosen tab is brought into sight.
 */
function ReportTabs({ active }: { active: ReportName }) {
  const t = useT();
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const chosen = row.current?.querySelector<HTMLElement>(`[data-report-tab="${active}"]`);
    const list = row.current;
    if (!chosen || !list) return;
    // By hand, and of the row alone: scrollIntoView would move the page as well.
    const [left, right] = [chosen.offsetLeft - 8, chosen.offsetLeft + chosen.offsetWidth + 8];
    if (left < list.scrollLeft) list.scrollLeft = left;
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
  }, [active]);
  return (
    <TabsList ref={row} aria-label={t("reports.tabs")} className="relative justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {(Object.keys(TAB_LABEL) as ReportName[]).map((name) => (
        <TabsTrigger key={name} value={name} data-report-tab={name} className="min-w-fit flex-auto px-3.5">
          {t(TAB_LABEL[name])}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

function Screen({ report, children }: { report: ReportName; children: ReactNode }) {
  const t = useT();
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t(TAB_LABEL[report])} data-report={report}>
      {children}
    </section>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The parts every report is made of

const cardClass = "glass-card grid grid-cols-[minmax(0,1fr)] gap-2.5 rounded-[26px] px-4 py-4";

/** A figure in dollars: a real minus before a figure below zero, which is also red where `tone` asks. */
function Usd({ minor, tone = false, className }: { minor: string; tone?: boolean; className?: string }) {
  const t = useT();
  return <span className={cn("whitespace-nowrap tabular-nums", tone && signOf(minor) < 0 && "text-destructive", className)}>{t("cash.usd", { amount: formatAmount(minor, 2) })}</span>;
}

/** An amount in its currency, signed: "−1 200 000.00 UZS". */
const money = (amount: ReportMoney, currencies: readonly Currency[]): string => `${formatAmount(amount.amountMinor, exponentOf(currencies, amount.currency))}\u{A0}${amount.currency}`;

/** A list of a name on the left and a figure on the right; the name wraps, the figure never does. */
function Figures({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn("grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1.5 text-[15px]", className)}>{children}</dl>;
}

function Figure({ label, children, strong = false, name }: { label: ReactNode; children: ReactNode; strong?: boolean; name?: string }) {
  return (
    <div className="contents" data-figure={name}>
      <dt className={cn("[overflow-wrap:anywhere]", strong ? "font-semibold" : "text-muted-foreground")}>{label}</dt>
      <dd className={cn("text-right", strong && "font-bold")}>{children}</dd>
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[13px] text-muted-foreground">{children}</p>;
}

/** The title of a card with its main figure beside it, the figure under the title when both do not fit in a line. */
function CardTitle({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
      <span className="grid min-w-0">
        <h3 className="text-[17px] [overflow-wrap:anywhere]">{title}</h3>
        {sub && <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{sub}</span>}
      </span>
      {children && <span className="ml-auto text-[19px] leading-tight font-bold">{children}</span>}
    </div>
  );
}

/**
 * The file of a report. The app asks the server for a link that needs no session (good for ten minutes), then hands
 * it to whatever saves files on this device: Telegram's downloader, the phone's browser, or this browser itself
 * (see `downloadWay`).
 */
function ExcelButton({ report, period = null, filter, disabled = false }: { report: ReportName; period?: ReportPeriod | null; filter?: ExpensesFilter; disabled?: boolean }) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);

  async function download() {
    if (busy) return;
    setBusy(true);
    try {
      const link = await createExportLink(exportRequest(report, lang, period, filter));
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
    <Button type="button" variant="outline" className="justify-self-start" disabled={disabled || busy} aria-label={t("reports.excel.label")} data-excel={report} onClick={() => void download()}>
      <Icon name="download" size={18} />
      {busy ? t("reports.excel.preparing") : t("reports.excel")}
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
        <Note>{t("reports.period.span", { from: dayText(period.from), to: dayText(period.to) })}</Note>
      )}
      {problem !== null && (
        <>
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(problem)}
          </p>
          <Note>{t("reports.period.shown", { from: dayText(period.from), to: dayText(period.to) })}</Note>
        </>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The summary

/** The profit of a month and what it is made of. A line with nothing in it is left out. */
function ProfitCard({ title, profit }: { title: string; profit: PeriodProfit }) {
  const t = useT();
  const lines = [
    { label: "reports.income", name: "income", minor: profit.incomeUsdMinor },
    { label: "reports.truckExpenses", name: "truckExpenses", minor: negated(profit.truckExpensesUsdMinor) },
    { label: "reports.companyExpenses", name: "companyExpenses", minor: negated(profit.companyExpensesUsdMinor) },
    { label: "reports.tripFx", name: "tripFx", minor: negated(profit.tripFxUsdMinor) },
    { label: "reports.companyFx", name: "companyFx", minor: negated(profit.companyFxUsdMinor) },
  ] as const;
  const shown = lines.filter((line) => signOf(line.minor) !== 0);
  return (
    <div className={cardClass} role="group" aria-label={title} data-profit={profit.from}>
      <CardTitle title={title}>
        <Usd minor={profit.profitUsdMinor} tone />
      </CardTitle>
      {shown.length > 0 && (
        <Figures>
          {shown.map((line) => (
            <Figure key={line.name} label={t(line.label)} name={line.name}>
              <Usd minor={line.minor} />
            </Figure>
          ))}
        </Figures>
      )}
    </div>
  );
}

/** Whether anything happened in the period at all. */
const happened = (profit: PeriodProfit) => [profit.incomeUsdMinor, profit.truckExpensesUsdMinor, profit.companyExpensesUsdMinor, profit.tripFxUsdMinor, profit.companyFxUsdMinor].some((minor) => signOf(minor) !== 0);

/** How many rows of a list the summary shows before "more". */
const SUMMARY_ROWS = 6;

function MoreRows({ hidden, onMore }: { hidden: number; onMore: () => void }) {
  const t = useT();
  if (hidden <= 0) return null;
  return (
    <button type="button" className="mx-1 w-fit cursor-pointer rounded-md py-1 text-[15px] font-semibold text-muted-foreground" onClick={onMore}>
      {t("reports.summary.more", { count: hidden })}
    </button>
  );
}

/** The balances of a holder, one under another: the amount in its currency, and what it is carried at in dollars when it is not dollars. */
function Balances({ balances, currencies }: { balances: readonly ReportMoney[]; currencies: readonly Currency[] }) {
  return (
    <span className="grid gap-0.5 text-[13px] text-muted-foreground">
      {balances.map((balance) => (
        <span key={balance.currency} className="flex flex-wrap justify-between gap-x-3 tabular-nums">
          <span className={cn("[overflow-wrap:anywhere]", signOf(balance.amountMinor) < 0 && "text-destructive")}>{money(balance, currencies)}</span>
          {balance.currency !== "USD" && <Usd minor={balance.usdMinor} className="ml-auto" />}
        </span>
      ))}
    </span>
  );
}

function Summary({ report, currencies }: { report: SummaryReport; currencies: readonly Currency[] }) {
  const t = useT();
  const { openTarget } = useSession();
  const rowClass = "grid w-full cursor-pointer grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3 text-left -outline-offset-2 active:bg-muted";
  const [allDrivers, setAllDrivers] = useState(false);
  const [allDebts, setAllDebts] = useState(false);
  const drivers = allDrivers ? report.drivers.rows : report.drivers.rows.slice(0, SUMMARY_ROWS);
  const debts = allDebts ? report.debts.rows : report.debts.rows.slice(0, SUMMARY_ROWS);
  return (
    <>
      <ProfitCard title={t("reports.summary.profit.month")} profit={report.profit.month} />
      {happened(report.profit.previous) && <ProfitCard title={t("reports.summary.profit.previous")} profit={report.profit.previous} />}

      <div className={cardClass} role="group" aria-label={t("reports.summary.cash")} data-summary="cash">
        <CardTitle title={t("reports.summary.cash")}>
          <Usd minor={report.cash.usdMinor} tone />
        </CardTitle>
        {report.cash.balances.length === 0 ? <Note>{t("reports.summary.cash.empty")}</Note> : <Balances balances={report.cash.balances} currencies={currencies} />}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-2" role="group" aria-label={t("reports.summary.drivers")} data-summary="drivers">
        <div className="px-1">
          <CardTitle title={t("reports.summary.drivers")}>
            <Usd minor={report.drivers.usdMinor} tone />
          </CardTitle>
        </div>
        {report.drivers.rows.length === 0 ? (
          <Note>{t("reports.summary.drivers.empty")}</Note>
        ) : (
          <ul className={listClass}>
            {drivers.map((row) => (
              <li key={row.driver.id} data-driver={row.driver.id}>
                <button type="button" className={rowClass} onClick={() => openTarget({ kind: "driver", id: row.driver.id })}>
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{row.driver.name}</span>
                    <Usd minor={row.usdMinor} tone className="ml-auto font-semibold" />
                  </span>
                  <Balances balances={row.balances} currencies={currencies} />
                  {row.pending.length > 0 && (
                    <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{t("reports.summary.pending", { amount: row.pending.map((amount) => money(amount, currencies)).join(", ") })}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
        <MoreRows hidden={report.drivers.rows.length - drivers.length} onMore={() => setAllDrivers(true)} />
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-2" role="group" aria-label={t("reports.summary.debts")} data-summary="debts">
        <div className="px-1">
          <CardTitle title={t("reports.summary.debts")}>
            <Usd minor={report.debts.usdMinor} tone />
          </CardTitle>
        </div>
        {report.debts.rows.length === 0 ? (
          <Note>{t("reports.summary.debts.empty")}</Note>
        ) : (
          <>
            <ul className={listClass}>
              {debts.map((row) => (
                <li key={row.client.id} data-client={row.client.id}>
                  <button type="button" className={rowClass} onClick={() => openTarget({ kind: "client", id: row.client.id })}>
                    <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{row.client.name}</span>
                      <span className={cn("ml-auto font-semibold", signOf(row.usdMinor) < 0 && "text-success")}>
                        <Usd minor={magnitude(row.usdMinor)} />
                      </span>
                    </span>
                    <span className="grid gap-0.5 text-[13px] text-muted-foreground">
                      {row.balances.map((balance) => (
                        <span key={balance.currency} className="flex flex-wrap justify-between gap-x-3 tabular-nums">
                          <span>{t(signOf(balance.amountMinor) < 0 ? "reports.summary.prepaid" : "reports.debts.balance")}</span>
                          <span className="ml-auto [overflow-wrap:anywhere]">{`${formatAmount(magnitude(balance.amountMinor), exponentOf(currencies, balance.currency))}\u{A0}${balance.currency}`}</span>
                        </span>
                      ))}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <MoreRows hidden={report.debts.rows.length - debts.length} onMore={() => setAllDebts(true)} />
            {signOf(report.debts.prepaidUsdMinor) !== 0 && (
              <Figures className="px-1">
                <Figure label={t("reports.summary.owed")} name="owed">
                  <Usd minor={report.debts.owedUsdMinor} />
                </Figure>
                <Figure label={t("reports.summary.prepaid")} name="prepaid">
                  <Usd minor={report.debts.prepaidUsdMinor} />
                </Figure>
              </Figures>
            )}
          </>
        )}
      </div>

      <div className={cardClass} role="group" aria-label={t("reports.summary.total")} data-summary="total">
        <CardTitle title={t("reports.summary.total")}>
          <Usd minor={report.totalUsdMinor} tone />
        </CardTitle>
      </div>
      <ExcelButton report="summary" />
    </>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The profit of the trucks

function TruckLines({ figures }: { figures: TruckFigures }) {
  const t = useT();
  return (
    <Figures>
      <Figure label={t("reports.income")} name="income">
        <Usd minor={figures.incomeUsdMinor} />
      </Figure>
      <Figure label={t("reports.tripExpenses")} name="tripExpenses">
        <Usd minor={negated(figures.tripExpensesUsdMinor)} />
      </Figure>
      <Figure label={t("reports.salary")} name="salary">
        <Usd minor={negated(figures.salaryUsdMinor)} />
      </Figure>
      <Figure label={t("reports.fx")} name="fx">
        <Usd minor={negated(figures.fxUsdMinor)} />
      </Figure>
      <Figure label={t("reports.outsideTrips")} name="truckExpenses">
        <Usd minor={negated(figures.truckExpensesUsdMinor)} />
      </Figure>
    </Figures>
  );
}

function Trucks({ period, onExpenses }: { period: ReportPeriod; onExpenses: (truckId: number) => void }) {
  const t = useT();
  const fetcher = useCallback(() => fetchTrucksReport({ from: period.from, to: period.to }), [period.from, period.to]);
  const { value, reload } = useFresh(fetcher);
  const report = isLoaded(value) ? value : null;
  const dieselFetcher = useCallback(() => fetchDieselReport({ from: period.from, to: period.to }), [period.from, period.to]);
  const diesel = useFresh(dieselFetcher);
  const sold = isLoaded(diesel.value) && diesel.value.trucks.length > 0 ? diesel.value : null;
  return (
    <>
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          {report.trucks.length === 0 ? (
            <p className="text-muted-foreground">{t("reports.trucks.empty")}</p>
          ) : (
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
              {report.trucks.map((row) => (
                <li key={row.truck.id} className={cardClass} data-truck={row.truck.id}>
                  <CardTitle title={row.truck.plate} sub={row.truck.isActive ? undefined : t("reports.trucks.inactive")}>
                    <Usd minor={row.profitUsdMinor} tone />
                  </CardTitle>
                  <TruckLines figures={row} />
                  <button type="button" className="flex w-fit cursor-pointer items-center gap-1 rounded-md py-1 text-[15px] font-semibold text-muted-foreground" onClick={() => onExpenses(row.truck.id)}>
                    {t("reports.trucks.expenses")}
                    <Icon name="chevronRight" size={16} stroke={2.2} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className={cardClass} role="group" aria-label={t("reports.trucks.total")} data-trucks="total">
            <CardTitle title={t("reports.trucks.total")}>
              <Usd minor={report.totals.profitUsdMinor} tone />
            </CardTitle>
            <TruckLines figures={report.totals} />
          </div>
          <div className={cardClass} role="group" aria-label={t("reports.trucks.profit")} data-trucks="company">
            <CardTitle title={t("reports.trucks.profit")}>
              <Usd minor={report.profitUsdMinor} tone />
            </CardTitle>
            <Figures>
              <Figure label={t("reports.trucks.total")} name="trucks">
                <Usd minor={report.totals.profitUsdMinor} />
              </Figure>
              <Figure label={t("reports.companyExpenses")} name="companyExpenses">
                <Usd minor={negated(report.company.expensesUsdMinor)} />
              </Figure>
              <Figure label={t("reports.companyFx")} name="companyFx">
                <Usd minor={negated(report.company.fxUsdMinor)} />
              </Figure>
            </Figures>
            <Note>{t("reports.usdNote")}</Note>
          </div>
        </>
      )}
      {/* The diesel the owner sold out of the trucks: already inside the income above, shown apart with its litres. */}
      {sold !== null && (
        <div className={cardClass} role="group" aria-label={t("reports.diesel.title")} data-trucks="diesel">
          <CardTitle title={t("reports.diesel.title")} sub={t("reports.diesel.line", { liters: formatLiters(sold.litersMilli) })}>
            <Usd minor={sold.incomeUsdMinor} />
          </CardTitle>
          <Figures>
            {sold.trucks.map((row) => (
              <Figure key={row.truck.id} label={`${row.truck.plate} · ${t("reports.diesel.line", { liters: formatLiters(row.litersMilli) })}`} name={`diesel-${row.truck.id}`}>
                <Usd minor={row.incomeUsdMinor} />
              </Figure>
            ))}
          </Figures>
        </div>
      )}
      <ExcelButton report="trucks" period={period} disabled={report === null} />
    </>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The trips

/** What a line under a trip is about, in words. */
function useRowText(currencies: readonly Currency[]) {
  const t = useT();
  const lang = useLang();
  return (row: TripRow): string => {
    if (row.kind === "load" && row.load !== null) {
      const route = row.load.fromCity !== null && row.load.toCity !== null ? `: ${localName(row.load.fromCity, lang)} → ${localName(row.load.toCity, lang)}` : "";
      return `${row.load.client}${route}`;
    }
    if (row.kind === "exchange" && row.exchange !== null) {
      const { fromCurrency, fromAmountMinor, toCurrency, toAmountMinor } = row.exchange;
      return `${formatAmount(fromAmountMinor, exponentOf(currencies, fromCurrency))}\u{A0}${fromCurrency} → ${formatAmount(toAmountMinor, exponentOf(currencies, toCurrency))}\u{A0}${toCurrency}`;
    }
    const category = row.category === null ? "" : row.category.parent === null ? localName(row.category, lang) : `${localName(row.category.parent, lang)} / ${localName(row.category, lang)}`;
    return row.paidBy === null ? category : [category, t("reports.row.fromWallet", { name: row.paidBy.name })].filter(Boolean).join(", ");
  };
}

/** The lines a trip opens down to: read when the trip is opened. */
function TripLines({ trip, period, currencies }: { trip: ReportTrip; period: ReportPeriod; currencies: readonly Currency[] }) {
  const t = useT();
  const fetcher = useCallback(() => fetchTripRows(trip.trip.id, { from: period.from, to: period.to }), [trip.trip.id, period.from, period.to]);
  const { value, reload } = useFresh(fetcher);
  const text = useRowText(currencies);
  return (
    <>
      <LoadState value={value} onRetry={reload} />
      {isLoaded(value) &&
        (value.rows.length === 0 ? (
          <Note>{t("reports.trips.lines.empty")}</Note>
        ) : (
          <ul className="grid grid-cols-[minmax(0,1fr)] divide-y divide-border border-t border-border" data-trip-lines={trip.trip.id}>
            {value.rows.map((row, index) => {
              const income = row.kind === "load";
              return (
                <li key={index} className="grid gap-0.5 py-2 text-[14px]" data-line={row.kind}>
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="font-semibold">
                      {dayText(row.date)} · {t(tripRowKey(row.kind))}
                    </span>
                    <Usd minor={income ? row.incomeUsdMinor : negated(row.expenseUsdMinor)} className={cn("ml-auto font-semibold", income && signOf(row.incomeUsdMinor) > 0 && "text-success")} />
                  </span>
                  <span className="flex flex-wrap justify-between gap-x-3 text-[13px] text-muted-foreground">
                    <span className="min-w-0 [overflow-wrap:anywhere]">{text(row)}</span>
                    {row.kind !== "exchange" && row.currency !== "USD" && <span className="ml-auto tabular-nums [overflow-wrap:anywhere]">{money({ currency: row.currency, amountMinor: row.amountMinor, usdMinor: "0" }, currencies)}</span>}
                  </span>
                  {row.correctionOf !== null && <span className="text-[13px] text-muted-foreground">{t("reports.row.correction", { day: dayText(row.correctionOf) })}</span>}
                </li>
              );
            })}
          </ul>
        ))}
    </>
  );
}

function TripLinesOfFigures({ figures }: { figures: { incomeUsdMinor: string; expensesUsdMinor: string; salaryUsdMinor: string; fxUsdMinor: string } }) {
  const t = useT();
  return (
    <Figures>
      <Figure label={t("reports.income")} name="income">
        <Usd minor={figures.incomeUsdMinor} />
      </Figure>
      <Figure label={t("reports.expenses")} name="expenses">
        <Usd minor={negated(figures.expensesUsdMinor)} />
      </Figure>
      <Figure label={t("reports.salary")} name="salary">
        <Usd minor={negated(figures.salaryUsdMinor)} />
      </Figure>
      <Figure label={t("reports.fx")} name="fx">
        <Usd minor={negated(figures.fxUsdMinor)} />
      </Figure>
    </Figures>
  );
}

function Trips({ period, currencies, opened, onOpened }: { period: ReportPeriod; currencies: readonly Currency[]; opened: number | null; onOpened: (tripId: number | null) => void }) {
  const t = useT();
  const { openTarget } = useSession();
  const fetcher = useCallback(() => fetchTripsReport({ from: period.from, to: period.to }), [period.from, period.to]);
  const { value, reload } = useFresh(fetcher);
  const report = isLoaded(value) ? value : null;
  const linkClass = "flex w-fit cursor-pointer items-center gap-1 rounded-md py-1 text-[15px] font-semibold text-muted-foreground";
  return (
    <>
      <Note>{t("reports.trips.hint")}</Note>
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          {report.trips.length === 0 ? (
            <p className="text-muted-foreground">{t("reports.trips.empty")}</p>
          ) : (
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
              {report.trips.map((row) => {
                const open = opened === row.trip.id;
                return (
                  <li key={row.trip.id} className={cardClass} data-trip={row.trip.id}>
                    <CardTitle
                      title={`${t("reports.trips.title", { number: row.trip.number })} · ${row.truck.plate}`}
                      sub={[row.driver.name, row.trip.startedOn === null ? null : t("reports.trips.started", { day: dayText(row.trip.startedOn) })].filter(Boolean).join(", ")}
                    >
                      <Usd minor={row.profitUsdMinor} tone />
                    </CardTitle>
                    <TripLinesOfFigures figures={row} />
                    <span className="flex flex-wrap items-center justify-between gap-x-4">
                      <button type="button" className={linkClass} aria-expanded={open} onClick={() => onOpened(open ? null : row.trip.id)}>
                        {open ? t("reports.trips.hide") : t("reports.trips.show")}
                      </button>
                      <button type="button" className={linkClass} onClick={() => openTarget({ kind: "trip", id: row.trip.id })}>
                        {t("reports.trips.open")}
                        <Icon name="chevronRight" size={16} stroke={2.2} />
                      </button>
                    </span>
                    {open && <TripLines trip={row} period={period} currencies={currencies} />}
                  </li>
                );
              })}
            </ul>
          )}
          <div className={cardClass} role="group" aria-label={t("reports.total")} data-trips="total">
            <CardTitle title={t("reports.total")}>
              <Usd minor={report.totals.profitUsdMinor} tone />
            </CardTitle>
            <TripLinesOfFigures figures={report.totals} />
          </div>
        </>
      )}
      <ExcelButton report="trips" period={period} disabled={report === null} />
    </>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The expenses by category

/** A sum of expenses: dollars, and under them the amount as it was paid when it was paid in one other currency. */
function Sum({ sums, currencies, strong = false }: { sums: ExpenseSums; currencies: readonly Currency[]; strong?: boolean }) {
  const one = singleCurrency(sums.amounts);
  return (
    <span className="grid justify-items-end">
      <Usd minor={sums.usdMinor} className={strong ? "font-bold" : undefined} />
      {one !== null && one.currency !== "USD" && <span className="text-[13px] font-normal text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{money(one, currencies)}</span>}
    </span>
  );
}

function Expenses({ period, filter, onFilter, currencies }: { period: ReportPeriod; filter: ExpensesFilter; onFilter: (filter: ExpensesFilter) => void; currencies: readonly Currency[] }) {
  const t = useT();
  const lang = useLang();
  const [trucks] = useLoaded(trucksApi.fetch);
  const [drivers] = useLoaded(driversApi.fetch);
  const { truckId, driverId } = filter;
  const fetcher = useCallback(() => fetchExpensesReport({ from: period.from, to: period.to }, { truckId, driverId }), [period.from, period.to, truckId, driverId]);
  const { value, reload } = useFresh(fetcher);
  const report = isLoaded(value) ? value : null;
  const narrowed = (key: keyof ExpensesFilter, text: string): ExpensesFilter => {
    const next = { ...filter };
    if (text === "") delete next[key];
    else next[key] = Number(text);
    return next;
  };
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
        <Label className="grid min-w-0 gap-1 text-[13px] text-muted-foreground">
          {t("reports.expenses.truck")}
          <Select
            name="truck"
            aria-label={t("reports.expenses.truck")}
            value={truckId === undefined ? "" : String(truckId)}
            onChange={(next) => onFilter(narrowed("truckId", next))}
            options={[{ value: "", label: t("reports.expenses.allTrucks") }, ...(Array.isArray(trucks) ? trucks : []).map((truck) => ({ value: String(truck.id), label: truck.plate }))]}
          />
        </Label>
        <Label className="grid min-w-0 gap-1 text-[13px] text-muted-foreground">
          {t("reports.expenses.driver")}
          <Select
            name="driver"
            aria-label={t("reports.expenses.driver")}
            value={driverId === undefined ? "" : String(driverId)}
            onChange={(next) => onFilter(narrowed("driverId", next))}
            options={[{ value: "", label: t("reports.expenses.allDrivers") }, ...(Array.isArray(drivers) ? drivers : []).map((driver) => ({ value: String(driver.id), label: driver.name }))]}
          />
        </Label>
        {driverId !== undefined && <Note>{t("reports.expenses.driverHint")}</Note>}
      </div>
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          {report.categories.length === 0 ? (
            <p className="text-muted-foreground">{t("reports.expenses.empty")}</p>
          ) : (
            <ul className={listClass}>
              {report.categories.map((group) => (
                <li key={group.category.id} className="grid gap-1.5 px-4 py-3" data-category={group.category.id}>
                  <span className="flex items-baseline justify-between gap-x-3">
                    <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{localName(group.category, lang)}</span>
                    <Sum sums={group} currencies={currencies} strong />
                  </span>
                  {group.subcategories.map((sub) => (
                    <span key={sub.category?.id ?? "none"} className="flex items-baseline justify-between gap-x-3 pl-3 text-[14px]" data-subcategory={sub.category?.id ?? "none"}>
                      <span className="min-w-0 text-muted-foreground [overflow-wrap:break-word]">{sub.category === null ? t("reports.expenses.none") : localName(sub.category, lang)}</span>
                      <Sum sums={sub} currencies={currencies} />
                    </span>
                  ))}
                </li>
              ))}
            </ul>
          )}
          <div className={cardClass} role="group" aria-label={t("reports.total")} data-expenses="total">
            <CardTitle title={t("reports.total")}>
              <Usd minor={report.totals.usdMinor} />
            </CardTitle>
            {report.totals.amounts.length > 0 && (
              <Figures>
                {report.totals.amounts.map((amount) => (
                  <Figure key={amount.currency} label={amount.currency} name={amount.currency}>
                    <span className="tabular-nums [overflow-wrap:anywhere]">{formatAmount(amount.amountMinor, exponentOf(currencies, amount.currency))}</span>
                  </Figure>
                ))}
              </Figures>
            )}
            <Note>{t("reports.usdNote")}</Note>
          </div>
        </>
      )}
      <ExcelButton report="expenses" period={period} filter={filter} disabled={report === null} />
    </>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// The debts of the clients

function DebtLines({ row, exponent }: { row: ReportDebtRow; exponent: number }) {
  const t = useT();
  const amount = (minor: string) => <span className="tabular-nums [overflow-wrap:anywhere]">{`${formatAmount(minor, exponent)}\u{A0}${row.currency}`}</span>;
  const ages: Array<[TextKey, string]> = [
    ["reports.debts.age0", row.aging.upTo30Minor],
    ["reports.debts.age31", row.aging.upTo60Minor],
    ["reports.debts.age61", row.aging.upTo90Minor],
    ["reports.debts.age91", row.aging.olderMinor],
  ];
  const prepaid = signOf(row.balanceMinor) < 0;
  return (
    <span className="grid gap-1" data-debt-currency={row.currency}>
      <span className="flex flex-wrap items-center justify-between gap-x-3">
        <span className="flex flex-wrap items-center gap-1.5 text-[14px] font-semibold">
          {t(prepaid ? "reports.debts.prepaid" : "reports.debts.balance")}
          {row.overdue && <Badge variant="destructive">{t("reports.debts.overdue")}</Badge>}
        </span>
        <span className={cn("ml-auto font-semibold", prepaid && "text-success")}>{amount(magnitude(row.balanceMinor))}</span>
      </span>
      <Figures className="text-[13px]">
        <Figure label={t("reports.debts.accrued")} name="accrued">
          {amount(row.accruedMinor)}
        </Figure>
        <Figure label={t("reports.debts.paid")} name="paid">
          {amount(row.paidMinor)}
        </Figure>
        {ages
          .filter(([, minor]) => signOf(minor) !== 0)
          .map(([key, minor]) => (
            <Figure key={key} label={t(key)} name={key}>
              {amount(minor)}
            </Figure>
          ))}
        {signOf(row.overdueMinor) !== 0 && (
          <Figure label={t("reports.debts.overdue")} name="overdue">
            <span className="text-destructive">{amount(row.overdueMinor)}</span>
          </Figure>
        )}
      </Figures>
      {row.oldestUnpaidDate !== null && row.oldestDays !== null && <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{t("reports.debts.oldest", { day: dayText(row.oldestUnpaidDate), days: row.oldestDays })}</span>}
    </span>
  );
}

function Debts({ currencies }: { currencies: readonly Currency[] }) {
  const t = useT();
  const { openTarget } = useSession();
  const { value, reload } = useFresh(fetchDebtsReport);
  const report = isLoaded(value) ? value : null;
  return (
    <>
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          <p className="text-muted-foreground">{t("reports.debts.lead", { day: dayText(report.today), days: report.dueDays })}</p>
          {report.clients.length === 0 ? (
            <p className="text-muted-foreground">{t("reports.debts.empty")}</p>
          ) : (
            <ul className={listClass}>
              {report.clients.map((client) => (
                <li key={client.client.id} className="grid grid-cols-[minmax(0,1fr)]" data-client={client.client.id}>
                  {/* The name is the way to the page of the client; the lines under it are a list, which a button cannot hold. */}
                  <button type="button" className="flex w-full cursor-pointer flex-wrap items-baseline justify-between gap-x-3 px-4 pt-3 pb-2 text-left -outline-offset-2 active:bg-muted" onClick={() => openTarget({ kind: "client", id: client.client.id })}>
                    <span className="flex min-w-0 items-center gap-1 text-[17px] font-semibold [overflow-wrap:break-word]">
                      {client.client.name}
                      <Icon name="chevronRight" size={16} stroke={2.2} className="shrink-0 text-muted-foreground" />
                    </span>
                    <span className={cn("ml-auto text-[17px] font-bold", signOf(client.usdMinor) < 0 && "text-success")}>
                      <Usd minor={magnitude(client.usdMinor)} />
                    </span>
                  </button>
                  <div className="grid grid-cols-[minmax(0,1fr)] gap-2.5 px-4 pb-3">
                    {client.rows.map((row) => (
                      <DebtLines key={row.currency} row={row} exponent={exponentOf(currencies, row.currency)} />
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className={cardClass} role="group" aria-label={t("reports.total")} data-debts="total">
            <CardTitle title={t("reports.total")}>
              <Usd minor={report.totals.usdMinor} tone />
            </CardTitle>
            <Figures>
              <Figure label={t("reports.summary.owed")} name="owed">
                <Usd minor={report.totals.owedUsdMinor} />
              </Figure>
              <Figure label={t("reports.summary.prepaid")} name="prepaid">
                <Usd minor={report.totals.prepaidUsdMinor} />
              </Figure>
              {report.totals.currencies.map((total) => (
                <Figure key={total.currency} label={`${total.currency} · ${t(signOf(total.balanceMinor) < 0 ? "reports.debts.prepaid" : "reports.debts.balance")}`} name={total.currency}>
                  <span className="tabular-nums [overflow-wrap:anywhere]">{formatAmount(magnitude(total.balanceMinor), exponentOf(currencies, total.currency))}</span>
                </Figure>
              ))}
            </Figures>
          </div>
        </>
      )}
      <ExcelButton report="debts" disabled={report === null} />
    </>
  );
}
