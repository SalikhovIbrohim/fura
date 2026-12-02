import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  addPayment,
  allocatePayment,
  cancelPayment,
  changePayment,
  clientsApi,
  errorTextKey,
  fetchClientDebt,
  fetchCurrencies,
  fetchDebts,
  fetchPayment,
  fetchRates,
  incomeTypesApi,
  type ClientDebt,
  type Currency,
  type Debt,
  type DebtLoad,
  type Payment,
  type PaymentInput,
} from "@/api";
import { amountToInput, dayAfter, dayProblem, formatAmount, magnitude, newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { checkAllocation, isNegative, isZero, rateHint } from "@/payments";
import { dayText, formatRate } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { HistoryButton, HistoryView } from "./History";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * The debts of the clients: who owes how much and for how long, and the page of the client that is open. A payment
 * is recorded here, corrected, cancelled, and put on the loads by hand when the automatic way (the oldest unpaid load
 * first) is not what happened. Nothing is typed as free text: a client, a date, an income type, currencies and amounts.
 */
export function Debts() {
  // A link of the bot opens the page it names (client-<id>); the way back leads to the list, as from any other page.
  const { target, clearTarget } = useSession();
  const [openId, setOpenId] = useState<number | null>(() => (target?.kind === "client" ? target.id : null));
  useEffect(() => {
    if (target?.kind === "client") clearTarget();
  }, [target, clearTarget]);
  const back = useCallback(() => {
    setOpenId(null);
    window.scrollTo(0, 0);
  }, []);
  const open = useCallback((id: number) => {
    setOpenId(id);
    window.scrollTo(0, 0);
  }, []);
  return openId === null ? <DebtList onOpen={open} /> : <ClientPage id={openId} onBack={back} />;
}

/** An amount with its currency: "1 250 000.00 UZS". The sign is said in words beside it, never by a minus. */
const money = (minor: string, exponent: number, currency: string): string => `${formatAmount(magnitude(minor), exponent)}\u{A0}${currency}`;

/** What a balance is, in a word: a debt, money paid ahead, or nothing owed either way. */
const balanceKey = (minor: string): TextKey => (isZero(minor) ? "debts.settled" : isNegative(minor) ? "debts.prepaid" : "debts.owes");

function Notice({ children }: { children: ReactNode }) {
  return <p className="text-sm font-normal text-muted-foreground">{children}</p>;
}

/** The first of the lists that did not load, as the text to show; null when all of them did (or are still loading). */
const failed = (...lists: unknown[]): TextKey | null => (lists.find((list) => typeof list === "string") as TextKey | undefined) ?? null;

/** The list: one line per client and currency, the longest unpaid first, with the totals in dollars above it. */
function DebtList({ onOpen }: { onOpen: (clientId: number) => void }) {
  const t = useT();
  const [overdueOnly, setOverdueOnly] = useState(false);
  const fetcher = useCallback(() => fetchDebts({ overdue: overdueOnly }), [overdueOnly]);
  const list = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const [paying, setPaying] = useState(false);
  const page = isLoaded(list.value) ? list.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = page !== null && Array.isArray(currencies);

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.debts")}>
      <p className="text-muted-foreground">{t("debts.lead")}</p>
      <Button type="button" disabled={!ready} onClick={() => setPaying(true)}>
        <Icon name="plus" size={18} />
        {t("debts.pay")}
      </Button>
      <label className="flex cursor-pointer items-center justify-between gap-3 text-[15px]">
        <span>{t("debts.overdueOnly")}</span>
        <Switch checked={overdueOnly} onCheckedChange={setOverdueOnly} aria-label={t("debts.overdueOnly")} />
      </label>

      <LoadState value={list.value} onRetry={list.reload} />
      {page !== null && (
        <>
          <div className="glass-card grid gap-2 rounded-[26px] px-4 py-4" role="group" aria-label={t("debts.totals")} data-totals>
            <h3 className="text-[17px]">{t("debts.totals")}</h3>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[15px]">
              <dt className="text-muted-foreground">{t("debts.totals.owed")}</dt>
              <dd className="text-right font-bold whitespace-nowrap tabular-nums" data-total="owed">
                {t("cash.usd", { amount: formatAmount(page.totals.owedUsdMinor, 2) })}
              </dd>
              <dt className="text-muted-foreground">{t("debts.totals.prepaid")}</dt>
              <dd className="text-right whitespace-nowrap tabular-nums" data-total="prepaid">
                {t("cash.usd", { amount: formatAmount(page.totals.prepaidUsdMinor, 2) })}
              </dd>
              {page.totals.currencies.map((total) => (
                <div key={total.currency} className="contents" data-total={total.currency}>
                  <dt className="text-muted-foreground">
                    {total.currency} · {t(balanceKey(total.balanceMinor))}
                  </dt>
                  <dd className="text-right tabular-nums [overflow-wrap:anywhere]">{formatAmount(magnitude(total.balanceMinor), exponentOf(known, total.currency))}</dd>
                </div>
              ))}
            </dl>
            <p className="text-[13px] text-muted-foreground">
              {t("debts.totals.hint")} {t("debts.dueDays", { days: page.dueDays })}
            </p>
          </div>

          {page.debts.length === 0 ? (
            <p className="text-muted-foreground">{t(overdueOnly ? "debts.emptyOverdue" : "debts.empty")}</p>
          ) : (
            <ul className={listClass}>
              {page.debts.map((debt) => (
                <DebtRow key={`${debt.client.id}:${debt.currency}`} debt={debt} exponent={exponentOf(known, debt.currency)} onOpen={() => onOpen(debt.client.id)} />
              ))}
            </ul>
          )}
        </>
      )}

      <Dialog open={paying} onOpenChange={(next) => !next && setPaying(false)}>
        <DialogContent>
          {paying && ready && (
            <PaymentForm
              settings={page}
              currencies={known}
              onDone={(payment) => {
                setPaying(false);
                toast(t("payments.saved"));
                onOpen(payment.client.id);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** A line of the list: the client, what is owed (or paid ahead) in the currency and in dollars, how old the oldest unpaid load is. */
function DebtRow({ debt, exponent, onOpen }: { debt: Debt; exponent: number; onOpen: () => void }) {
  const t = useT();
  const prepaid = isNegative(debt.balanceMinor);
  return (
    <li data-debt={`${debt.client.id}:${debt.currency}`} data-overdue={debt.overdue || undefined}>
      <button type="button" className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3 text-left -outline-offset-2 active:bg-muted" onClick={onOpen}>
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{debt.client.name}</span>
          <span className={cn("ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]", prepaid && "text-success")}>{money(debt.balanceMinor, exponent, debt.currency)}</span>
        </span>
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-[13px] text-muted-foreground">
          <span>{t(balanceKey(debt.balanceMinor))}</span>
          {debt.currency !== "USD" && <span className="ml-auto whitespace-nowrap tabular-nums">{t("cash.usd", { amount: formatAmount(magnitude(debt.usdMinor), 2) })}</span>}
        </span>
        {debt.oldestDays !== null && (
          <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
            {t("debts.oldest", { days: debt.oldestDays })} · {t("debts.unpaidLoads", { count: debt.unpaidLoads })}
          </span>
        )}
        {(debt.overdue || !isZero(debt.unallocatedMinor)) && (
          <span className="flex flex-wrap items-center gap-1.5">
            {debt.overdue && <Badge variant="destructive">{t("debts.badge.overdue")}</Badge>}
            {!isZero(debt.unallocatedMinor) && <Badge variant="secondary">{t("debts.badge.prepaid")}</Badge>}
          </span>
        )}
      </button>
    </li>
  );
}

/** The window that is open on the page of a client. */
type Open = null | { kind: "pay" } | { kind: "edit"; payment: Payment } | { kind: "menu"; payment: Payment } | { kind: "allocate"; payment: Payment };

/** What a load of the pages of debts is called: its route, or what it is when it has none. */
function loadTitle(load: Pick<DebtLoad, "fromCity" | "toCity">, t: ReturnType<typeof useT>, lang: ReturnType<typeof useLang>): string {
  return load.fromCity !== null && load.toCity !== null ? `${localName(load.fromCity, lang)} → ${localName(load.toCity, lang)}` : t("debts.load.opening");
}

/**
 * The page of a client: for every currency the figures of the debt, the loads that are not paid in full (the oldest
 * first) and the payments (the newest first). Every figure comes from the server.
 */
function ClientPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const fetcher = useCallback(() => fetchClientDebt(id), [id]);
  const page = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  // Inside Telegram its own back button leads to the list.
  useTelegramBackButton(onBack);

  const detail = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = detail !== null && Array.isArray(currencies);

  /** Something of the client was written: the window goes, and the page is read again. */
  function done(message: string) {
    setOpen(null);
    toast(message);
    page.refresh();
  }

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={detail ? detail.client.name : t("section.debts")}>
      {/* Inside Telegram its own back button takes the place of this one. */}
      <button type="button" className="-ml-1 flex w-fit cursor-pointer items-center gap-1 rounded-md text-[15px] font-semibold text-muted-foreground [.tg-app_&]:hidden" onClick={onBack}>
        <Icon name="chevronLeft" size={18} stroke={2.2} />
        {t("debts.back")}
      </button>
      <LoadState value={page.value} onRetry={page.reload} />
      {detail !== null && (
        <>
          <div className="glass-card grid gap-3 rounded-[26px] px-4 py-4" data-client={detail.client.id}>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
              <h3 className="min-w-0 text-[22px] leading-tight [overflow-wrap:anywhere]">{detail.client.name}</h3>
              {!detail.client.isActive && <Badge variant="outline">{t("debts.clientOff")}</Badge>}
            </div>
            <Button type="button" disabled={!ready} onClick={() => setOpen({ kind: "pay" })}>
              <Icon name="plus" size={18} />
              {t("debts.pay")}
            </Button>
          </div>

          {detail.currencies.length === 0 && <p className="text-muted-foreground">{t("debts.nothing")}</p>}
          {detail.currencies.map((currency) => (
            <CurrencyBlock key={currency.currency} figures={currency} exponent={exponentOf(known, currency.currency)} currencies={known} onMenu={(payment) => setOpen({ kind: "menu", payment })} />
          ))}

          <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
            <DialogContent>
              {open?.kind === "pay" && ready && <PaymentForm settings={detail} currencies={known} clientId={detail.client.id} onDone={() => done(t("payments.saved"))} />}
              {open?.kind === "edit" && ready && <PaymentForm settings={detail} currencies={known} editing={open.payment} onDone={() => done(t("payments.changed"))} />}
              {open?.kind === "allocate" && ready && <AllocationForm payment={open.payment} currencies={known} onDone={() => done(t("allocation.saved"))} />}
              {open?.kind === "menu" && (
                <PaymentMenu
                  payment={open.payment}
                  currencies={known}
                  canEdit={ready}
                  onEdit={() => setOpen({ kind: "edit", payment: open.payment })}
                  onAllocate={() => setOpen({ kind: "allocate", payment: open.payment })}
                  onCancelled={() => done(t("payments.cancelled"))}
                  onStale={page.refresh}
                />
              )}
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
      <dd className="text-right tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

type CurrencyBlockProps = { figures: ClientDebt["currencies"][number]; exponent: number; currencies: readonly Currency[]; onMenu: (payment: Payment) => void };

/** One currency of a client: what is accrued, paid and left; the unpaid loads; the payments. */
function CurrencyBlock({ figures, exponent, currencies, onMenu }: CurrencyBlockProps) {
  const t = useT();
  const lang = useLang();
  const { currency } = figures;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3" data-currency={currency}>
      <div className="glass-card grid gap-2 rounded-[26px] px-4 py-4" role="group" aria-label={t("debts.figures", { currency })}>
        <h3 className="text-[17px]">{t("debts.figures", { currency })}</h3>
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[15px]">
          <Fact name={t("debts.accrued")}>{formatAmount(figures.accruedMinor, exponent)}</Fact>
          <Fact name={t("debts.paid")}>{formatAmount(figures.paidMinor, exponent)}</Fact>
          <div className="col-span-2 mt-0.5 flex flex-wrap items-baseline justify-between gap-x-4 border-t pt-2" data-figure="balance">
            <dt className="font-semibold">{t(balanceKey(figures.balanceMinor))}</dt>
            <dd className={cn("ml-auto text-right text-[19px] leading-tight font-bold tabular-nums [overflow-wrap:anywhere]", isNegative(figures.balanceMinor) && "text-success")}>{money(figures.balanceMinor, exponent, currency)}</dd>
          </div>
          {currency !== "USD" && <Fact name={t("debts.inUsd")}>{t("cash.usd", { amount: formatAmount(magnitude(figures.usdMinor), 2) })}</Fact>}
        </dl>
        {!isZero(figures.unallocatedMinor) && <p className="text-[13px] text-muted-foreground">{t("debts.unallocated", { amount: money(figures.unallocatedMinor, exponent, currency) })}</p>}
      </div>

      <h4 className="mt-1 text-[15px] font-semibold">{t("debts.loads")}</h4>
      {figures.loads.length === 0 ? (
        <p className="text-muted-foreground">{t("debts.loads.empty")}</p>
      ) : (
        <ul className={listClass} aria-label={t("debts.loads")}>
          {figures.loads.map((load) => (
            <li key={load.id} className="grid grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3" data-load={load.id} data-overdue={load.overdue || undefined}>
              <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{loadTitle(load, t, lang)}</span>
                <span className="ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{t("debts.load.remainder", { amount: money(load.remainderMinor, exponent, currency) })}</span>
              </span>
              <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                {load.trip !== null && `${t("cash.tripOf", { number: load.trip.number })} · `}
                {dayText(load.loadDate)} · {t("debts.load.days", { days: load.days })}
              </span>
              <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                {t("debts.load.paidOf", { paid: formatAmount(load.paidMinor, exponent), amount: money(load.amountMinor, exponent, currency) })}
              </span>
              {load.overdue && <Badge variant="destructive">{t("debts.badge.overdue")}</Badge>}
            </li>
          ))}
        </ul>
      )}

      <h4 className="mt-1 text-[15px] font-semibold">{t("debts.payments")}</h4>
      {figures.payments.length === 0 ? (
        <p className="text-muted-foreground">{t("debts.payments.empty")}</p>
      ) : (
        <ul className={listClass} aria-label={t("debts.payments")}>
          {figures.payments.map((payment) => {
            const received = money(payment.receivedAmountMinor, exponentOf(currencies, payment.receivedCurrency), payment.receivedCurrency);
            return (
              <li key={payment.id} className="flex items-center gap-2 py-3 pr-2 pl-4" data-payment={payment.id}>
                <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <span className="min-w-0 font-semibold">{dayText(payment.docDate)}</span>
                    <span className="ml-auto text-right font-semibold text-success tabular-nums [overflow-wrap:anywhere]">{received}</span>
                  </span>
                  <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{localName(payment.incomeType, lang)}</span>
                  {payment.receivedCurrency !== payment.settledCurrency && (
                    <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{t("debts.payment.settled", { amount: money(payment.settledAmountMinor, exponent, currency) })}</span>
                  )}
                  <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                    {t("debts.payment.allocated", { amount: formatAmount(payment.allocatedMinor, exponent) })}
                    {!isZero(payment.unallocatedMinor) && ` · ${t("debts.payment.unallocated", { amount: formatAmount(payment.unallocatedMinor, exponent) })}`}
                  </span>
                  {!isZero(payment.unallocatedMinor) && <Badge variant="secondary">{t("debts.badge.prepaid")}</Badge>}
                </span>
                <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("debts.payment.actionsOf", { name: `${dayText(payment.docDate)}, ${received}` })} onClick={() => onMenu(payment)}>
                  <Icon name="more" size={20} stroke={2.8} />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type PaymentFormProps = {
  /** The server's "today" and the day the periods are closed through. */
  settings: { today: string; closedThrough: string | null };
  currencies: readonly Currency[];
  /** The form was opened from the page of this client: the client is picked already (and can still be changed). */
  clientId?: number;
  /** The payment being corrected; none for a new one. */
  editing?: Payment;
  onDone: (payment: Payment) => void;
};

/**
 * The form of a payment: the client, the day, the income type, the currency and the amount that came. The switch
 * "the debt is in another currency" opens the other side: the currency of the debt and how much of it was closed,
 * with the rate the two amounts make beside the reference rate of the day. The ids of the payment and of its
 * document are made once, when the form opens: sent twice, the payment is recorded once.
 */
function PaymentForm({ settings, currencies, clientId: presetClient, editing, onDone }: PaymentFormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const [clients] = useLoaded(clientsApi.fetch);
  const [incomeTypes] = useLoaded(incomeTypesApi.fetch);
  // A payment of a closed period keeps its day on the screen; its correction is dated today by the server.
  const fromClosedPeriod = editing !== undefined && dayProblem(editing.docDate, settings.today, settings.closedThrough) === "closed";

  const firstCurrency = currencies.find((item) => item.isActive)?.code ?? "";
  const [clientId, setClientId] = useState(editing ? String(editing.client.id) : presetClient !== undefined ? String(presetClient) : "");
  const [docDate, setDocDate] = useState(editing?.docDate ?? settings.today);
  const [incomeTypeId, setIncomeTypeId] = useState(editing ? String(editing.incomeType.id) : "");
  const [receivedCurrency, setReceivedCurrency] = useState(editing?.receivedCurrency ?? firstCurrency);
  const [received, setReceived] = useState(editing ? amountToInput(editing.receivedAmountMinor, exponentOf(currencies, editing.receivedCurrency)) : "");
  const [other, setOther] = useState(editing !== undefined && editing.settledCurrency !== editing.receivedCurrency);
  const [settledCurrency, setSettledCurrency] = useState(editing && editing.settledCurrency !== editing.receivedCurrency ? editing.settledCurrency : "");
  const [settled, setSettled] = useState(editing && editing.settledCurrency !== editing.receivedCurrency ? amountToInput(editing.settledAmountMinor, exponentOf(currencies, editing.settledCurrency)) : "");

  // The reference rates of the day of the payment, for the hint: read when the other side is open, and again for another day.
  const ratesOf = useCallback(() => (other && /^\d{4}-\d{2}-\d{2}$/.test(docDate) && docDate <= settings.today ? fetchRates(docDate) : Promise.resolve(null)), [other, docDate, settings.today]);
  const [rates] = useLoaded(ratesOf);

  // What the payment has already stays in its lists, whatever has become of it since.
  const clientOptions = (Array.isArray(clients) ? clients : []).filter((client) => client.isActive || client.id === editing?.client.id).map((client) => ({ value: String(client.id), label: client.name }));
  const typeOptions = (Array.isArray(incomeTypes) ? incomeTypes : []).filter((type) => type.isActive || type.id === editing?.incomeType.id).map((type) => ({ value: String(type.id), label: localName(type, lang) }));
  const optionsOf = (kept: string | undefined, without?: string) =>
    currencies.filter((item) => (item.isActive || item.code === kept) && item.code !== without).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  const receivedExponent = exponentOf(currencies, receivedCurrency);
  const settledExponent = exponentOf(currencies, settledCurrency);
  const hint =
    other && settledCurrency !== ""
      ? rateHint(
          { currency: receivedCurrency, amountMinor: parseAmount(received, receivedExponent) ?? "", exponent: receivedExponent },
          { currency: settledCurrency, amountMinor: parseAmount(settled, settledExponent) ?? "", exponent: settledExponent },
          (code) => (isLoaded(rates) ? (rates.rates.find((rate) => rate.currency === code)?.unitsPerUsd ?? null) : null),
        )
      : null;

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (clientId === "") return "payments.badClient";
      if (!fromClosedPeriod && dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      if (incomeTypeId === "") return "payments.badIncomeType";
      const picked = currencies.find((item) => item.code === receivedCurrency);
      if (!picked) return "cash.badCurrency";
      const receivedAmountMinor = parseAmount(received, picked.minorExponent);
      if (receivedAmountMinor === null) return "cash.badAmount";
      const input: PaymentInput = { documentId: ids.documentId, clientId: Number(clientId), incomeTypeId: Number(incomeTypeId), docDate, receivedCurrency, receivedAmountMinor };
      if (other) {
        const debt = currencies.find((item) => item.code === settledCurrency);
        if (!debt || debt.code === receivedCurrency) return "payments.badSettledCurrency";
        const settledAmountMinor = parseAmount(settled, debt.minorExponent);
        if (settledAmountMinor === null) return "payments.badSettledAmount";
        Object.assign(input, { settledCurrency, settledAmountMinor });
      }
      if (!editing) return addPayment({ ...input, id: ids.id }).then(onDone);
      // Nothing was changed: nothing is sent.
      const same =
        input.clientId === editing.client.id &&
        input.incomeTypeId === editing.incomeType.id &&
        input.docDate === editing.docDate &&
        input.receivedCurrency === editing.receivedCurrency &&
        input.receivedAmountMinor === editing.receivedAmountMinor &&
        (input.settledCurrency ?? input.receivedCurrency) === editing.settledCurrency &&
        (input.settledAmountMinor ?? input.receivedAmountMinor) === editing.settledAmountMinor;
      return same ? Promise.resolve(onDone(editing)) : changePayment(editing.id, input).then(onDone);
    });

  const problem = failed(clients, incomeTypes);
  return (
    <FormFrame title={t(editing ? "payments.edit.title" : "payments.new.title")} lead={t(editing ? "payments.edit.lead" : "payments.new.lead")} submitLabel={t(editing ? "common.save" : "cash.form.submit")} state={state} onSubmit={submit}>
      <Field label={t("payments.field.client")}>
        <Select name="clientId" aria-label={t("payments.field.client")} value={clientId} onChange={setClientId} options={clientOptions} disabled={!Array.isArray(clients)} />
        {Array.isArray(clients) && clientOptions.length === 0 && <Notice>{t("payments.noClients")}</Notice>}
      </Field>
      <Label>
        {t("cash.field.date")}
        <Input
          type="date"
          name="docDate"
          required
          value={docDate}
          max={settings.today}
          min={settings.closedThrough === null || fromClosedPeriod ? undefined : dayAfter(settings.closedThrough)}
          disabled={fromClosedPeriod}
          onChange={(event) => setDocDate(event.target.value)}
        />
        {fromClosedPeriod && <span className="text-sm font-normal text-muted-foreground">{t("cash.closedHint")}</span>}
      </Label>
      <Field label={t("payments.field.incomeType")}>
        <Select name="incomeTypeId" aria-label={t("payments.field.incomeType")} value={incomeTypeId} onChange={setIncomeTypeId} options={typeOptions} disabled={!Array.isArray(incomeTypes)} />
        {Array.isArray(incomeTypes) && typeOptions.length === 0 && <Notice>{t("payments.noIncomeTypes")}</Notice>}
      </Field>
      {problem && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(problem)}
        </p>
      )}
      <Field label={t("payments.field.receivedCurrency")}>
        <Select name="receivedCurrency" aria-label={t("payments.field.receivedCurrency")} value={receivedCurrency} onChange={setReceivedCurrency} options={optionsOf(editing?.receivedCurrency)} />
      </Field>
      <Label>
        {receivedCurrency === "" ? t("cash.field.amount") : t("payments.field.received", { currency: receivedCurrency })}
        <Input name="received" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} required value={received} onChange={(event) => setReceived(event.target.value)} />
      </Label>

      <label className="flex cursor-pointer items-center justify-between gap-3 text-base font-semibold">
        <span>{t("payments.otherCurrency")}</span>
        <Switch checked={other} onCheckedChange={setOther} aria-label={t("payments.otherCurrency")} />
      </label>
      {other && (
        <>
          <Field label={t("payments.field.settledCurrency")}>
            <Select name="settledCurrency" aria-label={t("payments.field.settledCurrency")} value={settledCurrency} onChange={setSettledCurrency} options={optionsOf(editing?.settledCurrency, receivedCurrency)} />
          </Field>
          <Label>
            {settledCurrency === "" ? t("payments.field.settledCurrency") : t("payments.field.settled", { currency: settledCurrency })}
            <Input name="settled" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} value={settled} onChange={(event) => setSettled(event.target.value)} />
          </Label>
          {hint !== null && (
            <p className={cn(alertVariants({ variant: "info" }), "grid gap-1 text-[15px]")} role="status" data-rate-hint>
              <span className="tabular-nums" data-rate="implied">
                {t("payments.rate.implied", { base: hint.base, quote: hint.quote, rate: formatRate(hint.implied) })}
              </span>
              <span className="tabular-nums" data-rate="reference">
                {hint.reference === null ? t("payments.rate.noReference") : t("payments.rate.reference", { date: dayText(docDate), base: hint.base, quote: hint.quote, rate: formatRate(hint.reference) })}
              </span>
              <span className="text-[13px] text-muted-foreground">{t("payments.rate.hint")}</span>
            </p>
          )}
        </>
      )}
    </FormFrame>
  );
}

type MenuProps = {
  payment: Payment;
  currencies: readonly Currency[];
  canEdit: boolean;
  onEdit: () => void;
  onAllocate: () => void;
  onCancelled: () => void;
  /** The payment turned out to be changed already: what is on the page behind the window is out of date. */
  onStale: () => void;
};

/**
 * The menu of a payment: what it is, and what can be done with it. It can be corrected, put on the loads by hand, and
 * cancelled after a second step that asks (on the page itself: no window of the browser).
 */
function PaymentMenu({ payment, currencies, canEdit, onEdit, onAllocate, onCancelled, onStale }: MenuProps) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const settledExponent = exponentOf(currencies, payment.settledCurrency);
  const received = money(payment.receivedAmountMinor, exponentOf(currencies, payment.receivedCurrency), payment.receivedCurrency);
  const title = `${payment.client.name} · ${dayText(payment.docDate)}`;

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancelPayment(payment.id);
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // Somebody was quicker: the page behind this window is read again.
      if (errorTextKey(caught) === "error.already_hidden") onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <HistoryView entity="payment" id={payment.id} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t("payments.confirm.title")}</DialogTitle>
        <DialogDescription>{t("payments.confirm.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{payment.client.name}</span>
          <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {dayText(payment.docDate)} · {received}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || error === "error.already_hidden"} onClick={() => void cancel()}>
          {busy ? t("cash.cancelling") : t("payments.confirm.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setStep("menu")}>
          {t("payments.confirm.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("payments.detail.received")}>{received}</Fact>
        {payment.receivedCurrency !== payment.settledCurrency && <Fact name={t("payments.detail.settled")}>{money(payment.settledAmountMinor, settledExponent, payment.settledCurrency)}</Fact>}
        {payment.receivedCurrency !== "USD" && <Fact name={t("cash.detail.usd")}>{t("cash.usd", { amount: formatAmount(payment.usdMinor, 2) })}</Fact>}
        {!isZero(payment.fxUsdMinor) && <Fact name={t("payments.detail.fx")}>{t("cash.usd", { amount: formatAmount(payment.fxUsdMinor, 2) })}</Fact>}
        <Fact name={t("payments.field.incomeType")}>{localName(payment.incomeType, lang)}</Fact>
        <Fact name={t("payments.detail.allocated")}>{money(payment.allocatedMinor, settledExponent, payment.settledCurrency)}</Fact>
        <Fact name={t("payments.detail.unallocated")}>{money(payment.unallocatedMinor, settledExponent, payment.settledCurrency)}</Fact>
      </dl>
      <div className="grid gap-2">
        <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onEdit}>
          <Icon name="edit" size={18} />
          {t("payments.menu.edit")}
        </Button>
        <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onAllocate}>
          <Icon name="debts" size={18} />
          {t("payments.menu.allocate")}
        </Button>
        <HistoryButton onClick={() => setStep("history")} />
        <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
          <Icon name="x" size={18} />
          {t("payments.menu.cancel")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The manual allocation of a payment: the loads of its client in its currency that are not paid in full (and those
 * it has a part in), each with a field for what this payment gives it, filled in with what the automatic allocation
 * gave. What is left of the payment is counted while the person types, and nothing is sent that the server would
 * refuse: an amount that is none, more than a load is, more in all than the payment.
 */
function AllocationForm({ payment, currencies, onDone }: { payment: Payment; currencies: readonly Currency[]; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [showPaid, setShowPaid] = useState(false);
  const fetcher = useCallback(() => fetchPayment(payment.id, { paid: showPaid }), [payment.id, showPaid]);
  const [page, , reload] = useLoaded(fetcher);
  const exponent = exponentOf(currencies, payment.settledCurrency);
  // What the person typed, by load. A load that comes into the list starts with what the payment holds of it now.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const loads = isLoaded(page) ? page.loads : null;
  useEffect(() => {
    if (loads === null) return;
    setTyped((current) => Object.fromEntries(loads.map((load) => [load.id, current[load.id] ?? (isZero(load.allocatedMinor) ? "" : amountToInput(load.allocatedMinor, exponent))])));
  }, [loads, exponent]);

  const rows = (loads ?? []).map((load) => ({ loadId: load.id, amountMinor: load.amountMinor, text: typed[load.id] ?? "" }));
  const settledMinor = isLoaded(page) ? page.payment.settledAmountMinor : payment.settledAmountMinor;
  const check = checkAllocation(settledMinor, exponent, rows);
  const over = isNegative(check.remainderMinor);

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (loads === null) return "reference.loadFailed";
      if (check.problem !== null) return `allocation.${check.problem}`;
      return allocatePayment(payment.id, check.allocations).then(onDone);
    });
  /** Back to the automatic allocation: the oldest unpaid load first. */
  const automatic = (event: { preventDefault: () => void }) => state.submit(event as FormEvent, () => allocatePayment(payment.id, []).then(onDone));

  return (
    <FormFrame title={t("allocation.title")} lead={t("allocation.lead")} submitLabel={t("allocation.submit")} state={state} onSubmit={submit}>
      <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
        <span className="font-semibold [overflow-wrap:anywhere]">{payment.client.name}</span>
        <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{t("allocation.payment", { date: dayText(payment.docDate), amount: money(settledMinor, exponent, payment.settledCurrency) })}</span>
      </p>
      <label className="flex cursor-pointer items-center justify-between gap-3 text-[15px] font-normal">
        <span>{t("allocation.showPaid")}</span>
        <Switch checked={showPaid} onCheckedChange={setShowPaid} aria-label={t("allocation.showPaid")} />
      </label>
      <LoadState value={page} onRetry={reload} />
      {loads !== null && loads.length === 0 && <Notice>{t("allocation.noLoads")}</Notice>}
      {loads !== null && loads.length > 0 && (
        <ul className="grid gap-3">
          {loads.map((load) => {
            const name = `${loadTitle(load, t, lang)}, ${dayText(load.loadDate)}`;
            // What the other payments of the client hold of this load now.
            const others = (BigInt(load.paidMinor) - BigInt(load.allocatedMinor)).toString();
            const wrong = check.loadId === load.id;
            return (
              <li key={load.id} className="grid gap-1.5" data-load={load.id}>
                <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-[15px] font-semibold">
                  <span className="min-w-0 [overflow-wrap:break-word]">{loadTitle(load, t, lang)}</span>
                  <span className="ml-auto text-[13px] font-normal text-muted-foreground">
                    {load.trip !== null && `${t("cash.tripOf", { number: load.trip.number })} · `}
                    {dayText(load.loadDate)}
                  </span>
                </span>
                <span className="text-[13px] font-normal text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                  {t("allocation.load.amount", { amount: money(load.amountMinor, exponent, load.currency) })}
                  {!isZero(others) && ` · ${t("allocation.load.others", { amount: formatAmount(others, exponent) })}`}
                </span>
                <Input
                  name={`allocation-${load.id}`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0"
                  maxLength={32}
                  aria-label={t("allocation.fieldOf", { name })}
                  aria-invalid={wrong || undefined}
                  value={typed[load.id] ?? ""}
                  onChange={(event) => setTyped((current) => ({ ...current, [load.id]: event.target.value }))}
                />
                {wrong && check.problem !== null && <span className="text-sm font-normal text-destructive">{t(`allocation.${check.problem}`)}</span>}
              </li>
            );
          })}
        </ul>
      )}
      <p className={cn(alertVariants({ variant: over ? "destructive" : "info" }), "tabular-nums")} role="status" data-remainder={check.remainderMinor}>
        {over ? t("allocation.over", { amount: money(check.remainderMinor, exponent, payment.settledCurrency) }) : t("allocation.remainder", { amount: money(check.remainderMinor, exponent, payment.settledCurrency) })}
      </p>
      <Notice>{t("allocation.othersHint")}</Notice>
      <Button type="button" variant="outline" disabled={state.busy} onClick={automatic}>
        {t("allocation.auto")}
      </Button>
    </FormFrame>
  );
}
