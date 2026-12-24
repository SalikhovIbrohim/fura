import type { Mark } from "@/api";
import { useLang } from "@/i18n-context";
import { cn } from "@/lib/utils";
import { MAP_HEIGHT, MAP_WIDTH, mapFrame, placeLabels, ROADS, TOWNS, type Spot } from "@/map";

/** Where the truck has been, on a drawn map: its marks joined by a line, the last one large; one outside of every point in amber. */
export function TripMap({ marks, label }: { marks: readonly Mark[]; label: string }) {
  const lang = useLang();
  const placed = marks.filter((mark): mark is Mark & Spot => mark.lat !== null && mark.lng !== null);
  if (placed.length === 0) return null;
  const at = mapFrame(placed);
  const line = (spots: readonly Spot[]) => spots.map((spot) => `${at(spot).x.toFixed(1)},${at(spot).y.toFixed(1)}`).join(" ");
  const towns = Object.values(TOWNS)
    .map((town) => ({ name: town[lang], ...at(town) }))
    .filter((town) => town.x > 0 && town.x < MAP_WIDTH && town.y > 0 && town.y < MAP_HEIGHT);
  return (
    <div className="glass-card overflow-hidden rounded-[22px]" data-map>
      <svg viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`} className="block h-auto w-full" role="img" aria-label={label}>
        {ROADS.map((road, index) => (
          <polyline key={index} points={line(road.map((key) => TOWNS[key]))} className="fill-none stroke-faint-foreground opacity-50" strokeWidth="1.2" />
        ))}
        {towns.map((town) => (
          <circle key={town.name} cx={town.x} cy={town.y} r="2.5" className="fill-faint-foreground" />
        ))}
        {placeLabels(towns).map((name) => (
          <text key={name.name} x={name.x} y={name.y} textAnchor={name.end ? "end" : "start"} className="fill-muted-foreground text-[10px] font-medium">
            {name.name}
          </text>
        ))}
        <polyline points={line(placed)} className="fill-none stroke-foreground" strokeWidth="2.2" strokeLinejoin="round" />
        {placed.map((mark, index) => (
          <circle key={mark.id} cx={at(mark).x} cy={at(mark).y} r={index === placed.length - 1 ? 6.5 : 4} strokeWidth="2" className={cn("stroke-background", mark.point === null ? "fill-warning" : index === placed.length - 1 ? "fill-success" : "fill-foreground")} />
        ))}
      </svg>
    </div>
  );
}
