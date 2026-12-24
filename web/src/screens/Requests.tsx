import { useState, type ReactNode } from "react";
import {
  confirmOdometer,
  decideMoneyRequest,
  decidePaymentRequest,
  errorTextKey,
  fetchCurrencies,
  fetchMoneyRequests,
  fetchOdometers,
  fetchPaymentRequests,
  fetchSupplierDebts,
  issueMoneyRequest,
  paySupplier,
  rejectOdometer,
  type Currency,
  type MoneyRequest,
  type SupplierDebt,
} from "@/api";
import { formatAmount, newId } from "@/cash";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { exponentIn, grouped, shortMoney } from "@/driver";
import { formatLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { exponentOf, useFresh } from "./Cash";
import { ClaimsToDecide } from "./Claims";
import { CouponRequests } from "./Coupons";
import { listClass, LoadState, useLoaded } from "./reference/parts";
import { Settlements } from "./Settlements";

/**
 * What the drivers ask for and who answers (docs/spec.md, sections 17, 20, 21 and 23). The owner fills in nothing: he
 * agrees or refuses. What he has agreed to give is handed out by whoever has the money, he himself or the office, and
 * the driver says "received". The driver pays the diesel and the crossing himself, so nobody here says "paid".
 */

/** The running of one decision at a time, with a word about how it ended. */
export function useDecision(onDone: () => void) {
  const t = useT();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  async function run(id: string, work: () => Promise<unknown>, done: TextKey) {
    if (busy !== null) return;
    setBusy(id);
    try {
      await work();
      toast(t(done));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
      onDone();
    }
  }
  return { busy, run };
}

/** One request: who, what, how much, and the answers under it. */
export function RequestCard({ who, what, amount, note, badge, children, ...data }: { who: string; what: string; amount: string; note?: ReactNode; badge?: ReactNode; children?: ReactNode } & Record<`data-${string}`, string | undefined>) {
  return (
    <li className="grid gap-2 px-4 py-3" {...data}>
      <span className="flex flex-wrap items-baseline justify-between gap-x-3">
        {/* Sums in several currencies take a line of their own. */}
        <span className="min-w-0 grow basis-[45%] font-semibold [overflow-wrap:anywhere]">{what}</span>
        <b className="max-w-full text-[17px] tabular-nums">{amount}</b>
      </span>
      <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm text-muted-foreground">
        {who}
        {badge}
      </span>
      {note}
      {children && <span className="flex flex-wrap gap-2">{children}</span>}
    </li>
  );
}

const WAITS = { issued: "drv.state.issued", denied: "drv.state.denied" } as const;

/**
 * The money the drivers ask for. `decides`: the owner and the admin see what waits for their word; the office sees only
 * what is agreed and has to be handed out. Who presses "handed out" gives it from his own desk.
 */
export function MoneyRequests({ decides, onChanged }: { decides: boolean; onChanged?: () => void }) {
  const t = useT();
  const lang = useLang();
  const list = useFresh(fetchMoneyRequests);
  const [currencies] = useLoaded(fetchCurrencies);
  const known = Array.isArray(currencies) ? currencies : [];
  // The ids of an advance are made once per request and kept until it is through: sent twice, handed out once.
  const [ids, setIds] = useState<Record<string, { advanceId: string; documentId: string }>>({});
  const { busy, run } = useDecision(() => {
    list.refresh();
    onChanged?.();
  });
  const issue = (request: MoneyRequest) => {
    const made = ids[request.id] ?? { advanceId: newId(), documentId: newId() };
    setIds({ ...ids, [request.id]: made });
    void run(request.id, () => issueMoneyRequest(request.id, made), "money.issued");
  };
  if (!Array.isArray(list.value) || list.value.length === 0) return typeof list.value === "string" ? <LoadState value={list.value} onRetry={list.reload} /> : null;
  return (
    <>
      <h3 className="text-[17px]">{t(decides ? "drv.money" : "money.toGive")}</h3>
      <ul className={listClass} aria-label={t(decides ? "drv.money" : "money.toGive")}>
        {list.value.map((item) => (
          <RequestCard
            key={item.id}
            data-money={item.state}
            who={`${item.driver.name}, ${item.trip.truckPlate}`}
            what={[item.category ? localName(item.category, lang) : t("drv.money"), item.note].filter(Boolean).join(", ")}
            amount={shortMoney(item.amountMinor, exponentIn(known, item.currency), item.currency, lang)}
            badge={(item.state === "issued" || item.state === "denied") && <Badge variant={item.state === "denied" ? "destructive" : "secondary"}>{t(WAITS[item.state])}</Badge>}
          >
            {(item.state === "pending" || item.state === "approved") && (
              <>
                <Button type="button" size="sm" disabled={busy !== null} onClick={() => (item.state === "pending" ? void run(item.id, () => decideMoneyRequest(item.id, "approve"), "request.approvedDone") : issue(item))} data-action={item.state === "pending" ? "approve" : "issue"}>
                  {t(item.state === "pending" ? "request.approve" : "money.issue")}
                </Button>
                {decides && (
                  <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run(item.id, () => decideMoneyRequest(item.id, "reject"), "request.rejectedDone")}>
                    {t("request.reject")}
                  </Button>
                )}
              </>
            )}
          </RequestCard>
        ))}
      </ul>
    </>
  );
}

/** The odometers the drivers left with: one look of the owner beside the last known reading. */
function Odometers() {
  const t = useT();
  const list = useFresh(fetchOdometers);
  const { busy, run } = useDecision(list.refresh);
  if (!Array.isArray(list.value) || list.value.length === 0) return null;
  return (
    <>
      <h3 className="text-[17px]">{t("odometer.waiting")}</h3>
      <ul className={listClass} aria-label={t("odometer.waiting")}>
        {list.value.map((item) => (
          <RequestCard
            key={item.tripId}
            data-odometer={String(item.tripId)}
            what={`${t("cash.tripOf", { number: item.number })}, ${item.truckPlate}`}
            who={`${item.driver}, ${dayText(item.departedAt.slice(0, 10))}`}
            amount={t("trips.km", { value: grouped(item.odometerKm) })}
            note={item.previousKm !== null && <span className="text-sm text-muted-foreground">{t("drv.previous", { value: grouped(item.previousKm) })}</span>}
          >
            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void run(String(item.tripId), () => confirmOdometer(item.tripId), "request.approvedDone")}>
              {t("request.approve")}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run(String(item.tripId), () => rejectOdometer(item.tripId, "start"), "odometer.sentBack")}>
              {t("odometer.wrong")}
            </Button>
          </RequestCard>
        ))}
      </ul>
    </>
  );
}

/** What is owed to the intermediaries, per intermediary, and the one button that pays one of them everything. */
function SupplierDebts({ currencies }: { currencies: readonly Currency[] }) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const debts = useFresh(fetchSupplierDebts);
  const [asking, setAsking] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  // The ids of a payment are made once per intermediary and kept until it is through: sent twice, written once.
  const [ids, setIds] = useState<Record<string, { documentId: string; expenseId: string }>>({});
  const money = (amountMinor: string, currency: string) => `${formatAmount(amountMinor, exponentOf(currencies, currency))} ${currency}`;

  async function pay(debt: SupplierDebt) {
    const known = { ...ids };
    for (const record of debt.records) known[record.id] ??= { documentId: newId(), expenseId: newId() };
    setIds(known);
    setBusy(true);
    try {
      await paySupplier(debt.supplier.id, { docDate: new Date().toISOString().slice(0, 10), items: debt.records.map((record) => ({ requestId: record.id, ...known[record.id]! })) });
      toast(t("supplier.paidDone"));
      setAsking(null);
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(false);
      debts.refresh();
    }
  }

  if (!Array.isArray(debts.value) || debts.value.length === 0) return null;
  return (
    <>
      <h3 className="text-[18px]">{t("supplier.debts.title")}</h3>
      <ul className={listClass} aria-label={t("supplier.debts.title")}>
        {debts.value.map((debt) => (
          <li key={debt.supplier.id} className="grid gap-2 px-4 py-3" data-supplier={debt.supplier.id}>
            <span className="font-semibold">{debt.supplier.name}</span>
            <p className="font-semibold tabular-nums">{t("supplier.debts.total", { amount: debt.totals.map((total) => money(total.amountMinor, total.currency)).join(" + ") })}</p>
            <ul className="grid gap-1 text-sm text-muted-foreground">
              {debt.records.map((record) => (
                <li key={record.id} className="flex flex-wrap justify-between gap-x-3">
                  <span>
                    {record.driver.name} · {record.trip.truckPlate} · {localName(record.category, lang)}
                  </span>
                  <span className="tabular-nums">{money(record.amountMinor, record.currency)}</span>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              {asking === debt.supplier.id ? (
                <>
                  <Button type="button" size="sm" disabled={busy} onClick={() => void pay(debt)}>
                    {t("supplier.payConfirm")}
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setAsking(null)}>
                    {t("common.close")}
                  </Button>
                </>
              ) : (
                <Button type="button" size="sm" onClick={() => setAsking(debt.supplier.id)}>
                  {t("supplier.payAll")}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

// Outside the component: a fetcher that is new on every render would be read again on every render.
const waitingRequests = () => fetchPaymentRequests();

/** The owner's tab: everything the drivers wait for his word on. */
export function OwnerRequests() {
  const t = useT();
  const lang = useLang();
  const list = useFresh(waitingRequests);
  const [currencies] = useLoaded(fetchCurrencies);
  // An approved diesel or crossing may ask for the money that is missing: the list of the money is read anew with it.
  const [version, setVersion] = useState(0);
  const { busy, run } = useDecision(() => {
    list.refresh();
    setVersion((now) => now + 1);
  });
  const known = Array.isArray(currencies) ? currencies : [];
  return (
    <div className="grid gap-3">
      <ClaimsToDecide />
      <Settlements decides />
      <MoneyRequests key={version} decides />
      <CouponRequests />
      <h3 className="text-[17px]">{t("request.waiting")}</h3>
      <LoadState value={list.value} onRetry={list.reload} />
      {Array.isArray(list.value) && list.value.length === 0 && <p className="text-muted-foreground">{t("request.none")}</p>}
      {Array.isArray(list.value) && list.value.length > 0 && (
        <ul className={listClass} aria-label={t("request.waiting")}>
          {list.value.map((item) => (
            <RequestCard
              key={item.id}
              data-request={item.id}
              who={`${item.driver.name}, ${item.trip.truckPlate}`}
              what={`${localName(item.category, lang)}${item.litersMilli === null ? "" : `, ${t("expense.liters", { value: formatLiters(item.litersMilli) })}`}`}
              amount={shortMoney(item.amountMinor, exponentIn(known, item.currency), item.currency, lang)}
              badge={item.status === "approved" && <Badge variant="secondary">{t("request.driverPays")}</Badge>}
            >
              {item.status === "pending" && (
                <Button type="button" size="sm" disabled={busy !== null} onClick={() => void run(item.id, () => decidePaymentRequest(item.id, "approve"), "request.approvedDone")} data-action="approve">
                  {t("request.approve")}
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run(item.id, () => decidePaymentRequest(item.id, "reject"), "request.rejectedDone")}>
                {t("request.reject")}
              </Button>
            </RequestCard>
          ))}
        </ul>
      )}
      <Odometers />
      <SupplierDebts currencies={known} />
    </div>
  );
}
