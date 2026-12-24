import { useState, type ReactNode } from "react";
import {
  errorTextKey,
  fetchCash,
  fetchCurrencies,
  fetchMoneyRequests,
  issueMoneyRequest,
  paySupplier,
  type Currency,
  type MoneyRequest,
  type SupplierDebt,
} from "@/api";
import { newId } from "@/cash";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { exponentIn, shortMoney } from "@/driver";
import { formatLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { useFresh } from "./Cash";
import { listClass, LoadState, useLoaded } from "./reference/parts";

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
 * What the owner has agreed to give the drivers, for the office: it is handed out from the desk of whoever presses the
 * button. The owner decides on his own screen (owner/Confirm.tsx).
 */
export function MoneyRequests({ onChanged }: { onChanged?: () => void }) {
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
      <h3 className="text-[17px]">{t("money.toGive")}</h3>
      <ul className={listClass} aria-label={t("money.toGive")}>
        {list.value.map((item) => (
          <RequestCard
            key={item.id}
            data-money={item.state}
            who={`${item.driver.name}, ${item.trip.truckPlate}`}
            what={[item.category ? localName(item.category, lang) : t("drv.money"), item.note].filter(Boolean).join(", ")}
            amount={shortMoney(item.amountMinor, exponentIn(known, item.currency), item.currency, lang)}
            badge={(item.state === "issued" || item.state === "denied") && <Badge variant={item.state === "denied" ? "destructive" : "secondary"}>{t(WAITS[item.state])}</Badge>}
          >
            {item.state === "approved" && (
              <Button type="button" size="sm" disabled={busy !== null} onClick={() => issue(item)} data-action="issue">
                {t("money.issue")}
              </Button>
            )}
          </RequestCard>
        ))}
      </ul>
    </>
  );
}

/** What is owed to one intermediary: for whom he paid, and the button that pays him all of it. */
export function SupplierSheet({ debt, currencies, onDone }: { debt: SupplierDebt; currencies: readonly Currency[]; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  // The ids of a payment are made once and kept until it is through: sent twice, written once.
  const [ids] = useState(() => debt.records.map((record) => ({ requestId: record.id, documentId: newId(), expenseId: newId() })));
  const [tank] = useState(() => debt.tank.map((item) => ({ moveId: item.id, documentId: newId() })));
  const money = (amountMinor: string, currency: string) => shortMoney(amountMinor, exponentIn(currencies, currency), currency, lang);

  async function pay() {
    setBusy(true);
    try {
      const { today } = await fetchCash();
      await paySupplier(debt.supplier.id, { docDate: today, items: ids, tank });
      toast(t(ids.length === 0 ? "supplier.paidOnly" : "supplier.paidDone"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    }
    onDone();
  }

  return (
    <div className="grid gap-4" data-supplier={debt.supplier.id}>
      <DialogTitle className="text-[21px]">{debt.supplier.name}</DialogTitle>
      <DialogDescription className="text-[17px] font-semibold text-foreground tabular-nums">{t("supplier.debts.total", { amount: debt.totals.map((total) => money(total.amountMinor, total.currency)).join(" + ") })}</DialogDescription>
      <ul className={listClass}>
        {debt.records.map((record) => (
          <li key={record.id} className="flex items-baseline justify-between gap-3 px-4 py-2.5 text-[15px]">
            <span className="grid min-w-0">
              <span className="font-medium">{localName(record.category, lang)}</span>
              <span className="text-[13.5px] text-muted-foreground">
                {record.driver.name}, {record.trip.truckPlate}
              </span>
            </span>
            <span className="flex-none font-semibold tabular-nums">{money(record.amountMinor, record.currency)}</span>
          </li>
        ))}
        {debt.tank.map((item) => (
          <li key={item.id} className="flex items-baseline justify-between gap-3 px-4 py-2.5 text-[15px]" data-tank={item.id}>
            <span className="grid min-w-0">
              <span className="font-medium">{t("tank.debt", { liters: formatLiters(item.litersMilli) })}</span>
              <span className="text-[13.5px] text-muted-foreground">{dayText(item.day)}</span>
            </span>
            <span className="flex-none font-semibold tabular-nums">{money(item.amountMinor, item.currency)}</span>
          </li>
        ))}
      </ul>
      <Button type="button" size="lg" disabled={busy} onClick={() => (asking ? void pay() : setAsking(true))}>
        {t(asking ? "supplier.payConfirm" : "supplier.payAll")}
      </Button>
    </div>
  );
}
