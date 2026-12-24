import { useState } from "react";
import { cancelMyMoneyRequest, confirmMyAdvance, denyMyAdvance, errorTextKey, fetchMyWallet, type MoneyRequest, type MyAdvance, type MyExchange, type MyExpense, type WalletMovement } from "@/api";
import { newId } from "@/cash";
import { magnitude, salaryState } from "@/closing";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { currencyButton, exponentIn, heldWith, moneyNotCome, moneyOnTheWay, operationDays, shortMoney, wholeDollars, type OperationRow } from "@/driver";
import { dayName, exchangeHint } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { isNegative } from "@/payments";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { confirmRefusal, movementKey, pendingCardKey } from "@/wallet";
import { categoryText } from "../Movement";
import { listClass, LoadState } from "../reference/parts";
import { isHere, useDriverData } from "./data";
import { ExchangeSheet, ExpenseSheet, MoneyPill, MoneySheet, MovementSheet, SavedExpense, type Deletion } from "./entries";
import { ExchangeForm, ExpenseForm, MoneyForm } from "./forms";
import { NoCard, OfflineBar, QueuedRows } from "./notices";
import { card, Confirm, COUNTRY_NAME, Pill, Tile, Window } from "./parts";

type Open =
  | null
  | { kind: "money" }
  | { kind: "expense"; editing?: MyExpense }
  | { kind: "exchange"; editing?: MyExchange }
  | { kind: "saved"; expense: MyExpense }
  | { kind: "expenseSheet"; expense: MyExpense }
  | { kind: "exchangeSheet"; exchange: MyExchange }
  | { kind: "movement"; movement: WalletMovement }
  | { kind: "request"; request: MoneyRequest }
  | { kind: "delete"; deletion: Deletion };
const PAGES: ReadonlyArray<NonNullable<Open>["kind"]> = ["money", "expense", "exchange"];

/**
 * The driver's money (docs/spec.md, sections 9, 10, 20 and 24): what was handed to him and waits for "received", what
 * he holds, what he writes down, what he asked for, his salary, and what moved, day by day. Everything of the trip is
 * the other tab.
 */
export function Wallet() {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const { data, refresh, queued, offline } = useDriverData(["who", "road", "wallet", "options", "money", "salary", "currencies", "expenses", "exchanges"]);
  const [open, setOpen] = useState<Open>(null);
  const [more, setMore] = useState<{ after: string | null; movements: WalletMovement[]; next: string | null }>({ after: null, movements: [], next: null });
  const [loadingMore, setLoadingMore] = useState(false);

  const { wallet, road } = data;
  if (wallet === "error.no_driver_card" || data.who === "error.no_driver_card") return <NoCard onRetry={refresh} />;
  if (!isHere(wallet) || !isHere(road)) {
    return (
      <section className="mx-auto grid w-full max-w-[560px]" aria-label={t("section.wallet")}>
        <LoadState value={isHere(wallet) ? road : wallet} onRetry={refresh} />
      </section>
    );
  }

  const currencies = isHere(data.currencies) ? data.currencies : [];
  const amountOf = (minor: string, currency: string) => shortMoney(minor, exponentIn(currencies, currency), currency, lang);
  const money = isHere(data.money) ? data.money : [];
  const waiting = money.filter(moneyOnTheWay);
  const notCome = money.filter(moneyNotCome);
  const mine = queued.filter((item) => ["money", "expense", "exchange", "paid"].includes(item.kind));
  const asked = mine.filter((item) => item.kind === "money");
  const written = mine.filter((item) => item.kind !== "money");
  const codes = [...new Set([...wallet.wallet.balances.map((item) => item.currency), ...currencies.map((item) => item.code)])];
  const held = codes.map((code) => ({ code, minor: heldWith(wallet.wallet, queued, code) })).filter((item) => item.minor !== "0");
  const salary = isHere(data.salary) ? data.salary.salary : null;
  // The older pages belong to the page they were read after: once something moves, the list starts anew.
  const older = more.after !== null && more.after === wallet.nextBefore ? more : null;
  const movements = older ? [...wallet.movements, ...older.movements] : wallet.movements;
  const nextBefore = older ? older.next : wallet.nextBefore;
  const options = isHere(data.options) ? data.options : null;
  const expenses = isHere(data.expenses) ? data.expenses : [];
  const exchanges = isHere(data.exchanges) ? data.exchanges : [];
  const close = () => setOpen(null);
  const done = (text: TextKey | null) => {
    close();
    if (text) toast(t(text));
    refresh();
  };

  async function readMore() {
    if (nextBefore === null || loadingMore || !isHere(wallet)) return;
    setLoadingMore(true);
    try {
      const page = await fetchMyWallet({ before: nextBefore });
      setMore({ after: wallet.nextBefore, movements: [...(older?.movements ?? []), ...page.movements], next: page.nextBefore });
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setLoadingMore(false);
    }
  }

  const openRow = ({ movement }: OperationRow) => {
    const expense = movement.expenseId === null ? undefined : expenses.find((item) => item.id === movement.expenseId);
    const exchange = movement.exchangeId === null ? undefined : exchanges.find((item) => item.id === movement.exchangeId);
    setOpen(expense ? { kind: "expenseSheet", expense } : exchange ? { kind: "exchangeSheet", exchange } : { kind: "movement", movement });
  };

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3" aria-label={t("section.wallet")} data-driver-view="wallet">
      <OfflineBar offline={offline} waiting={queued.filter((item) => item.refused === null).length} />
      {wallet.advances.map((advance) => (
        <Given key={pendingCardKey(advance)} advance={advance} amount={amountOf(advance.amountMinor, advance.currency)} onChanged={refresh} />
      ))}

      <div className="px-1 pt-1" role="group" aria-label={t("drv.total.wallet")} data-wallet data-overdrawn={wallet.wallet.overdrawn || undefined}>
        <p className="text-[15px] text-muted-foreground">{t("drv.total.wallet")}</p>
        <p className={cn("text-[42px] leading-[1.1] font-extrabold tracking-tight tabular-nums", wallet.wallet.overdrawn && "text-destructive")} data-net={wallet.wallet.netUsdMinor}>
          {wholeDollars(wallet.wallet.netUsdMinor)}
        </p>
      </div>
      {held.length === 0 ? (
        <p className="px-1 text-[17px] text-muted-foreground">{t("drv.wallet.empty")}</p>
      ) : (
        <ul className={listClass} aria-label={t("wallet.byCurrency")}>
          {held.map((item) => {
            const word = currencyButton(item.code);
            return (
              <li key={item.code} className="flex items-baseline justify-between gap-4 px-4 py-3" data-currency={item.code}>
                <span className="text-[17px] text-muted-foreground first-letter:uppercase">{word === null ? item.code : t(word)}</span>
                <b className={cn("text-right text-[22px] leading-tight tabular-nums [overflow-wrap:anywhere]", isNegative(item.minor) && "text-destructive")}>{amountOf(item.minor, item.code)}</b>
              </li>
            );
          })}
        </ul>
      )}

      {road.trip !== null && (
        <>
          <Button type="button" size="lg" className="h-[60px] text-[19px]" onClick={() => setOpen({ kind: "expense" })} data-action="expense">
            <Icon name="edit" size={21} />
            {t("wallet.action.expense")}
          </Button>
          <div className="grid grid-cols-2 gap-2.5">
            <Tile icon="cash" label={t("drv.money")} action="money" onClick={() => setOpen({ kind: "money" })} />
            <Tile icon="swap" label={t("exchange.new.title")} action="exchange" onClick={() => setOpen({ kind: "exchange" })} />
          </div>
        </>
      )}

      {(waiting.length > 0 || asked.length > 0) && (
        <>
          <h3 className="mt-1 text-[19px]">{t("drv.money.waiting")}</h3>
          <ul className={listClass} aria-label={t("drv.money.waiting")}>
            <QueuedRows entries={asked} currencies={currencies} />
            {waiting.map((request) => (
              <MoneyRow key={request.id} request={request} amount={amountOf(request.amountMinor, request.currency)} onOpen={() => setOpen({ kind: "request", request })} />
            ))}
          </ul>
        </>
      )}

      {wallet.wallet.overdrawn && (
        <div className={cn(alertVariants({ variant: "warning" }), "grid gap-1 text-[16px]")} role="status">
          <b>{t("wallet.overdrawn")}</b>
          {t("wallet.overdrawnHint")}
        </div>
      )}

      {salary !== null && (
        <>
          <h3 className="mt-1 text-[19px]">{t("drv.salary")}</h3>
          <div className={cn(card, "flex items-baseline justify-between gap-4 py-3")} data-my-salary={salary.payableUsdMinor}>
            <span className="text-[16px] text-muted-foreground">{t(salaryState(salary) === "debt" ? "drv.salary.ahead" : "drv.salary.left")}</span>
            <b className="text-[20px] tabular-nums">{wholeDollars(magnitude(salary.payableUsdMinor))}</b>
          </div>
        </>
      )}

      {notCome.length > 0 && (
        <>
          <h3 className="mt-1 text-[19px]">{t("drv.money.notCome")}</h3>
          <ul className={listClass} aria-label={t("drv.money.notCome")}>
            {notCome.map((request) => (
              <MoneyRow key={request.id} request={request} amount={amountOf(request.amountMinor, request.currency)} onOpen={() => setOpen({ kind: "request", request })} />
            ))}
          </ul>
        </>
      )}

      <h3 className="mt-1 text-[19px]">{t("wallet.movements")}</h3>
      {written.length > 0 && (
        <ul className={listClass} aria-label={t("drv.state.kept")}>
          <QueuedRows entries={written} currencies={currencies} />
        </ul>
      )}
      {movements.length === 0 && written.length === 0 && <p className="px-1 text-[17px] text-muted-foreground">{t("wallet.movements.empty")}</p>}
      {operationDays(movements).map((day) => {
        const name = dayName(day.day, wallet.today);
        return (
          <div key={day.day} className="grid gap-1.5" data-day={day.day}>
            <h4 className="px-1 text-[15px] font-medium text-muted-foreground">{name === null ? dayText(day.day) : t(name === "today" ? "expense.day.today" : "expense.day.yesterday")}</h4>
            <ul className={listClass}>
              {day.rows.map((row) => (
                <Operation key={row.key} row={row} expense={expenses.find((item) => item.id === row.movement.expenseId)} exponentOf={(code) => exponentIn(currencies, code)} onOpen={() => openRow(row)} />
              ))}
            </ul>
          </div>
        );
      })}
      {nextBefore !== null && (
        <Button type="button" variant="outline" className="justify-self-center" disabled={loadingMore} onClick={() => void readMore()}>
          {loadingMore ? t("cash.loadingMore") : t("cash.more")}
        </Button>
      )}

      <Window open={open !== null} page={open !== null && PAGES.includes(open.kind)} onClose={close}>
        {open !== null && PAGES.includes(open.kind) && options === null && <LoadState value={data.options} onRetry={refresh} />}
        {open?.kind === "money" && options && <MoneyForm road={road} options={options} wallet={wallet.wallet} queued={queued} onClose={() => done(null)} />}
        {open?.kind === "expense" && options && (
          <ExpenseForm
            key={open.editing?.documentId ?? "new"}
            road={road}
            options={options}
            wallet={wallet.wallet}
            queued={queued}
            editing={open.editing}
            onSaved={(expense) => {
              // Only a category that asks for a proof has something more to say.
              if (expense?.proofStatus !== "waiting") return done(open.editing ? "expense.changed" : null);
              setOpen({ kind: "saved", expense });
              refresh();
            }}
            onClose={close}
          />
        )}
        {open?.kind === "exchange" && options && <ExchangeForm key={open.editing?.documentId ?? "new"} road={road} options={options} wallet={wallet.wallet} queued={queued} editing={open.editing} onSaved={() => done(open.editing ? "exchange.changed" : null)} onClose={close} />}
        {open?.kind === "saved" && <SavedExpense expense={open.expense} exponent={exponentIn(currencies, open.expense.currency)} onClose={() => done(null)} />}
        {open?.kind === "expenseSheet" && <ExpenseSheet expense={open.expense} currencies={currencies} onEdit={() => setOpen({ kind: "expense", editing: open.expense })} onDelete={(deletion) => setOpen({ kind: "delete", deletion })} onProof={refresh} />}
        {open?.kind === "exchangeSheet" && <ExchangeSheet exchange={open.exchange} wallet={wallet.wallet} currencies={currencies} onEdit={() => setOpen({ kind: "exchange", editing: open.exchange })} onDelete={(deletion) => setOpen({ kind: "delete", deletion })} />}
        {open?.kind === "movement" && <MovementSheet movement={open.movement} currencies={currencies} />}
        {open?.kind === "request" && (
          <MoneySheet
            request={open.request}
            currencies={currencies}
            onCancel={() => setOpen({ kind: "delete", deletion: { text: amountOf(open.request.amountMinor, open.request.currency), run: () => cancelMyMoneyRequest(open.request.id) } })}
          />
        )}
        {open?.kind === "delete" && (
          <Confirm
            title={t("drv.op.question")}
            text={open.deletion.text}
            yes={t("drv.op.delete")}
            danger
            onNo={close}
            onYes={async () => {
              await open.deletion.run();
              done("drv.op.deleted");
            }}
          />
        )}
      </Window>
    </section>
  );
}

/**
 * Money that was handed to him: "received", or "not received" when it is not in his hands. The id of the confirmation
 * is made once for the card, so a second press or a retry over a bad connection confirms once; it names the issue the
 * card shows, so the server confirms that amount or nothing. He cannot take money away from himself: "not received"
 * only tells the one who gave it.
 */
function Given({ advance, amount, onChanged }: { advance: MyAdvance; amount: string; onChanged: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [documentId] = useState(newId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  async function answer(step: () => Promise<unknown>, said: TextKey) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await step();
      toast(t(said));
      onChanged();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      const meaning = confirmRefusal(caught);
      if (meaning === "error") return setError(errorTextKey(caught));
      toast(t(meaning === "gone" ? "wallet.gone" : "wallet.changed"), "warn");
      onChanged();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={cn(card, "grid gap-3 border-2 border-primary/20")} data-advance={advance.id}>
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-[17px] font-semibold">{t("drv.given.title")}</span>
        <b className="text-[26px] tabular-nums" data-amount={advance.amountMinor}>
          {amount}
        </b>
      </p>
      <p className="text-[15px] text-muted-foreground [overflow-wrap:anywhere]">
        {t("wallet.pending.issued", { name: advance.issuedBy ?? t("cash.system"), date: dayText(advance.issuedOn) })}. {t(advance.denied ? "drv.given.denied" : "drv.given.text")}
      </p>
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      <div className={cn("grid gap-2.5", !advance.denied && "grid-cols-2")}>
        {!advance.denied && (
          <Button type="button" variant="outline" size="lg" className="h-[58px] px-2 text-[17px]" disabled={busy} onClick={() => void answer(() => denyMyAdvance(advance.id), "drv.given.told")} data-action="deny">
            {t("drv.given.no")}
          </Button>
        )}
        <Button type="button" size="lg" className="h-[58px] px-2 text-[18px]" disabled={busy} onClick={() => void answer(() => confirmMyAdvance(advance.id, documentId, advance.issueDocumentId), "wallet.confirmed")} data-action="received">
          {t("drv.given.yes")}
        </Button>
      </div>
    </div>
  );
}

const rowClass = "flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left -outline-offset-2 active:bg-muted";

function MoneyRow({ request, amount, onOpen }: { request: MoneyRequest; amount: string; onOpen: () => void }) {
  const t = useT();
  const lang = useLang();
  return (
    <li data-money={request.state}>
      <button type="button" className={rowClass} onClick={onOpen}>
        <span className="grid min-w-0 gap-0.5">
          <span className="text-[16.5px] leading-snug font-semibold">{request.category ? localName(request.category, lang) : t("drv.money")}</span>
          <span className="truncate text-[14px] text-muted-foreground">{[dayText(request.createdAt.slice(0, 10)), request.note].filter(Boolean).join(" · ")}</span>
        </span>
        <span className="grid flex-none justify-items-end gap-1">
          <b className="text-[17px] whitespace-nowrap tabular-nums">{amount}</b>
          <MoneyPill state={request.state} />
        </span>
      </button>
    </li>
  );
}

/** One line of the operations: what it was, a quiet word about it, how much; an exchange with its two sides and its rate. */
function Operation({ row, expense, exponentOf, onOpen }: { row: OperationRow; expense: MyExpense | undefined; exponentOf: (code: string) => number; onOpen: () => void }) {
  const t = useT();
  const lang = useLang();
  const { movement, other } = row;
  const signed = (side: WalletMovement) => `${isNegative(side.amountMinor) ? "" : "+"}${shortMoney(side.amountMinor, exponentOf(side.currency), side.currency, lang)}`;
  const side = (of: WalletMovement) => ({ currency: of.currency, amountMinor: magnitude(of.amountMinor), exponent: exponentOf(of.currency) });
  const title = movement.category ? categoryText(movement.category, lang) : t(movementKey(movement.kind, other ? undefined : movement.amountMinor));
  const small = other ? (exchangeHint(side(movement), side(other), () => null)?.implied ?? "") : [expense?.country ? t(COUNTRY_NAME[expense.country]) : null, expense?.note].filter(Boolean).join(" · ");
  return (
    <li data-movement={movement.documentId} data-kind={movement.kind}>
      <button type="button" className={rowClass} onClick={onOpen}>
        <span className="grid min-w-0 gap-0.5">
          <span className="text-[16.5px] leading-snug font-semibold [overflow-wrap:break-word]">{title}</span>
          {small && <span className="truncate text-[14px] text-muted-foreground tabular-nums">{small}</span>}
          {expense?.proofStatus === "waiting" && (
            <span>
              <Pill>{t("expense.proof.waiting")}</Pill>
            </span>
          )}
        </span>
        <span className="flex-none text-right text-[17px] font-semibold whitespace-nowrap tabular-nums">
          {signed(movement)}
          {other && <span className="block">{signed(other)}</span>}
        </span>
      </button>
    </li>
  );
}
