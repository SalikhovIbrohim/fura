import { useState, type FormEvent } from "react";
import {
  closeMyTrip,
  confirmMyAdvance,
  errorTextKey,
  fetchCurrencies,
  fetchMyDriver,
  fetchMyExchanges,
  fetchMyExpenses,
  fetchMySalary,
  fetchMyTrips,
  fetchMyWallet,
  isApiError,
  type Currency,
  type MyAdvance,
  type MyExchange,
  type MyExpense,
  type MyTrip,
  type MyTripSummary,
  type Salary,
  type Wallet as WalletFigures,
  type WalletMovement,
} from "@/api";
import { formatAmount, newId } from "@/cash";
import { endReading, hasSalary, magnitude, salaryLabel, salaryState, tripNews } from "@/closing";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { isNegative } from "@/payments";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { confirmRefusal, daysOnRoad, money, movementKey, pendingCardKey, signedMoney } from "@/wallet";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { ClaimForm, MyClaims } from "./Claims";
import { MyRequests, RequestForm } from "./Requests";
import { categoryText, DepartCard, ExchangeCard, ExchangeForm, ExpenseCard, ExpenseForm, OdometerCard } from "./DriverForms";
import { WaitingProofs } from "./Proofs";
import { listClass, LoadState, useLoaded } from "./reference/parts";

const firstPage = () => fetchMyWallet();

/** Whether the driver is offered "I received money": see where it is used. */
const CLAIMS_ON_SCREEN: boolean = false;

/** The window that is open: a form of a new entry, the card of an entry he made, or the correction of one. */
type Open =
  | null
  | { kind: "expense"; editing?: MyExpense }
  | { kind: "exchange"; editing?: MyExchange }
  | { kind: "expenseCard"; expense: MyExpense }
  | { kind: "exchangeCard"; exchange: MyExchange }
  | { kind: "request" }
  | { kind: "claim" };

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
 *
 * The end of the trip is here as well. The card of the trip he is on the road with has one action, "close the trip":
 * the odometer at the end, then a second step on the page itself that sums up what he recorded, and "yes" closes. A
 * trip he has closed says that it waits for the owner; once it is confirmed the screen says what salary was accrued,
 * and the card of the salary what is left to pay. His last trips are listed at the bottom.
 */
export function Wallet() {
  return <DriverScreen view="wallet" />;
}

/**
 * The screen a driver opens at: the trip and what he does on it. The trip he is on the road with (its number, his
 * name, the day of the road), the money that waits for his word, the actions and what he asked the owner to pay. What
 * he holds and what has moved is the other tab, the wallet.
 */
export function Road() {
  return <DriverScreen view="road" />;
}

function DriverScreen({ view }: { view: "road" | "wallet" }) {
  const t = useT();
  const { me, lost, refused } = useSession();
  const onRoad = view === "road";
  const wallet = useFresh(firstPage);
  const who = useFresh(fetchMyDriver);
  const [currencies] = useLoaded(fetchCurrencies);
  // What he recorded himself, to open from the list of what moved: each movement of an expense or an exchange names it.
  const expenses = useFresh(fetchMyExpenses);
  const exchanges = useFresh(fetchMyExchanges);
  // His trips (the one on the road with what he recorded on it, those that wait for the owner, the last ones) and his salary.
  const trips = useFresh(fetchMyTrips);
  const salary = useFresh(fetchMySalary);
  const [open, setOpen] = useState<Open>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const known = Array.isArray(currencies) ? currencies : [];
  const page = isLoaded(wallet.value) ? wallet.value : null;
  const myExpenses = Array.isArray(expenses.value) ? expenses.value : [];
  const myExchanges = Array.isArray(exchanges.value) ? exchanges.value : [];
  const myTrips = Array.isArray(trips.value) ? trips.value : [];
  const news = tripNews(myTrips);
  // The trip he is on the road with, when there is one.
  const road = isLoaded(who.value) ? who.value.trip : null;
  const mySalary = isLoaded(salary.value) ? salary.value.salary : null;

  /** Everything of the screen, read anew. */
  const again = () => {
    wallet.reload();
    who.reload();
    expenses.reload();
    exchanges.reload();
    trips.reload();
    salary.reload();
  };

  /** Something was written, or turned out to be out of date: what is on the screen is read again, quietly. */
  const stale = () => {
    wallet.refresh();
    who.refresh();
    expenses.refresh();
    exchanges.refresh();
    trips.refresh();
    salary.refresh();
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
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t(onRoad ? "section.road" : "section.wallet")} data-driver-view={view}>
      {onRoad && isLoaded(who.value) && who.value.trip === null && !who.value.nextTrip && <TripLine />}
      {/* The next round waits for him to leave Tashkent. */}
      {onRoad && isLoaded(who.value) && who.value.trip === null && who.value.nextTrip && (
        <DepartCard
          key={who.value.nextTrip.id}
          trip={who.value.nextTrip}
          onStarted={() => {
            toast(t("depart.done"));
            stale();
          }}
        />
      )}
      {/* The trip he is on the road with, and the one thing he does with it: he closes it when he is back. */}
      {onRoad && road !== null && (
        <TripCard
          key={road.id}
          trip={road}
          driverName={me.user.name}
          summary={myTrips.find((item) => item.id === road.id)}
          wallet={page?.wallet ?? null}
          currencies={known}
          onClosed={() => {
            toast(t("close.done"));
            stale();
          }}
          onStale={stale}
        />
      )}
      {/* The odometer at the start of the trip, while nobody has entered it. */}
      {onRoad && road !== null && road.odometerStartKm === null && (
        <OdometerCard
          key={`odometer-${road.id}`}
          trip={road}
          onSaved={() => {
            toast(t("odometer.saved"));
            who.refresh();
          }}
        />
      )}
      {/* What became of the trips he closed: they wait for the owner, and then the salary is accrued. */}
      {(onRoad ? news.waiting : []).map((trip) => (
        <div key={trip.id} className="glass-card grid gap-1.5 rounded-[26px] border-2 border-primary/20 px-5 py-5" role="status" data-trip-waiting={trip.id}>
          <p className="text-[20px] leading-tight font-bold">{t("close.waiting.title", { number: trip.number })}</p>
          <p className="text-[16px] text-muted-foreground">{t("close.waiting.text")}</p>
        </div>
      ))}
      {onRoad && news.confirmed !== null && (
        <div className="glass-card grid gap-1.5 rounded-[26px] px-5 py-5" role="status" data-trip-confirmed={news.confirmed.id}>
          <p className="text-[20px] leading-tight font-bold">{t("close.confirmed.title", { number: news.confirmed.number })}</p>
          <p className="text-[17px] tabular-nums">
            {news.confirmed.salaryMinor !== null && /[1-9]/.test(news.confirmed.salaryMinor) ? t("close.confirmed.salary", { amount: t("cash.usd", { amount: formatAmount(news.confirmed.salaryMinor, 2) }) }) : t("close.confirmed.noSalary")}
          </p>
        </div>
      )}
      <LoadState value={wallet.value} onRetry={again} />
      {page !== null && (
        <>
          {onRoad && page.advances.length > 0 && (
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

          {!onRoad && <Holdings wallet={page.wallet} currencies={known} />}

          {/* What still waits for a proof, with the way to the bot. Read again whenever the wallet is. */}
          {onRoad && <WaitingProofs currencies={known} version={page} onChanged={wallet.refresh} />}

          {/* The one main thing a driver does here, and the exchange beside it. */}
          <div className={cn("grid gap-2.5", !onRoad && "hidden")} role="group" aria-label={t("wallet.actions")}>
            <Button type="button" size="lg" className="h-[64px] text-[20px]" onClick={() => setOpen({ kind: "expense" })} data-action="expense">
              <Icon name="plus" size={22} />
              {t("wallet.action.expense")}
            </Button>
            {/* "I received money" (docs/spec.md, section 19) is switched off on the screen since 23.12.2026: the order is
                being decided anew (the driver asks first, the owner hands, the driver says "received"). The server keeps it. */}
            {CLAIMS_ON_SCREEN && (
              <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" onClick={() => setOpen({ kind: "claim" })} data-action="claim">
                {t("wallet.action.received")}
              </Button>
            )}
            <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" onClick={() => setOpen({ kind: "request" })} data-action="request">
              {t("wallet.action.request")}
            </Button>
            <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" onClick={() => setOpen({ kind: "exchange" })} data-action="exchange">
              {t("wallet.action.exchange")}
            </Button>
          </div>

          {/* What he asked the owner to pay, and where each request stands. */}
          {/* What he says he received, while the one who handed it has not said his word. */}
          {onRoad && <MyClaims version={page} onChanged={stale} />}
          {onRoad && <MyRequests version={page} />}

          {!onRoad && mySalary !== null && hasSalary(mySalary) && <SalaryCard salary={mySalary} />}

          {!onRoad && <h3 className="mt-1 text-[19px]">{t("wallet.movements")}</h3>}
          {onRoad ? null : page.movements.length === 0 ? (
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
          {!onRoad && page.nextBefore !== null && (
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
              {open?.kind === "request" && <RequestForm onSaved={stale} onClose={() => setOpen(null)} />}
              {open?.kind === "claim" && <ClaimForm onSaved={stale} onClose={() => setOpen(null)} />}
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

/** One line about the road when he is on none. */
function TripLine() {
  const t = useT();
  return (
    <p className="glass-card flex items-center gap-3 rounded-[22px] px-4 py-3.5 text-[17px]" data-trip="none">
      <span aria-hidden="true" className="grid size-10 flex-none place-items-center rounded-full bg-accent text-muted-foreground">
        <Icon name="truck" size={21} />
      </span>
      <span className="text-muted-foreground">{t("wallet.noTrip")}</span>
    </p>
  );
}

const bigField = "h-[58px] text-[20px]";

type TripCardProps = {
  trip: MyTrip;
  /** Whose trip it is: the card names the driver. */
  driverName: string;
  /** What he recorded on the trip, when the list of his trips is here. */
  summary: MyTripSummary | undefined;
  /** What he holds, when the wallet is here: the second step says what stays with him. */
  wallet: WalletFigures | null;
  currencies: readonly Currency[];
  onClosed: () => void;
  /** The trip turned out to be closed already: the screen is read again. */
  onStale: () => void;
};

/**
 * The trip the driver is on the road with: its number and its truck, and one action, "close the trip". Three steps,
 * one thing on the card at a time: the action; the odometer at the end; and a second step that sums up what he
 * recorded on the trip (how far he drove, how many expenses and for how much, the exchanges, what stays in his
 * wallet) and asks. Only "yes" closes. A trip whose odometer at the start nobody has entered is not closed: the card
 * says so, and the field for it is right under the card.
 */
function TripCard({ trip, driverName, summary, wallet, currencies, onClosed, onStale }: TripCardProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"idle" | "odometer" | "confirm">("idle");
  const [reading, setReading] = useState("");
  const [km, setKm] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = trip.odometerStartKm;

  function next(event: FormEvent) {
    event.preventDefault();
    const end = endReading(reading, start);
    if (end === "bad") return setError(t("close.badOdometer"));
    if (end === "below") return setError(t("close.belowStart", { value: formatAmount(String(start ?? 0), 0) }));
    setError(null);
    setKm(end);
    setStep("confirm");
  }

  async function close() {
    if (busy || km === null) return;
    setBusy(true);
    setError(null);
    try {
      await closeMyTrip(km);
      onClosed();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      // Closed already (a second press, or the owner closed it for him): there is nothing to close, the screen is read again.
      if (isApiError(caught, "no_trip")) onStale();
      else setError(t(errorTextKey(caught)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="glass-card grid gap-3 rounded-[26px] px-5 py-5" data-trip={trip.number} data-step={step}>
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className="grid size-10 flex-none place-items-center rounded-full bg-accent text-muted-foreground">
          <Icon name="truck" size={21} />
        </span>
        <span className="grid min-w-0 leading-snug">
          <span className="text-[19px] font-semibold [overflow-wrap:anywhere]">{step === "confirm" ? t("close.question", { number: trip.number }) : t("wallet.trip", { number: trip.number, plate: trip.truckPlate })}</span>
          <span className="text-[14px] text-muted-foreground">{step === "confirm" ? trip.truckPlate : t("wallet.trip.since", { date: dayText(trip.startedOn) })}</span>
        </span>
      </div>

      {step === "idle" && (
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 border-t pt-3 text-[17px]" data-trip-facts>
          <dt className="text-muted-foreground">{t("road.days")}</dt>
          <dd className="text-right text-[20px] font-bold tabular-nums" data-days={daysOnRoad(trip.startedOn, new Date())}>
            {daysOnRoad(trip.startedOn, new Date())}
          </dd>
          <dt className="text-muted-foreground">{t("road.driver")}</dt>
          <dd className="text-right font-semibold [overflow-wrap:anywhere]">{driverName}</dd>
          <dt className="text-muted-foreground">{t("road.number")}</dt>
          <dd className="text-right font-semibold tabular-nums">{trip.number}</dd>
        </dl>
      )}

      {step === "idle" &&
        (start === null ? (
          <p className="text-[15px] text-muted-foreground" data-need-start>
            {t("close.needStart")}
          </p>
        ) : (
          <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" onClick={() => setStep("odometer")} data-action="close">
            {t("close.action")}
          </Button>
        ))}

      {step === "odometer" && (
        <form className="grid gap-3" onSubmit={next} noValidate>
          <label className="grid gap-2 text-[19px] font-semibold">
            {t("close.odometer.label")}
            {start !== null && <span className="text-[15px] font-normal text-muted-foreground">{t("close.odometer.hint", { value: formatAmount(String(start), 0) })}</span>}
            <Input name="odometerEnd" type="text" inputMode="numeric" autoComplete="off" enterKeyHint="next" placeholder="0" maxLength={12} required className={bigField} value={reading} onChange={(event) => setReading(event.target.value)} />
          </label>
          {error && (
            <p className={alertVariants({ variant: "destructive" })} role="alert">
              {error}
            </p>
          )}
          <Button type="submit" size="lg" className="h-[60px] text-[19px]">
            {t("close.next")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="h-[56px] text-[18px]"
            onClick={() => {
              setError(null);
              setStep("idle");
            }}
          >
            {t("close.no")}
          </Button>
        </form>
      )}

      {step === "confirm" && km !== null && (
        <>
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 border-t pt-3 text-[17px]" aria-label={t("close.summary")} data-summary>
            {start !== null && (
              <>
                <dt className="text-muted-foreground">{t("close.summary.distance")}</dt>
                <dd className="text-right font-semibold tabular-nums" data-distance={km - start}>
                  {t("trips.km", { value: formatAmount(String(km - start), 0) })}
                </dd>
              </>
            )}
            {summary !== undefined && (
              <>
                <dt className="text-muted-foreground">{t("close.summary.expenses")}</dt>
                <dd className="text-right font-semibold tabular-nums [overflow-wrap:anywhere]" data-expenses={summary.expensesCount}>
                  {t("close.summary.expensesValue", { count: summary.expensesCount, amount: t("cash.usd", { amount: formatAmount(summary.expensesUsdMinor, 2) }) })}
                </dd>
                <dt className="text-muted-foreground">{t("close.summary.exchanges")}</dt>
                <dd className="text-right font-semibold tabular-nums" data-exchanges={summary.exchangesCount}>
                  {t("close.summary.exchangesValue", { count: summary.exchangesCount })}
                </dd>
              </>
            )}
            {wallet !== null && (
              <>
                <dt className="text-muted-foreground">{t("close.summary.wallet")}</dt>
                <dd className="grid justify-items-end text-right font-semibold tabular-nums [overflow-wrap:anywhere]" data-left>
                  {wallet.balances.length === 0 ? t("close.summary.walletEmpty") : wallet.balances.map((balance) => <span key={balance.currency}>{money(balance.amountMinor, exponentOf(currencies, balance.currency), balance.currency)}</span>)}
                </dd>
              </>
            )}
          </dl>
          <p className="text-[15px] text-muted-foreground">{t("close.warning")}</p>
          {error && (
            <p className={alertVariants({ variant: "destructive" })} role="alert">
              {error}
            </p>
          )}
          <div className="grid gap-2.5">
            <Button type="button" size="lg" className="h-[60px] text-[19px]" disabled={busy} onClick={() => void close()} data-action="close-yes">
              {busy ? t("close.busy") : t("close.yes")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="h-[56px] text-[18px]"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep("odometer");
              }}
            >
              {t("close.no")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The driver's salary: what is left to pay, in large print (or what he owes, when he was paid above what was
 * accrued), with what was accrued and what was paid under it.
 */
function SalaryCard({ salary }: { salary: Salary }) {
  const t = useT();
  const state = salaryState(salary);
  const usd = (minor: string) => t("cash.usd", { amount: formatAmount(minor, 2) });
  return (
    <div className="glass-card grid gap-1.5 rounded-[26px] px-5 py-5" role="group" aria-label={t("mySalary.title")} data-my-salary={salary.payableUsdMinor}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-[19px]">{t("mySalary.title")}</h3>
        <span className="text-[15px] text-muted-foreground">{t(salaryLabel(salary, true))}</span>
      </div>
      {state !== "settled" && <p className={cn("text-[34px] leading-[1.1] font-extrabold tracking-tight tabular-nums [overflow-wrap:anywhere]", state === "debt" && "text-destructive")}>{usd(magnitude(salary.payableUsdMinor))}</p>}
      <p className="text-[15px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
        {t("mySalary.accrued", { amount: usd(salary.accruedUsdMinor) })} · {t("mySalary.paid", { amount: usd(salary.paidUsdMinor) })}
      </p>
      {state === "debt" && (
        <p className={cn(alertVariants({ variant: "warning" }), "mt-1")} role="status">
          {t("mySalary.debtHint")}
        </p>
      )}
    </div>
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
