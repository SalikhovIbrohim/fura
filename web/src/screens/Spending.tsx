import { useCallback, useState, type FormEvent, type ReactNode } from "react";
import { cancelCashDocument, cancelExchange, changeExchange, errorTextKey, fetchCurrencies, fetchExchanges, fetchExpenses, fetchRates, type Currency, type Exchange, type Expense, type Load } from "@/api";
import { amountToInput, dayAfter, dayProblem, formatAmount, newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { exchangeChanged, exchangeHint, formatLiters, fxTone, mayChangeDriverEntry, operationOfExpense, rateLine } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { routeText } from "@/trips";
import { money } from "@/wallet";
import { categoryName, exponentOf, isLoaded, OperationForm, useFresh } from "./Cash";
import { HistoryButton, HistoryView } from "./History";
import { ProofBadge, ProofsButton, ProofViewer } from "./Proofs";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * What the owner and the admin see of what the drivers spent and exchanged, wherever it is shown: on the page of a
 * trip, on the page of a driver (the cash desk, the drivers), and in the admin's list of the expenses that wait in
 * the category "other". An expense says who paid, its litres and odometer, and whether a proof is awaited; an exchange
 * says the rate the driver got beside the reference rate of that day, and what the difference cost.
 *
 * What a driver entered (an expense he paid, an exchange) is corrected and cancelled here by the admin alone: the
 * driver corrects his own entries while his trip is on the road, and after that only the admin does. The owner reads
 * them and has no action on them. An expense of the cash desk is corrected at the cash desk.
 */

/** The server's "today" and the day the periods are closed through, for the forms. */
type Settings = { today: string; closedThrough: string | null };
type Translate = ReturnType<typeof useT>;

const dollars = (t: Translate, minor: string): string => t("cash.usd", { amount: formatAmount(minor, 2) });

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

/** Where the money of an expense came from, in words: the cash desk, or the wallet of the driver who paid. */
const paidFromText = (expense: Expense, t: Translate): string => (expense.paidFrom === "wallet" && expense.driver ? t("expense.paidBy.wallet", { name: expense.driver.name }) : t("trips.paidFrom.cash"));

/** What an expense is tied to, in words: the trip by its number, the truck by its plate, or the company. */
function placeText(expense: Expense, t: Translate): string {
  if (expense.trip !== null) return t("cash.tripOf", { number: expense.trip.number });
  return expense.truck !== null ? expense.truck.plate : t("reference.scope.company");
}

type ExpenseRowProps = {
  expense: Expense;
  exponent: number;
  /** The load a commission belongs to, when the page knows it. */
  load?: Load;
  /** Say what the expense is tied to: off on the page of a trip, where every expense is of that trip. */
  showPlace?: boolean;
  onMenu?: () => void;
};

/** An expense in a list: the category, the amount and its dollars; the day, who paid, the place; the litres and the odometer; the proof that is awaited. */
function ExpenseRow({ expense, exponent, load, showPlace = false, onMenu }: ExpenseRowProps) {
  const t = useT();
  const lang = useLang();
  const title = categoryName(expense.category, lang);
  return (
    <li className="flex items-center gap-2 py-3 pr-2 pl-4" data-expense={expense.id} data-paid-from={expense.paidFrom}>
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{title}</span>
          <span className="ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{money(expense.amountMinor, exponent, expense.currency)}</span>
        </span>
        <span className="flex items-baseline justify-between gap-3 text-[13px] text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]" data-paid-by={expense.driver?.id ?? "cash"}>
            {dayText(expense.docDate)} · {paidFromText(expense, t)}
            {showPlace && ` · ${placeText(expense, t)}`}
            {load && ` · ${routeText(load, lang)}`}
          </span>
          {expense.currency !== "USD" && <span className="flex-none whitespace-nowrap tabular-nums">{dollars(t, expense.usdMinor)}</span>}
        </span>
        {expense.fuel && (
          <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]" data-fuel>
            {t("expense.liters", { value: formatLiters(expense.fuel.litersMilli) })} · {t("trips.km", { value: formatAmount(String(expense.fuel.odometerKm), 0) })}
          </span>
        )}
        <ProofBadge status={expense.proofStatus} count={expense.proofCount} />
      </span>
      {onMenu ? (
        <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("cash.actionsOf", { name: title })} onClick={onMenu}>
          <Icon name="more" size={20} stroke={2.8} />
        </Button>
      ) : (
        <span aria-hidden="true" className="size-2 flex-none" />
      )}
    </li>
  );
}

type ExpenseListProps = {
  expenses: readonly Expense[];
  settings: Settings;
  currencies: readonly Currency[];
  /** The loads of the trip, on its page: a commission says which one it is of. */
  loads?: readonly Load[];
  showPlace?: boolean;
  /** The one who reads the list may correct and cancel the expenses of the cash desk in it (the page of a trip he may still write into). */
  cashMenu?: boolean;
  /** What the list is called, for a screen reader. */
  label: string;
  /** An expense was corrected or cancelled: the page says so and reads itself again. */
  onChanged: (message: string) => void;
  /** An expense turned out to be changed already: the page reads itself again, quietly. */
  onStale: () => void;
};

/**
 * A list of expenses. One a driver paid has a menu for the admin: it is corrected (the form of the cash desk, which
 * keeps it paid from his wallet) and cancelled from here. The owner reads it and has no menu. One of the cash desk has
 * a menu where the page says so (`cashMenu`: the page of a trip, for whoever may still write into the trip);
 * elsewhere it is corrected at the cash desk.
 */
export function ExpenseList({ expenses, settings, currencies, loads = [], showPlace = false, cashMenu = false, label, onChanged, onStale }: ExpenseListProps) {
  const t = useT();
  const { me } = useSession();
  const mayChange = mayChangeDriverEntry(me.role);
  const [open, setOpen] = useState<null | { kind: "menu" | "edit"; expense: Expense }>(null);
  return (
    <>
      <ul className={listClass} aria-label={label}>
        {expenses.map((expense) => (
          <ExpenseRow
            key={expense.id}
            expense={expense}
            exponent={exponentOf(currencies, expense.currency)}
            load={loads.find((load) => load.id === expense.loadId)}
            showPlace={showPlace}
            onMenu={() => setOpen({ kind: "menu", expense })}
          />
        ))}
      </ul>
      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent>
          {open?.kind === "menu" && (
            <ExpenseMenu
              expense={open.expense}
              exponent={exponentOf(currencies, open.expense.currency)}
              canChange={open.expense.paidFrom === "wallet" ? mayChange : cashMenu}
              onEdit={() => setOpen({ kind: "edit", expense: open.expense })}
              onCancelled={() => {
                setOpen(null);
                onChanged(t("expense.cancelled"));
              }}
              onStale={onStale}
            />
          )}
          {open?.kind === "edit" && (
            <OperationForm
              kind="cash_expense"
              editing={operationOfExpense(open.expense)}
              fuel={open.expense.fuel}
              cash={settings}
              currencies={currencies}
              onDone={() => {
                setOpen(null);
                onChanged(t("expense.changed"));
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

type ExpenseMenuProps = { expense: Expense; exponent: number; /** Whoever reads the menu may correct and cancel the expense; its proofs and its history are for every reader. */ canChange: boolean; onEdit: () => void; onCancelled: () => void; onStale: () => void };

/**
 * The menu of an expense (one a driver paid, or one of the cash desk on the page of its trip): what it says, and what can be done with it. It is corrected (an expense in
 * "other" is moved to where it belongs this way) and cancelled, after a second step that asks, on the page itself.
 */
function ExpenseMenu({ expense, exponent, canChange, onEdit, onCancelled, onStale }: ExpenseMenuProps) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history" | "proofs">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const title = categoryName(expense.category, lang);
  const amount = money(expense.amountMinor, exponent, expense.currency);

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancelCashDocument(expense.documentId);
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // Somebody was quicker, or the trip has moved on: the page behind this window is read again.
      if (["error.already_hidden", "error.not_found", "error.wrong_status"].includes(errorTextKey(caught))) onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <HistoryView entity="expense" id={expense.id} onBack={() => setStep("menu")} />;
  if (step === "proofs") return <ProofViewer expenseId={expense.id} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t("expense.cancel.title")}</DialogTitle>
        <DialogDescription>{t("expense.cancel.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{title}</span>
          <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {dayText(expense.docDate)} · {amount}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || error === "error.already_hidden"} onClick={() => void cancel()}>
          {busy ? t("cash.cancelling") : t("cash.confirm.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setStep("menu")}>
          {t("cash.confirm.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4" data-expense-menu={expense.id}>
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("cash.detail.date")}>{dayText(expense.docDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {expense.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{dollars(t, expense.usdMinor)}</Fact>}
        <Fact name={t("expense.paidBy")}>{paidFromText(expense, t)}</Fact>
        <Fact name={t("cash.detail.scope")}>{placeText(expense, t)}</Fact>
        {expense.fuel && (
          <>
            <Fact name={t("expense.field.liters")}>{t("expense.liters", { value: formatLiters(expense.fuel.litersMilli) })}</Fact>
            <Fact name={t("expense.detail.odometer")}>{t("trips.km", { value: formatAmount(String(expense.fuel.odometerKm), 0) })}</Fact>
          </>
        )}
      </dl>
      <ProofBadge status={expense.proofStatus} count={expense.proofCount} />
      <div className="grid gap-2">
        {expense.proofCount > 0 && <ProofsButton count={expense.proofCount} onClick={() => setStep("proofs")} />}
        {canChange && (
          <Button type="button" variant="outline" className="justify-start" onClick={onEdit}>
            <Icon name="edit" size={18} />
            {t(expense.category.systemCode === "other" ? "expense.menu.move" : "cash.menu.edit")}
          </Button>
        )}
        <HistoryButton onClick={() => setStep("history")} />
        {canChange && (
          <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
            <Icon name="x" size={18} />
            {t("cash.menu.cancel")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** What an exchange lost against the reference rate, said in words and coloured: a loss, a gain, or nothing. */
function Difference({ exchange }: { exchange: Exchange }) {
  const t = useT();
  const tone = fxTone(exchange.fxUsdMinor);
  const amount = dollars(t, exchange.fxUsdMinor.replace(/^-/, ""));
  return (
    <span className={cn("whitespace-nowrap tabular-nums", tone === "loss" && "text-destructive", tone === "gain" && "text-success")} data-fx={exchange.fxUsdMinor}>
      {tone === "none" ? t("exchange.fx.none") : t(tone === "loss" ? "exchange.fx.loss" : "exchange.fx.gain", { amount })}
    </span>
  );
}

/** An exchange in a list: what was given for what; the day and who; the rate he got beside the reference rate; what the difference cost. */
function ExchangeRow({ exchange, currencies, showDriver, onMenu }: { exchange: Exchange; currencies: readonly Currency[]; showDriver: boolean; onMenu?: () => void }) {
  const t = useT();
  const title = `${money(exchange.fromAmountMinor, exponentOf(currencies, exchange.fromCurrency), exchange.fromCurrency)} → ${money(exchange.toAmountMinor, exponentOf(currencies, exchange.toCurrency), exchange.toCurrency)}`;
  return (
    <li className="flex items-center gap-2 py-3 pr-2 pl-4" data-exchange={exchange.id}>
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <span className="min-w-0 font-semibold tabular-nums [overflow-wrap:anywhere]">{title}</span>
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-[13px] text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {dayText(exchange.docDate)}
            {showDriver && ` · ${exchange.driver.name}`}
            {exchange.trip !== null && showDriver === false && ` · ${t("cash.tripOf", { number: exchange.trip.number })}`}
          </span>
          <span className="ml-auto text-[14px] font-semibold">
            <Difference exchange={exchange} />
          </span>
        </span>
        <span className="grid text-[13px] text-muted-foreground tabular-nums">
          <span className="[overflow-wrap:anywhere]" data-rate="actual">
            {t("exchange.rate.actual", { rate: rateLine(exchange.rate.base, exchange.rate.quote, exchange.rate.actual) })}
          </span>
          <span className="[overflow-wrap:anywhere]" data-rate="reference">
            {t("exchange.rate.reference", { rate: rateLine(exchange.rate.base, exchange.rate.quote, exchange.rate.reference) })}
          </span>
        </span>
      </span>
      {onMenu ? (
        <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("cash.actionsOf", { name: title })} onClick={onMenu}>
          <Icon name="more" size={20} stroke={2.8} />
        </Button>
      ) : (
        <span aria-hidden="true" className="size-2 flex-none" />
      )}
    </li>
  );
}

type ExchangeListProps = {
  exchanges: readonly Exchange[];
  settings: Settings;
  currencies: readonly Currency[];
  /** Name the driver of each: on the page of a trip, where all are of its driver, the trip is said instead on a driver's page. */
  showDriver: boolean;
  label: string;
  onChanged: (message: string) => void;
  onStale: () => void;
};

/** A list of exchanges. The admin corrects and cancels one from its menu; the owner reads. */
export function ExchangeList({ exchanges, settings, currencies, showDriver, label, onChanged, onStale }: ExchangeListProps) {
  const t = useT();
  const { me } = useSession();
  const admin = mayChangeDriverEntry(me.role);
  const [open, setOpen] = useState<null | { kind: "menu" | "edit"; exchange: Exchange }>(null);
  return (
    <>
      <ul className={listClass} aria-label={label}>
        {exchanges.map((exchange) => (
          <ExchangeRow key={exchange.id} exchange={exchange} currencies={currencies} showDriver={showDriver} onMenu={() => setOpen({ kind: "menu", exchange })} />
        ))}
      </ul>
      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent>
          {open?.kind === "menu" && (
            <ExchangeMenu
              exchange={open.exchange}
              currencies={currencies}
              canChange={admin}
              onEdit={() => setOpen({ kind: "edit", exchange: open.exchange })}
              onCancelled={() => {
                setOpen(null);
                onChanged(t("exchange.cancelled"));
              }}
              onStale={onStale}
            />
          )}
          {open?.kind === "edit" && (
            <ExchangeEditForm
              exchange={open.exchange}
              settings={settings}
              currencies={currencies}
              onDone={() => {
                setOpen(null);
                onChanged(t("exchange.changed"));
              }}
              onStale={onStale}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The menu of an exchange, for the admin: what it says, a correction, and a cancellation after a second step that asks. */
function ExchangeMenu({ exchange, currencies, canChange, onEdit, onCancelled, onStale }: { exchange: Exchange; currencies: readonly Currency[]; canChange: boolean; onEdit: () => void; onCancelled: () => void; onStale: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const gave = money(exchange.fromAmountMinor, exponentOf(currencies, exchange.fromCurrency), exchange.fromCurrency);
  const got = money(exchange.toAmountMinor, exponentOf(currencies, exchange.toCurrency), exchange.toCurrency);
  const title = `${exchange.driver.name} · ${t("wallet.movement.exchange")}`;

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancelExchange(exchange.id, exchange.documentId);
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // The driver or somebody else was quicker: the page behind this window is read again.
      if (["error.already_hidden", "error.changed", "error.not_found"].includes(errorTextKey(caught))) onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <HistoryView entity="exchange" id={exchange.id} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t("exchange.cancel.title")}</DialogTitle>
        <DialogDescription>{t("exchange.cancel.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{exchange.driver.name}</span>
          <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {dayText(exchange.docDate)} · {gave} → {got}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || error !== null} onClick={() => void cancel()}>
          {busy ? t("cash.cancelling") : t("cash.confirm.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setStep("menu")}>
          {t("cash.confirm.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4" data-exchange-menu={exchange.id}>
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("cash.detail.date")}>{dayText(exchange.docDate)}</Fact>
        <Fact name={t("exchange.gave")}>{gave}</Fact>
        <Fact name={t("exchange.got")}>{got}</Fact>
        <Fact name={t("exchange.rate.actualName")}>{rateLine(exchange.rate.base, exchange.rate.quote, exchange.rate.actual)}</Fact>
        <Fact name={t("exchange.rate.referenceName")}>{rateLine(exchange.rate.base, exchange.rate.quote, exchange.rate.reference)}</Fact>
        <Fact name={t("exchange.fx")}>
          <Difference exchange={exchange} />
        </Fact>
        {exchange.trip !== null && <Fact name={t("advance.field.trip")}>{t("cash.tripOf", { number: exchange.trip.number })}</Fact>}
      </dl>
      <div className="grid gap-2">
        {canChange && (
          <Button type="button" variant="outline" className="justify-start" onClick={onEdit}>
            <Icon name="edit" size={18} />
            {t("cash.menu.edit")}
          </Button>
        )}
        <HistoryButton onClick={() => setStep("history")} />
        {canChange && (
          <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
            <Icon name="x" size={18} />
            {t("cash.menu.cancel")}
          </Button>
        )}
      </div>
    </div>
  );
}

type ExchangeEditProps = { exchange: Exchange; settings: Settings; currencies: readonly Currency[]; onDone: () => void; onStale: () => void };

/**
 * The admin's correction of an exchange: the day, what was given and what was got. The driver and the trip stay; no
 * rate is typed. Under the fields stand the rate the two amounts make and the reference rate of the day picked.
 */
function ExchangeEditForm({ exchange, settings, currencies, onDone, onStale }: ExchangeEditProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [documentId] = useState(newId);
  // An exchange of a closed period keeps its day on the screen; its correction is dated today by the server.
  const fromClosedPeriod = dayProblem(exchange.docDate, settings.today, settings.closedThrough) === "closed";
  const [docDate, setDocDate] = useState(exchange.docDate);
  const [from, setFrom] = useState(exchange.fromCurrency);
  const [to, setTo] = useState(exchange.toCurrency);
  const [gave, setGave] = useState(amountToInput(exchange.fromAmountMinor, exponentOf(currencies, exchange.fromCurrency)));
  const [got, setGot] = useState(amountToInput(exchange.toAmountMinor, exponentOf(currencies, exchange.toCurrency)));

  const ratesOf = useCallback(() => fetchRates(/^\d{4}-\d{2}-\d{2}$/.test(docDate) && docDate <= settings.today ? docDate : settings.today), [docDate, settings.today]);
  const [rates] = useLoaded(ratesOf);
  const known = rates !== null && typeof rates === "object" ? rates.rates : [];
  const unitsPerUsd = (code: string): string | null => (code === "USD" ? "1" : (known.find((rate) => rate.currency === code)?.unitsPerUsd ?? null));
  const [gaveMinor, gotMinor] = [parseAmount(gave, exponentOf(currencies, from)), parseAmount(got, exponentOf(currencies, to))];
  const hint = gaveMinor !== null && gotMinor !== null ? exchangeHint({ currency: from, amountMinor: gaveMinor, exponent: exponentOf(currencies, from) }, { currency: to, amountMinor: gotMinor, exponent: exponentOf(currencies, to) }, unitsPerUsd) : null;
  const options = (keep: string) => currencies.filter((item) => item.isActive || item.code === keep).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (!fromClosedPeriod && dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      if (from === to) return "exchange.sameCurrency";
      if (gaveMinor === null) return "exchange.badGave";
      if (gotMinor === null) return "exchange.badGot";
      const input = { documentId, docDate, fromCurrency: from, fromAmountMinor: gaveMinor, toCurrency: to, toAmountMinor: gotMinor };
      // Nothing was changed: nothing is sent.
      if (!exchangeChanged(exchange, input)) return Promise.resolve(onDone());
      return changeExchange(exchange.id, { ...input, currentDocumentId: exchange.documentId }).then(onDone, (error: unknown) => {
        if (["error.already_hidden", "error.changed", "error.not_found"].includes(errorTextKey(error))) onStale();
        throw error;
      });
    });

  return (
    <FormFrame title={t("exchange.correct.title")} lead={t("exchange.correct.lead")} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <Field label={t("advance.field.driver")}>
        <p className="text-base font-normal [overflow-wrap:anywhere]" data-driver={exchange.driver.id}>
          {exchange.driver.name}
          {exchange.trip !== null && ` · ${t("cash.tripOf", { number: exchange.trip.number })}`}
        </p>
      </Field>
      <Label>
        {t("cash.field.date")}
        <Input
          type="date"
          name="docDate"
          required
          value={docDate}
          max={settings.today}
          min={settings.closedThrough === null || fromClosedPeriod ? undefined : dayAfter(settings.closedThrough)}
          disabled={fromClosedPeriod}
          onChange={(event) => setDocDate(event.target.value)}
        />
        {fromClosedPeriod && <span className="text-sm font-normal text-muted-foreground">{t("cash.closedHint")}</span>}
      </Label>
      <Field label={t("exchange.gave")}>
        <Select name="fromCurrency" aria-label={t("exchange.gave.currency")} value={from} onChange={setFrom} options={options(exchange.fromCurrency)} />
        <Input name="fromAmount" aria-label={t("exchange.gave.amount")} type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} required value={gave} onChange={(event) => setGave(event.target.value)} />
      </Field>
      <Field label={t("exchange.got")}>
        <Select name="toCurrency" aria-label={t("exchange.got.currency")} value={to} onChange={setTo} options={options(exchange.toCurrency)} />
        <Input name="toAmount" aria-label={t("exchange.got.amount")} type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} required value={got} onChange={(event) => setGot(event.target.value)} />
      </Field>
      {hint !== null && (
        <p className="grid gap-0.5 text-sm text-muted-foreground tabular-nums" role="status">
          <span className="[overflow-wrap:anywhere]">{t("exchange.rate.actual", { rate: hint.implied })}</span>
          <span className="[overflow-wrap:anywhere]">{hint.reference === null ? t("exchange.rate.noReference") : t("exchange.rate.reference", { rate: hint.reference })}</span>
        </p>
      )}
    </FormFrame>
  );
}

/**
 * What a driver spent from his wallet and what he exchanged in it, on his page (the cash desk, the drivers): the
 * newest of each, with what all of them come to in dollars.
 */
export function DriverSpending({ driverId, settings, currencies, onChanged }: { driverId: number; settings: Settings; currencies: readonly Currency[]; onChanged: (message: string) => void }) {
  const t = useT();
  const expensesOf = useCallback(() => fetchExpenses({ driverId, paidFrom: "wallet", limit: 50 }), [driverId]);
  const exchangesOf = useCallback(() => fetchExchanges({ driverId, limit: 50 }), [driverId]);
  const expenses = useFresh(expensesOf);
  const exchanges = useFresh(exchangesOf);
  const stale = () => {
    expenses.refresh();
    exchanges.refresh();
  };
  const changed = (message: string) => {
    stale();
    onChanged(message);
  };
  const spent = isLoaded(expenses.value) ? expenses.value : null;
  const exchanged = isLoaded(exchanges.value) ? exchanges.value : null;

  return (
    <>
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-[17px]">{t("drivers.expenses")}</h3>
        {spent !== null && spent.totals.count > 0 && (
          <span className="text-[14px] text-muted-foreground tabular-nums" data-total="expenses">
            {t("drivers.expenses.total", { count: spent.totals.count, amount: dollars(t, spent.totals.usdMinor) })}
          </span>
        )}
      </div>
      <LoadState value={expenses.value} onRetry={expenses.reload} />
      {spent !== null && spent.expenses.length === 0 && <p className="text-muted-foreground">{t("drivers.expenses.empty")}</p>}
      {spent !== null && spent.expenses.length > 0 && <ExpenseList expenses={spent.expenses} settings={settings} currencies={currencies} showPlace label={t("drivers.expenses")} onChanged={changed} onStale={stale} />}

      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-[17px]">{t("trips.exchanges")}</h3>
        {exchanged !== null && exchanged.totals.count > 0 && (
          <span className="text-[14px] text-muted-foreground tabular-nums" data-total="fx">
            {t("drivers.exchanges.total", { amount: dollars(t, exchanged.totals.fxUsdMinor) })}
          </span>
        )}
      </div>
      <LoadState value={exchanges.value} onRetry={exchanges.reload} />
      {exchanged !== null && exchanged.exchanges.length === 0 && <p className="text-muted-foreground">{t("drivers.exchanges.empty")}</p>}
      {exchanged !== null && exchanged.exchanges.length > 0 && <ExchangeList exchanges={exchanged.exchanges} settings={settings} currencies={currencies} showDriver={false} label={t("trips.exchanges")} onChanged={changed} onStale={stale} />}
    </>
  );
}

const otherExpenses = () => fetchExpenses({ other: true, limit: 200 });

/**
 * The admin's list of the expenses that wait in the category "other": what a driver (or the owner) recorded there
 * for want of the right entry. Each is moved to where it belongs through its menu: the form of a correction, with
 * the right category picked. Its fuel details and its files stay with it: they hang on the expense, not on a document.
 */
export function OtherExpenses() {
  const t = useT();
  const list = useFresh(otherExpenses);
  const [currencies] = useLoaded(fetchCurrencies);
  const page = isLoaded(list.value) ? list.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  return (
    <section className="grid w-full grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("cash.tab.other")}>
      <p className="text-muted-foreground">{t("other.lead")}</p>
      <LoadState value={list.value} onRetry={list.reload} />
      {page !== null && page.expenses.length === 0 && <p className="text-muted-foreground">{t("other.empty")}</p>}
      {page !== null && page.expenses.length > 0 && Array.isArray(currencies) && (
        <>
          <p className="text-[14px] text-muted-foreground tabular-nums" data-total="other">
            {t("drivers.expenses.total", { count: page.totals.count, amount: dollars(t, page.totals.usdMinor) })}
          </p>
          <ExpenseList
            expenses={page.expenses}
            settings={page}
            currencies={known}
            showPlace
            // The list is the admin's alone, and he moves whatever waits in it: what a driver paid and what the cash desk paid.
            cashMenu
            label={t("cash.tab.other")}
            onChanged={(message) => {
              toast(message);
              list.refresh();
            }}
            onStale={list.refresh}
          />
        </>
      )}
    </section>
  );
}
