import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  changeCashExpense,
  errorTextKey,
  fetchCategories,
  fetchTrip,
  fetchTrips,
  trucksApi,
  type Cash as CashDesk,
  type CashOperation,
  type Category,
  type Currency,
  type Fuel,
  type Load,
  type Trip,
  addForgottenExpense,
} from "@/api";
import { amountToInput, dayAfter, dayProblem, formatAmount, magnitude, newId, parseAmount, pickableCategories } from "@/cash";
import { alertVariants } from "@/components/ui/alert";
import { litersToInput, parseLiters } from "@/expenses";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { localName, newestOnly } from "@/reference";
import { useSession } from "@/session";
import { OPEN_TRIP_STATUSES, parseOdometer, routeText } from "@/trips";
import { Field, FormFrame, useLoaded, useSubmit, type Loaded } from "./reference/parts";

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

type Translate = ReturnType<typeof useT>;
type Lang = ReturnType<typeof useLang>;

/** A category as it is read: its own name, after the name of the category it is a subcategory of. */
export function categoryName(category: NonNullable<CashOperation["category"]>, lang: Lang): string {
  return category.parent === null ? localName(category, lang) : `${localName(category.parent, lang)} · ${localName(category, lang)}`;
}

/** What an operation is called: an expense by its category, the others by their kind, a reversal by what it cancels. */
export function operationTitle(operation: CashOperation, t: Translate, lang: Lang): string {
  const kind = operation.kind === "reversal" ? operation.reverses?.kind : operation.kind;
  const name = (kind === "cash_expense" || kind === "truck_paper") && operation.category !== null ? categoryName(operation.category, lang) : t(`cash.kind.${kind ?? "cash_expense"}`);
  return operation.kind === "reversal" ? t("cash.kind.reversal", { what: name }) : name;
}

/**
 * What an operation is about, in words. An expense: the trip by its number with its truck, the plate of the truck, or
 * "the company". A payment: the client it came from. An advance and a return from a wallet: the driver.
 */
export function scopeText(operation: CashOperation, t: Translate): string | null {
  if (operation.client !== null) return operation.client.name;
  if (operation.driver !== null) return operation.driver.name;
  if (operation.trip !== null) return `${t("cash.tripOf", { number: operation.trip.number })}${operation.truck === null ? "" : ` · ${operation.truck.plate}`}`;
  if (operation.truck !== null) return operation.truck.plate;
  return operation.scope === "company" ? t("reference.scope.company") : null;
}

type Scope = "trip" | "truck" | "company";

type FormProps = {
  /** The expense being corrected; none when a forgotten one is written. */
  editing?: CashOperation;
  /** The server's "today" and the day the periods are closed through. */
  cash: Pick<CashDesk, "today" | "closedThrough">;
  currencies: readonly Currency[];
  /** The form was opened from the page of this trip: a new expense is an expense of it, and of nothing else. */
  presetTrip?: Pick<Trip, "id" | "number" | "truck" | "driver">;
  /** The litres and the odometer of the expense being corrected, when it has them (an expense a driver paid). */
  fuel?: Fuel | null;
  /**
   * The admin records an expense the driver of `presetTrip` paid from his wallet and forgot to enter: a new expense
   * of that wallet on that trip, not of the cash desk. The category may be any that is tied to trips, and the litres
   * and the odometer are asked when it has the fuel fields.
   */
  forgotten?: boolean;
  onDone: () => void;
};

/** The trips an expense may go to: those that are created or on the road. */
const fetchOpenTrips = (): Promise<Trip[]> => fetchTrips({ status: OPEN_TRIP_STATUSES, limit: 200 }).then((answer) => answer.trips);

/**
 * The correction of an expense, and the writing of one a driver forgot: the date, the currency, the amount, what it is
 * tied to (a trip, a truck or the company), the category, and the load of the trip when the category asks for one (a
 * dispatcher's commission). The ids are made once, when the form opens: sent twice, written once.
 *
 * An expense a driver paid from his wallet (`editing.kind` "driver_expense") has the litres and the odometer too, when
 * the category asks for them. Whose money it was is not a field: the expense stays paid from the wallet of its driver.
 * It may go to any category that is tied to where it is put, and to a trip of that driver alone.
 */
export function OperationForm({ editing, cash, currencies, presetTrip, fuel, forgotten = false, onDone }: FormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [ids] = useState(() => ({ id: newId(), expenseId: newId() }));
  const wallet = editing?.kind === "driver_expense" || forgotten;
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

  // What an expense is picked from: read when the form opens.
  const [tree] = useLoaded(fetchCategories);
  const [trucks] = useLoaded(trucksApi.fetch);
  const [trips] = useLoaded(presetTrip ? nothing : fetchOpenTrips);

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
      if (forgotten && presetTrip) {
        // The litres and the odometer are part of a fuel expense from the start: both, when the category asks.
        if (wantsFuel && figures.litersMilli === undefined) return "expense.badLiters";
        return addForgottenExpense(presetTrip.id, { id: ids.expenseId, documentId: ids.id, categoryId: leaf.id, docDate, currency, amountMinor, ...figures, ...(load === null ? {} : { loadId: load }) }).then(onDone);
      }
      const input = { ...money, categoryId: leaf.id, scope, truckId: scope === "truck" ? Number(truckId) : null, tripId: scope === "trip" ? Number(tripId) : null, loadId: load };
      // A new expense of a desk is written by the form of the desk (owner/cash-forms.tsx): here one is corrected.
      return changeCashExpense(editing!.expenseId!, { ...input, ...figures }).then(onDone);
    });

  return (
    <FormFrame
      title={t(forgotten ? "trips.forgotten.title" : wallet ? "expense.correct.title" : "cash.form.edit.title")}
      lead={forgotten ? t("trips.forgotten.lead", { name: presetTrip?.driver.name ?? "" }) : t(wallet ? "expense.correct.lead" : "cash.form.edit.lead")}
      submitLabel={t(forgotten ? "trips.forgotten.submit" : "common.save")}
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
                {!fuel && !forgotten && <span className="text-sm font-normal text-muted-foreground">{t("expense.fuelHint")}</span>}
              </Label>
            </>
          )}
          {[tree, trucks, trips, loads].some((list) => typeof list === "string") && (
            <p className={alertVariants({ variant: "destructive" })} role="alert">
              {t([tree, trucks, trips, loads].find((list) => typeof list === "string") as TextKey)}
            </p>
          )}
      </>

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
