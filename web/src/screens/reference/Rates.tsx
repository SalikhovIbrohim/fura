import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorTextKey, fetchCurrencies, fetchRates, refreshRates, resetRate, setRate, type Currency, type Rate, type Rates as RatesOfDay } from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { dayText, formatRate, isOfDay, momentText, parseRate, rateToInput } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { Detail } from "./ListScreen";
import { FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./parts";

/** The rates on the screen: an object once read (a text key while they did not load, null while they are read). */
const loaded = (value: unknown): value is RatesOfDay => typeof value === "object" && value !== null;

/**
 * The reference rates of a day: one row per currency of the company, with the rate a dollar buys, where the rate
 * comes from (the central bank or a person) and, when the day has no rate of its own, the earlier day whose rate is
 * in force. The admin picks the day, corrects a rate, puts the bank's back, and reads today's from the bank's site.
 */
export function Rates() {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  // The day picked; null until the person picks one: the server then answers for today, as it counts today.
  const [picked, setPicked] = useState<string | null>(null);
  const fetcher = useCallback(() => fetchRates(picked ?? undefined), [picked]);
  const [rates, setRates, reload] = useLoaded(fetcher);
  // Today by the server's calendar, as its answer for "no day" says it. No rate is set for a day after it.
  const [today, setToday] = useState<string | null>(null);
  useEffect(() => {
    if (loaded(rates) && picked === null) setToday(rates.day);
  }, [rates, picked]);
  const [names, setNames] = useState<readonly Currency[]>([]);
  const [editing, setEditing] = useState<Rate | null>(null);
  // What is under way: "refresh", or the code of the currency whose rate is being put back.
  const [busy, setBusy] = useState<string | null>(null);

  // The names of the currencies are an ornament: without them the codes alone are shown.
  useEffect(() => {
    fetchCurrencies().then(setNames, () => {});
  }, []);

  const day = picked ?? today ?? (loaded(rates) ? rates.day : "");
  // The day the screen is on at this moment and the way to read it again, for what comes back from the server later
  // (to a function made when the person pressed the button, on what was then the screen).
  const now = useRef({ day, reload });
  useEffect(() => {
    now.current = { day, reload };
  });

  /**
   * Puts rates the server answered with on the screen. A slow answer may come back after the person has picked
   * another day: it is not shown under that day's date, and the day now on the screen is read again instead.
   */
  const show = (answer: RatesOfDay) => (isOfDay(answer, now.current.day) ? setRates(answer) : now.current.reload());

  /** Does a thing that changes the rates and shows what the server then says; a refusal is a notice, not a blank screen. */
  async function act(what: string, work: () => Promise<RatesOfDay>, done: string) {
    if (busy !== null) return;
    setBusy(what);
    try {
      show(await work());
      toast(done);
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
    }
  }

  const refresh = () =>
    act(
      "refresh",
      async () => {
        const todays = await refreshRates();
        setToday(todays.day);
        // The bank was read for today; another day is on the screen: its rates are read again, with the new "stale".
        return todays.day === day ? todays : fetchRates(day);
      },
      t("rates.refreshed"),
    );

  // The rate set by hand may be of an earlier day than the one on the screen: it is that day's row that goes back.
  const reset = (rate: Rate) =>
    act(
      rate.currency,
      async () => {
        await resetRate({ currency: rate.currency, day: rate.day ?? day });
        return fetchRates(day);
      },
      t("rates.resetDone", { currency: rate.currency }),
    );

  async function saved(currency: string) {
    setEditing(null);
    toast(t("rates.saved", { currency }));
    try {
      show(await fetchRates(day));
    } catch {
      now.current.reload();
    }
  }

  const nameOf = (code: string): string | null => {
    const currency = names.find((item) => item.code === code);
    return currency ? localName(currency, lang) : null;
  };

  return (
    <div className="grid gap-3.5">
      <p className="text-muted-foreground">{t("rates.lead")}</p>

      {loaded(rates) && rates.stale && (
        <p className={alertVariants({ variant: "warning" })} role="status">
          {rates.lastFetchedAt === null ? t("rates.staleNever") : t("rates.stale", { date: momentText(rates.lastFetchedAt) })}
        </p>
      )}

      <div className="grid gap-3 min-[420px]:grid-cols-[minmax(0,1fr)_auto] min-[420px]:items-end">
        <Label>
          {t("rates.date")}
          <Input
            type="date"
            name="day"
            value={day}
            max={today ?? undefined}
            disabled={day === ""}
            onChange={(event) => {
              const next = event.target.value;
              // A cleared field keeps the day there was; a day to come has no rates of its own yet.
              if (next === "") return;
              setPicked(today !== null && next > today ? today : next);
            }}
          />
        </Label>
        <Button type="button" variant="outline" disabled={!loaded(rates) || busy !== null} onClick={() => void refresh()}>
          {busy === "refresh" ? t("rates.refreshing") : t("rates.refresh")}
        </Button>
      </div>

      <LoadState value={rates} onRetry={reload} />
      {loaded(rates) && rates.rates.length === 0 && <p className="text-muted-foreground">{t("reference.empty")}</p>}
      {loaded(rates) && rates.rates.length > 0 && (
        <ul className={listClass}>
          {rates.rates.map((rate) => {
            const name = nameOf(rate.currency);
            return (
              <li key={rate.currency} className="flex items-center gap-3 px-4 py-3">
                <span className="grid min-w-0 flex-1 gap-1">
                  <span className="font-semibold [overflow-wrap:anywhere]">
                    {rate.currency}
                    {name !== null && <span className="font-normal text-muted-foreground"> · {name}</span>}
                  </span>
                  {rate.unitsPerUsd === null || rate.day === null ? (
                    <Detail>{t("rates.none")}</Detail>
                  ) : (
                    <>
                      <span className="text-[17px] tabular-nums [overflow-wrap:anywhere]">{t("rates.perDollar", { rate: formatRate(rate.unitsPerUsd), currency: rate.currency })}</span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Badge variant={rate.source === "manual" ? "default" : "secondary"}>{t(rate.source === "manual" ? "rates.source.manual" : "rates.source.cbu")}</Badge>
                        {rate.day !== rates.day && <Detail>{t("rates.from", { date: dayText(rate.day) })}</Detail>}
                      </span>
                      {rate.source === "manual" && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="mt-1 justify-self-start"
                          disabled={busy !== null}
                          aria-label={t("rates.resetOf", { currency: rate.currency })}
                          onClick={() => void reset(rate)}
                        >
                          {busy === rate.currency ? t("rates.refreshing") : t("rates.reset")}
                        </Button>
                      )}
                    </>
                  )}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  disabled={busy !== null}
                  aria-label={t("rates.editOf", { currency: rate.currency })}
                  onClick={() => setEditing(rate)}
                >
                  <Icon name="edit" size={18} />
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>{editing && loaded(rates) && <RateForm rate={editing} day={rates.day} onSaved={() => void saved(editing.currency)} />}</DialogContent>
      </Dialog>
    </div>
  );
}

/** The form of one rate: how many units of the currency a dollar buys on the day of the screen. */
function RateForm({ rate, day, onSaved }: { rate: Rate; day: string; onSaved: () => void }) {
  const t = useT();
  const state = useSubmit();
  // The rate in force is what the person corrects: it stands in the field, whatever day it is of.
  const [text, setText] = useState(rate.unitsPerUsd === null ? "" : rateToInput(rate.unitsPerUsd));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const unitsPerUsd = parseRate(text);
      if (unitsPerUsd === null) return "rates.badRate";
      return setRate({ currency: rate.currency, day, unitsPerUsd }).then(onSaved);
    });

  return (
    <FormFrame
      title={t("rates.edit.title", { currency: rate.currency, date: dayText(day) })}
      lead={t("rates.edit.lead", { currency: rate.currency })}
      submitLabel={t("common.save")}
      state={state}
      onSubmit={submit}
    >
      <Label>
        {t("rates.edit.field", { currency: rate.currency })}
        <Input
          name="unitsPerUsd"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          enterKeyHint="done"
          placeholder="0"
          maxLength={32}
          required
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </Label>
    </FormFrame>
  );
}
