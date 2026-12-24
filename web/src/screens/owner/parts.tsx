import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { phoneText } from "@/trips";
import { listClass } from "../reference/parts";

/**
 * The parts the screens of the owner are made of (docs/spec.md, section 27): one main number on top, rows of one line,
 * the first few of them and the rest behind "more". Everything else is one press deeper.
 */

export const column = "mx-auto grid w-full max-w-[560px] grid-cols-[minmax(0,1fr)] gap-3";

export const SectionTitle = ({ children, end }: { children: ReactNode; end?: ReactNode }) => (
  <div className="mt-1.5 flex min-h-6 items-center justify-between gap-3 px-1">
    <h3 className="text-[14px] font-semibold text-muted-foreground">{children}</h3>
    {end}
  </div>
);

/** The main number of a screen. */
export function Hero({ label, value, bad = false, children }: { label: ReactNode; value: string; bad?: boolean; children?: ReactNode }) {
  return (
    <div className="px-1 pt-1" data-hero>
      <span className="block text-[14px] text-muted-foreground">{label}</span>
      <b className={cn("block text-[33px] leading-tight font-bold tracking-tight tabular-nums [overflow-wrap:anywhere]", bad && "text-destructive")}>{value}</b>
      {children}
    </div>
  );
}

export const Rows = ({ label, children }: { label?: string; children: ReactNode }) => (
  <ul className={listClass} aria-label={label}>
    {children}
  </ul>
);

type RowProps = {
  title: ReactNode;
  /** A quiet word beside the title, on the same line. */
  aside?: ReactNode;
  /** A second line under the title: why, or when. */
  text?: ReactNode;
  end?: ReactNode;
  /** How much of the longest bar of the list this row has, from 0 to 1. */
  bar?: { part: number; bad?: boolean };
  onClick?: () => void;
} & Record<`data-${string}`, string | number | undefined>;

/** A row of a list: a name, a quiet word, one number on the right. */
export function Row({ title, aside, text, end, bar, onClick, ...data }: RowProps) {
  const inside = (
    <>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 truncate font-medium">{title}</span>
          {aside !== undefined && <span className="min-w-0 flex-none truncate text-[13px] text-muted-foreground">{aside}</span>}
        </span>
        {text !== undefined && <span className="text-[13.5px] leading-snug text-muted-foreground [overflow-wrap:break-word]">{text}</span>}
        {bar !== undefined && (
          <span aria-hidden="true" className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
            <span className={cn("block h-full rounded-full", bar.bad ? "bg-destructive" : "bg-[var(--part-2)]")} style={{ width: `${bar.part === 0 ? 0 : Math.max(2, bar.part * 100)}%` }} />
          </span>
        )}
      </span>
      {end !== undefined && <span className={cn("flex-none text-right text-[15px] font-semibold tabular-nums", bar !== undefined && "min-w-[64px] self-start")}>{end}</span>}
      {onClick && <Icon name="chevronRight" size={16} stroke={2.2} className="text-faint-foreground" />}
    </>
  );
  const shape = "flex min-h-[48px] w-full items-center gap-2.5 px-4 py-2.5 text-left text-[15.5px]";
  return (
    <li {...data}>
      {onClick ? (
        <button type="button" className={cn(shape, "cursor-pointer -outline-offset-2 active:bg-muted")} onClick={onClick}>
          {inside}
        </button>
      ) : (
        <div className={shape}>{inside}</div>
      )}
    </li>
  );
}

/** The last row of a list that shows only its beginning. */
export function MoreRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <li>
      <button type="button" className="flex min-h-[48px] w-full cursor-pointer items-center justify-between gap-2.5 px-4 py-2.5 text-left text-[15.5px] text-muted-foreground -outline-offset-2 active:bg-muted" onClick={onClick} data-more>
        {label}
        <Icon name="chevronDown" size={16} stroke={2.2} className="text-faint-foreground" />
      </button>
    </li>
  );
}

/** The first `count` rows of a list, the rest at a press. One row too many is simply shown. */
export function FewRows({ label, rows, count = 6 }: { label?: string; rows: readonly ReactNode[]; count?: number }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const whole = all || rows.length <= count + 1;
  return (
    <Rows label={label}>
      {whole ? rows : rows.slice(0, count)}
      {!whole && <MoreRow label={t("owner.more", { count: rows.length - count })} onClick={() => setAll(true)} />}
    </Rows>
  );
}

/** Rows few people need, folded into one line that says how many there are. */
export function FoldedRows({ folded, title, rows }: { folded: string; title: string; rows: readonly ReactNode[] }) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;
  if (!open)
    return (
      <Rows>
        <MoreRow label={folded} onClick={() => setOpen(true)} />
      </Rows>
    );
  return (
    <>
      <SectionTitle>{title}</SectionTitle>
      <Rows label={title}>{rows}</Rows>
    </>
  );
}

export type Answer = { label: string; onClick: () => void } & Record<`data-${string}`, string | undefined>;

/** A matter that waits for a word: what, how much, whose, and two buttons of the same width: the one that agrees is the dark one. */
export function AskCard({ title, amount, lines = [], warning, busy = false, no, yes, ...data }: { title: string; amount?: string; lines?: ReadonlyArray<string | null>; warning?: string | null; busy?: boolean; no?: Answer; yes?: Answer } & Record<`data-${string}`, string | number | undefined>) {
  const button = (answer: Answer, main: boolean) => {
    const { label, onClick, ...rest } = answer;
    return (
      <Button type="button" variant={main ? "default" : "outline"} className="min-h-[44px] px-2 leading-tight whitespace-normal" disabled={busy} onClick={onClick} {...rest}>
        {label}
      </Button>
    );
  };
  return (
    <li className="glass-card grid grid-cols-[minmax(0,1fr)] gap-0.5 rounded-[22px] px-4 py-3" {...data}>
      {/* Sums in several currencies take a line of their own. */}
      <span className="flex flex-wrap items-baseline justify-between gap-x-3">
        <b className="min-w-0 text-[16px] font-semibold [overflow-wrap:anywhere]">{title}</b>
        {amount !== undefined && <b className="ml-auto text-right text-[17px] tabular-nums [overflow-wrap:anywhere]">{amount}</b>}
      </span>
      {lines.map((line, index) => line !== null && line !== "" && <span key={index} className="text-[14px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">{line}</span>)}
      {warning && <span className="text-[14px] leading-snug text-destructive">{warning}</span>}
      {(no || yes) && (
        <span className={cn("mt-2.5 grid gap-2", no && yes && "grid-cols-2")}>
          {no && button(no, false)}
          {yes && button(yes, true)}
        </span>
      )}
    </li>
  );
}

export const telOf = (phone: string) => `tel:${phone.replace(/[^+\d]/g, "")}`;

/** The way to call a driver, with his number in sight. */
export function CallRow({ phone }: { phone: string }) {
  const t = useT();
  return (
    <a className="glass-card flex min-h-[50px] items-center gap-2.5 rounded-[22px] px-4 text-[15.5px]" href={telOf(phone)} data-action="call">
      <Icon name="phone" size={18} />
      <b className="flex-1 font-medium">{t("call.go")}</b>
      <span className="text-muted-foreground tabular-nums">{phoneText(phone)}</span>
    </a>
  );
}

export const cardsClass = "grid grid-cols-[minmax(0,1fr)] gap-2.5";

/** The top of a page that was opened from a list: the way back (Telegram has its own) and what the page is about. */
export function PageHead({ title, end, onBack }: { title: ReactNode; end?: ReactNode; onBack: () => void }) {
  const t = useT();
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <button type="button" className="-ml-1 flex w-fit cursor-pointer items-center gap-1 rounded-md text-[15px] font-semibold text-muted-foreground [.tg-app_&]:hidden" onClick={onBack}>
        <Icon name="chevronLeft" size={18} stroke={2.2} />
        {t("owner.back")}
      </button>
      <div className="flex items-center justify-between gap-3 px-1">
        <h2 className="min-w-0 text-[24px] leading-tight [overflow-wrap:anywhere]">{title}</h2>
        {end}
      </div>
    </div>
  );
}

/** The main button of a list or a page: over the bottom bar of a phone, always in reach; in its place on a computer. */
export function Dock({ label, icon = "plus", disabled, onClick, ...data }: { label: string; icon?: IconName; disabled?: boolean; onClick: () => void } & Record<`data-${string}`, string | undefined>) {
  return (
    <>
      <div aria-hidden="true" className="h-16 min-[960px]:hidden" />
      <div className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--app-safe-bottom)+80px)] z-[31] px-4 min-[960px]:static min-[960px]:px-0">
        <Button type="button" size="lg" className="pointer-events-auto mx-auto flex w-full max-w-[420px] shadow-[var(--bar-shadow)]" disabled={disabled} onClick={onClick} {...data}>
          <Icon name={icon} size={19} />
          {label}
        </Button>
      </div>
    </>
  );
}

/** The edges of the screen belong to the phone's own "back". */
const EDGE_PX = 24;

/** A sideways swipe over the contents of the tabs opens the next one; the contents follow the finger. */
export function SwipeTabs<T extends string>({ tabs, active, onChange, children }: { tabs: readonly T[]; active: T; onChange: (next: T) => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const hold = useRef<{ id: number; x: number; y: number; at: number; dx: number; on: boolean } | null>(null);
  const swiped = useRef(0);
  const at = tabs.indexOf(active);
  useEffect(() => {
    if (box.current) box.current.style.transform = "";
  }, [active]);

  const down = (event: PointerEvent) => {
    if (event.pointerType === "mouse" || event.clientX < EDGE_PX || window.innerWidth - event.clientX < EDGE_PX || (event.target as Element).closest("input, [data-noswipe]")) return;
    hold.current = { id: event.pointerId, x: event.clientX, y: event.clientY, at: Date.now(), dx: 0, on: false };
  };
  const move = (event: PointerEvent) => {
    const now = hold.current;
    if (now?.id !== event.pointerId || !box.current) return;
    const [dx, dy] = [event.clientX - now.x, event.clientY - now.y];
    if (!now.on) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) hold.current = null;
      if (Math.abs(dx) < 10 || hold.current === null) return;
      now.on = true;
    }
    now.dx = dx;
    const there = tabs[at + (dx < 0 ? 1 : -1)] !== undefined;
    box.current.style.transition = "none";
    box.current.style.transform = `translateX(${there ? dx : dx * 0.2}px)`;
  };
  const end = (made: boolean) => (event: PointerEvent) => {
    const now = hold.current;
    if (now?.id !== event.pointerId) return;
    hold.current = null;
    if (!now.on || !box.current) return;
    swiped.current = Date.now();
    const next = tabs[at + (now.dx < 0 ? 1 : -1)];
    const fast = Math.abs(now.dx) / Math.max(1, Date.now() - now.at) > 0.35;
    box.current.style.transition = "transform .2s";
    box.current.style.transform = "";
    if (made && next !== undefined && Math.abs(now.dx) >= (fast ? 30 : 80)) onChange(next);
  };
  return (
    <div className="-mx-4 overflow-x-clip px-4">
      <div
        ref={box}
        className="grid touch-pan-y grid-cols-[minmax(0,1fr)] gap-3"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end(true)}
        onPointerCancel={end(false)}
        // The finger was lifted over a row: the end of the swipe, not a press.
        onClickCapture={(event) => {
          if (Date.now() - swiped.current > 80) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
    </div>
  );
}
