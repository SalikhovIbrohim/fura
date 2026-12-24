import { useId, useState, type ReactNode } from "react";
import type { Overview, Todo } from "@/api";
import { magnitude } from "@/cash";
import { Icon } from "@/components/icons";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { wholeDollars } from "@/driver";
import { formatLiters } from "@/expenses";
import type { Translate } from "@/i18n";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { addUp, daysKey, monthAgainst, monthName, monthShort, paperRenew, profitChange, shares, shortPlate, smooth, todoKey } from "@/overview";
import { signOf } from "@/reports";
import { Fact, Facts } from "../driver/parts";
import { FewRows, Row, Rows, SectionTitle } from "./parts";

/**
 * The first screen of the owner answers four questions (docs/spec.md, section 27): how much was earned, do the trucks
 * work, what has to be done, where the money is. Everything else is one press deeper.
 */

const cardClass = "glass-card rounded-[26px] px-4 py-4";
const Small = ({ children }: { children: ReactNode }) => <span className="block text-[13px] text-muted-foreground">{children}</span>;

// -----------------------------------------------------------------------------------------------------------------
// How much was earned

const [WIDTH, HEIGHT] = [600, 100];

function ProfitCard({ profit }: { profit: Overview["profit"] }) {
  const t = useT();
  const id = useId();
  const [at, setAt] = useState(profit.length - 1);
  const values = profit.map((item) => Math.max(0, Number(item.profitUsdMinor)));
  const top = Math.max(...values, 1);
  const points = values.map((value, index) => [((index + 0.5) * WIDTH) / values.length, HEIGHT - (value / top) * HEIGHT] as const);
  const line = smooth(points);
  const [first, last, chosen, month] = [points[0]!, points.at(-1)!, points[at]!, profit[at]!];
  const change = profitChange(profit, at);
  const spot = { left: `${(chosen[0] / WIDTH) * 100}%` };
  return (
    <section className="profit-card overflow-hidden rounded-[26px] px-4 pt-4 pb-1.5 shadow-[var(--shadow)]" aria-label={t("owner.profit", { month: t(monthName(month.month)) })} data-card="profit">
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <span className="block text-[13px] text-white/70">{t("owner.profit", { month: t(monthName(month.month)) })}</span>
          <b className={cn("block text-[34px] leading-tight font-bold tracking-tight tabular-nums", signOf(month.profitUsdMinor) < 0 && "text-[#ff8d84]")} data-profit={month.profitUsdMinor}>
            {wholeDollars(month.profitUsdMinor)}
          </b>
        </div>
        {change !== null && (
          <span className={cn("mt-0.5 flex-none rounded-full px-2.5 py-1 text-[12.5px] font-semibold whitespace-nowrap", change < 0 ? "bg-[rgba(255,106,95,.2)] text-[#ff9d95]" : "bg-[rgba(69,212,131,.18)] text-[#6fe3a1]")}>
            {t("owner.profit.change", { percent: `${change < 0 ? "\u{2212}" : "+"}${Math.abs(change)}`, month: t(monthAgainst(profit[at - 1]!.month)) })}
          </span>
        )}
      </div>
      <div className="relative -mx-4 mt-4 h-[74px]" aria-hidden="true">
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" className="block size-full overflow-visible">
          <defs>
            <linearGradient id={`${id}-under`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity=".28" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${id}-sides`}>
              <stop offset="0" stopColor="#fff" stopOpacity="0" />
              <stop offset=".22" stopColor="#fff" />
              <stop offset=".78" stopColor="#fff" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <mask id={`${id}-mask`} maskUnits="userSpaceOnUse" x="0" y="0" width={WIDTH} height={HEIGHT}>
              <rect x={first[0]} width={last[0] - first[0]} height={HEIGHT} fill={`url(#${id}-sides)`} />
            </mask>
          </defs>
          <path fill={`url(#${id}-under)`} mask={`url(#${id}-mask)`} d={`${line}L${last[0]},${HEIGHT}L${first[0]},${HEIGHT}Z`} />
          <path d={line} fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="absolute bottom-0 -ml-px w-0.5 bg-gradient-to-b from-white/60 to-transparent" style={{ ...spot, top: `${(chosen[1] / HEIGHT) * 100}%` }} />
        <span className="absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_0_0_5px_rgba(255,255,255,.22)]" style={{ ...spot, top: `${(chosen[1] / HEIGHT) * 100}%` }} />
      </div>
      {/* A press anywhere above the name of a month picks it. */}
      <div className="relative -mx-4 -mt-[74px] flex">
        {profit.map((item, index) => (
          <button
            key={item.month}
            type="button"
            aria-pressed={index === at}
            aria-label={`${t(monthName(item.month))}: ${wholeDollars(item.profitUsdMinor)}`}
            className={cn("flex h-[108px] min-w-0 flex-1 cursor-pointer items-end justify-center pb-2 text-[13px] text-white/65 -outline-offset-4", index === at && "font-bold text-white")}
            onClick={() => setAt(index)}
          >
            {t(monthShort(item.month))}
          </button>
        ))}
      </div>
    </section>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// Do the trucks work

const Lorry = () => (
  <svg viewBox="0 0 52 25" className="h-[19px] w-10 max-w-full" aria-hidden="true" fill="currentColor">
    <rect x="1" y="1.5" width="33" height="16.5" rx="2.4" />
    <path d="M36 6.8c0-1 .7-1.7 1.7-1.7h5c1 0 1.9.5 2.4 1.4l2.9 5.2c1.7.4 2.6 1.3 2.6 2.9V18H36z" />
    <path d="M39.2 7.6h3.2c.5 0 .8.2 1 .6l2 3.7h-6.2z" fill="var(--hole)" />
    <path d="M3 18h47.6v1.6H3z" />
    {[8, 15.6, 42.6].map((x) => (
      <g key={x}>
        <circle cx={x} cy="20.6" r="3.4" />
        <circle cx={x} cy="20.6" r="1.3" fill="var(--hole)" />
      </g>
    ))}
  </svg>
);

type OverviewTruck = Overview["trucks"][number];
/** So many trucks stand side by side on a phone. */
const IN_ROW = 6;

/** The trucks on the road and the trucks in the yard are two pictures, so a truck that drives needs no word under it. */
function Lane({ road, trucks, onTruck }: { road: boolean; trucks: readonly OverviewTruck[]; onTruck: (id: number) => void }) {
  const t = useT();
  const rows: OverviewTruck[][] = [];
  for (let index = 0; index < trucks.length; index += IN_ROW) rows.push(trucks.slice(index, index + IN_ROW));
  return rows.map((row) => (
    <div key={row[0]!.id} className={cn("relative mt-2 grid grid-cols-6 overflow-hidden rounded-[15px] first-of-type:mt-3", road ? "lane-road" : "lane-yard")}>
      {row.map((truck, index) => (
        <button
          key={truck.id}
          type="button"
          className={cn("relative grid min-w-0 cursor-pointer content-center justify-items-center -outline-offset-2", road ? "h-16 pb-1.5" : "h-[76px]", !road && index > 0 && "border-l border-border")}
          aria-label={`${truck.plate}, ${t(`truck.state.${truck.state}`)}`}
          data-truck={truck.id}
          data-state={truck.state}
          onClick={() => onTruck(truck.id)}
        >
          <b className="mb-1 max-w-full truncate px-0.5 text-[13.5px] leading-tight font-bold tabular-nums">{shortPlate(truck.plate)}</b>
          <span className={cn("grid", truck.state === "idle" && "text-[var(--yard-idle)]")}>
            <Lorry />
          </span>
          {!road && (
            <span className={cn("mt-1 text-[11px] leading-tight font-medium whitespace-nowrap", truck.state === "idle" && "text-warning")}>
              {truck.state === "ready" ? t("truck.lane.ready") : truck.days === null ? t("truck.lane.idle") : truck.days === 0 ? t("truck.lane.today") : t("truck.lane.days", { count: truck.days })}
            </span>
          )}
        </button>
      ))}
    </div>
  ));
}

function FleetCard({ trucks, onTruck }: { trucks: Overview["trucks"]; onTruck: (id: number) => void }) {
  const t = useT();
  const going = trucks.filter((truck) => truck.state === "go");
  const ready = trucks.filter((truck) => truck.state === "ready");
  // The one that has stood the longest is the first.
  const idle = trucks.filter((truck) => truck.state === "idle").sort((a, b) => (b.days ?? -1) - (a.days ?? -1));
  return (
    <section className={cardClass} aria-label={t("owner.fleet")} data-card="fleet">
      <div className="flex items-start justify-between gap-2.5">
        <div>
          <Small>{t("owner.fleet")}</Small>
          {trucks.length === 0 ? (
            <span className="block pt-1 text-[15px]">{t("owner.fleet.none")}</span>
          ) : (
            <b className="block text-[28px] leading-tight font-bold tracking-tight">
              {going.length}
              <span className="ml-1.5 text-[14.5px] font-medium tracking-normal text-muted-foreground">{t("owner.fleet.going", { count: trucks.length })}</span>
            </b>
          )}
        </div>
        {idle.length > 0 && <span className="mt-0.5 flex-none rounded-full bg-warning-bg px-2.5 py-1 text-[12.5px] font-semibold text-warning">{t("owner.fleet.idle", { count: idle.length })}</span>}
      </div>
      <Lane road trucks={going} onTruck={onTruck} />
      <Lane road={false} trucks={[...ready, ...idle]} onTruck={onTruck} />
    </section>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// What has to be done

const capital = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);

/** A matter in words: what to do, why, and about whom. */
function matter(item: Todo, today: string, t: Translate): { title: string; text: string; end: string } {
  const days = (count: number) => t(daysKey(count), { count });
  switch (item.kind) {
    case "confirm":
      return { title: t("todo.confirm"), text: capital(item.about.map((what) => t(`todo.confirm.${what}`)).join(", ")), end: String(item.count) };
    case "denied":
      return { title: t("todo.denied"), text: t("todo.denied.why", { name: item.driver.name }), end: "" };
    case "confirmTrip":
      return { title: t("todo.confirmTrip"), text: t("todo.confirmTrip.why"), end: item.plate };
    case "buildTrip":
      return { title: t("todo.build"), text: item.going ? t("todo.build.going") : item.days ? t("todo.build.idle", { days: days(item.days) }) : t("todo.build.free"), end: item.plate };
    case "call":
      return {
        title: t("todo.call"),
        text: item.reason === "quiet" ? t("todo.call.quiet", { days: days(item.days ?? 1) }) : t("todo.call.coupons", { liters: formatLiters(item.litersMilli ?? "0"), when: t(item.until === today ? "when.today" : "when.tomorrow") }),
        end: item.driver.name,
      };
    case "paper":
      return { title: t(paperRenew(item.paper)), text: item.daysLeft < 0 ? t("todo.paper.over") : item.daysLeft === 0 ? t("todo.paper.last") : t("todo.paper.left", { days: days(item.daysLeft) }), end: item.plate };
    case "tank":
      return { title: t("todo.tank"), text: t("todo.tank.why"), end: t("truck.liters", { value: formatLiters(item.litersMilli) }) };
    case "coupons":
      return { title: t("todo.coupons"), text: t(item.until === today ? "todo.coupons.today" : "todo.coupons.tomorrow"), end: t("truck.liters", { value: formatLiters(item.litersMilli) }) };
  }
}

function TodoList({ overview, onTodo }: { overview: Overview; onTodo: (item: Todo) => void }) {
  const t = useT();
  if (overview.todo.length === 0) return null;
  return (
    <>
      <SectionTitle>{t("todo.title")}</SectionTitle>
      <FewRows
        label={t("todo.title")}
        count={3}
        rows={overview.todo.map((item) => {
          const { title, text, end } = matter(item, overview.today, t);
          return (
            <Row
              key={todoKey(item)}
              data-todo={item.kind}
              title={title}
              text={text}
              end={
                item.kind === "confirm" ? (
                  <span className="inline-grid h-[22px] min-w-[22px] place-items-center rounded-full bg-destructive px-1.5 text-[12px] font-bold text-white">{end}</span>
                ) : (
                  <span className="block max-w-[132px] truncate font-medium text-muted-foreground">{end}</span>
                )
              }
              onClick={() => onTodo(item)}
            />
          );
        })}
      />
    </>
  );
}

// -----------------------------------------------------------------------------------------------------------------
// Where the money is

export type MoneyPlace = "cash" | "drivers" | "clients";
const PARTS = [
  { place: "cash", tone: "bg-foreground" },
  { place: "drivers", tone: "bg-[var(--part-2)]" },
  { place: "clients", tone: "bg-[var(--part-3)]" },
] as const satisfies ReadonlyArray<{ place: MoneyPlace; tone: string }>;
const inPlace = (money: Overview["money"]): Record<MoneyPlace, string> => ({ cash: money.cashUsdMinor, drivers: money.driversUsdMinor, clients: money.clientsUsdMinor });

function MoneyCard({ money, onPlace, onWealth }: { money: Overview["money"]; onPlace: (place: MoneyPlace) => void; onWealth: () => void }) {
  const t = useT();
  const minors = inPlace(money);
  const widths = shares(PARTS.map(({ place }) => minors[place]));
  return (
    <section className={cn(cardClass, "pb-2.5")} aria-label={t("money.title")} data-card="money">
      <button type="button" className="flex w-full cursor-pointer items-center justify-between gap-2.5 text-left" onClick={onWealth} data-action="wealth">
        <span className="min-w-0">
          <Small>{t("money.title")}</Small>
          <b className="block text-[28px] leading-tight font-bold tracking-tight tabular-nums">{wholeDollars(addUp(Object.values(minors)))}</b>
        </span>
        <Icon name="chevronRight" size={16} stroke={2.2} className="text-faint-foreground" />
      </button>
      <div className="mt-3 flex h-3 gap-0.5 overflow-hidden rounded-[4px]" aria-hidden="true">
        {PARTS.map(({ place, tone }, index) => widths[index]! > 0 && <span key={place} className={cn("min-w-1", tone)} style={{ flexGrow: widths[index], flexBasis: 0 }} />)}
      </div>
      <div className="mt-2 grid grid-cols-[1fr_1fr_1.1fr] gap-1.5">
        {PARTS.map(({ place, tone }) => (
          <button key={place} type="button" className="min-w-0 cursor-pointer rounded-[10px] py-1.5 text-left" onClick={() => onPlace(place)} data-place={place}>
            <span className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
              <span aria-hidden="true" className={cn("size-2 flex-none rounded-[3px]", tone)} />
              <span className="truncate">{t(`money.${place}`)}</span>
            </span>
            <b className={cn("mt-0.5 block text-[15.5px] font-bold tabular-nums", signOf(minors[place]) < 0 && "text-destructive")}>{wholeDollars(minors[place])}</b>
          </button>
        ))}
      </div>
    </section>
  );
}

/** Everything the company has and owes, and what is left of it. */
export function WealthSheet({ money }: { money: Overview["money"] }) {
  const t = useT();
  const rows = [
    ["money.cash", money.cashUsdMinor],
    ["money.drivers", money.driversUsdMinor],
    ["money.clients", money.clientsUsdMinor],
    ["money.pending", money.pendingUsdMinor],
    ["money.coupons", money.couponsUsdMinor],
    ["money.tank", money.tankUsdMinor],
    ["money.papers", money.papersUsdMinor],
    ["money.suppliers", money.suppliersUsdMinor],
    ["money.salaries", money.salariesUsdMinor],
    ["money.prepaid", money.prepaidUsdMinor],
  ] as const;
  return (
    <>
      <DialogTitle className="text-[21px]">{t("money.wealth")}</DialogTitle>
      <DialogDescription className="sr-only">{t("money.wealth")}</DialogDescription>
      <Facts>
        {rows
          .filter(([, minor]) => magnitude(minor).length > 2)
          .map(([key, minor]) => (
            <Fact key={key} name={t(key)}>
              {wholeDollars(minor)}
            </Fact>
          ))}
      </Facts>
      <div className="flex items-baseline justify-between gap-4 px-4 text-[18px] font-bold" data-whole>
        <span>{t("money.whole")}</span>
        <span className="tabular-nums">{wholeDollars(addUp(rows.map(([, minor]) => minor)))}</span>
      </div>
    </>
  );
}

export type HomeProps = { overview: Overview; onTruck: (id: number) => void; onTodo: (item: Todo) => void; onPlace: (place: MoneyPlace) => void; onWealth: () => void; onRepairs: () => void };

export function OwnerHome({ overview, onTruck, onTodo, onPlace, onWealth, onRepairs }: HomeProps) {
  const t = useT();
  return (
    <>
      <ProfitCard profit={overview.profit} />
      <FleetCard trucks={overview.trucks} onTruck={onTruck} />
      <TodoList overview={overview} onTodo={onTodo} />
      <MoneyCard money={overview.money} onPlace={onPlace} onWealth={onWealth} />
      <Rows>
        <Row title={t("repair.title")} aside={t(monthName(overview.today))} end={wholeDollars(overview.repairUsdMinor)} onClick={onRepairs} data-row="repairs" />
      </Rows>
    </>
  );
}
