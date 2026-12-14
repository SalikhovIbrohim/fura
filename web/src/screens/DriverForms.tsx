import { useCallback, useState, type FormEvent, type ReactNode } from "react";
import {
  addMyExchange,
  addMyExpense,
  cancelMyExchange,
  cancelMyExpense,
  changeMyExchange,
  changeMyExpense,
  errorTextKey,
  fetchExpenseOptions,
  isApiError,
  setMyOdometer,
  startMyTrip,
  type ExpenseOptions,
  type MyExchange,
  type MyExpense,
  type MyTrip,
  type OptionCategory,
  type Wallet,
  fetchMyProofs,
} from "@/api";
import { amountToInput, formatAmount, newId, parseAmount } from "@/cash";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { dayChoices, dayName, destinationOf, placeOfRecorded, exchangeChanged, exchangeHint, formatLiters, lastCurrency, leafOf, litersToInput, parseLiters, placeInLists, rateLine, rateTone, rememberCurrency, withKept } from "@/expenses";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { isZero } from "@/payments";
import { dayText } from "@/rates";
import { localName } from "@/reference";
import { useSession } from "@/session";
import { parseOdometer } from "@/trips";
import { money } from "@/wallet";
import { botStateOf } from "@/proofs";
import { HistoryButton, HistoryView } from "./History";
import { BotButton, PhotoButton, ProofBadge, ProofsButton, ProofViewer } from "./Proofs";
import { LoadState, useLoaded, useSubmit } from "./reference/parts";

/**
 * The driver's own forms: an expense from his wallet, an exchange inside it, the odometer at the start of his trip,
 * and the card of an entry he made, where he corrects or cancels it while he may. They are made for a person who is
 * not at home in apps: large print, one action per card, everything picked from lists (a category, a currency, a
 * day), and nothing typed but figures. Where an expense goes is not his to choose: the form says where the server
 * will put it. A cancellation asks first, on the page itself: no window of the browser.
 */

/** The look of a field of these forms: taller than elsewhere, the figures in large print. */
const bigField = "h-[58px] text-[20px]";
const bigList = "h-[58px] text-[19px]";

/**
 * A named part of a form: the words above in large print, the field below. Around a text field (`field`) it is a
 * <label>, so the words name the field; around a list it is not: a list is a button, a press on the words would open
 * it, and the list names itself.
 */
function Part({ label, hint, children, field = false }: { label: string; hint?: string; children: ReactNode; field?: boolean }) {
  const body = (
    <>
      <span aria-hidden={field ? undefined : "true"}>{label}</span>
      {children}
      {hint && <span className="text-[15px] font-normal text-muted-foreground">{hint}</span>}
    </>
  );
  return field ? <label className="grid gap-2 text-[17px] font-semibold">{body}</label> : <div className="grid gap-2 text-[17px] font-semibold">{body}</div>;
}

/** The frame of a form of the driver: the title, the fields, the error of the last try and the one large button. */
function BigForm({ title, lead, submitLabel, state, onSubmit, children }: { title: string; lead: string; submitLabel: string; state: { busy: boolean; error: TextKey | null }; onSubmit: (event: FormEvent) => void; children: ReactNode }) {
  const t = useT();
  return (
    <form className="grid gap-4" onSubmit={onSubmit} noValidate>
      <DialogTitle className="text-[24px]">{title}</DialogTitle>
      <DialogDescription className="text-[16px]">{lead}</DialogDescription>
      {children}
      {state.error && (
        <p className={cn(alertVariants({ variant: "destructive" }), "text-[16px]")} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" className="h-[60px] text-[19px]" disabled={state.busy}>
        {state.busy ? t("common.saving") : submitLabel}
      </Button>
    </form>
  );
}

/** A day of the list as it reads: "Сегодня, 26.11.2026", "Вчера, 25.11.2026", or the date alone. */
function useDayLabel(today: string) {
  const t = useT();
  return (day: string): string => {
    const name = dayName(day, today);
    return name === null ? dayText(day) : `${t(name === "today" ? "expense.day.today" : "expense.day.yesterday")}, ${dayText(day)}`;
  };
}

/** Refusals that mean the entry on the screen is not what the server has any more: what is behind the window is read again. */
const isStale = (error: unknown): boolean => ["changed", "locked", "already_hidden", "not_found"].some((code) => isApiError(error, code));

const todayOptions = () => fetchExpenseOptions();

type ExpenseFormProps = {
  /** The expense being corrected; none for a new one. */
  editing?: MyExpense;
  /** Something was written: what is behind the window is read again. */
  onSaved: () => void;
  onClose: () => void;
  /** The server found the expense changed, locked or gone: what is behind the window is read again. */
  onStale: () => void;
};

/**
 * The form of an expense: the category (and its subcategory, when it has them), the day, the currency and the amount,
 * and only when the category asks for them the litres and the odometer, or the load. What it offers is read from the
 * server when it opens. A new expense that is saved is shown once more, with what to send to the bot when its
 * category asks for a proof.
 */
export function ExpenseForm({ editing, onSaved, onClose, onStale }: ExpenseFormProps) {
  const t = useT();
  const [options, , reload] = useLoaded(todayOptions);
  if (options === null || typeof options === "string") {
    return (
      <div className="grid gap-4">
        <DialogTitle className="text-[24px]">{t(editing ? "expense.edit.title" : "expense.new.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("expense.new.lead")}</DialogDescription>
        <LoadState value={options} onRetry={reload} />
      </div>
    );
  }
  return <ExpenseFields options={options} editing={editing} onSaved={onSaved} onClose={onClose} onStale={onStale} />;
}

function ExpenseFields({ options, editing, onSaved, onClose, onStale }: ExpenseFormProps & { options: ExpenseOptions }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const dayLabel = useDayLabel(options.today);
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const [saved, setSaved] = useState<{ expense: MyExpense; proof: OptionCategory["proof"] } | null>(null);

  // The category the expense has stays in the lists whatever has become of it: the server lets an expense keep it.
  const kept: OptionCategory | null = editing ? { id: editing.category.id, nameRu: editing.category.nameRu, nameUz: editing.category.nameUz, scope: editing.scope, proof: "none", hasFuelFields: editing.hasFuelFields, hasLoadField: editing.hasLoadField } : null;
  const groups = withKept(options.categories, kept);
  const [picked] = useState(() => (editing ? placeInLists(groups, editing.category.id) : null));
  const [categoryId, setCategoryId] = useState(picked?.categoryId ?? "");
  const [subcategoryId, setSubcategoryId] = useState(picked?.subcategoryId ?? "");
  const codes = options.currencies.map((currency) => currency.code);
  const [currency, setCurrency] = useState(editing?.currency ?? lastCurrency(codes));
  const exponentOf = (code: string): number => options.currencies.find((item) => item.code === code)?.minorExponent ?? 2;
  const [amount, setAmount] = useState(editing ? amountToInput(editing.amountMinor, exponentOf(editing.currency)) : "");
  const [liters, setLiters] = useState(editing?.fuel ? litersToInput(editing.fuel.litersMilli) : "");
  const [odometer, setOdometer] = useState(editing?.fuel ? String(editing.fuel.odometerKm) : "");
  const [loadId, setLoadId] = useState(editing?.loadId ?? "");
  const [day, setDay] = useState(editing?.docDate ?? options.today);

  const group = groups.find((item) => String(item.id) === categoryId);
  const leaf = leafOf(groups, categoryId, subcategoryId);
  // An expense that keeps its category keeps its place; any other choice goes where the server said it would.
  const keepsPlace = editing !== undefined && leaf !== null && leaf.id === editing.category.id;
  const scope = keepsPlace ? editing.scope : (leaf?.scope ?? null);
  const placeTrip = keepsPlace ? (editing.truckPlate === null ? null : { number: editing.trip?.number ?? 0, truckPlate: editing.truckPlate }) : options.trip;
  const wantsLoad = leaf !== null && scope === "trip" && leaf.hasLoadField;
  const loadOptions = (options.trip?.loads ?? []).map((load) => ({ value: load.id, label: `${localName(load.fromCity, lang)} → ${localName(load.toCity, lang)} · ${load.client}` }));
  const currencyOptions = [
    ...options.currencies.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` })),
    // The currency the expense has stays in the list, though it may have been switched off since.
    ...(editing && !codes.includes(editing.currency) ? [{ value: editing.currency, label: editing.currency }] : []),
  ];
  const destination = scope === null ? null : destinationOf(scope, placeTrip);

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (!group) return "expense.badCategory";
      if (leaf === null) return "expense.badSubcategory";
      if (currency === "") return "cash.badCurrency";
      const amountMinor = parseAmount(amount, exponentOf(currency));
      if (amountMinor === null) return "cash.badAmount";
      let fuel: { litersMilli: string; odometerKm: number } | Record<string, never> = {};
      if (leaf.hasFuelFields) {
        const litersMilli = parseLiters(liters);
        if (litersMilli === null) return "expense.badLiters";
        const km = parseOdometer(odometer);
        if (km === null || km === false) return "expense.badOdometer";
        fuel = { litersMilli, odometerKm: km };
      }
      // A load the list does not have is no load.
      const load = wantsLoad ? (loadOptions.find((option) => option.value === loadId)?.value ?? null) : null;
      if (wantsLoad && load === null) return "cash.badLoad";
      const input = { documentId: ids.documentId, categoryId: leaf.id, docDate: day, currency, amountMinor, ...fuel, ...(wantsLoad ? { loadId: load } : {}) };
      if (editing) {
        return changeMyExpense(editing.id, { ...input, currentDocumentId: editing.documentId }).then(
          () => {
            onSaved();
            onClose();
          },
          (error: unknown) => {
            if (isStale(error)) onStale();
            throw error;
          },
        );
      }
      return addMyExpense({ ...input, id: ids.id }).then((expense) => {
        rememberCurrency(currency);
        onSaved();
        setSaved({ expense, proof: leaf.proof });
      });
    });

  if (saved) return <ExpenseSaved expense={saved.expense} proof={saved.proof} exponent={exponentOf(saved.expense.currency)} onClose={onClose} />;

  return (
    <BigForm title={t(editing ? "expense.edit.title" : "expense.new.title")} lead={t(editing ? "expense.edit.lead" : "expense.new.lead")} submitLabel={t(editing ? "common.save" : "expense.submit")} state={state} onSubmit={submit}>
      <Part label={t("cash.field.category")}>
        <Select
          name="categoryId"
          aria-label={t("cash.field.category")}
          className={bigList}
          value={categoryId}
          onChange={(next) => {
            setCategoryId(next);
            setSubcategoryId("");
          }}
          options={groups.map((item) => ({ value: String(item.id), label: localName(item, lang) }))}
        />
        {groups.length === 0 && <span className="text-[15px] font-normal text-muted-foreground">{t("expense.noCategories")}</span>}
      </Part>
      {group && group.subcategories.length > 0 && (
        <Part label={t("cash.field.subcategory")}>
          <Select name="subcategoryId" aria-label={t("cash.field.subcategory")} className={bigList} value={subcategoryId} onChange={setSubcategoryId} options={group.subcategories.map((sub) => ({ value: String(sub.id), label: localName(sub, lang) }))} />
        </Part>
      )}
      <Part label={t("cash.field.currency")}>
        <Select name="currency" aria-label={t("cash.field.currency")} className={bigList} value={currency} onChange={setCurrency} options={currencyOptions} />
      </Part>
      <Part label={currency === "" ? t("cash.field.amount") : t("cash.field.amountIn", { currency })} field>
        <Input name="amount" type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} required className={bigField} value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Part>
      {leaf?.hasFuelFields && (
        <>
          <Part label={t("expense.field.liters")} field>
            <Input name="liters" type="text" inputMode="decimal" autoComplete="off" placeholder="0" maxLength={12} required className={bigField} value={liters} onChange={(event) => setLiters(event.target.value)} />
          </Part>
          <Part label={t("expense.field.odometer")} field hint={t("expense.field.odometerHint")}>
            <Input name="odometer" type="text" inputMode="numeric" autoComplete="off" placeholder="0" maxLength={12} required className={bigField} value={odometer} onChange={(event) => setOdometer(event.target.value)} />
          </Part>
        </>
      )}
      {wantsLoad && (
        <Part label={t("cash.field.load")}>
          <Select name="loadId" aria-label={t("cash.field.load")} className={bigList} value={loadId} onChange={setLoadId} options={loadOptions} />
          {loadOptions.length === 0 && <span className="text-[15px] font-normal text-muted-foreground">{t("cash.noLoads")}</span>}
        </Part>
      )}
      <Part label={t("expense.field.day")}>
        <Select name="docDate" aria-label={t("expense.field.day")} className={bigList} value={day} onChange={setDay} options={dayChoices(options.earliestDate, options.today, editing?.docDate ?? null).map((item) => ({ value: item, label: dayLabel(item) }))} />
      </Part>
      {/* Where the expense will go: the server decides, the form says it before anything is saved. */}
      {destination !== null && (
        <p className="glass-card rounded-[18px] px-4 py-3 text-[16px] [overflow-wrap:anywhere]" role="status" data-destination={scope}>
          {t(destination.key, destination.params)}
        </p>
      )}
    </BigForm>
  );
}

/** A new expense that was saved: what was recorded, and, when its category asks for a proof, what to send to the bot. */
function ExpenseSaved({ expense: saved, proof, exponent, onClose }: { expense: MyExpense; proof: OptionCategory["proof"]; exponent: number; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  // A photo attached right here settles the proof: the card then says so.
  const [expense, setExpense] = useState(saved);
  const [proofs] = useLoaded(fetchMyProofs);
  const bot = typeof proofs === "object" && proofs !== null ? proofs.bot : null;
  const botLink = bot?.link ?? null;
  // What is said of the bot follows what the bot can do: nothing is promised while it takes no files (or is not known to).
  const state = botStateOf(bot, expense.botPrompted);
  const waiting = expense.proofStatus === "waiting";
  return (
    <div className="grid gap-4" data-saved={expense.id} data-proof={expense.proofStatus}>
      <DialogTitle className="text-[24px]">{t("expense.saved.title")}</DialogTitle>
      <DialogDescription className="text-[16px] [overflow-wrap:anywhere]">{categoryText(expense.category, lang)}</DialogDescription>
      <p className="text-[34px] leading-[1.1] font-extrabold tracking-tight tabular-nums [overflow-wrap:anywhere]">{money(expense.amountMinor, exponent, expense.currency)}</p>
      {waiting && (
        <div className={cn(alertVariants({ variant: "warning" }), "grid gap-2 text-[17px]")} role="status" data-bot-state={state}>
          <Badge variant="outline" className="w-fit">
            {t("expense.proof.waiting")}
          </Badge>
          {state === "off" ? (
            <>
              <span className="font-semibold">{t(proof === "photo" ? "expense.proof.needPhoto" : "expense.proof.needPhotoOrVideo")}</span>
              <span className="text-[15px]">{t("expense.proof.hint")}</span>
              {/* Said once it is known: while the answer about the bot is on its way, nothing is said of the bot. */}
              {bot !== null && (
                <span className="text-[15px]" data-bot-off>
                  {t("proof.botOff")}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="font-semibold">{t(proof === "photo" ? "expense.proof.sendPhoto" : "expense.proof.sendPhotoOrVideo")}</span>
              <span className="text-[15px]">{t("expense.proof.hint")}</span>
              {/* The bot could not write to him: he has to open the chat and press Start first. */}
              {state === "start" && botLink !== null && (
                <span className="text-[15px] font-semibold" data-bot-hint>
                  {t("proof.startBot")}
                </span>
              )}
              {botLink !== null && <BotButton link={botLink} />}
            </>
          )}
          <PhotoButton expenseId={expense.id} onDone={setExpense} botLink={botLink} />
          {state !== "off" && proof === "photo_or_video" && <span className="text-[14px]">{t("proof.videoViaBot")}</span>}
        </div>
      )}
      {!waiting && <ProofBadge status={expense.proofStatus} count={expense.proofCount} />}
      <Button type="button" size="lg" className="h-[60px] text-[19px]" onClick={onClose}>
        {t("expense.saved.done")}
      </Button>
    </div>
  );
}

/** A category as it is read: its own name, after the name of the category it is a subcategory of. */
export function categoryText(category: { nameRu: string; nameUz: string; parent: { nameRu: string; nameUz: string } | null }, lang: ReturnType<typeof useLang>): string {
  return category.parent === null ? localName(category, lang) : `${localName(category.parent, lang)} · ${localName(category, lang)}`;
}

type ExchangeFormProps = {
  /** The exchange being corrected; none for a new one. */
  editing?: MyExchange;
  /** What the driver holds: the currency he gives starts as the first one he holds something of. */
  wallet: Wallet;
  onSaved: () => void;
  onClose: () => void;
  onStale: () => void;
};

/**
 * The form of an exchange: how much of which currency he gave, how much of which he got, and the day. No rate is
 * typed: under the fields stand the rate his two amounts make and the reference rate of that day.
 */
export function ExchangeForm(props: ExchangeFormProps) {
  const t = useT();
  const [options, , reload] = useLoaded(todayOptions);
  if (options === null || typeof options === "string") {
    return (
      <div className="grid gap-4">
        <DialogTitle className="text-[24px]">{t(props.editing ? "exchange.edit.title" : "exchange.new.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("exchange.new.lead")}</DialogDescription>
        <LoadState value={options} onRetry={reload} />
      </div>
    );
  }
  return <ExchangeFields options={options} {...props} />;
}

function ExchangeFields({ options, editing, wallet, onSaved, onClose, onStale }: ExchangeFormProps & { options: ExpenseOptions }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const dayLabel = useDayLabel(options.today);
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const codes = options.currencies.map((currency) => currency.code);
  const exponentOf = (code: string): number => options.currencies.find((item) => item.code === code)?.minorExponent ?? 2;
  // He gives what he holds: the first currency of the wallet that is above zero. He gets what he spends in: the one he used last.
  const [from, setFrom] = useState(() => editing?.fromCurrency ?? wallet.balances.find((balance) => !balance.negative && !isZero(balance.amountMinor) && codes.includes(balance.currency))?.currency ?? codes[0] ?? "");
  const [to, setTo] = useState(() => editing?.toCurrency ?? lastCurrency(codes.filter((code) => code !== from)));
  const [gave, setGave] = useState(editing ? amountToInput(editing.fromAmountMinor, exponentOf(editing.fromCurrency)) : "");
  const [got, setGot] = useState(editing ? amountToInput(editing.toAmountMinor, exponentOf(editing.toCurrency)) : "");
  const [day, setDay] = useState(editing?.docDate ?? options.today);

  // The reference rates of the day picked: those of today came with the form, another day is asked for.
  const ratesOf = useCallback(() => (day === options.rates.day ? Promise.resolve(options.rates) : fetchExpenseOptions(day).then((answer) => answer.rates)), [day, options.rates]);
  const [rates] = useLoaded(ratesOf);
  const known = rates !== null && typeof rates === "object" && rates.day === day ? rates.rates : [];
  const unitsPerUsd = (code: string): string | null => (code === "USD" ? "1" : (known.find((rate) => rate.currency === code)?.unitsPerUsd ?? null));

  const [gaveMinor, gotMinor] = [parseAmount(gave, exponentOf(from)), parseAmount(got, exponentOf(to))];
  const hint = gaveMinor !== null && gotMinor !== null ? exchangeHint({ currency: from, amountMinor: gaveMinor, exponent: exponentOf(from) }, { currency: to, amountMinor: gotMinor, exponent: exponentOf(to) }, unitsPerUsd) : null;
  const currencyChoices = (keep: string | undefined) => [
    ...options.currencies.map((item) => ({ value: item.code, label: `${item.code} · ${localName(item, lang)}` })),
    ...(keep !== undefined && !codes.includes(keep) ? [{ value: keep, label: keep }] : []),
  ];

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      if (from === "" || to === "") return "cash.badCurrency";
      if (from === to) return "exchange.sameCurrency";
      if (gaveMinor === null) return "exchange.badGave";
      if (gotMinor === null) return "exchange.badGot";
      const input = { documentId: ids.documentId, docDate: day, fromCurrency: from, fromAmountMinor: gaveMinor, toCurrency: to, toAmountMinor: gotMinor };
      const done = () => {
        rememberCurrency(to);
        onSaved();
        onClose();
      };
      if (!editing) return addMyExchange({ ...input, id: ids.id }).then(done);
      // Nothing was changed: nothing is sent.
      if (!exchangeChanged(editing, input)) return Promise.resolve(onClose());
      return changeMyExchange(editing.id, { ...input, currentDocumentId: editing.documentId }).then(done, (error: unknown) => {
        if (isStale(error)) onStale();
        throw error;
      });
    });

  return (
    <BigForm title={t(editing ? "exchange.edit.title" : "exchange.new.title")} lead={t(editing ? "exchange.edit.lead" : "exchange.new.lead")} submitLabel={t(editing ? "common.save" : "exchange.submit")} state={state} onSubmit={submit}>
      <fieldset className="glass-card grid gap-3 rounded-[22px] px-4 py-4">
        <legend className="sr-only">{t("exchange.gave")}</legend>
        <Part label={t("exchange.gave")}>
          <Select name="fromCurrency" aria-label={t("exchange.gave.currency")} className={bigList} value={from} onChange={setFrom} options={currencyChoices(editing?.fromCurrency)} />
        </Part>
        <Input name="fromAmount" aria-label={t("exchange.gave.amount")} type="text" inputMode="decimal" autoComplete="off" enterKeyHint="next" placeholder="0" maxLength={32} required className={bigField} value={gave} onChange={(event) => setGave(event.target.value)} />
      </fieldset>
      <fieldset className="glass-card grid gap-3 rounded-[22px] px-4 py-4">
        <legend className="sr-only">{t("exchange.got")}</legend>
        <Part label={t("exchange.got")}>
          <Select name="toCurrency" aria-label={t("exchange.got.currency")} className={bigList} value={to} onChange={setTo} options={currencyChoices(editing?.toCurrency)} />
        </Part>
        <Input name="toAmount" aria-label={t("exchange.got.amount")} type="text" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={32} required className={bigField} value={got} onChange={(event) => setGot(event.target.value)} />
      </fieldset>
      {/* The rate is never typed: it follows from the two amounts, and stands beside the reference rate of the day. */}
      <div className="grid gap-1 text-[16px]" role="status" data-rate-hint={hint?.tone ?? "none"}>
        {hint === null ? (
          <span className="text-muted-foreground">{t("exchange.rate.empty")}</span>
        ) : (
          <>
            <span className="font-semibold tabular-nums [overflow-wrap:anywhere]" data-rate="implied">
              {t("exchange.rate.yours", { rate: hint.implied })}
            </span>
            <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]" data-rate="reference">
              {hint.reference === null ? t("exchange.rate.noReference") : t("exchange.rate.reference", { rate: hint.reference })}
            </span>
            {hint.tone === "worse" && <span className="text-destructive">{t("exchange.rate.worse")}</span>}
            {hint.tone === "better" && <span className="text-success">{t("exchange.rate.better")}</span>}
          </>
        )}
      </div>
      <Part label={t("expense.field.day")}>
        <Select name="docDate" aria-label={t("expense.field.day")} className={bigList} value={day} onChange={setDay} options={dayChoices(options.earliestDate, options.today, editing?.docDate ?? null).map((item) => ({ value: item, label: dayLabel(item) }))} />
      </Part>
    </BigForm>
  );
}

/** The odometer at the start of the trip, asked of the driver while nobody has entered it: one field, one button. */
export function OdometerCard({ trip, onSaved }: { trip: MyTrip; onSaved: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [reading, setReading] = useState("");
  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const km = parseOdometer(reading);
      if (km === null || km === false) return "expense.badOdometer";
      return setMyOdometer(km).then(onSaved, (error: unknown) => {
        // Somebody entered it meanwhile: the card goes, and the screen shows what was entered.
        if (isApiError(error, "already_set") || isApiError(error, "no_trip")) onSaved();
        throw error;
      });
    });
  return (
    <form className="glass-card grid gap-3 rounded-[26px] border-2 border-primary/20 px-5 py-5" onSubmit={submit} noValidate data-odometer-prompt={trip.id}>
      <label className="grid gap-2 text-[19px] font-semibold">
        {t("odometer.prompt.title")}
        <span className="text-[15px] font-normal text-muted-foreground">{t("odometer.prompt.text", { number: trip.number })}</span>
        <Input name="odometerStart" type="text" inputMode="numeric" autoComplete="off" placeholder="0" maxLength={12} required className={bigField} value={reading} onChange={(event) => setReading(event.target.value)} />
      </label>
      {state.error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" className="h-[60px] text-[19px]" disabled={state.busy}>
        {state.busy ? t("common.saving") : t("odometer.prompt.submit")}
      </Button>
    </form>
  );
}

/** The trip that waits for him to leave Tashkent (docs/spec.md, section 17): the odometer, and it is on the road. */
export function DepartCard({ trip, onStarted }: { trip: { id: number; number: number; truckPlate: string }; onStarted: () => void }) {
  const t = useT();
  const state = useSubmit();
  const [reading, setReading] = useState("");
  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const km = parseOdometer(reading);
      if (km === null || km === false) return "expense.badOdometer";
      return startMyTrip(km).then(onStarted, (error: unknown) => {
        // Started meanwhile (by the owner, or a second tap): the screen shows the trip as it stands.
        if (isApiError(error, "no_trip")) onStarted();
        throw error;
      });
    });
  return (
    <form className="glass-card grid gap-3 rounded-[26px] border-2 border-primary/20 px-5 py-5" onSubmit={submit} noValidate data-depart={trip.id}>
      <label className="grid gap-2 text-[19px] font-semibold">
        {t("depart.title")}
        <span className="text-[15px] font-normal text-muted-foreground">{t("depart.text", { number: trip.number, plate: trip.truckPlate })}</span>
        <Input name="odometerStart" type="text" inputMode="numeric" autoComplete="off" placeholder="0" maxLength={12} required className={bigField} value={reading} onChange={(event) => setReading(event.target.value)} />
      </label>
      {state.error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" className="h-[60px] text-[19px]" disabled={state.busy}>
        {state.busy ? t("common.saving") : t("depart.submit")}
      </Button>
    </form>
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

type CardProps = {
  exponentOf: (currency: string) => number;
  onEdit: () => void;
  onCancelled: () => void;
  /** The entry turned out to be changed, locked or gone: what is behind the window is read again. */
  onStale: () => void;
};

/**
 * What the two cards share: the second step that asks before a cancellation, on the page itself, and the two
 * buttons of an entry that can still be changed.
 */
function EntryActions({ editable, question, onEdit, cancel, onCancelled, onStale }: { editable: boolean; question: string; onEdit: () => void; cancel: () => Promise<unknown>; onCancelled: () => void; onStale: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);

  async function act() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancel();
      onCancelled();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
      if (isStale(caught)) onStale();
    } finally {
      setBusy(false);
    }
  }

  if (!editable) return <p className="text-[16px] text-muted-foreground">{t("entry.locked")}</p>;
  if (asking) {
    return (
      <div className="grid gap-2.5" data-step="ask">
        <p className="text-[18px] font-semibold">{question}</p>
        {error && (
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(error)}
          </p>
        )}
        <Button type="button" variant="destructive" size="lg" className="h-[60px] text-[19px]" disabled={busy || error !== null} onClick={() => void act()}>
          {busy ? t("cash.cancelling") : t("entry.cancel.yes")}
        </Button>
        <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px]" disabled={busy} onClick={() => setAsking(false)}>
          {t("entry.cancel.no")}
        </Button>
      </div>
    );
  }
  return (
    <div className="grid gap-2.5" data-step="offer">
      <Button type="button" size="lg" className="h-[60px] text-[19px]" onClick={onEdit}>
        {t("entry.edit")}
      </Button>
      <Button type="button" variant="outline" size="lg" className="h-[56px] text-[18px] text-destructive" onClick={() => setAsking(true)}>
        {t("entry.cancel")}
      </Button>
    </div>
  );
}

/** The card of an expense of the driver: what it says, its proof and its history, and, while he may, the two things he can do with it. */
export function ExpenseCard({ expense: opened, exponentOf, onEdit, onCancelled, onStale }: CardProps & { expense: MyExpense }) {
  const t = useT();
  const lang = useLang();
  const [view, setView] = useState<"card" | "history" | "proofs">("card");
  // A photo attached from the card changes the expense: the card shows it as it is now.
  const [expense, setExpense] = useState(opened);
  if (view === "history") return <HistoryView entity="expense" id={expense.id} mine onBack={() => setView("card")} />;
  if (view === "proofs") return <ProofViewer expenseId={expense.id} mine onBack={() => setView("card")} />;
  const place = placeOfRecorded(expense.scope, expense.truckPlate === null ? null : { number: expense.trip?.number ?? 0, truckPlate: expense.truckPlate });
  const asksProof = !expense.cancelled && expense.proof !== "none" && expense.proofStatus !== "not_required";
  return (
    <div className="grid gap-4" data-expense={expense.id}>
      <DialogTitle className="text-[22px] [overflow-wrap:anywhere]">{categoryText(expense.category, lang)}</DialogTitle>
      <DialogDescription className="sr-only">{t("wallet.movement.driver_expense")}</DialogDescription>
      <p className="text-[34px] leading-[1.1] font-extrabold tracking-tight tabular-nums [overflow-wrap:anywhere]">{money(expense.amountMinor, exponentOf(expense.currency), expense.currency)}</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[16px]">
        <Fact name={t("cash.detail.date")}>{dayText(expense.docDate)}</Fact>
        {expense.fuel && (
          <>
            <Fact name={t("expense.field.liters")}>{t("expense.liters", { value: formatLiters(expense.fuel.litersMilli) })}</Fact>
            <Fact name={t("expense.detail.odometer")}>{t("trips.km", { value: formatAmount(String(expense.fuel.odometerKm), 0) })}</Fact>
          </>
        )}
      </dl>
      <p className="text-[15px] text-muted-foreground [overflow-wrap:anywhere]" data-place>
        {t(place.key, place.params)}
      </p>
      <ProofBadge status={expense.proofStatus} count={expense.proofCount} />
      {asksProof && (
        <PhotoButton
          expenseId={expense.id}
          onDone={(next) => {
            setExpense(next);
            onStale();
          }}
        />
      )}
      <div className="grid gap-2">
        {expense.proofCount > 0 && <ProofsButton count={expense.proofCount} onClick={() => setView("proofs")} />}
        <HistoryButton onClick={() => setView("history")} />
      </div>
      <EntryActions editable={expense.editable} question={t("expense.cancel.question")} onEdit={onEdit} cancel={() => cancelMyExpense(expense.id, expense.documentId)} onCancelled={onCancelled} onStale={onStale} />
    </div>
  );
}

/** The card of an exchange of the driver: what he gave and got, at what rate beside the reference one, and what he can do with it. */
export function ExchangeCard({ exchange, exponentOf, onEdit, onCancelled, onStale }: CardProps & { exchange: MyExchange }) {
  const t = useT();
  const [history, setHistory] = useState(false);
  const tone = rateTone(exchange.rate, exchange.fromCurrency);
  if (history) return <HistoryView entity="exchange" id={exchange.id} mine onBack={() => setHistory(false)} />;
  return (
    <div className="grid gap-4" data-exchange={exchange.id}>
      <DialogTitle className="text-[22px]">{t("wallet.movement.exchange")}</DialogTitle>
      <DialogDescription className="sr-only">{t("exchange.new.lead")}</DialogDescription>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[18px]">
        <Fact name={t("exchange.gave")}>
          <span className="font-bold">{money(exchange.fromAmountMinor, exponentOf(exchange.fromCurrency), exchange.fromCurrency)}</span>
        </Fact>
        <Fact name={t("exchange.got")}>
          <span className="font-bold">{money(exchange.toAmountMinor, exponentOf(exchange.toCurrency), exchange.toCurrency)}</span>
        </Fact>
        <Fact name={t("cash.detail.date")}>{dayText(exchange.docDate)}</Fact>
      </dl>
      <div className="grid gap-1 text-[16px]">
        <span className="font-semibold tabular-nums [overflow-wrap:anywhere]">{t("exchange.rate.yours", { rate: rateLine(exchange.rate.base, exchange.rate.quote, exchange.rate.actual) })}</span>
        <span className="text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{t("exchange.rate.reference", { rate: rateLine(exchange.rate.base, exchange.rate.quote, exchange.rate.reference) })}</span>
        {tone === "worse" && <span className="text-destructive">{t("exchange.rate.worse")}</span>}
        {tone === "better" && <span className="text-success">{t("exchange.rate.better")}</span>}
      </div>
      {exchange.trip !== null && <p className="text-[15px] text-muted-foreground">{t("cash.tripOf", { number: exchange.trip.number })}</p>}
      <HistoryButton onClick={() => setHistory(true)} />
      <EntryActions editable={exchange.editable} question={t("exchange.cancel.question")} onEdit={onEdit} cancel={() => cancelMyExchange(exchange.id, exchange.documentId)} onCancelled={onCancelled} onStale={onStale} />
    </div>
  );
}
