import { useState, type FormEvent } from "react";
import { cancelMyCouponRequest, cancelMyRequest, correctMyOdometer, isApiError, startMyTrip, type CouponRequest, type DriverStep, type MyDriver, type MyExpense, type MyRoad, type PaymentRequest, type ReadingToFix } from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { exponentIn, grouped, lastReading, paymentState, shortMoney, sumLiters } from "@/driver";
import { formatLiters } from "@/expenses";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import type { Queued } from "@/outbox";
import { placeWithin } from "@/place";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { parseOdometer } from "@/trips";
import { daysOnRoad } from "@/wallet";
import { tripNews } from "@/closing";
import { listClass, LoadState } from "../reference/parts";
import { CouponsView, useTerm } from "./Coupons";
import { isHere, useDriverData } from "./data";
import { OdometerCard, SavedExpense } from "./entries";
import { CrossingForm, FillForm, FinishForm, FuelForm, MarkForm, PaidForm } from "./forms";
import { NoCard, OfflineBar, QueuedRows } from "./notices";
import { Alert, card, Confirm, FormPage, OdometerField, Pill, Slider, Tile, useAsk, Window } from "./parts";
import { WayLine, WaySheet, markTime } from "./Way";

type Open =
  | null
  | { kind: "mark" | "fuel" | "crossing" | "coupons" | "fill" | "way" }
  | { kind: "finish"; noLocation: boolean }
  | { kind: "paid"; request: PaymentRequest }
  | { kind: "saved"; expense: MyExpense }
  | { kind: "fix"; reading: ReadingToFix }
  | { kind: "drop"; title: string; run: () => Promise<unknown> };
const PAGES: ReadonlyArray<NonNullable<Open>["kind"]> = ["mark", "fuel", "crossing", "coupons", "fill", "finish", "paid", "fix"];

/** The one thing that comes next for a driver who is back, and with whom. He marks nothing himself. */
function stepText(next: DriverStep, t: ReturnType<typeof useT>): string {
  switch (next.step) {
    case "give":
      return next.person === null ? t("settle.drv.give") : t("settle.drv.giveTo", { name: next.person });
    case "paid":
      return next.person === null ? t("settle.drv.paid") : t("settle.drv.paidBy", { name: next.person });
    case "receive":
      return t("settle.drv.receive");
    case "decision":
      return t(next.less ? "settle.drv.less" : "settle.drv.more");
    case "done":
      return t("close.waiting.text");
  }
}

/**
 * The screen a driver opens at (docs/spec.md, sections 18 to 24): his trip. What waits for him stands on top, then the
 * trip in three figures, the way as a line with "I am here" under it, the two things he asks for on the road, his
 * coupons, and what he asked for that is still open. Money is the other tab.
 */
export function Road() {
  const t = useT();
  const lang = useLang();
  const { me, open: openSection, target } = useSession();
  const { data, refresh, queued, offline } = useDriverData(["who", "road", "wallet", "asks", "payments", "money", "couponAsks", "coupons", "trips", "currencies"]);
  // The bot told him of coupons and he pressed the button under it: they open at once, when there are any.
  const [open, setOpen] = useState<Open>(() => (target?.kind === "coupons" ? { kind: "coupons" } : null));
  const [hidden, setHidden] = useState(readHidden);
  const termOf = useTerm();

  const { who, road, wallet } = data;
  if (who === "error.no_driver_card" || wallet === "error.no_driver_card") return <NoCard onRetry={refresh} />;
  if (!isHere(road) || !isHere(who)) {
    return (
      <Frame>
        <LoadState value={isHere(road) ? who : road} onRetry={refresh} />
      </Frame>
    );
  }

  const currencies = isHere(data.currencies) ? data.currencies : [];
  const amountOf = (item: { amountMinor: string; currency: string }) => shortMoney(item.amountMinor, exponentIn(currencies, item.currency), item.currency, lang);
  const news = isHere(data.trips) ? tripNews(data.trips) : { waiting: [], confirmed: null };
  const advances = isHere(wallet) ? wallet.advances.filter((advance) => !advance.denied) : [];
  const held = isHere(data.coupons) ? data.coupons : null;
  // Coupons he has given away already, though the server does not know it yet, are not his any more.
  const filled = new Set(queued.filter((item) => item.kind === "fill" && item.refused === null).flatMap((item) => (Array.isArray(item.body.couponIds) ? item.body.couponIds : [])));
  const coupons = held?.coupons.filter((coupon) => !filled.has(coupon.id)) ?? [];
  const money = isHere(data.money) ? data.money : [];
  const paidHere = new Set(queued.filter((item) => item.kind === "paid" && item.refused === null).map((item) => item.path));
  const payments = isHere(data.payments) ? data.payments.filter((item) => item.supplier === null && paymentState(item, money) !== "over" && !hidden.includes(item.id) && !paidHere.has(`/api/me/payment-requests/${item.id}/pay`)) : [];
  const couponAsks = isHere(data.couponAsks) ? data.couponAsks.requests.filter((item) => item.status === "pending" || (item.status === "rejected" && !hidden.includes(item.id))) : [];
  const trip = road.trip;
  const close = () => setOpen(null);
  const saved = (expense: MyExpense | null) => {
    setOpen(expense?.proofStatus === "waiting" ? { kind: "saved", expense } : null);
    refresh();
  };
  const hide = (id: string) => setHidden(keepHidden(id));
  const asks = isHere(data.asks) ? data.asks : null;

  return (
    <Frame>
      <OfflineBar offline={offline} waiting={queued.filter((item) => item.refused === null).length} />
      {advances.map((advance) => (
        <Alert key={advance.id} icon="cash" title={t("drv.given", { amount: amountOf(advance) })} text={t("drv.given.hint")} onClick={() => openSection("wallet")} data-advance={advance.id} />
      ))}
      {road.toFix.map((reading) => (
        <Alert
          key={`${reading.tripId}.${reading.which}`}
          icon="wrench"
          tone="bad"
          title={t(reading.which === "start" ? "drv.fix.start" : "drv.fix.end")}
          text={t("drv.fix.was", { number: reading.number, km: grouped(reading.odometerKm) })}
          onClick={() => setOpen({ kind: "fix", reading })}
          data-fix={reading.which}
        />
      ))}
      {news.waiting.map((item, index) => {
        // Of several trips that wait, the money is said once: on the last one.
        const next = index === 0 ? (who.settlement ?? null) : null;
        return (
          <div key={item.id} className={cn(card, "grid gap-1")} role="status" data-trip-waiting={item.id} data-step={next?.step}>
            <p className="text-[19px] font-bold">{t("drv.ended", { number: item.number })}</p>
            <p className="text-[15.5px] text-muted-foreground">{next === null ? t("close.waiting.text") : stepText(next, t)}</p>
            {next !== null && next.money.length > 0 && <p className="text-[24px] font-bold tabular-nums">{next.money.map(amountOf).join(" · ")}</p>}
          </div>
        );
      })}
      {trip === null && news.confirmed !== null && (
        <div className={cn(card, "grid gap-1")} role="status" data-trip-confirmed={news.confirmed.id}>
          <p className="text-[19px] font-bold">{t("close.confirmed.title", { number: news.confirmed.number })}</p>
          <p className="text-[15.5px] text-muted-foreground tabular-nums">
            {news.confirmed.salaryMinor !== null && /[1-9]/.test(news.confirmed.salaryMinor) ? t("close.confirmed.salary", { amount: shortMoney(news.confirmed.salaryMinor, 2, "USD", lang) }) : t("close.confirmed.noSalary")}
          </p>
        </div>
      )}
      {trip === null && who.nextTrip && <Departure key={who.nextTrip.id} trip={who.nextTrip} onStarted={refresh} />}
      {trip === null && !who.nextTrip && (
        <div className={cn(card, "grid gap-1")} data-trip="none">
          <p className="text-[19px] font-bold">{t("drv.noTrip")}</p>
          <p className="text-[15.5px] text-muted-foreground">{t("drv.noTrip.text")}</p>
        </div>
      )}

      {trip !== null && (
        <>
          <div className={card} data-trip={trip.number}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <h2 className="text-[21px]">{t("cash.tripOf", { number: trip.number })}</h2>
              <span className="rounded-[8px] border-[1.5px] border-foreground/70 px-2 text-[15px] font-bold tracking-wide whitespace-nowrap">{trip.truckPlate}</span>
              <span className="ml-auto">
                <Pill tone="go">{t("trips.status.in_transit")}</Pill>
              </span>
            </div>
            <dl className="mt-3.5 grid grid-cols-3 divide-x divide-border border-t pt-3 text-center" data-trip-facts>
              {(
                [
                  [t("road.days"), String(daysOnRoad(trip.startedOn, new Date()))],
                  [t("road.driver"), shortName(me.user.name)],
                  [t("drv.drivenKm"), trip.odometerStartKm === null ? "0" : grouped(Math.max(0, lastReading(road.lastOdometerKm, queued) - trip.odometerStartKm))],
                ] as const
              ).map(([name, value]) => (
                <div key={name} className="grid min-w-0 gap-1 px-1.5">
                  <dt className="truncate text-[13px] text-muted-foreground">{name}</dt>
                  <dd className="truncate text-[18px] font-bold tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {road.way === null && road.route.length > 1 && !road.atBase && <p className="mt-3 text-[15px] text-muted-foreground">{road.route.join(" → ")}</p>}
          </div>

          {/* A trip somebody else sent on its way: nobody has said the odometer it left with. */}
          {trip.odometerStartKm === null && (
            <OdometerCard
              trip={trip}
              onSaved={() => {
                toast(t("odometer.saved"));
                refresh();
              }}
            />
          )}

          {trip.odometerStartKm !== null && (road.atBase || !road.hasBase) && (
            <div className={cn(card, "grid gap-3")} data-home>
              <div>
                <h3 className="text-[18px]">{t(road.atBase ? "drv.home" : "drv.finish")}</h3>
                {road.atBase && <p className="text-[15px] text-muted-foreground">{t("drv.home.at", { place: road.marks.at(-1)?.point?.name ?? "", km: grouped(road.lastOdometerKm) })}</p>}
              </div>
              <Slider label={t("drv.finish")} action="finish" onDone={() => setOpen({ kind: "finish", noLocation: false })} />
            </div>
          )}

          <div className={cn(card, "grid gap-4")}>
            {road.way !== null && (
              <>
                <WayLine way={road.way} onOpen={() => setOpen({ kind: "way" })} />
                <hr className="border-border" />
              </>
            )}
            <Button type="button" variant={road.atBase ? "outline" : "default"} size="lg" className="h-[60px] w-full text-[19px]" onClick={() => setOpen({ kind: "mark" })} data-action="mark">
              <Icon name="pin" size={22} />
              {t("drv.mark")}
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <Tile icon="flag" label={t("drv.crossing")} action="crossing" onClick={() => setOpen({ kind: "crossing" })} />
            <Tile icon="fuel" label={t("drv.fuel")} action="fuel" onClick={() => setOpen({ kind: "fuel" })} />
          </div>

          {coupons.length > 0 && held && (
            <Alert
              icon="fuel"
              tone="quiet"
              dot={coupons.some((coupon) => coupon.isNew)}
              title={t("drv.coupons.title")}
              text={`${t("drv.coupons.count", { count: coupons.length })}, ${termOf(coupons[0]!.validUntil, held.today).text}`}
              end={<b className="text-[17px] whitespace-nowrap tabular-nums">{t("expense.liters", { value: formatLiters(sumLiters(coupons)) })}</b>}
              onClick={() => setOpen({ kind: "coupons" })}
              data-coupons={coupons.length}
            />
          )}
        </>
      )}

      {(payments.length > 0 || couponAsks.length > 0 || queued.some(ofRoad)) && (
        <>
          <h3 className="mt-1 text-[19px]">{t("drv.requests")}</h3>
          <ul className={listClass} aria-label={t("drv.requests")}>
            <QueuedRows entries={queued.filter(ofRoad)} currencies={currencies} />
            {couponAsks.map((item) => (
              <AskRow
                key={item.id}
                id={item.id}
                title={t("drv.fuel.byCoupon")}
                when={item.createdAt}
                amount={t("expense.liters", { value: formatLiters(item.litersMilli) })}
                pill={item.status === "pending" ? <Pill>{t("drv.state.owner")}</Pill> : <Pill tone="no">{t("drv.state.refused")}</Pill>}
                onCancel={item.status === "pending" ? () => setOpen({ kind: "drop", title: t("drv.cancelAsk"), run: () => cancelMyCouponRequest(item.id) }) : undefined}
                onHide={item.status === "rejected" ? () => hide(item.id) : undefined}
              />
            ))}
            {payments.map((item) => {
              const state = paymentState(item, money);
              return (
                <AskRow
                  key={item.id}
                  id={item.id}
                  title={`${localName(item.category, lang)}${item.litersMilli === null ? "" : ` · ${t("expense.liters", { value: formatLiters(item.litersMilli) })}`}`}
                  when={item.createdAt}
                  amount={amountOf(item)}
                  pill={
                    state === "pay" ? (
                      <Button type="button" size="sm" className="h-11 px-4 text-[16px]" onClick={() => setOpen({ kind: "paid", request: item })} data-action="paid">
                        {t("drv.paid")}
                      </Button>
                    ) : state === "refused" ? (
                      <Pill tone="no">{t("drv.state.refused")}</Pill>
                    ) : (
                      <Pill>{t(state === "owner" ? "drv.state.owner" : "drv.state.money")}</Pill>
                    )
                  }
                  onCancel={state === "refused" ? undefined : () => setOpen({ kind: "drop", title: t("drv.cancelAsk"), run: () => cancelMyRequest(item.id) })}
                  onHide={state === "refused" ? () => hide(item.id) : undefined}
                />
              );
            })}
          </ul>
        </>
      )}
      {trip !== null && road.way?.toBase && !road.atBase && <p className="mt-1 text-center text-[15px] text-muted-foreground">{t("drv.finish.how", { place: road.way.to })}</p>}

      <Window open={open !== null} page={open !== null && PAGES.includes(open.kind)} onClose={close}>
        {open?.kind === "mark" && <MarkForm road={road} queued={queued} onClose={close} onFinish={() => setOpen({ kind: "finish", noLocation: true })} />}
        {open?.kind === "way" && road.way !== null && <WaySheet road={road} way={road.way} />}
        {open?.kind === "fuel" && (asks && isHere(data.couponAsks) ? <FuelForm road={road} options={asks} currencies={currencies} coupons={data.couponAsks} queued={queued} onClose={closeAnd(close, refresh)} /> : <LoadState value={asks ? data.couponAsks : data.asks} onRetry={refresh} />)}
        {open?.kind === "crossing" && (asks ? <CrossingForm road={road} options={asks} currencies={currencies} payments={isHere(data.payments) ? data.payments : []} queued={queued} onClose={closeAnd(close, refresh)} /> : <LoadState value={data.asks} onRetry={refresh} />)}
        {open?.kind === "coupons" && held && coupons.length > 0 && <CouponsView coupons={coupons} today={held.today} onSeen={refresh} onFill={() => setOpen({ kind: "fill" })} />}
        {open?.kind === "fill" && <FillForm road={road} coupons={coupons} label={(index) => t("drv.coupons.one", { number: index + 1 })} tankLiters={trip?.tankLiters ?? null} queued={queued} onClose={closeAnd(close, refresh)} />}
        {open?.kind === "paid" && isHere(wallet) && <PaidForm request={open.request} wallet={wallet.wallet} currencies={currencies} tankLiters={trip?.tankLiters ?? null} queued={queued} onSaved={saved} onClose={close} />}
        {open?.kind === "saved" && <SavedExpense expense={open.expense} exponent={exponentIn(currencies, open.expense.currency)} onClose={close} />}
        {open?.kind === "fix" && <FixForm reading={open.reading} onDone={closeAnd(close, refresh)} onClose={close} />}
        {open?.kind === "finish" && (
          <FinishForm
            road={road}
            noLocation={open.noLocation}
            summary={isHere(data.trips) ? data.trips.find((item) => item.id === trip?.id) : undefined}
            wallet={isHere(wallet) ? wallet.wallet : null}
            currencies={currencies}
            couponLiters={sumLiters(coupons)}
            unpaid={payments.filter((item) => paymentState(item, money) !== "refused").length}
            queued={queued}
            onDone={() => {
              toast(t("close.done"));
              close();
              refresh();
            }}
            onClose={close}
          />
        )}
        {open?.kind === "drop" && (
          <Confirm
            title={open.title}
            yes={t("common.yes")}
            danger
            onNo={close}
            onYes={async () => {
              await open.run();
              toast(t("request.cancelled"));
              close();
              refresh();
            }}
          />
        )}
      </Window>
    </Frame>
  );
}

const closeAnd = (close: () => void, then: () => void) => () => {
  close();
  then();
};

/** What of the phone's queue belongs to the road; the rest is shown in the wallet. */
const ofRoad = (entry: Queued): boolean => ["mark", "payment", "coupons", "fill", "paid"].includes(entry.kind);

/** The first name of a person: there is room for one word in the card. */
const shortName = (name: string): string => name.trim().split(/\s+/)[0] ?? name;

function Frame({ children }: { children: React.ReactNode }) {
  const t = useT();
  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3" aria-label={t("section.road")} data-driver-view="road">
      {children}
    </section>
  );
}

const HIDDEN_KEY = "safar.driver.hidden";
/** The refusals he has read and put away: a matter of this phone alone. */
function readHidden(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
function keepHidden(id: string): string[] {
  const all = [...readHidden(), id].slice(-100);
  try {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(all));
  } catch {
    // Not kept: it is hidden until the app is opened again.
  }
  return all;
}

function AskRow({ id, title, when, amount, pill, onCancel, onHide }: { id: CouponRequest["id"]; title: string; when: string; amount: string; pill: React.ReactNode; onCancel?: () => void; onHide?: () => void }) {
  const t = useT();
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3" data-request={id}>
      <span className="grid min-w-0 gap-0.5">
        <span className="text-[16.5px] leading-snug font-semibold [overflow-wrap:break-word]">{title}</span>
        <span className="text-[14px] text-muted-foreground">
          {markTime(when).split(",")[0]}
          {(onCancel || onHide) && (
            <button type="button" className="ml-1 cursor-pointer px-1.5 py-1.5 underline underline-offset-4" onClick={onCancel ?? onHide}>
              {t(onCancel ? "drv.cancel" : "drv.hide")}
            </button>
          )}
        </span>
      </span>
      <span className="grid flex-none justify-items-end gap-1">
        <b className="text-[17px] whitespace-nowrap tabular-nums">{amount}</b>
        {pill}
      </span>
    </li>
  );
}

/** The trip that waits for him to leave: the odometer, and the knob that takes it onto the road. */
function Departure({ trip, onStarted }: { trip: NonNullable<MyDriver["nextTrip"]>; onStarted: () => void }) {
  const t = useT();
  const [odometer, setOdometer] = useState("");
  const previous = trip.previousOdometerKm;
  const ask = useAsk(odometer, {});
  const leave = () =>
    ask.submit(null, () => {
      const km = parseOdometer(odometer);
      if (typeof km !== "number" || km === 0) return "expense.badOdometer";
      if (km < previous) return "error.odometer_below";
      return (async () => {
        // The place is good to have, and no reason to keep him: a phone that says nothing in time leaves without it.
        await startMyTrip(km, await placeWithin(6_000));
        toast(t("depart.done"));
        onStarted();
      })().catch((error: unknown) => {
        // Started meanwhile (by the owner, or a second push): the screen shows the trip as it stands.
        if (isApiError(error, "no_trip")) return onStarted();
        throw error;
      });
    });
  return (
    <div className={cn(card, "grid gap-4")} data-depart={trip.id}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-[21px]">{t("cash.tripOf", { number: trip.number })}</h2>
        <span className="rounded-[8px] border-[1.5px] border-foreground/70 px-2 text-[15px] font-bold tracking-wide whitespace-nowrap">{trip.truckPlate}</span>
      </div>
      <OdometerField label={t("drv.depart.odometer")} value={odometer} onChange={setOdometer} previous={previous} tried={ask.tried} />
      {ask.error !== null && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {ask.error}
        </p>
      )}
      <Slider label={t("depart.submit")} action="depart" busy={ask.busy} onDone={() => void leave()} />
    </div>
  );
}

/** The reading the owner sent back, typed anew. */
function FixForm({ reading, onDone, onClose }: { reading: ReadingToFix; onDone: () => void; onClose: () => void }) {
  const t = useT();
  const [odometer, setOdometer] = useState("");
  const ask = useAsk(odometer, {});
  const submit = (event: FormEvent) =>
    void ask.submit(event, () => {
      const km = parseOdometer(odometer);
      if (typeof km !== "number" || km === 0) return "expense.badOdometer";
      return correctMyOdometer(reading.tripId, km).then((_road: MyRoad) => {
        toast(t("odometer.saved"));
        onDone();
      });
    });
  return (
    <FormPage title={t(reading.which === "start" ? "drv.fix.start" : "drv.fix.end")} submitLabel={t("common.save")} ask={ask} onClose={onClose} onSubmit={submit}>
      <p className="text-[16px] text-muted-foreground">{t("drv.fix.was", { number: reading.number, km: grouped(reading.odometerKm) })}</p>
      <OdometerField value={odometer} onChange={setOdometer} previous={reading.notBelowKm} tried={ask.tried} autoFocus />
    </FormPage>
  );
}
