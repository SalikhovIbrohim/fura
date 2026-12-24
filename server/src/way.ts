/**
 * The way of a trip as a line of stops (docs/spec.md, section 21): the cities of its loads and the points of the admin
 * that lie between them. A city is known to the map when a point carries its name ("Алматы", or "Алматы, склад");
 * when one of the cities is not known there is no line. Kilometres are the straight line by ROAD_FACTOR: a service
 * that knows the roads may take the place of `roadKm` later.
 */

type Spot = { lat: number; lng: number };
type PointLike = Spot & { name: string; isBase: boolean };
type MarkLike = { kind: string; lat: number | null; lng: number | null; odometerKm: number; happenedAt: string; point: unknown };

export type WayStop = { name: string; city: boolean; done: boolean; percent: number; leftKm: number; mark: { odometerKm: number; happenedAt: string } | null };
export type Way = { stops: WayStop[]; from: string; to: string; toBase: boolean; percent: number; drivenKm: number; leftKm: number; next: { name: string; leftKm: number } | null };

/** How much longer the road is than the straight line. */
const ROAD_FACTOR = 1.2;
/** Closer than this to a stop is at the stop. */
const NEAR_KM = 32;
/** A point this close to a city of the way is that city, not a stop of its own. */
const SAME_PLACE_KM = 25;
/** A point is on the way when going through it makes the way no longer than this. */
const DETOUR = 1.22;

/** The straight line between two places on the globe, km. */
export function kmBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const x = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 12_742 * Math.asin(Math.min(1, Math.sqrt(x)));
}
const roadKm = (a: Spot, b: Spot): number => kmBetween(a.lat, a.lng, b.lat, b.lng) * ROAD_FACTOR;
const shortName = (name: string): string => name.split(",")[0]!.trim();
const tens = (km: number): number => Math.round(km / 10) * 10;

type Stop = Spot & { name: string; city: boolean; km: number };

export function wayOf(points: readonly PointLike[], route: readonly string[], marks: readonly MarkLike[], lastOdometerKm: number): Way | null {
  const placed = marks.filter((mark): mark is MarkLike & Spot => mark.lat !== null && mark.lng !== null);
  const last = placed.at(-1);
  if (!last || route.length < 2) return null;
  const cityOf = (name: string) => points.find((point) => shortName(point.name).toLowerCase() === name.trim().toLowerCase());
  const cities = route.map(cityOf);
  if (cities.some((city) => city === undefined)) return null;

  const build = (names: readonly PointLike[]): Stop[] => {
    const stops: Stop[] = [{ ...names[0]!, name: shortName(names[0]!.name), city: true, km: 0 }];
    for (let i = 1; i < names.length; i++) {
      const [a, b] = [names[i - 1]!, names[i]!];
      let at: Spot = a;
      const between = points
        .filter((point) => names.every((city) => kmBetween(city.lat, city.lng, point.lat, point.lng) >= SAME_PLACE_KM))
        .sort((x, y) => roadKm(a, x) - roadKm(a, y));
      for (const point of between) {
        if (roadKm(at, point) + roadKm(point, b) >= roadKm(at, b) * DETOUR) continue;
        stops.push({ lat: point.lat, lng: point.lng, name: shortName(point.name), city: false, km: 0 });
        at = point;
      }
      stops.push({ lat: b.lat, lng: b.lng, name: shortName(b.name), city: true, km: 0 });
    }
    for (let i = 1; i < stops.length; i++) stops[i]!.km = stops[i - 1]!.km + roadKm(stops[i - 1]!, stops[i]!);
    return stops;
  };

  /** How far along the stops the marks have come: at a stop, or between the two it lies closest to. Never backwards. */
  const follow = (stops: readonly Stop[], made: ReadonlyArray<Spot>): number => {
    let leg = 0;
    let position = 0;
    for (const mark of made) {
      const at = stops.findIndex((stop, index) => index >= leg && kmBetween(stop.lat, stop.lng, mark.lat, mark.lng) < NEAR_KM);
      if (at >= 0) {
        leg = at;
        position = Math.max(position, stops[at]!.km);
        continue;
      }
      let best: { extra: number; index: number } | null = null;
      for (let i = leg; i < stops.length - 1; i++) {
        const extra = roadKm(stops[i]!, mark) + roadKm(mark, stops[i + 1]!) - (stops[i + 1]!.km - stops[i]!.km);
        if (best === null || extra < best.extra - 1) best = { extra, index: i };
      }
      if (best === null) continue;
      leg = best.index;
      position = Math.max(position, Math.min(stops[leg + 1]!.km - 1, stops[leg]!.km + roadKm(stops[leg]!, mark)));
    }
    return position;
  };

  const made = placed.filter((mark) => mark.kind !== "start");
  const base = points.find((point) => point.isBase);
  let used: ReadonlyArray<MarkLike & Spot> = placed;
  let stops = build(cities as PointLike[]);
  let position = follow(stops, made);
  let end = cities.at(-1)!;
  // Everything is delivered: the way home, from the last city to the base.
  if (base && !end.isBase && position >= stops.at(-1)!.km - 1) {
    const turned = made.findIndex((_mark, index) => follow(stops, made.slice(0, index + 1)) >= stops.at(-1)!.km - 1);
    stops = build([end, base]);
    position = follow(stops, made.slice(turned + 1));
    used = made.slice(turned);
    end = base;
  }
  const total = stops.at(-1)!.km;
  if (total <= 0) return null;
  position = Math.min(total, position + Math.max(0, lastOdometerKm - last.odometerKm));
  const shown = stops.map((stop) => {
    const mark = used.find((item) => kmBetween(stop.lat, stop.lng, item.lat, item.lng) < NEAR_KM);
    return { name: stop.name, city: stop.city, done: stop.km <= position + 1, percent: (stop.km / total) * 100, leftKm: Math.max(0, tens(stop.km - position)), mark: mark ? { odometerKm: mark.odometerKm, happenedAt: mark.happenedAt } : null };
  });
  const next = shown.find((stop) => !stop.done);
  return {
    stops: shown,
    from: shown[0]!.name,
    to: shown.at(-1)!.name,
    toBase: end.isBase,
    percent: (position / total) * 100,
    drivenKm: Math.max(0, lastOdometerKm - used[0]!.odometerKm),
    leftKm: Math.max(0, tens(total - position)),
    next: next ? { name: next.name, leftKm: next.leftKm } : null,
  };
}
