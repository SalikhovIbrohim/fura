import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  addCashExpense,
  addCashMoney,
  cancelCashDocument,
  changeCashExpense,
  errorTextKey,
  fetchCash,
  fetchCashHistory,
  fetchCashOperations,
  fetchCategories,
  fetchCurrencies,
  fetchTrip,
  fetchTrips,
  trucksApi,
  type Cash as CashDesk,
  type CashKind,
  type CashOperation,
  type Category,
  type Currency,
  type Fuel,
  type Load,
  type Trip,
} from "@/api";
import { amountToInput, dayAfter, dayProblem, formatAmount, magnitude, newId, parseAmount, pickableCategories } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { litersToInput, parseLiters } from "@/expenses";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText, momentText } from "@/rates";
import { localName, newestOnly } from "@/reference";
import { useSession } from "@/session";
import { OPEN_TRIP_STATUSES, parseOdometer, routeText } from "@/trips";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit, type Loaded } from "./reference/parts";

/** The window that is open: a form of a new operation, the correction of an expense, or the menu of an operation. */
type Open = null | { kind: "new"; of: CashKind } | { kind: "edit"; operation: CashOperation } | { kind: "menu"; operation: CashOperation };

export const isLoaded = <T extends object>(value: Loaded<T>): value is T => typeof value === "object" && value !== null;

/** The digits a currency has after the point; two while the list of currencies is not here (every currency in use has two). */
export const exponentOf = (currencies: readonly Currency[], code: string): number => currencies.find((currency) => currency.code === code)?.minorExponent ?? 2;

/**
 * Reads something when the screen opens and whenever it is asked to: `reload` shows "loading" meanwhile, `refresh`
 * keeps what is on the screen until the new answer is here (after an operation was recorded: the list must not blink).
 * Only the newest reading is shown; a failure of a quiet one leaves what was there.
 */
export function useFresh<T extends object>(fetcher: () => Promise<T>) {
  const { lost, refused } = useSession();
  const [value, setValue] = useState<Loaded<T>>(null);
  const [begin] = useState(newestOnly);
  const read = useCallback(
    (quiet: boolean) => {
      const newest = begin();
      if (!quiet) setValue(null);
      fetcher().then(
        (answer) => {
          if (newest()) setValue(answer);
        },
        (error: unknown) => {
          if (lost(error)) return;
          const shown = () => {
            if (!newest()) return;
            const text = errorTextKey(error) === "error.network" ? "reference.loadFailed" : errorTextKey(error);
            setValue((current) => (quiet && isLoaded(current) ? current : text));
          };
          const reread = refused(error);
          if (reread) void reread.then(shown);
          else shown();
        },
      );
    },
    [begin, fetcher, lost, refused],
  );
  useEffect(() => read(false), [read]);
  const reload = useCallback(() => read(false), [read]);
  const refresh = useCallback(() => read(true), [read]);
  return { value, setValue, reload, refresh };
}

/**
 * The cash desk of the owner: what is in it in every currency, the four things that are done with it (an expense, a
 * contribution, a withdrawal, the opening balance) and the list of what was done, newest first. Nothing here is typed
 * as free text: a date, a currency, an amount, and for an expense a category, what it is tied to and the truck. It is
 * the first tab of its section (CashSection.tsx), which gives it its width; the other tab is the drivers.
 */
export function Cash() {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const desk = useFresh(fetchCash);
  const [showHidden, setShowHidden] = useState(false);
  const firstPage = useCallback(() => fetchCashOperations({ hidden: showHidden }), [showHidden]);
  const list = useFresh(firstPage);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const known = Array.isArray(currencies) ? currencies : [];
  const cash = isLoaded(desk.value) ? desk.value : null;
  const ready = cash !== null && Array.isArray(currencies);
  const moved = cash?.balances.filter((balance) => balance.hasMovements) ?? [];

  /** An operation was recorded, corrected or cancelled: the window goes, and the desk and the list are read again. */
  function done(message: string) {
    setOpen(null);
    toast(message);
    desk.refresh();
    list.refresh();
  }

  /** A window that found the operation changed under it is closed by the person: what is on the screen is read again. */
  function closed() {
    setOpen(null);
  }

  async function more() {
    const page = list.value;
    if (!isLoaded(page) || page.nextBefore === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchCashOperations({ hidden: showHidden, before: page.nextBefore });
      list.setValue((current) => (isLoaded(current) && current === page ? { operations: [...current.operations, ...next.operations], nextBefore: next.nextBefore } : current));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setLoadingMore(false);
    }
  }

  const titleOf = (operation: CashOperation): string => operationTitle(operation, t, lang);

  return (
    <section className="grid w-full grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.cash")}>
      <LoadState value={desk.value} onRetry={desk.reload} />
      {cash !== null && (
        <>
          {moved.length === 0 ? (
            <p className="text-muted-foreground">{t("cash.empty")}</p>
          ) : (
            <ul className="grid gap-2" aria-label={t("cash.balance")}>
              {moved.map((balance) => {
                const currency = known.find((item) => item.code === balance.currency);
                return (
                  <li key={balance.currency} data-currency={balance.currency} className="glass-card flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-[22px] px-4 py-3">
                    <span className="grid gap-0.5">
                      <span className="flex items-center gap-2">
                        <span className="font-semibold">{balance.currency}</span>
                        {balance.negative && <Badge variant="destructive">{t("cash.negative")}</Badge>}
                      </span>
                      {currency && <span className="text-[13px] text-muted-foreground">{localName(currency, lang)}</span>}
                    </span>
                    <span className="ml-auto grid min-w-0 justify-items-end gap-0.5 text-right">
                      <span className={cn("text-[19px] leading-tight font-bold tabular-nums [overflow-wrap:anywhere]", balance.negative && "text-destructive")}>
                        {formatAmount(balance.amountMinor, exponentOf(known, balance.currency))}
                      </span>
                      {balance.currency !== "USD" && (
                        <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{t("cash.usd", { amount: formatAmount(balance.usdMinor, 2) })}</span>
                      )}
                    </span>
                  </li>
                );
              })}
              <li data-currency="total" className="glass-card grid gap-0.5 rounded-[22px] px-4 py-3">
                <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="font-semibold">{t("cash.total")}</span>
                  <span className={cn("ml-auto text-[19px] font-bold tabular-nums [overflow-wrap:anywhere]", cash.totalUsdMinor.startsWith("-") && "text-destructive")}>
                    {t("cash.usd", { amount: formatAmount(cash.totalUsdMinor, 2) })}
                  </span>
                </span>
                <span className="text-[13px] text-muted-foreground">{t("cash.totalHint")}</span>
              </li>
            </ul>
          )}
          {moved.some((balance) => balance.negative) && (
            <p className={alertVariants({ variant: "warning" })} role="status">
              {t("cash.negativeHint")}
            </p>
          )}
        </>
      )}

      <div className="grid grid-cols-2 gap-2" role="group" aria-label={t("cash.actions")}>
        <Button type="button" className="col-span-2" disabled={!ready} onClick={() => setOpen({ kind: "new", of: "cash_expense" })}>
          <Icon name="plus" size={18} />
          {t("cash.action.expense")}
        </Button>
        <Button type="button" variant="outline" disabled={!ready} onClick={() => setOpen({ kind: "new", of: "owner_contribution" })}>
          {t("cash.action.contribution")}
        </Button>
        <Button type="button" variant="outline" disabled={!ready} onClick={() => setOpen({ kind: "new", of: "owner_withdrawal" })}>
          {t("cash.action.withdrawal")}
        </Button>
        <Button type="button" variant="outline" className="col-span-2" disabled={!ready} onClick={() => setOpen({ kind: "new", of: "opening_balance" })}>
          {t("cash.action.opening")}
        </Button>
      </div>

      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="text-[17px]">{t("cash.operations")}</h3>
        <label className="flex cursor-pointer items-center gap-2.5 text-[15px] text-muted-foreground">
          <span>{t("cash.showHidden")}</span>
          <Switch checked={showHidden} onCheckedChange={setShowHidden} aria-label={t("cash.showHidden")} />
        </label>
      </div>

      <LoadState value={list.value} onRetry={list.reload} />
      {isLoaded(list.value) && list.value.operations.length === 0 && <p className="text-muted-foreground">{t("cash.noOperations")}</p>}
      {isLoaded(list.value) && list.value.operations.length > 0 && (
        <ul className={listClass}>
          {list.value.operations.map((operation) => (
            <OperationRow key={operation.id} operation={operation} title={titleOf(operation)} exponent={exponentOf(known, operation.currency)} onMenu={() => setOpen({ kind: "menu", operation })} />
          ))}
        </ul>
      )}
      {isLoaded(list.value) && list.value.nextBefore !== null && (
        <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
          {loadingMore ? t("cash.loadingMore") : t("cash.more")}
        </Button>
      )}

      <Dialog open={open !== null} onOpenChange={(next) => !next && closed()}>
        <DialogContent>
          {open?.kind === "new" && ready && <OperationForm kind={open.of} cash={cash} currencies={known} onDone={() => done(t("cash.saved"))} />}
          {open?.kind === "edit" && ready && <OperationForm kind="cash_expense" editing={open.operation} cash={cash} currencies={known} onDone={() => done(t("cash.changed"))} />}
          {open?.kind === "menu" && (
            <OperationMenu
              operation={open.operation}
              title={titleOf(open.operation)}
              exponent={exponentOf(known, open.operation.currency)}
              canEdit={ready}
              onEdit={() => setOpen({ kind: "edit", operation: open.operation })}
              onCancelled={() => done(t("cash.cancelled"))}
              onStale={() => {
                desk.refresh();
                list.refresh();
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

type Translate = ReturnType<typeof useT>;
type Lang = ReturnType<typeof useLang>;

/** A category as it is read: its own name, after the name of the category it is a subcategory of. */
export function categoryName(category: NonNullable<CashOperation["category"]>, lang: Lang): string {
  return category.parent === null ? localName(category, lang) : `${localName(category.parent, lang)} · ${localName(category, lang)}`;
}

/** What an operation is called: an expense by its category, the others by their kind, a reversal by what it cancels. */
function operationTitle(operation: CashOperation, t: Translate, lang: Lang): string {
  const kind = operation.kind === "reversal" ? operation.reverses?.kind : operation.kind;
  const name = kind === "cash_expense" && operation.category !== null ? categoryName(operation.category, lang) : t(`cash.kind.${kind ?? "cash_expense"}`);
  return operation.kind === "reversal" ? t("cash.kind.reversal", { what: name }) : name;
}

/** An amount with its sign and its currency: "+50 000.00 RUB", "−12 345.67 RUB". */
function signed(minor: string, exponent: number, currency: string): string {
  const text = formatAmount(minor, exponent);
  return `${minor.startsWith("-") || /^0*$/.test(minor) ? "" : "+"}${text}\u{A0}${currency}`;
}

/**
 * What an operation is about, in words. An expense: the trip by its number with its truck, the plate of the truck, or
 * "the company". A payment: the client it came from. An advance and a return from a wallet: the driver.
 */
function scopeText(operation: CashOperation, t: Translate): string | null {
  if (operation.client !== null) return operation.client.name;
  if (operation.driver !== null) return operation.driver.name;
  if (operation.trip !== null) return `${t("cash.tripOf", { number: operation.trip.number })}${operation.truck === null ? "" : ` · ${operation.truck.plate}`}`;
  if (operation.truck !== null) return operation.truck.plate;
  return operation.scope === "company" ? t("reference.scope.company") : null;
}

/** A row of the list: what it was, when, on what; how much in its currency and in dollars; and the button of its menu. */
function OperationRow({ operation, title, exponent, onMenu }: { operation: CashOperation; title: string; exponent: number; onMenu: () => void }) {
  const t = useT();
  const hidden = operation.hiddenAt !== null;
  const reversal = operation.kind === "reversal";
  const scope = scopeText(operation, t);
  const struck = hidden && "line-through decoration-1";
  return (
    <li className="flex items-center gap-2 py-3 pr-2 pl-4" data-operation={operation.id} data-hidden={hidden || undefined}>
      <span className={cn("grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1", (hidden || reversal) && "text-muted-foreground")}>
        {/* A long name takes the line to itself, and the amount goes under it. */}
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className={cn("min-w-0 font-semibold [overflow-wrap:break-word]", struck)}>{title}</span>
          <span className={cn("ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]", struck, !hidden && !reversal && !operation.amountMinor.startsWith("-") && "text-success")}>
            {signed(operation.amountMinor, exponent, operation.currency)}
          </span>
        </span>
        <span className="flex items-baseline justify-between gap-3 text-[13px] text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {dayText(operation.docDate)}
            {scope !== null && ` · ${scope}`}
          </span>
          {operation.currency !== "USD" && <span className={cn("flex-none whitespace-nowrap tabular-nums", struck)}>{t("cash.usd", { amount: formatAmount(operation.usdMinor, 2) })}</span>}
        </span>
        {hidden && <Badge variant="destructive">{t(operation.replacedBy === null ? "cash.status.cancelled" : "cash.status.corrected")}</Badge>}
      </span>
      {/* A reversal is the other half of a cancellation: everything about it is said by the operation it cancels. */}
      {reversal ? (
        <span aria-hidden="true" className="size-11 flex-none" />
      ) : (
        <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("cash.actionsOf", { name: title })} onClick={onMenu}>
          <Icon name="more" size={20} stroke={2.8} />
        </Button>
      )}
    </li>
  );
}

const FORM_TEXT = {
  opening_balance: { title: "cash.form.opening.title", lead: "cash.form.opening.lead" },
  owner_contribution: { title: "cash.form.contribution.title", lead: "cash.form.contribution.lead" },
  owner_withdrawal: { title: "cash.form.withdrawal.title", lead: "cash.form.withdrawal.lead" },
  cash_expense: { title: "cash.form.expense.title", lead: "cash.form.expense.lead" },
} as const satisfies Record<CashKind, { title: TextKey; lead: TextKey }>;

type Scope = "trip" | "truck" | "company";

type FormProps = {
  kind: CashKind;
  /** The expense being corrected; none for a new operation. */
  editing?: CashOperation;
  /** The server's "today" and the day the periods are closed through. */
  cash: Pick<CashDesk, "today" | "closedThrough">;
  currencies: readonly Currency[];
  /** The form was opened from the page of this trip: a new expense is an expense of it, and of nothing else. */
  presetTrip?: Pick<Trip, "id" | "number" | "truck" | "driver">;
  /** The litres and the odometer of the expense being corrected, when it has them (an expense a driver paid). */
  fuel?: Fuel | null;
  onDone: () => void;
};

/** The trips an expense may go to: those that are created or on the road. */
const fetchOpenTrips = (): Promise<Trip[]> => fetchTrips({ status: OPEN_TRIP_STATUSES, limit: 200 }).then((answer) => answer.trips);

/**
 * The form of an operation: the date, the currency and the amount, and for an expense what it is tied to (a trip, a
 * truck or the company), the category, and the load of the trip when the category asks for one (a dispatcher's
 * commission). The ids of the operation are made once, when the form opens: whatever is sent from it, however many
 * times, is one operation to the server.
 *
 * It also corrects an expense a driver paid from his wallet (`editing.kind` "driver_expense"): the same fields, and
 * the litres and the odometer when the category asks for them. Whose money it was is not a field: the expense stays
 * paid from the wallet of its driver. It may go to any category that is tied to where it is put, whoever picks that
 * category in a form of his own, and to a trip of that driver alone.
 */
export function OperationForm({ kind, editing, cash, currencies, presetTrip, fuel, onDone }: FormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [ids] = useState(() => ({ id: newId(), expenseId: newId() }));
  const expense = kind === "cash_expense";
  const wallet = editing?.kind === "driver_expense";
  const who = wallet ? "anyone" : "owner";
  // An expense of a closed period keeps its date on the screen; its correction is dated today by the server.
  const fromClosedPeriod = editing !== undefined && dayProblem(editing.docDate, cash.today, cash.closedThrough) === "closed";

  const [docDate, setDocDate] = useState(editing?.docDate ?? cash.today);
  const [currency, setCurrency] = useState(editing?.currency ?? currencies.find((item) => item.isActive)?.code ?? "");
  const [amount, setAmount] = useState(editing ? amountToInput(magnitude(editing.amountMinor), exponentOf(currencies, editing.currency)) : "");
  const [scope, setScope] = useState<Scope>(editing?.scope ?? (presetTrip ? "trip" : "truck"));
  const [truckId, setTruckId] = useState(editing?.truck && editing.trip === null ? String(editing.truck.id) : "");
  const [tripId, setTripId] = useState(editing?.trip ? String(editing.trip.id) : presetTrip ? String(presetTrip.id) : "");
  const [loadId, setLoadId] = useState(editing?.loadId ?? "");
  // The two lists of the category: the category, and its subcategory when it has any.
  const [categoryId, setCategoryId] = useState(editing?.category ? String(editing.category.parent?.id ?? editing.category.id) : "");
  const [subcategoryId, setSubcategoryId] = useState(editing?.category?.parent ? String(editing.category.id) : "");
  const [liters, setLiters] = useState(fuel ? litersToInput(fuel.litersMilli) : "");
  const [odometer, setOdometer] = useState(fuel ? String(fuel.odometerKm) : "");

  // What an expense is picked from: read when the form opens. The other forms need neither.
  const [tree] = useLoaded(expense ? fetchCategories : nothing);
  const [trucks] = useLoaded(expense ? trucksApi.fetch : nothing);
  const [trips] = useLoaded(expense && !presetTrip ? fetchOpenTrips : nothing);

  // The category the expense has is offered while the expense stays tied to what it was tied to, whatever has become
  // of the category since: the server lets an expense keep it.
  const kept = editing?.category && scope === editing.scope ? editing.category.id : null;
  const choices = useMemo(() => (Array.isArray(tree) ? pickableCategories(tree, who, scope, kept) : []), [tree, who, scope, kept]);
  const choice = choices.find((item) => String(item.category.id) === categoryId);
  // The leaf the expense goes to, once it is picked: it says whether the form asks for a load.
  const leaf: Category | undefined = choice && (choice.subcategories.length === 0 ? choice.category : choice.subcategories.find((sub) => String(sub.id) === subcategoryId));
  const wantsLoad = scope === "trip" && leaf?.hasLoadField === true;
  // Litres and an odometer are said of what a driver bought on the road, when its category asks for them.
  const wantsFuel = wallet && leaf?.hasFuelFields === true;
  // The loads of the trip, read when a load is asked for and again when another trip is picked.
  const loadsOf = useCallback((): Promise<Load[]> => (wantsLoad && tripId !== "" ? fetchTrip(Number(tripId)).then((detail) => detail.loads) : Promise.resolve([])), [wantsLoad, tripId]);
  const [loads] = useLoaded(loadsOf);
  const tripOptions = presetTrip
    ? []
    : [
        ...(Array.isArray(trips) ? trips : [])
          // An expense a driver paid goes to a trip of that driver alone.
          .filter((trip) => !wallet || trip.driver.id === editing?.driver?.id)
          .map((trip) => ({ value: String(trip.id), label: t("cash.tripOption", { number: trip.number, plate: trip.truck.plate, driver: trip.driver.name }) })),
        // The trip the expense is on stays in the list, though it may have been closed since.
        ...(editing?.trip && !(Array.isArray(trips) ? trips : []).some((trip) => trip.id === editing.trip?.id) ? [{ value: String(editing.trip.id), label: t("cash.tripOf", { number: editing.trip.number }) }] : []),
      ];
  const loadOptions = (Array.isArray(loads) ? loads : []).map((load) => ({
    value: load.id,
    label: `${routeText(load, lang)} · ${load.client.name} · ${formatAmount(load.amountMinor, exponentOf(currencies, load.currency))}\u{A0}${load.currency}`,
  }));
  const truckOptions = (Array.isArray(trucks) ? trucks : [])
    .filter((truck) => truck.isActive || truck.id === editing?.truck?.id)
    .map((truck) => ({ value: String(truck.id), label: truck.plate }));
  const currencyOptions = currencies
    .filter((item) => item.isActive || item.code === editing?.currency)
    .map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  function changeScope(next: Scope) {
    setScope(next);
    // A category that is not tied to the new choice does not stay picked.
    const keptNext = editing?.category && next === editing.scope ? editing.category.id : null;
    const still = Array.isArray(tree) && pickableCategories(tree, who, next, keptNext).find((item) => String(item.category.id) === categoryId);
    if (!still) setCategoryId("");
    if (!still || !still.subcategories.some((sub) => String(sub.id) === subcategoryId)) setSubcategoryId("");
  }

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (!fromClosedPeriod && dayProblem(docDate, cash.today, cash.closedThrough) !== null) return "cash.badDate";
      const picked = currencies.find((item) => item.code === currency);
      if (!picked) return "cash.badCurrency";
      const amountMinor = parseAmount(amount, picked.minorExponent);
      if (amountMinor === null) return "cash.badAmount";
      const money = { id: ids.id, docDate, currency, amountMinor };
      if (kind !== "cash_expense") return addCashMoney(kind, money).then(onDone);

      if (!choice) return "cash.badCategory";
      if (leaf === undefined) return "cash.badSubcategory";
      if (scope === "truck" && truckId === "") return "cash.badTruck";
      if (scope === "trip" && tripId === "") return "cash.badTrip";
      // A load the list does not have (the trip was changed after it was picked) is no load.
      const load = wantsLoad ? (loadOptions.find((option) => option.value === loadId)?.value ?? null) : null;
      if (wantsLoad && load === null) return "cash.badLoad";
      // The litres and the odometer: both, or neither (the expense then keeps those it has; the server says so when it has none).
      let figures: { litersMilli?: string; odometerKm?: number } = {};
      if (wantsFuel && (liters.trim() !== "" || odometer.trim() !== "")) {
        const litersMilli = parseLiters(liters);
        if (litersMilli === null) return "expense.badLiters";
        const km = parseOdometer(odometer);
        if (km === null || km === false) return "expense.badOdometer";
        figures = { litersMilli, odometerKm: km };
      }
      const input = { ...money, categoryId: leaf.id, scope, truckId: scope === "truck" ? Number(truckId) : null, tripId: scope === "trip" ? Number(tripId) : null, loadId: load };
      const sent = editing?.expenseId ? changeCashExpense(editing.expenseId, { ...input, ...figures }) : addCashExpense({ ...input, expenseId: ids.expenseId });
      return sent.then(onDone);
    });

  const text = FORM_TEXT[kind];
  return (
    <FormFrame
      title={t(wallet ? "expense.correct.title" : editing ? "cash.form.edit.title" : text.title)}
      lead={t(wallet ? "expense.correct.lead" : editing ? "cash.form.edit.lead" : text.lead)}
      submitLabel={t(editing ? "common.save" : "cash.form.submit")}
      state={state}
      onSubmit={submit}
    >
      {/* Whose money it was is not a field: a correction does not change it. */}
      {wallet && editing?.driver && (
        <Field label={t("expense.paidBy")}>
          <p className="text-base font-normal [overflow-wrap:anywhere]" data-driver={editing.driver.id}>
            {t("expense.paidBy.wallet", { name: editing.driver.name })}
          </p>
        </Field>
      )}
      <Label>
        {t("cash.field.date")}
        <Input
          type="date"
          name="docDate"
          required
          value={docDate}
          max={cash.today}
          min={cash.closedThrough === null || fromClosedPeriod ? undefined : dayAfter(cash.closedThrough)}
          disabled={fromClosedPeriod}
          onChange={(event) => setDocDate(event.target.value)}
        />
        {fromClosedPeriod && <span className="text-sm font-normal text-muted-foreground">{t("cash.closedHint")}</span>}
      </Label>

      {expense && (
        <>
          {presetTrip ? (
            <Field label={t("cash.field.trip")}>
              <p className="text-base font-normal [overflow-wrap:anywhere]" data-trip={presetTrip.id}>
                {t("cash.tripOption", { number: presetTrip.number, plate: presetTrip.truck.plate, driver: presetTrip.driver.name })}
              </p>
            </Field>
          ) : (
            <Field label={t("cash.field.scope")}>
              <Segmented
                label={t("cash.field.scope")}
                value={scope}
                onChange={changeScope}
                options={[
                  { value: "trip", label: t("reference.scope.trip") },
                  { value: "truck", label: t("reference.scope.truck") },
                  { value: "company", label: t("reference.scope.company") },
                ]}
              />
            </Field>
          )}
          {scope === "trip" && !presetTrip && (
            <Field label={t("cash.field.trip")}>
              <Select name="tripId" aria-label={t("cash.field.trip")} value={tripId} onChange={setTripId} options={tripOptions} disabled={!Array.isArray(trips)} />
              {Array.isArray(trips) && tripOptions.length === 0 && <Notice>{t("cash.noTrips")}</Notice>}
            </Field>
          )}
          {scope === "truck" && (
            <Field label={t("cash.field.truck")}>
              <Select name="truckId" aria-label={t("cash.field.truck")} value={truckId} onChange={setTruckId} options={truckOptions} disabled={!Array.isArray(trucks)} />
              {Array.isArray(trucks) && truckOptions.length === 0 && <Notice>{t("cash.noTrucks")}</Notice>}
            </Field>
          )}
          <Field label={t("cash.field.category")}>
            <Select
              name="categoryId"
              aria-label={t("cash.field.category")}
              value={categoryId}
              onChange={(next) => {
                setCategoryId(next);
                setSubcategoryId("");
              }}
              options={choices.map((item) => ({ value: String(item.category.id), label: localName(item.category, lang) }))}
              disabled={!Array.isArray(tree)}
            />
            {Array.isArray(tree) && choices.length === 0 && <Notice>{t("cash.noCategories")}</Notice>}
          </Field>
          {choice && choice.subcategories.length > 0 && (
            <Field label={t("cash.field.subcategory")}>
              <Select
                name="subcategoryId"
                aria-label={t("cash.field.subcategory")}
                value={subcategoryId}
                onChange={setSubcategoryId}
                options={choice.subcategories.map((sub) => ({ value: String(sub.id), label: localName(sub, lang) }))}
              />
            </Field>
          )}
          {wantsLoad && tripId !== "" && (
            <Field label={t("cash.field.load")}>
              <Select name="loadId" aria-label={t("cash.field.load")} value={loadId} onChange={setLoadId} options={loadOptions} disabled={!Array.isArray(loads)} />
              {Array.isArray(loads) && loadOptions.length === 0 && <Notice>{t("cash.noLoads")}</Notice>}
            </Field>
          )}
          {wantsFuel && (
            <>
              <Label>
                {t("expense.field.liters")}
                <Input name="liters" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={12} value={liters} onChange={(event) => setLiters(event.target.value)} />
              </Label>
              <Label>
                {t("expense.field.odometer")}
                <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" placeholder="0" maxLength={12} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
                {!fuel && <span className="text-sm font-normal text-muted-foreground">{t("expense.fuelHint")}</span>}
              </Label>
            </>
          )}
          {[tree, trucks, trips, loads].some((list) => typeof list === "string") && (
            <p className={alertVariants({ variant: "destructive" })} role="alert">
              {t([tree, trucks, trips, loads].find((list) => typeof list === "string") as TextKey)}
            </p>
          )}
        </>
      )}

      <Field label={t("cash.field.currency")}>
        <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={currencyOptions} />
      </Field>
      <Label>
        {currency === "" ? t("cash.field.amount") : t("cash.field.amountIn", { currency })}
        <Input
          name="amount"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          enterKeyHint="done"
          placeholder="0"
          maxLength={32}
          required
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
      </Label>
    </FormFrame>
  );
}

/** For a form that reads nothing: an answer at once. */
const nothing = (): Promise<never[]> => Promise.resolve([]);

function Notice({ children }: { children: ReactNode }) {
  return <p className="text-sm font-normal text-muted-foreground">{children}</p>;
}

type MenuProps = {
  operation: CashOperation;
  title: string;
  exponent: number;
  canEdit: boolean;
  onEdit: () => void;
  onCancelled: () => void;
  /** The operation turned out to be changed already: what is on the screen behind the window is out of date. */
  onStale: () => void;
};

/**
 * The menu of an operation: what it is, and what can be done with it. An expense that stands can be corrected (a
 * payment of a client is corrected on the page of that client, in the section of debts; an advance on the page of
 * its driver, in the other tab); any operation that stands can be cancelled, after a second step that asks (on the
 * page itself: no window of the browser), an advance only while its driver has not confirmed it; every operation
 * shows its history.
 */
function OperationMenu({ operation, title, exponent, canEdit, onEdit, onCancelled, onStale }: MenuProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const stands = operation.hiddenAt === null;
  const scope = scopeText(operation, t);

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancelCashDocument(operation.id);
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // Somebody was quicker: the list behind this window is read again.
      if (errorTextKey(caught) === "error.already_hidden") onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <OperationHistory operation={operation} exponent={exponent} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t("cash.confirm.title")}</DialogTitle>
        <DialogDescription>{t("cash.confirm.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{title}</span>
          <span className="text-muted-foreground tabular-nums">
            {dayText(operation.docDate)} · {signed(operation.amountMinor, exponent, operation.currency)}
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
    <div className="grid gap-4">
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("cash.detail.date")}>{dayText(operation.docDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{signed(operation.amountMinor, exponent, operation.currency)}</Fact>
        {operation.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{t("cash.usd", { amount: formatAmount(operation.usdMinor, 2) })}</Fact>}
        {scope !== null && <Fact name={t("cash.detail.scope")}>{scope}</Fact>}
        <Fact name={t("cash.detail.by")}>
          {operation.createdBy ?? t("cash.system")}, {momentText(operation.createdAt)}
        </Fact>
      </dl>
      {!stands && <Badge variant="destructive">{t(operation.replacedBy === null ? "cash.status.cancelled" : "cash.status.corrected")}</Badge>}
      {stands && operation.advanceId !== null && <p className="text-sm text-muted-foreground">{t("cash.menu.advanceHint")}</p>}
      <div className="grid gap-2">
        {stands && operation.expenseId !== null && (
          <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onEdit}>
            <Icon name="edit" size={18} />
            {t("cash.menu.edit")}
          </Button>
        )}
        <Button type="button" variant="outline" className="justify-start" onClick={() => setStep("history")}>
          <Icon name="history" size={18} />
          {t("cash.menu.history")}
        </Button>
        {stands && (
          <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
            <Icon name="x" size={18} />
            {t("cash.menu.cancel")}
          </Button>
        )}
      </div>
    </div>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

/** The versions of an operation, the earliest first: what each said, who wrote it and when, and what became of it. */
function OperationHistory({ operation, exponent, onBack }: { operation: CashOperation; exponent: number; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const fetcher = useCallback(() => fetchCashHistory(operation.id), [operation.id]);
  const [versions, , reload] = useLoaded(fetcher);
  const by = (name: string | null) => name ?? t("cash.system");
  return (
    <div className="grid gap-4">
      <DialogTitle>{t("cash.history.title")}</DialogTitle>
      <DialogDescription>{t("cash.history.lead")}</DialogDescription>
      <LoadState value={versions} onRetry={reload} />
      {Array.isArray(versions) && (
        <ol className={listClass}>
          {versions.map((version: CashOperation, index) => {
            const scope = scopeText(version, t);
            return (
              <li key={version.id} className="grid gap-1 px-4 py-3" data-version={version.id}>
                <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-[13px] font-semibold tracking-wide text-muted-foreground uppercase">{t("cash.history.version", { number: index + 1 })}</span>
                  <span className={cn("font-semibold whitespace-nowrap tabular-nums", version.hiddenAt !== null && "text-muted-foreground line-through decoration-1")}>
                    {signed(version.amountMinor, exponent, version.currency)}
                  </span>
                </span>
                <span className="[overflow-wrap:anywhere]">
                  {operationTitle(version, t, lang)}
                  {scope !== null && ` · ${scope}`} · {dayText(version.docDate)}
                </span>
                <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{t("cash.history.created", { name: by(version.createdBy), date: momentText(version.createdAt) })}</span>
                {version.hiddenAt === null ? (
                  <Badge variant="secondary">{t("cash.history.current")}</Badge>
                ) : (
                  <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                    {t(version.replacedBy === null ? "cash.history.cancelled" : "cash.history.corrected", { name: by(version.hiddenBy), date: momentText(version.hiddenAt) })}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <Button type="button" variant="outline" onClick={onBack}>
        {t("cash.menu.back")}
      </Button>
    </div>
  );
}
