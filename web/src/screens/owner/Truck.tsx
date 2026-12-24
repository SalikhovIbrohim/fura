import { useCallback, useState, type FormEvent } from "react";
import { fetchCash, fetchCurrencies, fetchRepairs, fetchTruckCard, markCalled, renewPaper, type CallTodo, type Currency, type Paper, type ReportPeriod, type TruckCard } from "@/api";
import { dayProblem, newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { Button, buttonVariants } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { exponentIn, grouped, shortMoney, wholeDollars } from "@/driver";
import { formatLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { monthName, paperTitle } from "@/overview";
import { costMonths, partOf, yearFrom } from "@/papers";
import { dayText, momentText } from "@/rates";
import { localName } from "@/reference";
import { isDay, signOf } from "@/reports";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { isLoaded, useFresh } from "../Cash";
import { Aside, Fact, Facts, FormPage, Pill, useAsk, Window } from "../driver/parts";
import { LoadState, useLoaded } from "../reference/parts";
import { DayField, ExpenseForm, firstCurrency, MainAmount } from "./cash-forms";
import { column, Dock, FewRows, Hero, PageHead, Row, Rows, SectionTitle } from "./parts";

const nothing = (text: string) => <p className="px-1 text-[15px] text-muted-foreground">{text}</p>;

/** A paper with this many days left or fewer is in amber: so early the first screen reminds of it, too. */
const PAPER_DAYS = 14;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/** A paper of a truck renewed: through which day, and what was paid for it. An insurance shows the months it will be a cost of. */
export function PaperForm({ truck, paper, until, today, currencies, onDone, onClose }: { truck: { id: number; plate: string }; paper: Paper; until: string | null; today: string; currencies: readonly Currency[]; onDone: () => void; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const [id] = useState(newId);
  const [cash] = useLoaded(fetchCash);
  const settings = typeof cash === "object" && cash !== null ? cash : { today, closedThrough: null };
  const [day, setDay] = useState(() => yearFrom(until !== null && until > today ? until : today));
  const [currency, setCurrency] = useState(() => firstCurrency(currencies));
  const [amount, setAmount] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const exponent = exponentIn(currencies, currency);
  const amountMinor = parseAmount(amount, exponent);
  const form = useAsk([day, currency, amount, paidOn].join("|"), { unpaid: t("paper.check.unpaid"), tiny: t("paper.check.tiny"), twin: t("paper.check.twin") });
  const parts = paper === "insurance" && isDay(day) && isDay(paidOn) ? costMonths(until, paidOn, day) : null;
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (!isDay(day)) return "paper.badDate";
      if (amount.trim() !== "" && amountMinor === null) return "request.badAmount";
      if (amountMinor !== null && dayProblem(paidOn, today, settings.closedThrough) !== null) return "cash.badDate";
      return renewPaper(truck.id, { id, kind: paper, until: day, checked, ...(amountMinor !== null && { currency, amountMinor, day: paidOn }) }).then(() => {
        toast(t("paper.renewed", { day: dayText(day) }));
        onDone();
      });
    });
  return (
    <FormPage plain title={`${t(paperTitle(paper))}, ${truck.plate}`} submitLabel={t("paper.renew")} ask={form} onSubmit={submit} onClose={onClose}>
      <label className="grid gap-2 text-base font-semibold">
        <span className="flex items-baseline justify-between gap-3">
          {t("paper.until")}
          {until !== null && <Aside>{t("paper.now", { day: dayText(until) })}</Aside>}
        </span>
        <Input type="date" name="until" required value={day} onChange={(event) => setDay(event.target.value)} />
      </label>
      <MainAmount currency={currency} currencies={currencies} amount={amount} onCurrency={setCurrency} onAmount={setAmount} />
      {parts !== null && amountMinor !== null && (
        <p className="flex justify-between gap-3 px-1 text-[16px] text-muted-foreground" data-parts={parts.count}>
          {t("paper.cost", { day: dayText(parts.from) })}
          <b className="text-foreground tabular-nums">{t("paper.months", { amount: shortMoney(partOf(amountMinor, parts.count), exponent, currency, lang), count: parts.count })}</b>
        </p>
      )}
      <DayField value={paidOn} settings={settings} onChange={setPaidOn} />
    </FormPage>
  );
}

/** Whom to call and what about; "Связались" puts the matter off for a day. */
export function CallSheet({ call, today, onDone }: { call: CallTodo; today: string; onDone: () => void }) {
  const t = useT();
  const { lost } = useSession();
  const [busy, setBusy] = useState(false);
  const { phone } = call.driver;
  async function done() {
    setBusy(true);
    try {
      await markCalled(call.tripId);
      toast(t("call.later"));
    } catch (error) {
      // The trip has ended meanwhile: the list is read again and has no such matter.
      if (lost(error)) return;
    }
    onDone();
  }
  return (
    <>
      <DialogTitle className="text-[21px]">{call.driver.name}</DialogTitle>
      <DialogDescription className="sr-only">{t("todo.call")}</DialogDescription>
      <Facts>
        <Fact name={t("call.phone")}>{phone ?? t("call.noPhone")}</Fact>
        <Fact name={t("call.truck")}>{call.plate}</Fact>
        <Fact name={t("call.mark")}>{call.mark === null ? t("call.noMark") : [call.mark.point, momentText(call.mark.at)].filter(Boolean).join(", ")}</Fact>
        {call.litersMilli !== null && <Fact name={t("call.coupons")}>{t("call.couponsOf", { liters: formatLiters(call.litersMilli), when: t(call.until === today ? "when.today" : "when.tomorrow") })}</Fact>}
      </Facts>
      <div className={cn("grid gap-2.5", phone !== null && "grid-cols-2")}>
        <Button type="button" variant={phone === null ? "default" : "outline"} size="lg" className="px-3" disabled={busy} onClick={() => void done()} data-action="called">
          {t("call.done")}
        </Button>
        {phone !== null && (
          <a className={cn(buttonVariants({ size: "lg" }), "px-3")} href={`tel:${phone.replace(/[^+\d]/g, "")}`}>
            <Icon name="phone" size={18} />
            {t("call.go")}
          </a>
        )}
      </div>
    </>
  );
}

type Open = null | { kind: "paper"; paper: Paper } | { kind: "expense" };

const PAPERS = ["insurance", "inspection"] as const satisfies readonly Paper[];

/** The page of a truck: what it is, its papers, what its trips have made, what was spent on it outside of them. */
export function TruckPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const { openTarget } = useSession();
  const fetcher = useCallback(() => fetchTruckCard(id), [id]);
  const page = useFresh(fetcher);
  const desk = useFresh(fetchCash);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  useTelegramBackButton(onBack);
  const card: TruckCard | null = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const today = isLoaded(desk.value) ? desk.value.today : null;
  const done = () => {
    setOpen(null);
    page.refresh();
  };
  const truck = card?.truck;
  const free = card !== null && card.truck.isActive && (card.next === null || card.next.loads === 0) && card.driving === null;
  return (
    <section className={column} aria-label={truck?.plate ?? t("call.truck")} data-page="truck">
      <PageHead
        title={truck?.plate ?? ""}
        onBack={onBack}
        end={card !== null && <Pill tone={!card.truck.isActive || card.state === "ready" ? "plain" : card.state === "go" ? "go" : "wait"}>{t(card.truck.isActive ? `truck.state.${card.state}` : "truck.state.off")}</Pill>}
      />
      <LoadState value={page.value} onRetry={page.reload} />
      {card !== null && truck !== undefined && (
        <>
          <div className="glass-card grid gap-3 rounded-[26px] px-4 py-4">
            <div>
              <b className="block text-[17px]">{truck.make ?? t("truck.plain")}</b>
              {card.driving !== null && <span className="text-[14px] text-muted-foreground">{t("truck.on", { driver: card.driving.driver, number: card.driving.number })}</span>}
            </div>
            <dl className="grid grid-cols-3 gap-2">
              {(
                [
                  ["truck.odometer", card.odometerKm === null ? "—" : grouped(card.odometerKm)],
                  ["truck.tanks", truck.tankLiters === null ? "—" : t("truck.liters", { value: grouped(truck.tankLiters) })],
                  ["truck.norm", truck.normL100km === null ? "—" : String(truck.normL100km)],
                ] as const
              ).map(([key, value]) => (
                <div key={key} className="min-w-0">
                  <dt className="truncate text-[12.5px] text-muted-foreground">{t(key)}</dt>
                  <dd className="text-[16.5px] font-bold tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          </div>

          <SectionTitle>{t("truck.papers")}</SectionTitle>
          <Rows label={t("truck.papers")}>
            {PAPERS.map((paper) => {
              const until = paper === "insurance" ? truck.insuranceUntil : truck.inspectionUntil;
              const left = until === null || today === null ? null : daysBetween(today, until);
              const due = until === null || (left !== null && left <= PAPER_DAYS);
              return (
                <Row
                  key={paper}
                  data-paper={paper}
                  title={t(paperTitle(paper))}
                  end={<span className={cn("font-medium", due && "text-warning")}>{until === null ? t("paper.none") : left !== null && left < 0 ? t("todo.paper.over") : t("paper.till", { day: dayText(until) })}</span>}
                  onClick={() => setOpen({ kind: "paper", paper })}
                />
              );
            })}
          </Rows>

          <SectionTitle>{t("truck.params")}</SectionTitle>
          <Rows label={t("truck.params")}>
            <Row title={t("truck.trailer")} end={t(`reference.trailer.${truck.trailerType}`)} />
            {truck.year !== null && <Row title={t("truck.year")} end={truck.year} />}
            {truck.trailerType === "ref" && truck.fridgeTankLiters !== null && <Row title={t("truck.fridge")} end={t("truck.liters", { value: truck.fridgeTankLiters })} />}
          </Rows>

          <SectionTitle>{t("truck.trips")}</SectionTitle>
          {card.trips.length === 0 ? (
            nothing(t("truck.noTrips"))
          ) : (
            <FewRows
              label={t("truck.trips")}
              rows={card.trips.map((trip) => (
                <Row
                  key={trip.id}
                  data-trip={trip.id}
                  title={t("truck.trip", { number: trip.number, driver: trip.driver })}
                  text={[
                    trip.startedOn === null ? t("truck.trip.new") : trip.closedOn === null ? t("truck.trip.going", { from: dayText(trip.startedOn).slice(0, 5) }) : t("truck.trip.days", { from: dayText(trip.startedOn).slice(0, 5), to: dayText(trip.closedOn).slice(0, 5) }),
                    trip.km === null ? null : t("truck.trip.km", { value: grouped(trip.km) }),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  end={<span className={cn(signOf(trip.profitUsdMinor) < 0 && "text-destructive")}>{wholeDollars(trip.profitUsdMinor)}</span>}
                  onClick={() => openTarget({ kind: "trip", id: trip.id })}
                />
              ))}
            />
          )}

          <SectionTitle
            end={
              <button type="button" className="flex cursor-pointer items-center gap-1 text-[14px] font-semibold disabled:opacity-40" disabled={today === null || known.length === 0} onClick={() => setOpen({ kind: "expense" })} data-action="expense">
                <Icon name="plus" size={15} stroke={2.2} />
                {t("truck.write")}
              </button>
            }
          >
            {t("truck.outside")}
          </SectionTitle>
          {card.expenses.length === 0 ? (
            nothing(t("truck.noOutside"))
          ) : (
            <FewRows
              label={t("truck.outside")}
              rows={card.expenses.map((expense) => (
                <Row key={expense.id} title={localName(expense, lang)} aside={dayText(expense.docDate).slice(0, 5)} end={shortMoney(expense.amountMinor, exponentIn(known, expense.currency), expense.currency, lang)} />
              ))}
            />
          )}
          {free && <Dock label={t("truck.build")} data-action="build" onClick={() => openTarget(card.next === null ? { kind: "build", id: truck.id } : { kind: "trip", id: card.next.id })} />}

          <Window open={open !== null} page={open !== null} onClose={() => setOpen(null)}>
            {open?.kind === "paper" && today !== null && <PaperForm truck={truck} paper={open.paper} until={open.paper === "insurance" ? truck.insuranceUntil : truck.inspectionUntil} today={today} currencies={known} onDone={done} onClose={() => setOpen(null)} />}
            {open?.kind === "expense" && isLoaded(desk.value) && (
              <ExpenseForm
                settings={desk.value}
                currencies={known}
                truck={truck}
                onClose={() => setOpen(null)}
                onDone={() => {
                  toast(t("cash.saved"));
                  done();
                }}
              />
            )}
          </Window>
        </>
      )}
    </section>
  );
}

/** What was spent on repairs in a month: by truck, and one by one. */
export function RepairsPage({ period, onTruck, onBack }: { period: ReportPeriod; onTruck: (id: number) => void; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const fetcher = useCallback(() => fetchRepairs({ from: period.from, to: period.to }), [period.from, period.to]);
  const { value, reload } = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  useTelegramBackButton(onBack);
  const report = isLoaded(value) ? value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  return (
    <section className={column} aria-label={t("repair.title")} data-page="repairs">
      <PageHead title={t("repair.title")} onBack={onBack} />
      <LoadState value={value} onRetry={reload} />
      {report !== null && (
        <>
          <Hero label={t(monthName(period.from))} value={wholeDollars(report.usdMinor)} />
          {report.records.length === 0 && nothing(t("repair.none"))}
          {report.trucks.length > 0 && (
            <>
              <SectionTitle>{t("repair.trucks")}</SectionTitle>
              <FewRows
                label={t("repair.trucks")}
                rows={report.trucks.map(({ truck, usdMinor }) => (
                  <Row key={truck?.id ?? "none"} title={truck?.plate ?? t("repair.company")} end={wholeDollars(usdMinor)} onClick={truck === null ? undefined : () => onTruck(truck.id)} />
                ))}
              />
              <SectionTitle>{t("repair.records")}</SectionTitle>
              <FewRows
                label={t("repair.records")}
                rows={report.records.map((record, index) => (
                  <Row
                    key={`${record.id}-${index}`}
                    title={localName(record, lang)}
                    text={[dayText(record.docDate).slice(0, 5), record.plate, record.trip === null ? null : t("repair.trip", { number: record.trip })].filter(Boolean).join(", ")}
                    end={shortMoney(record.amountMinor, exponentIn(known, record.currency), record.currency, lang)}
                  />
                ))}
              />
            </>
          )}
        </>
      )}
    </section>
  );
}

