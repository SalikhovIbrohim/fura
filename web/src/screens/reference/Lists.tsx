import { useEffect, useState, type ComponentProps, type ComponentType, type FormEvent } from "react";
import {
  citiesApi,
  clientsApi,
  suppliersApi,
  driversApi,
  fetchMembers,
  incomeTypesApi,
  TRAILER_TYPES,
  trucksApi,
  type Client,
  type ClientInput,
  type Driver,
  type DriverInput,
  type ListApi,
  type Member,
  type NamedPair,
  type NamedPairInput,
  type TrailerType,
  type Truck,
  type TruckInput,
} from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label, LabelNote } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { centsToDollars, dollarsToCents, formatDollars } from "@/money";
import { changesOf, cleanPhone, linkableMembers, localName, otherName } from "@/reference";
import { useSession } from "@/session";
import { Detail, ListScreen, type RowFormProps } from "./ListScreen";
import { Field, FormFrame, useSubmit } from "./parts";

/** Saves the form of a row: a new row is added, a row that is there gets what was changed (nothing is sent when nothing was). */
async function save<Item extends { id: number }, Input extends object>(
  api: ListApi<Item, Input>,
  item: Item | undefined,
  before: Input | undefined,
  input: Input,
  onSaved: (item: Item) => void,
): Promise<void> {
  if (!item || !before) return onSaved(await api.add(input));
  const change = changesOf(before, input);
  onSaved(change === null ? item : await api.change(item.id, change));
}

export function Trucks() {
  const t = useT();
  return (
    <ListScreen<Truck, TruckInput>
      api={trucksApi}
      lead="reference.trucks.lead"
      addLabel="reference.trucks.add"
      title={(truck) => truck.plate}
      details={(truck) => (
        <>
          <Badge variant="secondary">{t(`reference.trailer.${truck.trailerType}`)}</Badge>
          {truck.tankLiters !== null && <Detail>{t("reference.trucks.tankOf", { liters: truck.tankLiters })}</Detail>}
        </>
      )}
      Form={TruckForm}
    />
  );
}

const text = (value: number | string | null | undefined): string => (value == null ? "" : String(value));
/** A whole number of a field that may stay empty; false when it is not one within the limits. */
const optionalNumber = (typed: string, min: number, max: number): number | null | false => {
  const digits = typed.replace(/\s/g, "");
  if (digits === "") return null;
  return /^\d{1,5}$/.test(digits) && Number(digits) >= min && Number(digits) <= max ? Number(digits) : false;
};

function TruckForm({ item, onSaved }: RowFormProps<Truck>) {
  const t = useT();
  const state = useSubmit();
  const [plate, setPlate] = useState(item?.plate ?? "");
  // Most trailers are tents.
  const [trailerType, setTrailerType] = useState<TrailerType>(item?.trailerType ?? "tent");
  const [fields, setFields] = useState({
    make: text(item?.make),
    year: text(item?.year),
    tankLiters: text(item?.tankLiters),
    fridgeTankLiters: text(item?.fridgeTankLiters),
    normL100km: text(item?.normL100km),
    insuranceUntil: text(item?.insuranceUntil),
    inspectionUntil: text(item?.inspectionUntil),
  });
  type FieldName = keyof typeof fields;
  const set = (name: FieldName) => (event: { target: { value: string } }) => setFields((was) => ({ ...was, [name]: event.target.value }));

  const submit = (event: FormEvent) =>
    state.submit(event, () => {
      const cleanPlate = plate.trim();
      if (cleanPlate === "") return "reference.trucks.badPlate";
      const [year, tankLiters, normL100km] = [optionalNumber(fields.year, 1980, 2100), optionalNumber(fields.tankLiters, 1, 5000), optionalNumber(fields.normL100km, 1, 200)];
      // A tent has no refrigerator, whatever was typed before the trailer was changed.
      const fridgeTankLiters = trailerType === "ref" ? optionalNumber(fields.fridgeTankLiters, 1, 1000) : null;
      if (year === false) return "reference.trucks.badYear";
      if (tankLiters === false || fridgeTankLiters === false) return "reference.trucks.badTank";
      if (normL100km === false) return "reference.trucks.badNorm";
      const input = { plate: cleanPlate, trailerType, make: fields.make.trim() || null, year, tankLiters, fridgeTankLiters, normL100km, insuranceUntil: fields.insuranceUntil || null, inspectionUntil: fields.inspectionUntil || null };
      const before = item && {
        plate: item.plate,
        trailerType: item.trailerType,
        make: item.make,
        year: item.year,
        tankLiters: item.tankLiters,
        fridgeTankLiters: item.fridgeTankLiters,
        normL100km: item.normL100km,
        insuranceUntil: item.insuranceUntil,
        inspectionUntil: item.inspectionUntil,
      };
      return save(trucksApi, item, before, input, onSaved);
    });

  const field = (name: FieldName, label: TextKey, more: ComponentProps<typeof Input>) => (
    <Label className="min-w-0 content-start">
      {t(label)}
      <Input name={name} autoComplete="off" enterKeyHint="done" value={fields[name]} onChange={set(name)} {...more} />
    </Label>
  );
  const whole = { inputMode: "numeric", maxLength: 5 } as const;
  return (
    <FormFrame
      title={t(item ? "reference.trucks.edit" : "reference.trucks.new")}
      submitLabel={t(item ? "common.save" : "reference.add.submit")}
      state={state}
      onSubmit={submit}
    >
      <Label>
        {t("reference.trucks.plate")}
        <Input name="plate" autoComplete="off" autoCapitalize="characters" enterKeyHint="done" maxLength={20} required value={plate} onChange={(event) => setPlate(event.target.value)} />
      </Label>
      <Field label={t("reference.trucks.trailer")}>
        <Select
          aria-label={t("reference.trucks.trailer")}
          value={trailerType}
          onChange={(next) => setTrailerType(next as TrailerType)}
          options={TRAILER_TYPES.map((type) => ({ value: type, label: t(`reference.trailer.${type}`) }))}
        />
      </Field>
      <div className="grid grid-cols-2 items-end gap-3">
        {field("make", "reference.trucks.make", { maxLength: 40, placeholder: "DAF XF" })}
        {field("year", "truck.year", { ...whole, maxLength: 4 })}
        {field("tankLiters", "reference.trucks.tank", whole)}
        {field("normL100km", "truck.norm", { ...whole, maxLength: 3 })}
        {trailerType === "ref" && field("fridgeTankLiters", "truck.fridge", whole)}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
        {field("insuranceUntil", "reference.trucks.insurance", { type: "date" })}
        {field("inspectionUntil", "reference.trucks.inspection", { type: "date" })}
      </div>
    </FormFrame>
  );
}

export function Drivers() {
  const t = useT();
  return (
    <ListScreen<Driver, DriverInput>
      api={driversApi}
      lead="reference.drivers.lead"
      addLabel="reference.drivers.add"
      title={(driver) => driver.name}
      details={(driver) => (
        <>
          {driver.phone && <Detail>{driver.phone}</Detail>}
          <Detail>{t("reference.drivers.salaryOf", { amount: formatDollars(driver.defaultSalaryMinor) })}</Detail>
          {driver.userName !== null && <Detail>{t("reference.drivers.accountOf", { name: driver.userName })}</Detail>}
        </>
      )}
      Form={DriverForm}
    />
  );
}

function DriverForm({ item, items, onSaved }: RowFormProps<Driver>) {
  const t = useT();
  const { lost } = useSession();
  const state = useSubmit();
  const [name, setName] = useState(item?.name ?? "");
  const [phone, setPhone] = useState(item?.phone ?? "");
  const [salary, setSalary] = useState(item ? centsToDollars(item.defaultSalaryMinor) : "");
  // The member's id as the list keeps it: "" is "not linked".
  const [userId, setUserId] = useState(item?.userId == null ? "" : String(item.userId));
  // The people the card can be linked to: read when the window opens. null: loading; false: did not load.
  const [members, setMembers] = useState<Member[] | null | false>(null);
  useEffect(() => {
    fetchMembers().then(setMembers, (error: unknown) => {
      if (!lost(error)) setMembers(false);
    });
  }, [lost]);

  const accounts = Array.isArray(members) ? linkableMembers(members, items, item?.id ?? null) : [];
  const options = [
    { value: "", label: t("reference.drivers.accountNone") },
    ...accounts.map((member) => ({ value: String(member.userId), label: member.name })),
    // Until the people are read, the account the card has is the one line there is.
    ...(item?.userId != null && !accounts.some((member) => member.userId === item.userId) ? [{ value: String(item.userId), label: item.userName ?? "" }] : []),
  ];

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const cleanName = name.trim();
      if (cleanName === "") return "people.badName";
      const cleaned = cleanPhone(phone);
      if (cleaned === false) return "reference.badPhone";
      // No salary typed is no salary: zero.
      const cents = salary.trim() === "" ? 0 : dollarsToCents(salary);
      if (cents === null) return "reference.drivers.badSalary";
      const before = item && { name: item.name, phone: item.phone, defaultSalaryMinor: item.defaultSalaryMinor, userId: item.userId };
      return save(driversApi, item, before, { name: cleanName, phone: cleaned, defaultSalaryMinor: cents, userId: userId === "" ? null : Number(userId) }, onSaved);
    });

  return (
    <FormFrame
      title={t(item ? "reference.drivers.edit" : "reference.drivers.new")}
      submitLabel={t(item ? "common.save" : "reference.add.submit")}
      state={state}
      onSubmit={submit}
    >
      <Label>
        {t("reference.field.name")}
        <Input name="name" autoComplete="off" enterKeyHint="next" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <PhoneField value={phone} onChange={setPhone} />
      <Label>
        {t("reference.drivers.salary")}
        <Input name="salary" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={16} value={salary} onChange={(event) => setSalary(event.target.value)} />
        <span className="text-sm font-normal text-muted-foreground">{t("reference.drivers.salaryHint")}</span>
      </Label>
      <Field label={t("reference.drivers.account")} hint={t("reference.drivers.accountHint")}>
        <Select aria-label={t("reference.drivers.account")} value={userId} onChange={setUserId} options={options} disabled={members === null} />
      </Field>
      {members === false && (
        <p className={alertVariants({ variant: "warning" })} role="status">
          {t("reference.drivers.membersFailed")}
        </p>
      )}
    </FormFrame>
  );
}

function PhoneField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useT();
  return (
    <Label>
      <span>
        {t("reference.field.phone")} <LabelNote>{t("reference.field.optional")}</LabelNote>
      </span>
      <Input name="phone" type="tel" inputMode="tel" autoComplete="off" enterKeyHint="next" maxLength={32} value={value} onChange={(event) => onChange(event.target.value)} />
    </Label>
  );
}

export function Clients() {
  return (
    <ListScreen<Client, ClientInput>
      api={clientsApi}
      lead="reference.clients.lead"
      addLabel="reference.clients.add"
      title={(client) => client.name}
      details={(client) => client.phone && <Detail>{client.phone}</Detail>}
      Form={ClientForm}
    />
  );
}

export function Suppliers() {
  return (
    <ListScreen<Client, ClientInput>
      api={suppliersApi}
      lead="reference.suppliers.lead"
      addLabel="reference.suppliers.add"
      title={(supplier) => supplier.name}
      details={(supplier) => supplier.phone && <Detail>{supplier.phone}</Detail>}
      Form={SupplierForm}
    />
  );
}

const ClientForm = (props: RowFormProps<Client>) => <PartyForm {...props} api={clientsApi} texts={{ new: "reference.clients.new", edit: "reference.clients.edit" }} />;
const SupplierForm = (props: RowFormProps<Client>) => <PartyForm {...props} api={suppliersApi} texts={{ new: "reference.suppliers.new", edit: "reference.suppliers.edit" }} />;

/** The form of a row that is a name and a phone: a client, an intermediary. */
function PartyForm({ item, onSaved, api, texts }: RowFormProps<Client> & { api: typeof clientsApi; texts: { new: TextKey; edit: TextKey } }) {
  const t = useT();
  const state = useSubmit();
  const [name, setName] = useState(item?.name ?? "");
  const [phone, setPhone] = useState(item?.phone ?? "");

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const cleanName = name.trim();
      if (cleanName === "") return "reference.badName";
      const cleaned = cleanPhone(phone);
      if (cleaned === false) return "reference.badPhone";
      return save(api, item, item && { name: item.name, phone: item.phone }, { name: cleanName, phone: cleaned }, onSaved);
    });

  return (
    <FormFrame
      title={t(item ? texts.edit : texts.new)}
      submitLabel={t(item ? "common.save" : "reference.add.submit")}
      state={state}
      onSubmit={submit}
    >
      <Label>
        {t("reference.field.title")}
        <Input name="name" autoComplete="off" enterKeyHint="next" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <PhoneField value={phone} onChange={setPhone} />
    </FormFrame>
  );
}

/** The words of a list whose rows are named in both languages. */
type PairTexts = { lead: TextKey; add: TextKey; new: TextKey; edit: TextKey };

/** A list whose rows are a name in Russian and a name in Uzbek: the cities, the income types. `Form` is its `PairForm`. */
function PairList({ api, texts, Form }: { api: ListApi<NamedPair, NamedPairInput>; texts: PairTexts; Form: ComponentType<RowFormProps<NamedPair>> }) {
  const lang = useLang();
  return (
    <ListScreen<NamedPair, NamedPairInput>
      api={api}
      lead={texts.lead}
      addLabel={texts.add}
      title={(item) => localName(item, lang)}
      details={(item) => otherName(item, lang) !== localName(item, lang) && <Detail>{otherName(item, lang)}</Detail>}
      Form={Form}
    />
  );
}

/** The two names of a row, each in its language. Shared with the form of a category. */
export function PairFields({ nameRu, nameUz, onRu, onUz }: { nameRu: string; nameUz: string; onRu: (value: string) => void; onUz: (value: string) => void }) {
  const t = useT();
  return (
    <>
      <Label>
        {t("reference.field.nameRu")}
        <Input name="nameRu" lang="ru" autoComplete="off" enterKeyHint="next" maxLength={100} required value={nameRu} onChange={(event) => onRu(event.target.value)} />
      </Label>
      <Label>
        {t("reference.field.nameUz")}
        <Input name="nameUz" lang="uz" autoComplete="off" enterKeyHint="done" maxLength={100} required value={nameUz} onChange={(event) => onUz(event.target.value)} />
      </Label>
    </>
  );
}

function PairForm({ item, onSaved, api, texts }: RowFormProps<NamedPair> & { api: ListApi<NamedPair, NamedPairInput>; texts: PairTexts }) {
  const t = useT();
  const state = useSubmit();
  const [nameRu, setNameRu] = useState(item?.nameRu ?? "");
  const [nameUz, setNameUz] = useState(item?.nameUz ?? "");

  const submit = (event: FormEvent) =>
    state.submit(event, () => {
      const input = { nameRu: nameRu.trim(), nameUz: nameUz.trim() };
      if (input.nameRu === "" || input.nameUz === "") return "reference.badName";
      return save(api, item, item && { nameRu: item.nameRu, nameUz: item.nameUz }, input, onSaved);
    });

  return (
    <FormFrame title={t(item ? texts.edit : texts.new)} submitLabel={t(item ? "common.save" : "reference.add.submit")} state={state} onSubmit={submit}>
      <PairFields nameRu={nameRu} nameUz={nameUz} onRu={setNameRu} onUz={setNameUz} />
    </FormFrame>
  );
}

const CITY_TEXTS: PairTexts = { lead: "reference.cities.lead", add: "reference.cities.add", new: "reference.cities.new", edit: "reference.cities.edit" };
const INCOME_TYPE_TEXTS: PairTexts = {
  lead: "reference.incomeTypes.lead",
  add: "reference.incomeTypes.add",
  new: "reference.incomeTypes.new",
  edit: "reference.incomeTypes.edit",
};

// Each form is one component for the life of the page: made anew at every drawing, it would lose what was typed.
const CityForm = (props: RowFormProps<NamedPair>) => <PairForm {...props} api={citiesApi} texts={CITY_TEXTS} />;
const IncomeTypeForm = (props: RowFormProps<NamedPair>) => <PairForm {...props} api={incomeTypesApi} texts={INCOME_TYPE_TEXTS} />;

export const Cities = () => <PairList api={citiesApi} texts={CITY_TEXTS} Form={CityForm} />;
export const IncomeTypes = () => <PairList api={incomeTypesApi} texts={INCOME_TYPE_TEXTS} Form={IncomeTypeForm} />;
