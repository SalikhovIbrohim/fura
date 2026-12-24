import type { Category, CategoryNode, CategorySettings, Driver, Member } from "./api";
import type { Lang } from "./i18n";

/** What the reference screens work out from the lists, kept apart from the screens so it can be tested. */

/** The name of a row named in both languages, in the language of the screen. */
export const localName = (item: { nameRu: string; nameUz: string }, lang: Lang): string => (lang === "uz" ? item.nameUz : item.nameRu);

/** The same name in the other language: shown small under the first, so the admin sees both. */
export const otherName = (item: { nameRu: string; nameUz: string }, lang: Lang): string => (lang === "uz" ? item.nameRu : item.nameUz);

/**
 * For answers that may come back in another order than they were asked for (a day is picked, then another before the
 * first has answered; "try again" is pressed twice). Each call marks a request as the newest one and gives back the
 * question "is it still?", to be asked when its answer is here: the answer of a request that is not the newest any
 * more is dropped, so the screen never ends on what was asked for first.
 */
export function newestOnly(): () => () => boolean {
  let newest = 0;
  return () => {
    const mine = ++newest;
    return () => mine === newest;
  };
}

/**
 * The members a driver's card can be linked to: those with the role "driver" who have no card yet, and the one this
 * card is linked to already. In the order of the members' list.
 */
export function linkableMembers(members: readonly Member[], drivers: readonly Pick<Driver, "id" | "userId">[], cardId: number | null): Member[] {
  const taken = new Set(drivers.filter((card) => card.id !== cardId && card.userId !== null).map((card) => card.userId));
  return members.filter((member) => member.role === "driver" && !taken.has(member.userId));
}

/**
 * What is wrong with the settings of a category, by the server's own rules: it is tied to nothing ("scope"), or
 * nobody may pick it ("who"; the salary is the one category nobody picks). Null when they are fine.
 */
export function settingsProblem(
  settings: Pick<CategorySettings, "allowDriver" | "allowOwner" | "scopeTrip" | "scopeTruck" | "scopeCompany">,
  systemCode: string | null,
): "scope" | "who" | null {
  if (!settings.scopeTrip && !settings.scopeTruck && !settings.scopeCompany) return "scope";
  if (!settings.allowDriver && !settings.allowOwner && systemCode !== "salary") return "who";
  return null;
}

/** What may stand in a phone: digits and what people write between them. The server's rule. */
const PHONE = /^[0-9+() -]*$/;

/**
 * A phone as it is sent: without the spaces around it, null when nothing was typed. `false` when it is not a phone
 * (letters, or longer than the server takes).
 */
export function cleanPhone(text: string): string | null | false {
  const phone = text.trim();
  if (phone === "") return null;
  return PHONE.test(phone) && phone.length <= 32 ? phone : false;
}

/** Whether two values of a form are the same: a list by what stands in it. */
const same = (a: unknown, b: unknown): boolean => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((item, index) => item === b[index]) : a === b);

/** The fields of `after` that differ from `before`: only what was changed is sent. Null when nothing was. */
export function changesOf<Input extends object>(before: Input, after: Input): Partial<Input> | null {
  const changed = Object.fromEntries(Object.entries(after).filter(([name, value]) => !same(before[name as keyof Input], value))) as Partial<Input>;
  return Object.keys(changed).length === 0 ? null : changed;
}

/**
 * The tree with a category or subcategory the server has just given back: put in place of the row it replaces, or,
 * when it is new, added where the server lists it (a category before the system ones, which come last; a
 * subcategory at the end of its category). A subcategory whose category is not in the tree changes nothing.
 */
export function withCategory(tree: readonly CategoryNode[], category: Category): CategoryNode[] {
  if (category.parentId !== null) {
    return tree.map((node) => {
      if (node.id !== category.parentId) return node;
      const known = node.subcategories.some((sub) => sub.id === category.id);
      return { ...node, subcategories: known ? node.subcategories.map((sub) => (sub.id === category.id ? category : sub)) : [...node.subcategories, category] };
    });
  }
  if (tree.some((node) => node.id === category.id)) {
    return tree.map((node) => (node.id === category.id ? { ...category, subcategories: node.subcategories } : node));
  }
  const firstSystem = tree.findIndex((node) => node.systemCode !== null);
  const at = firstSystem === -1 ? tree.length : firstSystem;
  return [...tree.slice(0, at), { ...category, subcategories: [] }, ...tree.slice(at)];
}

/** A place as a map gives it when it is copied ("41.311, 69.279"): the latitude, then the longitude. Null when it is none. */
export function coordinates(text: string): { lat: number; lng: number } | null {
  const match = /^\s*(-?\d{1,2}\.\d+)\s*[,;\s]\s*(-?\d{1,3}\.\d+)\s*$/.exec(text);
  if (!match) return null;
  const [lat, lng] = [Number(match[1]), Number(match[2])];
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}
