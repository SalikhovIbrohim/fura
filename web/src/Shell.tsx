import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Me } from "./api";
import { useT } from "./i18n-context";
import { SECTIONS, TAB_SLOTS, type SectionKey } from "./sections";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type Waiting = Partial<Record<SectionKey, number>>;

type Props = {
  me: Me;
  /** The sections this person has, in the order of the menu. */
  sections: readonly SectionKey[];
  /** The buttons of the bottom bar of a phone. */
  tabs: readonly SectionKey[];
  active: SectionKey;
  /** How many matters wait for the person in a section: a red number on its button. */
  waiting: Waiting;
  onOpen: (key: SectionKey) => void;
  /** A section opened from the settings on a phone, not on the bottom bar: the way back. */
  onBack?: () => void;
  onSignOut: () => void;
  children: ReactNode;
};

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase();

/** The sign of the app: the first letter of its name in a black square. */
function Brand({ appName }: { appName: string }) {
  return (
    <span aria-hidden="true" className="grid size-10 flex-none place-items-center rounded-[12px] bg-primary text-[19px] font-extrabold text-primary-foreground shadow-[inset_0_1px_0_var(--primary-highlight)]">
      {appName.slice(0, 1).toUpperCase()}
    </span>
  );
}

const Count = ({ count, className }: { count: number; className?: string }) => (
  <span aria-hidden="true" className={cn("grid h-[17px] min-w-[17px] place-items-center rounded-full bg-destructive px-1 text-[10.5px] leading-none font-bold text-white", className)} data-count={count}>
    {count > 99 ? "99+" : count}
  </span>
);

/**
 * One frame for every screen. On a phone the page runs edge to edge (under the bars of Telegram in full screen) and a
 * capsule of glass at the bottom holds the sections, a lens under the chosen one. On a computer a menu of glass on the
 * left (the name of the app, the sections, who is signed in) and a header with the section and the way out.
 */
export function Shell({ me, sections, tabs, active, waiting, onOpen, onBack, onSignOut, children }: Props) {
  const t = useT();
  const appName = me.company.appName;
  const title = t(SECTIONS[active].label);
  // The tab under the lens: the section itself, or the settings for a section opened from there.
  const activeTab = tabs.includes(active) ? active : "settings";
  // Telegram full screen: the name of the page is said in the row of Telegram's buttons only once the page's own name
  // has gone up under them, so that two names of one page are not read at once.
  const pageTitle = useRef<HTMLDivElement>(null);
  const fade = useRef<HTMLDivElement>(null);
  const [titleGone, setTitleGone] = useState(false);
  useEffect(() => {
    const look = () => {
      const own = pageTitle.current;
      setTitleGone(!own || own.getBoundingClientRect().bottom <= (fade.current?.offsetHeight ?? 0) - 12);
    };
    look();
    window.addEventListener("scroll", look, { passive: true });
    window.addEventListener("resize", look);
    return () => {
      window.removeEventListener("scroll", look);
      window.removeEventListener("resize", look);
    };
  }, [active]);

  return (
    <div className="min-h-dvh min-[960px]:grid min-[960px]:grid-cols-[264px_minmax(0,1fr)]">
      <aside className="glass-card sticky top-4 m-4 mr-0 hidden h-[calc(100dvh-2rem)] flex-col overflow-y-auto rounded-xl px-3 py-4 min-[960px]:flex">
        <div className="mb-5 flex items-center gap-2.5 px-2">
          <Brand appName={appName} />
          <span className="grid min-w-0 leading-tight">
            <h1 className="truncate text-[17px]">{appName}</h1>
            <small className="truncate text-[12px] text-muted-foreground">{me.company.name}</small>
          </span>
        </div>
        <nav aria-label={t("nav.sections")} className="grid gap-0.5">
          {sections.map((key) => (
            <button
              key={key}
              type="button"
              aria-current={key === active ? "page" : undefined}
              className={cn(
                "flex h-11 cursor-pointer items-center gap-3 rounded-[14px] px-3 text-left text-[15px] font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                key === active && "bg-primary text-primary-foreground shadow-[inset_0_1px_0_var(--primary-highlight)] hover:bg-primary hover:text-primary-foreground",
              )}
              onClick={() => onOpen(key)}
            >
              <Icon name={SECTIONS[key].icon} size={20} />
              {t(SECTIONS[key].label)}
              {waiting[key] ? <Count count={waiting[key]} className="ml-auto" /> : null}
            </button>
          ))}
        </nav>
        <div className="mt-auto flex items-center gap-3 border-t px-2 pt-3">
          <span aria-hidden="true" className="grid size-[38px] flex-none place-items-center rounded-full bg-accent text-[13.5px] font-semibold text-muted-foreground">
            {initials(me.user.name)}
          </span>
          <span className="grid min-w-0 leading-tight">
            <span className="truncate font-semibold">{me.user.name}</span>
            <span className="truncate text-[12.5px] text-muted-foreground">{t(`role.${me.role}`)}</span>
          </span>
        </div>
      </aside>

      <div className="flex min-w-0 flex-col">
        {/* A computer: the section and the way out. Sticky, so it needs a ground of its own: the page scrolls under
            a frosted strip, not through the words. */}
        <header className="sticky top-0 z-10 hidden min-h-16 items-center justify-between gap-4 bg-background/75 px-6 pt-3 pb-3 backdrop-blur-xl min-[960px]:flex">
          <h2 className="truncate text-2xl tracking-tight">{title}</h2>
          <Button type="button" variant="outline" size="sm" onClick={onSignOut}>
            <Icon name="logout" size={18} />
            {t("settings.signOut")}
          </Button>
        </header>

        {/* A phone: the page under the bars of Telegram (or of the phone), above the bottom bar. */}
        <main className="app-page grid min-w-0 content-start gap-4 px-4 min-[960px]:px-6 min-[960px]:pt-4 min-[960px]:pb-8">
          {/* Inside Telegram its own back button takes the place of this one. */}
          {onBack && (
            <button
              type="button"
              className="-ml-1 flex w-fit cursor-pointer items-center gap-1 rounded-md text-[15px] font-semibold text-muted-foreground min-[960px]:hidden [.tg-app_&]:hidden"
              onClick={onBack}
            >
              <Icon name="chevronLeft" size={18} stroke={2.2} />
              {t("section.settings")}
            </button>
          )}
          {/* A driver has no heading of the page on a phone: the bottom bar and the row of Telegram name the section,
              and his screen starts with the trip. */}
          {me.role !== "driver" && (
            <div className="flex items-center gap-3 min-[960px]:hidden" ref={pageTitle}>
              <Brand appName={appName} />
              <span className="grid min-w-0 flex-1 leading-tight">
                <span className="truncate text-[12.5px] font-semibold text-muted-foreground">{appName}</span>
                <h2 className="truncate text-[26px] leading-tight font-extrabold tracking-tight">{title}</h2>
              </span>
            </div>
          )}
          {children}
        </main>
      </div>

      <div className="tg-fade" aria-hidden="true" ref={fade} />
      <div className="tg-title" aria-hidden="true" data-shown={titleGone || undefined}>
        {title}
      </div>
      <TabBar tabs={tabs} active={activeTab} waiting={waiting} onOpen={onOpen} />
    </div>
  );
}

/**
 * The bottom bar of a phone: a capsule of glass over the bottom of the page, the lens sliding under the chosen button.
 * Not on a computer, which has the menu on the left.
 */
function TabBar({ tabs, active, waiting, onOpen }: { tabs: readonly SectionKey[]; active: SectionKey; waiting: Waiting; onOpen: (key: SectionKey) => void }) {
  const t = useT();
  const bar = useRef<HTMLElement>(null);
  const [lens, setLens] = useState<{ left: number; width: number } | null>(null);
  const [pressed, setPressed] = useState(false);

  useLayoutEffect(() => {
    const place = () => {
      const button = bar.current?.querySelector<HTMLElement>(`[data-tab="${active}"]`);
      if (button) setLens({ left: button.offsetLeft, width: button.offsetWidth });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [active, tabs]);

  return (
    <div className="tabbar-wrap pointer-events-none fixed inset-x-0 bottom-0 z-30 min-[960px]:hidden">
      <div className="tb-fade" aria-hidden="true" />
      <nav
        ref={bar}
        aria-label={t("nav.tabs")}
        className={cn("glass-bar pointer-events-auto relative mx-auto flex h-16 w-[calc(100%-1.5rem)] max-w-[420px] rounded-[32px] p-[5px] select-none", pressed && "[&_.lens]:scale-[1.07]")}
        onPointerDown={() => setPressed(true)}
        onPointerUp={() => setPressed(false)}
        onPointerLeave={() => setPressed(false)}
      >
        {lens && (
          <span
            aria-hidden="true"
            className="lens absolute top-[5px] bottom-[5px] left-0 rounded-[27px] transition-[transform,width,scale] duration-500 ease-[cubic-bezier(.34,1.45,.64,1)] motion-reduce:transition-none"
            style={{ width: lens.width, transform: `translateX(${lens.left}px)`, background: "var(--lens)", boxShadow: "inset 0 1px 0 var(--lens-highlight), var(--lens-shadow)" }}
          />
        )}
        {tabs.map((key) => (
          <button
            key={key}
            type="button"
            data-tab={key}
            aria-label={waiting[key] ? t("nav.waiting", { section: t(SECTIONS[key].label), count: waiting[key] }) : undefined}
            aria-current={key === active ? "page" : undefined}
            className={cn(
              "relative z-[1] flex min-w-0 cursor-pointer flex-col items-center justify-center gap-[3px] rounded-[27px] text-[10.5px] font-semibold tracking-[.01em] text-muted-foreground -outline-offset-2 transition-colors",
              // Up to four buttons share the bar alike. A full bar of five gives each the width of its word and an
              // equal part of what is left: alike, the longest word would be cut off on a phone 360 wide.
              tabs.length > TAB_SLOTS ? "flex-auto" : "flex-1",
              key === active && "text-foreground",
            )}
            onClick={() => onOpen(key)}
          >
            <span className="relative">
              <Icon name={SECTIONS[key].icon} size={23} />
              {waiting[key] ? <Count count={waiting[key]} className="absolute -top-1.5 left-3.5" /> : null}
            </span>
            <span className="max-w-full truncate px-0.5">{t(SECTIONS[key].label)}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
