import type { Category, CategoryNode } from "./api";

/**
 * What the cash desk works out, kept apart from its screen so it can be tested: amounts between the text a person
 * types or reads and the whole minor units the server keeps, the categories a form offers, and the ids a form makes.
 *
 * An amount is never a JavaScript number here. The server keeps bigint minor units (tiyin, kopecks, cents) and sends
 * them as decimal strings; a number holds whole values exactly only up to 2^53, and a decimal fraction not at all
 * (0.29 * 100 is 28.999999999999996). The text is taken apart by its digits.
 */

/** The most digits of minor units the server takes: eighteen fit a bigint with room to spare. */
export const MAX_AMOUNT_DIGITS = 18;

/**
 * The minor units of an amount as a person typed it, for a currency with `exponent` digits after the point: "1500",
 * "1 500,50", "1500.5". Blanks between the digits are dropped (the space of every kind people and phones put there);
 * a comma is a decimal point as well as a dot. When both stand in the text, the last is the decimal point and the
 * other separates thousands ("1,234.56" and "1.234,56" are the same amount), and only in groups of three.
 *
 * Null when it is not an amount to record: empty, zero, negative, letters, two decimal points, more digits after
 * the point than the currency has ("1.234" in a currency of two is not read as a thousand: it is refused), or more
 * than the server takes.
 */
export function parseAmount(text: string, exponent: number): string | null {
  const compact = text.replace(/\s+/g, "");
  const last = Math.max(compact.lastIndexOf("."), compact.lastIndexOf(","));
  let whole = compact;
  let fraction = "";
  if (last !== -1) {
    const point = compact[last]!;
    whole = compact.slice(0, last);
    fraction = compact.slice(last + 1);
    // A decimal point with nothing after it is an amount not typed to its end.
    if (fraction === "" || whole.includes(point)) return null;
    const grouping = point === "." ? "," : ".";
    if (whole.includes(grouping)) {
      if (!/^\d{1,3}(?:[.,]\d{3})+$/.test(whole)) return null;
      whole = whole.split(grouping).join("");
    }
  }
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction) || fraction.length > exponent) return null;
  const minor = (whole + fraction.padEnd(exponent, "0")).replace(/^0+(?=\d)/, "");
  return minor === "0" || minor.length > MAX_AMOUNT_DIGITS ? null : minor;
}

/** The sign, the whole part and the digits after the point of minor units of the server; null when the text is not such. */
function parts(minor: string, exponent: number): { negative: boolean; whole: string; fraction: string } | null {
  const match = /^(-?)(\d+)$/.exec(minor);
  if (!match) return null;
  const digits = match[2]!.replace(/^0+(?=\d)/, "").padStart(exponent + 1, "0");
  return {
    negative: match[1] === "-" && /[1-9]/.test(digits),
    whole: exponent === 0 ? digits : digits.slice(0, -exponent),
    fraction: exponent === 0 ? "" : digits.slice(-exponent),
  };
}

/**
 * Minor units of the server as an amount to read: thousands apart by a space that does not break the line, every
 * digit after the point shown ("1 234 567.89", "500.00", "0.05"), a real minus before an amount below zero. Empty
 * when the text is not minor units.
 */
export function formatAmount(minor: string, exponent: number): string {
  const amount = parts(minor, exponent);
  if (amount === null) return "";
  const grouped = amount.whole.replace(/\B(?=(\d{3})+(?!\d))/g, "\u{A0}");
  return `${amount.negative ? "\u{2212}" : ""}${grouped}${amount.fraction === "" ? "" : `.${amount.fraction}`}`;
}

/**
 * Minor units of the server for the field a person edits: the digits not grouped, without a sign, and without the
 * zeros that say nothing ("1500" for 1 500.00, "1500.50" otherwise). Empty when the text is not minor units.
 */
export function amountToInput(minor: string, exponent: number): string {
  const amount = parts(minor, exponent);
  if (amount === null) return "";
  return /^0*$/.test(amount.fraction) ? amount.whole : `${amount.whole}.${amount.fraction}`;
}

/** Minor units without their sign: what an operation moved, whichever way. */
export const magnitude = (minor: string): string => (minor.startsWith("-") ? minor.slice(1) : minor);

/** What an expense is tied to. An expense of the cash desk is of a truck or of the company; of a trip, a driver's. */
export type ExpenseScope = "trip" | "truck" | "company";
/**
 * Who picks the category: the driver in the expense form of a trip, the owner (or the admin) at the cash desk, or
 * "anyone": the owner or the admin moving an expense a driver paid to where it belongs, when the server does not ask
 * whose category it is to pick.
 */
export type Picker = "driver" | "owner" | "anyone";

const SCOPE_SETTING = { trip: "scopeTrip", truck: "scopeTruck", company: "scopeCompany" } as const;

/**
 * A line of the first list of an expense form, with the lines of the second: a category, and the subcategories of
 * it that may be picked. No subcategories: the category itself is what the expense goes to.
 */
export type CategoryChoice = { category: CategoryNode; subcategories: Category[] };

/**
 * The categories an expense form offers to `who` for an expense tied to `scope`, by the server's own rules. An
 * expense goes to a leaf that is in use: a subcategory, or a category that has no subcategories in use. The leaf
 * itself says who may pick it and what it is tied to (a subcategory has settings of its own), and nobody picks the
 * salary. A category that is switched off is not offered, and neither are its subcategories.
 *
 * `keepId` is the leaf an expense being corrected already has: it is offered whatever has become of it since (the
 * server lets an expense keep its category), so the form can show what the expense says.
 */
export function pickableCategories(tree: readonly CategoryNode[], who: Picker, scope: ExpenseScope, keepId: number | null = null): CategoryChoice[] {
  const mayPick = (item: Category): boolean =>
    item.id === keepId || (item.isActive && item.systemCode !== "salary" && (who === "anyone" || (who === "owner" ? item.allowOwner : item.allowDriver)) && item[SCOPE_SETTING[scope]]);
  const choices: CategoryChoice[] = [];
  for (const category of tree) {
    const kept = category.subcategories.find((sub) => sub.id === keepId);
    if (!category.isActive && category.id !== keepId && kept === undefined) continue;
    const inUse = category.subcategories.filter((sub) => (sub.isActive && category.isActive) || sub.id === keepId);
    if (inUse.length === 0 || category.id === keepId) {
      if (mayPick(category)) choices.push({ category, subcategories: [] });
      continue;
    }
    const subcategories = inUse.filter(mayPick);
    if (subcategories.length > 0) choices.push({ category, subcategories });
  }
  return choices;
}

/** The category a leaf belongs to among the choices, and the leaf as the second list knows it (null: the category itself). */
export function choiceOf(choices: readonly CategoryChoice[], leafId: number): { categoryId: number; subcategoryId: number | null } | null {
  for (const choice of choices) {
    if (choice.subcategories.length === 0 && choice.category.id === leafId) return { categoryId: leafId, subcategoryId: null };
    if (choice.subcategories.some((sub) => sub.id === leafId)) return { categoryId: choice.category.id, subcategoryId: leafId };
  }
  return null;
}

/**
 * A new id for a document or a form: a random UUID (version 4), made once when a form opens, so a double tap or a
 * retry after a lost answer names the same operation and the server records it once.
 */
export function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // An older WebView: the same thing by hand.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The day after a day of the server ("2026-10-31" gives "2026-11-01"): the first day an open period has. */
export function dayAfter(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const next = new Date(Date.UTC(year!, month! - 1, date! + 1));
  return next.toISOString().slice(0, 10);
}

/**
 * What is wrong with the day of an operation, by the server's rules: it is no day, it is after today ("future"), or
 * it is in a closed period ("closed"). Null when it may be recorded.
 */
export function dayProblem(day: string, today: string, closedThrough: string | null): "bad" | "future" | "closed" | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "bad";
  if (day > today) return "future";
  if (closedThrough !== null && day <= closedThrough) return "closed";
  return null;
}
