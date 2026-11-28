import { useState, type ComponentType, type ReactNode } from "react";
import { errorTextKey, type ListApi } from "@/api";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { useSession } from "@/session";
import { listClass, LoadState, useLoaded } from "./parts";

type Row = { id: number; isActive: boolean };

/** What the form of a list gets: the row being changed (none for a new one), all the rows, and where to hand the result. */
export type RowFormProps<Item> = { item?: Item; items: readonly Item[]; onSaved: (item: Item) => void };

type Props<Item extends Row, Input> = {
  api: ListApi<Item, Input>;
  /** What the list is, in a line above it. */
  lead: TextKey;
  addLabel: TextKey;
  /** What a row is called: in the list, and in the names of its buttons. */
  title: (item: Item) => string;
  /** The smaller lines under the title. */
  details?: (item: Item) => ReactNode;
  Form: ComponentType<RowFormProps<Item>>;
};

/**
 * One plain reference list: the rows with whether each is in use, a button that adds a row, a pencil that opens the
 * row in a window, and a switch that takes the row out of use and back at once. Nothing is deleted.
 */
export function ListScreen<Item extends Row, Input>({ api, lead, addLabel, title, details, Form }: Props<Item, Input>) {
  const t = useT();
  const { lost, refused } = useSession();
  const [items, setItems, reload] = useLoaded(api.fetch);
  const [editing, setEditing] = useState<null | { item?: Item }>(null);
  const [switching, setSwitching] = useState<number | null>(null);

  const replace = (item: Item) => setItems((current) => (Array.isArray(current) ? current.map((other) => (other.id === item.id ? item : other)) : current));

  function saved(item: Item, added: boolean) {
    if (added) setItems((current) => (Array.isArray(current) ? [...current, item] : current));
    else replace(item);
    setEditing(null);
    toast(added ? t("reference.added", { name: title(item) }) : t("reference.saved"));
  }

  async function toggle(item: Item) {
    if (switching !== null) return;
    setSwitching(item.id);
    try {
      // Only `isActive` is sent, whatever the fields of the row are.
      const changed = await api.change(item.id, { isActive: !item.isActive } as Partial<Input> & { isActive: boolean });
      replace(changed);
      toast(t(changed.isActive ? "reference.switchedOn" : "reference.switchedOff", { name: title(changed) }));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
    } finally {
      setSwitching(null);
    }
  }

  return (
    <div className="grid gap-3.5">
      <p className="text-muted-foreground">{t(lead)}</p>
      <Button type="button" className="justify-self-start" disabled={!Array.isArray(items)} onClick={() => setEditing({})}>
        <Icon name="plus" size={18} />
        {t(addLabel)}
      </Button>

      <LoadState value={items} onRetry={reload} />
      {Array.isArray(items) && items.length === 0 && <p className="text-muted-foreground">{t("reference.empty")}</p>}
      {Array.isArray(items) && items.length > 0 && (
        <ul className={listClass}>
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-3 px-4 py-3">
              <span className="grid min-w-0 flex-1 gap-1">
                <span className={cn("font-semibold [overflow-wrap:anywhere]", !item.isActive && "text-muted-foreground")}>{title(item)}</span>
                {details?.(item)}
                {!item.isActive && <Badge variant="destructive">{t("reference.off")}</Badge>}
              </span>
              <Switch
                checked={item.isActive}
                disabled={switching !== null}
                aria-label={t("reference.activeOf", { name: title(item) })}
                onCheckedChange={() => void toggle(item)}
              />
              <Button type="button" variant="outline" size="icon" aria-label={t("reference.editOf", { name: title(item) })} onClick={() => setEditing({ item })}>
                <Icon name="edit" size={18} />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          {editing && Array.isArray(items) && <Form item={editing.item} items={items} onSaved={(item) => saved(item, editing.item === undefined)} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** A smaller, grey line under the title of a row. */
export function Detail({ children }: { children: ReactNode }) {
  return <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{children}</span>;
}
