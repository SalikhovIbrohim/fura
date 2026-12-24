import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type PointerEvent, type ReactNode } from "react";
import { COUNTRIES, errorTextKey, isApiError, ApiError, type Country } from "@/api";
import { Icon, type IconName } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { currencyButton, inButtonOrder, grouped, groupTyped, odometerLow } from "@/driver";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { outboxOf, type Outbox, type Queued } from "@/outbox";
import { useSession } from "@/session";

/**
 * The parts the driver's screens are made of (docs/spec.md, sections 18 and 24). They are for a person behind a wheel:
 * large print, few words, one thing to do at a time, everything picked by a thumb. A form is a whole page with
 * "cancel" and the main button at its foot; a quick look or a choice is a sheet over the bottom of the screen.
 */

export const bigField = "h-[58px] text-[20px] font-semibold tabular-nums";
export const card = "glass-card rounded-[26px] px-5 py-4";

/** A choice of a few words side by side, the picked one black. */
export function Choice<T extends string>({ label, value, options, onChange, columns }: { label: string; value: T | ""; options: ReadonlyArray<{ value: T; label: string }>; onChange: (value: T) => void; columns?: number }) {
  return (
    <div role="group" aria-label={label} className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${columns ?? options.length}, minmax(0, 1fr))` }}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          data-value={option.value}
          className={cn(
            "min-h-[48px] min-w-0 cursor-pointer rounded-[15px] border border-input-edge bg-secondary px-0.5 text-[14.5px] leading-tight font-semibold [overflow-wrap:break-word] active:scale-[0.97]",
            option.value === value && "border-primary bg-primary text-primary-foreground",
          )}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

type NumberFieldProps = { name: string; label: string; aside?: ReactNode; value: string; onChange: (value: string) => void; whole?: boolean; placeholder?: string; autoFocus?: boolean; bad?: boolean; above?: ReactNode; /** The ordinary size: a form of the owner, not of a person behind a wheel. */ plain?: boolean };

/** A field of a number with its thousands apart while it is typed; the cursor stays after the digit it was after. */
export function NumberField({ name, label, aside, value, onChange, whole = false, placeholder = "0", autoFocus, bad, above, plain = false }: NumberFieldProps) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || caret.current === null) return;
    let at = 0;
    for (let digits = caret.current; at < input.value.length && digits > 0; at++) if (!/\s/.test(input.value[at]!)) digits--;
    caret.current = null;
    input.setSelectionRange(at, at);
  });
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className={cn("flex flex-wrap items-baseline justify-between gap-x-3 font-semibold", plain ? "text-base" : "text-[17px]")}>
        {label}
        {aside}
      </label>
      {above}
      <Input
        ref={field}
        id={id}
        name={name}
        type="text"
        inputMode={whole ? "numeric" : "decimal"}
        autoComplete="off"
        placeholder={placeholder}
        maxLength={24}
        autoFocus={autoFocus}
        aria-invalid={bad || undefined}
        className={plain ? "tabular-nums" : bigField}
        value={value}
        onChange={(event) => {
          caret.current = event.target.value.slice(0, event.target.selectionStart ?? event.target.value.length).replace(/\s/g, "").length;
          onChange(groupTyped(event.target.value));
        }}
      />
    </div>
  );
}

const asideClass = "text-[15px] font-normal text-muted-foreground tabular-nums";
export const Aside = ({ children, bad = false }: { children: ReactNode; bad?: boolean }) => <span className={cn(asideClass, bad && "font-semibold text-destructive")}>{children}</span>;

/** The odometer, with the last reading beside its name: a smaller one turns red while it is typed, not after the button. */
export function OdometerField({ value, onChange, previous, tried = false, autoFocus, label }: { value: string; onChange: (value: string) => void; previous: number; tried?: boolean; autoFocus?: boolean; label?: string }) {
  const t = useT();
  const low = odometerLow(value, previous, tried);
  return (
    <NumberField
      name="odometer"
      label={label ?? t("drv.odometer")}
      aside={previous > 0 && <Aside bad={low}>{t("drv.previous", { value: grouped(previous) })}</Aside>}
      value={value}
      onChange={onChange}
      whole
      bad={low}
      autoFocus={autoFocus}
      placeholder={t("drv.odometer.placeholder")}
    />
  );
}

/** Five fit in a row of a phone; more of them stand by four, so that no word breaks. */
export const currencyColumns = (count: number): number => (count <= 5 ? count : 4);

/** An amount: the currency in short words above, chosen first and wide enough for a thumb, and the sum in a row of its own. */
export function AmountField({ name, label, aside, currency, currencies, onCurrency, value, onChange, plain }: { name: string; label: string; aside?: ReactNode; currency: string; currencies: readonly string[]; onCurrency: (code: string) => void; value: string; onChange: (value: string) => void; plain?: boolean }) {
  const t = useT();
  const word = (code: string) => {
    const key = currencyButton(code);
    return key === null ? code : t(key);
  };
  return (
    <NumberField
      name={name}
      label={label}
      aside={aside}
      value={value}
      onChange={onChange}
      plain={plain}
      above={<Choice label={`${label}: ${t("cash.field.currency")}`} value={currency} options={inButtonOrder(currencies).map((code) => ({ value: code, label: word(code) }))} onChange={onCurrency} columns={currencyColumns(currencies.length)} />}
    />
  );
}

const COUNTRY_IN = { uz: "country.in.uz", kz: "country.in.kz", ru: "country.in.ru", by: "country.in.by", cn: "country.in.cn" } as const satisfies Record<Country, TextKey>;
export const COUNTRY_SHORT = { uz: "country.short.uz", kz: "country.short.kz", ru: "country.short.ru", by: "country.short.by", cn: "country.short.cn" } as const satisfies Record<Country, TextKey>;
export const COUNTRY_NAME = { uz: "country.uz", kz: "country.kz", ru: "country.ru", by: "country.by", cn: "country.cn" } as const satisfies Record<Country, TextKey>;

/** The country he is in, as his last mark says it; another one by hand. */
export function CountryField({ value, onChange }: { value: Country; onChange: (country: Country) => void }) {
  const t = useT();
  const [picking, setPicking] = useState(false);
  if (picking) return <Choice label={t("drv.country")} value={value} options={COUNTRIES.map((country) => ({ value: country, label: t(COUNTRY_SHORT[country]) }))} onChange={onChange} />;
  return (
    <div className="flex items-center justify-between gap-3 rounded-[18px] border border-input-edge bg-secondary py-2.5 pr-2.5 pl-4" data-country={value}>
      <span className="text-[15px] leading-tight text-muted-foreground">
        {t("drv.youAre")}
        <b className="block text-[17px] text-foreground">{t(COUNTRY_IN[value])}</b>
      </span>
      <Button type="button" variant="outline" size="sm" onClick={() => setPicking(true)}>
        {t("drv.otherCountry")}
      </Button>
    </div>
  );
}

export function NoteField({ value, onChange, required }: { value: string; onChange: (value: string) => void; required: boolean }) {
  const t = useT();
  return (
    <label className="grid gap-2 text-[17px] font-semibold">
      {t(required ? "drv.note.required" : "drv.note")}
      <Input name="note" type="text" autoComplete="off" maxLength={200} placeholder={t(required ? "drv.note.requiredHint" : "drv.note.hint")} className="h-[58px] text-[18px]" value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

/** Two presses closer than this are one. */
const DOUBLE_TAP_MS = 600;

/** What the server asks to look at once more, in words (see `useAsk`). */
export type CheckTexts = Partial<Record<string, string>>;

/**
 * The sending of a driver's form. The first press asks the server to look at what is unusual (more litres than the
 * tanks hold, a rate far from the day's): it answers "check", the form says what, and a second press of the same button
 * sends it as it is. `values` is everything typed: once any of it changes, the question is asked anew.
 */
export function useAsk(values: string, texts: CheckTexts) {
  const t = useT();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ values: string; text: string } | null>(null);
  const [tried, setTried] = useState(false);
  const running = useRef(false);
  const askedAt = useRef(0);
  const asking = asked !== null && asked.values === values;

  async function submit(event: FormEvent | null, work: (checked: boolean) => TextKey | Promise<void>) {
    event?.preventDefault();
    // A finger that trembles is not a second press: the question has to be read first.
    if (running.current || (asking && Date.now() - askedAt.current < DOUBLE_TAP_MS)) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setTried(true);
    try {
      const outcome = work(asking);
      if (typeof outcome === "string") setError(t(outcome));
      else await outcome;
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      if (isApiError(caught, "check")) {
        const said = (caught as ApiError).checks.map((item) => texts[item]).filter((text) => text !== undefined);
        askedAt.current = Date.now();
        setAsked({ values, text: [...(said.length > 0 ? said : [t("drv.check.any")]), t("drv.check.again")].join(" ") });
      } else setError(t(errorTextKey(caught)));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, error, ask: asking ? asked.text : null, tried, submit };
}
export type Ask = ReturnType<typeof useAsk>;

/** The queue of the person on this phone (outbox.ts), and the sending of a new entry through it: kept when there is no connection. Answers what the server said, null when the entry was kept. */
export function useDelivery(): { outbox: Outbox; deliver: (entry: Omit<Queued, "madeAt" | "refused">, done: TextKey) => Promise<unknown> } {
  const t = useT();
  const { me } = useSession();
  const outbox = outboxOf(me.company.id, me.user.id);
  const deliver = async (entry: Omit<Queued, "madeAt" | "refused">, done: TextKey) => {
    const outcome = await outbox.deliver(entry);
    if (outcome.sent) toast(t(done));
    else toast(t("drv.kept"), "warn");
    return outcome.sent ? outcome.answer : null;
  };
  return { outbox, deliver };
}

/** What the keyboard of the phone covers, as a CSS variable: the foot of a form stands above it. */
function useKeyboardGap() {
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const place = () => document.documentElement.style.setProperty("--keyboard", `${Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop))}px`);
    place();
    view.addEventListener("resize", place);
    view.addEventListener("scroll", place);
    return () => {
      view.removeEventListener("resize", place);
      view.removeEventListener("scroll", place);
      document.documentElement.style.removeProperty("--keyboard");
    };
  }, []);
}

/** The frame of a form: its title, the fields, what is wrong, and at the foot "cancel" (a third) and the main button. */
export function FormPage({ title, submitLabel, ask, disabled, plain = false, onSubmit, onClose, children }: { title: string; submitLabel: string; ask: Ask; disabled?: boolean; plain?: boolean; onSubmit: (event: FormEvent) => void; onClose: () => void; children: ReactNode }) {
  const t = useT();
  useKeyboardGap();
  return (
    <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={onSubmit} noValidate>
      <DialogTitle className="text-[24px]">{title}</DialogTitle>
      <DialogDescription className="sr-only">{title}</DialogDescription>
      {children}
      {/* What is wrong stands with the buttons: at the end of a long form it would be under them. */}
      <div className="form-foot sticky bottom-[calc(var(--keyboard,0px)-1px)] z-[1] mt-auto grid gap-2.5 pt-4 pb-1">
        {ask.error !== null && (
          <p className={cn(alertVariants({ variant: "destructive" }), "text-[16px]")} role="alert">
            {ask.error}
          </p>
        )}
        {ask.error === null && ask.ask !== null && (
          <p className={cn(alertVariants({ variant: "warning" }), "text-[16px]")} role="alert" data-check>
            {ask.ask}
          </p>
        )}
        <div className="grid grid-cols-[1fr_2fr] gap-2.5">
          <Button type="button" variant="outline" size="lg" className={plain ? "px-2" : "h-[58px] px-2 text-[17px]"} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" size="lg" className={plain ? "px-3" : "h-[58px] px-3 text-[17px]"} disabled={ask.busy || disabled}>
            {ask.busy ? t("common.saving") : submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}

/** A window of the driver: a page of its own for a form, a sheet for everything else. */
export function Window({ open, page = false, onClose, children }: { open: boolean; page?: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className={cn(page && "max-[639px]:top-0 max-[639px]:max-h-none max-[639px]:rounded-none max-[639px]:bg-background max-[639px]:pt-[calc(var(--app-safe-top)+1rem)] max-[639px]:[&_[data-sheet-grab]]:hidden max-[639px]:[&>button]:top-[calc(var(--app-safe-top)+0.75rem)]")}
        data-page={page || undefined}
        // A field is put under the thumb by the form itself (autoFocus), not the first button of the window.
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** One line of a card of facts. */
export function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 px-4 py-3 text-[16px]">
      <dt className="flex-none text-muted-foreground">{name}</dt>
      <dd className="min-w-0 text-right font-semibold tabular-nums [overflow-wrap:break-word]">{children}</dd>
    </div>
  );
}
export const Facts = ({ children }: { children: ReactNode }) => <dl className="glass-card divide-y divide-border rounded-[22px]">{children}</dl>;

/** A row that says something waits: an icon with a red dot, what, and where a press leads. */
export function Alert({ icon, title, text, tone = "good", dot = true, end, onClick, ...data }: { icon: IconName; title: string; text: string; tone?: "good" | "bad" | "quiet"; dot?: boolean; end?: ReactNode; onClick: () => void } & Record<`data-${string}`, string | number | undefined>) {
  return (
    <button type="button" className="glass-card flex w-full cursor-pointer items-center gap-3 rounded-[24px] px-4 py-3.5 text-left active:scale-[0.99]" onClick={onClick} {...data}>
      <span aria-hidden="true" className={cn("relative grid size-[46px] flex-none place-items-center rounded-[15px]", tone === "good" ? "bg-success-bg text-success" : tone === "bad" ? "bg-destructive-bg text-destructive" : "bg-accent")}>
        <Icon name={icon} size={23} />
        {dot && <span className="absolute -top-0.5 -right-0.5 size-3 rounded-full border-2 border-background bg-destructive" />}
      </span>
      <span className="grid min-w-0 flex-1 leading-snug">
        <span className="text-[17px] font-semibold [overflow-wrap:anywhere]">{title}</span>
        <span className="text-[14.5px] text-muted-foreground">{text}</span>
      </span>
      {end}
      <Icon name="chevronRight" size={19} className="text-faint-foreground" />
    </button>
  );
}

/** Two of the things he does, side by side: an icon and a word or two. */
export function Tile({ icon, label, onClick, action }: { icon: IconName; label: string; onClick: () => void; action: string }) {
  return (
    <button type="button" className="glass-card flex min-h-[88px] min-w-0 cursor-pointer flex-col items-start justify-between gap-2 rounded-[22px] px-4 py-3.5 text-left text-[16px] leading-tight font-semibold active:scale-[0.98]" onClick={onClick} data-action={action}>
      <Icon name={icon} size={25} />
      {label}
    </button>
  );
}

/** A small word about a state: it waits, it goes, it was refused. */
export function Pill({ tone = "wait", children }: { tone?: "wait" | "go" | "no" | "plain"; children: ReactNode }) {
  return <span className={cn("inline-block rounded-full px-2.5 py-0.5 text-[13px] font-semibold whitespace-nowrap", { wait: "bg-warning-bg text-warning", go: "bg-success-bg text-success", no: "bg-destructive-bg text-destructive", plain: "bg-accent text-muted-foreground" }[tone])}>{children}</span>;
}

/** How much of the way the knob has to go for the step to be made. */
const SLIDE_DONE = 0.85;

/**
 * A step that is not taken back (the trip begins, the trip ends): the knob is pushed to the right to its end, so a
 * pocket or a stray touch does not do it. From a keyboard, Enter or the space bar on the knob does the same.
 */
export function Slider({ label, busy = false, onDone, action }: { label: string; busy?: boolean; onDone: () => void; action: string }) {
  const t = useT();
  const track = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; from: number; room: number } | null>(null);
  const [by, setBy] = useState(0);
  const [dragging, setDragging] = useState(false);

  // A finger on the knob is not a scroll of the page: a browser that thinks so loses the touch half way.
  useEffect(() => {
    const element = knob.current;
    const hold = (event: TouchEvent) => event.preventDefault();
    element?.addEventListener("touchstart", hold, { passive: false });
    return () => element?.removeEventListener("touchstart", hold);
  }, []);

  const down = (event: PointerEvent<HTMLButtonElement>) => {
    if (busy || drag.current || !track.current) return;
    drag.current = { id: event.pointerId, from: event.clientX, room: track.current.clientWidth - event.currentTarget.offsetWidth - 8 };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const move = (event: PointerEvent) => {
    const now = drag.current;
    if (now?.id === event.pointerId) setBy(Math.max(0, Math.min(now.room, event.clientX - now.from)));
  };
  const end = (made: boolean) => (event: PointerEvent) => {
    const now = drag.current;
    if (now?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    setBy(0);
    if (made && Math.min(now.room, event.clientX - now.from) >= now.room * SLIDE_DONE) onDone();
  };
  return (
    <div ref={track} className="relative h-[64px] touch-pan-y overflow-hidden rounded-[21px] bg-primary text-primary-foreground select-none" data-slider={action}>
      <span className="absolute inset-y-0 right-4 left-[70px] grid place-items-center text-center text-[18px] leading-tight font-semibold" style={{ opacity: Math.max(0, 1 - by / 130) }}>
        {busy ? t("common.saving") : label}
      </span>
      <button
        ref={knob}
        type="button"
        aria-label={t("drv.slide", { action: label })}
        disabled={busy}
        className={cn("absolute top-1 left-1 grid h-[56px] w-[62px] cursor-grab touch-none place-items-center rounded-[17px] bg-primary-foreground text-primary", !dragging && "transition-transform duration-200")}
        style={{ transform: `translateX(${by}px)` }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end(true)}
        onPointerCancel={end(false)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onDone();
        }}
      >
        <Icon name="chevronRight" size={26} stroke={2.4} />
      </button>
    </div>
  );
}

/** A question with two answers, on the sheet itself: no window of the browser. */
export function Confirm({ title, text, yes, danger = false, onYes, onNo }: { title: string; text?: string; yes: string; danger?: boolean; onYes: () => Promise<void>; onNo: () => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);
  async function act() {
    setBusy(true);
    setError(null);
    try {
      await onYes();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-4" data-confirm>
      <DialogTitle className="text-[22px]">{title}</DialogTitle>
      <DialogDescription className={cn("text-[16px]", !text && "sr-only")}>{text ?? title}</DialogDescription>
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2.5">
        <Button type="button" variant="outline" size="lg" className="h-[58px] px-2 text-[17px]" disabled={busy} onClick={onNo}>
          {t("common.no")}
        </Button>
        <Button type="button" variant={danger ? "destructive" : "default"} size="lg" className="h-[58px] px-2 text-[17px]" disabled={busy} onClick={() => void act()}>
          {busy ? t("common.saving") : yes}
        </Button>
      </div>
    </div>
  );
}
