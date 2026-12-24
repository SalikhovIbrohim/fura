import { useState, type ComponentType, type ReactNode } from "react";
import { ApiError, type ListApi } from "@/api";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { changesOf, sameName } from "@/reference";
import { Choice, Pill, Window } from "../driver/parts";
import { AdminHead } from "../admin/parts";
import { column, Dock, Row as Line, Rows } from "../owner/parts";
import { LoadState, useLoaded } from "./parts";

type Row = { id: number; isActive: boolean };

/** What the form of a list gets: the row being changed (none for a new one), all the rows, where to hand the result, and the way out. */
export type RowFormProps<Item> = { item?: Item; items: readonly Item[]; onSaved: (item: Item) => void; onClose: () => void };

type Props<Item extends Row, Input> = {
  api: ListApi<Item, Input>;
  addLabel: TextKey;
  /** What a row is called. */
  title: (item: Item) => string;
  /** A quiet word beside the title. */
  aside?: (item: Item) => ReactNode;
  /** What stands at the right of a row that is in use. */
  end?: (item: Item) => ReactNode;
  Form: ComponentType<RowFormProps<Item>>;
};

/**
 * One plain reference list: a line for each row, those out of use at the end, a press opens the form with everything
 * a row has, whether it is in use too. The button that adds one is always in reach. Nothing is deleted.
 */
export function ListScreen<Item extends Row, Input>({ api, addLabel, title, aside, end, Form }: Props<Item, Input>) {
  const t = useT();
  const [items, setItems, reload] = useLoaded(api.fetch);
  const [editing, setEditing] = useState<null | { item?: Item }>(null);
  const rows = Array.isArray(items) ? [...items].sort((a, b) => Number(b.isActive) - Number(a.isActive)) : null;

  function saved(item: Item, added: boolean) {
    setItems((current) => (Array.isArray(current) ? (added ? [...current, item] : current.map((other) => (other.id === item.id ? item : other))) : current));
    setEditing(null);
    toast(added ? t("reference.added", { name: title(item) }) : t("reference.saved"));
  }

  return (
    <div className={column}>
      <AdminHead />
      <LoadState value={items} onRetry={reload} />
      {rows?.length === 0 && <p className="px-1 text-muted-foreground">{t("reference.empty")}</p>}
      {rows !== null && rows.length > 0 && (
        <Rows>
          {rows.map((item) => (
            <Line key={item.id} data-row={item.id} title={title(item)} aside={aside?.(item) || undefined} end={item.isActive ? end?.(item) || undefined : <Pill tone="plain">{t("adm.off")}</Pill>} onClick={() => setEditing({ item })} />
          ))}
        </Rows>
      )}
      <Dock label={t(addLabel)} disabled={rows === null} onClick={() => setEditing({})} data-action="add" />
      <Window page open={editing !== null} onClose={() => setEditing(null)}>
        {editing && rows !== null && <Form item={editing.item} items={rows} onSaved={(item) => saved(item, editing.item === undefined)} onClose={() => setEditing(null)} />}
      </Window>
    </div>
  );
}

/** Whether a row that is there is in use: the last thing of its form. */
export function InUse({ value, onChange }: { value: boolean; onChange: (value: boolean) => void }) {
  const t = useT();
  return (
    <Choice
      label={t("adm.inUse")}
      value={value ? "on" : "off"}
      options={[
        { value: "on", label: t("adm.on") },
        { value: "off", label: t("adm.off") },
      ]}
      onChange={(next) => onChange(next === "on")}
    />
  );
}

/** Asks once more before a name that is on the list already is written a second time. */
export function askTwin<Item extends { id: number }>(items: readonly Item[], nameOf: (item: Item) => string, name: string, own: number | undefined, checked: boolean): void {
  if (!checked && items.some((item) => item.id !== own && sameName(nameOf(item), name))) throw new ApiError("check", 409, ["twin"]);
}

/** Saves the form of a row: a new row is added, a row that is there gets what was changed (nothing is sent when nothing was). */
export async function saveRow<Item extends Row, Input extends object>(api: ListApi<Item, Input>, item: Item | undefined, before: Input | undefined, input: Input, isActive: boolean, onSaved: (item: Item) => void): Promise<void> {
  if (!item || !before) return onSaved(await api.add(input));
  const change = { ...changesOf(before, input), ...(isActive !== item.isActive && { isActive }) };
  onSaved(Object.keys(change).length === 0 ? item : await api.change(item.id, change as Partial<Input> & { isActive?: boolean }));
}

/** A smaller, grey line under the title of a row. */
export function Detail({ children }: { children: ReactNode }) {
  return <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{children}</span>;
}
