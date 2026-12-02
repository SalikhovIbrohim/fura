import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  cancelAdvance,
  cancelCashDocument,
  cancelSalaryOffset,
  changeAdvance,
  errorTextKey,
  fetchConfirmedAdvances,
  fetchCurrencies,
  fetchDriverSalaries,
  fetchDriverSalary,
  fetchDriverWallet,
  fetchDriverWallets,
  fetchTrips,
  issueAdvance,
  offsetSalary,
  paySalary,
  recordWalletReturn,
  unconfirmAdvance,
  type Advance,
  type AdvanceInput,
  type Currency,
  type DriverSalaryPage,
  type Salary,
  type SalaryEntry,
  type Trip,
  type Wallet,
  type WalletDriver,
} from "@/api";
import { amountToInput, dayAfter, dayProblem, formatAmount, newId, parseAmount } from "@/cash";
import { magnitude, salaryLabel, salaryState } from "@/closing";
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
import { confirmProblemOf } from "@/mirrors";
import { isZero } from "@/payments";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { OPEN_TRIP_STATUSES } from "@/trips";
import { advanceChanged, defaultTripId, isEmptyWallet, money, returnCurrency, signedMoney, tripChoices } from "@/wallet";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { HistoryButton, HistoryView } from "./History";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";
import { DriverSpending } from "./Spending";
import { MovementRow } from "./Wallet";

/**
 * The money on the drivers' hands, for the owner and the admin: the list of the drivers with what each holds and
 * what waits for his confirmation, and the page of the driver that is open. An advance is issued here, corrected and
 * cancelled while the driver has not confirmed it, and money a driver hands back is recorded. The salary is here
 * too: what was accrued to the driver for his confirmed trips, what was paid, what is left, the payout from the cash
 * desk and the offset with what he holds. Nothing is typed as free text: a driver, a trip, a date, a currency and an
 * amount.
 */
export function Drivers() {
  // A link of the bot opens the page it names (driver-<id>); the way back leads to the list, as from any other page.
  const { target, clearTarget } = useSession();
  const [openId, setOpenId] = useState<number | null>(() => (target?.kind === "driver" ? target.id : null));
  useEffect(() => {
    if (target?.kind === "driver") clearTarget();
  }, [target, clearTarget]);
  const back = useCallback(() => {
    setOpenId(null);
    window.scrollTo(0, 0);
  }, []);
  const open = useCallback((id: number) => {
    setOpenId(id);
    window.scrollTo(0, 0);
  }, []);
  return openId === null ? <DriverList onOpen={open} /> : <DriverPage id={openId} onBack={back} />;
}

/** US cents as dollars to read: "1 234.56 $", "−110.53 $". */
const dollars = (t: ReturnType<typeof useT>, minor: string): string => t("cash.usd", { amount: formatAmount(minor, 2) });

/** The list: every driver in use (and any other that still holds something), with the totals in dollars above it. */
function DriverList({ onOpen }: { onOpen: (driverId: number) => void }) {
  const t = useT();
  const list = useFresh(fetchDriverWallets);
  const page = isLoaded(list.value) ? list.value : null;
  // The salaries beside the wallets: what is left to pay to each. The list is worth reading without them, too.
  const [salaries] = useLoaded(fetchDriverSalaries);
  const paid = salaries !== null && typeof salaries === "object" ? salaries : null;
  const salaryOf = (driverId: number): Salary | undefined => paid?.drivers.find((item) => item.driver.id === driverId)?.salary;

  return (
    <section className="grid w-full grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("cash.tab.drivers")}>
      <p className="text-muted-foreground">{t("drivers.lead")}</p>
      <LoadState value={list.value} onRetry={list.reload} />
      {page !== null && (
        <>
          <div className="glass-card grid gap-2 rounded-[26px] px-4 py-4" role="group" aria-label={t("drivers.totals")} data-totals>
            <h3 className="text-[17px]">{t("drivers.totals")}</h3>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[15px]">
              <dt className="text-muted-foreground">{t("drivers.totals.net")}</dt>
              <dd className={cn("text-right text-[19px] leading-tight font-bold whitespace-nowrap tabular-nums", page.totals.netUsdMinor.startsWith("-") && "text-destructive")} data-total="net">
                {dollars(t, page.totals.netUsdMinor)}
              </dd>
              <dt className="text-muted-foreground">{t("drivers.totals.pending")}</dt>
              <dd className="text-right whitespace-nowrap tabular-nums" data-total="pending">
                {dollars(t, page.totals.pendingUsdMinor)}
              </dd>
              {paid !== null && (
                <>
                  <dt className="text-muted-foreground">{t("drivers.totals.payable")}</dt>
                  <dd className="text-right whitespace-nowrap tabular-nums" data-total="payable">
                    {dollars(t, paid.totals.payableUsdMinor)}
                  </dd>
                </>
              )}
            </dl>
            <p className="text-[13px] text-muted-foreground">{t("drivers.totals.hint")}</p>
          </div>

          {page.drivers.length === 0 ? (
            <p className="text-muted-foreground">{t("drivers.empty")}</p>
          ) : (
            <ul className={listClass}>
              {page.drivers.map(({ driver, wallet }) => (
                <li key={driver.id} data-driver={driver.id} data-overdrawn={wallet.overdrawn || undefined}>
                  <button type="button" className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)] gap-1 px-4 py-3 text-left -outline-offset-2 active:bg-muted" onClick={() => onOpen(driver.id)}>
                    <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{driver.name}</span>
                      <span className={cn("ml-auto text-right font-semibold whitespace-nowrap tabular-nums", wallet.overdrawn && "text-destructive")}>{dollars(t, wallet.netUsdMinor)}</span>
                    </span>
                    <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{driver.trip === null ? t("drivers.noTrip") : t("drivers.trip", { number: driver.trip.number })}</span>
                    {!isZero(wallet.pendingUsdMinor) && <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{t("drivers.pending", { amount: dollars(t, wallet.pendingUsdMinor) })}</span>}
                    <SalaryLine salary={salaryOf(driver.id)} />
                    <DriverBadges driver={driver} wallet={wallet} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

/** A line of the list about the salary of a driver, when something is left of it either way: owed to him, or owed by him. */
function SalaryLine({ salary }: { salary: Salary | undefined }) {
  const t = useT();
  if (salary === undefined || salaryState(salary) === "settled") return null;
  const debt = salaryState(salary) === "debt";
  return (
    <span className={cn("text-[13px] tabular-nums [overflow-wrap:anywhere]", debt ? "text-destructive" : "text-muted-foreground")} data-salary={salary.payableUsdMinor}>
      {t(debt ? "salary.list.debt" : "salary.list.payable", { amount: dollars(t, magnitude(salary.payableUsdMinor)) })}
    </span>
  );
}

/** What is worth a glance about a driver: the wallet below zero, no account (or no access) to confirm with, a card that is switched off. */
function DriverBadges({ driver, wallet }: { driver: WalletDriver; wallet: Wallet }) {
  const t = useT();
  const problem = confirmProblemOf(driver);
  if (!wallet.overdrawn && problem === null && driver.isActive) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {wallet.overdrawn && <Badge variant="destructive">{t("drivers.badge.overdrawn")}</Badge>}
      {problem === "noAccount" && <Badge variant="outline">{t("drivers.badge.noAccount")}</Badge>}
      {problem === "noAccess" && <Badge variant="outline">{t("drivers.badge.noAccess")}</Badge>}
      {!driver.isActive && <Badge variant="outline">{t("drivers.badge.off")}</Badge>}
    </span>
  );
}

/** The window that is open on the page of a driver. */
type Open = null | { kind: "issue" } | { kind: "return" } | { kind: "edit"; advance: Advance } | { kind: "menu"; advance: Advance } | { kind: "pay"; how: "payout" | "offset" } | { kind: "entry"; entry: SalaryEntry };

/**
 * The page of a driver: what he holds, the advances that wait for his confirmation, what moved in his wallet, and the
 * two things the owner does: hand out an advance, take money back into the cash desk. Every figure comes from the
 * server, which counts it from the journal.
 */
function DriverPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const { me, lost, refused } = useSession();
  const fetcher = useCallback(() => fetchDriverWallet(id), [id]);
  const page = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  // What the driver has confirmed, for the admin alone: only the admin takes a confirmation back.
  const admin = me.role === "admin";
  const confirmedOf = useCallback((): Promise<Advance[]> => (admin ? fetchConfirmedAdvances(id) : Promise.resolve([])), [admin, id]);
  const [confirmed, , reloadConfirmed] = useLoaded(confirmedOf);
  const salaryFetcher = useCallback(() => fetchDriverSalary(id), [id]);
  const salary = useFresh(salaryFetcher);
  const [open, setOpen] = useState<Open>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // Inside Telegram its own back button leads to the list.
  useTelegramBackButton(onBack);

  const detail = isLoaded(page.value) ? page.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = detail !== null && Array.isArray(currencies);

  /** What is on the page is out of date: it is read again, quietly. */
  function stale() {
    page.refresh();
    salary.refresh();
    reloadConfirmed();
  }

  /** Something of the driver was written: the window goes, and the page is read again. */
  function done(message: string) {
    setOpen(null);
    toast(message);
    stale();
  }

  async function more() {
    if (detail === null || detail.nextBefore === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchDriverWallet(id, { before: detail.nextBefore });
      page.setValue((current) => (isLoaded(current) && current === detail ? { ...current, movements: [...current.movements, ...next.movements], nextBefore: next.nextBefore } : current));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="grid w-full grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={detail ? detail.driver.name : t("cash.tab.drivers")}>
      {/* Inside Telegram its own back button takes the place of this one. */}
      <button type="button" className="-ml-1 flex w-fit cursor-pointer items-center gap-1 rounded-md text-[15px] font-semibold text-muted-foreground [.tg-app_&]:hidden" onClick={onBack}>
        <Icon name="chevronLeft" size={18} stroke={2.2} />
        {t("drivers.back")}
      </button>
      <LoadState value={page.value} onRetry={page.reload} />
      {detail !== null && (
        <>
          <div className="glass-card grid gap-3 rounded-[26px] px-4 py-4" data-driver={detail.driver.id}>
            <div className="grid gap-1">
              <h3 className="min-w-0 text-[22px] leading-tight [overflow-wrap:anywhere]">{detail.driver.name}</h3>
              <p className="text-[14px] text-muted-foreground">{detail.driver.trip === null ? t("drivers.noTrip") : t("drivers.trip", { number: detail.driver.trip.number })}</p>
              <DriverBadges driver={detail.driver} wallet={detail.wallet} />
            </div>
            <div className="grid gap-2 min-[400px]:grid-cols-2">
              <Button type="button" disabled={!ready || !detail.driver.isActive} onClick={() => setOpen({ kind: "issue" })}>
                <Icon name="plus" size={18} />
                {t("drivers.issue")}
              </Button>
              <Button type="button" variant="outline" disabled={!ready} onClick={() => setOpen({ kind: "return" })}>
                {t("drivers.return")}
              </Button>
            </div>
          </div>
          {!detail.driver.isActive && (
            <p className={alertVariants({ variant: "warning" })} role="status">
              {t("drivers.offHint")}
            </p>
          )}
          {detail.driver.isActive && !detail.driver.hasAccount && (
            <p className={alertVariants({ variant: "warning" })} role="status" data-confirm-problem="noAccount">
              {t("drivers.noAccountHint")}
            </p>
          )}
          {/* The account is linked, but its access is closed: an advance would wait for a confirmation nobody can give. */}
          {detail.driver.isActive && confirmProblemOf(detail.driver) === "noAccess" && (
            <p className={alertVariants({ variant: "warning" })} role="status" data-confirm-problem="noAccess">
              {t("drivers.noAccessHint")}
            </p>
          )}

          <WalletCard wallet={detail.wallet} currencies={known} />

          {/* The salary: what was accrued for his confirmed trips, what was paid, what is left, and the two ways to pay it. */}
          {isLoaded(salary.value) && (
            <SalaryCard page={salary.value} currencies={known} ready={ready} onPay={(how) => setOpen({ kind: "pay", how })} onEntry={(entry) => setOpen({ kind: "entry", entry })} />
          )}

          <h3 className="mt-1 text-[17px]">{t("drivers.advances.pending")}</h3>
          {detail.advances.length === 0 ? (
            <p className="text-muted-foreground">{t("drivers.advances.pending.empty")}</p>
          ) : (
            <ul className={listClass} aria-label={t("drivers.advances.pending")}>
              {detail.advances.map((advance) => (
                <AdvanceRow key={advance.id} advance={advance} exponent={exponentOf(known, advance.currency)} onMenu={() => setOpen({ kind: "menu", advance })} />
              ))}
            </ul>
          )}

          <h3 className="mt-1 text-[17px]">{t("drivers.movements")}</h3>
          {detail.movements.length === 0 ? (
            <p className="text-muted-foreground">{t("drivers.movements.empty")}</p>
          ) : (
            <ul className={listClass} aria-label={t("drivers.movements")}>
              {detail.movements.map((movement) => (
                <MovementRow key={`${movement.documentId}:${movement.currency}`} movement={movement} exponent={exponentOf(known, movement.currency)} />
              ))}
            </ul>
          )}
          {detail.nextBefore !== null && (
            <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
              {loadingMore ? t("cash.loadingMore") : t("cash.more")}
            </Button>
          )}

          {/* What he spent from the wallet and what he exchanged in it: the admin corrects and cancels them from here, the owner reads. */}
          {Array.isArray(currencies) && (
            <DriverSpending
              driverId={id}
              settings={detail}
              currencies={known}
              onChanged={(message) => {
                toast(message);
                stale();
              }}
            />
          )}

          {admin && Array.isArray(confirmed) && confirmed.length > 0 && (
            <>
              <h3 className="mt-1 text-[17px]">{t("drivers.advances.confirmed")}</h3>
              <p className="text-[13px] text-muted-foreground">{t("drivers.advances.confirmed.hint")}</p>
              <ul className={listClass} aria-label={t("drivers.advances.confirmed")}>
                {confirmed.map((advance) => (
                  <AdvanceRow key={advance.id} advance={advance} exponent={exponentOf(known, advance.currency)} onMenu={() => setOpen({ kind: "menu", advance })} />
                ))}
              </ul>
            </>
          )}

          <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
            <DialogContent>
              {open?.kind === "issue" && ready && <AdvanceForm settings={detail} currencies={known} driver={detail.driver} wallet={detail.wallet} onDone={() => done(t("drivers.advance.saved"))} />}
              {open?.kind === "edit" && ready && <AdvanceForm settings={detail} currencies={known} driver={detail.driver} wallet={detail.wallet} editing={open.advance} onDone={() => done(t("drivers.advance.changed"))} />}
              {open?.kind === "return" && ready && <ReturnForm settings={detail} currencies={known} driver={detail.driver} wallet={detail.wallet} onDone={() => done(t("drivers.return.saved"))} />}
              {open?.kind === "pay" && ready && isLoaded(salary.value) && (
                <SalaryPayForm
                  how={open.how}
                  settings={detail}
                  currencies={known}
                  driver={detail.driver}
                  wallet={detail.wallet}
                  salary={salary.value.salary}
                  onDone={() => done(t(open.how === "payout" ? "salary.pay.saved" : "salary.offset.saved"))}
                />
              )}
              {open?.kind === "entry" && <SalaryEntryMenu entry={open.entry} driverId={id} exponent={exponentOf(known, open.entry.currency ?? "USD")} onCancelled={() => done(t("salary.cancelled"))} onStale={stale} />}
              {open?.kind === "menu" && (
                <AdvanceMenu
                  advance={open.advance}
                  exponent={exponentOf(known, open.advance.currency)}
                  canEdit={ready}
                  onEdit={() => setOpen({ kind: "edit", advance: open.advance })}
                  onCancelled={() => done(t("drivers.advance.cancelled"))}
                  onUnconfirmed={() => done(t("drivers.advance.unconfirmed"))}
                  onStale={stale}
                />
              )}
            </DialogContent>
          </Dialog>
        </>
      )}
    </section>
  );
}

/** What an entry of a salary is called: an accrual by its trip, a payment by where the money came from. */
function entryTitle(entry: SalaryEntry, t: ReturnType<typeof useT>): string {
  if (entry.kind !== "salary_accrual") return t(`salary.kind.${entry.kind}`);
  return entry.trip === null ? t("salary.kind.salary_accrual.plain") : t("salary.kind.salary_accrual", { number: entry.trip.number });
}

type SalaryCardProps = {
  page: DriverSalaryPage;
  currencies: readonly Currency[];
  ready: boolean;
  onPay: (how: "payout" | "offset") => void;
  onEntry: (entry: SalaryEntry) => void;
};

/**
 * The salary of a driver: what is left to pay in large print (or what he owes, when he was paid above what was
 * accrued), what was accrued and paid, the two actions, and the entries behind the figures, newest first. A payout
 * and an offset have a menu that cancels them; an accrual is corrected on the page of its trip.
 */
function SalaryCard({ page, currencies, ready, onPay, onEntry }: SalaryCardProps) {
  const t = useT();
  const { salary, entries } = page;
  const debt = salaryState(salary) === "debt";
  return (
    <div className="glass-card grid gap-3 rounded-[26px] px-4 py-4" role="group" aria-label={t("salary.title")} data-salary={salary.payableUsdMinor}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-[17px]">{t("salary.title")}</h3>
        <span className="ml-auto grid justify-items-end text-right">
          <span className="text-[13px] text-muted-foreground">{t(salaryLabel(salary, false))}</span>
          <span className={cn("text-[22px] leading-tight font-bold whitespace-nowrap tabular-nums", debt && "text-destructive")} data-payable>
            {dollars(t, magnitude(salary.payableUsdMinor))}
          </span>
        </span>
      </div>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-[15px]">
        <dt className="text-muted-foreground">{t("salary.accrued")}</dt>
        <dd className="text-right whitespace-nowrap tabular-nums" data-accrued={salary.accruedUsdMinor}>
          {dollars(t, salary.accruedUsdMinor)}
        </dd>
        <dt className="text-muted-foreground">{t("salary.paid")}</dt>
        <dd className="text-right whitespace-nowrap tabular-nums" data-paid={salary.paidUsdMinor}>
          {dollars(t, salary.paidUsdMinor)}
        </dd>
      </dl>
      {debt && (
        <p className={alertVariants({ variant: "warning" })} role="status">
          {t("salary.debtHint")}
        </p>
      )}
      <div className="grid gap-2 min-[400px]:grid-cols-2">
        <Button type="button" disabled={!ready} onClick={() => onPay("payout")} data-action="payout">
          {t("salary.pay")}
        </Button>
        <Button type="button" variant="outline" disabled={!ready} onClick={() => onPay("offset")} data-action="offset">
          {t("salary.offset")}
        </Button>
      </div>
      <h4 className="mt-1 text-[15px] font-semibold">{t("salary.history")}</h4>
      {entries.length === 0 ? (
        <p className="text-[15px] text-muted-foreground">{t("salary.history.empty")}</p>
      ) : (
        <ul className="divide-y divide-border border-t" aria-label={t("salary.history")}>
          {entries.map((entry) => {
            const title = entryTitle(entry, t);
            return (
              <li key={entry.documentId} className="flex items-center gap-2 py-2.5" data-entry={entry.documentId} data-kind={entry.kind}>
                <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-0.5">
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{title}</span>
                    <span className={cn("ml-auto text-right font-semibold whitespace-nowrap tabular-nums", entry.kind === "salary_accrual" && "text-success")}>{signedMoney(entry.usdMinor, 2, "$")}</span>
                  </span>
                  <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
                    {dayText(entry.docDate)}
                    {entry.currency !== null && entry.amountMinor !== null && entry.currency !== "USD" && ` · ${money(entry.amountMinor, exponentOf(currencies, entry.currency), entry.currency)}`}
                    {entry.createdBy !== null && ` · ${entry.createdBy}`}
                  </span>
                </span>
                {entry.kind === "salary_accrual" ? (
                  <span aria-hidden="true" className="size-11 flex-none" />
                ) : (
                  <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("salary.entry.actionsOf", { name: `${title}, ${dayText(entry.docDate)}` })} onClick={() => onEntry(entry)}>
                    <Icon name="more" size={20} stroke={2.8} />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type SalaryPayProps = {
  how: "payout" | "offset";
  settings: { today: string; closedThrough: string | null };
  currencies: readonly Currency[];
  driver: { id: number; name: string };
  wallet: Wallet;
  salary: Salary;
  onDone: () => void;
};

/**
 * The form of a payment of a salary: from the cash desk (a payout), or with what the driver holds (an offset). The
 * day, the currency and the amount, with what is left to pay in sight, and for an offset what he holds. The amount is
 * not held to what is owed: paid above it, the driver owes the difference. The id of the document is made once, when
 * the form opens: sent twice, the payment is recorded once.
 */
function SalaryPayForm({ how, settings, currencies, driver, wallet, salary, onDone }: SalaryPayProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [documentId] = useState(newId);
  const [docDate, setDocDate] = useState(settings.today);
  // An offset starts with the first currency he holds; a payout with the first one in use.
  const [currency, setCurrency] = useState(() => (how === "offset" ? returnCurrency(wallet, currencies) : (currencies.find((item) => item.isActive)?.code ?? "")));
  const [amount, setAmount] = useState("");
  const currencyOptions = currencies.filter((item) => item.isActive).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));
  const debt = salaryState(salary) === "debt";

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const chosen = currencies.find((item) => item.code === currency);
      if (!chosen) return "cash.badCurrency";
      const amountMinor = parseAmount(amount, chosen.minorExponent);
      if (amountMinor === null) return "cash.badAmount";
      const input = { documentId, docDate, currency, amountMinor };
      return (how === "payout" ? paySalary(driver.id, input) : offsetSalary(driver.id, input)).then(onDone);
    });

  return (
    <FormFrame title={t(how === "payout" ? "salary.pay.title" : "salary.offset.title")} lead={t(how === "payout" ? "salary.pay.lead" : "salary.offset.lead")} submitLabel={t(how === "payout" ? "salary.pay.submit" : "salary.offset.submit")} state={state} onSubmit={submit}>
      <Field label={t("advance.field.driver")}>
        <p className="text-base font-normal [overflow-wrap:anywhere]" data-driver={driver.id}>
          {driver.name}
        </p>
      </Field>
      <p className={cn("glass-card rounded-[18px] px-4 py-3 text-[15px] font-semibold tabular-nums", debt && "text-destructive")} data-owed={salary.payableUsdMinor}>
        {t(debt ? "salary.owed.debt" : "salary.owed", { amount: dollars(t, magnitude(salary.payableUsdMinor)) })}
      </p>
      {how === "offset" && <OnHand wallet={wallet} currencies={currencies} />}
      <Label>
        {t("cash.field.date")}
        <Input type="date" name="docDate" required value={docDate} max={settings.today} min={settings.closedThrough === null ? undefined : dayAfter(settings.closedThrough)} onChange={(event) => setDocDate(event.target.value)} />
      </Label>
      <Field label={t("cash.field.currency")}>
        <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={currencyOptions} />
        {currencyOptions.length === 0 && <Notice>{t("cash.badCurrency")}</Notice>}
      </Field>
      <Label>
        {currency === "" ? t("cash.field.amount") : t("cash.field.amountIn", { currency })}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} required value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Label>
    </FormFrame>
  );
}

type EntryMenuProps = { entry: SalaryEntry; driverId: number; exponent: number; onCancelled: () => void; onStale: () => void };

/**
 * The menu of a payout or an offset: what it is, and the one thing done with it: it is cancelled, after a second step
 * that asks (on the page itself). A payout is cancelled as an operation of the cash desk, an offset by its own route;
 * a wrong one is cancelled and recorded anew.
 */
function SalaryEntryMenu({ entry, driverId, exponent, onCancelled, onStale }: EntryMenuProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const payout = entry.kind === "salary_payout";
  const title = entryTitle(entry, t);
  const amount = entry.currency !== null && entry.amountMinor !== null ? money(entry.amountMinor, exponent, entry.currency) : dollars(t, magnitude(entry.usdMinor));

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await (payout ? cancelCashDocument(entry.documentId) : cancelSalaryOffset(driverId, entry.documentId));
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // Somebody was quicker: the page behind this window is read again.
      onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <HistoryView entity="cash-document" id={entry.documentId} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t(payout ? "salary.cancel.payout.title" : "salary.cancel.offset.title")}</DialogTitle>
        <DialogDescription>{t(payout ? "salary.cancel.payout.text" : "salary.cancel.offset.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{title}</span>
          <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {dayText(entry.docDate)} · {amount}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || error === "error.already_hidden" || error === "error.not_found"} onClick={() => void cancel()}>
          {busy ? t("cash.cancelling") : t("salary.cancel.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setStep("menu")}>
          {t("salary.cancel.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("cash.detail.date")}>{dayText(entry.docDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {entry.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{dollars(t, magnitude(entry.usdMinor))}</Fact>}
        <Fact name={t("cash.detail.by")}>{entry.createdBy ?? t("cash.system")}</Fact>
      </dl>
      <HistoryButton onClick={() => setStep("history")} />
      <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
        <Icon name="x" size={18} />
        {t("salary.cancel.menu")}
      </Button>
    </div>
  );
}

/** What a driver holds: the whole of it in dollars at today's rates, then every currency with what the journal carries it at. */
function WalletCard({ wallet, currencies }: { wallet: Wallet; currencies: readonly Currency[] }) {
  const t = useT();
  return (
    <div className="glass-card grid gap-2 rounded-[26px] px-4 py-4" role="group" aria-label={t("drivers.wallet")} data-wallet data-overdrawn={wallet.overdrawn || undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-[17px]">{t("drivers.wallet")}</h3>
        <span className={cn("ml-auto text-right text-[22px] leading-tight font-bold whitespace-nowrap tabular-nums", wallet.overdrawn && "text-destructive")} data-net={wallet.netUsdMinor}>
          {dollars(t, wallet.netUsdMinor)}
        </span>
      </div>
      <p className="text-[13px] text-muted-foreground">{t("drivers.wallet.net")}</p>
      {wallet.overdrawn && (
        <p className={alertVariants({ variant: "warning" })} role="status">
          {t("drivers.overdrawnHint")}
        </p>
      )}
      {wallet.balances.length === 0 ? (
        <p className="text-muted-foreground">{t("drivers.wallet.empty")}</p>
      ) : (
        <ul className="divide-y divide-border border-t">
          {wallet.balances.map((balance) => (
            <li key={balance.currency} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 py-2.5" data-currency={balance.currency} data-negative={balance.negative || undefined}>
              <span className="flex items-center gap-2">
                <span className="font-semibold">{balance.currency}</span>
                {balance.negative && <Badge variant="destructive">{t("cash.negative")}</Badge>}
              </span>
              <span className="ml-auto grid min-w-0 justify-items-end gap-0.5 text-right">
                <span className={cn("text-[17px] leading-tight font-bold tabular-nums [overflow-wrap:anywhere]", balance.negative && "text-destructive")}>{formatAmount(balance.amountMinor, exponentOf(currencies, balance.currency))}</span>
                {balance.currency !== "USD" && <span className="text-[13px] text-muted-foreground tabular-nums">{dollars(t, balance.todayUsdMinor)}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {wallet.pending.length > 0 && (
        <p className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]" data-pending>
          {t("drivers.pending", { amount: wallet.pending.map((pending) => money(pending.amountMinor, exponentOf(currencies, pending.currency), pending.currency)).join(", ") })}
        </p>
      )}
    </div>
  );
}

/** An advance in a list of the page: the amount, the day and who handed it out, the trip; and the button of its menu. */
function AdvanceRow({ advance, exponent, onMenu }: { advance: Advance; exponent: number; onMenu: () => void }) {
  const t = useT();
  const amount = money(advance.amountMinor, exponent, advance.currency);
  return (
    <li className="flex items-center gap-2 py-3 pr-2 pl-4" data-advance={advance.id} data-status={advance.status}>
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="min-w-0 font-semibold tabular-nums [overflow-wrap:anywhere]">{amount}</span>
          {advance.currency !== "USD" && <span className="ml-auto text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">{dollars(t, advance.usdMinor)}</span>}
        </span>
        <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
          {dayText(advance.docDate)} · {advance.issuedBy ?? t("cash.system")}
          {advance.trip !== null && ` · ${t("cash.tripOf", { number: advance.trip.number })}`}
        </span>
        {advance.confirmedAt !== null && <span className="text-[13px] text-muted-foreground">{t("drivers.advance.confirmedAt", { date: dayText(advance.confirmedAt.slice(0, 10)) })}</span>}
      </span>
      <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("drivers.advance.actionsOf", { name: `${amount}, ${dayText(advance.docDate)}` })} onClick={onMenu}>
        <Icon name="more" size={20} stroke={2.8} />
      </Button>
    </li>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="text-sm font-normal text-muted-foreground">{children}</p>;
}

/** What the driver has on his hands already, said in a form that is about to change it. */
function OnHand({ wallet, currencies }: { wallet: Wallet; currencies: readonly Currency[] }) {
  const t = useT();
  return (
    <div className="glass-card grid gap-1 rounded-[18px] px-4 py-3 text-[15px]" role="group" aria-label={t("advance.onHand")} data-on-hand>
      <span className="text-[13px] font-semibold text-muted-foreground">{t("advance.onHand")}</span>
      {isEmptyWallet(wallet) && <span className="text-muted-foreground">{t("advance.onHand.nothing")}</span>}
      {wallet.balances.length > 0 && (
        <span className="font-semibold tabular-nums [overflow-wrap:anywhere]">{wallet.balances.map((balance) => money(balance.amountMinor, exponentOf(currencies, balance.currency), balance.currency)).join(", ")}</span>
      )}
      {wallet.pending.length > 0 && (
        <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
          {t("advance.onHand.pending", { amount: wallet.pending.map((pending) => money(pending.amountMinor, exponentOf(currencies, pending.currency), pending.currency)).join(", ") })}
        </span>
      )}
    </div>
  );
}

/** The trips an advance may go to: those that are created or on the road. */
const fetchOpenTrips = (): Promise<Trip[]> => fetchTrips({ status: OPEN_TRIP_STATUSES, limit: 200 }).then((answer) => answer.trips);
const noTrips = (): Promise<Trip[]> => Promise.resolve([]);

type AdvanceFormProps = {
  /** The server's "today" and the day the periods are closed through. */
  settings: { today: string; closedThrough: string | null };
  currencies: readonly Currency[];
  /**
   * Whom the advance is for: the form is always opened for one driver. `hasAccount` and `canConfirm` say whether he
   * can confirm it; a page that does not know (the page of a trip) leaves them out, and the form reads them.
   */
  driver: { id: number; name: string; hasAccount?: boolean; canConfirm?: boolean };
  /** What the driver holds, when the page behind the form knows it; read by the form otherwise. */
  wallet?: Wallet;
  /** The form was opened from the page of this trip: the advance is for it, and for nothing else. */
  presetTrip?: Pick<Trip, "id" | "number" | "truck">;
  /** The advance being corrected; none for a new one. */
  editing?: Advance;
  onDone: () => void;
};

/**
 * The form of an advance: the driver (given), the trip (one of his that are open, the one on the road picked
 * already, or none), the day, the currency and the amount, with what the driver holds already in sight. The ids of
 * the advance and of its document are made once, when the form opens: sent twice, the advance is issued once.
 */
export function AdvanceForm({ settings, currencies, driver, wallet: known, presetTrip, editing, onDone }: AdvanceFormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const [trips] = useLoaded(presetTrip ? noTrips : fetchOpenTrips);
  // What the page behind the form does not know of the driver is read here: what he holds, and whether he can confirm.
  const accessKnown = driver.hasAccount !== undefined && driver.canConfirm !== undefined;
  const holdings = useCallback((): Promise<{ wallet: Wallet; driver: WalletDriver } | null> => (known && accessKnown ? Promise.resolve(null) : fetchDriverWallet(driver.id).then((page) => ({ wallet: page.wallet, driver: page.driver }))), [known, accessKnown, driver.id]);
  const [read] = useLoaded(holdings);
  const fetched = read !== null && typeof read === "object" ? read : null;
  const wallet = known ?? fetched?.wallet ?? null;
  // An advance to a driver who cannot confirm it is still issued (the money leaves the cash desk); the owner is told
  // that it will wait until the admin gives the driver a working access. Only for a new advance: a correction changes nothing of that.
  const access = accessKnown ? { hasAccount: driver.hasAccount!, canConfirm: driver.canConfirm! } : fetched?.driver;
  const confirmProblem = editing || !access ? null : confirmProblemOf(access);
  // An advance of a closed period keeps its day on the screen; its correction is dated today by the server.
  const fromClosedPeriod = editing !== undefined && dayProblem(editing.docDate, settings.today, settings.closedThrough) === "closed";

  const choices = Array.isArray(trips) ? tripChoices(trips, driver.id, editing?.trip?.id ?? null) : [];
  // The trip the person picked; until then, what the advance has, or the trip on the road (what the server would pick itself).
  const [picked, setPicked] = useState<string | null>(null);
  const tripId = picked ?? String(editing ? (editing.trip?.id ?? "") : (defaultTripId(choices) ?? ""));
  const [docDate, setDocDate] = useState(editing?.docDate ?? settings.today);
  const [currency, setCurrency] = useState(editing?.currency ?? currencies.find((item) => item.isActive)?.code ?? "");
  const [amount, setAmount] = useState(editing ? amountToInput(editing.amountMinor, exponentOf(currencies, editing.currency)) : "");

  const tripOptions = [
    { value: "", label: t("advance.trip.none") },
    ...choices.map((trip) => ({ value: String(trip.id), label: t("advance.trip.option", { number: trip.number, plate: trip.truck.plate }) })),
    // The trip the advance names stays in the list, though it may have been closed since.
    ...(editing?.trip && !choices.some((trip) => trip.id === editing.trip?.id) ? [{ value: String(editing.trip.id), label: t("cash.tripOf", { number: editing.trip.number }) }] : []),
  ];
  const currencyOptions = currencies.filter((item) => item.isActive || item.code === editing?.currency).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (!presetTrip && !Array.isArray(trips)) return "reference.loadFailed";
      if (!fromClosedPeriod && dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const chosen = currencies.find((item) => item.code === currency);
      if (!chosen) return "cash.badCurrency";
      const amountMinor = parseAmount(amount, chosen.minorExponent);
      if (amountMinor === null) return "cash.badAmount";
      const input: AdvanceInput = { documentId: ids.documentId, driverId: driver.id, tripId: presetTrip ? presetTrip.id : tripId === "" ? null : Number(tripId), docDate, currency, amountMinor };
      if (!editing) return issueAdvance({ ...input, id: ids.id }).then(onDone);
      // Nothing was changed: nothing is sent.
      return advanceChanged(editing, input) ? changeAdvance(editing.id, input).then(onDone) : Promise.resolve(onDone());
    });

  return (
    <FormFrame title={t(editing ? "advance.edit.title" : "advance.new.title")} lead={t(editing ? "advance.edit.lead" : "advance.new.lead")} submitLabel={t(editing ? "common.save" : "advance.submit")} state={state} onSubmit={submit}>
      <Field label={t("advance.field.driver")}>
        <p className="text-base font-normal [overflow-wrap:anywhere]" data-driver={driver.id}>
          {driver.name}
        </p>
      </Field>
      {confirmProblem !== null && (
        <p className={alertVariants({ variant: "warning" })} role="status" data-confirm-problem={confirmProblem}>
          {t(confirmProblem === "noAccount" ? "advance.noAccountWarning" : "advance.noAccessWarning")}
        </p>
      )}
      {wallet !== null && <OnHand wallet={wallet} currencies={currencies} />}
      <Field label={t("advance.field.trip")}>
        {presetTrip ? (
          <p className="text-base font-normal [overflow-wrap:anywhere]" data-trip={presetTrip.id}>
            {t("advance.trip.option", { number: presetTrip.number, plate: presetTrip.truck.plate })}
          </p>
        ) : (
          <Select name="tripId" aria-label={t("advance.field.trip")} value={tripId} onChange={setPicked} options={tripOptions} disabled={!Array.isArray(trips)} />
        )}
      </Field>
      {typeof trips === "string" && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(trips)}
        </p>
      )}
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

type ReturnFormProps = { settings: { today: string; closedThrough: string | null }; currencies: readonly Currency[]; driver: { id: number; name: string }; wallet: Wallet; onDone: () => void };

/**
 * The form of a return: the driver handed money back to the cash desk. The day, the currency (the first one he holds
 * is picked already) and the amount, with what he holds in sight. The id of the document is made once, when the form
 * opens: sent twice, the return is recorded once.
 */
function ReturnForm({ settings, currencies, driver, wallet, onDone }: ReturnFormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [documentId] = useState(newId);
  const [docDate, setDocDate] = useState(settings.today);
  const [currency, setCurrency] = useState(() => returnCurrency(wallet, currencies));
  const [amount, setAmount] = useState("");
  const currencyOptions = currencies.filter((item) => item.isActive).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const chosen = currencies.find((item) => item.code === currency);
      if (!chosen) return "cash.badCurrency";
      const amountMinor = parseAmount(amount, chosen.minorExponent);
      if (amountMinor === null) return "cash.badAmount";
      return recordWalletReturn(driver.id, { documentId, docDate, currency, amountMinor }).then(onDone);
    });

  return (
    <FormFrame title={t("return.title")} lead={t("return.lead")} submitLabel={t("return.submit")} state={state} onSubmit={submit}>
      <Field label={t("advance.field.driver")}>
        <p className="text-base font-normal [overflow-wrap:anywhere]" data-driver={driver.id}>
          {driver.name}
        </p>
      </Field>
      <OnHand wallet={wallet} currencies={currencies} />
      <Label>
        {t("cash.field.date")}
        <Input type="date" name="docDate" required value={docDate} max={settings.today} min={settings.closedThrough === null ? undefined : dayAfter(settings.closedThrough)} onChange={(event) => setDocDate(event.target.value)} />
      </Label>
      <Field label={t("cash.field.currency")}>
        <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={currencyOptions} />
        {currencyOptions.length === 0 && <Notice>{t("cash.badCurrency")}</Notice>}
      </Field>
      <Label>
        {currency === "" ? t("cash.field.amount") : t("cash.field.amountIn", { currency })}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} required value={amount} onChange={(event) => setAmount(event.target.value)} />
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

type MenuProps = {
  advance: Advance;
  exponent: number;
  canEdit: boolean;
  onEdit: () => void;
  onCancelled: () => void;
  onUnconfirmed: () => void;
  /** The advance turned out to be changed already: what is on the page behind the window is out of date. */
  onStale: () => void;
};

/**
 * The menu of an advance: what it is, and what can be done with it. One that waits for the driver can be corrected,
 * and cancelled after a second step that asks; a confirmed one has its confirmation taken back, by the admin, after
 * the same kind of step (on the page itself: no window of the browser).
 */
function AdvanceMenu({ advance, exponent, canEdit, onEdit, onCancelled, onUnconfirmed, onStale }: MenuProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [step, setStep] = useState<"menu" | "confirm" | "history">("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const confirmed = advance.status === "confirmed";
  const amount = money(advance.amountMinor, exponent, advance.currency);
  const title = `${advance.driver.name} · ${amount}`;
  // What the server found the advance to be, when it is not what the page behind this window shows.
  const moved = error === "error.already_hidden" || error === "error.confirmed" || error === "error.not_confirmed" || error === "error.not_found";

  async function act() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (confirmed) {
        await unconfirmAdvance(advance.id);
        onUnconfirmed();
      } else {
        await cancelAdvance(advance.id);
        onCancelled();
      }
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      // The driver or somebody else was quicker: the page behind this window is read again.
      onStale();
    } finally {
      setBusy(false);
    }
  }

  if (step === "history") return <HistoryView entity="advance" id={advance.id} onBack={() => setStep("menu")} />;

  if (step === "confirm") {
    return (
      <div className="grid gap-4">
        <DialogTitle>{t(confirmed ? "drivers.advance.unconfirm.title" : "drivers.advance.cancel.title")}</DialogTitle>
        <DialogDescription>{t(confirmed ? "drivers.advance.unconfirm.text" : "drivers.advance.cancel.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{advance.driver.name}</span>
          <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {dayText(advance.docDate)} · {amount}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || moved} onClick={() => void act()}>
          {busy ? t(confirmed ? "drivers.advance.unconfirming" : "cash.cancelling") : t(confirmed ? "drivers.advance.unconfirm.yes" : "drivers.advance.cancel.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setStep("menu")}>
          {t("drivers.advance.cancel.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("cash.detail.date")}>{dayText(advance.docDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {advance.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{dollars(t, advance.usdMinor)}</Fact>}
        {advance.trip !== null && <Fact name={t("advance.field.trip")}>{t("cash.tripOf", { number: advance.trip.number })}</Fact>}
        <Fact name={t("cash.detail.by")}>{advance.issuedBy ?? t("cash.system")}</Fact>
      </dl>
      <div className="grid gap-2">
        <HistoryButton onClick={() => setStep("history")} />
        {confirmed ? (
          <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
            <Icon name="x" size={18} />
            {t("drivers.advance.menu.unconfirm")}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onEdit}>
              <Icon name="edit" size={18} />
              {t("drivers.advance.menu.edit")}
            </Button>
            <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
              <Icon name="x" size={18} />
              {t("drivers.advance.menu.cancel")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
