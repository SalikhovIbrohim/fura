import { useCallback, useEffect, useState } from "react";
import {
  errorTextKey,
  fetchCurrencies,
  fetchExpenseOptions,
  fetchMyCouponRequests,
  fetchMyCoupons,
  fetchMyDriver,
  fetchMyExchanges,
  fetchMyExpenses,
  fetchMyMoneyRequests,
  fetchMyRequests,
  fetchMyRoad,
  fetchMySalary,
  fetchMyTrips,
  fetchMyWallet,
  fetchRequestOptions,
} from "@/api";
import { useOutbox, type Queued } from "@/outbox";
import { newestOnly } from "@/reference";
import { useSession } from "@/session";
import type { Loaded } from "../reference/parts";
import { useDelivery } from "./parts";

/**
 * What the driver's screens are read from. The last answer of every kind is kept while the app is open: a tab opens at
 * once with what was there, and where there is no connection it goes on showing it and its forms go on working
 * (docs/spec.md, section 24). Nothing of this is written into the phone: the codes of the coupons least of all.
 */

const FETCHERS = {
  who: fetchMyDriver,
  road: fetchMyRoad,
  wallet: () => fetchMyWallet(),
  options: () => fetchExpenseOptions(),
  asks: fetchRequestOptions,
  payments: fetchMyRequests,
  money: fetchMyMoneyRequests,
  couponAsks: fetchMyCouponRequests,
  coupons: fetchMyCoupons,
  trips: fetchMyTrips,
  salary: fetchMySalary,
  currencies: fetchCurrencies,
  expenses: fetchMyExpenses,
  exchanges: fetchMyExchanges,
} as const;
type Name = keyof typeof FETCHERS;
const NAMES = Object.keys(FETCHERS) as Name[];
type Answer<K extends Name> = Awaited<ReturnType<(typeof FETCHERS)[K]>>;
export type DriverData<K extends Name> = { [Key in K]: Loaded<Answer<Key>> };

const kept = new Map<string, unknown>();

/** Whether a reading is here: an answer, not "loading" and not the text of an error. */
export const isHere = <T>(value: Loaded<T>): value is T => value !== null && typeof value !== "string";

/** How often what waits in the phone is tried again. */
const TRY_AGAIN_MS = 30_000;

export function useDriverData<const K extends Name>(names: readonly K[]): { data: DriverData<K>; refresh: () => void; queued: readonly Queued[]; offline: boolean } {
  const { me, lost, refused } = useSession();
  const { outbox } = useDelivery();
  const { queued, sent } = useOutbox(outbox);
  const person = `${me.company.id}.${me.user.id}`;
  // The names a screen asks for are the same all its life.
  const [wanted] = useState(names);
  const read = useCallback(() => Object.fromEntries(wanted.map((name) => [name, kept.get(`${person}.${name}`) ?? null])) as DriverData<K>, [person, wanted]);
  const [data, setData] = useState(read);
  const [offline, setOffline] = useState(false);
  const [begin] = useState(newestOnly);

  const refresh = useCallback(() => {
    const newest = begin();
    let away = false;
    const all = wanted.map((name) =>
      FETCHERS[name]().then(
        (answer) => {
          if (!newest()) return;
          kept.set(`${person}.${name}`, answer);
          setData((now) => ({ ...now, [name]: answer }));
        },
        async (error: unknown) => {
          if (lost(error)) return;
          await refused(error);
          if (!newest()) return;
          const text = errorTextKey(error);
          if (text === "error.network") away = true;
          // What is on the screen stays there; an error stands only in place of nothing.
          setData((now) => (isHere(now[name]) && text !== "error.no_driver_card" ? now : { ...now, [name]: text === "error.network" ? "reference.loadFailed" : text }));
        },
      ),
    );
    void Promise.all(all).then(() => {
      if (!newest()) return;
      setOffline(away);
      // The other tab is read once while there is a connection: where there is none he must be able to write there too.
      if (!away) for (const name of NAMES) if (!wanted.includes(name as K) && !kept.has(`${person}.${name}`)) FETCHERS[name]().then((answer) => kept.set(`${person}.${name}`, answer), () => {});
    });
  }, [begin, lost, person, refused, wanted]);

  // At the opening, when something from the phone has reached the server, and when he comes back to the app.
  useEffect(refresh, [refresh, sent]);
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== "visible") return;
      void outbox.flush();
      refresh();
    };
    const online = () => void outbox.flush().then(refresh);
    void outbox.flush();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("online", online);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("online", online);
    };
  }, [outbox, refresh]);
  const waits = queued.some((item) => item.refused === null);
  useEffect(() => {
    if (!waits && !offline) return;
    const timer = setInterval(() => void (waits ? outbox.flush() : refresh()), TRY_AGAIN_MS);
    return () => clearInterval(timer);
  }, [offline, outbox, refresh, waits]);

  return { data, refresh, queued, offline };
}
