import { useCallback, useEffect, useState } from "react";
import { errorTextKey, fetchCurrencies, fetchTrips, type Trip } from "@/api";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { wholeDollars } from "@/driver";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { localName } from "@/reference";
import { signOf } from "@/reports";
import { useSession } from "@/session";
import { filterStatuses, inTripOrder, shortName, TRIP_FILTERS, tripState, type TripFilter } from "@/trips";
import { isLoaded, useFresh } from "../Cash";
import { Pill, Window } from "../driver/parts";
import { LoadState, useLoaded } from "../reference/parts";
import { column, Dock, SwipeTabs } from "./parts";
import { BuildForm } from "./trip-forms";
import { TripPage } from "./Trip";

/**
 * The trips of the owner and the admin (docs/spec.md, section 28): who is on the road, who waits for a word, what is
 * not put together yet; a trip opens on a page of its own, and a new one is put together on one form.
 */
export function Trips() {
  // A link of the bot opens the page it names (trip-<id>); the way back leads to the list, as from any other page.
  const { target, clearTarget } = useSession();
  const [openId, setOpenId] = useState<number | null>(() => (target?.kind === "trip" ? target.id : null));
  // The first screen and the page of a truck ask for a new trip of it: the list opens with the form over it.
  const [buildFor, setBuildFor] = useState<number | null>(() => (target?.kind === "build" ? target.id : null));
  useEffect(() => {
    if (target?.kind === "trip" || target?.kind === "build") clearTarget();
  }, [target, clearTarget]);
  const open = useCallback((id: number | null) => {
    setOpenId(id);
    window.scrollTo(0, 0);
  }, []);
  const back = useCallback(() => open(null), [open]);
  return openId === null ? <TripList buildFor={buildFor} onBuilt={() => setBuildFor(null)} onOpen={open} /> : <TripPage id={openId} onBack={back} />;
}

export function StatePill({ trip }: { trip: Parameters<typeof tripState>[0] }) {
  const t = useT();
  const state = tripState(trip);
  return <Pill tone={state.tone}>{state.days === undefined ? t(state.key) : t(state.key, { days: state.days })}</Pill>;
}

function TripCard({ trip, onOpen }: { trip: Trip; onOpen: () => void }) {
  const t = useT();
  const lang = useLang();
  return (
    <li data-trip={trip.id} data-status={trip.status}>
      <button type="button" className="glass-card grid w-full cursor-pointer grid-cols-[minmax(0,1fr)] gap-1.5 rounded-[22px] px-4 py-3 text-left active:scale-[0.99]" onClick={onOpen} aria-label={`${t("trips.title", { number: trip.number })}, ${trip.truck.plate}`}>
        <span className="flex items-center gap-2">
          <b className="flex-none text-[15.5px]">{trip.truck.plate}</b>
          <span className="min-w-0 flex-1 truncate text-[13.5px] text-muted-foreground">{shortName(trip.driver.name)}</span>
          <StatePill trip={trip} />
        </span>
        <span className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate text-[13.5px] text-muted-foreground">{trip.route.length === 0 ? t("trip.noLoad") : trip.route.map((town) => localName(town, lang)).join(" → ")}</span>
          {trip.status !== "created" && <b className={cn("flex-none text-[16px] tabular-nums", signOf(trip.totals.profitUsdMinor) < 0 && "text-destructive")}>{wholeDollars(trip.totals.profitUsdMinor)}</b>}
        </span>
      </button>
    </li>
  );
}

function TripList({ buildFor, onBuilt, onOpen }: { buildFor: number | null; onBuilt: () => void; onOpen: (id: number) => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [filter, setFilter] = useState<TripFilter>("all");
  // What is not over is read whole: the trips that wait must not hide behind a button. The past comes page by page.
  const read = useCallback(() => fetchTrips({ status: filterStatuses(filter), ...(filter !== "confirmed" && { limit: 200 }) }), [filter]);
  const list = useFresh(read);
  const [currencies] = useLoaded(fetchCurrencies);
  const [building, setBuilding] = useState(buildFor !== null);
  const [loadingMore, setLoadingMore] = useState(false);
  const page = isLoaded(list.value) ? list.value : null;
  const trips = page === null ? [] : filter === "confirmed" ? page.trips : inTripOrder(page.trips);
  const known = Array.isArray(currencies) ? currencies : [];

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
  const closeForm = () => {
    setBuilding(false);
    onBuilt();
  };

  return (
    <section className={column} aria-label={t("section.trips")} data-page="trips">
      <div className="-mx-4 flex gap-1.5 overflow-x-auto px-4 py-0.5 [scrollbar-width:none]" role="group" aria-label={t("trips.filter")} data-noswipe>
        {TRIP_FILTERS.map((item) => {
          const count = item === "all" || item === "confirmed" ? null : (page?.counts[item] ?? 0);
          return (
            <button
              key={item}
              type="button"
              aria-pressed={filter === item}
              data-filter={item}
              className={cn("h-9 flex-none cursor-pointer rounded-full border px-3 text-[14px] font-semibold whitespace-nowrap", filter === item ? "border-primary bg-primary text-primary-foreground" : "border-input-edge bg-secondary")}
              onClick={() => setFilter(item)}
            >
              {t(`trip.filter.${item}`)}
              {count !== null && page !== null && <span className="font-normal opacity-60"> {count}</span>}
            </button>
          );
        })}
      </div>

      <SwipeTabs tabs={TRIP_FILTERS} active={filter} onChange={setFilter}>
        <LoadState value={list.value} onRetry={list.reload} />
        {page !== null && trips.length === 0 && <p className="px-1 py-8 text-center text-[15px] text-muted-foreground">{t("trip.none")}</p>}
        {trips.length > 0 && (
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-2" aria-label={t("section.trips")}>
            {trips.map((trip) => (
              <TripCard key={trip.id} trip={trip} onOpen={() => onOpen(trip.id)} />
            ))}
          </ul>
        )}
        {page !== null && page.nextBefore !== null && (
          <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
            {loadingMore ? t("cash.loadingMore") : t("cash.more")}
          </Button>
        )}
      </SwipeTabs>

      <Dock label={t("trip.build")} data-action="build" disabled={page === null || known.length === 0} onClick={() => setBuilding(true)} />

      <Window page open={building && page !== null && known.length > 0} onClose={closeForm}>
        {page !== null && (
          <BuildForm
            truckId={buildFor}
            today={page.today}
            nextNumber={page.nextNumber}
            currencies={known}
            onClose={closeForm}
            onDone={(trip) => {
              closeForm();
              toast(t("trip.built", { number: trip.number }));
              onOpen(trip.id);
            }}
          />
        )}
      </Window>
    </section>
  );
}
