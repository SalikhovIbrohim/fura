import { useState, type FormEvent } from "react";
import { cancelSettlement, decideDifference, errorTextKey, fetchCurrencies, fetchSettlements, takeSettlement, topUpDriver, type Money, type SettlementBoard, type SettlementDifference, type SettlementTask, type TakenSettlement } from "@/api";
import { formatAmount, newId, parseAmount } from "@/cash";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { currencyButton, exponentIn, groupTyped, inButtonOrder, shortMoney } from "@/driver";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { useSession } from "@/session";
import { differenceOf } from "@/settlements";
import { useFresh } from "./Cash";
import { AmountField, Aside, Choice, NumberField } from "./driver/parts";
import { RequestCard } from "./Requests";
import { FormFrame, listClass, useLoaded } from "./reference/parts";

type Open =
  | null
  | { kind: "all" | "other" | "topup"; task: SettlementTask }
  | { kind: "decide"; difference: SettlementDifference; decision: "trip" | "salary" }
  | { kind: "cancel"; taken: TakenSettlement };

/**
 * The settlement with a driver who is back (docs/spec.md, section 25): his money is taken, all of it or what he
 * brought; he is paid what he spent of his own; the owner says where a difference goes. `decides`: the owner and the
 * admin. The office takes and pays from its desk and sees that a difference waits.
 */
export function Settlements({ decides, onChanged }: { decides: boolean; onChanged?: () => void }) {
  const t = useT();
  const lang = useLang();
  const board = useFresh(fetchSettlements);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  const known = Array.isArray(currencies) ? currencies : [];
  const value = typeof board.value === "object" && board.value !== null ? board.value : null;
  if (!value) return null;
  const sums = (list: readonly Money[]) => list.map((item) => shortMoney(item.amountMinor, exponentIn(known, item.currency), item.currency, lang)).join(" · ");
  const whoOf = (item: { driver: { name: string }; trip: { number: number } | null }) => (item.trip ? `${item.driver.name}, ${t("cash.tripOf", { number: item.trip.number })}` : item.driver.name);
  const done = (message: TextKey) => {
    setOpen(null);
    toast(t(message));
    board.refresh();
    onChanged?.();
  };
  const taken = value.taken.filter((item) => decides || item.mine);
  return (
    <>
      {(value.differences.length > 0 || value.tasks.length > 0) && (
        <>
          <h3 className="text-[17px]">{t("settle.title")}</h3>
          <ul className={listClass} aria-label={t("settle.title")}>
            {value.differences.map((item) => (
              <RequestCard key={item.settlementId} data-difference={String(item.driver.id)} what={t(item.less ? "settle.less" : "settle.more")} who={whoOf(item)} amount={sums(item.money)} badge={!decides && <Badge variant="secondary">{t("settle.ownerDecides")}</Badge>}>
                {decides && (
                  <>
                    <Button type="button" size="sm" onClick={() => setOpen({ kind: "decide", difference: item, decision: "salary" })} data-action="salary">
                      {t(item.less ? "settle.less.salary" : "settle.more.salary")}
                    </Button>
                    {item.trip && (
                      <Button type="button" size="sm" variant="outline" onClick={() => setOpen({ kind: "decide", difference: item, decision: "trip" })} data-action="trip">
                        {t(item.less ? "settle.less.trip" : "settle.more.trip")}
                      </Button>
                    )}
                  </>
                )}
              </RequestCard>
            ))}
            {value.tasks.map((task) => (
              <RequestCard key={task.driver.id} data-settle={task.kind} what={t(task.kind === "take" ? "settle.take" : "settle.topup")} who={whoOf(task)} amount={sums(task.money)}>
                {task.kind === "take" ? (
                  <>
                    <Button type="button" size="sm" onClick={() => setOpen({ kind: "all", task })} data-action="take-all">
                      {t("settle.takeAll")}
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setOpen({ kind: "other", task })} data-action="take-other">
                      {t("settle.other")}
                    </Button>
                  </>
                ) : (
                  <Button type="button" size="sm" onClick={() => setOpen({ kind: "topup", task })} data-action="topup">
                    {t("settle.pay")}
                  </Button>
                )}
              </RequestCard>
            ))}
          </ul>
        </>
      )}
      {taken.length > 0 && (
        <>
          <h3 className="text-[17px]">{t("settle.taken")}</h3>
          <ul className={listClass} aria-label={t("settle.taken")}>
            {taken.map((item) => (
              <RequestCard key={item.id} data-taken={String(item.driver.id)} what={whoOf(item)} who={item.takenBy ?? ""} amount={sums(item.received)}>
                <Button type="button" size="sm" variant="outline" onClick={() => setOpen({ kind: "cancel", taken: item })} data-action="cancel-taking">
                  {t("settle.cancel")}
                </Button>
              </RequestCard>
            ))}
          </ul>
        </>
      )}
      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent>
          {open?.kind === "all" && <Ask title={t("settle.takeAll.ask")} text={`${open.task.driver.name}: ${sums(open.task.money)}`} yes={t("settle.takeAll.yes")} run={(id) => takeSettlement({ id, driverId: open.task.driver.id, wallet: open.task.wallet })} onDone={() => done("settle.done")} onStale={board.refresh} />}
          {open?.kind === "decide" && (
            <Ask
              title={t(open.difference.less ? (open.decision === "salary" ? "settle.less.salary.ask" : "settle.less.trip.ask") : open.decision === "salary" ? "settle.more.salary.ask" : "settle.more.trip.ask")}
              text={`${open.difference.driver.name}: ${sums(open.difference.money)}`}
              yes={t("settle.decide.yes")}
              run={() => decideDifference(open.difference.settlementId, { decision: open.decision, wallet: open.difference.wallet })}
              onDone={() => done("settle.done")}
              onStale={board.refresh}
            />
          )}
          {open?.kind === "cancel" && <Ask title={t("settle.cancel.ask")} text={t("settle.cancel.text", { driver: open.taken.driver.name, amount: sums(open.taken.received) })} yes={t("settle.cancel.yes")} run={() => cancelSettlement(open.taken.id)} onDone={() => done("settle.cancelled")} onStale={board.refresh} />}
          {open?.kind === "other" && <TakeForm task={open.task} rates={value.rates} exponent={(code) => exponentIn(known, code)} codes={known.filter((item) => item.isActive).map((item) => item.code)} sums={sums} onDone={() => done("settle.done")} onStale={board.refresh} />}
          {open?.kind === "topup" && <TopUpForm task={open.task} sums={sums} onDone={() => done("settle.paid")} onStale={board.refresh} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

type Sending = { onDone: () => void; onStale: () => void };

/** Sends once at a time. The id is made with the window, so what is sent twice is written once. */
function useSending({ onDone, onStale }: Sending) {
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  async function send(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      onDone();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      onStale();
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, ids, send };
}

function Ask({ title, text, yes, run, ...sending }: { title: string; text: string; yes: string; run: (id: string) => Promise<unknown> } & Sending) {
  const t = useT();
  const state = useSending(sending);
  return (
    <div className="grid gap-4">
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription>{text}</DialogDescription>
      {state.error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="button" size="lg" disabled={state.busy} onClick={() => void state.send(() => run(state.ids.id))} data-action="yes">
        {state.busy ? t("common.saving") : yes}
      </Button>
    </div>
  );
}

/** What he really brought, currency by currency, with what it should be beside each. */
function TakeForm({ task, rates, exponent, codes, sums, ...sending }: { task: SettlementTask; rates: SettlementBoard["rates"]; exponent: (code: string) => number; codes: readonly string[]; sums: (list: readonly Money[]) => string } & Sending) {
  const t = useT();
  const state = useSending(sending);
  const more = inButtonOrder(codes.filter((code) => !task.money.some((item) => item.currency === code) && rates.some((rate) => rate.currency === code)));
  const [typed, setTyped] = useState<Record<string, string>>(() => Object.fromEntries(task.money.map((item) => [item.currency, groupTyped(formatAmount(item.amountMinor, exponent(item.currency)).replace(/[.,]0+$/, ""))])));
  const [extra, setExtra] = useState<{ currency: string; amount: string } | null>(null);
  const [asked, setAsked] = useState(false);
  const word = (code: string) => {
    const key = currencyButton(code);
    return key === null ? code : t(key);
  };
  const change = (next: () => void) => {
    setAsked(false);
    state.setError(null);
    next();
  };
  /** The sums as typed; null when one of them is no amount. An empty field is nothing. */
  const received = (): Money[] | null => {
    const list: Money[] = [];
    for (const [currency, amount] of [...task.money.map((item) => [item.currency, typed[item.currency] ?? ""] as const), ...(extra ? [[extra.currency, extra.amount] as const] : [])]) {
      if (/^[\s0.,]*$/.test(amount)) continue;
      const amountMinor = parseAmount(amount, exponent(currency));
      if (amountMinor === null) return null;
      list.push({ currency, amountMinor });
    }
    return list;
  };
  const got = received();
  const difference = got === null ? null : differenceOf(task.money, got, rates, exponent);
  const says = difference === null ? "" : difference.adds ? t("settle.adds") : t(difference.less ? "settle.missing" : "settle.over", { amount: sums([difference.money]) });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (got === null || difference === null) return state.setError("request.badAmount");
    if (!difference.adds && !asked) return setAsked(true);
    void state.send(() => takeSettlement({ id: state.ids.id, driverId: task.driver.id, wallet: task.wallet, received: got }));
  };
  return (
    <FormFrame title={t("settle.take")} lead={task.driver.name} submitLabel={t(asked ? "settle.other.sure" : "settle.accept")} state={state} onSubmit={submit}>
      {task.money.map((item) => (
        <NumberField key={item.currency} name={`got-${item.currency}`} label={word(item.currency)} aside={<Aside>{t("settle.due", { amount: sums([item]) })}</Aside>} value={typed[item.currency] ?? ""} onChange={(next) => change(() => setTyped({ ...typed, [item.currency]: next }))} />
      ))}
      {extra ? (
        <AmountField name="got-extra" label={t("settle.also")} currency={extra.currency} currencies={more} onCurrency={(currency) => change(() => setExtra({ ...extra, currency }))} value={extra.amount} onChange={(amount) => change(() => setExtra({ ...extra, amount }))} />
      ) : (
        more.length > 0 && (
          <Button type="button" variant="outline" onClick={() => setExtra({ currency: more[0]!, amount: "" })} data-action="more-currency">
            {t("settle.moreCurrency")}
          </Button>
        )
      )}
      <p className="flex items-baseline justify-between gap-3 border-t pt-3" aria-live="polite" data-says>
        <span className="text-muted-foreground">{t("settle.difference")}</span>
        <b className="text-right tabular-nums">{says}</b>
      </p>
      {asked && <p className={alertVariants({ variant: "warning" })}>{t("settle.ownerWill")}</p>}
    </FormFrame>
  );
}

/** He spent his own: he is paid all of it, in whichever currency there is. */
function TopUpForm({ task, sums, ...sending }: { task: SettlementTask; sums: (list: readonly Money[]) => string } & Sending) {
  const t = useT();
  const state = useSending(sending);
  const [currency, setCurrency] = useState(task.money[0]?.currency ?? "USD");
  const sum = task.topUps.find((item) => item.currency === currency);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!sum) return;
    void state.send(() => topUpDriver({ ...state.ids, driverId: task.driver.id, wallet: task.wallet, ...sum }));
  };
  return (
    <FormFrame title={t("settle.topup")} lead={`${task.driver.name}: ${sums(task.money)}`} submitLabel={t("money.issue")} state={state} onSubmit={submit}>
      <Choice
        label={t("cash.field.currency")}
        value={currency}
        options={inButtonOrder(task.topUps.map((item) => item.currency)).map((code) => {
          const key = currencyButton(code);
          return { value: code, label: key === null ? code : t(key) };
        })}
        onChange={setCurrency}
        columns={Math.min(task.topUps.length, 4)}
      />
      <p className="flex items-baseline justify-between gap-3 border-t pt-3" data-says>
        <span className="text-muted-foreground">{t(task.money.length === 1 && task.money[0]!.currency === currency ? "settle.toPay" : "settle.byRate")}</span>
        <b className="text-[20px] tabular-nums">{sum ? sums([sum]) : ""}</b>
      </p>
    </FormFrame>
  );
}
