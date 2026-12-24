/**
 * The drawn map of the way of a trip (docs/spec.md, section 28): the towns and the roads between them that a fleet of
 * Tashkent knows, and where a place stands on the drawing. No tiles and no other service: it opens with the page.
 */

export type Spot = { lat: number; lng: number };
export type Town = Spot & { ru: string; uz: string };

export const TOWNS = {
  tashkent: { ru: "Ташкент", uz: "Toshkent", lat: 41.3, lng: 69.25 },
  samarkand: { ru: "Самарканд", uz: "Samarqand", lat: 39.65, lng: 66.96 },
  andijan: { ru: "Андижан", uz: "Andijon", lat: 40.78, lng: 72.34 },
  shymkent: { ru: "Шымкент", uz: "Chimkent", lat: 42.3, lng: 69.6 },
  almaty: { ru: "Алматы", uz: "Olmaota", lat: 43.24, lng: 76.9 },
  astana: { ru: "Астана", uz: "Ostona", lat: 51.13, lng: 71.4 },
  bishkek: { ru: "Бишкек", uz: "Bishkek", lat: 42.87, lng: 74.6 },
  kashgar: { ru: "Кашгар", uz: "Qashqar", lat: 39.47, lng: 76 },
  kyzylorda: { ru: "Кызылорда", uz: "Qizilorda", lat: 44.85, lng: 65.5 },
  aktobe: { ru: "Актобе", uz: "Aqtoʻbe", lat: 50.28, lng: 57.2 },
  samara: { ru: "Самара", uz: "Samara", lat: 53.2, lng: 50.15 },
  kazan: { ru: "Казань", uz: "Qozon", lat: 55.79, lng: 49.12 },
  moscow: { ru: "Москва", uz: "Moskva", lat: 55.75, lng: 37.6 },
  minsk: { ru: "Минск", uz: "Minsk", lat: 53.9, lng: 27.57 },
  petersburg: { ru: "Санкт-Петербург", uz: "Sankt-Peterburg", lat: 59.94, lng: 30.31 },
  yekaterinburg: { ru: "Екатеринбург", uz: "Yekaterinburg", lat: 56.84, lng: 60.6 },
  novosibirsk: { ru: "Новосибирск", uz: "Novosibirsk", lat: 55.03, lng: 82.9 },
} as const satisfies Record<string, Town>;

type TownKey = keyof typeof TOWNS;

export const ROADS: ReadonlyArray<readonly TownKey[]> = [
  ["samarkand", "tashkent", "shymkent", "bishkek", "almaty"],
  ["andijan", "tashkent"],
  ["shymkent", "kyzylorda", "aktobe", "samara", "moscow", "minsk"],
  ["samara", "kazan", "moscow", "petersburg"],
  ["almaty", "astana", "yekaterinburg", "samara"],
  ["astana", "novosibirsk"],
  ["bishkek", "kashgar"],
];

export const MAP_WIDTH = 360;
export const MAP_HEIGHT = 230;
/** How many degrees of latitude the drawing shows at the least: one mark alone is still seen among its towns. */
const LEAST_SPAN = 4;

/** Puts the places on a drawing that holds them all with a margin: the same scale both ways. */
export function mapFrame(spots: readonly Spot[]): (spot: Spot) => { x: number; y: number } {
  const lats = spots.map((spot) => spot.lat);
  const lngs = spots.map((spot) => spot.lng);
  const middle = { lat: (Math.min(...lats) + Math.max(...lats)) / 2, lng: (Math.min(...lngs) + Math.max(...lngs)) / 2 };
  // A degree of longitude is shorter the further north it is.
  const narrow = Math.cos((middle.lat * Math.PI) / 180);
  const high = Math.max(LEAST_SPAN, (Math.max(...lats) - Math.min(...lats)) * 1.45);
  const wide = Math.max(LEAST_SPAN, (Math.max(...lngs) - Math.min(...lngs)) * narrow * 1.35);
  const scale = Math.min(MAP_HEIGHT / high, MAP_WIDTH / wide);
  return (spot) => ({ x: MAP_WIDTH / 2 + (spot.lng - middle.lng) * narrow * scale, y: MAP_HEIGHT / 2 - (spot.lat - middle.lat) * scale });
}

export type Label = { name: string; x: number; y: number; end: boolean };

/** Where the names of the towns are written: beside the town, turned to the inside at the right edge, and not over one another (a name with no room is left out). */
export function placeLabels(towns: ReadonlyArray<{ name: string; x: number; y: number }>): Label[] {
  // The dots of the towns first: a name does not cover a neighbour.
  const boxes: Array<readonly [number, number, number, number]> = towns.map((town) => [town.x - 3, town.y - 3, town.x + 3, town.y + 3]);
  const labels: Label[] = [];
  for (const town of towns) {
    const width = town.name.length * 6.2;
    const end = town.x + width + 8 > MAP_WIDTH;
    for (const y of [town.y + 12, town.y - 6]) {
      const x = end ? town.x - 6 : town.x + 6;
      const box = [end ? x - width : x, y - 9, end ? x : x + width, y + 2] as const;
      if (box[0] < 0 || box[1] < 0 || box[3] > MAP_HEIGHT || boxes.some((other) => box[0] < other[2] && other[0] < box[2] && box[1] < other[3] && other[1] < box[3])) continue;
      boxes.push(box);
      labels.push({ name: town.name, x, y, end });
      break;
    }
  }
  return labels;
}
