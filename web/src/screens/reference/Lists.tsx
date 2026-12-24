import { useState, type ComponentProps, type ComponentType, type FormEvent, type ReactNode } from "react";
import {
  citiesApi,
  clientsApi,
  suppliersApi,
  incomeTypesApi,
  trucksApi,
  type Client,
  type ClientInput,
  type ListApi,
  type NamedPair,
  type NamedPairInput,
  type TrailerType,
  type Truck,
  type TruckInput,
} from "@/api";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cleanPhone, localName, otherName } from "@/reference";
import { phoneText } from "@/trips";
import { Choice, FormPage, useAsk } from "../driver/parts";
import { askTwin, InUse, ListScreen, saveRow, type RowFormProps } from "./ListScreen";

export function Trucks() {
  const t = useT();
  return (
    <ListScreen<Truck, TruckInput>
      api={trucksApi}
      addLabel="reference.trucks.add"
      title={(truck) => truck.plate}
      aside={(truck) => truck.make}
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

function TruckForm({ item, items, onSaved, onClose }: RowFormProps<Truck>) {
  const t = useT();
  const [isActive, setIsActive] = useState(item?.isActive ?? true);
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

  const form = useAsk([plate, trailerType, isActive, ...Object.values(fields)].join("|"), {});
  const submit = (event: FormEvent) =>
    form.submit(event, (): TextKey | Promise<void> => {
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
      return saveRow(trucksApi, item, before, input, isActive, onSaved);
    });

  const field = (name: FieldName, label: TextKey, more: ComponentProps<typeof Input>) => (
    <Label className="min-w-0 content-start">
      {t(label)}
      <Input name={name} autoComplete="off" enterKeyHint="done" value={fields[name]} onChange={set(name)} {...more} />
    </Label>
  );
  const whole = { inputMode: "numeric", maxLength: 5 } as const;
  return (
    <FormPage plain title={t(item ? "reference.trucks.edit" : "reference.trucks.new")} submitLabel={t(item ? "common.save" : "reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <Label>
        {t("reference.trucks.plate")}
        <Input name="plate" autoComplete="off" autoCapitalize="characters" enterKeyHint="done" maxLength={20} required value={plate} onChange={(event) => setPlate(event.target.value)} />
      </Label>
      <Choice
        label={t("reference.trucks.trailer")}
        value={trailerType}
        options={[
          { value: "tent", label: t("reference.trailer.tent") },
          { value: "ref", label: t("reference.trailer.ref") },
        ]}
        onChange={setTrailerType}
      />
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
      {item && <InUse value={isActive} onChange={setIsActive} />}
    </FormPage>
  );
}

export function PhoneField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useT();
  return (
    <Label>
      {t("reference.field.phone")}
      <Input name="phone" type="tel" inputMode="tel" autoComplete="off" enterKeyHint="next" maxLength={32} value={value} onChange={(event) => onChange(event.target.value)} />
    </Label>
  );
}

export function Clients() {
  return (
    <ListScreen<Client, ClientInput>
      api={clientsApi}
      addLabel="reference.clients.add"
      title={(client) => client.name}
      end={(client) => client.phone && <span className="text-[14px] font-normal text-muted-foreground">{phoneText(client.phone)}</span>}
      Form={ClientForm}
    />
  );
}

export function Suppliers() {
  return (
    <ListScreen<Client, ClientInput>
      api={suppliersApi}
      addLabel="reference.suppliers.add"
      title={(supplier) => supplier.name}
      end={(supplier) => supplier.phone && <span className="text-[14px] font-normal text-muted-foreground">{phoneText(supplier.phone)}</span>}
      Form={SupplierForm}
    />
  );
}

const ClientForm = (props: RowFormProps<Client>) => <PartyForm {...props} api={clientsApi} texts={{ new: "reference.clients.new", edit: "reference.clients.edit" }} />;
const SupplierForm = (props: RowFormProps<Client>) => <PartyForm {...props} api={suppliersApi} texts={{ new: "reference.suppliers.new", edit: "reference.suppliers.edit" }} />;

/** The form of a row that is a name and a phone: a client, an intermediary. */
function PartyForm({ item, items, onSaved, onClose, api, texts }: RowFormProps<Client> & { api: typeof clientsApi; texts: { new: TextKey; edit: TextKey } }) {
  const t = useT();
  const [isActive, setIsActive] = useState(item?.isActive ?? true);
  const [name, setName] = useState(item?.name ?? "");
  const [phone, setPhone] = useState(item?.phone ?? "");

  const form = useAsk([name, phone, isActive].join("|"), { twin: t("adm.twin") });
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      const cleanName = name.trim();
      if (cleanName === "") return "reference.badName";
      const cleaned = cleanPhone(phone);
      if (cleaned === false) return "reference.badPhone";
      return (async () => {
        askTwin(items, (row) => row.name, cleanName, item?.id, checked);
        await saveRow(api, item, item && { name: item.name, phone: item.phone }, { name: cleanName, phone: cleaned }, isActive, onSaved);
      })();
    });

  return (
    <FormPage plain title={t(item ? texts.edit : texts.new)} submitLabel={t(item ? "common.save" : "reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <Label>
        {t("reference.field.title")}
        <Input name="name" autoComplete="off" enterKeyHint="next" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <PhoneField value={phone} onChange={setPhone} />
      {item && <InUse value={isActive} onChange={setIsActive} />}
    </FormPage>
  );
}

/** The words of a list whose rows are named in both languages. */
type PairTexts = { add: TextKey; new: TextKey; edit: TextKey };

/** A list whose rows are a name in Russian and a name in Uzbek: the cities, the income types. `Form` is its `PairForm`. */
function PairList({ api, texts, Form }: { api: ListApi<NamedPair, NamedPairInput>; texts: PairTexts; Form: ComponentType<RowFormProps<NamedPair>> }) {
  const lang = useLang();
  return (
    <ListScreen<NamedPair, NamedPairInput>
      api={api}
      addLabel={texts.add}
      title={(item) => localName(item, lang)}
      aside={(item) => otherName(item, lang) !== localName(item, lang) && otherName(item, lang)}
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

function PairForm({ item, items, onSaved, onClose, api, texts }: RowFormProps<NamedPair> & { api: ListApi<NamedPair, NamedPairInput>; texts: PairTexts }) {
  const t = useT();
  const [isActive, setIsActive] = useState(item?.isActive ?? true);
  const [nameRu, setNameRu] = useState(item?.nameRu ?? "");
  const [nameUz, setNameUz] = useState(item?.nameUz ?? "");

  const form = useAsk([nameRu, nameUz, isActive].join("|"), { twin: t("adm.twin") });
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      const input = { nameRu: nameRu.trim(), nameUz: nameUz.trim() };
      if (input.nameRu === "" || input.nameUz === "") return "reference.badName";
      return (async () => {
        askTwin(items, (row) => row.nameRu, input.nameRu, item?.id, checked);
        await saveRow(api, item, item && { nameRu: item.nameRu, nameUz: item.nameUz }, input, isActive, onSaved);
      })();
    });

  return (
    <FormPage plain title={t(item ? texts.edit : texts.new)} submitLabel={t(item ? "common.save" : "reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <PairFields nameRu={nameRu} nameUz={nameUz} onRu={setNameRu} onUz={setNameUz} />
      {item && <InUse value={isActive} onChange={setIsActive} />}
    </FormPage>
  );
}

const CITY_TEXTS: PairTexts = { add: "reference.cities.add", new: "reference.cities.new", edit: "reference.cities.edit" };
const INCOME_TYPE_TEXTS: PairTexts = {
  add: "reference.incomeTypes.add",
  new: "reference.incomeTypes.new",
  edit: "reference.incomeTypes.edit",
};

// Each form is one component for the life of the page: made anew at every drawing, it would lose what was typed.
const CityForm = (props: RowFormProps<NamedPair>) => <PairForm {...props} api={citiesApi} texts={CITY_TEXTS} />;
const IncomeTypeForm = (props: RowFormProps<NamedPair>) => <PairForm {...props} api={incomeTypesApi} texts={INCOME_TYPE_TEXTS} />;

export const Cities = () => <PairList api={citiesApi} texts={CITY_TEXTS} Form={CityForm} />;
export const IncomeTypes = () => <PairList api={incomeTypesApi} texts={INCOME_TYPE_TEXTS} Form={IncomeTypeForm} />;
