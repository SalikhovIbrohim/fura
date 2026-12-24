import { useState, type FormEvent, type ReactNode } from "react";
import {
  addCashExpense,
  addPayment,
  decideDeskTransfer,
  errorTextKey,
  fetchCurrencies,
  fetchOfficeDesk,
  fetchOfficeOptions,
  issueAdvance,
  recordWalletReturn,
  sendDeskTransfer,
  type Currency,
  type DeskTransfer,
  type OfficeOptions,
} from "@/api";
import { formatAmount, newId, parseAmount } from "@/cash";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { ClaimsToDecide } from "./Claims";
import { MoneyRequests } from "./Requests";
import { Settlements } from "./Settlements";
import { exponentOf, isLoaded, operationTitle, scopeText, useFresh } from "./Cash";
import { FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * The desk of an office member (docs/spec.md, section 17): what it holds, the five things he does with it (a payment
 * of a client, money to a driver, money back from a driver, an expense, a transfer to the owner), the transfers that
 * wait, and what he has recorded. He sees his own desk and nothing of the owner's; correcting and cancelling is the
 * owner's and the admin's.
 */

type FormKind = "payment" | "advance" | "return" | "expense" | "transfer";
const ACTIONS: ReadonlyArray<{ kind: FormKind; label: TextKey }> = [
  { kind: "payment", label: "desk.action.payment" },
  { kind: "advance", label: "desk.action.advance" },
  { kind: "return", label: "desk.action.return" },
  { kind: "expense", label: "desk.action.expense" },
  { kind: "transfer", label: "desk.action.transfer" },
];
const LEADS: Record<FormKind, TextKey> = {
  payment: "desk.form.payment.lead",
  advance: "desk.form.advance.lead",
  return: "desk.form.return.lead",
  expense: "desk.form.expense.lead",
  transfer: "desk.form.transfer.lead",
};

export const money = (currencies: readonly Currency[], amountMinor: string, currency: string): string => `${formatAmount(amountMinor, exponentOf(currencies, currency))} ${currency}`;

const TRANSFER_STATUS: Record<DeskTransfer["status"], TextKey> = { pending: "desk.transfer.pending", confirmed: "desk.transfer.confirmed", cancelled: "desk.transfer.cancelled" };

/**
 * The transfers of a desk or of all of them: where each goes, how much, where it stands, and what the person who
 * looks may do with one that waits. `side` is the desk he looks from: null is the owner's.
 */
export function Transfers({ transfers, side, currencies, onChanged }: { transfers: readonly DeskTransfer[]; side: number | null; currencies: readonly Currency[]; onChanged: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  if (transfers.length === 0) return null;

  async function decide(id: string, decision: "confirm" | "cancel") {
    setBusy(id);
    try {
      await decideDeskTransfer(id, decision);
      toast(t(decision === "confirm" ? "desk.transfer.confirmedDone" : "desk.transfer.cancelledDone"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
      onChanged();
    }
  }
  const direction = (transfer: DeskTransfer): string => {
    if (side !== null) return t(transfer.to === null ? "desk.transfer.toOwner" : "desk.transfer.fromOwner");
    return transfer.to !== null ? t("desk.transfer.toDesk", { name: transfer.to.name }) : t("desk.transfer.fromDesk", { name: transfer.from?.name ?? "" });
  };
  return (
    <>
      <h3 className="text-[17px]">{t("desk.transfers")}</h3>
      <ul className={listClass} aria-label={t("desk.transfers")}>
        {transfers.map((transfer) => {
          const receiver = side === null ? transfer.to === null : transfer.to?.id === side;
          return (
            <li key={transfer.id} className="grid gap-2 px-4 py-3" data-transfer={transfer.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">{direction(transfer)}</span>
                <span className="font-semibold tabular-nums">{money(currencies, transfer.amountMinor, transfer.currency)}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant={transfer.status === "confirmed" ? "default" : transfer.status === "cancelled" ? "destructive" : "secondary"}>{t(TRANSFER_STATUS[transfer.status])}</Badge>
                <span className="text-sm text-muted-foreground">{dayText(transfer.createdAt.slice(0, 10))}</span>
              </div>
              {transfer.status === "pending" && (
                <div className="flex flex-wrap gap-2">
                  {receiver && (
                    <Button type="button" size="sm" disabled={busy === transfer.id} onClick={() => void decide(transfer.id, "confirm")}>
                      {t("desk.transfer.confirm")}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="outline" disabled={busy === transfer.id} onClick={() => void decide(transfer.id, "cancel")}>
                    {t("desk.transfer.cancel")}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function OfficeDesk() {
  const t = useT();
  const lang = useLang();
  const desk = useFresh(fetchOfficeDesk);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<FormKind | null>(null);
  const known = Array.isArray(currencies) ? currencies : [];
  const value = isLoaded(desk.value) ? desk.value : null;

  function done(message: TextKey) {
    setOpen(null);
    toast(t(message));
    desk.refresh();
  }

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.desk")}>
      <LoadState value={desk.value} onRetry={desk.reload} />
      {value !== null && value.desk === null && <p className="text-muted-foreground">{t("desk.none")}</p>}
      {value !== null && value.desk !== null && (
        <>
          <h2 className="text-[20px]">{value.desk.name}</h2>
          {value.balances.length === 0 ? (
            <p className="text-muted-foreground">{t("desk.empty")}</p>
          ) : (
            <ul className="grid gap-2" aria-label={t("desk.balance")}>
              {value.balances.map((balance) => (
                <li key={balance.currency} data-currency={balance.currency} className="glass-card flex items-center justify-between gap-4 rounded-[22px] px-4 py-3">
                  <span className="font-semibold">{balance.currency}</span>
                  <span className={`text-[19px] font-bold tabular-nums [overflow-wrap:anywhere] ${balance.amountMinor.startsWith("-") ? "text-destructive" : ""}`}>{formatAmount(balance.amountMinor, exponentOf(known, balance.currency))}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="grid gap-2" role="group" aria-label={t("cash.actions")}>
            {ACTIONS.map((action, index) => (
              <Button key={action.kind} type="button" variant={index === 0 ? "default" : "outline"} onClick={() => setOpen(action.kind)} data-action={action.kind}>
                {t(action.label)}
              </Button>
            ))}
          </div>
          <Settlements decides={false} onChanged={desk.refresh} />
          <MoneyRequests decides={false} onChanged={desk.refresh} />
          <ClaimsToDecide onChanged={desk.refresh} />
          <Transfers transfers={value.transfers} side={value.desk.id} currencies={known} onChanged={desk.refresh} />
          <h3 className="text-[17px]">{t("desk.recorded")}</h3>
          {value.operations.length === 0 ? (
            <p className="text-muted-foreground">{t("desk.recorded.none")}</p>
          ) : (
            <ul className={listClass} aria-label={t("desk.recorded")}>
              {value.operations.map((operation) => (
                <li key={operation.id} className="grid gap-1 px-4 py-3" data-operation={operation.id}>
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{operationTitle(operation, t, lang)}</span>
                    <span className={`ml-auto font-semibold tabular-nums ${operation.amountMinor.startsWith("-") ? "" : "text-success"}`}>{money(known, operation.amountMinor, operation.currency)}</span>
                  </span>
                  <span className="text-sm text-muted-foreground">{[dayText(operation.docDate), scopeText(operation, t)].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
            </ul>
          )}
          <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
            <DialogContent>{open !== null && <DeskForm kind={open} today={value.today} currencies={known} onDone={() => done(open === "transfer" ? "desk.sent" : "desk.saved")} />}</DialogContent>
          </Dialog>
        </>
      )}
    </section>
  );
}

/** One form for the five things: the lists it needs for its kind, then the currency, the amount and the day. */
function DeskForm({ kind, today, currencies, onDone }: { kind: FormKind; today: string; currencies: readonly Currency[]; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [options, , reload] = useLoaded(fetchOfficeOptions);
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const active = currencies.filter((item) => item.isActive);
  const [currency, setCurrency] = useState(active[0]?.code ?? "");
  const [amount, setAmount] = useState("");
  const [docDate, setDocDate] = useState(today);
  const [clientId, setClientId] = useState("");
  const [incomeTypeId, setIncomeTypeId] = useState("");
  const [driverId, setDriverId] = useState("");
  const [scope, setScope] = useState<"trip" | "truck" | "company">("trip");
  const [tripId, setTripId] = useState("");
  const [truckId, setTruckId] = useState("");
  const [categoryId, setCategoryId] = useState("");

  if (!isLoaded(options)) return <LoadState value={options} onRetry={reload} />;
  const lists: OfficeOptions = options;
  const categories = lists.categories.filter((item) => (scope === "trip" ? item.scopeTrip : scope === "truck" ? item.scopeTruck : item.scopeCompany));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const amountMinor = parseAmount(amount, exponentOf(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      switch (kind) {
        case "payment":
          if (clientId === "" || incomeTypeId === "") return "desk.bad.choice";
          return addPayment({ ...ids, clientId: Number(clientId), incomeTypeId: Number(incomeTypeId), docDate, receivedCurrency: currency, receivedAmountMinor: amountMinor }).then(onDone);
        case "advance": {
          if (driverId === "") return "desk.bad.choice";
          const driver = lists.drivers.find((item) => String(item.id) === driverId);
          return issueAdvance({ ...ids, driverId: Number(driverId), tripId: driver?.trip?.id ?? null, docDate, currency, amountMinor }).then(onDone);
        }
        case "return":
          if (driverId === "") return "desk.bad.choice";
          return recordWalletReturn(Number(driverId), { documentId: ids.documentId, docDate, currency, amountMinor }).then(onDone);
        case "expense":
          if (categoryId === "" || (scope === "trip" && tripId === "") || (scope === "truck" && truckId === "")) return "desk.bad.choice";
          return addCashExpense({ id: ids.documentId, expenseId: ids.id, docDate, currency, amountMinor, categoryId: Number(categoryId), scope, tripId: scope === "trip" ? Number(tripId) : null, truckId: scope === "truck" ? Number(truckId) : null, loadId: null }).then(onDone);
        case "transfer":
          return sendDeskTransfer({ id: ids.id, currency, amountMinor }).then(onDone);
      }
    });

  const list = (name: string, label: TextKey, value: string, onChange: (next: string) => void, items: ReadonlyArray<{ value: string; label: string }>): ReactNode => (
    <Select name={name} aria-label={t(label)} placeholder={t(label)} value={value} onChange={onChange} options={[...items]} />
  );
  const title = ACTIONS.find((action) => action.kind === kind)!.label;
  return (
    <FormFrame title={t(title)} lead={t(LEADS[kind])} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      {kind === "payment" && (
        <>
          {list("clientId", "desk.field.client", clientId, setClientId, lists.clients.map((item) => ({ value: String(item.id), label: item.name })))}
          {list("incomeTypeId", "desk.field.incomeType", incomeTypeId, setIncomeTypeId, lists.incomeTypes.map((item) => ({ value: String(item.id), label: localName(item, lang) })))}
        </>
      )}
      {(kind === "advance" || kind === "return") &&
        list("driverId", "desk.field.driver", driverId, setDriverId, lists.drivers.map((item) => ({ value: String(item.id), label: item.trip ? `${item.name} · ${item.trip.truckPlate}` : item.name })))}
      {kind === "expense" && (
        <>
          <Segmented
            label={t("desk.field.scope")}
            value={scope}
            onChange={(next) => {
              setScope(next);
              setCategoryId("");
            }}
            options={[
              { value: "trip", label: t("desk.scope.trip") },
              { value: "truck", label: t("desk.scope.truck") },
              { value: "company", label: t("desk.scope.company") },
            ]}
          />
          {scope === "trip" && list("tripId", "desk.field.trip", tripId, setTripId, lists.trips.map((item) => ({ value: String(item.id), label: t("desk.tripLine", { number: item.number, plate: item.truckPlate, driver: item.driver }) })))}
          {scope === "truck" && list("truckId", "desk.field.truck", truckId, setTruckId, lists.trucks.map((item) => ({ value: String(item.id), label: item.name })))}
          {list("categoryId", "desk.field.category", categoryId, setCategoryId, categories.map((item) => ({ value: String(item.id), label: localName(item, lang) })))}
        </>
      )}
      <Label>
        {t("request.field.amount")}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Label>
      <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={active.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }))} />
      {kind !== "transfer" && (
        <Label>
          {t("cash.field.date")}
          <Input type="date" name="docDate" required value={docDate} max={today} onChange={(event) => setDocDate(event.target.value)} />
        </Label>
      )}
    </FormFrame>
  );
}
