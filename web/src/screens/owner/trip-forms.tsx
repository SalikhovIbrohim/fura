import { useState, type FormEvent, type ReactNode } from "react";
import {
  addLoad,
  ApiError,
  buildTrip,
  changeLoad,
  citiesApi,
  clientsApi,
  confirmTrip,
  driversApi,
  fetchTrips,
  giveForRoad,
  trucksApi,
  type City,
  type Client,
  type Currency,
  type DispatcherInput,
  type Load,
  type RoadMoney,
  type Trip,
  type TripDetail,
} from "@/api";
import { amountToInput, formatAmount, newId, parseAmount } from "@/cash";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { exponentIn, grouped, groupTyped, wholeDollars } from "@/driver";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { centsToDollars, dollarsToCents } from "@/money";
import { localName } from "@/reference";
import { distanceKm } from "@/closing";
import { freeDrivers, freeTrucks, fullPhone, oddPrice, phoneText, townHints, usualSalaries } from "@/trips";
import { AmountField, Aside, Choice, Fact, Facts, FormPage, NumberField, useAsk } from "../driver/parts";
import { Field, useLoaded } from "../reference/parts";
import { SectionTitle } from "./parts";

/**
 * The forms of a trip as the owner runs it (docs/spec.md, section 28): the whole trip put together on one page, a load,
 * money for the road, and the last word with the salary. A second press of the same button is asked for only when
 * something looks like a slip of a finger.
 */

/** The form asks to look once more: the same button, pressed again, sends it. */
const ask = (checked: boolean, what: string) => {
  if (!checked) throw new ApiError("check", 409, [what]);
};

const Remove = ({ onClick }: { onClick: () => void }) => {
  const t = useT();
  return (
    <button type="button" className="cursor-pointer text-[14px] font-semibold text-muted-foreground" onClick={onClick}>
      {t("trip.remove")}
    </button>
  );
};

const AddButton = ({ label, onClick, action }: { label: string; onClick: () => void; action: string }) => (
  <Button type="button" variant="outline" onClick={onClick} data-action={action}>
    <Icon name="plus" size={17} stroke={2.2} />
    {label}
  </Button>
);

// ---------------------------------------------------------------------------------------------------------------------
// A load

type LoadFields = { clientId: string; clientName: string; from: string; to: string; currency: string; amount: string; dispatcher: null | { name: string; phone: string; fee: string } };

const NEW_CLIENT = "new";

function TownField({ name, label, value, towns, placeholder, onChange }: { name: string; label: string; value: string; towns: readonly string[]; placeholder?: string; onChange: (value: string) => void }) {
  const hints = townHints(value, towns);
  return (
    <div className="grid gap-2">
      <label className="grid gap-2 text-base font-semibold">
        {label}
        <Input name={name} type="text" autoComplete="off" maxLength={60} placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
      </label>
      {hints.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-hints={name}>
          {hints.map((town) => (
            <button key={town} type="button" className="h-10 cursor-pointer rounded-full border border-input-edge bg-secondary px-4 text-[14.5px] font-semibold" onClick={() => onChange(town)}>
              {town}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

type Lists = { clients: readonly Client[]; towns: readonly string[]; currencies: readonly Currency[] };

/** The fields of a load. The client of a written load is not changed: the debt is his. */
function LoadFieldset({ value, lists, client, onChange }: { value: LoadFields; lists: Lists; client?: string; onChange: (change: Partial<LoadFields>) => void }) {
  const t = useT();
  const active = lists.currencies.filter((item) => item.isActive || item.code === value.currency).map((item) => item.code);
  const { dispatcher } = value;
  return (
    <>
      {client !== undefined ? (
        <Facts>
          <Fact name={t("trips.load.client")}>{client}</Fact>
        </Facts>
      ) : (
        <Field label={t("trips.load.client")}>
          <Select
            name="clientId"
            aria-label={t("trips.load.client")}
            placeholder={t("trip.pick")}
            value={value.clientId}
            onChange={(clientId) => onChange({ clientId })}
            options={[{ value: NEW_CLIENT, label: `+ ${t("trip.newClient")}` }, ...lists.clients.filter((item) => item.isActive).map((item) => ({ value: String(item.id), label: item.name }))]}
          />
          {value.clientId === NEW_CLIENT && <Input name="clientName" type="text" autoComplete="off" maxLength={100} autoFocus aria-label={t("trip.newClient")} placeholder={t("trip.newClient.name")} value={value.clientName} onChange={(event) => onChange({ clientName: event.target.value })} />}
        </Field>
      )}
      <TownField name="from" label={t("trips.load.from")} value={value.from} towns={lists.towns} onChange={(from) => onChange({ from })} />
      <TownField name="to" label={t("trips.load.to")} value={value.to} towns={lists.towns} placeholder={t("trip.town")} onChange={(to) => onChange({ to })} />
      <AmountField plain name="amount" label={t("trip.price")} currency={value.currency} currencies={active} onCurrency={(currency) => onChange({ currency })} value={value.amount} onChange={(amount) => onChange({ amount })} />
      {dispatcher === null ? (
        <AddButton label={t("trip.dispatcher")} action="dispatcher" onClick={() => onChange({ dispatcher: { name: "", phone: "", fee: "" } })} />
      ) : (
        <div className="grid gap-3" data-dispatcher>
          <SectionTitle end={<Remove onClick={() => onChange({ dispatcher: null })} />}>{t("trip.dispatcher")}</SectionTitle>
          <label className="grid gap-2 text-base font-semibold">
            {t("trip.dispatcher.name")}
            <Input name="dispatcherName" type="text" autoComplete="off" maxLength={100} value={dispatcher.name} onChange={(event) => onChange({ dispatcher: { ...dispatcher, name: event.target.value } })} />
          </label>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="grid content-start gap-2 text-base font-semibold">
              {t("trip.dispatcher.phone")}
              <Input name="dispatcherPhone" type="tel" inputMode="tel" autoComplete="off" maxLength={20} placeholder="90 123 45 67" className="tabular-nums" value={dispatcher.phone} onChange={(event) => onChange({ dispatcher: { ...dispatcher, phone: event.target.value } })} />
            </label>
            <NumberField plain name="fee" label={t("trip.dispatcher.fee")} value={dispatcher.fee} onChange={(fee) => onChange({ dispatcher: { ...dispatcher, fee } })} />
          </div>
        </div>
      )}
    </>
  );
}

const emptyLoad = (from: string): LoadFields => ({ clientId: "", clientName: "", from, to: "", currency: "USD", amount: "", dispatcher: null });

/** What was typed about the dispatcher, as the server takes it, or what is wrong with it. */
function readDispatcher(typed: LoadFields["dispatcher"]): DispatcherInput | null | TextKey {
  if (typed === null) return null;
  const [name, phone] = [typed.name.trim(), typed.phone.trim()];
  if (name === "" && phone === "") return "trip.dispatcher.bad";
  if (phone !== "" && phone.replace(/\D/g, "").length < 9) return "trip.dispatcher.badPhone";
  const fee = typed.fee.trim() === "" ? 0 : dollarsToCents(typed.fee);
  if (fee === null) return "trip.dispatcher.badFee";
  return { ...(name !== "" && { name }), ...(phone !== "" && { phone: fullPhone(phone) }), feeMinor: String(fee) };
}

/** What was typed about a load, or what is wrong with it. */
function readLoad(value: LoadFields, lists: Lists, written: boolean) {
  if (!written) {
    if (value.clientId === "") return "trips.load.badClient" as const;
    if (value.clientId === NEW_CLIENT) {
      const name = value.clientName.trim().replace(/\s+/g, " ");
      if (name.length < 2) return "trip.newClient.bad" as const;
      if (lists.clients.some((client) => client.isActive && client.name.toLowerCase() === name.toLowerCase())) return "trip.newClient.known" as const;
    }
  }
  const [fromCity, toCity] = [value.from.trim(), value.to.trim()];
  if (fromCity.length < 2) return "trip.badFrom" as const;
  if (toCity.length < 2) return "trip.badTo" as const;
  if (fromCity.toLowerCase() === toCity.toLowerCase()) return "trip.sameTowns" as const;
  const amountMinor = parseAmount(value.amount, exponentIn(lists.currencies, value.currency));
  if (amountMinor === null) return "trip.badPrice" as const;
  const dispatcher = readDispatcher(value.dispatcher);
  if (typeof dispatcher === "string") return dispatcher;
  return { fromCity, toCity, currency: value.currency, amountMinor, dispatcher };
}
const clientOf = (value: LoadFields) => (value.clientId === NEW_CLIENT ? { clientName: value.clientName.trim() } : { clientId: Number(value.clientId) });

/** The lists a load is picked from. A town is typed by its name: one that is not on the list is added to it. */
function useLoadLists(currencies: readonly Currency[]): { lists: Lists; cities: readonly City[]; ready: boolean; problem: TextKey | null } {
  const lang = useLang();
  const [clients] = useLoaded(clientsApi.fetch);
  const [cities] = useLoaded(citiesApi.fetch);
  const known = Array.isArray(cities) ? cities : [];
  return {
    lists: { clients: Array.isArray(clients) ? clients : [], towns: known.filter((city) => city.isActive).map((city) => localName(city, lang)), currencies },
    cities: known,
    ready: Array.isArray(clients) && Array.isArray(cities),
    problem: typeof clients === "string" ? clients : typeof cities === "string" ? cities : null,
  };
}

const Problem = ({ text }: { text: TextKey | null }) => {
  const t = useT();
  return text === null ? null : (
    <p className={alertVariants({ variant: "destructive" })} role="alert">
      {t(text)}
    </p>
  );
};

type LoadFormProps = { detail: TripDetail; editing?: Load; currencies: readonly Currency[]; onDone: () => void; onClose: () => void };

/** A load of a trip, a new one or a correction. The ids are made once: sent twice, written once. */
export function LoadForm({ detail, editing, currencies, onDone, onClose }: LoadFormProps) {
  const t = useT();
  const lang = useLang();
  const { lists, ready, problem } = useLoadLists(currencies);
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const last = detail.loads.at(-1);
  const [value, setValue] = useState<LoadFields>(() =>
    editing === undefined
      ? emptyLoad(last === undefined ? t("trip.home") : localName(last.toCity, lang))
      : {
          clientId: String(editing.client.id),
          clientName: "",
          from: localName(editing.fromCity, lang),
          to: localName(editing.toCity, lang),
          currency: editing.currency,
          amount: groupTyped(amountToInput(editing.amountMinor, exponentIn(currencies, editing.currency))),
          dispatcher: editing.dispatcher === null ? null : { name: editing.dispatcher.name, phone: editing.dispatcher.phone === null ? "" : phoneText(editing.dispatcher.phone), fee: editing.dispatcher.feeMinor === "0" ? "" : centsToDollars(Number(editing.dispatcher.feeMinor)) },
        },
  );
  const [loadDate, setLoadDate] = useState(editing?.loadDate ?? detail.today);
  const form = useAsk(JSON.stringify([value, loadDate]), { price: t("trip.check.price"), twin: t("trip.check.twin") });

  const submit = (event: FormEvent) =>
    form.submit(event, (checked) => {
      const load = readLoad(value, lists, editing !== undefined);
      if (typeof load === "string") return load;
      if (loadDate === "" || loadDate > detail.today) return "cash.badDate";
      if (editing === undefined) {
        const twin = detail.loads.some((item) => String(item.client.id) === value.clientId && item.amountMinor === load.amountMinor && item.currency === load.currency && localName(item.toCity, lang).toLowerCase() === load.toCity.toLowerCase());
        if (twin) ask(checked, "twin");
      }
      if (load.amountMinor !== editing?.amountMinor && oddPrice(load.amountMinor, exponentIn(currencies, load.currency), load.currency)) ask(checked, "price");
      const input = { ...load, loadDate, documentId: ids.documentId };
      return (editing === undefined ? addLoad(detail.trip.id, { ...input, ...clientOf(value), id: ids.id }) : changeLoad(editing.id, { ...input, clientId: editing.client.id })).then(onDone);
    });

  return (
    <FormPage plain title={t(editing ? "trips.load.edit" : "trips.load.new")} submitLabel={t(editing ? "common.save" : "trip.load.write")} ask={form} disabled={!ready} onSubmit={submit} onClose={onClose}>
      <LoadFieldset value={value} lists={lists} client={editing?.client.name} onChange={(change) => setValue({ ...value, ...change })} />
      {editing !== undefined && (
        <label className="grid gap-2 text-base font-semibold">
          {t("trips.load.date")}
          <Input type="date" name="loadDate" required max={detail.today} value={loadDate} onChange={(event) => setLoadDate(event.target.value)} />
        </label>
      )}
      <Problem text={problem} />
    </FormPage>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Money for the road

type Sum = { id: string; documentId: string; currency: string; amount: string; from: "desk" | "staff" };
const MOST_SUMS = 4;
const SUM_ORDER = ["USD", "UZS", "KZT", "RUB"];

const sumAfter = (sums: readonly Sum[], currencies: readonly Currency[]): Sum => {
  const active = currencies.filter((item) => item.isActive).map((item) => item.code);
  const next = SUM_ORDER.find((code) => active.includes(code) && !sums.some((sum) => sum.currency === code));
  return { id: newId(), documentId: newId(), currency: next ?? "USD", amount: "", from: sums.at(-1)?.from ?? "staff" };
};

/** Any number of sums, each in its currency: from the desk of who writes it, or handed out by the staff. */
function Sums({ sums, currencies, least, onChange }: { sums: readonly Sum[]; currencies: readonly Currency[]; least: number; onChange: (sums: Sum[]) => void }) {
  const t = useT();
  const active = currencies.filter((item) => item.isActive).map((item) => item.code);
  const put = (id: string, change: Partial<Sum>) => onChange(sums.map((sum) => (sum.id === id ? { ...sum, ...change } : sum)));
  return (
    <>
      {sums.map((sum, index) => (
        <div key={sum.id} className="grid gap-3" data-sum={index}>
          {(sums.length > least || sums.length > 1) && (
            <SectionTitle end={sums.length > least && <Remove onClick={() => onChange(sums.filter((item) => item !== sum))} />}>{sums.length > 1 ? t("trip.advance.of", { number: index + 1 }) : t("trip.advance")}</SectionTitle>
          )}
          <AmountField plain name={`sum${index}`} label={t("cash.field.amount")} currency={sum.currency} currencies={active} onCurrency={(currency) => put(sum.id, { currency })} value={sum.amount} onChange={(amount) => put(sum.id, { amount })} />
          <Choice
            label={t("trip.from")}
            value={sum.from}
            options={[
              { value: "staff", label: t("trip.from.staff") },
              { value: "desk", label: t("trip.from.desk") },
            ]}
            onChange={(from) => put(sum.id, { from })}
          />
        </div>
      ))}
      {sums.length < MOST_SUMS && <AddButton label={t(sums.length === 0 ? "trip.advance" : "trip.advance.more")} action="sum" onClick={() => onChange([...sums, sumAfter(sums, currencies)])} />}
    </>
  );
}

function readSums(sums: readonly Sum[], currencies: readonly Currency[]): RoadMoney[] | TextKey {
  const read: RoadMoney[] = [];
  for (const sum of sums) {
    const amountMinor = parseAmount(sum.amount, exponentIn(currencies, sum.currency));
    if (amountMinor === null) return "trip.badAdvance";
    const money = { id: sum.id, currency: sum.currency, amountMinor };
    read.push(sum.from === "desk" ? { ...money, from: "desk", documentId: sum.documentId } : { ...money, from: "staff" });
  }
  return read;
}

export function GiveForm({ detail, currencies, onDone, onClose }: { detail: TripDetail; currencies: readonly Currency[]; onDone: () => void; onClose: () => void }) {
  const t = useT();
  const [sums, setSums] = useState<Sum[]>(() => [sumAfter([], currencies)]);
  const form = useAsk(JSON.stringify(sums), {});
  const submit = (event: FormEvent) =>
    form.submit(event, () => {
      const read = readSums(sums, currencies);
      return typeof read === "string" ? read : giveForRoad(detail.trip.id, read).then(onDone);
    });
  const held = detail.closing.wallet.balances.map((item) => `${formatAmount(item.amountMinor, exponentIn(currencies, item.currency))}\u{A0}${item.currency}`);
  return (
    <FormPage plain title={t("trip.advance")} submitLabel={t("trip.advance.give")} ask={form} onSubmit={submit} onClose={onClose}>
      <Facts>
        <Fact name={t("trips.detail.driver")}>{detail.trip.driver.name}</Fact>
        <Fact name={t("trip.wallet")}>{held.length === 0 ? t("trip.wallet.empty") : held.join(", ")}</Fact>
      </Facts>
      <Sums sums={sums} currencies={currencies} least={1} onChange={setSums} />
    </FormPage>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The whole trip on one page

const fetchOpen = (): Promise<Trip[]> => fetchTrips({ status: ["in_transit", "created"], limit: 200 }).then((answer) => answer.trips);

export function BuildForm({ truckId, today, nextNumber, currencies, onDone, onClose }: { truckId: number | null; /** By the clock of the server. */ today: string; nextNumber: number | null; currencies: readonly Currency[]; onDone: (trip: Trip) => void; onClose: () => void }) {
  const t = useT();
  const { lists, ready, problem } = useLoadLists(currencies);
  const [trucks] = useLoaded(trucksApi.fetch);
  const [drivers] = useLoaded(driversApi.fetch);
  const [open] = useLoaded(fetchOpen);
  const [ids] = useState(() => ({ id: newId(), documentId: newId() }));
  const [truck, setTruck] = useState(truckId === null ? "" : String(truckId));
  const [driver, setDriver] = useState<string | null>(null);
  const [value, setValue] = useState<LoadFields>(() => emptyLoad(t("trip.home")));
  const [sums, setSums] = useState<Sum[]>([]);
  const form = useAsk(JSON.stringify([truck, driver, value, sums]), { price: t("trip.check.price") });

  // An empty trip of the truck (the next one, opened when its driver came back) is filled; its driver is offered with it.
  const trips = Array.isArray(open) ? open : [];
  const busy = trips.filter((trip) => trip.status === "in_transit" || trip.loadsCount > 0);
  const empty = trips.find((trip) => trip.status === "created" && trip.loadsCount === 0 && String(trip.truck.id) === truck);
  const freeCrew = freeDrivers(Array.isArray(drivers) ? drivers : [], busy);
  const driverId = driver ?? (empty !== undefined && freeCrew.some((item) => item.id === empty.driver.id) ? String(empty.driver.id) : "");
  const number = truck === "" ? null : (empty?.number ?? nextNumber);
  const loaded = ready && Array.isArray(trucks) && Array.isArray(drivers) && Array.isArray(open);

  const submit = (event: FormEvent) =>
    form.submit(event, (checked) => {
      if (truck === "") return "trips.badTruck";
      if (driverId === "") return "trips.badDriver";
      const load = readLoad(value, lists, false);
      if (typeof load === "string") return load;
      const advances = readSums(sums, currencies);
      if (typeof advances === "string") return advances;
      if (oddPrice(load.amountMinor, exponentIn(currencies, load.currency), load.currency)) ask(checked, "price");
      return buildTrip({ truckId: Number(truck), driverId: Number(driverId), load: { ...load, ...clientOf(value), ...ids, loadDate: today }, advances }).then(onDone);
    });

  return (
    <FormPage plain title={number === null ? t("trips.new") : t("trips.title", { number })} submitLabel={t("trip.build")} ask={form} disabled={!loaded} onSubmit={submit} onClose={onClose}>
      <div className="grid grid-cols-2 gap-2.5">
        <Field label={t("trips.field.truck")}>
          <Select name="truckId" aria-label={t("trips.field.truck")} placeholder={t("trip.pick")} value={truck} disabled={!loaded} onChange={setTruck} options={freeTrucks(Array.isArray(trucks) ? trucks : [], busy).map((item) => ({ value: String(item.id), label: item.plate }))} />
        </Field>
        <Field label={t("trips.field.driver")}>
          <Select name="driverId" aria-label={t("trips.field.driver")} placeholder={t("trip.pick")} value={driverId} disabled={!loaded} onChange={setDriver} options={freeCrew.map((item) => ({ value: String(item.id), label: item.name }))} />
        </Field>
      </div>
      <LoadFieldset value={value} lists={lists} onChange={(change) => setValue({ ...value, ...change })} />
      <Sums sums={sums} currencies={currencies} least={0} onChange={setSums} />
      <Problem text={problem ?? [trucks, drivers, open].find((list): list is TextKey => typeof list === "string") ?? null} />
    </FormPage>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The last word

const fetchPaidTrips = (): Promise<Trip[]> => fetchTrips({ status: ["confirmed"], limit: 100 }).then((answer) => answer.trips);

/** The trip is over: what it brought and cost, the salary, what is left. The ids of the two documents are made once. */
export function ConfirmForm({ detail, onDone, onClose }: { detail: TripDetail; onDone: () => void; onClose: () => void }) {
  const t = useT();
  const { trip, totals, closing } = detail;
  const [ids] = useState(() => ({ salaryDocumentId: newId(), revaluationDocumentId: newId() }));
  const [salary, setSalary] = useState(closing.salaryMinor === "0" ? "" : groupTyped(centsToDollars(Number(closing.salaryMinor))));
  const [paid] = useLoaded(fetchPaidTrips);
  const usual = usualSalaries(Array.isArray(paid) ? paid : [], trip.driver.id);
  const cents = salary.trim() === "" ? 0 : dollarsToCents(salary);
  const cost = BigInt(totals.expensesUsdMinor) + BigInt(totals.fxUsdMinor);
  const before = BigInt(totals.incomeUsdMinor) - cost;
  const form = useAsk(salary, { none: t("trip.check.noSalary"), much: t("trip.check.muchSalary") });
  const run = distanceKm(trip);

  const submit = (event: FormEvent) =>
    form.submit(event, (checked) => {
      if (cents === null) return "trips.badSalary";
      if (cents === 0) ask(checked, "none");
      if (BigInt(cents) * 2n > BigInt(totals.incomeUsdMinor)) ask(checked, "much");
      return confirmTrip(trip.id, { ...ids, salaryMinor: String(cents) }).then(onDone);
    });

  const rows: Array<[TextKey, ReactNode]> = [
    ["trip.odometer", trip.odometerStartKm === null || trip.odometerEndKm === null ? "—" : `${grouped(trip.odometerStartKm)} → ${grouped(trip.odometerEndKm)}`],
    ["trip.run", run === null ? "—" : t("trips.km", { value: grouped(run) })],
    ["trip.income", wholeDollars(totals.incomeUsdMinor)],
    ["trip.cost", wholeDollars(cost.toString())],
  ];
  return (
    <FormPage plain title={t("trips.title", { number: trip.number })} submitLabel={t("trips.confirm.action")} ask={form} onSubmit={submit} onClose={onClose}>
      <Facts>
        {rows.map(([name, text]) => (
          <Fact key={name} name={t(name)}>
            {text}
          </Fact>
        ))}
        {closing.waitingProof.count > 0 && (
          <Fact name={t("trip.noProof")}>
            <span className="text-warning">{closing.waitingProof.count}</span>
          </Fact>
        )}
      </Facts>
      <div className="grid gap-2">
        <NumberField plain name="salary" label={t("trip.salary")} aside={usual.last !== null && <Aside>{t("trip.salary.last", { amount: wholeDollars(usual.last) })}</Aside>} value={salary} onChange={setSalary} />
        {usual.offers.length > 0 && (
          <div className="grid auto-cols-fr grid-flow-col gap-2" role="group" aria-label={t("trip.salary")}>
            {usual.offers.map((minor) => (
              <button
                key={minor}
                type="button"
                aria-pressed={cents === Number(minor)}
                className={cn("h-11 cursor-pointer rounded-[14px] border border-input-edge bg-secondary text-[16px] font-semibold tabular-nums", cents === Number(minor) && "border-primary bg-primary text-primary-foreground")}
                onClick={() => setSalary(groupTyped(centsToDollars(Number(minor))))}
              >
                {formatAmount(minor, 2).replace(/\.00$/, "")}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="flex items-baseline justify-between gap-3 px-1" data-left>
        <span className="text-[16px] text-muted-foreground">{t("trip.profit")}</span>
        <b className={cn("text-[24px] tabular-nums", before < BigInt(cents ?? 0) && "text-destructive")}>{wholeDollars((before - BigInt(cents ?? 0)).toString())}</b>
      </div>
    </FormPage>
  );
}
