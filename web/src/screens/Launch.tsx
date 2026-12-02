import { useState, type FormEvent, type ReactNode } from "react";
import {
  addCashMoney,
  addOpeningDebt,
  addOpeningWallet,
  cancelOpeningCash,
  cancelOpeningDebt,
  cancelOpeningWallet,
  changeOpeningCash,
  changeOpeningDebt,
  changeOpeningWallet,
  clientsApi,
  driversApi,
  errorTextKey,
  fetchCurrencies,
  fetchOpening,
  type Currency,
  type OpeningCash,
  type OpeningOverview,
  type OpeningTotal,
} from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { amountToInput, dayAfter, formatAmount, newId, parseAmount } from "@/cash";
import type { Lang, TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { IN_USE_TEXT, dayIsFixed, defaultDay, entryCount, formProblem, leftOf, type OpeningEntry, type OpeningKind } from "@/opening";
import { dayText, momentText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { Field, FormFrame, LoadState, listClass, useLoaded, useSubmit } from "./reference/parts";

const sectionTitle = "mx-1 mt-2 -mb-1 text-[12px] font-semibold tracking-[.06em] text-muted-foreground uppercase";
const card = "glass-card grid grid-cols-[minmax(0,1fr)] gap-3 rounded-[26px] px-4 py-4";
const small = "text-[14px] text-muted-foreground [overflow-wrap:anywhere]";

const GROUP_TEXT = {
  cash: { title: "launch.cash", add: "launch.cash.add", empty: "launch.cash.empty", form: "launch.cash.form", edit: "launch.cash.edit", lead: "launch.cash.lead" },
  wallet: { title: "launch.wallets", add: "launch.wallets.add", empty: "launch.wallets.empty", form: "launch.wallets.form", edit: "launch.wallets.edit", lead: "launch.wallets.lead" },
  debt: { title: "launch.debts", add: "launch.debts.add", empty: "launch.debts.empty", form: "launch.debts.form", edit: "launch.debts.edit", lead: "launch.debts.lead" },
} as const satisfies Record<OpeningKind, Record<string, TextKey>>;

/** The window that is open: the form of a new balance, the menu of one that stands, or the form of its correction. */
type Open = null | { step: "new"; kind: OpeningKind } | ({ step: "menu" | "edit" } & OpeningEntry);

/** Whose balance it is, for the title of its line: the currency of the desk by its name, the driver of a wallet, the client of a debt. */
function titleOf(item: OpeningEntry, currencies: readonly Currency[], lang: Lang): string {
  if (item.kind === "wallet") return item.entry.driver.name;
  if (item.kind === "debt") return item.entry.client.name;
  const currency = currencies.find((known) => known.code === item.entry.currency);
  return currency ? localName(currency, lang) : item.entry.currency;
}

/**
 * The launch day, the admin's: the balances the company starts its books with. The cash desk by currency, the wallet
 * of every driver by currency and what every client owes, each with the day it is of; the totals of what was entered;
 * and the correction or the cancellation of a balance until the first operation with it. Nothing here is typed but a
 * date and an amount: a driver, a client and a currency are picked from the lists the admin keeps.
 */
export function Launch() {
  const t = useT();
  const lang = useLang();
  const fresh = useFresh(fetchOpening);
  const [currencies] = useLoaded(fetchCurrencies);
  const [open, setOpen] = useState<Open>(null);
  const overview = isLoaded(fresh.value) ? fresh.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = overview !== null && Array.isArray(currencies);

  const done = (said: string) => {
    setOpen(null);
    toast(said);
    fresh.refresh();
  };

  const groups: Array<{ kind: OpeningKind; total: OpeningTotal; entries: OpeningEntry[] }> =
    overview === null
      ? []
      : [
          { kind: "cash", total: overview.totals.cash, entries: overview.cash.map((entry) => ({ kind: "cash", entry })) },
          { kind: "wallet", total: overview.totals.wallets, entries: overview.wallets.map((entry) => ({ kind: "wallet", entry })) },
          { kind: "debt", total: overview.totals.debts, entries: overview.debts.map((entry) => ({ kind: "debt", entry })) },
        ];

  return (
    <section className="mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3.5" aria-label={t("section.launch")}>
      <p className="text-muted-foreground">{t("launch.lead")}</p>
      <p className={small}>{t("launch.prepaymentHint")}</p>
      <LoadState value={fresh.value} onRetry={fresh.reload} />
      {overview !== null && (
        <>
          <div className={card} role="group" aria-label={t("launch.totals")} data-totals>
            <h3 className="text-[17px]">{t("launch.totals")}</h3>
            <p className={small} data-launch-day={overview.launchDate ?? ""}>
              {overview.launchDate === null ? t("launch.day.none") : t("launch.day", { day: dayText(overview.launchDate) })}
            </p>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[15px]">
              {groups.map((group) => (
                <div key={group.kind} className="contents" data-total={group.kind}>
                  <dt className="text-muted-foreground">{t(GROUP_TEXT[group.kind].title)}</dt>
                  <dd className="text-right whitespace-nowrap tabular-nums">{t("cash.usd", { amount: formatAmount(group.total.usdMinor, 2) })}</dd>
                </div>
              ))}
              <dt className="font-semibold">{t("launch.totals.all")}</dt>
              <dd className="text-right font-bold whitespace-nowrap tabular-nums" data-total="all">
                {t("cash.usd", { amount: formatAmount(overview.totals.usdMinor, 2) })}
              </dd>
            </dl>
            <p className="text-[13px] text-muted-foreground">{entryCount(overview) === 0 ? t("launch.totals.empty") : t("launch.totals.hint")}</p>
          </div>

          {groups.map((group) => (
            <div key={group.kind} className="grid grid-cols-[minmax(0,1fr)] gap-3.5" data-group={group.kind}>
              <h3 className={sectionTitle}>{t(GROUP_TEXT[group.kind].title)}</h3>
              {group.total.currencies.length > 0 && (
                <p className={small} data-currencies>
                  {group.total.currencies.map((total) => `${formatAmount(total.amountMinor, exponentOf(known, total.currency))}\u{A0}${total.currency}`).join(" · ")}
                </p>
              )}
              {group.entries.length === 0 ? (
                <p className={small}>{t(GROUP_TEXT[group.kind].empty)}</p>
              ) : (
                <ul className={listClass}>
                  {group.entries.map((item) => (
                    <EntryRow
                      key={item.kind === "debt" ? item.entry.id : item.entry.documentId}
                      item={item}
                      title={titleOf(item, known, lang)}
                      exponent={exponentOf(known, item.entry.currency)}
                      onMenu={() => setOpen({ step: "menu", ...item })}
                    />
                  ))}
                </ul>
              )}
              <Button type="button" variant="outline" disabled={!ready} data-add={group.kind} onClick={() => setOpen({ step: "new", kind: group.kind })}>
                <Icon name="plus" size={18} />
                {t(GROUP_TEXT[group.kind].add)}
              </Button>
            </div>
          ))}
        </>
      )}

      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent>
          {open?.step === "new" && overview !== null && ready && <OpeningForm kind={open.kind} overview={overview} currencies={known} onDone={() => done(t("launch.saved"))} />}
          {open?.step === "edit" && overview !== null && ready && <OpeningForm kind={open.kind} editing={open} overview={overview} currencies={known} onDone={() => done(t("launch.changed"))} />}
          {open?.step === "menu" && (
            <EntryMenu
              item={open}
              name={titleOf(open, known, lang)}
              exponent={exponentOf(known, open.entry.currency)}
              canEdit={ready}
              onEdit={() => setOpen({ ...open, step: "edit" })}
              onCancelled={() => done(t("launch.cancelled"))}
              onStale={fresh.refresh}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

const money = (minor: string, exponent: number, currency: string): string => `${formatAmount(minor, exponent)}\u{A0}${currency}`;

/** A line of a list: whose balance, how much in its currency and in dollars, its day; for a debt, since when and what is paid. */
function EntryRow({ item, title, exponent, onMenu }: { item: OpeningEntry; title: string; exponent: number; onMenu: () => void }) {
  const t = useT();
  const { entry } = item;
  return (
    <li className="flex items-center gap-2 py-3 pr-2 pl-4" data-entry={entry.documentId} data-in-use={entry.inUse || undefined}>
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="min-w-0 font-semibold [overflow-wrap:break-word]">{title}</span>
          <span className="ml-auto text-right font-semibold tabular-nums [overflow-wrap:anywhere]">{money(entry.amountMinor, exponent, entry.currency)}</span>
        </span>
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-[13px] text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">{item.kind === "debt" ? t("launch.debt.since", { day: dayText(item.entry.loadDate) }) : dayText(entry.docDate)}</span>
          {entry.currency !== "USD" && <span className="ml-auto whitespace-nowrap tabular-nums">{t("cash.usd", { amount: formatAmount(entry.usdMinor, 2) })}</span>}
        </span>
        {item.kind === "debt" && item.entry.paidMinor !== "0" && (
          <span className="text-[13px] text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {t("launch.debt.paid", { paid: money(item.entry.paidMinor, exponent, entry.currency), left: money(leftOf(item.entry), exponent, entry.currency) })}
          </span>
        )}
        {entry.inUse && (
          <span>
            <Badge variant="secondary">{t("launch.badge.inUse")}</Badge>
          </span>
        )}
      </span>
      <Button type="button" variant="ghost" size="icon" className="flex-none" aria-label={t("cash.actionsOf", { name: title })} onClick={onMenu}>
        <Icon name="more" size={20} stroke={2.8} />
      </Button>
    </li>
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

type MenuProps = { item: OpeningEntry; name: string; exponent: number; canEdit: boolean; onEdit: () => void; onCancelled: () => void; onStale: () => void };

/**
 * The menu of a balance: what it says, and what can be done with it. It is corrected or cancelled (after a second
 * step that asks) until the first operation with it; after that the menu says why not, and what to do instead.
 */
function EntryMenu({ item, name, exponent, canEdit, onEdit, onCancelled, onStale }: MenuProps) {
  const t = useT();
  const { lost, refused } = useSession();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  const { entry } = item;
  const title = `${t(GROUP_TEXT[item.kind].title)} · ${name}`;
  // The server has said the balance is not to be touched any more: the menu behind this window is out of date.
  const gone = error === "error.already_hidden" || error === "error.opening_in_use";

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (item.kind === "cash") await cancelOpeningCash(item.entry.documentId);
      else if (item.kind === "wallet") await cancelOpeningWallet(item.entry.documentId);
      else await cancelOpeningDebt(item.entry.id);
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      onStale();
    } finally {
      setBusy(false);
    }
  }

  if (confirming) {
    return (
      <div className="grid gap-4" data-confirm="cancel">
        <DialogTitle>{t("launch.confirm.title")}</DialogTitle>
        <DialogDescription>{t("launch.confirm.text")}</DialogDescription>
        <p className="glass-card grid gap-0.5 rounded-[18px] px-4 py-3">
          <span className="font-semibold [overflow-wrap:anywhere]">{title}</span>
          <span className="text-muted-foreground tabular-nums">
            {dayText(entry.docDate)} · {money(entry.amountMinor, exponent, entry.currency)}
          </span>
        </p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" disabled={busy || gone} onClick={() => void cancel()}>
          {busy ? t("cash.cancelling") : t("cash.confirm.yes")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirming(false)}>
          {t("cash.confirm.no")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-4" data-menu={entry.documentId}>
      <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[15px]">
        <Fact name={t("launch.field.day")}>{dayText(entry.docDate)}</Fact>
        {item.kind === "debt" && <Fact name={t("launch.field.loadDate")}>{dayText(item.entry.loadDate)}</Fact>}
        <Fact name={t("cash.detail.amount")}>{money(entry.amountMinor, exponent, entry.currency)}</Fact>
        {entry.currency !== "USD" && <Fact name={t("cash.detail.usd")}>{t("cash.usd", { amount: formatAmount(entry.usdMinor, 2) })}</Fact>}
        {item.kind === "debt" && item.entry.paidMinor !== "0" && <Fact name={t("launch.field.paid")}>{money(item.entry.paidMinor, exponent, entry.currency)}</Fact>}
        <Fact name={t("cash.detail.by")}>
          {entry.createdBy ?? t("cash.system")}, {momentText(entry.createdAt)}
        </Fact>
      </dl>
      {entry.inUse ? (
        <p className={alertVariants({ variant: "warning" })} role="status" data-in-use>
          {t(IN_USE_TEXT[item.kind])}
        </p>
      ) : (
        <div className="grid gap-2">
          <Button type="button" variant="outline" className="justify-start" disabled={!canEdit} onClick={onEdit}>
            <Icon name="edit" size={18} />
            {t("launch.menu.edit")}
          </Button>
          <Button type="button" variant="outline" className="justify-start text-destructive" onClick={() => setConfirming(true)}>
            <Icon name="x" size={18} />
            {t("launch.menu.cancel")}
          </Button>
        </div>
      )}
    </div>
  );
}

type FormProps = { kind: OpeningKind; editing?: OpeningEntry; overview: OpeningOverview; currencies: readonly Currency[]; onDone: () => void };

/**
 * The form of an opening balance, new or corrected: its day, the driver of a wallet or the client of a debt (picked
 * from the list), the day a debt arose, the currency and the amount. The day of a balance of a closed period stays
 * as it is, and so does the client of a debt.
 */
function OpeningForm({ kind, editing, overview, currencies, onDone }: FormProps) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const stored: OpeningCash | undefined = editing?.entry;
  const fixedDay = stored !== undefined && dayIsFixed(stored, overview);
  const debt = editing?.kind === "debt" ? editing.entry : undefined;
  const wallet = editing?.kind === "wallet" ? editing.entry : undefined;

  const [docDate, setDocDate] = useState(stored?.docDate ?? defaultDay(overview));
  const [loadDate, setLoadDate] = useState(debt?.loadDate ?? "");
  const [partyId, setPartyId] = useState(wallet ? String(wallet.driver.id) : debt ? String(debt.client.id) : "");
  const [currency, setCurrency] = useState(stored?.currency ?? currencies.find((item) => item.isActive)?.code ?? "");
  const [amount, setAmount] = useState(stored ? amountToInput(stored.amountMinor, exponentOf(currencies, stored.currency)) : "");

  // The list the balance is picked from: the drivers for a wallet, the clients for a new debt. The desk needs neither.
  const fetchDrivers: () => Promise<Pickable[]> = kind === "wallet" ? driversApi.fetch : nobody;
  const fetchClients: () => Promise<Pickable[]> = kind === "debt" && !debt ? clientsApi.fetch : nobody;
  const [drivers] = useLoaded(fetchDrivers);
  const [clients] = useLoaded(fetchClients);
  const parties = kind === "wallet" ? drivers : clients;
  const partyOptions = (Array.isArray(parties) ? parties : [])
    // A driver who is switched off stays in the list of the balance he already has.
    .filter((party) => party.isActive || String(party.id) === partyId)
    .map((party) => ({ value: String(party.id), label: party.name }));
  const currencyOptions = currencies.filter((item) => item.isActive || item.code === stored?.currency).map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` }));

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const picked = currencies.find((item) => item.code === currency);
      const amountMinor = picked ? parseAmount(amount, picked.minorExponent) : null;
      // A debt whose day was not said arose on the launch day.
      const since = loadDate === "" ? docDate : loadDate;
      const problem = formProblem({ kind, docDate, loadDate: since, partyId, currency: picked ? currency : "", amountMinor }, overview, fixedDay);
      if (problem !== null) return problem;
      const moneyOf = { docDate, currency, amountMinor: amountMinor! };
      let sent: Promise<unknown>;
      if (kind === "cash") sent = stored ? changeOpeningCash(stored.documentId, { ...moneyOf, documentId: ids.documentId }) : addCashMoney("opening_balance", { ...moneyOf, id: ids.id });
      else if (kind === "wallet") sent = wallet ? changeOpeningWallet(wallet.documentId, { ...moneyOf, documentId: ids.documentId, driverId: Number(partyId) }) : addOpeningWallet({ ...moneyOf, id: ids.id, driverId: Number(partyId) });
      else sent = debt ? changeOpeningDebt(debt.id, { ...moneyOf, documentId: ids.documentId, loadDate: since }) : addOpeningDebt({ ...moneyOf, id: ids.id, documentId: ids.documentId, clientId: Number(partyId), loadDate: since });
      return sent.then(onDone);
    });

  const text = GROUP_TEXT[kind];
  return (
    <FormFrame title={t(editing ? text.edit : text.form)} lead={t(text.lead)} submitLabel={t(editing ? "common.save" : "cash.form.submit")} state={state} onSubmit={submit}>
      <Label>
        {t("launch.field.day")}
        <Input
          type="date"
          name="docDate"
          required
          value={docDate}
          max={overview.today}
          min={overview.closedThrough === null || fixedDay ? undefined : dayAfter(overview.closedThrough)}
          disabled={fixedDay}
          onChange={(event) => setDocDate(event.target.value)}
        />
        {fixedDay && <span className="text-sm font-normal text-muted-foreground">{t("launch.closedHint")}</span>}
      </Label>

      {kind === "wallet" && (
        <Field label={t("launch.field.driver")}>
          <Select name="driverId" aria-label={t("launch.field.driver")} value={partyId} onChange={setPartyId} options={partyOptions} disabled={!Array.isArray(drivers)} />
          {Array.isArray(drivers) && partyOptions.length === 0 && <p className="text-sm font-normal text-muted-foreground">{t("launch.noDrivers")}</p>}
        </Field>
      )}
      {kind === "debt" &&
        (debt ? (
          <Field label={t("launch.field.client")}>
            <p className="text-base font-normal [overflow-wrap:anywhere]" data-client={debt.client.id}>
              {debt.client.name}
            </p>
          </Field>
        ) : (
          <Field label={t("launch.field.client")}>
            <Select name="clientId" aria-label={t("launch.field.client")} value={partyId} onChange={setPartyId} options={partyOptions} disabled={!Array.isArray(clients)} />
            {Array.isArray(clients) && partyOptions.length === 0 && <p className="text-sm font-normal text-muted-foreground">{t("launch.noClients")}</p>}
          </Field>
        ))}
      {kind === "debt" && (
        <Label>
          {t("launch.field.loadDate")}
          <Input type="date" name="loadDate" value={loadDate === "" ? docDate : loadDate} max={docDate} onChange={(event) => setLoadDate(event.target.value)} />
          <span className="text-sm font-normal text-muted-foreground">{t("launch.field.loadDate.hint")}</span>
        </Label>
      )}
      {typeof parties === "string" && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(parties)}
        </p>
      )}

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

/** What a driver and a client have in common for the list of a form. */
type Pickable = { id: number; name: string; isActive: boolean };

/** For a form that picks from no list: an answer at once. */
const nobody = (): Promise<Pickable[]> => Promise.resolve([]);
