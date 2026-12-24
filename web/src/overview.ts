import type { Overview, Paper, Todo } from "./api";
import type { TextKey } from "./i18n";

/** What the first screen of the owner works out from what the server counted (docs/spec.md, section 27): tested apart from the screen. */

export type Point = readonly [x: number, y: number];

const tenth = (value: number): number => Math.round(value * 10) / 10;

/** A smooth line through the points that never swings above or below its neighbours (a monotone cubic), as an SVG path. */
export function smooth(points: readonly Point[]): string {
  const [first, ...rest] = points;
  if (first === undefined) return "";
  const slopes = rest.map((point, index) => (point[1] - points[index]![1]) / (point[0] - points[index]![0]));
  const tangents = points.map((_, index) => {
    const [before, after] = [slopes[index - 1], slopes[index]];
    if (before === undefined || after === undefined) return before ?? after ?? 0;
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  });
  const curves = rest.map((point, index) => {
    const from = points[index]!;
    const third = (point[0] - from[0]) / 3;
    return `C${tenth(from[0] + third)},${tenth(from[1] + tangents[index]! * third)} ${tenth(point[0] - third)},${tenth(point[1] - tangents[index + 1]! * third)} ${tenth(point[0])},${tenth(point[1])}`;
  });
  return `M${tenth(first[0])},${tenth(first[1])}${curves.join("")}`;
}

/** By how many percent a month differs from the one before; null where a percent says nothing (no month before, a loss in either). */
export function profitChange(profit: Overview["profit"], at: number): number | null {
  const [before, now] = [profit[at - 1], profit[at]];
  if (before === undefined || now === undefined) return null;
  const [was, is] = [Number(before.profitUsdMinor), Number(now.profitUsdMinor)];
  return was <= 0 || is < 0 ? null : Math.round((is / was - 1) * 100);
}

/** The number a truck is called by among its own: the three digits of the plate, or the plate. */
export const shortPlate = (plate: string): string => /(?<!\d)\d{3}(?!\d)/.exec(plate)?.[0] ?? plate;

/** The word for so many days: Russian has three, Uzbek one, so the dictionary holds all three. */
export function daysKey(count: number): TextKey {
  const [ones, tens] = [Math.abs(count) % 10, Math.abs(count) % 100];
  if (ones === 1 && tens !== 11) return "days.one";
  return ones >= 2 && ones <= 4 && (tens < 12 || tens > 14) ? "days.few" : "days.many";
}

type MonthNumber = "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12";
const numberOf = (month: string): MonthNumber => month.slice(5, 7) as MonthNumber;
/** The month of a day or of a "YYYY-MM": its name, its short name on the line, and its name after "against". */
export const monthName = (month: string): TextKey => `month.${numberOf(month)}`;
export const monthShort = (month: string): TextKey => `monthShort.${numberOf(month)}`;
export const monthAgainst = (month: string): TextKey => `monthTo.${numberOf(month)}`;

/** A sum of cents that are whole numbers of the server. */
export const addUp = (minors: readonly string[]): string => minors.reduce((sum, minor) => sum + BigInt(minor), 0n).toString();

/** The share of each part in the whole, from 0 to 1. A part below zero has no width, one that is there is never too thin to see. */
export function shares(minors: readonly string[]): number[] {
  const parts = minors.map((minor) => Math.max(0, Number(minor)));
  const whole = parts.reduce((sum, part) => sum + part, 0);
  return parts.map((part) => (part === 0 ? 0 : Math.max(0.015, part / whole)));
}

export const paperTitle = (paper: Paper): TextKey => `paper.${paper}`;
export const paperRenew = (paper: Paper): TextKey => `todo.paper.${paper}`;

/** What tells a matter from every other: the key of its row. */
export function todoKey(item: Todo): string {
  switch (item.kind) {
    case "confirm":
    case "coupons":
    case "tank":
      return item.kind;
    case "denied":
      return `denied-${item.driver.id}`;
    case "buildTrip":
      return `build-${item.truckId}`;
    case "paper":
      return `${item.paper}-${item.truckId}`;
    default:
      return `${item.kind}-${item.tripId}`;
  }
}
