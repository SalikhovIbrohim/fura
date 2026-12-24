import { useCallback, useState, type ReactNode } from "react";
import { ApiError, cancelLoad, errorTextKey, fetchCurrencies, fetchTrip, rejectOdometer, unbuildTrip, type Load, type Mark, type TripDetail, type TripExpense, type TripMoney } from "@/api";
import { distanceKm, mayWriteTrip } from "@/closing";
import { Icon, type IconName } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { exponentIn, grouped, shortMoney, wholeDollars } from "@/driver";
import { formatLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { signOf } from "@/reports";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { between, byCategory, isOpenTrip, phoneText, routeText } from "@/trips";
import { daysOnRoad } from "@/wallet";
import { categoryName, isLoaded, OperationForm, useFresh } from "../Cash";
import { Confirm, Fact, Facts, Window } from "../driver/parts";
import { markTime } from "../driver/Way";
import { HistoryView } from "../History";
import { LoadState, useLoaded } from "../reference/parts";
import { ExchangeList, ExpenseList } from "../Spending";
import { CloseForm, SalaryForm, StartForm, TripForm } from "../TripForms";
import { column, FewRows, PageHead, Row, Rows, SectionTitle, CallRow, telOf } from "./parts";
import { ConfirmForm, GiveForm, LoadForm, BuildForm } from "./trip-forms";
import { ExpenseForm } from "./cash-forms";
import { TripMap } from "./TripMap";
import { StatePill } from "./Trips";

/**
 * The page of a trip (docs/spec.md, section 28): who and where, what it made, its loads, its way, what was spent and
 * what the driver was given. A row is pressed for its details. What is needed once in a while (to start or to close
 * for the driver, the number, the history) stands behind the three dots.
 */

/** The figures of the page; the kilometres of a trip on the road are those of its last reading. */
const runOf = (detail: TripDetail): number | null => {
  const { trip, lastOdometerKm } = detail;
  return distanceKm(trip) ?? (trip.odometerStartKm !== null && lastOdometerKm > trip.odometerStartKm ? lastOdometerKm - trip.odometerStartKm : null);
};

const Nothing = ({ children }: { children: ReactNode }) => <p className="px-1 text-[15px] text-muted-foreground">{children}</p>;

const AddLink = ({ label, action, disabled, onClick }: { label: string; action: string; disabled?: boolean; onClick: () => void }) => (
  <button type="button" className="flex cursor-pointer items-center gap-1 text-[14px] font-semibold disabled:opacity-40" disabled={disabled} onClick={onClick} data-action={action}>
    <Icon name="plus" size={15} stroke={2.2} />
    {label}
  </button>
);

/** One press that writes something, its button off meanwhile; what went wrong is said on the page. */
function useStep(onStale: () => void) {
  const t = useT();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>, done: TextKey, after: () => void, texts: Partial<Record<string, TextKey>> = {}) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
      toast(t(done));
      after();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t((caught instanceof ApiError ? texts[caught.code] : undefined) ?? errorTextKey(caught)), "error");
      onStale();
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/** A trip its driver has closed: what it waits for, and the step of the owner. */
function EndCard({ detail, money, busy, onConfirm, onSendBack }: { detail: TripDetail; money: (minor: string, currency: string) => string; busy: boolean; onConfirm: () => void; onSendBack: () => void }) {
  const t = useT();
  const { openTarget } = useSession();
  const { trip, closing, marks } = detail;
  const ready = trip.waits === "confirm";
  const last = marks.at(-1);
  const run = distanceKm(trip);
  return (
    <div className={cn("glass-card grid gap-3 rounded-[26px] border px-4 py-4", ready ? "border-success/50" : "border-warning/50")} data-end={trip.waits}>
      <b className="text-[16.5px]">{t(ready ? (closing.pendingAdvances.length > 0 || closing.wallet.balances.length > 0 ? "trip.end.can" : "trip.end.ready") : trip.waits === "odometer" ? "trip.end.odometer" : "trip.end.back")}</b>
      {last?.kind === "end" && last.lat === null && <p className="text-[14px] font-medium text-warning">{t("trip.end.noPlace")}</p>}
      <dl className="divide-y divide-border text-[15px]">
        {(
          [
            ["trip.odometer", `${trip.odometerStartKm === null ? "—" : grouped(trip.odometerStartKm)} → ${trip.odometerEndKm === null ? "—" : grouped(trip.odometerEndKm)}`],
            ["trip.run", run === null ? "—" : t("trips.km", { value: grouped(run) })],
            ["trip.wallet", closing.wallet.balances.length === 0 ? t("trip.wallet.empty") : closing.wallet.balances.map((item) => money(item.amountMinor, item.currency)).join(", ")],
          ] as const
        ).map(([name, value]) => (
          <div key={name} className="flex items-baseline justify-between gap-4 py-2">
            <dt className="text-muted-foreground">{t(name)}</dt>
            <dd className="text-right font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {ready && closing.pendingAdvances.length > 0 && <p className="text-[14px] font-medium text-warning">{t("trip.end.notReceived", { amount: closing.pendingAdvances.map((item) => money(item.amountMinor, item.currency)).join(", ") })}</p>}
      {trip.waits === "rest" && <p className="text-[14px] text-muted-foreground">{t(closing.pendingAdvances.length > 0 ? "trip.end.pending" : "trip.end.rest")}</p>}
      {ready && (
        <Button type="button" size="lg" onClick={onConfirm} data-action="confirm">
          {t("trips.confirm.action")}
        </Button>
      )}
      {(trip.waits === "difference" || (trip.waits === "rest" && closing.pendingAdvances.length === 0)) && (
        <Button type="button" size="lg" onClick={() => openTarget({ kind: "requests" })} data-action="settle">
          {t(trip.waits === "difference" ? "trip.end.decide" : "trip.end.take")}
        </Button>
      )}
      {trip.waits !== "odometer" && (
        <Button type="button" variant="outline" disabled={busy} onClick={onSendBack} data-action="odometer-back">
          {t("trip.end.wrongOdometer")}
        </Button>
      )}
    </div>
  );
}

function LoadSheet({ load, money, canChange, onEdit, onDelete, onHistory }: { load: Load; money: (minor: string, currency: string) => string; canChange: boolean; onEdit: () => void; onDelete: () => void; onHistory: () => void }) {
  const t = useT();
  const lang = useLang();
  const { dispatcher } = load;
  return (
    <div className="grid gap-4">
      <DialogTitle className="text-[21px] [overflow-wrap:anywhere]">{routeText(load, lang)}</DialogTitle>
      <DialogDescription className="sr-only">{load.client.name}</DialogDescription>
      <Facts>
        <Fact name={t("trips.load.client")}>{load.client.name}</Fact>
        <Fact name={t("trip.date")}>{dayText(load.loadDate)}</Fact>
        <Fact name={t("trip.price")}>{money(load.amountMinor, load.currency)}</Fact>
        <Fact name={t("trip.payment")}>{load.paymentStatus === "partial" ? t("trips.paid.amount", { amount: money(load.paidMinor, load.currency) }) : t(`trips.paid.${load.paymentStatus}`)}</Fact>
        {dispatcher !== null && <Fact name={t("trip.dispatcher")}>{dispatcher.name}</Fact>}
        {dispatcher !== null && dispatcher.phone !== null && dispatcher.phone !== dispatcher.name && <Fact name={t("trip.dispatcher.phone")}>{phoneText(dispatcher.phone)}</Fact>}
        {dispatcher !== null && dispatcher.feeMinor !== "0" && <Fact name={t("trip.dispatcher.commission")}>{t(dispatcher.paid ? "trip.fee.paid" : "trip.fee.owed", { amount: wholeDollars(dispatcher.feeMinor) })}</Fact>}
      </Facts>
      {canChange && (
        <div className="grid grid-cols-2 gap-2.5">
          <Button type="button" variant="outline" className="text-destructive" onClick={onDelete} data-action="load-delete">
            {t("trip.delete")}
          </Button>
          <Button type="button" variant="outline" onClick={onEdit} data-action="load-edit">
            {t("trip.change")}
          </Button>
        </div>
      )}
      {dispatcher?.phone != null && (
        <a className={buttonVariants({ size: "lg" })} href={telOf(dispatcher.phone)}>
          <Icon name="phone" size={18} />
          {t("trip.dispatcher.call")}
        </a>
      )}
      <button type="button" className="cursor-pointer justify-self-center text-[14px] font-semibold text-muted-foreground" onClick={onHistory}>
        {t("trip.changes")}
      </button>
    </div>
  );
}

/** Where he has been: the drawn map, and the marks with the kilometres and the time between them, the last one first. */
function WayOfTrip({ marks }: { marks: readonly Mark[] }) {
  const t = useT();
  if (marks.length === 0) return null;
  const kind = { start: "way.left", road: null, end: "way.arrived" } as const satisfies Record<Mark["kind"], TextKey | null>;
  return (
    <>
      <SectionTitle>{t("trip.way")}</SectionTitle>
      <TripMap marks={marks} label={t("trip.way")} />
      <FewRows
        label={t("trip.way")}
        rows={marks
          .map((mark, index) => {
            const before = marks[index - 1];
            const took = before === undefined ? null : between(before.happenedAt, mark.happenedAt);
            const what = kind[mark.kind];
            const place = mark.point?.name ?? t(mark.lat === null ? "way.noPlace" : "way.outside");
            return (
              <Row
                key={mark.id}
                data-mark={mark.kind}
                title={<span className={cn(mark.point === null && "text-warning")}>{what === null ? place : `${t(what)} · ${place}`}</span>}
                text={[markTime(mark.happenedAt), before === undefined || took === null ? null : t("way.leg", { km: grouped(mark.odometerKm - before.odometerKm), time: t(took.key, { count: took.count }) })].filter(Boolean).join(" · ")}
                end={t("trips.km", { value: grouped(mark.odometerKm) })}
              />
            );
          })
          .reverse()}
      />
    </>
  );
}

const GIVEN: Record<TripMoney["state"], TextKey> = { asked: "given.asked", agreed: "given.agreed", given: "given.given", denied: "given.denied", received: "given.received" };

type Open =
  | null
  | { kind: "more" | "edit" | "start" | "close" | "salary" | "history" | "forgotten" | "expense" | "give" | "confirm" | "build" | "exchanges" | "unbuild" | "odometer" }
  | { kind: "load"; load?: Load }
  | { kind: "loadSheet" | "loadDelete" | "loadHistory"; load: Load }
  | { kind: "spent"; categoryId: number };
/** The windows that are a page of their own: a form of several fields. */
const PAGES: ReadonlyArray<NonNullable<Open>["kind"]> = ["load", "give", "confirm", "build", "expense"];

export function TripPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const { me, openTarget } = useSession();
  const page = useFresh(useCallback(() => fetchTrip(id), [id]));
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  const step = useStep(page.refresh);
  useTelegramBackButton(onBack);

  const detail = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const close = () => setOpen(null);
  /** Something of the trip was written: the window goes, and the page is read again. */
  const done = (message: string) => {
    close();
    toast(message);
    page.refresh();
  };
  const reread = () => {
    close();
    page.refresh();
  };
  if (detail === null || known.length === 0)
    return (
      <section className={column} aria-label={t("section.trips")} data-page="trip">
        <PageHead title="" onBack={onBack} />
        <LoadState value={page.value ?? (typeof currencies === "string" ? currencies : null)} onRetry={page.reload} />
      </section>
    );

  const { trip, totals, loads, expenses, exchanges, stockFuel, given } = detail;
  const money = (minor: string, currency: string) => shortMoney(minor, exponentIn(known, currency), currency, lang);
  const admin = me.role === "admin";
  const running = isOpenTrip(trip.status);
  const editable = mayWriteTrip(trip.status, me.role);
  const empty = trip.status === "created" && trip.loadsCount === 0;
  const run = runOf(detail);
  const groups = byCategory(expenses);
  const spent = open?.kind === "spent" ? groups.find((group) => group.category.id === open.categoryId) : undefined;
  const fx = BigInt(totals.fxUsdMinor);
  const cost = (BigInt(totals.expensesUsdMinor) + fx).toString();

  const more: Array<{ kind: "start" | "edit" | "close" | "salary" | "forgotten" | "history"; icon: IconName; label: TextKey }> = [
    ...(trip.status === "created" ? [{ kind: "start", icon: "send", label: "trips.start" } as const] : []),
    ...(trip.status !== "confirmed" ? [{ kind: "edit", icon: "edit", label: "trips.edit" } as const] : []),
    ...(trip.status === "in_transit" ? [{ kind: "close", icon: "flag", label: "trips.close" } as const] : []),
    ...(trip.status === "confirmed" && admin ? [{ kind: "salary", icon: "edit", label: "trips.salary.edit" } as const] : []),
    ...(admin && trip.status !== "created" ? [{ kind: "forgotten", icon: "wallet", label: "trips.forgotten.add" } as const] : []),
    { kind: "history", icon: "history", label: "trips.history" },
  ];
  const expenseText = (items: readonly TripExpense[]) => {
    const [only] = items;
    if (items.length > 1) return t("trip.records", { count: items.length });
    return [only!.paidFrom === "wallet" ? t("trip.byDriver") : only!.createdBy, only!.currency === "USD" ? null : money(only!.amountMinor, only!.currency)].filter(Boolean).join(" · ");
  };

  return (
    <section className={column} aria-label={t("trips.title", { number: trip.number })} data-page="trip" data-trip={trip.id}>
      <PageHead
        title={t("trips.title", { number: trip.number })}
        onBack={onBack}
        end={
          <Button type="button" variant="ghost" size="icon" aria-label={t("trip.more")} onClick={() => setOpen({ kind: "more" })} data-action="more">
            <Icon name="more" size={20} stroke={2.8} />
          </Button>
        }
      />

      <div className="glass-card grid gap-3 rounded-[26px] px-4 py-4">
        <div>
          <div className="flex items-center justify-between gap-3">
            <b className="text-[17px]">{trip.truck.plate}</b>
            <StatePill trip={trip} />
          </div>
          <span className="text-[14px] text-muted-foreground">
            {trip.driver.name} · {t(`reference.trailer.${detail.trailerType}`)}
          </span>
        </div>
        <dl className="grid grid-cols-3 gap-2 text-center">
          {(
            [
              trip.status === "in_transit" && trip.startedOn !== null ? (["trip.days", String(daysOnRoad(trip.startedOn, new Date()))] as const) : (["trip.departure", trip.startedOn === null ? "—" : dayText(trip.startedOn).slice(0, 5)] as const),
              ["trip.odometer", trip.odometerStartKm === null ? "—" : grouped(trip.odometerStartKm)],
              ["trip.run", run === null ? "—" : t("trips.km", { value: grouped(run) })],
            ] as const
          ).map(([name, value]) => (
            <div key={name} className="min-w-0">
              <dt className="truncate text-[12.5px] text-muted-foreground">{t(name)}</dt>
              <dd className="text-[16.5px] font-bold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      {trip.status === "in_transit" && detail.phone !== null && (
        <CallRow phone={detail.phone} />
      )}
      {empty && (
        <Button type="button" size="lg" onClick={() => setOpen({ kind: "build" })} data-action="build">
          {t("trip.build")}
        </Button>
      )}
      {trip.status === "in_transit" && detail.odometerRejected !== null && <p className={alertVariants({ variant: "warning" })}>{t("trip.odometer.fixing")}</p>}
      {trip.status === "closed_by_driver" && <EndCard detail={detail} money={money} busy={step.busy} onConfirm={() => setOpen({ kind: "confirm" })} onSendBack={() => setOpen({ kind: "odometer" })} />}

      {!empty && (
        <div className="glass-card grid gap-2 rounded-[26px] px-4 py-4" role="group" aria-label={t("trips.totals")} data-totals>
          <dl className="divide-y divide-border">
            {(
              [
                ["income", "trip.income", totals.incomeUsdMinor],
                ["cost", "trip.cost", cost],
                ...(totals.salaryUsdMinor === "0" ? [] : [["salary", "trip.salaryOf", totals.salaryUsdMinor] as const]),
                ["profit", "trip.profit", totals.profitUsdMinor],
              ] as const
            ).map(([key, name, minor]) => (
              <div key={key} className="flex items-baseline justify-between gap-4 py-2 text-[15px]" data-total={key}>
                <dt className={cn("text-muted-foreground", key === "profit" && "text-[16px]")}>{t(name)}</dt>
                <dd className={cn("font-semibold tabular-nums", key === "profit" && "text-[20px] font-bold", key === "profit" && signOf(minor) < 0 && "text-destructive")}>{wholeDollars(minor)}</dd>
              </div>
            ))}
          </dl>
          {(trip.status !== "confirmed" || detail.owedUsdMinor !== "0") && (
            <p className="text-[13px] text-muted-foreground">
              {[trip.status !== "confirmed" && t("trip.note.salary"), detail.owedUsdMinor !== "0" && t("trip.note.owed", { amount: wholeDollars(detail.owedUsdMinor) })].filter(Boolean).join(" ")}
            </p>
          )}
        </div>
      )}

      {!empty && (
        <>
          <SectionTitle end={editable && <AddLink label={t("trips.loads.add")} action="load" onClick={() => setOpen({ kind: "load" })} />}>{t("trips.loads")}</SectionTitle>
          {loads.length === 0 ? (
            <Nothing>{t("trips.loads.empty")}</Nothing>
          ) : (
            <Rows label={t("trips.loads")}>
              {loads.map((load) => (
                <Row
                  key={load.id}
                  data-load={load.id}
                  title={routeText(load, lang)}
                  text={[load.client.name, dayText(load.loadDate).slice(0, 5), load.dispatcher === null ? null : t("trip.by", { name: load.dispatcher.name })].filter(Boolean).join(" · ")}
                  end={money(load.amountMinor, load.currency)}
                  onClick={() => setOpen({ kind: "loadSheet", load })}
                />
              ))}
            </Rows>
          )}
        </>
      )}

      <WayOfTrip marks={detail.marks} />

      {!empty && (
        <>
          <SectionTitle end={editable && <AddLink label={t("trip.write")} action="expense" onClick={() => setOpen({ kind: "expense" })} />}>{t("trips.expenses")}</SectionTitle>
          {groups.length + exchanges.length + stockFuel.length === 0 ? (
            <Nothing>{t("trips.expenses.empty")}</Nothing>
          ) : (
            <FewRows
              label={t("trips.expenses")}
              rows={[
                ...groups.map((group) => (
                  <Row
                    key={group.category.id}
                    data-spent={group.category.id}
                    title={categoryName(group.category, lang)}
                    text={
                      <>
                        {expenseText(group.expenses)}
                        {group.expenses.some((expense) => expense.proofStatus === "waiting") && <span className="text-warning"> · {t("trip.noProof")}</span>}
                      </>
                    }
                    end={wholeDollars(group.usdMinor)}
                    onClick={() => setOpen({ kind: "spent", categoryId: group.category.id })}
                  />
                )),
                // What the trip got from the stock of the company: nobody paid for it on the road.
                ...stockFuel.map((item) => (
                  <Row key={item.id} data-spent={item.kind} title={t(item.kind === "tank" ? "trip.fuel.tank" : "trip.fuel.coupon")} text={`${dayText(item.day)} · ${t("truck.liters", { value: formatLiters(item.litersMilli) })}`} end={wholeDollars(item.usdMinor)} />
                )),
                ...(exchanges.length === 0 ? [] : [<Row key="fx" data-spent="fx" title={t("trips.totals.fx")} text={t("trip.exchanges")} end={wholeDollars(fx.toString())} onClick={() => setOpen({ kind: "exchanges" })} />]),
              ]}
            />
          )}

          <SectionTitle end={running && <AddLink label={t("trip.advance.give")} action="give" onClick={() => setOpen({ kind: "give" })} />}>{t("trip.given")}</SectionTitle>
          {given.length === 0 ? (
            <Nothing>{t("trip.given.none")}</Nothing>
          ) : (
            <FewRows
              label={t("trip.given")}
              rows={given.map((item) => (
                <Row
                  key={item.id}
                  data-given={item.state}
                  title={<span className={cn(item.state !== "received" && "text-warning")}>{t(GIVEN[item.state])}</span>}
                  text={[dayText(item.day).slice(0, 5), item.person].filter(Boolean).join(" · ")}
                  end={money(item.amountMinor, item.currency)}
                  onClick={item.state === "asked" ? () => openTarget({ kind: "requests" }) : item.state === "received" ? undefined : () => openTarget({ kind: "driver", id: trip.driver.id })}
                />
              ))}
            />
          )}
        </>
      )}
      {trip.status === "created" && !empty && (
        <Button type="button" variant="outline" className="mt-2 text-destructive" onClick={() => setOpen({ kind: "unbuild" })} data-action="unbuild">
          {t("trip.unbuild")}
        </Button>
      )}

      <Window open={open !== null} page={open !== null && PAGES.includes(open.kind)} onClose={close}>
        {open?.kind === "more" && (
          <div className="grid gap-4">
            <DialogTitle className="text-[21px]">{t("trips.title", { number: trip.number })}</DialogTitle>
            <DialogDescription className="sr-only">{t("trip.more")}</DialogDescription>
            <div className="grid gap-2">
              {more.map((item) => (
                <Button key={item.kind} type="button" variant="outline" className="justify-start" onClick={() => setOpen({ kind: item.kind })} data-action={item.kind}>
                  <Icon name={item.icon} size={18} />
                  {t(item.label)}
                </Button>
              ))}
            </div>
          </div>
        )}
        {open?.kind === "start" && <StartForm detail={detail} onDone={() => done(t("trips.started"))} />}
        {open?.kind === "edit" && <TripForm editing={trip} onDone={() => done(t("trips.changed"))} />}
        {open?.kind === "close" && <CloseForm detail={detail} onDone={() => done(t("trips.closed"))} />}
        {open?.kind === "salary" && <SalaryForm trip={trip} onDone={() => done(t("trips.salary.changed"))} />}
        {open?.kind === "history" && <HistoryView entity="salary" id={trip.id} />}
        {open?.kind === "forgotten" && <OperationForm forgotten cash={detail} currencies={known} presetTrip={trip} onDone={() => done(t("trips.forgotten.saved"))} />}
        {open?.kind === "expense" && <ExpenseForm settings={detail} currencies={known} trip={trip} onClose={close} onDone={() => done(t("trips.expense.saved"))} />}
        {open?.kind === "give" && <GiveForm detail={detail} currencies={known} onClose={close} onDone={() => done(t("trip.advance.written"))} />}
        {open?.kind === "confirm" && <ConfirmForm detail={detail} onClose={close} onDone={() => done(t("trips.confirmed"))} />}
        {open?.kind === "build" && <BuildForm truckId={trip.truck.id} today={detail.today} nextNumber={trip.number} currencies={known} onClose={close} onDone={(built) => done(t("trip.built", { number: built.number }))} />}
        {open?.kind === "load" && <LoadForm detail={detail} editing={open.load} currencies={known} onClose={close} onDone={() => done(t(open.load ? "trips.load.changed" : "trips.load.saved"))} />}
        {open?.kind === "loadSheet" && (
          <LoadSheet load={open.load} money={money} canChange={editable} onEdit={() => setOpen({ kind: "load", load: open.load })} onDelete={() => setOpen({ kind: "loadDelete", load: open.load })} onHistory={() => setOpen({ kind: "loadHistory", load: open.load })} />
        )}
        {open?.kind === "loadHistory" && <HistoryView entity="load" id={open.load.id} onBack={() => setOpen({ kind: "loadSheet", load: open.load })} />}
        {open?.kind === "loadDelete" && (
          <Confirm
            title={t("trip.load.delete")}
            text={t("trip.load.delete.text", { client: open.load.client.name, amount: money(open.load.amountMinor, open.load.currency) })}
            yes={t("trip.load.delete.yes")}
            danger
            onNo={() => setOpen({ kind: "loadSheet", load: open.load })}
            onYes={() => step.run(() => cancelLoad(open.load.id), "trip.load.deleted", reread, { load_in_use: "trip.load.used" })}
          />
        )}
        {open?.kind === "unbuild" && (
          <Confirm title={t("trip.unbuild.ask")} text={t("trip.unbuild.text", { plate: trip.truck.plate })} yes={t("trip.unbuild.yes")} danger onNo={close} onYes={() => step.run(() => unbuildTrip(trip.id), "trip.unbuilt", reread, { trip_in_use: "trip.unbuild.money" })} />
        )}
        {open?.kind === "odometer" && (
          <Confirm title={t("trip.odometer.back")} text={t("trip.odometer.back.text", { driver: trip.driver.name })} yes={t("trip.odometer.back.yes")} onNo={close} onYes={() => step.run(() => rejectOdometer(trip.id, "end"), "odometer.sentBack", reread)} />
        )}
        {spent !== undefined && (
          <div className="grid gap-4">
            <DialogTitle className="text-[21px]">{categoryName(spent.category, lang)}</DialogTitle>
            <DialogDescription className="sr-only">{t("trips.expenses")}</DialogDescription>
            <ExpenseList expenses={spent.expenses} settings={detail} currencies={known} loads={loads} cashMenu={editable} label={t("trips.expenses")} onChanged={done} onStale={page.refresh} />
          </div>
        )}
        {open?.kind === "exchanges" && (
          <div className="grid gap-4">
            <DialogTitle className="text-[21px]">{t("trips.exchanges")}</DialogTitle>
            <DialogDescription className="sr-only">{t("trips.exchanges")}</DialogDescription>
            <ExchangeList exchanges={exchanges} settings={detail} currencies={known} showDriver={false} label={t("trips.exchanges")} onChanged={done} onStale={page.refresh} />
          </div>
        )}
      </Window>
    </section>
  );
}
