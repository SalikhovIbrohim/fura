import { useCallback, useState } from "react";
import { cancelCashDocument, errorTextKey, fetchCashOperations, type Cash, type CashOperation, type Currency } from "@/api";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { byDay, shownOperations } from "@/desks";
import { exponentIn, shortMoney } from "@/driver";
import { dayName } from "@/expenses";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText, momentText } from "@/rates";
import { useSession } from "@/session";
import { isLoaded, operationTitle, scopeText, useFresh } from "../Cash";
import { Confirm, Fact, Facts, Window } from "../driver/parts";
import { HistoryView } from "../History";
import { LoadState } from "../reference/parts";
import { ExpenseForm } from "./cash-forms";
import { Row, Rows } from "./parts";

/** An amount with its sign: money in has a plus. */
export const signedShort = (minor: string, exponent: number, currency: string, lang: ReturnType<typeof useLang>): string => `${minor.startsWith("-") || /^0*$/.test(minor) ? "" : "+"}${shortMoney(minor, exponent, currency, lang)}`;

type Open = { kind: "sheet" | "edit" | "cancel" | "history"; operation: CashOperation };

/**
 * What moved in a desk, or in all of them: under a heading for each day, newest first (docs/spec.md, section 29). A row
 * opens the entry, where it is corrected or cancelled; what was cancelled stays, struck through.
 */
export function Tape({ desk, settings, currencies, onChanged }: { desk?: "main" | number; settings: Pick<Cash, "today" | "closedThrough">; currencies: readonly Currency[]; onChanged: () => void }) {
  const t = useT();
  const lang = useLang();
  const { me, lost, refused } = useSession();
  const read = useCallback(() => fetchCashOperations({ hidden: true, desk }), [desk]);
  const list = useFresh(read);
  const [open, setOpen] = useState<Open | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const page = isLoaded(list.value) ? list.value : null;
  const shown = page === null ? [] : shownOperations(page.operations, me.role === "admin");
  const amountOf = (operation: CashOperation) => signedShort(operation.amountMinor, exponentIn(currencies, operation.currency), operation.currency, lang);
  const close = () => setOpen(null);
  const changed = (message: string) => {
    close();
    toast(message);
    list.refresh();
    onChanged();
  };

  async function more() {
    if (page === null || page.nextBefore === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchCashOperations({ hidden: true, desk, before: page.nextBefore });
      list.setValue((current) => (isLoaded(current) && current === page ? { operations: [...current.operations, ...next.operations], nextBefore: next.nextBefore } : current));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <>
      <LoadState value={list.value} onRetry={list.reload} />
      {page !== null && shown.length === 0 && page.nextBefore === null && <p className="px-1 text-[15px] text-muted-foreground">{t("kas.moves.none")}</p>}
      {byDay(shown, (operation) => operation.docDate).map(({ day, rows }) => {
        const name = dayName(day, settings.today);
        const heading = name === null ? dayText(day) : t(name === "today" ? "expense.day.today" : "expense.day.yesterday");
        return (
          <div key={`${day}-${rows[0]!.id}`} className="grid grid-cols-[minmax(0,1fr)] gap-1.5" data-day={day}>
            <h4 className="px-1 text-[13.5px] font-medium text-muted-foreground">{heading}</h4>
            <Rows label={heading}>
              {rows.map((operation) => {
                const off = operation.hiddenAt !== null;
                return (
                  <Row
                    key={operation.id}
                    data-operation={operation.id}
                    data-off={off ? "" : undefined}
                    title={<span className={cn(off && "text-muted-foreground line-through")}>{operationTitle(operation, t, lang)}</span>}
                    text={[scopeText(operation, t), operation.note].filter(Boolean).join(" · ") || undefined}
                    end={<span className={cn(off ? "text-muted-foreground line-through" : !operation.amountMinor.startsWith("-") && "text-success")}>{amountOf(operation)}</span>}
                    onClick={() => setOpen({ kind: "sheet", operation })}
                  />
                );
              })}
            </Rows>
          </div>
        );
      })}
      {page !== null && page.nextBefore !== null && (
        <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
          {t(loadingMore ? "cash.loadingMore" : "cash.more")}
        </Button>
      )}
      <Window open={open !== null} page={open?.kind === "edit"} onClose={close}>
        {open?.kind === "sheet" && <OperationSheet operation={open.operation} amount={amountOf(open.operation)} everyDesk={desk === undefined} onOpen={(kind) => setOpen({ kind, operation: open.operation })} />}
        {open?.kind === "history" && <HistoryView entity="cash-document" id={open.operation.id} onBack={() => setOpen({ kind: "sheet", operation: open.operation })} />}
        {open?.kind === "edit" && <ExpenseForm editing={open.operation} settings={settings} currencies={currencies} onClose={close} onDone={() => changed(t("cash.changed"))} />}
        {open?.kind === "cancel" && (
          <Confirm
            title={t("kas.cancel.ask")}
            text={`${operationTitle(open.operation, t, lang)}, ${amountOf(open.operation)}`}
            yes={t("cash.confirm.yes")}
            danger
            onNo={() => setOpen({ kind: "sheet", operation: open.operation })}
            onYes={async () => {
              try {
                await cancelCashDocument(open.operation.id);
              } catch (caught) {
                // Somebody was quicker: the list behind this window is read again.
                list.refresh();
                throw caught;
              }
              changed(t("cash.cancelled"));
            }}
          />
        )}
      </Window>
    </>
  );
}

/** One entry of a desk: what it was, and what may be done with it. */
function OperationSheet({ operation, amount, everyDesk, onOpen }: { operation: CashOperation; amount: string; everyDesk: boolean; onOpen: (kind: Open["kind"]) => void }) {
  const t = useT();
  const lang = useLang();
  const title = operationTitle(operation, t, lang);
  const scope = scopeText(operation, t);
  const stands = operation.hiddenAt === null;
  return (
    <div className="grid gap-4">
      <DialogTitle className="text-[21px] [overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <Facts>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {operation.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{shortMoney(operation.usdMinor, 2, "USD", lang)}</Fact>}
        <Fact name={t("cash.detail.date")}>{dayText(operation.docDate)}</Fact>
        {scope !== null && <Fact name={t("cash.detail.scope")}>{scope}</Fact>}
        {operation.note !== null && <Fact name={t("kas.note")}>{operation.note}</Fact>}
        {everyDesk && <Fact name={t("kas.desk")}>{operation.desk?.name ?? t("kas.main")}</Fact>}
        <Fact name={t("cash.detail.by")}>{`${operation.createdBy ?? t("cash.system")}, ${momentText(operation.createdAt)}`}</Fact>
      </Facts>
      {!stands && <p className="text-[15px] font-semibold text-destructive">{t("cash.status.cancelled")}</p>}
      {stands && operation.advanceId !== null && <p className="text-[14px] text-muted-foreground">{t("cash.menu.advanceHint")}</p>}
      <Button type="button" variant="ghost" className="justify-self-start" onClick={() => onOpen("history")} data-action="history">
        {t("cash.menu.history")}
      </Button>
      {stands && (
        <div className={cn("grid gap-2.5", operation.expenseId !== null && "grid-cols-2")}>
          <Button type="button" variant="outline" size="lg" className="px-2 text-destructive" onClick={() => onOpen("cancel")} data-action="cancel">
            {t("kas.cancel.do")}
          </Button>
          {operation.expenseId !== null && (
            <Button type="button" size="lg" className="px-2" onClick={() => onOpen("edit")} data-action="edit">
              {t("kas.fix")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
