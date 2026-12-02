import { useState } from "react";
import { errorTextKey, fetchCurrencies, fetchMonthEnd, fetchPeriod, repeatMonthEnd, runMonthEnd, type Currency, type MonthEndDocument, type MonthEndLine, type MonthEndStatus } from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { formatAmount, newId } from "@/cash";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { KIND_TEXT, canClose, changesAnything, groupLines, nextStateOf, nextTextOf, partyOf, periodNextTextOf, signOf, signedUsd, type NextState } from "@/month-end";
import { dayText, formatRate, momentText } from "@/rates";
import { useSession } from "@/session";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { LoadState, useLoaded } from "./reference/parts";

const sectionTitle = "mx-1 mt-2 -mb-1 text-[12px] font-semibold tracking-[.06em] text-muted-foreground uppercase";
const card = "glass-card grid grid-cols-[minmax(0,1fr)] gap-3 rounded-[26px] px-4 py-4";
const small = "text-[14px] text-muted-foreground [overflow-wrap:anywhere]";

const BADGE: Record<NextState, { variant: "default" | "secondary" | "destructive" | "outline"; text: TextKey }> = {
  none: { variant: "outline", text: "closing.badge.none" },
  running: { variant: "outline", text: "closing.badge.running" },
  lastDay: { variant: "secondary", text: "closing.badge.lastDay" },
  grace: { variant: "secondary", text: "closing.badge.soon" },
  soon: { variant: "secondary", text: "closing.badge.soon" },
  noRate: { variant: "destructive", text: "closing.badge.noRate" },
  admin: { variant: "destructive", text: "closing.badge.admin" },
  autoOff: { variant: "destructive", text: "closing.badge.admin" },
};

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

/** What the admin is asked to confirm: the closing of the month that ends on `day`, or the repeat of that day's revaluation. */
type Asked = null | { kind: "run" | "repeat"; day: string };

/**
 * The closing of the month, the admin's: through which day the periods are closed, what the next closing will do and
 * when (with the difference of every balance before it is written), the button that closes the month by hand, the
 * result of the last closing, and the repeated revaluation of the closed day after its rate was corrected.
 */
export function MonthEnd() {
  const t = useT();
  const { lost, refused } = useSession();
  const fresh = useFresh(fetchMonthEnd);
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

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.closing")}>
      <p className="text-muted-foreground">{t("closing.lead")}</p>
      <LoadState value={fresh.value} onRetry={fresh.reload} />
      {status !== null && (
        <>
          <div className={card} data-period={status.closedThrough ?? ""}>
            <h3 className="text-[17px]">{t("closing.period")}</h3>
            <p className="text-[19px] font-bold tabular-nums">{status.closedThrough === null ? t("closing.period.none") : t("closing.period.through", { day: dayText(status.closedThrough) })}</p>
            <p className={small}>{t("closing.period.hint")}</p>
          </div>

          <h3 className={sectionTitle}>{t("closing.next")}</h3>
          <div className={card} data-next={state}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="min-w-0 text-[17px] font-semibold [overflow-wrap:anywhere]">{next === null ? t("closing.next.title.none") : t("closing.next.title", { day: dayText(next.day) })}</h4>
              <Badge variant={BADGE[state].variant}>{t(BADGE[state].text)}</Badge>
            </div>
            <p className="[overflow-wrap:anywhere]">{t(nextTextOf(status), { day: next === null ? "" : dayText(next.day), from: next === null ? "" : dayText(next.autoFrom) })}</p>
            {next !== null && next.missingRates.length > 0 && (
              <p className={alertVariants({ variant: "warning" })} role="status" data-missing={next.missingRates.join(",")}>
                {t("closing.missingRates", { day: dayText(next.day), currencies: next.missingRates.join(", ") })}
              </p>
            )}
            {next !== null && (
              <>
                <h4 className="border-t border-border pt-3 text-[15px] font-semibold">{t("closing.preview")}</h4>
                <p className={small} data-provisional={next.preview.provisional || undefined}>
                  {t(next.preview.provisional ? "closing.preview.provisional" : "closing.preview.final", { day: dayText(next.preview.asOf) })}
                </p>
                {next.preview.lines.length === 0 ? (
                  <p className={small}>{t("closing.preview.empty")}</p>
                ) : (
                  <>
                    <Lines lines={next.preview.lines} totalUsdMinor={next.preview.totalUsdMinor} currencies={known} />
                    {!changesAnything(next.preview.lines) && <p className={small}>{t("closing.preview.nothing")}</p>}
                  </>
                )}
                {canClose(status) && (
                  <Button type="button" size="lg" data-run={next.day} onClick={() => setAsked({ kind: "run", day: next.day })}>
                    {t("closing.run", { day: dayText(next.day) })}
                  </Button>
                )}
              </>
            )}
          </div>

          <h3 className={sectionTitle}>{t("closing.last")}</h3>
          {last === null ? (
            <p className={small}>{t("closing.last.none")}</p>
          ) : (
            <div className={card} data-last={last.day}>
              <h4 className="text-[17px] font-semibold">{t("closing.last.title", { day: dayText(last.day) })}</h4>
              <p className={small}>
                {last.closedAt === null
                  ? t("closing.last.closed")
                  : t("closing.last.closedBy", { name: last.byItself || last.closedBy === null ? t("closing.byItself") : last.closedBy, date: momentText(last.closedAt) })}
              </p>
              {last.document === null ? <p className={small}>{t("closing.last.noDocument")}</p> : <WrittenDocument document={last.document} currencies={known} />}
              {last.repeats.length > 0 && (
                <>
                  <h4 className="border-t border-border pt-3 text-[15px] font-semibold">{t("closing.repeats")}</h4>
                  {last.repeats.map((document) => (
                    <WrittenDocument key={document.id} document={document} currencies={known} />
                  ))}
                </>
              )}
              {status.canRepeat && (
                <div className="grid grid-cols-[minmax(0,1fr)] gap-2 border-t border-border pt-3" data-repeat={last.day}>
                  <p className={small}>{t("closing.repeat.lead", { day: dayText(last.day) })}</p>
                  <Button type="button" variant="outline" onClick={() => setAsked({ kind: "repeat", day: last.day })}>
                    {t("closing.repeat", { day: dayText(last.day) })}
                  </Button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      <Dialog open={asked !== null} onOpenChange={(open) => !open && close()}>
        <DialogContent>
          {asked?.kind === "run" && next !== null && (
            <div className="grid gap-4" data-confirm="run">
              <DialogTitle>{t("closing.confirm.title", { day: dayText(asked.day) })}</DialogTitle>
              <DialogDescription>{t("closing.confirm.text", { day: dayText(asked.day) })}</DialogDescription>
              {!next.due && (
                <p className={alertVariants({ variant: "warning" })} role="status">
                  {t("closing.confirm.today")}
                </p>
              )}
              <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-semibold">{t("closing.total")}</span>
                <Difference minor={next.preview.totalUsdMinor} className="ml-auto font-bold" />
              </p>
              {error && (
                <p className={alertVariants({ variant: "destructive" })} role="alert">
                  {t(error)}
                </p>
              )}
              {/* After a refusal the screen is read again: the button stays only while it still asks about the same month. */}
              <Button type="button" size="lg" disabled={busy || next.day !== asked.day || !canClose({ next })} onClick={() => void run(asked.day)}>
                {busy ? t("closing.confirm.busy") : t("closing.confirm.yes")}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={close}>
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
              <Button type="button" variant="outline" disabled={busy} onClick={close}>
                {t("closing.confirm.no")}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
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
        <p className={small}>{t("closing.period.hint")}</p>
      </div>
    </>
  );
}
