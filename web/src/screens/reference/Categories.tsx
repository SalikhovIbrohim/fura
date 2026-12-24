import { useId, useState, type FormEvent } from "react";
import {
  addCategory,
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
  type Proof,
} from "@/api";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useLang, useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { changesOf, localName, otherName, settingsProblem, withCategory } from "@/reference";
import { useSession } from "@/session";
import { COUNTRY_NAME } from "../driver/parts";
import { Detail } from "./ListScreen";
import { PairFields } from "./Lists";
import { Field, FormFrame, listClass, LoadState, useLoaded, useSubmit } from "./parts";

/** The window that is open: a new category, a new subcategory of a category, or a row being changed. */
type Editing = null | { kind: "add" } | { kind: "addSub"; parent: CategoryNode } | { kind: "edit"; category: Category };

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

/**
 * The expense categories as a tree of two levels. A category opens to its subcategories; under them, the button that
 * adds one more (not under a system category, which has none). Every row has its switch and its pencil; the two
 * system categories are marked, and their switch does not move.
 */
export function Categories() {
  const t = useT();
  const lang = useLang();
  const { lost, refused } = useSession();
  const [tree, setTree, reload] = useLoaded(fetchCategories);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [editing, setEditing] = useState<Editing>(null);
  const [switching, setSwitching] = useState<number | null>(null);
  const hintId = useId();

  const put = (category: Category) => setTree((current) => (Array.isArray(current) ? withCategory(current, category) : current));
  const toggleOpen = (id: number) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  function saved(category: Category, added: boolean) {
    put(category);
    // A new subcategory is shown where it went.
    if (category.parentId !== null) setOpen((current) => new Set(current).add(category.parentId!));
    setEditing(null);
    toast(added ? t("reference.added", { name: localName(category, lang) }) : t("reference.saved"));
  }

  async function toggleActive(category: Category) {
    if (switching !== null) return;
    setSwitching(category.id);
    try {
      const changed = await changeCategory(category.id, { isActive: !category.isActive });
      put(changed);
      toast(t(changed.isActive ? "reference.switchedOn" : "reference.switchedOff", { name: localName(changed, lang) }));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setSwitching(null);
    }
  }

  /** Who picks it, what it is tied to and the proof, in one line. */
  const summary = (category: CategorySettings) => {
    const who = WHO.filter(([name]) => category[name]).map(([, key]) => t(key));
    const scope = SCOPES.filter(([name]) => category[name]).map(([, key]) => t(key));
    const proof = category.proof === "none" ? t("reference.categories.noProof") : t(`reference.proof.${category.proof}`);
    return [who.length > 0 ? who.join(", ") : t("reference.categories.nobody"), scope.join(", "), proof].join(" · ");
  };

  /** The words of a row, and the switch and the pencil at its right. */
  const texts = (category: Category) => (
    <>
      <span className={cn("font-semibold [overflow-wrap:anywhere]", !category.isActive && "text-muted-foreground")}>{localName(category, lang)}</span>
      {/* A trade name is the same in both languages: once is enough. */}
      {otherName(category, lang) !== localName(category, lang) && <Detail>{otherName(category, lang)}</Detail>}
      <Detail>{summary(category)}</Detail>
    </>
  );
  const controls = (category: Category) => {
    const name = localName(category, lang);
    const system = category.systemCode !== null;
    return (
      <>
        <Switch
          checked={category.isActive}
          // A system category is always in use: the line under its name says why the switch does not move.
          disabled={system || switching !== null}
          title={system ? t("reference.categories.systemHint") : undefined}
          aria-describedby={system ? `${hintId}-${category.id}` : undefined}
          aria-label={t("reference.activeOf", { name })}
          onCheckedChange={() => void toggleActive(category)}
        />
        <Button type="button" variant="outline" size="icon" aria-label={t("reference.editOf", { name })} onClick={() => setEditing({ kind: "edit", category })}>
          <Icon name="edit" size={18} />
        </Button>
      </>
    );
  };

  return (
    <div className="grid gap-3.5">
      <p className="text-muted-foreground">{t("reference.categories.lead")}</p>
      <Button type="button" className="justify-self-start" disabled={!Array.isArray(tree)} onClick={() => setEditing({ kind: "add" })}>
        <Icon name="plus" size={18} />
        {t("reference.categories.add")}
      </Button>

      <LoadState value={tree} onRetry={reload} />
      {Array.isArray(tree) && tree.length === 0 && <p className="text-muted-foreground">{t("reference.empty")}</p>}
      {Array.isArray(tree) && tree.length > 0 && (
        <ul className={listClass}>
          {tree.map((category) => {
            const isOpen = open.has(category.id);
            const name = localName(category, lang);
            const panelId = `${hintId}-subs-${category.id}`;
            return (
              <li key={category.id}>
                <div className="flex items-center gap-3 px-4 py-3">
                  {/* The words of the row are the button that opens it; the arrow turns down when it is open. */}
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md text-left"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    aria-label={t("reference.categories.toggle", { name })}
                    onClick={() => toggleOpen(category.id)}
                  >
                    <Icon name="chevronRight" size={18} className={cn("mt-[3px] text-muted-foreground transition-transform", isOpen && "rotate-90")} />
                    <span className="grid min-w-0 flex-1 gap-1">
                      {texts(category)}
                      <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
                        {category.systemCode !== null && <Badge variant="outline">{t("reference.categories.system")}</Badge>}
                        {!category.isActive && <Badge variant="destructive">{t("reference.off")}</Badge>}
                        {category.subcategories.length > 0 && <Badge variant="secondary">{t("reference.categories.subCount", { count: category.subcategories.length })}</Badge>}
                      </span>
                    </span>
                  </button>
                  {controls(category)}
                </div>
                {category.systemCode !== null && (
                  <p id={`${hintId}-${category.id}`} className="px-4 pb-3 text-[13px] text-muted-foreground">
                    {t("reference.categories.systemHint")}
                  </p>
                )}
                <div id={panelId} hidden={!isOpen} className="border-t border-border bg-muted">
                  {category.subcategories.length === 0 && (
                    // A system category never has any: said in place of the button that would add one.
                    <p className={cn("pt-3 pr-4 pl-12 text-sm text-muted-foreground", category.systemCode !== null && "pb-3")}>
                      {t(category.systemCode !== null ? "reference.categories.systemNoSubs" : "reference.categories.noSubs")}
                    </p>
                  )}
                  <ul className="divide-y divide-border">
                    {category.subcategories.map((sub) => (
                      <li key={sub.id} className="flex items-center gap-3 py-3 pr-4 pl-12">
                        <span className="grid min-w-0 flex-1 gap-1">
                          {texts(sub)}
                          {!sub.isActive && <Badge variant="destructive">{t("reference.off")}</Badge>}
                        </span>
                        {controls(sub)}
                      </li>
                    ))}
                  </ul>
                  {/* The system writes to its own categories themselves: nothing is added under them. */}
                  {category.systemCode === null && (
                    <div className="py-3 pr-4 pl-12">
                      <Button type="button" variant="outline" size="sm" onClick={() => setEditing({ kind: "addSub", parent: category })}>
                        <Icon name="plus" size={17} />
                        {t("reference.categories.addSub")}
                      </Button>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={editing !== null} onOpenChange={(isOpen) => !isOpen && setEditing(null)}>
        <DialogContent>
          {editing?.kind === "add" && <CategoryForm onSaved={(category) => saved(category, true)} />}
          {editing?.kind === "addSub" && <CategoryForm parent={editing.parent} onSaved={(category) => saved(category, true)} />}
          {editing?.kind === "edit" && <CategoryForm category={editing.category} onSaved={(category) => saved(category, false)} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * The form of a category: its two names and every setting, as check boxes and one list. A new subcategory starts
 * with the settings of its category (`parent`), as the server would give it.
 */
function CategoryForm({ category, parent, onSaved }: { category?: Category; parent?: CategoryNode; onSaved: (category: Category) => void }) {
  const t = useT();
  const lang = useLang();
  const state = useSubmit();
  const [nameRu, setNameRu] = useState(category?.nameRu ?? "");
  const [nameUz, setNameUz] = useState(category?.nameUz ?? "");
  const [settings, setSettings] = useState<CategorySettings>(settingsOf(category ?? parent ?? NEW_SETTINGS));
  const isSub = parent !== undefined || (category !== undefined && category.parentId !== null);
  const systemCode = category?.systemCode ?? null;

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const input: CategoryInput = { nameRu: nameRu.trim(), nameUz: nameUz.trim(), ...settings };
      if (input.nameRu === "" || input.nameUz === "") return "reference.badName";
      const problem = settingsProblem(settings, systemCode);
      if (problem === "scope") return "reference.categories.badScope";
      if (problem === "who") return "reference.categories.badWho";
      return (async () => {
        if (!category) return onSaved(await addCategory(parent ? { ...input, parentId: parent.id } : input));
        const change = changesOf<CategoryInput>({ nameRu: category.nameRu, nameUz: category.nameUz, ...settingsOf(category) }, input);
        onSaved(change === null ? category : await changeCategory(category.id, change));
      })();
    });

  const title: TextKey = category
    ? isSub
      ? "reference.categories.editSub"
      : "reference.categories.edit"
    : isSub
      ? "reference.categories.newSub"
      : "reference.categories.new";
  const lead =
    systemCode === "salary"
      ? t("reference.categories.systemSalary")
      : systemCode === "other"
        ? t("reference.categories.systemOther")
        : parent
          ? t("reference.categories.newSubIn", { name: localName(parent, lang) })
          : undefined;

  const boxes = (group: ReadonlyArray<readonly [keyof CategorySettings, TextKey]>) =>
    group.map(([name, key]) => (
      <label key={name} className="flex min-h-11 cursor-pointer items-center gap-3 text-base font-normal">
        <Checkbox name={name} checked={settings[name] === true} onChange={(event) => setSettings((current) => ({ ...current, [name]: event.target.checked }))} />
        {t(key)}
      </label>
    ));

  return (
    <FormFrame title={t(title)} lead={lead} submitLabel={t(category ? "common.save" : "reference.add.submit")} state={state} onSubmit={submit}>
      <PairFields nameRu={nameRu} nameUz={nameUz} onRu={setNameRu} onUz={setNameUz} />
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
    </FormFrame>
  );
}
