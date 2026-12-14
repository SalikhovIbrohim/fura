import { useState, type FormEvent } from "react";
import { sellDiesel, trucksApi, type Cash as CashDesk, type Currency } from "@/api";
import { dayAfter, newId, parseAmount } from "@/cash";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { parseLiters } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { localName } from "@/reference";
import { exponentOf } from "./Cash";
import { FormFrame, useLoaded, useSubmit } from "./reference/parts";

/**
 * The sale of diesel (docs/spec.md, section 17): back in Tashkent the owner drains what is left in the tanks and sells
 * it. He says the truck, the litres and what he got; the server puts it on the latest trip of that truck that has
 * left. Never corrected: a wrong sale is cancelled from the list of the desk and recorded anew.
 */
export function DieselForm({ cash, currencies, onDone }: { cash: Pick<CashDesk, "today" | "closedThrough">; currencies: readonly Currency[]; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [trucks] = useLoaded(trucksApi.fetch);
  const [ids] = useState(() => ({ id: newId(), saleId: newId() }));
  const [docDate, setDocDate] = useState(cash.today);
  const [truckId, setTruckId] = useState("");
  const [liters, setLiters] = useState("");
  const [currency, setCurrency] = useState(currencies.find((item) => item.isActive)?.code ?? "");
  const [amount, setAmount] = useState("");
  const active = currencies.filter((item) => item.isActive);

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (truckId === "") return "diesel.badTruck";
      const litersMilli = parseLiters(liters);
      if (litersMilli === null) return "request.badLiters";
      const amountMinor = parseAmount(amount, exponentOf(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      return sellDiesel({ ...ids, docDate, truckId: Number(truckId), litersMilli, currency, amountMinor }).then(onDone);
    });

  return (
    <FormFrame title={t("diesel.title")} lead={t("diesel.lead")} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <Select
        name="truckId"
        aria-label={t("diesel.field.truck")}
        placeholder={t("diesel.field.truck")}
        value={truckId}
        onChange={setTruckId}
        disabled={!Array.isArray(trucks)}
        options={(Array.isArray(trucks) ? trucks : []).filter((truck) => truck.isActive).map((truck) => ({ value: String(truck.id), label: truck.plate }))}
      />
      <Label>
        {t("diesel.field.liters")}
        <Input name="liters" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={12} value={liters} onChange={(event) => setLiters(event.target.value)} />
      </Label>
      <Label>
        {t("diesel.field.amount")}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Label>
      <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={active.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }))} />
      <Label>
        {t("cash.field.date")}
        <Input type="date" name="docDate" required value={docDate} max={cash.today} min={cash.closedThrough === null ? undefined : dayAfter(cash.closedThrough)} onChange={(event) => setDocDate(event.target.value)} />
      </Label>
    </FormFrame>
  );
}
