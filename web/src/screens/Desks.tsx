import { useState, type FormEvent } from "react";
import { addDesk, changeDesk, errorTextKey, fetchCurrencies, fetchDesks, fetchMembers, sendDeskTransfer, type Currency, type DeskRef } from "@/api";
import { newId, parseAmount } from "@/cash";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { money, Transfers } from "./OfficeDesk";
import { FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * The desks, for the owner and the admin (docs/spec.md, section 17): what the owner's own desk holds, what each desk
 * of the office holds, the transfers that wait, and money handed to a desk. The admin opens a desk for an office
 * member and switches one off.
 */
export function Desks() {
  const t = useT();
  const { me, lost, refused } = useSession();
  const admin = me.role === "admin";
  const desks = useFresh(fetchDesks);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<null | { kind: "send"; desk: DeskRef } | { kind: "add" }>(null);
  const known = Array.isArray(currencies) ? currencies : [];
  const value = isLoaded(desks.value) ? desks.value : null;
  const line = (balances: ReadonlyArray<{ currency: string; amountMinor: string }>) => (balances.length === 0 ? "0" : balances.map((balance) => money(known, balance.amountMinor, balance.currency)).join(" · "));

  function done(message: TextKey) {
    setOpen(null);
    toast(t(message));
    desks.refresh();
  }
  async function toggle(id: number, isActive: boolean) {
    try {
      await changeDesk(id, { isActive });
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      desks.refresh();
    }
  }

  return (
    <div className="grid gap-3.5">
      <LoadState value={desks.value} onRetry={desks.reload} />
      {value !== null && (
        <>
          <div className="glass-card grid gap-1 rounded-[22px] px-4 py-3" data-desk="main">
            <span className="font-semibold">{t("desks.main")}</span>
            <span className="tabular-nums [overflow-wrap:anywhere]">{line(value.main)}</span>
          </div>
          {value.desks.length === 0 ? (
            <p className="text-muted-foreground">{t("desks.none")}</p>
          ) : (
            <ul className={listClass}>
              {value.desks.map((desk) => (
                <li key={desk.id} className="grid gap-2 px-4 py-3" data-desk={desk.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">{desk.name}</span>
                    {!desk.isActive && <Badge variant="secondary">{t("desks.off")}</Badge>}
                  </div>
                  <span className="text-sm text-muted-foreground">{t("desks.member", { name: desk.member })}</span>
                  <span className="tabular-nums [overflow-wrap:anywhere]">{line(desk.balances)}</span>
                  <div className="flex flex-wrap gap-2">
                    {desk.isActive && (
                      <Button type="button" size="sm" onClick={() => setOpen({ kind: "send", desk })}>
                        {t("desks.send")}
                      </Button>
                    )}
                    {admin && (
                      <Button type="button" size="sm" variant="outline" onClick={() => void toggle(desk.id, !desk.isActive)}>
                        {t(desk.isActive ? "desks.turnOff" : "desks.turnOn")}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {admin && (
            <Button type="button" variant="outline" onClick={() => setOpen({ kind: "add" })} data-action="add-desk">
              {t("desks.add")}
            </Button>
          )}
          <Transfers transfers={value.transfers} side={null} currencies={known} onChanged={desks.refresh} />
        </>
      )}
      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent>
          {open?.kind === "send" && <SendForm desk={open.desk} currencies={known} onDone={() => done("desk.sent")} />}
          {open?.kind === "add" && <AddForm onDone={() => done("desk.saved")} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SendForm({ desk, currencies, onDone }: { desk: DeskRef; currencies: readonly Currency[]; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [id] = useState(newId);
  const active = currencies.filter((item) => item.isActive);
  const [currency, setCurrency] = useState(active[0]?.code ?? "");
  const [amount, setAmount] = useState("");
  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const amountMinor = parseAmount(amount, exponentOf(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      return sendDeskTransfer({ id, toDeskId: desk.id, currency, amountMinor }).then(onDone);
    });
  return (
    <FormFrame title={t("desks.send")} lead={t("desks.send.lead", { name: desk.name })} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <Label>
        {t("request.field.amount")}
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={32} value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Label>
      <Select name="currency" aria-label={t("cash.field.currency")} value={currency} onChange={setCurrency} options={active.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }))} />
    </FormFrame>
  );
}

function AddForm({ onDone }: { onDone: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [members] = useLoaded(fetchMembers);
  const [name, setName] = useState("");
  const [userId, setUserId] = useState("");
  const office = (Array.isArray(members) ? members : []).filter((member) => member.role === "office" && member.isActive);
  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (name.trim() === "") return "reference.badName";
      if (userId === "") return "desk.bad.choice";
      return addDesk({ name: name.trim(), userId: Number(userId) }).then(onDone);
    });
  return (
    <FormFrame title={t("desks.add")} lead={t("desks.add.lead")} submitLabel={t("common.save")} state={state} onSubmit={submit}>
      <Label>
        {t("desks.field.name")}
        <Input name="name" autoComplete="off" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <Select name="userId" aria-label={t("desks.field.member")} placeholder={t("desks.field.member")} value={userId} onChange={setUserId} disabled={!Array.isArray(members)} options={office.map((member) => ({ value: String(member.userId), label: member.name }))} />
      {Array.isArray(members) && office.length === 0 && <p className="text-sm text-muted-foreground">{t("desks.noOffice")}</p>}
    </FormFrame>
  );
}
