import type { Mark, MyRoad, Way } from "@/api";
import { Icon } from "@/components/icons";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { grouped } from "@/driver";
import { useT } from "@/i18n-context";
import { cn } from "@/lib/utils";

/** The way of the trip (docs/spec.md, section 21): a line with the stops by their distance, and the whole of it on a sheet. */

const useLeft = () => {
  const t = useT();
  return (km: number) => (km < 10 ? t("drv.way.near") : t("drv.way.about", { km: grouped(km) }));
};

export function WayLine({ way, onOpen }: { way: Way; onOpen: () => void }) {
  const t = useT();
  const left = useLeft();
  // Before the last stop the two distances are one.
  const next = way.next !== null && way.stops.at(-1)?.name !== way.next.name ? way.next : null;
  return (
    <button type="button" className="grid w-full cursor-pointer gap-3 text-left" onClick={onOpen} data-way aria-label={`${way.from} → ${way.to}`}>
      <span className="flex items-baseline justify-between gap-2 text-[16px] font-semibold">
        <span className="min-w-0 truncate">{way.from}</span>
        <span className="flex flex-none items-center text-[14px] font-normal text-muted-foreground">
          {t("drv.way.more")}
          <Icon name="chevronRight" size={15} />
        </span>
        <span className="min-w-0 truncate text-right">{way.to}</span>
      </span>
      <span className="relative mx-2 my-1.5 block h-[7px] rounded-full bg-accent" aria-hidden="true">
        <span className="absolute inset-y-0 left-0 rounded-full bg-success" style={{ width: `${way.percent}%` }} />
        {way.stops.map((stop, index) => (
          <span
            key={index}
            className={cn("absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-faint-foreground bg-background", stop.city ? "size-4" : "size-[11px]", stop.done && "border-success bg-success")}
            style={{ left: `${stop.percent}%` }}
          />
        ))}
        <span className="absolute top-1/2 size-[22px] -translate-x-1/2 -translate-y-1/2 rounded-full border-4 border-background bg-primary shadow-[0_1px_5px_rgba(0,0,0,.35)]" style={{ left: `${way.percent}%` }} />
      </span>
      <span className="grid gap-1.5 text-[15px] text-muted-foreground">
        {next && (
          <span className="flex justify-between gap-3">
            {t("drv.way.toNext")}
            <b className="text-foreground tabular-nums">{left(next.leftKm)}</b>
          </span>
        )}
        <span className="flex justify-between gap-3">
          {t("drv.way.toEnd")}
          <b className="text-foreground tabular-nums">{left(way.leftKm)}</b>
        </span>
      </span>
    </button>
  );
}

const two = (value: number) => String(value).padStart(2, "0");
/** When a mark was made, by the clock of the phone: "24.12, 14:05". */
export const markTime = (iso: string): string => {
  const at = new Date(iso);
  return `${two(at.getDate())}.${two(at.getMonth() + 1)}, ${two(at.getHours())}:${two(at.getMinutes())}`;
};

/** The whole way: where he marked and when, where he is, what is ahead and how far. */
export function WaySheet({ road, way }: { road: MyRoad; way: Way }) {
  const t = useT();
  const left = useLeft();
  const km = (value: number) => t("trips.km", { value: grouped(value) });
  const last: Mark | undefined = road.marks.at(-1);
  const done = way.stops.filter((stop) => stop.done).length;
  const at = way.stops[done - 1];
  // He stands at the last stop he passed when his last mark is the mark of that stop.
  const here = at?.mark != null && at.mark.odometerKm === last?.odometerKm;
  type Row = { state: "done" | "here" | "ahead"; name: string; small: string; right: string };
  const rows: Row[] = way.stops.flatMap((stop, index): Row[] => {
    if (here && index === done - 1) return [{ state: "here", name: stop.name, small: `${t("drv.way.here")} · ${markTime(stop.mark!.happenedAt)}`, right: km(stop.mark!.odometerKm) }];
    if (!stop.done) return [{ state: "ahead", name: stop.name, small: "", right: left(stop.leftKm) }];
    // A point he drove past without a mark says nothing; a city does.
    if (stop.mark === null && !stop.city) return [];
    return [{ state: "done", name: stop.name, small: stop.mark ? markTime(stop.mark.happenedAt) : t("drv.way.noMark"), right: stop.mark ? km(stop.mark.odometerKm) : "" }];
  });
  if (!here && last) {
    const before = rows.filter((row) => row.state === "done").length;
    rows.splice(before, 0, { state: "here", name: t("drv.way.hereNow"), small: markTime(last.happenedAt), right: km(last.odometerKm) });
  }
  return (
    <div className="grid gap-4">
      <DialogTitle className="text-[22px]">{`${way.from} → ${way.to}`}</DialogTitle>
      <DialogDescription className="sr-only">{t("drv.way.toEnd")}</DialogDescription>
      <div className="grid grid-cols-2 gap-2.5">
        {(
          [
            ["drv.way.driven", km(way.drivenKm)],
            ["drv.way.left", left(way.leftKm)],
          ] as const
        ).map(([name, value]) => (
          <div key={name} className="glass-card grid rounded-[20px] px-4 py-3 text-[14px] text-muted-foreground">
            {t(name)}
            <b className="text-[19px] text-foreground tabular-nums">{value}</b>
          </div>
        ))}
      </div>
      <ol className="glass-card rounded-[22px] px-4 py-1.5">
        {rows.map((row, index) => (
          <li key={index} className="relative flex min-h-[56px] items-center gap-3.5 text-[16px]" data-stop={row.state}>
            {index < rows.length - 1 && <span aria-hidden="true" className={cn("absolute top-1/2 left-[6px] h-full w-[3px] bg-accent", row.state === "done" && "bg-success")} />}
            <span aria-hidden="true" className={cn("relative size-[15px] flex-none rounded-full border-[2.5px] border-faint-foreground bg-background", row.state === "done" && "border-success bg-success", row.state === "here" && "border-primary bg-primary")} />
            <span className="grid min-w-0 flex-1 leading-snug">
              <b className="font-semibold [overflow-wrap:anywhere]">{row.name}</b>
              {row.small && <span className="text-[13.5px] text-muted-foreground">{row.small}</span>}
            </span>
            <span className="flex-none text-[15px] font-semibold tabular-nums">{row.right}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
