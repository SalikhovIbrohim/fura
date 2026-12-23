import { useState, type FormEvent } from "react";
import {
  askPayment,
  cancelMyRequest,
  decidePaymentRequest,
  errorTextKey,
  fetchCurrencies,
  fetchMyRequests,
  fetchPaymentRequests,
  fetchRequestOptions,
  fetchSupplierDebts,
  payPaymentRequest,
  paySupplier,
  type Currency,
  type OptionCategory,
  type PaymentRequest,
  type RequestOptions,
  type RequestStatus,
  type SupplierDebt,
} from "@/api";
import { formatAmount, newId, parseAmount } from "@/cash";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { formatLiters, parseLiters } from "@/expenses";
import { fuelAmount } from "@/requests";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { parseOdometer } from "@/trips";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { ClaimsToDecide } from "./Claims";
import { listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * Requests for payment (docs/spec.md, section 17). The driver asks for the fuel (litres, the price of a litre, the
 * currency: the amount is counted) or the crossing (an amount and a currency); the owner approves or refuses, sees
 * how much to transfer, transfers it himself and says "paid", which writes an expense of the trip from the cash desk.
 */

const STATUS_TEXT: Record<RequestStatus, TextKey> = {
  pending: "request.status.pending",
  approved: "request.status.approved",
  rejected: "request.status.rejected",
  cancelled: "request.status.cancelled",
  paid: "request.status.paid",
};

const bigField = "h-[58px] text-[20px]";
const bigList = "h-[58px] text-[19px]";

/** The leaves a driver may ask for, flattened: "Дорога и граница · Казахстан". */
type Leaf = { category: OptionCategory; label: string; viaSupplier: boolean };
function leaves(options: RequestOptions, lang: ReturnType<typeof useLang>): Leaf[] {
  const list: Leaf[] = [];
  for (const [groups, viaSupplier] of [
    [options.categories, false],
    [options.supplierCategories, true],
  ] as const) {
    for (const group of groups) {
      if (group.subcategories.length === 0 && "scope" in group) list.push({ category: group, label: localName(group, lang), viaSupplier });
      for (const sub of group.subcategories) list.push({ category: sub, label: `${localName(group, lang)} · ${localName(sub, lang)}`, viaSupplier });
    }
  }
  return list;
}

/** The driver's form of a new request, in the window of his screen. */
export function RequestForm({ onSaved, onClose }: { onSaved: () => void; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const [options, , reloadOptions] = useLoaded(fetchRequestOptions);
  const [currencies] = useLoaded(fetchCurrencies);
  const state = useSubmit();
  const [categoryId, setCategoryId] = useState("");
  const [currency, setCurrency] = useState("KZT");
  const [amount, setAmount] = useState("");
  const [liters, setLiters] = useState("");
  const [price, setPrice] = useState("");
  const [odometer, setOdometer] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [id] = useState(newId);

  if (!isLoaded(options)) return <LoadState value={options} onRetry={reloadOptions} />;
  const choices = leaves(options, lang);
  const leaf = choices.find((item) => String(item.category.id) === categoryId) ?? null;
  const chosen = leaf?.category ?? null;
  const viaSupplier = leaf?.viaSupplier ?? false;
  const known: Currency[] = Array.isArray(currencies) ? currencies.filter((item) => item.isActive) : [];
  const exponent = exponentOf(known, currency);
  const counted = chosen?.hasFuelFields ? fuelAmount(parseLiters(liters), parseAmount(price, exponent)) : null;

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (chosen === null) return "request.badCategory";
      let amountMinor: string | null;
      let fuel: { litersMilli: string; odometerKm: number } | undefined;
      if (chosen.hasFuelFields) {
        const litersMilli = parseLiters(liters);
        const km = parseOdometer(odometer);
        if (litersMilli === null) return "request.badLiters";
        if (km === null || km === false) return "expense.badOdometer";
        amountMinor = counted;
        fuel = { litersMilli, odometerKm: km };
      } else amountMinor = parseAmount(amount, exponent);
      if (amountMinor === null) return "request.badAmount";
      if (viaSupplier && supplierId === "") return "request.badSupplier";
      return askPayment({ id, categoryId: chosen.id, currency, amountMinor, ...fuel, ...(viaSupplier && { supplierId: Number(supplierId) }) }).then(() => {
        toast(t(viaSupplier ? "request.recorded" : "request.sent"));
        onSaved();
        onClose();
      });
    });

  if (options.trip === null) {
    return (
      <div className="grid gap-4">
        <DialogTitle className="text-[24px]">{t("request.title")}</DialogTitle>
        <DialogDescription className="text-[16px]">{t("request.noTrip")}</DialogDescription>
      </div>
    );
  }
  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <DialogTitle className="text-[24px]">{t("request.title")}</DialogTitle>
      <DialogDescription className="text-[16px]">{t("request.lead", { number: options.trip.number, plate: options.trip.truckPlate })}</DialogDescription>
      {choices.length === 0 ? (
        <p className="text-[17px] text-muted-foreground">{t("request.noCategories")}</p>
      ) : (
        <Select name="categoryId" aria-label={t("request.field.category")} placeholder={t("request.field.category")} className={bigList} value={categoryId} onChange={setCategoryId} options={choices.map((item) => ({ value: String(item.category.id), label: item.label }))} />
      )}
      {viaSupplier && (
        <>
          <p className="text-[16px] text-muted-foreground">{t("request.supplierHint")}</p>
          <Select name="supplierId" aria-label={t("request.field.supplier")} placeholder={t("request.field.supplier")} className={bigList} value={supplierId} onChange={setSupplierId} options={options.suppliers.map((item) => ({ value: String(item.id), label: item.name }))} />
        </>
      )}
      <Select name="currency" aria-label={t("cash.field.currency")} className={bigList} value={currency} onChange={setCurrency} options={known.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }))} />
      {chosen?.hasFuelFields ? (
        <>
          <label className="grid gap-2 text-[17px] font-semibold">
            {t("request.field.liters")}
            <Input name="liters" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={12} className={bigField} value={liters} onChange={(event) => setLiters(event.target.value)} />
          </label>
          <label className="grid gap-2 text-[17px] font-semibold">
            {t("request.field.price")}
            <Input name="price" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} className={bigField} value={price} onChange={(event) => setPrice(event.target.value)} />
          </label>
          <label className="grid gap-2 text-[17px] font-semibold">
            {t("request.field.odometer")}
            <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" placeholder="0" maxLength={12} className={bigField} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
          </label>
          <p className="text-[18px] font-semibold tabular-nums" role="status">
            {t("request.total", { amount: counted === null ? "—" : `${formatAmount(counted, exponent)} ${currency}` })}
          </p>
        </>
      ) : (
        <label className="grid gap-2 text-[17px] font-semibold">
          {t("request.field.amount")}
          <Input name="amount" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} className={bigField} value={amount} onChange={(event) => setAmount(event.target.value)} />
        </label>
      )}
      {state.error && (
        <p className={cn(alertVariants({ variant: "destructive" }), "text-[16px]")} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" className="h-[60px] text-[19px]" disabled={state.busy || choices.length === 0}>
        {state.busy ? t("common.saving") : t("request.submit")}
      </Button>
    </form>
  );
}

/** What a request asks for, in one line: "400 л · 120 000,00 KZT". */
function RequestLine({ request, currencies }: { request: PaymentRequest; currencies: readonly Currency[] }) {
  const t = useT();
  const amount = `${formatAmount(request.amountMinor, exponentOf(currencies, request.currency))} ${request.currency}`;
  return <span className="tabular-nums">{request.litersMilli === null ? amount : `${t("request.liters", { liters: formatLiters(request.litersMilli) })} · ${amount}`}</span>;
}

/** The driver's own requests, newest first, with the one thing he does with one: cancel it while it waits. */
export function MyRequests({ version }: { version: unknown }) {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const list = useFresh(fetchMyRequests);
  const [currencies] = useLoaded(fetchCurrencies);
  const [busy, setBusy] = useState<string | null>(null);
  const [seen, setSeen] = useState(version);
  if (seen !== version) {
    setSeen(version);
    list.refresh();
  }
  const known = Array.isArray(currencies) ? currencies : [];
  const requests = Array.isArray(list.value) ? list.value.filter((item) => item.status !== "cancelled").slice(0, 10) : [];
  if (requests.length === 0) return null;

  async function cancel(id: string) {
    setBusy(id);
    try {
      await cancelMyRequest(id);
      toast(t("request.cancelled"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
      list.refresh();
    }
  }

  return (
    <>
      <h3 className="mt-1 text-[19px]">{t("request.mine")}</h3>
      <ul className={listClass} aria-label={t("request.mine")}>
        {requests.map((item) => (
          <li key={item.id} className="grid gap-1 px-4 py-3" data-request={item.id}>
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">{localName(item.category, lang)}</span>
              <Badge variant={item.status === "rejected" ? "destructive" : item.status === "paid" ? "default" : "secondary"}>{t(item.supplier !== null && item.status === "pending" ? "request.status.debt" : STATUS_TEXT[item.status])}</Badge>
            </div>
            {item.supplier !== null && <span className="text-muted-foreground">{item.supplier.name}</span>}
            <RequestLine request={item} currencies={known} />
            {item.status === "pending" && (
              <Button type="button" variant="outline" size="sm" className="justify-self-start" disabled={busy === item.id} onClick={() => void cancel(item.id)}>
                {t("request.cancel")}
              </Button>
            )}
          </li>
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

/** The owner's tab: what the drivers ask for, the decision, and "paid" once the money is sent. */
export function OwnerRequests() {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const list = useFresh(waitingRequests);
  const [currencies] = useLoaded(fetchCurrencies);
  const [busy, setBusy] = useState<string | null>(null);
  const [paying, setPaying] = useState<{ id: string; amount: string; currency: string } | null>(null);
  const known = Array.isArray(currencies) ? currencies : [];

  async function run(id: string, work: () => Promise<unknown>, done: TextKey) {
    setBusy(id);
    try {
      await work();
      toast(t(done));
      setPaying(null);
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setBusy(null);
      list.refresh();
    }
  }

  const pay = (event: FormEvent, item: PaymentRequest) => {
    event.preventDefault();
    if (paying === null) return;
    const exponent = exponentOf(known, paying.currency);
    const amountMinor = parseAmount(paying.amount, exponent);
    if (amountMinor === null) {
      toast(t("request.badAmount"), "error");
      return;
    }
    const today = new Date().toISOString().slice(0, 10);
    void run(item.id, () => payPaymentRequest(item.id, { documentId: newId(), expenseId: newId(), docDate: today, currency: paying.currency, amountMinor }), "request.paidDone");
  };

  return (
    <div className="grid gap-3">
      <ClaimsToDecide />
      <SupplierDebts currencies={known} />
      <h3 className="text-[18px]">{t("request.waiting")}</h3>
      <LoadState value={list.value} onRetry={list.reload} />
      {Array.isArray(list.value) && list.value.length === 0 && <p className="text-muted-foreground">{t("request.none")}</p>}
      {Array.isArray(list.value) && list.value.length > 0 && (
        <ul className={listClass} aria-label={t("request.waiting")}>
          {list.value.map((item) => (
            <li key={item.id} className="grid gap-2 px-4 py-3" data-request={item.id}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  {item.driver.name} · {item.trip.truckPlate}
                </span>
                <Badge variant={item.status === "approved" ? "default" : "secondary"}>{t(STATUS_TEXT[item.status])}</Badge>
              </div>
              <span>{localName(item.category, lang)}</span>
              <RequestLine request={item} currencies={known} />
              {item.status === "approved" && <p className="font-semibold">{t("request.toTransfer", { amount: `${formatAmount(item.amountMinor, exponentOf(known, item.currency))} ${item.currency}` })}</p>}
              <div className="flex flex-wrap gap-2">
                {item.status === "pending" && (
                  <Button type="button" size="sm" disabled={busy === item.id} onClick={() => void run(item.id, () => decidePaymentRequest(item.id, "approve"), "request.approvedDone")}>
                    {t("request.approve")}
                  </Button>
                )}
                {item.status === "approved" && paying?.id !== item.id && (
                  <Button type="button" size="sm" disabled={busy === item.id} onClick={() => setPaying({ id: item.id, amount: formatAmount(item.amountMinor, exponentOf(known, item.currency)).replace(/\s/g, ""), currency: item.currency })}>
                    {t("request.pay")}
                  </Button>
                )}
                {paying?.id !== item.id && (
                  <Button type="button" size="sm" variant="outline" disabled={busy === item.id} onClick={() => void run(item.id, () => decidePaymentRequest(item.id, "reject"), "request.rejectedDone")}>
                    {t("request.reject")}
                  </Button>
                )}
              </div>
              {paying?.id === item.id && (
                <form className="grid gap-2" onSubmit={(event) => pay(event, item)} noValidate>
                  <span className="text-sm text-muted-foreground">{t("request.payHint")}</span>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                    <Input name="paidAmount" type="text" inputMode="decimal" autoComplete="off" value={paying.amount} onChange={(event) => setPaying({ ...paying, amount: event.target.value })} />
                    <Select name="paidCurrency" aria-label={t("cash.field.currency")} value={paying.currency} onChange={(currency) => setPaying({ ...paying, currency })} options={known.filter((c) => c.isActive).map((c) => ({ value: c.code, label: c.code }))} />
                  </div>
                  <div className="flex gap-2">
                    <Button type="submit" size="sm" disabled={busy === item.id}>
                      {t("request.payConfirm")}
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setPaying(null)}>
                      {t("common.close")}
                    </Button>
                  </div>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
