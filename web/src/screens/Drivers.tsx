import { useCallback, useState, type FormEvent, type ReactNode } from "react";
import {
  cancelAdvance,
  cancelCashDocument,
  cancelSalaryOffset,
  changeAdvance,
  driversApi,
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
  type DriverWalletPage,
  type Salary,
  type SalaryEntry,
  type Trip,
  type Wallet,
  type WalletDriver,
  type WalletMovement,
} from "@/api";
import { amountToInput, dayProblem, formatAmount, newId, parseAmount } from "@/cash";
import { magnitude, salaryState } from "@/closing";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { exponentIn, operationDays, shortMoney, wholeDollars } from "@/driver";
import { dayName } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { confirmProblemOf } from "@/mirrors";
import { isZero } from "@/payments";
import { dayText } from "@/rates";
import { useSession } from "@/session";
import { useTelegramBackButton } from "@/telegram";
import { OPEN_TRIP_STATUSES } from "@/trips";
import { advanceChanged, defaultTripId, money, movementKey, returnCurrency, tripChoices } from "@/wallet";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { MovementSheet } from "./driver/entries";
import { AmountField, Fact, Facts, FormPage, useAsk, Window } from "./driver/parts";
import { HistoryButton, HistoryView } from "./History";
import { categoryText } from "./Movement";
import { askAbout, DayField, firstCurrency, isShort, MainAmount, useChecks, type Settings } from "./owner/cash-forms";
import { signedShort } from "./owner/Operations";
import { CallRow, column, FewRows, FoldedRows, Hero, PageHead, Row, Rows, SectionTitle } from "./owner/parts";
import { Field, LoadState, useLoaded } from "./reference/parts";
import { DriverSpending } from "./Spending";

/**
 * The money on the drivers' hands, for the owner and the admin (docs/spec.md, section 29): who holds how much, to whom a
 * salary is due, and the page of a driver with his wallet, his salary and what moved. An advance is issued there,
 * corrected and cancelled while the driver has not confirmed it, and money he hands back is recorded.
 */

/** US cents as dollars to read: "1 234.56 $", "−110.53 $". */
const dollars = (t: ReturnType<typeof useT>, minor: string): string => t("cash.usd", { amount: formatAmount(minor, 2) });

/** Every driver in use (and any other that still holds something): who holds more stands higher. */
export function DriverList({ onOpen }: { onOpen: (driverId: number) => void }) {
  const t = useT();
  const list = useFresh(fetchDriverWallets);
  const page = isLoaded(list.value) ? list.value : null;
  // The salaries beside the wallets: the list is worth reading without them, too.
  const [salaries] = useLoaded(fetchDriverSalaries);
  if (page === null) return <LoadState value={list.value} onRetry={list.reload} />;
  const waits = (wallet: Wallet) => !isZero(wallet.pendingUsdMinor);
  const empty = (wallet: Wallet) => wallet.balances.length === 0 && !waits(wallet);
  const holding = page.drivers.filter((item) => !empty(item.wallet)).sort((a, b) => Number(BigInt(b.wallet.netUsdMinor) - BigInt(a.wallet.netUsdMinor)));
  const without = page.drivers.filter((item) => empty(item.wallet));
  const due = (salaries !== null && typeof salaries === "object" ? salaries.drivers : []).filter((item) => salaryState(item.salary) !== "settled");
  return (
    <>
      <Hero label={t("kas.drivers.total")} value={wholeDollars(page.totals.netUsdMinor)} bad={page.totals.netUsdMinor.startsWith("-")}>
        {!isZero(page.totals.pendingUsdMinor) && <p className="mt-0.5 text-[14px] text-muted-foreground tabular-nums">{t("kas.drivers.wait", { amount: wholeDollars(page.totals.pendingUsdMinor) })}</p>}
      </Hero>
      {page.drivers.length === 0 && <p className="px-1 text-[15px] text-muted-foreground">{t("drivers.empty")}</p>}
      {holding.length > 0 && (
        <FewRows
          label={t("kas.drivers.total")}
          count={12}
          rows={holding.map(({ driver, wallet }) => (
            <Row
              key={driver.id}
              data-driver={driver.id}
              title={driver.name}
              text={waits(wallet) ? t("kas.drivers.wait", { amount: wholeDollars(wallet.pendingUsdMinor) }) : undefined}
              end={<span className={cn(wallet.netUsdMinor.startsWith("-") && "text-destructive")}>{wholeDollars(wallet.netUsdMinor)}</span>}
              onClick={() => onOpen(driver.id)}
            />
          ))}
        />
      )}
      {due.length > 0 && (
        <>
          <SectionTitle>{t("salary.title")}</SectionTitle>
          <FewRows
            label={t("salary.title")}
            rows={due.map(({ driver, salary }) => {
              const debt = salaryState(salary) === "debt";
              return (
                <Row
                  key={driver.id}
                  data-salary={driver.id}
                  title={driver.name}
                  aside={t(debt ? "kas.drivers.ahead" : "kas.drivers.due")}
                  end={<span className={cn(debt && "text-destructive")}>{wholeDollars(magnitude(salary.payableUsdMinor))}</span>}
                  onClick={() => onOpen(driver.id)}
                />
              );
            })}
          />
        </>
      )}
      <FoldedRows folded={t("kas.drivers.none", { count: without.length })} title={t("kas.drivers.noneTitle")} rows={without.map(({ driver }) => <Row key={driver.id} data-driver={driver.id} title={driver.name} aside={driver.isActive ? undefined : t("drivers.badge.off")} onClick={() => onOpen(driver.id)} />)} />
    </>
  );
}

/** The window that is open on the page of a driver. */
type Open =
  | null
  | { kind: "issue" | "return" | "payments" }
  | { kind: "edit" | "menu"; advance: Advance }
  | { kind: "pay"; how: "payout" | "offset" }
  | { kind: "entry"; entry: SalaryEntry }
  | { kind: "movement"; movement: WalletMovement };
const PAGES: ReadonlyArray<NonNullable<Open>["kind"]> = ["issue", "return", "edit", "pay"];

/** The page of a driver: what he holds, his salary, what waits for his word, and what moved in his wallet. Every figure is counted by the server from the journal. */
export function DriverPage({ id, onBack }: { id: number; onBack: () => void }) {
  const t = useT();
  const lang = useLang();
  const { me, lost, refused } = useSession();
  const fetcher = useCallback(() => fetchDriverWallet(id), [id]);
  const page = useFresh(fetcher);
  const [currencies] = useLoaded(fetchCurrencies);
  const [cards] = useLoaded(driversApi.fetch);
  // What the driver has confirmed, for the admin alone: only the admin takes a confirmation back.
  const admin = me.role === "admin";
  const confirmedOf = useCallback((): Promise<Advance[]> => (admin ? fetchConfirmedAdvances(id) : Promise.resolve([])), [admin, id]);
  const [confirmed, , reloadConfirmed] = useLoaded(confirmedOf);
  const salaryFetcher = useCallback(() => fetchDriverSalary(id), [id]);
  const salaryPage = useFresh(salaryFetcher);
  const [open, setOpen] = useState<Open>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // Inside Telegram its own back button leads to the list.
  useTelegramBackButton(onBack);

  const detail = isLoaded(page.value) ? page.value : null;
  const paid = isLoaded(salaryPage.value) ? salaryPage.value : null;
  const known = Array.isArray(currencies) ? currencies : null;
  const phone = Array.isArray(cards) ? (cards.find((item) => item.id === id)?.phone ?? null) : null;
  const amountOf = (item: { amountMinor: string; currency: string }) => shortMoney(item.amountMinor, exponentIn(known ?? [], item.currency), item.currency, lang);
  const signedOf = (item: { amountMinor: string; currency: string }) => signedShort(item.amountMinor, exponentIn(known ?? [], item.currency), item.currency, lang);

  /** What is on the page is out of date: it is read again, quietly. */
  function stale() {
    page.refresh();
    salaryPage.refresh();
    reloadConfirmed();
  }
  const close = () => setOpen(null);
  /** Something of the driver was written: the window goes, and the page is read again. */
  function done(message: string) {
    close();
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
  const advanceRow = (advance: Advance) => (
    <Row
      key={advance.id}
      data-advance={advance.id}
      data-status={advance.status}
      title={amountOf(advance)}
      text={[dayText(advance.docDate).slice(0, 5), advance.issuedBy].filter(Boolean).join(" · ")}
      end={advance.status === "pending" ? <span className="text-[13.5px] font-medium text-warning">{t("kas.state.wait")}</span> : undefined}
      onClick={() => setOpen({ kind: "menu", advance })}
    />
  );
  const problem = detail === null ? null : !detail.driver.isActive ? "drivers.offHint" : !detail.driver.hasAccount ? "drivers.noAccountHint" : confirmProblemOf(detail.driver) === "noAccess" ? "drivers.noAccessHint" : null;
  const debt = paid !== null && salaryState(paid.salary) === "debt";

  return (
    <section className={column} aria-label={detail ? detail.driver.name : t("cash.tab.drivers")} data-page="driver">
      <PageHead title={detail?.driver.name ?? ""} onBack={onBack} />
      {(detail === null || known === null) && <LoadState value={detail === null ? page.value : null} onRetry={page.reload} />}
      {detail !== null && known !== null && (
        <>
          <Hero label={detail.driver.trip === null ? t("kas.driver.wallet") : t("kas.driver.walletTrip", { number: detail.driver.trip.number })} value={wholeDollars(detail.wallet.netUsdMinor)} bad={detail.wallet.netUsdMinor.startsWith("-")}>
            {detail.wallet.balances.some((balance) => balance.currency !== "USD") && (
              <p className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[14.5px] font-medium tabular-nums" data-sums>
                {detail.wallet.balances.map((balance) => (
                  <span key={balance.currency} className={cn(balance.negative && "text-destructive")}>
                    {amountOf(balance)}
                  </span>
                ))}
              </p>
            )}
          </Hero>
          {phone !== null && <CallRow phone={phone} />}
          {problem !== null && (
            <p className={alertVariants({ variant: "warning" })} role="status">
              {t(problem)}
            </p>
          )}
          <div className="grid grid-cols-2 gap-2.5">
            <Button type="button" variant="outline" size="lg" onClick={() => setOpen({ kind: "return" })} data-action="return">
              {t("kas.driver.take")}
            </Button>
            <Button type="button" size="lg" disabled={!detail.driver.isActive} onClick={() => setOpen({ kind: "issue" })} data-action="issue">
              {t("kas.driver.give")}
            </Button>
          </div>
          {detail.advances.length > 0 && <Rows label={t("kas.state.wait")}>{detail.advances.map(advanceRow)}</Rows>}

          {paid !== null && (
            <>
              <SectionTitle>{t("salary.title")}</SectionTitle>
              <Facts>
                <Fact name={t("kas.driver.accrued")}>{wholeDollars(paid.salary.accruedUsdMinor)}</Fact>
                <Fact name={t("salary.paid")}>{wholeDollars(paid.salary.paidUsdMinor)}</Fact>
                <Fact name={t(debt ? "kas.driver.ahead" : "kas.driver.left")}>
                  <span className={cn("text-[18px]", debt && "text-destructive")} data-payable>
                    {wholeDollars(magnitude(paid.salary.payableUsdMinor))}
                  </span>
                </Fact>
              </Facts>
              <div className="grid grid-cols-2 gap-2.5">
                <Button type="button" variant="outline" className="px-2" onClick={() => setOpen({ kind: "pay", how: "offset" })} data-action="offset">
                  {t("salary.offset")}
                </Button>
                <Button type="button" variant="outline" className="px-2" onClick={() => setOpen({ kind: "pay", how: "payout" })} data-action="payout">
                  {t("salary.pay")}
                </Button>
              </div>
              {paid.entries.length > 0 && (
                <Rows>
                  <Row data-row="payments" title={t("salary.history")} onClick={() => setOpen({ kind: "payments" })} />
                </Rows>
              )}
            </>
          )}

          <SectionTitle>{t("kas.driver.operations")}</SectionTitle>
          {detail.movements.length === 0 && <p className="px-1 text-[15px] text-muted-foreground">{t("wallet.movements.empty")}</p>}
          {operationDays(detail.movements).map((day) => {
            const name = dayName(day.day, detail.today);
            const heading = name === null ? dayText(day.day) : t(name === "today" ? "expense.day.today" : "expense.day.yesterday");
            return (
              <div key={`${day.day}-${day.rows[0]!.key}`} className="grid grid-cols-[minmax(0,1fr)] gap-1.5" data-day={day.day}>
                <h4 className="px-1 text-[13.5px] font-medium text-muted-foreground">{heading}</h4>
                <Rows label={heading}>
                  {day.rows.map(({ key, movement, other }) => (
                    <Row
                      key={key}
                      data-movement={movement.kind}
                      title={movement.category !== null ? categoryText(movement.category, lang) : t(movementKey(movement.kind, other === null ? movement.amountMinor : undefined))}
                      aside={other === null ? undefined : amountOf({ ...movement, amountMinor: magnitude(movement.amountMinor) })}
                      end={<span className={cn(!(other ?? movement).amountMinor.startsWith("-") && "text-success")}>{signedOf(other ?? movement)}</span>}
                      onClick={other === null ? () => setOpen({ kind: "movement", movement }) : undefined}
                    />
                  ))}
                </Rows>
              </div>
            );
          })}
          {detail.nextBefore !== null && (
            <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void more()}>
              {t(loadingMore ? "cash.loadingMore" : "cash.more")}
            </Button>
          )}

          {/* The admin corrects from here what the driver spent and exchanged, and takes back a confirmation given by mistake. */}
          {admin && (
            <>
              <DriverSpending
                driverId={id}
                settings={detail}
                currencies={known}
                onChanged={(message) => {
                  toast(message);
                  stale();
                }}
              />
              {Array.isArray(confirmed) && <FoldedRows folded={`${t("drivers.advances.confirmed")}: ${confirmed.length}`} title={t("drivers.advances.confirmed")} rows={confirmed.map(advanceRow)} />}
            </>
          )}

          <Window open={open !== null} page={open !== null && PAGES.includes(open.kind)} onClose={close}>
            {open?.kind === "issue" && <AdvanceForm page={detail} currencies={known} onClose={close} onDone={() => done(t("money.issued"))} />}
            {open?.kind === "edit" && <AdvanceForm page={detail} currencies={known} editing={open.advance} onClose={close} onDone={() => done(t("drivers.advance.changed"))} />}
            {open?.kind === "return" && <WalletForm kind="return" page={detail} currencies={known} salary={null} onClose={close} onDone={() => done(t("drivers.return.saved"))} />}
            {open?.kind === "pay" && paid !== null && <WalletForm kind={open.how} page={detail} currencies={known} salary={paid.salary} onClose={close} onDone={() => done(t(open.how === "payout" ? "salary.pay.saved" : "salary.offset.saved"))} />}
            {open?.kind === "payments" && paid !== null && (
              <div className="grid gap-4">
                <DialogTitle className="text-[21px]">{t("salary.history")}</DialogTitle>
                <DialogDescription className="sr-only">{detail.driver.name}</DialogDescription>
                <Rows label={t("salary.history")}>
                  {paid.entries.map((entry) => (
                    <Row
                      key={entry.documentId}
                      data-entry={entry.kind}
                      title={entryTitle(entry, t)}
                      text={dayText(entry.docDate)}
                      end={<span className={cn(!entry.usdMinor.startsWith("-") && "text-success")}>{signedShort(entry.usdMinor, 2, "USD", lang)}</span>}
                      // An accrual is corrected on the page of its trip, a difference where it was decided.
                      onClick={entry.kind === "salary_payout" || entry.kind === "salary_offset" ? () => setOpen({ kind: "entry", entry }) : undefined}
                    />
                  ))}
                </Rows>
              </div>
            )}
            {open?.kind === "movement" && <MovementSheet movement={open.movement} currencies={known} />}
            {open?.kind === "entry" && <SalaryEntryMenu entry={open.entry} driverId={id} exponent={exponentOf(known, open.entry.currency ?? "USD")} onCancelled={() => done(t("salary.cancelled"))} onStale={stale} />}
            {open?.kind === "menu" && (
              <AdvanceMenu
                advance={open.advance}
                exponent={exponentOf(known, open.advance.currency)}
                canEdit
                onEdit={() => setOpen({ kind: "edit", advance: open.advance })}
                onCancelled={() => done(t("drivers.advance.cancelled"))}
                onUnconfirmed={() => done(t("drivers.advance.unconfirmed"))}
                onStale={stale}
              />
            )}
          </Window>
        </>
      )}
    </section>
  );
}

/** What he holds of a currency, in the smallest units; what waits for his word is not his yet. */
const heldOf = (wallet: Wallet, currency: string): string => wallet.balances.find((balance) => balance.currency === currency)?.amountMinor ?? "0";

/** The trips an advance may go to: those that are created or on the road. */
const fetchOpenTrips = (): Promise<Trip[]> => fetchTrips({ status: OPEN_TRIP_STATUSES, limit: 200 }).then((answer) => answer.trips);

type FormProps = { page: Pick<DriverWalletPage, "today" | "closedThrough" | "wallet" | "advances"> & { driver: WalletDriver }; currencies: readonly Currency[]; onDone: () => void; onClose: () => void };

/** What a form about a driver begins with: who he is, and what he holds of the currency that is picked. */
function Whose({ page, currencies, currency, children }: Pick<FormProps, "page" | "currencies"> & { currency: string; children?: ReactNode }) {
  const t = useT();
  const lang = useLang();
  return (
    <Facts>
      <Fact name={t("advance.field.driver")}>{page.driver.name}</Fact>
      <Fact name={t("kas.driver.wallet")}>{shortMoney(heldOf(page.wallet, currency), exponentIn(currencies, currency), currency, lang)}</Fact>
      {children}
    </Facts>
  );
}

/**
 * The form of an advance: the sum, the trip (one of his that are open, the one on the road picked already, or none) and
 * the day. The ids of the advance and of its document are made once, when the form opens: sent twice, issued once.
 */
function AdvanceForm({ page, currencies, editing, onDone, onClose }: FormProps & { /** The advance being corrected; none for a new one. */ editing?: Advance }) {
  const t = useT();
  const { driver } = page;
  const settings: Settings = page;
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const [trips] = useLoaded(fetchOpenTrips);
  // An advance of a closed period keeps its day on the screen; its correction is dated today by the server.
  const closed = editing !== undefined && dayProblem(editing.docDate, settings.today, settings.closedThrough) === "closed";
  const choices = Array.isArray(trips) ? tripChoices(trips, driver.id, editing?.trip?.id ?? null) : [];
  // The trip the person picked; until then, what the advance has, or the trip on the road (what the server would pick itself).
  const [picked, setPicked] = useState<string | null>(null);
  const tripId = picked ?? String(editing ? (editing.trip?.id ?? "") : (defaultTripId(choices) ?? ""));
  const [docDate, setDocDate] = useState(editing?.docDate ?? settings.today);
  const [currency, setCurrency] = useState(() => editing?.currency ?? firstCurrency(currencies));
  const [amount, setAmount] = useState(editing ? amountToInput(editing.amountMinor, exponentIn(currencies, editing.currency)) : "");
  const form = useAsk([tripId, docDate, currency, amount].join("|"), useChecks());
  const tripOptions = [
    { value: "", label: t("advance.trip.none") },
    ...choices.map((trip) => ({ value: String(trip.id), label: t("advance.trip.option", { number: trip.number, plate: trip.truck.plate }) })),
    // The trip the advance names stays in the list, though it may have been closed since.
    ...(editing?.trip && !choices.some((trip) => trip.id === editing.trip?.id) ? [{ value: String(editing.trip.id), label: t("cash.tripOf", { number: editing.trip.number }) }] : []),
  ];

  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (!Array.isArray(trips)) return "reference.loadFailed";
      if (!closed && dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      const input: AdvanceInput = { documentId: ids.documentId, driverId: driver.id, tripId: tripId === "" ? null : Number(tripId), docDate, currency, amountMinor };
      // Nothing was changed: nothing is sent.
      if (editing) return advanceChanged(editing, input) ? changeAdvance(editing.id, input).then(onDone) : Promise.resolve(onDone());
      return (async () => {
        if (!checked) {
          const twin = page.advances.some((item) => item.currency === currency && item.amountMinor === amountMinor);
          askAbout(checked, [twin && "twin", (await isShort(currency, amountMinor)) && "short"]);
        }
        await issueAdvance({ ...input, id: ids.id });
        onDone();
      })();
    });

  return (
    <FormPage plain title={t(editing ? "advance.edit.title" : "kas.driver.give")} submitLabel={t(editing ? "common.save" : "kas.driver.give")} ask={form} onSubmit={submit} onClose={onClose}>
      <Whose page={page} currencies={currencies} currency={currency} />
      <Field label={t("advance.field.trip")}>
        <Select name="tripId" aria-label={t("advance.field.trip")} value={tripId} onChange={setPicked} options={tripOptions} disabled={!Array.isArray(trips)} />
      </Field>
      <MainAmount currency={currency} currencies={currencies} kept={editing?.currency} amount={amount} onCurrency={setCurrency} onAmount={setAmount} />
      <DayField value={docDate} settings={settings} fixed={closed} onChange={setDocDate} />
    </FormPage>
  );
}

const WALLET_FORMS = {
  return: { title: "return.title", submit: "kas.driver.take" },
  payout: { title: "salary.pay.title", submit: "salary.pay.submit" },
  offset: { title: "salary.offset.title", submit: "salary.offset.submit" },
} as const satisfies Record<string, { title: TextKey; submit: TextKey }>;

/**
 * Three forms of a sum and a day: money he hands back to the desk, a salary paid from the desk, a salary he keeps from
 * what he holds. A salary is not held to what is owed: paid above it, he owes the difference. The id of the document is
 * made once, when the form opens: sent twice, written once.
 */
function WalletForm({ kind, page, currencies, salary, onDone, onClose }: FormProps & { kind: keyof typeof WALLET_FORMS; salary: Salary | null }) {
  const t = useT();
  const lang = useLang();
  const { wallet, driver } = page;
  const settings: Settings = page;
  const [documentId] = useState(newId);
  const [docDate, setDocDate] = useState(settings.today);
  // A payout is from the desk; the other two start with the first currency he holds.
  const [currency, setCurrency] = useState(() => (kind === "payout" ? firstCurrency(currencies) : returnCurrency(wallet, currencies)));
  const [amount, setAmount] = useState("");
  const form = useAsk([docDate, currency, amount].join("|"), useChecks());
  const debt = salary !== null && salaryState(salary) === "debt";

  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      const input = { documentId, docDate, currency, amountMinor };
      return (async () => {
        if (!checked) askAbout(checked, [kind === "payout" ? (await isShort(currency, amountMinor)) && "short" : BigInt(amountMinor) > BigInt(heldOf(wallet, currency)) && "wallet"]);
        await (kind === "return" ? recordWalletReturn(driver.id, input) : kind === "payout" ? paySalary(driver.id, input) : offsetSalary(driver.id, input));
        onDone();
      })();
    });
  const field = { currency, amount, onCurrency: setCurrency, onAmount: setAmount };
  return (
    <FormPage plain title={t(WALLET_FORMS[kind].title)} submitLabel={t(WALLET_FORMS[kind].submit)} ask={form} onSubmit={submit} onClose={onClose}>
      <Whose page={page} currencies={currencies} currency={currency}>
        {salary !== null && (
          <Fact name={t(debt ? "kas.driver.ahead" : "kas.driver.left")}>
            <span className={cn(debt && "text-destructive")}>{shortMoney(magnitude(salary.payableUsdMinor), 2, "USD", lang)}</span>
          </Fact>
        )}
      </Whose>
      {kind === "payout" ? (
        <MainAmount {...field} currencies={currencies} />
      ) : (
        <AmountField plain name="amount" label={t("cash.field.amount")} currency={currency} currencies={currencies.filter((item) => item.isActive).map((item) => item.code)} onCurrency={setCurrency} value={amount} onChange={setAmount} />
      )}
      <DayField value={docDate} settings={settings} onChange={setDocDate} />
    </FormPage>
  );
}

/** What an entry of a salary is called: an accrual by its trip, a payment by where the money came from. */
function entryTitle(entry: SalaryEntry, t: ReturnType<typeof useT>): string {
  if (entry.kind !== "salary_accrual") return t(`salary.kind.${entry.kind}`);
  return entry.trip === null ? t("salary.kind.salary_accrual.plain") : t("salary.kind.salary_accrual", { number: entry.trip.number });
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
      <Facts>
        <Fact name={t("cash.detail.date")}>{dayText(entry.docDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {entry.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{dollars(t, magnitude(entry.usdMinor))}</Fact>}
        <Fact name={t("cash.detail.by")}>{entry.createdBy ?? t("cash.system")}</Fact>
      </Facts>
      <HistoryButton onClick={() => setStep("history")} />
      <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setStep("confirm")}>
        <Icon name="x" size={18} />
        {t("salary.cancel.menu")}
      </Button>
    </div>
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
      <Facts>
        <Fact name={t("cash.detail.date")}>{dayText(advance.docDate)}</Fact>
        <Fact name={t("cash.detail.amount")}>{amount}</Fact>
        {advance.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{dollars(t, advance.usdMinor)}</Fact>}
        {advance.trip !== null && <Fact name={t("advance.field.trip")}>{t("cash.tripOf", { number: advance.trip.number })}</Fact>}
        <Fact name={t("cash.detail.by")}>{advance.issuedBy ?? t("cash.system")}</Fact>
      </Facts>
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
