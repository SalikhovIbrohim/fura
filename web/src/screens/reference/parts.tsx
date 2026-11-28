import { useCallback, useEffect, useState, type Dispatch, type FormEvent, type ReactNode, type SetStateAction } from "react";
import { errorTextKey } from "@/api";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { newestOnly } from "@/reference";
import { useSession } from "@/session";

/** What a list is while it is being read: null (loading), a text key (it did not load), or the rows. */
export type Loaded<T> = T | TextKey | null;

export const listClass = "glass-card divide-y divide-border overflow-hidden rounded-[26px]";

/**
 * Reads a list when the screen opens, and again on `reload` (and when `fetcher` becomes another one: another day of
 * the rates). A person who is signed out, or not an admin any more, goes where the session says (see `lost` and
 * `refused`); any other failure is shown in place of the list. Only the newest reading is shown: the answer of an
 * earlier one that comes back after it is dropped.
 */
export function useLoaded<T>(fetcher: () => Promise<T>): [Loaded<T>, Dispatch<SetStateAction<Loaded<T>>>, () => void] {
  const { lost, refused } = useSession();
  const [value, setValue] = useState<Loaded<T>>(null);
  const [begin] = useState(newestOnly);
  const reload = useCallback(() => {
    const newest = begin();
    setValue(null);
    fetcher().then(
      (answer) => {
        if (newest()) setValue(answer);
      },
      (error: unknown) => {
        if (lost(error)) return;
        const shown = () => {
          if (newest()) setValue(errorTextKey(error) === "error.network" ? "reference.loadFailed" : errorTextKey(error));
        };
        // Not an admin any more: the person is read again and the screen gives way; the error is for a screen still here.
        const reread = refused(error);
        if (reread) void reread.then(shown);
        else shown();
      },
    );
  }, [begin, fetcher, lost, refused]);
  useEffect(reload, [reload]);
  return [value, setValue, reload];
}

/** In place of a list that is not there yet: "loading", or what went wrong with a way to try again. */
export function LoadState({ value, onRetry }: { value: Loaded<unknown>; onRetry: () => void }) {
  const t = useT();
  if (value === null) {
    return (
      <p className="text-muted-foreground" role="status">
        {t("common.loading")}
      </p>
    );
  }
  if (typeof value !== "string") return null;
  return (
    <>
      <p className={alertVariants({ variant: "destructive" })} role="alert">
        {t(value as TextKey)}
      </p>
      <Button type="button" variant="outline" className="justify-self-start" onClick={onRetry}>
        {t("common.retry")}
      </Button>
    </>
  );
}

/**
 * The sending of a form of a window: one request at a time, the error of a refusal shown in the form. `work` answers
 * a text key for what the person must correct before anything is sent, or does the request and answers nothing.
 */
export function useSubmit() {
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);

  async function submit(event: FormEvent, work: () => TextKey | Promise<void>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = work();
      if (typeof outcome === "string") setError(outcome);
      else await outcome;
    } catch (caught) {
      if (lost(caught)) return;
      // Demoted while the window was open: the person is read again and the whole screen goes with the role.
      await refused(caught);
      setError(errorTextKey(caught));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, submit };
}

/** The frame of a form of a window: its title, the fields, the error of the last try and the one button. */
export function FormFrame({
  title,
  lead,
  submitLabel,
  state,
  onSubmit,
  children,
}: {
  title: string;
  lead?: string;
  submitLabel: string;
  state: { busy: boolean; error: TextKey | null };
  onSubmit: (event: FormEvent) => void;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <form className="grid gap-4" onSubmit={onSubmit} noValidate>
      <DialogTitle>{title}</DialogTitle>
      {/* A window always says what it is for: without words of its own, its title again, for a screen reader only. */}
      <DialogDescription className={lead ? undefined : "sr-only"}>{lead ?? title}</DialogDescription>
      {children}
      {state.error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(state.error)}
        </p>
      )}
      <Button type="submit" size="lg" disabled={state.busy}>
        {state.busy ? t("common.saving") : submitLabel}
      </Button>
    </form>
  );
}

/**
 * A named part of a form that is not one text field: the words above, a list or check boxes below. Not a <label>: a
 * list is a button, and a press on the words would open it. A list names itself (`aria-label`); check boxes are a
 * `group` named by these words.
 */
export function Field({ label, hint, group = false, children }: { label: string; hint?: string; group?: boolean; children: ReactNode }) {
  return (
    <div className="grid gap-2 text-base font-semibold" role={group ? "group" : undefined} aria-label={group ? label : undefined}>
      <span aria-hidden="true">{label}</span>
      {children}
      {hint && <p className="text-sm font-normal text-muted-foreground">{hint}</p>}
    </div>
  );
}
