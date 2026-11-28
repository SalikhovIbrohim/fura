import { useCallback, useState, type FormEvent, type ReactNode } from "react";
import {
  addLoad,
  cancelLoad,
  changeLoad,
  changeTrip,
  citiesApi,
  clientsApi,
  createTrip,
  driversApi,
  errorTextKey,
  fetchCurrencies,
  fetchTrip,
  fetchTrips,
  startTrip,
  TRIP_STATUSES,
  trucksApi,
  type Currency,
  type Load,
  type PaymentStatus,
  type Trip,
  type TripDetail,
  type TripExpense,
  type TripInput,
  type TripStatus,
  type TripTotals,
} from "@/api";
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
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { centsToDollars, dollarsToCents } from "@/money";
import { dayText } from "@/rates";
import { changesOf, localName } from "@/reference";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { freeDrivers, freeTrucks, isOpenTrip, loadChange, parseOdometer, parseTripNumber, routeText, toneOf } from "@/trips";
import { categoryName, exponentOf, isLoaded, OperationForm, useFresh } from "./Cash";
import { AdvanceForm } from "./Drivers";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * The trips of the company: the list, and the page of the trip that is open. A trip is created here, sent on its
 * way, and given its loads; its expenses from the cash desk are added from its page, and so is an advance to its
 * driver. Nothing is typed as free text:
 * everything a person picks comes from the reference lists.
 */
export function Trips() {
  const [openId, setOpenId] = useState<number | null>(null);
  const back = useCallback(() => {
    setOpenId(null);
    window.scrollTo(0, 0);
  }, []);
  const open = useCallback((id: number) => {
    setOpenId(id);
    window.scrollTo(0, 0);
  }, []);
  return openId === null ? <TripList onOpen={open} /> : <TripPage id={openId} onBack={back} />;
}

const STATUS_BADGE: Record<TripStatus, "default" | "secondary" | "outline"> = { created: "outline", in_transit: "default", closed_by_driver: "secondary", confirmed: "secondary" };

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

/** The list of trips, newest first: the number, the truck, the driver, the status and the profit of each. */
function TripList({ onOpen }: { onOpen: (id: number) => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [status, setStatus] = useState<TripStatus | "">("");
  const firstPage = useCallback(() => fetchTrips({ status: status === "" ? undefined : [status] }), [status]);
  const list = useFresh(firstPage);
  const [creating, setCreating] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const page = isLoaded(list.value) ? list.value : null;

  async function more() {
    if (page === null || page.nextBefore === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchTrips({ status: status === "" ? undefined : [status], before: page.nextBefore });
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
      <Field label={t("trips.filter")}>
        <Select
          name="status"
          aria-label={t("trips.filter")}
          value={status}
          onChange={(next) => setStatus(next as TripStatus | "")}
          options={[{ value: "", label: t("trips.filter.all") }, ...TRIP_STATUSES.map((item) => ({ value: item, label: t(`trips.status.${item}`) }))]}
        />
      </Field>

      <LoadState value={list.value} onRetry={list.reload} />
      {page !== null && page.trips.length === 0 && <p className="text-muted-foreground">{t(status === "" ? "trips.empty" : "trips.emptyFiltered")}</p>}
      {page !== null && page.trips.length > 0 && (
        <ul className={listClass}>
          {page.trips.map((trip) => (
            <li key={trip.id} data-trip={trip.id}>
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

      <Dialog open={creating} onOpenChange={(next) => !next && setCreating(false)}>
        <DialogContent>
          {creating && page !== null && (
            <TripForm
              nextNumber={page.nextNumber}
              onDone={(trip) => {
                setCreating(false);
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

type TripFormProps = {
  /** The trip being changed; none for a new one. */
  editing?: Trip;
  /** What a new trip would be numbered; null when the numbers have run up to the largest a trip may have. */
  nextNumber?: number | null;
  onDone: (trip: Trip) => void;
};

/**
 * The form of a trip: the truck and the driver (those in use that are not on the road), the salary in dollars (put
 * in from the driver's card when the driver is picked), the odometer and the number. A trip that has started keeps
 * its truck and its driver: the two lists are then locked.
 */
function TripForm({ editing, nextNumber, onDone }: TripFormProps) {
  const t = useT();
  const state = useSubmit();
  const [trucks] = useLoaded(trucksApi.fetch);
  const [drivers] = useLoaded(driversApi.fetch);
  const [inTransit] = useLoaded(fetchInTransit);
  const [truckId, setTruckId] = useState(editing ? String(editing.truck.id) : "");
  const [driverId, setDriverId] = useState(editing ? String(editing.driver.id) : "");
  const [salary, setSalary] = useState(editing ? centsToDollars(Number(editing.salaryMinor)) : "");
  const [odometer, setOdometer] = useState(editing?.odometerStartKm == null ? "" : String(editing.odometerStartKm));
  const [number, setNumber] = useState(String(editing?.number ?? nextNumber ?? ""));

  const crewFixed = editing !== undefined && editing.status !== "created";
  const ready = Array.isArray(trucks) && Array.isArray(drivers) && Array.isArray(inTransit);
  // A trip that is not on the road takes a truck and a driver that are free now; what it has already stays offered.
  const busy = Array.isArray(inTransit) ? inTransit.filter((trip) => trip.id !== editing?.id) : [];
  const truckOptions = (crewFixed && editing ? [editing.truck] : freeTrucks(Array.isArray(trucks) ? trucks : [], busy, editing?.truck.id ?? null)).map((truck) => ({ value: String(truck.id), label: truck.plate }));
  const driverList = Array.isArray(drivers) ? drivers : [];
  const driverOptions = (crewFixed && editing ? [editing.driver] : freeDrivers(driverList, busy, editing?.driver.id ?? null)).map((driver) => ({ value: String(driver.id), label: driver.name }));

  function pickDriver(next: string) {
    setDriverId(next);
    // The salary of the card of the driver, for the person to change if this trip pays otherwise.
    const card = driverList.find((driver) => String(driver.id) === next);
    if (card && !editing) setSalary(centsToDollars(card.defaultSalaryMinor));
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
      const input: Required<TripInput> = { truckId: Number(truckId), driverId: Number(driverId), number: tripNumber, salaryMinor: String(cents), odometerStartKm: km };
      if (!editing) return createTrip(input).then(onDone);
      // Only what was changed is sent: a trip on the road is not asked to change its truck to the one it has.
      const before: Required<TripInput> = { truckId: editing.truck.id, driverId: editing.driver.id, number: editing.number, salaryMinor: editing.salaryMinor, odometerStartKm: editing.odometerStartKm };
      const changed = changesOf(before, input);
      return changed === null ? Promise.resolve(onDone(editing)) : changeTrip(editing.id, changed).then(onDone);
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
      <Label>
        {t("trips.field.number")}
        <Input name="number" type="text" inputMode="numeric" autoComplete="off" maxLength={9} required value={number} onChange={(event) => setNumber(event.target.value)} />
        {!editing && nextNumber === null && <span className="text-sm font-normal text-muted-foreground">{t("trips.numbersUsedUp")}</span>}
      </Label>
    </FormFrame>
  );
}

/** The window that is open on the page of a trip. */
type Open = null | { kind: "start" } | { kind: "edit" } | { kind: "load"; load?: Load } | { kind: "menu"; load: Load } | { kind: "expense" } | { kind: "advance" };

/**
 * The page of a trip: who drives what and where the trip stands, what it earned and spent, its loads and its
 * expenses. Every figure comes from the server, which counts it from the journal.
 */
function TripPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const fetcher = useCallback(() => fetchTrip(id), [id]);
  const page = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  // Inside Telegram its own back button leads to the list.
  useTelegramBackButton(onBack);

  const detail = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = detail !== null && Array.isArray(currencies);
  const editable = detail !== null && isOpenTrip(detail.trip.status);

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
              {editable && (
                <Button type="button" variant="outline" disabled={!ready} onClick={() => setOpen({ kind: "advance" })}>
                  <Icon name="wallet" size={18} />
                  {t("trips.advance")}
                </Button>
              )}
            </div>
          </div>

          <TotalsCard totals={detail.totals} />
          {!editable && (
            <p className={alertVariants({ variant: "warning" })} role="status">
              {t("trips.closedHint")}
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
                <LoadRow key={load.id} load={load} exponent={exponentOf(known, load.currency)} onMenu={editable ? () => setOpen({ kind: "menu", load }) : undefined} />
              ))}
            </ul>
          )}

          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <h3 className="text-[17px]">{t("trips.expenses")}</h3>
            {editable && (
              <Button type="button" size="sm" disabled={!ready} onClick={() => setOpen({ kind: "expense" })}>
                <Icon name="plus" size={16} />
                {t("trips.expenses.add")}
              </Button>
            )}
          </div>
          {detail.expenses.length === 0 ? (
            <p className="text-muted-foreground">{t("trips.expenses.empty")}</p>
          ) : (
            <>
              <ul className={listClass} aria-label={t("trips.expenses")}>
                {detail.expenses.map((expense) => (
                  <ExpenseRow key={expense.id} expense={expense} exponent={exponentOf(known, expense.currency)} load={detail.loads.find((load) => load.id === expense.loadId)} />
                ))}
              </ul>
              <p className="text-[13px] text-muted-foreground">{t("trips.expenses.hint")}</p>
            </>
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
                  onEdit={() => setOpen({ kind: "load", load: open.load })}
                  onCancelled={() => done(t("trips.load.cancelled"))}
                  onStale={page.refresh}
                />
              )}
              {open?.kind === "expense" && ready && <OperationForm kind="cash_expense" cash={detail} currencies={known} presetTrip={detail.trip} onDone={() => done(t("trips.expense.saved"))} />}
              {open?.kind === "advance" && ready && <AdvanceForm settings={detail} currencies={known} driver={detail.trip.driver} presetTrip={detail.trip} onDone={() => done(t("drivers.advance.saved"))} />}
            </DialogContent>
          </Dialog>
        </>
      )}
    </section>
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

/** An expense in the list of its trip: the category, the day and where the money came from; the amount, and in dollars. */
function ExpenseRow({ expense, exponent, load }: { expense: TripExpense; exponent: number; load?: Load }) {
  const t = useT();
  const lang = useLang();
  return (
    <li className="grid grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3" data-expense={expense.id}>
      <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{categoryName(expense.category, lang)}</span>
        <span className="ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]">
          {formatAmount(expense.amountMinor, exponent)}
          {"\u{A0}"}
          {expense.currency}
        </span>
      </span>
      <span className="flex items-baseline justify-between gap-3 text-[13px] text-muted-foreground">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {dayText(expense.docDate)} · {t(`trips.paidFrom.${expense.paidFrom}`)}
          {load && ` · ${routeText(load, lang)}`}
        </span>
        {expense.currency !== "USD" && (
          <span className="flex-none">
            <Dollars minor={expense.usdMinor} />
          </span>
        )}
      </span>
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
  onEdit: () => void;
  onCancelled: () => void;
  /** The load turned out to be changed already: what is on the page behind the window is out of date. */
  onStale: () => void;
};

/**
 * The menu of a load: what it is, and what can be done with it. It can be corrected, and cancelled after a second
 * step that asks (on the page itself: no window of the browser).
 */
function LoadMenu({ load, title, exponent, canEdit, onEdit, onCancelled, onStale }: LoadMenuProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm">("menu");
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
        <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onEdit}>
          <Icon name="edit" size={18} />
          {t("trips.load.menu.edit")}
        </Button>
        <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
          <Icon name="x" size={18} />
          {t("trips.load.menu.cancel")}
        </Button>
      </div>
    </div>
  );
}
