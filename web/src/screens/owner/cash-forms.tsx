import { useCallback, useState, type FormEvent } from "react";
import {
  addCashExpense,
  addCashMoney,
  addDesk,
  ApiError,
  changeCashExpense,
  fetchCashOperations,
  fetchCategories,
  fetchDesks,
  fetchMembers,
  fetchTrip,
  fetchTrips,
  sendDeskTransfer,
  trucksApi,
  type Cash,
  type CashKind,
  type CashOperation,
  type Currency,
  type ExpenseScope,
  type Load,
  type Trip,
} from "@/api";
import { amountToInput, dayAfter, dayProblem, magnitude, newId, parseAmount } from "@/cash";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { categoryOptions, freeInMain, hasTwin } from "@/desks";
import { exponentIn, inButtonOrder, shortMoney } from "@/driver";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { OPEN_TRIP_STATUSES, routeText, shortName } from "@/trips";
import { AmountField, Aside, Choice, Fact, Facts, FormPage, useAsk } from "../driver/parts";
import { Field, useLoaded } from "../reference/parts";

/**
 * The forms of the owner's desk (docs/spec.md, section 29): an expense, a dividend, a contribution, money for another
 * desk. A second press of the same button is asked for when the entry stands already or the desk does not hold as much;
 * nothing is refused for that: the owner may write an expense before the money it came from.
 */

export type Settings = Pick<Cash, "today" | "closedThrough">;
type FormProps = { settings: Settings; currencies: readonly Currency[]; onDone: () => void; onClose: () => void };

export const askAbout = (checked: boolean, checks: ReadonlyArray<string | false>) => {
  const found = checks.filter((item): item is string => item !== false);
  if (!checked && found.length > 0) throw new ApiError("check", 409, found);
};
export const useChecks = () => {
  const t = useT();
  return { twin: t("kas.check.twin"), short: t("kas.check.short"), wallet: t("kas.check.wallet") };
};

/** The currency a form starts with: the dollar, when the company has it. */
export const firstCurrency = (currencies: readonly Currency[]): string => {
  const active = currencies.filter((item) => item.isActive).map((item) => item.code);
  return active.includes("USD") ? "USD" : (inButtonOrder(active)[0] ?? "");
};

/** What is written already: to know the same entry pressed in twice. */
const recent = () => fetchCashOperations({ limit: 200 }).then((page) => page.operations);

export function DayField({ value, settings, fixed = false, onChange }: { value: string; settings: Settings; fixed?: boolean; onChange: (day: string) => void }) {
  const t = useT();
  return (
    <label className="grid gap-2 text-base font-semibold">
      {t("cash.field.date")}
      <Input type="date" name="docDate" required value={value} max={settings.today} min={settings.closedThrough === null || fixed ? undefined : dayAfter(settings.closedThrough)} disabled={fixed} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

function Note({ value, must = false, onChange }: { value: string; must?: boolean; onChange: (value: string) => void }) {
  const t = useT();
  return (
    <label className="grid gap-2 text-base font-semibold">
      {t(must ? "kas.note.must" : "kas.note")}
      <Input name="note" type="text" autoComplete="off" maxLength={200} placeholder={t(must ? "kas.note.what" : "kas.note.optional")} value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

/** The sum, with what the owner's desk still has of that currency beside its name. */
export function MainAmount({ currency, currencies, amount, kept, onCurrency, onAmount }: { currency: string; currencies: readonly Currency[]; amount: string; kept?: string; onCurrency: (code: string) => void; onAmount: (amount: string) => void }) {
  const t = useT();
  const lang = useLang();
  const [board] = useLoaded(fetchDesks);
  const free = typeof board === "object" && board !== null ? freeInMain(board, currency) : null;
  return (
    <AmountField
      plain
      name="amount"
      label={t("cash.field.amount")}
      aside={free !== null && <Aside bad={free.startsWith("-")}>{t("kas.free", { amount: shortMoney(free, exponentIn(currencies, currency), currency, lang) })}</Aside>}
      currency={currency}
      currencies={currencies.filter((item) => item.isActive || item.code === kept).map((item) => item.code)}
      onCurrency={onCurrency}
      value={amount}
      onChange={onAmount}
    />
  );
}

/** What the desk holds, read again at the moment of sending: the form may have stood open for a while. */
export const isShort = async (currency: string, amountMinor: string, had = 0n): Promise<boolean> => BigInt(amountMinor) > BigInt(freeInMain(await fetchDesks(), currency)) + had;

/** A dividend, a contribution or (for the admin) the opening balance. */
export function MoneyForm({ kind, settings, currencies, onDone, onClose }: FormProps & { kind: Exclude<CashKind, "cash_expense"> }) {
  const t = useT();
  const [id] = useState(newId);
  const [currency, setCurrency] = useState(() => firstCurrency(currencies));
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [docDate, setDocDate] = useState(settings.today);
  const form = useAsk([currency, amount, note, docDate].join("|"), useChecks());
  const opening = kind === "opening_balance";
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      return (async () => {
        if (!checked) {
          const [written, short] = await Promise.all([recent(), kind === "owner_withdrawal" ? isShort(currency, amountMinor) : false]);
          askAbout(checked, [hasTwin(written, { kind, docDate, currency, amountMinor, categoryId: null, truckId: null, tripId: null }) && "twin", short && "short"]);
        }
        await addCashMoney(kind, { id, docDate, currency, amountMinor, ...(!opening && note.trim() !== "" && { note: note.trim() }) });
        onDone();
      })();
    });
  return (
    <FormPage plain title={t(opening ? "cash.kind.opening_balance" : kind === "owner_withdrawal" ? "kas.dividend" : "kas.contribution")} submitLabel={t("kas.write")} ask={form} onSubmit={submit} onClose={onClose}>
      <MainAmount currency={currency} currencies={currencies} amount={amount} onCurrency={setCurrency} onAmount={setAmount} />
      {!opening && <Note value={note} onChange={setNote} />}
      <DayField value={docDate} settings={settings} onChange={setDocDate} />
    </FormPage>
  );
}

/** Money for another desk: it leaves the owner's when the one who keeps that desk says "received". */
export function SendForm({ deskId, currencies, onDone, onClose }: Omit<FormProps, "settings"> & { deskId: number | null }) {
  const t = useT();
  const [id] = useState(newId);
  const [board] = useLoaded(fetchDesks);
  const [picked, setPicked] = useState(deskId === null ? "" : String(deskId));
  const [currency, setCurrency] = useState(() => firstCurrency(currencies));
  const [amount, setAmount] = useState("");
  const form = useAsk([picked, currency, amount].join("|"), useChecks());
  const desks = typeof board === "object" && board !== null ? board.desks.filter((desk) => desk.isActive) : [];
  const to = picked !== "" ? picked : desks.length === 1 ? String(desks[0]!.id) : "";
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (to === "") return "kas.where.bad";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      return (async () => {
        if (!checked) {
          const now = await fetchDesks();
          const twin = now.transfers.some((item) => item.from === null && item.to?.id === Number(to) && item.currency === currency && item.amountMinor === amountMinor);
          askAbout(checked, [twin && "twin", BigInt(amountMinor) > BigInt(freeInMain(now, currency)) && "short"]);
        }
        await sendDeskTransfer({ id, toDeskId: Number(to), currency, amountMinor });
        onDone();
      })();
    });
  return (
    <FormPage plain title={t("kas.sendTitle")} submitLabel={t("kas.send")} ask={form} onSubmit={submit} onClose={onClose}>
      <Field label={t("kas.where")}>
        <Select name="deskId" aria-label={t("kas.where")} placeholder={t("trip.pick")} value={to} onChange={setPicked} options={desks.map((desk) => ({ value: String(desk.id), label: `${desk.name} · ${desk.member}` }))} />
      </Field>
      <MainAmount currency={currency} currencies={currencies} amount={amount} onCurrency={setCurrency} onAmount={setAmount} />
    </FormPage>
  );
}

const fetchOpenTrips = (): Promise<Trip[]> => fetchTrips({ status: OPEN_TRIP_STATUSES, limit: 200 }).then((answer) => answer.trips);
const SCOPES = ["trip", "truck", "company"] as const satisfies readonly ExpenseScope[];

type ExpenseProps = FormProps & {
  /** The expense being corrected. */
  editing?: CashOperation;
  /** The form was opened from the page of a truck or of a trip: the expense is of it. */
  truck?: { id: number; plate: string };
  trip?: Pick<Trip, "id" | "number" | "truck" | "driver">;
};

/** An expense of the owner's desk: of a trip, of a truck or of the whole business. */
export function ExpenseForm({ settings, currencies, editing, truck, trip, onDone, onClose }: ExpenseProps) {
  const t = useT();
  const lang = useLang();
  const [ids] = useState(() => ({ id: newId(), expenseId: newId() }));
  const [tree] = useLoaded(fetchCategories);
  const [trucks] = useLoaded(trucksApi.fetch);
  const [trips] = useLoaded(fetchOpenTrips);
  const [scope, setScope] = useState<ExpenseScope>(editing?.scope ?? (trip ? "trip" : "truck"));
  const [tripId, setTripId] = useState(String(editing?.trip?.id ?? trip?.id ?? ""));
  const [truckId, setTruckId] = useState(editing?.trip ? "" : String(editing?.truck?.id ?? truck?.id ?? ""));
  const [categoryId, setCategoryId] = useState(String(editing?.category?.id ?? ""));
  const [loadId, setLoadId] = useState(editing?.loadId ?? "");
  const [currency, setCurrency] = useState(() => editing?.currency ?? firstCurrency(currencies));
  const [amount, setAmount] = useState(editing ? amountToInput(magnitude(editing.amountMinor), exponentIn(currencies, editing.currency)) : "");
  const [note, setNote] = useState(editing?.note ?? "");
  const [docDate, setDocDate] = useState(editing?.docDate ?? settings.today);
  const form = useAsk([scope, tripId, truckId, categoryId, loadId, currency, amount, note, docDate].join("|"), useChecks());

  // An expense of a closed period keeps its day on the screen; the server dates its correction today.
  const closed = editing !== undefined && dayProblem(editing.docDate, settings.today, settings.closedThrough) === "closed";
  const kept = editing?.category && scope === editing.scope ? editing.category.id : null;
  const categories = Array.isArray(tree) ? categoryOptions(tree, scope, kept, lang) : [];
  const category = categories.find((item) => String(item.category.id) === categoryId)?.category;
  const must = category?.noteRequired === true;
  // A commission is of one load: the loads of the trip are read when the category asks for one.
  const wantsLoad = scope === "trip" && category?.hasLoadField === true;
  const readLoads = useCallback((): Promise<Load[]> => (wantsLoad && tripId !== "" ? fetchTrip(Number(tripId)).then((detail) => detail.loads) : Promise.resolve([])), [wantsLoad, tripId]);
  const [loads] = useLoaded(readLoads);
  const loadList = Array.isArray(loads) ? loads : [];
  const line = (item: { number: number; plate?: string; driver?: string }) => [`№ ${item.number}`, item.plate, item.driver && shortName(item.driver)].filter(Boolean).join(" · ");
  const tripOptions = (Array.isArray(trips) ? trips : []).map((item) => ({ value: String(item.id), label: line({ number: item.number, plate: item.truck.plate, driver: item.driver.name }) }));
  if (editing?.trip && !tripOptions.some((item) => item.value === String(editing.trip!.id))) tripOptions.push({ value: String(editing.trip.id), label: line({ number: editing.trip.number, plate: editing.truck?.plate }) });
  const truckOptions = (Array.isArray(trucks) ? trucks : []).filter((item) => item.isActive || item.id === editing?.truck?.id).map((item) => ({ value: String(item.id), label: item.plate }));

  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (scope === "trip" && tripId === "") return "cash.badTrip";
      if (scope === "truck" && truckId === "") return "cash.badTruck";
      if (!category) return "cash.badCategory";
      const load = wantsLoad ? loadList.find((item) => item.id === loadId) : undefined;
      if (wantsLoad && !load) return "cash.badLoad";
      if (must && note.trim().length < 3) return "kas.note.bad";
      const amountMinor = parseAmount(amount, exponentIn(currencies, currency));
      if (amountMinor === null) return "request.badAmount";
      if (!closed && dayProblem(docDate, settings.today, settings.closedThrough) !== null) return "cash.badDate";
      const place = { truckId: scope === "truck" ? Number(truckId) : null, tripId: scope === "trip" ? Number(tripId) : null };
      return (async () => {
        if (!checked) {
          const had = editing?.currency === currency ? BigInt(magnitude(editing.amountMinor)) : 0n;
          // The desk of an expense being corrected may be another one: the server judges that one itself.
          const [written, short] = await Promise.all([recent(), editing?.desk ? false : isShort(currency, amountMinor, had)]);
          const others = written.filter((item) => item.id !== editing?.id);
          askAbout(checked, [hasTwin(others, { kind: "cash_expense", docDate, currency, amountMinor, categoryId: category.id, ...place }) && "twin", short && "short"]);
        }
        const input = { id: ids.id, docDate, currency, amountMinor, categoryId: category.id, scope, ...place, loadId: load?.id ?? null, note: note.trim() };
        await (editing?.expenseId ? changeCashExpense(editing.expenseId, input) : addCashExpense({ ...input, expenseId: ids.expenseId }));
        onDone();
      })();
    });

  return (
    <FormPage plain title={t(editing ? "kas.expense.edit" : "kas.expense")} submitLabel={t(editing ? "common.save" : "kas.expense.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      {truck || trip ? (
        <Facts>
          {trip ? <Fact name={t("cash.field.trip")}>{line({ number: trip.number, plate: trip.truck.plate, driver: trip.driver.name })}</Fact> : <Fact name={t("cash.field.truck")}>{truck!.plate}</Fact>}
        </Facts>
      ) : (
        <>
          <Field label={t("kas.scope")}>
            <Choice label={t("kas.scope")} value={scope} options={SCOPES.map((value) => ({ value, label: t(`kas.scope.${value}`) }))} onChange={setScope} />
          </Field>
          {scope === "trip" && (
            <Field label={t("cash.field.trip")}>
              <Select name="tripId" aria-label={t("cash.field.trip")} placeholder={t("trip.pick")} value={tripId} onChange={setTripId} disabled={!Array.isArray(trips)} options={tripOptions} />
            </Field>
          )}
          {scope === "truck" && (
            <Field label={t("cash.field.truck")}>
              <Select name="truckId" aria-label={t("cash.field.truck")} placeholder={t("trip.pick")} value={truckId} onChange={setTruckId} disabled={!Array.isArray(trucks)} options={truckOptions} />
            </Field>
          )}
        </>
      )}
      <Field label={t("cash.field.category")}>
        <Select name="categoryId" aria-label={t("cash.field.category")} placeholder={t("trip.pick")} value={category ? categoryId : ""} onChange={setCategoryId} disabled={!Array.isArray(tree)} options={categories.map((item) => ({ value: String(item.category.id), label: item.label }))} />
      </Field>
      {wantsLoad && (
        <Field label={t("cash.field.load")}>
          <Select name="loadId" aria-label={t("cash.field.load")} placeholder={t("trip.pick")} value={loadList.some((item) => item.id === loadId) ? loadId : ""} onChange={setLoadId} options={loadList.map((item) => ({ value: item.id, label: `${routeText(item, lang)} · ${item.client.name}` }))} />
        </Field>
      )}
      {category && <Note value={note} must={must} onChange={setNote} />}
      <MainAmount currency={currency} currencies={currencies} amount={amount} kept={editing?.currency} onCurrency={setCurrency} onAmount={setAmount} />
      <DayField value={docDate} settings={settings} fixed={closed} onChange={setDocDate} />
    </FormPage>
  );
}

/** A desk for a member of the office: the admin opens it. */
export function DeskForm({ onDone, onClose }: { onDone: () => void; onClose: () => void }) {
  const t = useT();
  const [members] = useLoaded(fetchMembers);
  const [name, setName] = useState("");
  const [userId, setUserId] = useState("");
  const form = useAsk([name, userId].join("|"), {});
  const office = (Array.isArray(members) ? members : []).filter((member) => member.role === "office" && member.isActive);
  const submit = (event: FormEvent) =>
    form.submit(event, (): TextKey | Promise<void> => {
      if (name.trim() === "") return "reference.badName";
      if (userId === "") return "desk.bad.choice";
      return addDesk({ name: name.trim(), userId: Number(userId) }).then(onDone);
    });
  return (
    <FormPage plain title={t("desks.add")} submitLabel={t("common.save")} ask={form} onSubmit={submit} onClose={onClose}>
      <label className="grid gap-2 text-base font-semibold">
        {t("desks.field.name")}
        <Input name="name" autoComplete="off" maxLength={100} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <Field label={t("desks.field.member")}>
        <Select name="userId" aria-label={t("desks.field.member")} placeholder={t("trip.pick")} value={userId} onChange={setUserId} disabled={!Array.isArray(members)} options={office.map((member) => ({ value: String(member.userId), label: member.name }))} />
      </Field>
      {Array.isArray(members) && office.length === 0 && <p className="text-[15px] text-muted-foreground">{t("desks.noOffice")}</p>}
    </FormPage>
  );
}
