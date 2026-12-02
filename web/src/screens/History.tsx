import { useCallback } from "react";
import { fetchCurrencies, fetchHistory } from "@/api";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { stepLines, stepTitleKey, type History as EntryHistory, type HistoryEntity, type HistoryStep } from "@/history";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText, momentText } from "@/rates";
import { exponentOf } from "./Cash";
import { LoadState, useLoaded } from "./reference/parts";

/**
 * The history of an entry, the same view for every kind of entry (an expense, a load, a payment, an advance, an
 * exchange, the salary of a trip, a document of the cash desk): a line down the page with a step at each change, the
 * earliest on top. Each step says in plain words what changed, who did it and when. The steps of an entry that was
 * cancelled are struck through, and the last one says that it was.
 *
 * It is the contents of a window: the menu of an entry shows it in place of itself, and `onBack` brings the menu back.
 * `mine`: the driver's own route, for his own expense or exchange.
 */
export function HistoryView({ entity, id, mine = false, onBack }: { entity: HistoryEntity; id: string | number; mine?: boolean; onBack?: () => void }) {
  const t = useT();
  const fetcher = useCallback(() => fetchHistory(entity, id, mine), [entity, id, mine]);
  const [history, , reload] = useLoaded(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const loaded = typeof history === "object" && history !== null ? (history as EntryHistory) : null;
  const known = Array.isArray(currencies) ? currencies : [];
  return (
    <div className="grid gap-4" data-history={entity}>
      <DialogTitle>{t("history.title")}</DialogTitle>
      <DialogDescription>{t("history.lead")}</DialogDescription>
      <LoadState value={history} onRetry={reload} />
      {loaded !== null && loaded.steps.length === 0 && <p className="text-muted-foreground">{t("history.empty")}</p>}
      {loaded !== null && loaded.steps.length > 0 && (
        <ol className="relative ml-2 grid gap-4 border-l-2 border-border pl-5">
          {loaded.steps.map((step, index) => (
            <Step key={index} step={step} struck={loaded.cancelled && step.type !== "cancelled"} exponentOf={(code) => exponentOf(known, code)} />
          ))}
        </ol>
      )}
      {onBack && (
        <Button type="button" variant="outline" onClick={onBack}>
          {t("cash.menu.back")}
        </Button>
      )}
    </div>
  );
}

function Step({ step, struck, exponentOf: digits }: { step: HistoryStep; struck: boolean; exponentOf: (currency: string) => number }) {
  const t = useT();
  const lang = useLang();
  const lines = stepLines(step, lang, digits);
  const cancelled = step.type === "cancelled";
  const valued = step.document !== null && !cancelled && step.document.valueDate !== step.document.docDate ? step.document.valueDate : null;
  return (
    <li className="relative grid min-w-0 gap-1" data-step={step.type}>
      <span aria-hidden="true" className={cn("absolute top-1.5 -left-[27px] size-3 rounded-full border-2 border-background", cancelled ? "bg-destructive" : "bg-primary")} />
      <span className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className={cn("text-[13px] font-semibold tracking-wide uppercase", cancelled ? "text-destructive" : "text-muted-foreground")}>{t(stepTitleKey(step.type))}</span>
        <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{t("history.by", { name: step.by ?? t("history.system"), date: momentText(step.at) })}</span>
      </span>
      {!cancelled && (
        <ul className={cn("grid gap-0.5 text-[15px] [overflow-wrap:anywhere]", struck && "text-muted-foreground line-through decoration-1")}>
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {valued !== null && <span className="text-[13px] text-muted-foreground">{t("history.valueDate", { date: dayText(valued) })}</span>}
    </li>
  );
}

/** The button of a menu that opens the history of its entry. */
export function HistoryButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <Button type="button" variant="outline" className="justify-start" onClick={onClick} data-action="history">
      <Icon name="history" size={18} />
      {t("cash.menu.history")}
    </Button>
  );
}
