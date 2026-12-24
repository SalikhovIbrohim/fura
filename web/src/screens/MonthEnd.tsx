import { useState } from "react";
import { errorTextKey, fetchAdminOverview, fetchCurrencies, fetchMonthEnd, fetchRates, fetchPeriod, repeatMonthEnd, runMonthEnd, type Currency, type MonthEndDocument, type MonthEndLine, type MonthEndStatus } from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { formatAmount, newId } from "@/cash";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { KIND_TEXT, canClose, closesItself, groupLines, nextStateOf, partyOf, periodNextTextOf, signOf, signedUsd } from "@/month-end";
import { localName } from "@/reference";
import { dayText, formatRate, momentText } from "@/rates";
import { monthName } from "@/overview";
import type { SectionKey } from "@/sections";
import { useSession } from "@/session";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { AdminHead, AdminPageProvider } from "./admin/parts";
import { Window } from "./driver/parts";
import { column, Hero, Row, Rows, SectionTitle } from "./owner/parts";
import { Rates } from "./reference/Rates";
import { LoadState, useLoaded } from "./reference/parts";

const sectionTitle = "mx-1 mt-2 -mb-1 text-[12px] font-semibold tracking-[.06em] text-muted-foreground uppercase";
const card = "glass-card grid grid-cols-[minmax(0,1fr)] gap-3 rounded-[26px] px-4 py-4";
const small = "text-[14px] text-muted-foreground [overflow-wrap:anywhere]";

/** Dollars with their sign, coloured by the way they go. */
function Difference({ minor, className }: { minor: string | null; className?: string }) {
  const t = useT();
  if (minor === null) return <span className={cn("text-muted-foreground", className)}>{t("closing.line.noRate")}</span>;
  const sign = signOf(minor);
  return (
    <span className={cn("whitespace-nowrap tabular-nums", sign === "gain" && "text-success", sign === "loss" && "text-destructive", className)} data-difference={minor}>
      {t("cash.usd", { amount: signedUsd(minor) })}
    </span>
  );
}

/**
 * A balance of a revaluation: whose it is and in which currency, what it gains or loses; under it, when the server
 * says so (a preview does, a document that was written does not), what it holds and what it is carried at and brought to.
 */
function Line({ line, currencies }: { line: MonthEndLine; currencies: readonly Currency[] }) {
  const t = useT();
  const party = partyOf(line);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)] gap-0.5 py-2.5" data-line={`${line.kind}:${line.driver?.id ?? line.client?.id ?? ""}:${line.currency}`}>
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{party === null ? line.currency : `${party} · ${line.currency}`}</span>
        <Difference minor={line.differenceUsdMinor} className="ml-auto font-semibold" />
      </span>
      {line.amountMinor !== null && (
        <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
          {formatAmount(line.amountMinor, exponentOf(currencies, line.currency))}
          {"\u{A0}"}
          {line.currency}
          {line.unitsPerUsd !== null && ` · ${t("closing.line.rate", { rate: formatRate(line.unitsPerUsd), currency: line.currency })}`}
        </span>
      )}
      {line.amountMinor === null && line.unitsPerUsd !== null && (
        <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{t("closing.line.rate", { rate: formatRate(line.unitsPerUsd), currency: line.currency })}</span>
      )}
      {line.usdMinor !== null && line.targetUsdMinor !== null && (
        <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
          {t("closing.line.values", { carried: formatAmount(line.usdMinor, 2), target: formatAmount(line.targetUsdMinor, 2) })}
        </span>
      )}
    </li>
  );
}

/** The lines of a revaluation by their kind, each kind with what it gains, and the exchange difference of them all. */
function Lines({ lines, totalUsdMinor, currencies }: { lines: readonly MonthEndLine[]; totalUsdMinor: string; currencies: readonly Currency[] }) {
  const t = useT();
  const groups = groupLines(lines);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3" data-lines>
      {groups.map((group) => (
        <div key={group.kind} className="grid grid-cols-[minmax(0,1fr)] gap-0.5" data-group={group.kind}>
          <p className="flex flex-wrap items-baseline justify-between gap-x-3 border-b border-border pb-1.5 text-[15px]">
            <span className="font-semibold">{t(KIND_TEXT[group.kind])}</span>
            <Difference minor={group.differenceUsdMinor} className="ml-auto" />
          </p>
          <ul className="divide-y divide-border">
            {group.lines.map((line) => (
              <Line key={`${line.driver?.id ?? line.client?.id ?? ""}:${line.currency}`} line={line} currencies={currencies} />
            ))}
          </ul>
        </div>
      ))}
      <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-[15px]" data-total={totalUsdMinor}>
        <span className="font-semibold">{t("closing.total")}</span>
        <Difference minor={totalUsdMinor} className="ml-auto font-bold" />
      </p>
    </div>
  );
}

/** A revaluation that was written: when and by whom, and its lines. */
function WrittenDocument({ document, currencies }: { document: MonthEndDocument; currencies: readonly Currency[] }) {
  const t = useT();
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2" data-document={document.id}>
      <p className={small}>
        {t("closing.document.written", { name: document.createdBy ?? t("closing.byItself"), date: momentText(document.createdAt) })}
        {document.docDate !== document.valueDate && ` ${t("closing.document.valued", { day: dayText(document.docDate), valued: dayText(document.valueDate) })}`}
      </p>
      <Lines lines={document.lines} totalUsdMinor={document.totalUsdMinor} currencies={currencies} />
    </div>
  );
}

/** What the admin looks at or is asked to confirm: the closing of the month that ends on `day`, the repeat of that day's revaluation. */
type Asked = null | { kind: "run" | "repeat" | "preview" | "last"; day: string };

const fetchToday = () => fetchRates();

/**
 * The closing of the month, the admin's: the day it closes by itself, what others have to finish before, the rates of
 * today, what the revaluation will write and the month closed last, each behind a line. A month whose last day has
 * come may be closed by hand, and the last closed day revalued again after its rate was corrected.
 */
export function MonthEnd() {
  const t = useT();
  const { lost, refused, open } = useSession();
  const fresh = useFresh(fetchMonthEnd);
  const overview = useFresh(fetchAdminOverview);
  const rates = useFresh(fetchToday);
  const [showRates, setShowRates] = useState(false);
  const lang = useLang();
  const [currencies] = useLoaded(fetchCurrencies);
  const [asked, setAsked] = useState<Asked>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  // The id of the repeated revaluation: one per try that the server took, so a double tap writes one document.
  const [repeatId, setRepeatId] = useState(newId);
  const status = isLoaded(fresh.value) ? fresh.value : null;
  const known = Array.isArray(currencies) ? currencies : [];

  const close = () => {
    if (busy) return;
    setAsked(null);
    setError(null);
  };

  async function act(work: () => Promise<{ status: MonthEndStatus; said: string }>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await work();
      fresh.setValue(answer.status);
      setAsked(null);
      toast(answer.said);
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // The screen was behind: another admin or the server itself was quicker. What stands now is read again.
      fresh.refresh();
    } finally {
      setBusy(false);
    }
  }

  const run = (day: string) => act(async () => ({ status: (await runMonthEnd(day)).status, said: t("closing.run.done", { day: dayText(day) }) }));
  const repeat = (day: string) =>
    act(async () => {
      const answer = await repeatMonthEnd(repeatId, day);
      setRepeatId(newId());
      return { status: answer.status, said: t(answer.documentId === null ? "closing.repeat.nothing" : "closing.repeat.done") };
    });

  const next = status?.next ?? null;
  const last = status?.last ?? null;
  const state = status === null ? "none" : nextStateOf(status);

  const todo = isLoaded(overview.value) ? overview.value.todo : null;
  const left: Array<[TextKey, number, SectionKey]> =
    todo === null
      ? []
      : (
          [
            ["adm.todo.trips", todo.trips, "trips"],
            ["adm.todo.requests", todo.requests, "cash"],
            ["adm.todo.transfers", todo.transfers, "cash"],
            ["adm.todo.receipts", todo.receipts, "cash"],
          ] as Array<[TextKey, number, SectionKey]>
        ).filter(([, count]) => count > 0);
  const currencyName = (code: string) => {
    const currency = known.find((item) => item.code === code);
    return currency ? localName(currency, lang) : code;
  };
  const ofToday = Array.isArray(currencies) && isLoaded(rates.value) ? rates.value.rates : [];

  if (showRates)
    return (
      <AdminPageProvider value={{ title: t("reference.tab.rates"), onBack: () => (setShowRates(false), fresh.refresh(), rates.refresh()) }}>
        <Rates />
      </AdminPageProvider>
    );

  return (
    <div className={column}>
      <AdminHead />
      <LoadState value={fresh.value} onRetry={fresh.reload} />
      {status !== null && (
        <>
          <div data-next={state}>
            {next === null ? (
              <Hero label={t("closing.next")} value={t("adm.close.nothing")} />
            ) : (
              <Hero label={t(closesItself(status) ? "adm.close.itself" : "adm.close.byHand", { month: t(monthName(next.day)) })} value={dayText(closesItself(status) ? next.autoFrom : next.day)} bad={!closesItself(status) && next.due} />
            )}
          </div>
          {next !== null && next.missingRates.length > 0 && (
            <p className={alertVariants({ variant: "warning" })} role="status" data-missing={next.missingRates.join(",")}>
              {t("adm.close.missing", { day: dayText(next.day), currencies: next.missingRates.join(", ") })}
            </p>
          )}

          {todo !== null && next !== null && (
            <>
              <SectionTitle>{t("adm.close.before")}</SectionTitle>
              <Rows label={t("adm.close.before")}>
                {left.length === 0 && <Row title={t("adm.close.ready")} />}
                {left.map(([key, count, section]) => (
                  <Row key={key} data-todo={key} title={t(key)} end={count} onClick={() => open(section)} />
                ))}
              </Rows>
            </>
          )}
          {next !== null && canClose(status) && (
            <Button type="button" variant="outline" size="lg" data-run={next.day} onClick={() => setAsked({ kind: "run", day: next.day })}>
              {t("adm.close.now")}
            </Button>
          )}

          {ofToday.length > 0 && (
            <>
              <SectionTitle>{t("adm.close.rates")}</SectionTitle>
              <Rows label={t("adm.close.rates")}>
                {ofToday.map((rate) => (
                  <Row key={rate.currency} data-rate={rate.currency} title={currencyName(rate.currency)} aside={rate.source === "manual" ? t("adm.rate.manual") : undefined} end={rate.unitsPerUsd === null ? t("adm.none") : `${formatRate(rate.unitsPerUsd)}\u{A0}${rate.currency}`} onClick={() => setShowRates(true)} />
                ))}
              </Rows>
            </>
          )}

          <SectionTitle>{t("adm.close.books")}</SectionTitle>
          <Rows label={t("adm.close.books")}>
            {next !== null && <Row data-preview title={t("closing.preview")} end={<Difference minor={next.preview.totalUsdMinor} />} onClick={() => setAsked({ kind: "preview", day: next.day })} />}
            <Row data-last={last?.day ?? ""} title={t("adm.close.last")} end={last === null ? t("adm.none") : t(monthName(last.day))} onClick={last === null ? undefined : () => setAsked({ kind: "last", day: last.day })} />
          </Rows>
        </>
      )}

      <Window open={asked !== null} onClose={close}>
        {asked?.kind === "preview" && next !== null && (
          <div className="grid gap-4">
            <DialogTitle>{t("closing.preview")}</DialogTitle>
            <DialogDescription>{t(next.preview.provisional ? "adm.close.sofar" : "adm.close.final", { day: dayText(next.preview.asOf) })}</DialogDescription>
            {next.preview.lines.length === 0 ? <p>{t("adm.close.noLines")}</p> : <Lines lines={next.preview.lines} totalUsdMinor={next.preview.totalUsdMinor} currencies={known} />}
          </div>
        )}
        {asked?.kind === "last" && last !== null && (
          <div className="grid gap-4">
            <DialogTitle>{t("closing.last.title", { day: dayText(last.day) })}</DialogTitle>
            <DialogDescription>
              {last.closedAt === null ? t("closing.last.closed") : t("closing.last.closedBy", { name: last.byItself || last.closedBy === null ? t("closing.byItself") : last.closedBy, date: momentText(last.closedAt) })}
            </DialogDescription>
            {[...(last.document === null ? [] : [last.document]), ...last.repeats].map((document) => (
              <WrittenDocument key={document.id} document={document} currencies={known} />
            ))}
            {status?.canRepeat === true && (
              <Button type="button" variant="outline" size="lg" data-repeat={last.day} onClick={() => setAsked({ kind: "repeat", day: last.day })}>
                {t("closing.repeat", { day: dayText(last.day) })}
              </Button>
            )}
          </div>
        )}
        {asked?.kind === "run" && next !== null && (
          <div className="grid gap-4" data-confirm="run">
            <DialogTitle>{t("closing.confirm.title", { day: dayText(asked.day) })}</DialogTitle>
            <DialogDescription>{t("adm.close.sure")}</DialogDescription>
            {!next.due && (
              <p className={alertVariants({ variant: "warning" })} role="status">
                {t("closing.confirm.today")}
              </p>
            )}
            {left.length > 0 && (
              <p className={alertVariants({ variant: "warning" })} role="status">
                {t("adm.close.unfinished")}
              </p>
            )}
            {error && (
              <p className={alertVariants({ variant: "destructive" })} role="alert">
                {t(error)}
              </p>
            )}
            {/* After a refusal the screen is read again: the button stays only while it still asks about the same month. */}
            <Button type="button" size="lg" disabled={busy || next.day !== asked.day || !canClose({ next })} onClick={() => void run(asked.day)}>
              {busy ? t("closing.confirm.busy") : t("closing.confirm.yes")}
            </Button>
            <Button type="button" variant="outline" size="lg" disabled={busy} onClick={close}>
              {t("closing.confirm.no")}
            </Button>
          </div>
        )}
        {asked?.kind === "repeat" && last !== null && (
          <div className="grid gap-4" data-confirm="repeat">
            <DialogTitle>{t("closing.repeat.title", { day: dayText(asked.day) })}</DialogTitle>
            <DialogDescription>{t("closing.repeat.text", { day: dayText(asked.day), today: dayText(status?.today ?? asked.day) })}</DialogDescription>
            {error && (
              <p className={alertVariants({ variant: "destructive" })} role="alert">
                {t(error)}
              </p>
            )}
            <Button type="button" size="lg" disabled={busy || last.day !== asked.day || status?.canRepeat !== true} onClick={() => void repeat(asked.day)}>
              {busy ? t("closing.confirm.busy") : t("closing.repeat.yes")}
            </Button>
            <Button type="button" variant="outline" size="lg" disabled={busy} onClick={close}>
              {t("closing.confirm.no")}
            </Button>
          </div>
        )}
      </Window>
    </div>
  );
}

/**
 * Through which day the periods are closed, in a line of the settings: the owner and the admin both see it. Nothing
 * is shown while it is read or when it did not load: the line is a reminder, not a thing to act on.
 */
export function PeriodLine() {
  const t = useT();
  const [period] = useLoaded(fetchPeriod);
  if (period === null || typeof period === "string") return null;
  const nextText = periodNextTextOf(period);
  return (
    <>
      <h3 className={sectionTitle}>{t("closing.period")}</h3>
      <div className={card} data-period={period.closedThrough ?? ""}>
        <p className="font-semibold tabular-nums">{period.closedThrough === null ? t("closing.period.none") : t("closing.period.through", { day: dayText(period.closedThrough) })}</p>
        {nextText !== null && period.next !== null && (
          <p className="[overflow-wrap:anywhere]" data-next={period.next.day} data-auto-close={period.next.autoCloseOn ?? ""}>
            {t(nextText, { day: dayText(period.next.day), from: period.next.autoCloseOn === null ? "" : dayText(period.next.autoCloseOn) })}
          </p>
        )}
      </div>
    </>
  );
}
