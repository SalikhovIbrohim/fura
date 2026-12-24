import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  addLoad,
  cancelLoad,
  changeLoad,
  changeTrip,
  citiesApi,
  clientsApi,
  closeTrip,
  confirmTrip,
  correctTripSalary,
  createTrip,
  driversApi,
  errorTextKey,
  fetchCurrencies,
  fetchTrip,
  fetchTrips,
  isApiError,
  startTrip,
  trucksApi,
  type Currency,
  type Load,
  type PaymentStatus,
  type Trip,
  type TripDetail,
  type TripInput,
  type TripStatus,
  type TripTotals,
} from "@/api";
import { amountToInput, dayAfter, dayProblem, formatAmount, newId, parseAmount } from "@/cash";
import { distanceKm, endReading, filterStatuses, mayWriteTrip, TRIP_FILTERS, waitingFirst, type TripFilter } from "@/closing";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { tripExpensesHint } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { centsToDollars, dollarsToCents } from "@/money";
import { dayText } from "@/rates";
import { changesOf, localName } from "@/reference";
import { money } from "@/wallet";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { freeDrivers, freeTrucks, isOpenTrip, loadChange, parseOdometer, parseTripNumber, routeText, toneOf } from "@/trips";
import { categoryName, exponentOf, isLoaded, OperationForm, useFresh } from "./Cash";
import { AdvanceForm } from "./Drivers";
import { ExchangeList, ExpenseList } from "./Spending";
import { HistoryButton, HistoryView } from "./History";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * The trips of the company: the list, and the page of the trip that is open. A trip is created here, sent on its
 * way, and given its loads; its expenses from the cash desk are added from its page, and so is an advance to its
 * driver. Nothing is typed as free text:
 * everything a person picks comes from the reference lists.
 */
export function Trips() {
  // A link of the bot opens the page it names (trip-<id>); the way back leads to the list, as from any other page.
  const { target, clearTarget } = useSession();
  const [openId, setOpenId] = useState<number | null>(() => (target?.kind === "trip" ? target.id : null));
  useEffect(() => {
    if (target?.kind === "trip" || target?.kind === "build") clearTarget();
  }, [target, clearTarget]);
  // The first screen and the page of a truck ask for a new trip of it: the list opens with the form over it.
  const [buildFor, setBuildFor] = useState<number | null>(() => (target?.kind === "build" ? target.id : null));
  const back = useCallback(() => {
    setOpenId(null);
    window.scrollTo(0, 0);
  }, []);
  const open = useCallback((id: number) => {
    setOpenId(id);
    window.scrollTo(0, 0);
  }, []);
  return openId === null ? <TripList buildFor={buildFor} onBuilt={() => setBuildFor(null)} onOpen={open} /> : <TripPage id={openId} onBack={back} />;
}

// The one that asks something of the owner stands out: a trip its driver has closed waits for his confirmation.
const STATUS_BADGE: Record<TripStatus, "default" | "secondary" | "outline"> = { created: "outline", in_transit: "secondary", closed_by_driver: "default", confirmed: "outline" };

function StatusBadge({ status }: { status: TripStatus }) {
  const t = useT();
  return (
    <Badge variant={STATUS_BADGE[status]} data-status={status}>
      {t(`trips.status.${status}`)}
    </Badge>
  );
}

/** US cents as dollars to read, with the sign of a loss: "5 170.16 $", "−50.00 $". */
function Dollars({ minor, strong = false, toned = false }: { minor: string; strong?: boolean; toned?: boolean }) {
  const t = useT();
  const tone = toneOf(minor);
  return (
    <span className={cn("whitespace-nowrap tabular-nums", strong && "font-bold", toned && tone === "loss" && "text-destructive", toned && tone === "gain" && "text-success")}>
      {t("cash.usd", { amount: formatAmount(minor, 2) })}
    </span>
  );
}

const FILTER_TEXT = {
  closed_by_driver: "trips.filter.waiting",
  all: "trips.filter.all",
  in_transit: "trips.filter.in_transit",
  created: "trips.filter.created",
  confirmed: "trips.filter.confirmed",
} as const satisfies Record<TripFilter, TextKey>;

/** The trips their drivers have closed, which wait for the owner: all of them, read apart from the page of the list. */
const fetchWaiting = (): Promise<Trip[]> => fetchTrips({ status: ["closed_by_driver"], limit: 200 }).then((answer) => answer.trips);

/**
 * The list of trips, newest first: the number, the truck, the driver, the status and the profit of each. The trips
 * that wait for a confirmation come first, and the first chip of the filter shows them alone, with their number on it.
 */
function TripList({ buildFor, onBuilt, onOpen }: { buildFor: number | null; onBuilt: () => void; onOpen: (id: number) => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [filter, setFilter] = useState<TripFilter>("all");
  const firstPage = useCallback(() => fetchTrips({ status: filterStatuses(filter) }), [filter]);
  const list = useFresh(firstPage);
  const [waiting] = useLoaded(fetchWaiting);
  const [creating, setCreating] = useState(buildFor !== null);
  const [loadingMore, setLoadingMore] = useState(false);
  const page = isLoaded(list.value) ? list.value : null;
  const waitingTrips = Array.isArray(waiting) ? waiting : [];
  const shown = page === null ? [] : filter === "all" ? waitingFirst(waitingTrips, page.trips) : page.trips;

  async function more() {
    if (page === null || page.nextBefore === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchTrips({ status: filterStatuses(filter), before: page.nextBefore });
      list.setValue((current) => (isLoaded(current) && current === page ? { ...next, trips: [...current.trips, ...next.trips] } : current));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.trips")}>
      <Button type="button" disabled={page === null} onClick={() => setCreating(true)}>
        <Icon name="plus" size={18} />
        {t("trips.new")}
      </Button>
      {/* The chips wrap: nothing here is wider than the page. */}
      <div className="flex flex-wrap gap-2" role="group" aria-label={t("trips.filter")}>
        {TRIP_FILTERS.map((item) => {
          const label = t(FILTER_TEXT[item]);
          const count = item === "closed_by_driver" ? waitingTrips.length : 0;
          return (
            <button
              key={item}
              type="button"
              aria-pressed={filter === item}
              data-filter={item}
              data-count={item === "closed_by_driver" ? count : undefined}
              className={cn(
                "min-h-[40px] cursor-pointer rounded-full border px-3.5 text-[15px] font-semibold transition-[background-color,color] duration-200",
                filter === item ? "border-primary bg-primary text-primary-foreground" : count > 0 ? "border-primary/50 bg-primary/10 text-primary" : "border-input-edge bg-muted text-muted-foreground",
              )}
              onClick={() => setFilter(item)}
            >
              {count > 0 ? t("trips.filter.count", { label, count }) : label}
            </button>
          );
        })}
      </div>

      <LoadState value={list.value} onRetry={list.reload} />
      {page !== null && shown.length === 0 && <p className="text-muted-foreground">{t(filter === "all" ? "trips.empty" : filter === "closed_by_driver" ? "trips.waiting.empty" : "trips.emptyFiltered")}</p>}
      {page !== null && shown.length > 0 && (
        <ul className={listClass}>
          {shown.map((trip) => (
            <li key={trip.id} data-trip={trip.id} data-status={trip.status}>
              <button type="button" className="grid w-full cursor-pointer gap-1 px-4 py-3 text-left -outline-offset-2 active:bg-muted" onClick={() => onOpen(trip.id)}>
                <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="font-semibold">{t("trips.title", { number: trip.number })}</span>
                  <StatusBadge status={trip.status} />
                </span>
                <span className="text-[14px] text-muted-foreground [overflow-wrap:anywhere]">
                  {trip.truck.plate} · {trip.driver.name}
                </span>
                <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-[14px]">
                  <span className="text-muted-foreground">{t("trips.loadsCount", { count: trip.loadsCount })}</span>
                  <span className="ml-auto">
                    <span className="text-muted-foreground">{t("trips.profit")}: </span>
                    <Dollars minor={trip.totals.profitUsdMinor} strong toned />
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {page !== null && page.nextBefore !== null && (
        <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
          {loadingMore ? t("cash.loadingMore") : t("cash.more")}
        </Button>
      )}

      <Dialog
        open={creating}
        onOpenChange={(next) => {
          if (next) return;
          setCreating(false);
          onBuilt();
        }}
      >
        <DialogContent>
          {creating && page !== null && (
            <TripForm
              nextNumber={page.nextNumber}
              presetTruckId={buildFor ?? undefined}
              onDone={(trip) => {
                setCreating(false);
                onBuilt();
                toast(t("trips.created"));
                onOpen(trip.id);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** The trips on the road: their trucks and drivers are busy. */
const fetchInTransit = (): Promise<Trip[]> => fetchTrips({ status: ["in_transit"], limit: 200 }).then((answer) => answer.trips);

function Notice({ children }: { children: ReactNode }) {
  return <p className="text-sm font-normal text-muted-foreground">{children}</p>;
}

/** The first of the lists that did not load, as the text to show; null when all of them did (or are still loading). */
const failed = (...lists: unknown[]): TextKey | null => (lists.find((list) => typeof list === "string") as TextKey | undefined) ?? null;

/** The fields of a trip a person fills in when it is created; the reading at its end comes with its closing. */
type Fields = Required<Omit<TripInput, "odometerEndKm">>;

type TripFormProps = {
  /** The trip being changed; none for a new one. */
  editing?: Trip;
  /** What a new trip would be numbered; null when the numbers have run up to the largest a trip may have. */
  nextNumber?: number | null;
  /** The truck a new trip was asked for. */
  presetTruckId?: number;
  onDone: (trip: Trip) => void;
};

/**
 * The form of a trip: the truck and the driver (those in use that are not on the road), the salary in dollars (put
 * in from the driver's card when the driver is picked), the odometer and the number. A trip that has started keeps
 * its truck and its driver: the two lists are then locked.
 */
function TripForm({ editing, nextNumber, presetTruckId, onDone }: TripFormProps) {
  const t = useT();
  const { me } = useSession();
  const state = useSubmit();
  const [trucks] = useLoaded(trucksApi.fetch);
  const [drivers] = useLoaded(driversApi.fetch);
  const [inTransit] = useLoaded(fetchInTransit);
  const [truckId, setTruckId] = useState(editing ? String(editing.truck.id) : presetTruckId !== undefined ? String(presetTruckId) : "");
  const [driverId, setDriverId] = useState(editing ? String(editing.driver.id) : "");
  const [salary, setSalary] = useState(editing ? centsToDollars(Number(editing.salaryMinor)) : "");
  const [odometer, setOdometer] = useState(editing?.odometerStartKm == null ? "" : String(editing.odometerStartKm));
  const [number, setNumber] = useState(String(editing?.number ?? nextNumber ?? ""));
  // The reading the trip was closed with is the admin's to correct, while the trip waits to be confirmed.
  const endShown = editing !== undefined && editing.status === "closed_by_driver" && me.role === "admin";
  const [odometerEnd, setOdometerEnd] = useState(editing?.odometerEndKm == null ? "" : String(editing.odometerEndKm));

  const crewFixed = editing !== undefined && editing.status !== "created";
  const ready = Array.isArray(trucks) && Array.isArray(drivers) && Array.isArray(inTransit);
  // A trip that is not on the road takes a truck and a driver that are free now; what it has already stays offered.
  const busy = Array.isArray(inTransit) ? inTransit.filter((trip) => trip.id !== editing?.id) : [];
  const truckOptions = (crewFixed && editing ? [editing.truck] : freeTrucks(Array.isArray(trucks) ? trucks : [], busy, editing?.truck.id ?? null)).map((truck) => ({ value: String(truck.id), label: truck.plate }));
  const driverList = Array.isArray(drivers) ? drivers : [];
  const driverOptions = (crewFixed && editing ? [editing.driver] : freeDrivers(driverList, busy, editing?.driver.id ?? null)).map((driver) => ({ value: String(driver.id), label: driver.name }));

  function pickDriver(next: string) {
    // The salary is the owner's to say when he confirms the trip (docs/spec.md, section 17): the card proposes none.
    setDriverId(next);
  }

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (truckId === "") return "trips.badTruck";
      if (driverId === "") return "trips.badDriver";
      const cents = dollarsToCents(salary);
      if (cents === null) return "trips.badSalary";
      const km = parseOdometer(odometer);
      if (km === false) return "trips.badOdometer";
      const tripNumber = parseTripNumber(number);
      if (tripNumber === false) return "trips.badNumber";
      // A number, but above the largest a trip may have: the limit is what the person is told.
      if (tripNumber === "limit") return "trips.numberLimit";
      const input: Fields = { truckId: Number(truckId), driverId: Number(driverId), number: tripNumber, salaryMinor: String(cents), odometerStartKm: km };
      if (!editing) return createTrip(input).then(onDone);
      // Only what was changed is sent: a trip on the road is not asked to change its truck to the one it has.
      const before: Fields = { truckId: editing.truck.id, driverId: editing.driver.id, number: editing.number, salaryMinor: editing.salaryMinor, odometerStartKm: editing.odometerStartKm };
      const changed: Partial<TripInput> = changesOf(before, input) ?? {};
      if (endShown) {
        const end = endReading(odometerEnd, km);
        if (typeof end !== "number") return "trips.badOdometerEnd";
        if (end !== editing.odometerEndKm) changed.odometerEndKm = end;
      }
      return Object.keys(changed).length === 0 ? Promise.resolve(onDone(editing)) : changeTrip(editing.id, changed).then(onDone);
    });

  const problem = failed(trucks, drivers, inTransit);
  return (
    <FormFrame title={t(editing ? "trips.edit" : "trips.new")} lead={t(editing ? "trips.edit.lead" : "trips.form.lead")} submitLabel={t(editing ? "common.save" : "trips.form.submit")} state={state} onSubmit={submit}>
      <Field label={t("trips.field.truck")}>
        <Select name="truckId" aria-label={t("trips.field.truck")} value={truckId} onChange={setTruckId} options={truckOptions} disabled={!ready || crewFixed} />
        {ready && truckOptions.length === 0 && <Notice>{t("trips.noTrucks")}</Notice>}
      </Field>
      <Field label={t("trips.field.driver")}>
        <Select name="driverId" aria-label={t("trips.field.driver")} value={driverId} onChange={pickDriver} options={driverOptions} disabled={!ready || crewFixed} />
        {ready && driverOptions.length === 0 && <Notice>{t("trips.noDrivers")}</Notice>}
      </Field>
      {problem && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(problem)}
        </p>
      )}
      <Label>
        {t("trips.field.salary")}
        <Input name="salary" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={16} required value={salary} onChange={(event) => setSalary(event.target.value)} />
        <span className="text-sm font-normal text-muted-foreground">{t("trips.field.salaryHint")}</span>
      </Label>
      <Label>
        {t("trips.field.odometer")}
        <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" maxLength={12} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
        <span className="text-sm font-normal text-muted-foreground">{t("trips.field.odometerHint")}</span>
      </Label>
      {endShown && (
        <Label>
          {t("trips.field.odometerEnd")}
          <Input name="odometerEnd" type="text" inputMode="numeric" autoComplete="off" maxLength={12} required value={odometerEnd} onChange={(event) => setOdometerEnd(event.target.value)} />
        </Label>
      )}
      <Label>
        {t("trips.field.number")}
        <Input name="number" type="text" inputMode="numeric" autoComplete="off" maxLength={9} required value={number} onChange={(event) => setNumber(event.target.value)} />
        {!editing && nextNumber === null && <span className="text-sm font-normal text-muted-foreground">{t("trips.numbersUsedUp")}</span>}
      </Label>
    </FormFrame>
  );
}

/** The window that is open on the page of a trip. */
type Open = null | { kind: "start" } | { kind: "edit" } | { kind: "load"; load?: Load } | { kind: "menu"; load: Load } | { kind: "expense" } | { kind: "advance" } | { kind: "close" } | { kind: "salary" } | { kind: "history" } | { kind: "forgotten" };

/**
 * The page of a trip: who drives what and where the trip stands, what it earned and spent, its loads and its
 * expenses. Every figure comes from the server, which counts it from the journal.
 *
 * The end of a trip is here too. One on the road can be closed for its driver, who cannot do it himself. One its
 * driver has closed shows what the owner checks (the expenses that wait for a proof, the advances that are not
 * confirmed, the wallet of the driver, the salary) and is confirmed, after a second step that asks. From the closing
 * on, the loads and the expenses are the admin's to correct; so is the salary of a confirmed trip.
 */
function TripPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const { me } = useSession();
  const fetcher = useCallback(() => fetchTrip(id), [id]);
  const page = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  // Inside Telegram its own back button leads to the list.
  useTelegramBackButton(onBack);

  const detail = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = detail !== null && Array.isArray(currencies);
  // An advance names an open trip only; the loads and the expenses are written by whoever may still write into the trip.
  const tripOpen = detail !== null && isOpenTrip(detail.trip.status);
  const editable = detail !== null && mayWriteTrip(detail.trip.status, me.role);
  const admin = me.role === "admin";
  const distance = detail === null ? null : distanceKm(detail.trip);

  /** Something of the trip was written: the window goes, and the page is read again. */
  function done(message: string) {
    setOpen(null);
    toast(message);
    page.refresh();
  }

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={detail ? t("trips.title", { number: detail.trip.number }) : t("section.trips")}>
      {/* Inside Telegram its own back button takes the place of this one. */}
      <button type="button" className="-ml-1 flex w-fit cursor-pointer items-center gap-1 rounded-md text-[15px] font-semibold text-muted-foreground [.tg-app_&]:hidden" onClick={onBack}>
        <Icon name="chevronLeft" size={18} stroke={2.2} />
        {t("trips.back")}
      </button>
      <LoadState value={page.value} onRetry={page.reload} />
      {detail !== null && (
        <>
          <div className="glass-card grid gap-3 rounded-[26px] px-4 py-4" data-trip={detail.trip.id}>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
              <h3 className="text-[22px] leading-tight">{t("trips.title", { number: detail.trip.number })}</h3>
              <StatusBadge status={detail.trip.status} />
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
              <Fact name={t("trips.detail.truck")}>{detail.trip.truck.plate}</Fact>
              <Fact name={t("trips.detail.driver")}>{detail.trip.driver.name}</Fact>
              <Fact name={t("trips.detail.salary")}>
                <Dollars minor={detail.trip.salaryMinor} />
              </Fact>
              {detail.trip.startedOn !== null && <Fact name={t("trips.detail.startedOn")}>{dayText(detail.trip.startedOn)}</Fact>}
              {detail.trip.odometerStartKm !== null && <Fact name={t("trips.detail.odometer")}>{t("trips.km", { value: formatAmount(String(detail.trip.odometerStartKm), 0) })}</Fact>}
              {detail.trip.odometerEndKm !== null && <Fact name={t("trips.detail.odometerEnd")}>{t("trips.km", { value: formatAmount(String(detail.trip.odometerEndKm), 0) })}</Fact>}
              {distance !== null && <Fact name={t("trips.detail.distance")}>{t("trips.km", { value: formatAmount(String(distance), 0) })}</Fact>}
              {detail.trip.closedAt !== null && <Fact name={t("trips.detail.closed")}>{whenAndWho(t, detail.trip.closedAt, detail.closing.closedBy)}</Fact>}
              {detail.trip.confirmedAt !== null && <Fact name={t("trips.detail.confirmed")}>{whenAndWho(t, detail.trip.confirmedAt, detail.closing.confirmedBy)}</Fact>}
            </dl>
            <div className="grid gap-2 min-[400px]:grid-cols-2">
              {detail.trip.status === "created" && (
                <Button type="button" onClick={() => setOpen({ kind: "start" })}>
                  <Icon name="send" size={18} />
                  {t("trips.start")}
                </Button>
              )}
              {detail.trip.status !== "confirmed" && (
                <Button type="button" variant="outline" onClick={() => setOpen({ kind: "edit" })}>
                  <Icon name="edit" size={18} />
                  {t("trips.edit")}
                </Button>
              )}
              {/* Money for the road, to the driver of this trip: an advance names an open trip only. */}
              {tripOpen && (
                <Button type="button" variant="outline" disabled={!ready} onClick={() => setOpen({ kind: "advance" })}>
                  <Icon name="wallet" size={18} />
                  {t("trips.advance")}
                </Button>
              )}
              {/* For a driver who cannot close it himself. */}
              {detail.trip.status === "in_transit" && (
                <Button type="button" variant="outline" onClick={() => setOpen({ kind: "close" })} data-action="close">
                  {t("trips.close")}
                </Button>
              )}
              {detail.trip.status === "confirmed" && admin && (
                <Button type="button" variant="outline" onClick={() => setOpen({ kind: "salary" })} data-action="salary">
                  <Icon name="edit" size={18} />
                  {t("trips.salary.edit")}
                </Button>
              )}
              {/* What became of the trip and of its salary, step by step. */}
              <Button type="button" variant="outline" onClick={() => setOpen({ kind: "history" })} data-action="trip-history">
                <Icon name="history" size={18} />
                {t("trips.history")}
              </Button>
            </div>
          </div>

          {/* The driver has closed the trip: what the owner checks, and the confirmation. */}
          {detail.trip.status === "closed_by_driver" && (
            <ConfirmCard
              key={detail.trip.id}
              detail={detail}
              currencies={known}
              onConfirmed={() => {
                toast(t("trips.confirmed"));
                page.refresh();
              }}
              onStale={(why) => {
                // The card goes with the refresh (the trip no longer waits), so what the server said is said here.
                toast(t(why), "warn");
                page.refresh();
              }}
            />
          )}

          <TotalsCard totals={detail.totals} />
          {!tripOpen && (
            <p className={alertVariants({ variant: "warning" })} role="status" data-closed-hint>
              {t(admin ? "trips.closedHint.admin" : "trips.closedHint")}
            </p>
          )}

          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <h3 className="text-[17px]">{t("trips.loads")}</h3>
            {editable && (
              <Button type="button" size="sm" disabled={!ready} onClick={() => setOpen({ kind: "load" })}>
                <Icon name="plus" size={16} />
                {t("trips.loads.add")}
              </Button>
            )}
          </div>
          {detail.loads.length === 0 ? (
            <p className="text-muted-foreground">{t("trips.loads.empty")}</p>
          ) : (
            <ul className={listClass} aria-label={t("trips.loads")}>
              {detail.loads.map((load) => (
                <LoadRow key={load.id} load={load} exponent={exponentOf(known, load.currency)} onMenu={() => setOpen({ kind: "menu", load })} />
              ))}
            </ul>
          )}

          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <h3 className="text-[17px]">{t("trips.expenses")}</h3>
            <span className="flex flex-wrap gap-2">
              {/* What the driver paid from his wallet and forgot to enter: the admin records it, whatever has become of the trip since it left. */}
              {admin && detail.trip.status !== "created" && (
                <Button type="button" size="sm" variant="outline" disabled={!ready} onClick={() => setOpen({ kind: "forgotten" })} data-action="forgotten">
                  <Icon name="wallet" size={16} />
                  {t("trips.forgotten.add")}
                </Button>
              )}
              {editable && (
                <Button type="button" size="sm" disabled={!ready} onClick={() => setOpen({ kind: "expense" })}>
                  <Icon name="plus" size={16} />
                  {t("trips.expenses.add")}
                </Button>
              )}
            </span>
          </div>
          {detail.expenses.length === 0 ? (
            <p className="text-muted-foreground">{t("trips.expenses.empty")}</p>
          ) : (
            <>
              {/* From the cash desk and from the driver's wallet: who paid, the litres and the odometer, the proof that is awaited. */}
              <ExpenseList
                expenses={detail.expenses}
                settings={detail}
                currencies={known}
                loads={detail.loads}
                cashMenu={editable}
                label={t("trips.expenses")}
                onChanged={(message) => {
                  toast(message);
                  page.refresh();
                }}
                onStale={page.refresh}
              />
              <p className="text-[13px] text-muted-foreground">{t(tripExpensesHint(me.role, tripOpen))}</p>
            </>
          )}

          {/* What the driver exchanged on this trip: the rate he got beside the reference rate, and what the difference cost. */}
          <h3 className="mt-1 text-[17px]">{t("trips.exchanges")}</h3>
          {detail.exchanges.length === 0 ? (
            <p className="text-muted-foreground">{t("trips.exchanges.empty")}</p>
          ) : (
            <ExchangeList
              exchanges={detail.exchanges}
              settings={detail}
              currencies={known}
              showDriver={false}
              label={t("trips.exchanges")}
              onChanged={(message) => {
                toast(message);
                page.refresh();
              }}
              onStale={page.refresh}
            />
          )}

          <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
            <DialogContent>
              {open?.kind === "start" && <StartForm detail={detail} onDone={() => done(t("trips.started"))} />}
              {open?.kind === "edit" && <TripForm editing={detail.trip} onDone={() => done(t("trips.changed"))} />}
              {open?.kind === "load" && ready && <LoadForm detail={detail} editing={open.load} currencies={known} onDone={() => done(t(open.load ? "trips.load.changed" : "trips.load.saved"))} />}
              {open?.kind === "menu" && (
                <LoadMenu
                  load={open.load}
                  title={routeText(open.load, lang)}
                  exponent={exponentOf(known, open.load.currency)}
                  canEdit={ready}
                  canChange={editable}
                  onEdit={() => setOpen({ kind: "load", load: open.load })}
                  onCancelled={() => done(t("trips.load.cancelled"))}
                  onStale={page.refresh}
                />
              )}
              {open?.kind === "expense" && ready && <OperationForm kind="cash_expense" cash={detail} currencies={known} presetTrip={detail.trip} onDone={() => done(t("trips.expense.saved"))} />}
              {open?.kind === "advance" && ready && <AdvanceForm settings={detail} currencies={known} driver={detail.trip.driver} presetTrip={detail.trip} onDone={() => done(t("drivers.advance.saved"))} />}
              {open?.kind === "close" && <CloseForm detail={detail} onDone={() => done(t("trips.closed"))} />}
              {open?.kind === "salary" && <SalaryForm trip={detail.trip} onDone={() => done(t("trips.salary.changed"))} />}
              {open?.kind === "history" && <HistoryView entity="salary" id={detail.trip.id} />}
              {open?.kind === "forgotten" && ready && <OperationForm kind="cash_expense" forgotten cash={detail} currencies={known} presetTrip={detail.trip} onDone={() => done(t("trips.forgotten.saved"))} />}
            </DialogContent>
          </Dialog>
        </>
      )}
    </section>
  );
}

/** The day a step of the trip was taken, and who took it (nobody named: the day alone). */
const whenAndWho = (t: ReturnType<typeof useT>, moment: string, name: string | null): string => {
  const date = dayText(moment.slice(0, 10));
  return name === null ? date : t("trips.detail.byWhom", { date, name });
};

type ConfirmCardProps = {
  detail: TripDetail;
  currencies: readonly Currency[];
  onConfirmed: () => void;
  /** The trip turned out to be confirmed already, or not closed any more: the page is read again, and told why. */
  onStale: (why: TextKey) => void;
};

/**
 * What the owner looks at before he confirms a trip its driver has closed, and the confirmation itself. Four things:
 * the expenses that still wait for a proof, the advances the driver has not confirmed (neither stops him), the wallet
 * of the driver, and the salary, which he may change here. The button does not confirm yet: it asks, on the page
 * itself, with what will happen said once more, and "yes" confirms. The ids of the two documents a confirmation may
 * write are made once for the card: pressed twice, or sent again over a bad connection, the trip is confirmed once.
 */
function ConfirmCard({ detail, currencies, onConfirmed, onStale }: ConfirmCardProps) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const { closing, trip } = detail;
  const [ids] = useState(() => ({ salaryDocumentId: newId(), revaluationDocumentId: newId() }));
  const [salary, setSalary] = useState(centsToDollars(Number(closing.salaryMinor)));
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const cents = dollarsToCents(salary);

  function ask() {
    if (cents === null) {
      setError("trips.badSalary");
      return;
    }
    setError(null);
    setAsking(true);
  }

  async function confirm() {
    if (busy || cents === null) return;
    setBusy(true);
    setError(null);
    try {
      await confirmTrip(trip.id, { ...ids, salaryMinor: String(cents) });
      onConfirmed();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // Somebody else confirmed it meanwhile: the page shows the trip as it stands.
      if (isApiError(caught, "already_confirmed") || isApiError(caught, "wrong_status")) onStale(errorTextKey(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="glass-card grid gap-4 rounded-[26px] border-2 border-primary/20 px-4 py-4" role="group" aria-label={t("trips.confirm.title")} data-confirm data-step={asking ? "ask" : "check"}>
      <h3 className="text-[19px] leading-tight">{t(asking ? "trips.confirm.question" : "trips.confirm.title", { number: trip.number })}</h3>
      {asking ? (
        <p className="text-[15px] text-muted-foreground" data-question>
          {cents !== null && cents > 0 ? t("trips.confirm.question.text", { amount: t("cash.usd", { amount: formatAmount(String(cents), 2) }) }) : t("trips.confirm.question.noSalary")}
        </p>
      ) : (
        <>
          <div className="grid gap-1.5" data-check="proof" data-count={closing.waitingProof.count}>
            <h4 className="text-[15px] font-semibold">{t("trips.confirm.proof")}</h4>
            {closing.waitingProof.count === 0 ? (
              <p className="text-[15px] text-muted-foreground">{t("trips.confirm.proof.none")}</p>
            ) : (
              <>
                <p className={alertVariants({ variant: "warning" })} role="status">
                  {t("trips.confirm.proof.count", { count: closing.waitingProof.count })}
                </p>
                <ul className="grid gap-1 text-[15px]">
                  {closing.waitingProof.expenses.map((expense) => (
                    <li key={expense.id} className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {categoryName(expense.category, lang)} · {dayText(expense.docDate)}
                      </span>
                      <span className="ml-auto tabular-nums [overflow-wrap:anywhere]">{money(expense.amountMinor, exponentOf(currencies, expense.currency), expense.currency)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          <div className="grid gap-1.5 border-t pt-3" data-check="advances" data-count={closing.pendingAdvances.length}>
            <h4 className="text-[15px] font-semibold">{t("trips.confirm.advances")}</h4>
            {closing.pendingAdvances.length === 0 ? (
              <p className="text-[15px] text-muted-foreground">{t("trips.confirm.advances.none")}</p>
            ) : (
              <>
                <ul className="grid gap-1 text-[15px]">
                  {closing.pendingAdvances.map((advance) => (
                    <li key={advance.id} className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {dayText(advance.docDate)} · {advance.issuedBy ?? t("cash.system")}
                      </span>
                      <span className="ml-auto tabular-nums [overflow-wrap:anywhere]">{money(advance.amountMinor, exponentOf(currencies, advance.currency), advance.currency)}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[13px] text-muted-foreground">{t("trips.confirm.advances.hint")}</p>
              </>
            )}
          </div>

          <div className="grid gap-1.5 border-t pt-3" data-check="wallet" data-net={closing.wallet.netUsdMinor}>
            <h4 className="text-[15px] font-semibold">{t("trips.confirm.wallet")}</h4>
            {closing.wallet.balances.length === 0 ? (
              <p className="text-[15px] text-muted-foreground">{t("trips.confirm.wallet.empty")}</p>
            ) : (
              <>
                <ul className="grid gap-1 text-[15px]">
                  {closing.wallet.balances.map((balance) => (
                    <li key={balance.currency} className="flex flex-wrap items-baseline justify-between gap-x-3" data-currency={balance.currency}>
                      <span className="font-semibold">{balance.currency}</span>
                      <span className={cn("ml-auto tabular-nums [overflow-wrap:anywhere]", balance.negative && "text-destructive")}>{formatAmount(balance.amountMinor, exponentOf(currencies, balance.currency))}</span>
                    </li>
                  ))}
                  <li className="flex flex-wrap items-baseline justify-between gap-x-3 border-t pt-1.5">
                    <span className="text-muted-foreground">{t("trips.confirm.wallet.net")}</span>
                    <span className="ml-auto font-semibold">
                      <Dollars minor={closing.wallet.netUsdMinor} />
                    </span>
                  </li>
                </ul>
                <p className="text-[13px] text-muted-foreground">{t("trips.confirm.wallet.hint")}</p>
              </>
            )}
          </div>

          <Label className="border-t pt-3">
            {t("trips.confirm.salary")}
            <Input name="salary" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={16} required value={salary} onChange={(event) => setSalary(event.target.value)} />
            <span className="text-sm font-normal text-muted-foreground">{t("trips.confirm.salary.hint")}</span>
          </Label>
        </>
      )}
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      {asking ? (
        <div className="grid gap-2">
          <Button type="button" size="lg" disabled={busy} onClick={() => void confirm()} data-action="confirm-yes">
            {busy ? t("trips.confirm.busy") : t("trips.confirm.yes")}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setAsking(false)}>
            {t("trips.confirm.no")}
          </Button>
        </div>
      ) : (
        <Button type="button" size="lg" onClick={ask} data-action="confirm">
          {t("trips.confirm.action")}
        </Button>
      )}
    </div>
  );
}

/** Closes a trip for its driver: the odometer at its end, not below the one at its start (which must be there first). */
function CloseForm({ detail, onDone }: { detail: TripDetail; onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [reading, setReading] = useState("");
  const start = detail.trip.odometerStartKm;

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (start === null) return "trips.close.needStart";
      const km = endReading(reading, start);
      if (typeof km !== "number") return "trips.badOdometerEnd";
      return closeTrip(detail.trip.id, km).then(onDone);
    });

  return (
    <FormFrame title={t("trips.close.title")} lead={t("trips.close.lead")} submitLabel={t("trips.close.submit")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold">{t("trips.title", { number: detail.trip.number })}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {detail.trip.truck.plate} · {detail.trip.driver.name}
        </span>
      </p>
      {start === null ? (
        <p className={alertVariants({ variant: "warning" })} role="status">
          {t("trips.close.needStart")}
        </p>
      ) : (
        <Label>
          {t("trips.field.odometerEnd")}
          <Input name="odometerEnd" type="text" inputMode="numeric" autoComplete="off" enterKeyHint="done" maxLength={12} required value={reading} onChange={(event) => setReading(event.target.value)} />
          <span className="text-sm font-normal text-muted-foreground">{t("trips.field.odometerEndHint", { value: formatAmount(String(start), 0) })}</span>
        </Label>
      )}
    </FormFrame>
  );
}

/** The admin corrects the salary of a confirmed trip. The id of the new accrual is made once: sent twice, corrected once. */
function SalaryForm({ trip, onDone }: { trip: Trip; onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [documentId] = useState(newId);
  const [salary, setSalary] = useState(centsToDollars(Number(trip.salaryMinor)));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const cents = dollarsToCents(salary);
      if (cents === null) return "trips.badSalary";
      // Nothing was changed: nothing is sent.
      if (String(cents) === trip.salaryMinor) return Promise.resolve(onDone());
      return correctTripSalary(trip.id, { salaryMinor: String(cents), documentId }).then(onDone);
    });

  return (
    <FormFrame title={t("trips.salary.edit.title")} lead={t("trips.salary.edit.lead")} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold">{t("trips.title", { number: trip.number })}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {trip.truck.plate} · {trip.driver.name}
        </span>
      </p>
      <Label>
        {t("trips.field.salary")}
        <Input name="salary" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={16} required value={salary} onChange={(event) => setSalary(event.target.value)} />
      </Label>
    </FormFrame>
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

/** What the trip earned and what it cost, in dollars, as the server counted them from the journal. */
function TotalsCard({ totals }: { totals: TripTotals }) {
  const t = useT();
  const rows: Array<[TextKey, string, string]> = [
    ["trips.totals.income", "income", totals.incomeUsdMinor],
    ["trips.totals.expenses", "expenses", totals.expensesUsdMinor],
    ["trips.totals.salary", "salary", totals.salaryUsdMinor],
    ["trips.totals.fx", "fx", totals.fxUsdMinor],
  ];
  return (
    <div className="glass-card grid gap-2 rounded-[26px] px-4 py-4" role="group" aria-label={t("trips.totals")} data-totals>
      <h3 className="text-[17px]">{t("trips.totals")}</h3>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[15px]">
        {rows.map(([name, key, minor]) => (
          <div key={key} className="contents" data-total={key}>
            <dt className="text-muted-foreground">{t(name)}</dt>
            <dd className="text-right">
              <Dollars minor={minor} />
            </dd>
          </div>
        ))}
        {/* One line under the four figures, across both columns: the profit is what is left of them. */}
        <div className="col-span-2 mt-0.5 flex flex-wrap items-baseline justify-between gap-x-4 border-t pt-2" data-total="profit">
          <dt className="font-semibold">{t("trips.totals.profit")}</dt>
          <dd className="ml-auto text-right text-[19px] leading-tight">
            <Dollars minor={totals.profitUsdMinor} strong toned />
          </dd>
        </div>
      </dl>
      <p className="text-[13px] text-muted-foreground">{t("trips.totals.hint")}</p>
    </div>
  );
}

const PAID_BADGE: Record<PaymentStatus, "default" | "secondary" | "outline"> = { unpaid: "outline", partial: "default", paid: "secondary" };

/** A load in the list of its trip: the route, the client and the day; the amount, and in dollars; how far it is paid, and by how much. */
function LoadRow({ load, exponent, onMenu }: { load: Load; exponent: number; onMenu?: () => void }) {
  const t = useT();
  const lang = useLang();
  const title = routeText(load, lang);
  return (
    <li className="flex items-center gap-2 py-3 pr-2 pl-4" data-load={load.id}>
      {/* One column no wider than the row: a city named in one long word breaks, and the amount stays in sight. */}
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{title}</span>
          <span className="ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]">
            {formatAmount(load.amountMinor, exponent)}
            {"\u{A0}"}
            {load.currency}
          </span>
        </span>
        <span className="flex items-baseline justify-between gap-3 text-[13px] text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {load.client.name} · {dayText(load.loadDate)}
          </span>
          {load.currency !== "USD" && (
            <span className="flex-none">
              <Dollars minor={load.usdMinor} />
            </span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <Badge variant={PAID_BADGE[load.paymentStatus]} data-paid={load.paymentStatus}>
            {t(`trips.paid.${load.paymentStatus}`)}
          </Badge>
          {load.paymentStatus !== "unpaid" && (
            <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]" data-paid-amount={load.paidMinor}>
              {t("trips.paid.amount", { amount: `${formatAmount(load.paidMinor, exponent)}\u{A0}${load.currency}` })}
            </span>
          )}
        </span>
      </span>
      {onMenu ? (
        <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("trips.load.actionsOf", { name: title })} onClick={onMenu}>
          <Icon name="more" size={20} stroke={2.8} />
        </Button>
      ) : (
        <span aria-hidden="true" className="size-2 flex-none" />
      )}
    </li>
  );
}

/** Sends the trip on its way: the day it left (today unless said) and, when it is known, the odometer. */
function StartForm({ detail, onDone }: { detail: TripDetail; onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [startedOn, setStartedOn] = useState(detail.today);
  const [odometer, setOdometer] = useState(detail.trip.odometerStartKm === null ? "" : String(detail.trip.odometerStartKm));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (dayProblem(startedOn, detail.today, null) !== null) return "trips.badStartDate";
      const km = parseOdometer(odometer);
      if (km === false) return "trips.badOdometer";
      return startTrip(detail.trip.id, km === null ? { startedOn } : { startedOn, odometerStartKm: km }).then(onDone);
    });

  return (
    <FormFrame title={t("trips.start.title")} lead={t("trips.start.lead")} submitLabel={t("trips.start.submit")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold">{t("trips.title", { number: detail.trip.number })}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {detail.trip.truck.plate} · {detail.trip.driver.name}
        </span>
      </p>
      <Label>
        {t("trips.start.date")}
        <Input type="date" name="startedOn" required value={startedOn} max={detail.today} onChange={(event) => setStartedOn(event.target.value)} />
      </Label>
      <Label>
        {t("trips.field.odometer")}
        <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" maxLength={12} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
        <span className="text-sm font-normal text-muted-foreground">{t("trips.field.odometerHint")}</span>
      </Label>
    </FormFrame>
  );
}

type LoadFormProps = {
  detail: TripDetail;
  /** The load being corrected; none for a new one. */
  editing?: Load;
  currencies: readonly Currency[];
  onDone: () => void;
};

/**
 * The form of a load: the client, from where to where, the day the client owes from, the currency and the amount.
 * The ids of the load and of its accrual are made once, when the form opens: sent twice, the load is recorded once.
 * A load keeps its client: the list is locked on a correction.
 */
function LoadForm({ detail, editing, currencies, onDone }: LoadFormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const [clients] = useLoaded(clientsApi.fetch);
  const [cities] = useLoaded(citiesApi.fetch);
  // A load of a closed period keeps its day on the screen; its correction is dated today by the server.
  const fromClosedPeriod = editing !== undefined && dayProblem(editing.loadDate, detail.today, detail.closedThrough) === "closed";

  const [clientId, setClientId] = useState(editing ? String(editing.client.id) : "");
  const [fromCityId, setFromCityId] = useState(editing ? String(editing.fromCity.id) : "");
  const [toCityId, setToCityId] = useState(editing ? String(editing.toCity.id) : "");
  const [loadDate, setLoadDate] = useState(editing?.loadDate ?? detail.today);
  const [currency, setCurrency] = useState(editing?.currency ?? currencies.find((item) => item.isActive)?.code ?? "");
  const [amount, setAmount] = useState(editing ? amountToInput(editing.amountMinor, exponentOf(currencies, editing.currency)) : "");

  // What the load has already stays in its lists, whatever has become of it since.
  const clientOptions = editing
    ? [{ value: String(editing.client.id), label: editing.client.name }]
    : (Array.isArray(clients) ? clients : []).filter((client) => client.isActive).map((client) => ({ value: String(client.id), label: client.name }));
  const cityList = Array.isArray(cities) ? cities : [];
  const cityOptions = (keepId: number | undefined) => cityList.filter((city) => city.isActive || city.id === keepId).map((city) => ({ value: String(city.id), label: localName(city, lang) }));
  const currencyOptions = currencies.filter((item) => item.isActive || item.code === editing?.currency).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (clientId === "") return "trips.load.badClient";
      if (fromCityId === "" || toCityId === "" || fromCityId === toCityId) return "trips.load.badCities";
      if (!fromClosedPeriod && dayProblem(loadDate, detail.today, detail.closedThrough) !== null) return "cash.badDate";
      const picked = currencies.find((item) => item.code === currency);
      if (!picked) return "cash.badCurrency";
      const amountMinor = parseAmount(amount, picked.minorExponent);
      if (amountMinor === null) return "cash.badAmount";
      const input = { documentId: ids.documentId, clientId: Number(clientId), fromCityId: Number(fromCityId), toCityId: Number(toCityId), loadDate, currency, amountMinor };
      if (!editing) return addLoad(detail.trip.id, { ...input, id: ids.id }).then(onDone);
      // Nothing was changed: nothing is sent.
      return loadChange(editing, input) === "none" ? Promise.resolve(onDone()) : changeLoad(editing.id, input).then(onDone);
    });

  const problem = failed(clients, cities);
  return (
    <FormFrame title={t(editing ? "trips.load.edit" : "trips.load.new")} lead={t(editing ? "trips.load.edit.lead" : "trips.load.new.lead")} submitLabel={t(editing ? "common.save" : "cash.form.submit")} state={state} onSubmit={submit}>
      <Field label={t("trips.load.client")} hint={editing ? t("trips.load.clientFixed") : undefined}>
        <Select name="clientId" aria-label={t("trips.load.client")} value={clientId} onChange={setClientId} options={clientOptions} disabled={editing !== undefined || !Array.isArray(clients)} />
        {!editing && Array.isArray(clients) && clientOptions.length === 0 && <Notice>{t("trips.load.noClients")}</Notice>}
      </Field>
      <Field label={t("trips.load.from")}>
        <Select name="fromCityId" aria-label={t("trips.load.from")} value={fromCityId} onChange={setFromCityId} options={cityOptions(editing?.fromCity.id)} disabled={!Array.isArray(cities)} />
      </Field>
      <Field label={t("trips.load.to")}>
        <Select name="toCityId" aria-label={t("trips.load.to")} value={toCityId} onChange={setToCityId} options={cityOptions(editing?.toCity.id)} disabled={!Array.isArray(cities)} />
        {Array.isArray(cities) && cityList.filter((city) => city.isActive).length < 2 && <Notice>{t("trips.load.noCities")}</Notice>}
      </Field>
      {problem && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(problem)}
        </p>
      )}
      <Label>
        {t("trips.load.date")}
        <Input
          type="date"
          name="loadDate"
          required
          value={loadDate}
          max={detail.today}
          min={detail.closedThrough === null || fromClosedPeriod ? undefined : dayAfter(detail.closedThrough)}
          disabled={fromClosedPeriod}
          onChange={(event) => setLoadDate(event.target.value)}
        />
        <span className="text-sm font-normal text-muted-foreground">{t(fromClosedPeriod ? "cash.closedHint" : "trips.load.dateHint")}</span>
      </Label>
      <Field label={t("cash.field.currency")}>
        <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={currencyOptions} />
      </Field>
      <Label>
        {currency === "" ? t("cash.field.amount") : t("cash.field.amountIn", { currency })}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} required value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Label>
    </FormFrame>
  );
}

type LoadMenuProps = {
  load: Load;
  title: string;
  exponent: number;
  canEdit: boolean;
  /** Whoever reads the menu may correct and cancel the load; its history is for every reader. */
  canChange: boolean;
  onEdit: () => void;
  onCancelled: () => void;
  /** The load turned out to be changed already: what is on the page behind the window is out of date. */
  onStale: () => void;
};

/**
 * The menu of a load: what it is, and what can be done with it. It can be corrected, and cancelled after a second
 * step that asks (on the page itself: no window of the browser).
 */
function LoadMenu({ load, title, exponent, canEdit, canChange, onEdit, onCancelled, onStale }: LoadMenuProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const amount = `${formatAmount(load.amountMinor, exponent)}\u{A0}${load.currency}`;

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancelLoad(load.id);
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // Somebody was quicker, or the trip has moved on: the page behind this window is read again.
      if (["error.already_hidden", "error.wrong_status"].includes(errorTextKey(caught))) onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <HistoryView entity="load" id={load.id} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t("trips.load.confirm.title")}</DialogTitle>
        <DialogDescription>{t("trips.load.confirm.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{title}</span>
          <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {load.client.name} · {amount}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || error === "error.already_hidden"} onClick={() => void cancel()}>
          {busy ? t("cash.cancelling") : t("trips.load.confirm.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setStep("menu")}>
          {t("trips.load.confirm.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("trips.load.client")}>{load.client.name}</Fact>
        <Fact name={t("trips.load.date")}>{dayText(load.loadDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {load.currency !== "USD" && (
          <Fact name={t("cash.detail.usd")}>
            <Dollars minor={load.usdMinor} />
          </Fact>
        )}
      </dl>
      <div className="grid gap-2">
        {canChange && (
          <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onEdit}>
            <Icon name="edit" size={18} />
            {t("trips.load.menu.edit")}
          </Button>
        )}
        <HistoryButton onClick={() => setStep("history")} />
        {canChange && (
          <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
            <Icon name="x" size={18} />
            {t("trips.load.menu.cancel")}
          </Button>
        )}
      </div>
    </div>
  );
}
