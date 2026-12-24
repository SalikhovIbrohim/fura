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
  type Driver,
  type OpeningCash,
  type OpeningOverview,
} from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { amountToInput, dayAfter, formatAmount, newId, parseAmount } from "@/cash";
import { shortMoney, wholeDollars } from "@/driver";
import type { Lang, TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { IN_USE_TEXT, dayIsFixed, defaultDay, formProblem, type OpeningEntry, type OpeningKind } from "@/opening";
import { addUp } from "@/overview";
import { dayText, momentText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { exponentOf, isLoaded, useFresh } from "./Cash";
import { AdminHead, Quiet } from "./admin/parts";
import { AmountField, FormPage, NumberField, useAsk, Window } from "./driver/parts";
import { column, FewRows, Hero, Row, Rows, SectionTitle } from "./owner/parts";
import { Field, LoadState, useLoaded } from "./reference/parts";


const GROUP_TEXT = {
  cash: { title: "launch.cash", form: "launch.cash.form", edit: "launch.cash.edit" },
  wallet: { title: "adm.start.wallets", form: "launch.wallets.form", edit: "launch.wallets.edit" },
  debt: { title: "adm.start.debts", form: "launch.debts.form", edit: "launch.debts.edit" },
} as const satisfies Record<OpeningKind, Record<string, TextKey>>;

/** The window that is open: the form of a new balance, the menu of one that stands, or the form of its correction. */
type Open = null | { step: "new"; kind: OpeningKind; preset: Place["preset"] } | { step: "party"; place: Place } | ({ step: "menu" | "edit" } & OpeningEntry);

/** Whose balance it is, for the title of its line: the currency of the desk by its name, the driver of a wallet, the client of a debt. */
function titleOf(item: OpeningEntry, currencies: readonly Currency[], lang: Lang): string {
  if (item.kind === "wallet") return item.entry.driver.name;
  if (item.kind === "debt") return item.entry.client.name;
  const currency = currencies.find((known) => known.code === item.entry.currency);
  return currency ? localName(currency, lang) : item.entry.currency;
}

/** One line of the page: a balance there may be, and those that were entered for it (a driver may hold several currencies). */
type Place = { key: string; kind: OpeningKind; title: string; preset: { partyId?: string; currency?: string }; entries: OpeningEntry[] };

/**
 * The balances the books begin with, the admin's: the desk by currency, what every driver holds, what every client
 * owes. A line for each, whether or not anything was entered; a press enters it, or shows what was, to be corrected or
 * cancelled until the first operation with it. A driver, a client and a currency are never typed.
 */
export function Launch() {
  const t = useT();
  const lang = useLang();
  const fresh = useFresh(fetchOpening);
  const [currencies] = useLoaded(fetchCurrencies);
  const [drivers] = useLoaded(driversApi.fetch);
  const [clients] = useLoaded(clientsApi.fetch);
  const [open, setOpen] = useState<Open>(null);
  const overview = isLoaded(fresh.value) ? fresh.value : null;
  const known = Array.isArray(currencies) ? currencies : [];
  const ready = overview !== null && Array.isArray(currencies) && Array.isArray(drivers) && Array.isArray(clients);

  const done = (said: string) => {
    setOpen(null);
    toast(said);
    fresh.refresh();
  };

  const places = (kind: OpeningKind): Place[] => {
    if (!ready) return [];
    if (kind === "cash")
      return known
        .map((currency): Place => ({ key: currency.code, kind, title: localName(currency, lang), preset: { currency: currency.code }, entries: overview.cash.filter((entry) => entry.currency === currency.code).map((entry) => ({ kind: "cash", entry })) }))
        .filter((place) => place.entries.length > 0 || known.find((currency) => currency.code === place.key)?.isActive);
    const parties = kind === "wallet" ? drivers : clients;
    const entriesOf = (id: number): OpeningEntry[] =>
      kind === "wallet" ? overview.wallets.filter((entry) => entry.driver.id === id).map((entry) => ({ kind: "wallet", entry })) : overview.debts.filter((entry) => entry.client.id === id).map((entry) => ({ kind: "debt", entry }));
    return parties
      .map((party): Place & { on: boolean } => ({ key: String(party.id), kind, title: party.name, preset: { partyId: String(party.id) }, entries: entriesOf(party.id), on: party.isActive }))
      .filter((place) => place.on || place.entries.length > 0)
      .sort((a, b) => Number(b.entries.length > 0) - Number(a.entries.length > 0));
  };

  const press = (place: Place) => {
    if (place.entries.length === 0) setOpen({ step: "new", kind: place.kind, preset: place.preset });
    else if (place.kind === "cash" && place.entries.length === 1) setOpen({ step: "menu", ...place.entries[0]! });
    else setOpen({ step: "party", place });
  };
  const textOf = (item: OpeningEntry) => shortMoney(item.entry.amountMinor, exponentOf(known, item.entry.currency), item.entry.currency, lang);
  const sumOf = (place: Place) => (place.entries.length === 0 ? <Quiet>{t("adm.none")}</Quiet> : place.entries.length === 1 ? textOf(place.entries[0]!) : wholeDollars(addUp(place.entries.map((item) => item.entry.usdMinor))));

  return (
    <div className={column}>
      <AdminHead />
      <LoadState value={fresh.value} onRetry={fresh.reload} />
      {ready && (
        <>
          <div data-launch-day={overview.launchDate ?? ""}>
            <Hero label={t("adm.start")} value={overview.launchDate === null ? t("adm.start.none") : dayText(overview.launchDate)} />
          </div>
          {(["cash", "wallet", "debt"] as const).map((kind) => {
            const rows = places(kind);
            if (rows.length === 0) return null;
            const total = overview.totals[kind === "cash" ? "cash" : kind === "wallet" ? "wallets" : "debts"];
            return (
              <div key={kind} className="grid grid-cols-[minmax(0,1fr)] gap-3" data-group={kind}>
                <SectionTitle end={total.usdMinor !== "0" && <span className="text-[14px] text-muted-foreground tabular-nums">{wholeDollars(total.usdMinor)}</span>}>{t(GROUP_TEXT[kind].title)}</SectionTitle>
                <FewRows label={t(GROUP_TEXT[kind].title)} count={5} rows={rows.map((place) => <Row key={place.key} data-place={place.key} title={place.title} end={sumOf(place)} onClick={() => press(place)} />)} />
              </div>
            );
          })}
        </>
      )}

      <Window page open={open?.step === "new" || open?.step === "edit"} onClose={() => setOpen(null)}>
        {open?.step === "new" && ready && <OpeningForm kind={open.kind} preset={open.preset} overview={overview} currencies={known} onDone={() => done(t("launch.saved"))} onClose={() => setOpen(null)} />}
        {open?.step === "edit" && ready && <OpeningForm kind={open.kind} preset={{}} editing={open} overview={overview} currencies={known} onDone={() => done(t("launch.changed"))} onClose={() => setOpen(null)} />}
      </Window>
      <Window open={open?.step === "party" || open?.step === "menu"} onClose={() => setOpen(null)}>
        {open?.step === "party" && (
          <div className="grid gap-4">
            <DialogTitle>{open.place.title}</DialogTitle>
            <DialogDescription className="sr-only">{t(GROUP_TEXT[open.place.kind].title)}</DialogDescription>
            <Rows>
              {open.place.entries.map((item) => (
                <Row key={item.entry.documentId} data-entry={item.entry.documentId} title={item.kind === "debt" ? dayText(item.entry.loadDate) : dayText(item.entry.docDate)} end={textOf(item)} onClick={() => setOpen({ step: "menu", ...item })} />
              ))}
            </Rows>
            <Button type="button" variant="outline" size="lg" data-action="another" onClick={() => setOpen({ step: "new", kind: open.place.kind, preset: open.place.preset })}>
              {t(open.place.kind === "debt" ? "adm.start.anotherDebt" : "adm.start.anotherCurrency")}
            </Button>
          </div>
        )}
        {open?.step === "menu" && (
          <EntryMenu item={open} name={titleOf(open, known, lang)} exponent={exponentOf(known, open.entry.currency)} canEdit={ready} onEdit={() => setOpen({ ...open, step: "edit" })} onCancelled={() => done(t("launch.cancelled"))} onStale={fresh.refresh} />
        )}
      </Window>
    </div>
  );
}

const money = (minor: string, exponent: number, currency: string): string => `${formatAmount(minor, exponent)}\u{A0}${currency}`;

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

type FormProps = { kind: OpeningKind; preset: Place["preset"]; editing?: OpeningEntry; overview: OpeningOverview; currencies: readonly Currency[]; onDone: () => void; onClose: () => void };

/**
 * The form of an opening balance, new or corrected: its day, the driver of a wallet or the client of a debt (picked
 * from the list), the day a debt arose, the currency and the amount. The day of a balance of a closed period stays
 * as it is, and so does the client of a debt.
 */
function OpeningForm({ kind, preset, editing, overview, currencies, onDone, onClose }: FormProps) {
  const t = useT();
  const lang = useLang();
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const stored: OpeningCash | undefined = editing?.entry;
  const fixedDay = stored !== undefined && dayIsFixed(stored, overview);
  const debt = editing?.kind === "debt" ? editing.entry : undefined;
  const wallet = editing?.kind === "wallet" ? editing.entry : undefined;

  const [docDate, setDocDate] = useState(stored?.docDate ?? defaultDay(overview));
  const [loadDate, setLoadDate] = useState(debt?.loadDate ?? "");
  const [partyId, setPartyId] = useState(wallet ? String(wallet.driver.id) : debt ? String(debt.client.id) : (preset.partyId ?? ""));
  const [currency, setCurrency] = useState(stored?.currency ?? preset.currency ?? currencies.find((item) => item.isActive)?.code ?? "");
  const [amount, setAmount] = useState(stored ? amountToInput(stored.amountMinor, exponentOf(currencies, stored.currency)) : "");

  // Whose balance it is was said by the line that was pressed; only the driver of a balance that stands may be another.
  const [drivers] = useLoaded(kind === "wallet" && wallet ? driversApi.fetch : nobody);
  const partyOptions = (Array.isArray(drivers) ? drivers : []).filter((party) => party.isActive || String(party.id) === partyId).map((party) => ({ value: String(party.id), label: party.name }));

  const form = useAsk([docDate, loadDate, partyId, currency, amount].join("|"), {});
  const submit = (event: FormEvent) =>
    form.submit(event, (): TextKey | Promise<void> => {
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
  const title = t(editing ? text.edit : text.form);
  return (
    <FormPage plain title={title} submitLabel={t(editing ? "common.save" : "cash.form.submit")} ask={form} onSubmit={submit} onClose={onClose}>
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

      {wallet && (
        <Field label={t("launch.field.driver")}>
          <Select name="driverId" aria-label={t("launch.field.driver")} value={partyId} onChange={setPartyId} options={partyOptions} disabled={partyOptions.length === 0} />
        </Field>
      )}
      {kind === "debt" && (
        <Label>
          {t("launch.field.loadDate")}
          <Input type="date" name="loadDate" value={loadDate === "" ? docDate : loadDate} max={docDate} onChange={(event) => setLoadDate(event.target.value)} />
        </Label>
      )}
      {kind === "cash" && !editing ? (
        <NumberField plain name="amount" label={t("cash.field.amountIn", { currency })} value={amount} onChange={setAmount} />
      ) : (
        <AmountField plain name="amount" label={t("cash.field.amount")} currency={currency} currencies={currencies.filter((item) => item.isActive || item.code === stored?.currency).map((item) => item.code)} onCurrency={setCurrency} value={amount} onChange={setAmount} />
      )}
    </FormPage>
  );
}


/** For a form that picks from no list: an answer at once. */
const nobody = (): Promise<Driver[]> => Promise.resolve([]);
