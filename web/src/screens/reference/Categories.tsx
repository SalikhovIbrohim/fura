import { useState, type FormEvent } from "react";
import {
  addCategory,
  ApiError,
  COUNTRIES,
  changeCategory,
  errorTextKey,
  fetchCategories,
  PROOFS,
  DRIVER_MODES,
  type DriverMode,
  type Category,
  type CategoryInput,
  type CategoryNode,
  type CategorySettings,
  type Country,
  type Proof,
} from "@/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { changesOf, countrySwitch, localName, offeredIn, sameName, settingsProblem, withCategory } from "@/reference";
import { useSession } from "@/session";
import { COUNTRY_NAME, FormPage, useAsk, Window } from "../driver/parts";
import { AdminHead, Head, Quiet } from "../admin/parts";
import { column, Dock, Row, Rows, SectionTitle } from "../owner/parts";
import { InUse } from "./ListScreen";
import { PairFields } from "./Lists";
import { Field, listClass, LoadState, useLoaded } from "./parts";

/** What a new category starts with: a driver's and an owner's expense of a trip, no proof. The server's own defaults. */
const NEW_SETTINGS: CategorySettings = {
  allowDriver: true,
  allowOwner: true,
  scopeTrip: true,
  scopeTruck: false,
  scopeCompany: false,
  proof: "none",
  hasFuelFields: false,
  hasLoadField: false,
  driverMode: "wallet",
  countries: [],
  noteRequired: false,
};

const settingsOf = (category: CategorySettings): CategorySettings => ({
  allowDriver: category.allowDriver,
  allowOwner: category.allowOwner,
  scopeTrip: category.scopeTrip,
  scopeTruck: category.scopeTruck,
  scopeCompany: category.scopeCompany,
  proof: category.proof,
  hasFuelFields: category.hasFuelFields,
  hasLoadField: category.hasLoadField,
  driverMode: category.driverMode,
  countries: category.countries,
  noteRequired: category.noteRequired,
});

/** The check boxes of the settings, by group, each with its words. */
const WHO = [
  ["allowDriver", "role.driver"],
  ["allowOwner", "role.owner"],
] as const satisfies ReadonlyArray<readonly [keyof CategorySettings, TextKey]>;
const SCOPES = [
  ["scopeTrip", "reference.scope.trip"],
  ["scopeTruck", "reference.scope.truck"],
  ["scopeCompany", "reference.scope.company"],
] as const satisfies ReadonlyArray<readonly [keyof CategorySettings, TextKey]>;
const EXTRAS = [
  ["hasFuelFields", "reference.categories.fuel"],
  ["hasLoadField", "reference.categories.load"],
  ["noteRequired", "reference.categories.noteRequired"],
] as const satisfies ReadonlyArray<readonly [keyof CategorySettings, TextKey]>;

/** Where a category is picked: by a driver in one country, or by the office and the owner for a trip, a truck, the company. */
type Group = Country | "trip" | "truck" | "company";
const OFFICE = [
  ["trip", "scopeTrip", "adm.cats.trip"],
  ["truck", "scopeTruck", "adm.cats.truck"],
  ["company", "scopeCompany", "adm.cats.company"],
] as const;
const isCountry = (group: Group): group is Country => (COUNTRIES as readonly string[]).includes(group);
const scopeOf = (group: Group) => OFFICE.find(([key]) => key === group)?.[1];

/** Whether a category is among those of the group, whether or not it is in use. */
const belongs = (category: Category, group: Group): boolean => (isCountry(group) ? category.allowDriver : category.allowOwner && category[scopeOf(group)!]);
/** Whether it is offered there now. */
const offered = (category: Category, group: Group): boolean => category.isActive && belongs(category, group) && (!isCountry(group) || offeredIn(category, group));

/** What is picked in the forms: a category without subcategories, or each of them with the name of its category. The salary and what the system writes by itself are nobody's. */
const leavesOf = (tree: readonly CategoryNode[]): Array<{ category: Category; parent?: CategoryNode }> =>
  tree.flatMap((node): Array<{ category: Category; parent?: CategoryNode }> => (node.subcategories.length === 0 ? [{ category: node }] : node.subcategories.map((category) => ({ category, parent: node })))).filter(({ category }) => category.systemCode === null || category.systemCode === "other");

type View = null | { group: Group } | { all: true } | { parent: number };
type Editing = null | { category?: Category; parent?: CategoryNode; group?: Group };

/** The expense categories by who picks them and where; a group opens to its categories, each with its switch. */
export function Categories() {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [tree, setTree, reload] = useLoaded(fetchCategories);
  const [view, setView] = useState<View>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [switching, setSwitching] = useState<number | null>(null);
  const nodes = Array.isArray(tree) ? tree : null;
  const leaves = nodes === null ? [] : leavesOf(nodes);

  const put = (category: Category) => setTree((current) => (Array.isArray(current) ? withCategory(current, category) : current));
  function saved(category: Category, added: boolean) {
    put(category);
    setEditing(null);
    toast(added ? t("reference.added", { name: localName(category, lang) }) : t("reference.saved"));
  }

  async function toggle(category: Category, group: Group, on: boolean) {
    if (switching !== null) return;
    setSwitching(category.id);
    try {
      put(await changeCategory(category.id, isCountry(group) ? countrySwitch(category, group, on) : { isActive: on }));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setSwitching(null);
    }
  }

  const nameOfGroup = (group: Group) => t(isCountry(group) ? COUNTRY_NAME[group] : OFFICE.find(([key]) => key === group)![2]);
  const row = (group: Group) => <Row key={group} data-group={group} title={nameOfGroup(group)} end={<Quiet>{leaves.filter(({ category }) => offered(category, group)).length}</Quiet>} onClick={() => setView({ group })} />;
  const form = (
    <Window page open={editing !== null} onClose={() => setEditing(null)}>
      {editing && nodes !== null && <CategoryForm {...editing} siblings={editing.parent ? editing.parent.subcategories : nodes} onSaved={(category) => saved(category, editing.category === undefined)} onClose={() => setEditing(null)} />}
    </Window>
  );

  const parent = view !== null && "parent" in view ? nodes?.find((node) => node.id === view.parent) : undefined;
  if (parent) {
    return (
      <div className={column}>
        <Head title={localName(parent, lang)} onBack={() => setView({ all: true })} />
        {parent.subcategories.length > 0 && (
          <Rows>
            {parent.subcategories.map((category) => (
              <Row key={category.id} data-category={category.id} title={localName(category, lang)} end={category.isActive ? undefined : <Quiet>{t("adm.off")}</Quiet>} onClick={() => setEditing({ category, parent })} />
            ))}
          </Rows>
        )}
        <Button type="button" variant="outline" size="lg" data-action="edit" onClick={() => setEditing({ category: parent })}>
          {t("adm.edit")}
        </Button>
        <Dock label={t("reference.categories.addSub")} onClick={() => setEditing({ parent })} data-action="add" />
        {form}
      </div>
    );
  }
  if (view !== null && nodes !== null && !("parent" in view)) {
    const back = () => setView(null);
    return (
      <div className={column}>
        <Head title={"group" in view ? nameOfGroup(view.group) : t("adm.cats.all")} onBack={back} />
        {"group" in view ? (
          <ul className={listClass}>
            {leaves
              .filter(({ category }) => belongs(category, view.group))
              .sort((a, b) => Number(offered(b.category, view.group)) - Number(offered(a.category, view.group)))
              .map(({ category, parent }) => (
                <li key={category.id} className="flex min-h-[48px] items-center gap-3 pr-4" data-category={category.id}>
                  <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 py-3 pl-4 text-left text-[15.5px] -outline-offset-2" onClick={() => setEditing({ category, parent })}>
                    <span className={cn("min-w-0 truncate font-medium", !offered(category, view.group) && "text-muted-foreground")}>{localName(category, lang)}</span>
                    {parent && <span className="flex-none truncate text-[13px] text-muted-foreground">{localName(parent, lang)}</span>}
                  </button>
                  <Switch
                    checked={offered(category, view.group)}
                    disabled={switching !== null || category.systemCode !== null}
                    aria-label={t("reference.activeOf", { name: localName(category, lang) })}
                    onCheckedChange={(on) => void toggle(category, view.group, on)}
                  />
                </li>
              ))}
          </ul>
        ) : (
          <Rows>
            {nodes.map((category) => (
              <Row
                key={category.id}
                data-category={category.id}
                title={localName(category, lang)}
                aside={category.systemCode === null ? undefined : t("adm.cats.system")}
                end={category.isActive ? category.subcategories.length > 0 && <Quiet>{category.subcategories.length}</Quiet> : <Quiet>{t("adm.off")}</Quiet>}
                onClick={() => (category.systemCode === null ? setView({ parent: category.id }) : setEditing({ category }))}
              />
            ))}
          </Rows>
        )}
        <Dock label={t("reference.categories.add")} onClick={() => setEditing("group" in view ? { group: view.group } : {})} data-action="add" />
        {form}
      </div>
    );
  }

  return (
    <div className={column}>
      <AdminHead />
      <LoadState value={tree} onRetry={reload} />
      {nodes !== null && (
        <>
          <SectionTitle>{t("adm.cats.driver")}</SectionTitle>
          <Rows label={t("adm.cats.driver")}>{COUNTRIES.map(row)}</Rows>
          <SectionTitle>{t("adm.cats.office")}</SectionTitle>
          <Rows label={t("adm.cats.office")}>{OFFICE.map(([key]) => row(key))}</Rows>
          <Rows>
            <Row data-group="all" title={t("adm.cats.all")} end={<Quiet>{nodes.length}</Quiet>} onClick={() => setView({ all: true })} />
          </Rows>
        </>
      )}
      {form}
    </div>
  );
}

const presetOf = (group: Group | undefined): CategorySettings => {
  if (group === undefined) return NEW_SETTINGS;
  if (isCountry(group)) return { ...NEW_SETTINGS, allowOwner: false, countries: [group] };
  return { ...NEW_SETTINGS, allowDriver: false, scopeTrip: group === "trip", scopeTruck: group === "truck", scopeCompany: group === "company" };
};

/**
 * The form of a category. A new one asks for its names alone: the rest follows from the group it is added to (or from
 * its category), and is one press away. The name in Uzbek may stay empty: it is then the Russian one.
 */
function CategoryForm({ category, parent, group, siblings, onSaved, onClose }: { category?: Category; parent?: CategoryNode; group?: Group; siblings: readonly Category[]; onSaved: (category: Category) => void; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const [nameRu, setNameRu] = useState(category?.nameRu ?? "");
  const [nameUz, setNameUz] = useState(category?.nameUz ?? "");
  const [isActive, setIsActive] = useState(category?.isActive ?? true);
  const [settings, setSettings] = useState<CategorySettings>(settingsOf(category ?? parent ?? presetOf(group)));
  const [more, setMore] = useState(false);
  const systemCode = category?.systemCode ?? null;
  const form = useAsk(JSON.stringify([nameRu, nameUz, isActive, settings]), { twin: t("adm.twin") });

  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      const input: CategoryInput = { nameRu: nameRu.trim(), nameUz: nameUz.trim() || nameRu.trim(), ...settings };
      if (input.nameRu === "") return "reference.badName";
      const problem = settingsProblem(settings, systemCode);
      if (problem === "scope") return "reference.categories.badScope";
      if (problem === "who") return "reference.categories.badWho";
      return (async () => {
        if (!checked && siblings.some((item) => item.id !== category?.id && sameName(item.nameRu, input.nameRu))) throw new ApiError("check", 409, ["twin"]);
        if (!category) return onSaved(await addCategory(parent ? { ...input, parentId: parent.id } : input));
        const change = { ...changesOf<CategoryInput>({ nameRu: category.nameRu, nameUz: category.nameUz, ...settingsOf(category) }, input), ...(isActive !== category.isActive && { isActive }) };
        onSaved(Object.keys(change).length === 0 ? category : await changeCategory(category.id, change));
      })();
    });

  const boxes = (names: ReadonlyArray<readonly [keyof CategorySettings, TextKey]>) =>
    names.map(([name, key]) => (
      <label key={name} className="flex min-h-11 cursor-pointer items-center gap-3 text-base font-normal">
        <Checkbox name={name} checked={settings[name] === true} onChange={(event) => setSettings((current) => ({ ...current, [name]: event.target.checked }))} />
        {t(key)}
      </label>
    ));

  return (
    <FormPage plain title={category ? localName(category, lang) : t(parent ? "reference.categories.newSub" : "reference.categories.new")} submitLabel={t(category ? "common.save" : "reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <PairFields nameRu={nameRu} nameUz={nameUz} onRu={setNameRu} onUz={setNameUz} />
      {category && systemCode === null && <InUse value={isActive} onChange={setIsActive} />}
      {!more ? (
        <Rows>
          <Row title={t("adm.cats.more")} onClick={() => setMore(true)} data-more="settings" />
        </Rows>
      ) : (
        <>
          <Field group label={t("reference.categories.who")}>
            <div className="grid">{boxes(WHO)}</div>
          </Field>
          <Field group label={t("reference.categories.scope")}>
            <div className="grid">{boxes(SCOPES)}</div>
          </Field>
          <Field label={t("reference.categories.proof")}>
            <Select
              aria-label={t("reference.categories.proof")}
              value={settings.proof}
              onChange={(next) => setSettings((current) => ({ ...current, proof: next as Proof }))}
              options={PROOFS.map((proof) => ({ value: proof, label: t(`reference.proof.${proof}`) }))}
            />
          </Field>
          <Field group label={t("reference.categories.extra")}>
            <div className="grid">{boxes(EXTRAS)}</div>
          </Field>
          {/* The driver's list follows the country he is in; nothing ticked means everywhere. */}
          {settings.allowDriver && (
            <Field group label={t("reference.categories.countries")} hint={t("reference.categories.countriesHint")}>
              <div className="grid grid-cols-2 gap-x-3">
                {COUNTRIES.map((country) => (
                  <label key={country} className="flex min-h-11 cursor-pointer items-center gap-3 text-base font-normal">
                    <Checkbox
                      name={`country.${country}`}
                      checked={settings.countries.includes(country)}
                      onChange={(event) => setSettings((current) => ({ ...current, countries: COUNTRIES.filter((item) => (item === country ? event.target.checked : current.countries.includes(item))) }))}
                    />
                    {t(COUNTRY_NAME[country])}
                  </label>
                ))}
              </div>
            </Field>
          )}
          <Field label={t("category.driverMode")}>
            <Select
              aria-label={t("category.driverMode")}
              value={settings.driverMode}
              onChange={(next) => setSettings((current) => ({ ...current, driverMode: next as DriverMode }))}
              options={DRIVER_MODES.map((mode) => ({ value: mode, label: t(`category.driverMode.${mode}`) }))}
            />
          </Field>
        </>
      )}
    </FormPage>
  );
}
