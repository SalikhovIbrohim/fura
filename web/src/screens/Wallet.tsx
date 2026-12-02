import { useState } from "react";
import {
  confirmMyAdvance,
  errorTextKey,
  fetchCurrencies,
  fetchMyDriver,
  fetchMyExchanges,
  fetchMyExpenses,
  fetchMyWallet,
  type Currency,
  type MyAdvance,
  type MyDriver,
  type MyExchange,
  type MyExpense,
  type Wallet as WalletFigures,
  type WalletMovement,
} from "@/api";
import { formatAmount, newId } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { isNegative } from "@/payments";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { confirmRefusal, money, movementKey, pendingCardKey, signedMoney } from "@/wallet";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { categoryText, ExchangeCard, ExchangeForm, ExpenseCard, ExpenseForm, OdometerCard } from "./DriverForms";
import { listClass, LoadState, useLoaded } from "./reference/parts";

const firstPage = () => fetchMyWallet();

/** The window that is open: a form of a new entry, the card of an entry he made, or the correction of one. */
type Open =
  | null
  | { kind: "expense"; editing?: MyExpense }
  | { kind: "exchange"; editing?: MyExchange }
  | { kind: "expenseCard"; expense: MyExpense }
  | { kind: "exchangeCard"; exchange: MyExchange };

/**
 * The driver's own screen, and the first one he sees: the money that was handed to him and waits for his word, what
 * he holds, and what has moved. It is made for a person who is not at home in apps: one thing to do per card, the
 * amounts in large print, and a second step that asks before anything is confirmed (on the page itself: no window of
 * the browser). Everything shown is the driver's own: the server finds his card by the account he is signed in with.
 *
 * What he does himself is here too, and not in a section of its own: under what he holds stand the one main action,
 * "an expense", and beside it the exchange of currency. Each is one tap from the screen the app opens at, and an
 * entry he made is one tap from the list of what moved: its card says what it was and, while his trip is on the
 * road, lets him correct or cancel it.
 */
export function Wallet() {
  const t = useT();
  const { lost, refused } = useSession();
  const wallet = useFresh(firstPage);
  const who = useFresh(fetchMyDriver);
  const [currencies] = useLoaded(fetchCurrencies);
  // What he recorded himself, to open from the list of what moved: each movement of an expense or an exchange names it.
  const expenses = useFresh(fetchMyExpenses);
  const exchanges = useFresh(fetchMyExchanges);
  const [open, setOpen] = useState<Open>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const known = Array.isArray(currencies) ? currencies : [];
  const page = isLoaded(wallet.value) ? wallet.value : null;
  const myExpenses = Array.isArray(expenses.value) ? expenses.value : [];
  const myExchanges = Array.isArray(exchanges.value) ? exchanges.value : [];

  /** Everything of the screen, read anew. */
  const again = () => {
    wallet.reload();
    who.reload();
    expenses.reload();
    exchanges.reload();
  };

  /** Something was written, or turned out to be out of date: what is on the screen is read again, quietly. */
  const stale = () => {
    wallet.refresh();
    who.refresh();
    expenses.refresh();
    exchanges.refresh();
  };

  /** An entry was corrected or cancelled: the window goes, and the screen is read again. */
  const done = (message: string) => {
    setOpen(null);
    toast(message);
    stale();
  };

  // The account is not linked to a driver's card yet: nothing is wrong, the admin has one thing left to do.
  if (wallet.value === "error.no_driver_card" || who.value === "error.no_driver_card") return <NoCard onRetry={again} />;

  async function more() {
    if (page === null || page.nextBefore === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchMyWallet({ before: page.nextBefore });
      wallet.setValue((current) => (isLoaded(current) && current === page ? { ...current, movements: [...current.movements, ...next.movements], nextBefore: next.nextBefore } : current));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.wallet")}>
      {isLoaded(who.value) && <TripLine trip={who.value.trip} />}
      {/* The odometer at the start of the trip, while nobody has entered it. */}
      {isLoaded(who.value) && who.value.trip !== null && who.value.trip.odometerStartKm === null && (
        <OdometerCard
          key={who.value.trip.id}
          trip={who.value.trip}
          onSaved={() => {
            toast(t("odometer.saved"));
            who.refresh();
          }}
        />
      )}
      <LoadState value={wallet.value} onRetry={again} />
      {page !== null && (
        <>
          {page.advances.length > 0 && (
            <ul className="grid gap-3.5" aria-label={t("wallet.pendingList")}>
              {page.advances.map((advance) => (
                <PendingAdvance
                  key={pendingCardKey(advance)}
                  advance={advance}
                  exponent={exponentOf(known, advance.currency)}
                  onConfirmed={() => {
                    toast(t("wallet.confirmed"));
                    wallet.refresh();
                  }}
                  onGone={() => {
                    toast(t("wallet.gone"), "warn");
                    wallet.refresh();
                  }}
                  onChanged={() => {
                    toast(t("wallet.changed"), "warn");
                    wallet.refresh();
                  }}
                />
              ))}
            </ul>
          )}

          <Holdings wallet={page.wallet} currencies={known} />

          {/* The one main thing a driver does here, and the exchange beside it. */}
          <div className="grid gap-2.5" role="group" aria-label={t("wallet.actions")}>
            <Button type="button" size="lg" className="h-[64px] text-[20px]" onClick={() => setOpen({ kind: "expense" })} data-action="expense">
              <Icon name="plus" size={22} />
              {t("wallet.action.expense")}
            </Button>
            <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" onClick={() => setOpen({ kind: "exchange" })} data-action="exchange">
              {t("wallet.action.exchange")}
            </Button>
          </div>

          <h3 className="mt-1 text-[19px]">{t("wallet.movements")}</h3>
          {page.movements.length === 0 ? (
            <p className="text-[17px] text-muted-foreground">{t("wallet.movements.empty")}</p>
          ) : (
            <ul className={listClass} aria-label={t("wallet.movements")}>
              {page.movements.map((movement) => {
                const expense = movement.expenseId === null ? undefined : myExpenses.find((item) => item.id === movement.expenseId);
                const exchange = movement.exchangeId === null ? undefined : myExchanges.find((item) => item.id === movement.exchangeId);
                return (
                  <MovementRow
                    key={`${movement.documentId}:${movement.currency}`}
                    movement={movement}
                    exponent={exponentOf(known, movement.currency)}
                    waiting={expense?.proofStatus === "waiting"}
                    onOpen={expense ? () => setOpen({ kind: "expenseCard", expense }) : exchange ? () => setOpen({ kind: "exchangeCard", exchange }) : undefined}
                  />
                );
              })}
            </ul>
          )}
          {page.nextBefore !== null && (
            <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
              {loadingMore ? t("cash.loadingMore") : t("cash.more")}
            </Button>
          )}

          <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
            <DialogContent>
              {open?.kind === "expense" && (
                <ExpenseForm
                  key={open.editing?.documentId ?? "new"}
                  editing={open.editing}
                  onSaved={() => {
                    if (open.editing) toast(t("expense.changed"));
                    stale();
                  }}
                  onClose={() => setOpen(null)}
                  onStale={stale}
                />
              )}
              {open?.kind === "exchange" && (
                <ExchangeForm
                  key={open.editing?.documentId ?? "new"}
                  editing={open.editing}
                  wallet={page.wallet}
                  onSaved={() => {
                    toast(t(open.editing ? "exchange.changed" : "exchange.saved"));
                    stale();
                  }}
                  onClose={() => setOpen(null)}
                  onStale={stale}
                />
              )}
              {open?.kind === "expenseCard" && (
                <ExpenseCard
                  expense={open.expense}
                  exponentOf={(currency) => exponentOf(known, currency)}
                  onEdit={() => setOpen({ kind: "expense", editing: open.expense })}
                  onCancelled={() => done(t("expense.cancelled"))}
                  onStale={stale}
                />
              )}
              {open?.kind === "exchangeCard" && (
                <ExchangeCard
                  exchange={open.exchange}
                  exponentOf={(currency) => exponentOf(known, currency)}
                  onEdit={() => setOpen({ kind: "exchange", editing: open.exchange })}
                  onCancelled={() => done(t("exchange.cancelled"))}
                  onStale={stale}
                />
              )}
            </DialogContent>
          </Dialog>
        </>
      )}
    </section>
  );
}

/** In place of the wallet of a driver nobody has linked a card to: what is missing, who does it, and a way to look again. */
function NoCard({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.wallet")}>
      <div className="glass-card grid justify-items-start gap-3 rounded-[26px] px-5 py-6" role="status" data-no-card>
        <span aria-hidden="true" className="grid size-12 place-items-center rounded-full bg-accent text-muted-foreground">
          <Icon name="wallet" size={24} />
        </span>
        <h3 className="text-[22px] leading-tight">{t("wallet.noCard.title")}</h3>
        <p className="text-[17px] text-muted-foreground">{t("wallet.noCard.text")}</p>
        <Button type="button" variant="outline" size="lg" className="w-full" onClick={onRetry}>
          {t("wallet.noCard.retry")}
        </Button>
      </div>
    </section>
  );
}

/** One line about the road: the trip the driver is on, with its truck, or that there is none. */
function TripLine({ trip }: { trip: MyDriver["trip"] }) {
  const t = useT();
  return (
    <p className="glass-card flex items-center gap-3 rounded-[22px] px-4 py-3.5 text-[17px]" data-trip={trip?.number ?? "none"}>
      <span aria-hidden="true" className="grid size-10 flex-none place-items-center rounded-full bg-accent text-muted-foreground">
        <Icon name="truck" size={21} />
      </span>
      {trip === null ? (
        <span className="text-muted-foreground">{t("wallet.noTrip")}</span>
      ) : (
        <span className="grid min-w-0 leading-snug">
          <span className="font-semibold [overflow-wrap:anywhere]">{t("wallet.trip", { number: trip.number, plate: trip.truckPlate })}</span>
          <span className="text-[14px] text-muted-foreground">{t("wallet.trip.since", { date: dayText(trip.startedOn) })}</span>
        </span>
      )}
    </p>
  );
}

type PendingProps = {
  advance: MyAdvance;
  exponent: number;
  onConfirmed: () => void;
  /** The advance turned out to be cancelled meanwhile: there is nothing to confirm any more. */
  onGone: () => void;
  /** The advance turned out to be corrected meanwhile: the card is read again before anything is confirmed. */
  onChanged: () => void;
};

/**
 * Money that was handed to the driver and waits for his word: how much, from whom and when, and one large button.
 * The button does not confirm yet: it asks, with the amount once more, and "yes" confirms. The id of the confirmation
 * is made once for the card, so a second press or a retry over a bad connection confirms once. The confirmation names
 * the issue the card shows: the server confirms that amount or nothing.
 */
function PendingAdvance({ advance, exponent, onConfirmed, onGone, onChanged }: PendingProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [documentId] = useState(newId);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const amount = money(advance.amountMinor, exponent, advance.currency);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await confirmMyAdvance(advance.id, documentId, advance.issueDocumentId);
      onConfirmed();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      // The owner cancelled the issue, or corrected it, while the card was on the screen.
      const meaning = confirmRefusal(caught);
      if (meaning === "gone") onGone();
      else if (meaning === "changed") onChanged();
      else setError(errorTextKey(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="glass-card grid gap-3 rounded-[26px] border-2 border-primary/20 px-5 py-5" data-advance={advance.id} data-step={asking ? "ask" : "offer"}>
      <p className="text-[17px] font-semibold">{t(asking ? "wallet.confirm.question" : "wallet.pending.title")}</p>
      <p className="text-[36px] leading-[1.1] font-extrabold tracking-tight tabular-nums [overflow-wrap:anywhere]" data-amount={advance.amountMinor}>
        {amount}
      </p>
      <p className="text-[15px] text-muted-foreground [overflow-wrap:anywhere]">
        {t("wallet.pending.issued", { name: advance.issuedBy ?? t("cash.system"), date: dayText(advance.issuedOn) })}
        {advance.tripNumber !== null && ` · ${t("cash.tripOf", { number: advance.tripNumber })}`}
      </p>
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      {asking ? (
        <div className="grid gap-2.5">
          <Button type="button" size="lg" className="h-[60px] text-[19px]" disabled={busy} onClick={() => void confirm()}>
            {busy ? t("wallet.confirm.busy") : t("wallet.confirm.yes")}
          </Button>
          <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" disabled={busy} onClick={() => setAsking(false)}>
            {t("wallet.confirm.no")}
          </Button>
        </div>
      ) : (
        <>
          <Button type="button" size="lg" className="h-[60px] text-[19px]" onClick={() => setAsking(true)}>
            {t("wallet.confirm")}
          </Button>
          <p className="text-[14px] text-muted-foreground">{t("wallet.confirm.hint")}</p>
        </>
      )}
    </li>
  );
}

/** What the driver holds: the whole of it in dollars at today's rates, in large print, then a line for every currency. */
function Holdings({ wallet, currencies }: { wallet: WalletFigures; currencies: readonly Currency[] }) {
  const t = useT();
  return (
    <div className="glass-card grid gap-2 rounded-[26px] px-5 py-5" role="group" aria-label={t("wallet.title")} data-wallet data-overdrawn={wallet.overdrawn || undefined}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 className="text-[19px]">{t("wallet.title")}</h3>
        {wallet.overdrawn && <Badge variant="destructive">{t("wallet.overdrawn")}</Badge>}
      </div>
      <p className={cn("text-[40px] leading-[1.05] font-extrabold tracking-tight tabular-nums [overflow-wrap:anywhere]", wallet.overdrawn && "text-destructive")} data-net={wallet.netUsdMinor}>
        {t("cash.usd", { amount: formatAmount(wallet.netUsdMinor, 2) })}
      </p>
      <p className="text-[14px] text-muted-foreground">{t("wallet.netHint")}</p>
      {wallet.overdrawn && (
        <p className={cn(alertVariants({ variant: "warning" }), "mt-1")} role="status">
          {t("wallet.overdrawnHint")}
        </p>
      )}
      {wallet.balances.length === 0 ? (
        <p className="mt-1 text-[17px] text-muted-foreground">{t("wallet.empty")}</p>
      ) : (
        <ul className="mt-2 divide-y divide-border border-t" aria-label={t("wallet.byCurrency")}>
          {wallet.balances.map((balance) => (
            <li key={balance.currency} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3" data-currency={balance.currency} data-negative={balance.negative || undefined}>
              <span className="flex items-center gap-2">
                <span className="text-[19px] font-semibold">{balance.currency}</span>
                {balance.negative && <Badge variant="destructive">{t("wallet.negative")}</Badge>}
              </span>
              <span className={cn("ml-auto text-right text-[24px] leading-tight font-bold tabular-nums [overflow-wrap:anywhere]", balance.negative && "text-destructive")}>
                {formatAmount(balance.amountMinor, exponentOf(currencies, balance.currency))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type MovementProps = {
  movement: WalletMovement;
  exponent: number;
  /** The expense behind the movement waits for its proof. */
  waiting?: boolean;
  /** The movement was made by an entry that can be opened: the whole row is then a button. */
  onOpen?: () => void;
};

/**
 * A movement of the wallet: what it was (an expense by its category, an exchange by its side), when, and how much,
 * with its sign. A movement made by an entry of the driver opens the card of that entry.
 */
export function MovementRow({ movement, exponent, waiting = false, onOpen }: MovementProps) {
  const t = useT();
  const lang = useLang();
  const out = isNegative(movement.amountMinor);
  const title = movement.category !== null ? categoryText(movement.category, lang) : t(movementKey(movement.kind, movement.amountMinor));
  const body = (
    <>
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="min-w-0 text-[17px] font-semibold [overflow-wrap:break-word]">{title}</span>
        <span className={cn("ml-auto text-right text-[17px] font-semibold tabular-nums [overflow-wrap:anywhere]", !out && "text-success")}>{signedMoney(movement.amountMinor, exponent, movement.currency)}</span>
      </span>
      <span className="text-[14px] text-muted-foreground [overflow-wrap:anywhere]">
        {dayText(movement.docDate)}
        {movement.category !== null && ` · ${t(movementKey(movement.kind))}`}
        {movement.trip !== null && ` · ${t("cash.tripOf", { number: movement.trip.number })}`}
      </span>
      {waiting && (
        <Badge variant="outline" className="w-fit" data-proof="waiting">
          {t("expense.proof.waiting")}
        </Badge>
      )}
    </>
  );
  return (
    <li data-movement={movement.documentId} data-kind={movement.kind}>
      {onOpen ? (
        <button type="button" className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3 text-left -outline-offset-2 active:bg-muted" onClick={onOpen}>
          {body}
        </button>
      ) : (
        <span className="grid grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3">{body}</span>
      )}
    </li>
  );
}
