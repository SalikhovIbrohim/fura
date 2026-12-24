import type { CashOperation, Category, CategoryNode, DeskMoney, DesksOverview, DeskTransfer, ExpenseScope, MoneyRequest, PaymentRequest } from "./api";
import { pickableCategories } from "./cash";
import type { Lang } from "./i18n";
import { localName } from "./reference";

/** What the owner's screens of the cash work out, kept apart from the screens so it can be tested (docs/spec.md, section 29). */

/** The money of several desks in one list by currency, the dollar first. */
export function addedUp(lists: ReadonlyArray<readonly DeskMoney[]>): DeskMoney[] {
  const sums = new Map<string, bigint>();
  for (const { currency, amountMinor } of lists.flat()) sums.set(currency, (sums.get(currency) ?? 0n) + BigInt(amountMinor));
  return [...sums]
    .filter(([, amount]) => amount !== 0n)
    .sort(([a], [b]) => (a === "USD" ? -1 : b === "USD" ? 1 : a < b ? -1 : 1))
    .map(([currency, amount]) => ({ currency, amountMinor: String(amount) }));
}

/** What the owner's desk may still give in a currency: what it holds, less what is on its way to another desk. */
export function freeInMain(board: Pick<DesksOverview, "main" | "transfers">, currency: string): string {
  const held = BigInt(board.main.find((item) => item.currency === currency)?.amountMinor ?? "0");
  const going = board.transfers.filter((item) => item.from === null && item.status === "pending" && item.currency === currency).reduce((sum, item) => sum + BigInt(item.amountMinor), 0n);
  return String(held - going);
}

export type CategoryOption = { category: Category; label: string };

/** The categories of an expense in one list: a category under a heading is named with it. */
export function categoryOptions(tree: readonly CategoryNode[], scope: ExpenseScope, keepId: number | null, lang: Lang): CategoryOption[] {
  return pickableCategories(tree, "owner", scope, keepId).flatMap(({ category, subcategories }) =>
    subcategories.length === 0 ? [{ category, label: localName(category, lang) }] : subcategories.map((sub) => ({ category: sub, label: `${localName(category, lang)} · ${localName(sub, lang)}` })),
  );
}

type Same = Pick<CashOperation, "docDate" | "currency" | "kind"> & { amountMinor: string; categoryId: number | null; truckId: number | null; tripId: number | null };

/** Whether an entry like this one stands already: the same day, money, kind, and for an expense the same place of it. `amountMinor` is without a sign. */
export const hasTwin = (operations: readonly CashOperation[], entry: Same): boolean =>
  operations.some(
    (item) =>
      item.hiddenAt === null &&
      item.kind === entry.kind &&
      item.docDate === entry.docDate &&
      item.currency === entry.currency &&
      item.amountMinor.replace("-", "") === entry.amountMinor &&
      (item.category?.id ?? null) === entry.categoryId &&
      (entry.tripId === null ? (item.truck?.id ?? null) === entry.truckId : item.trip?.id === entry.tripId),
  );

/** The rows of the movement of money: what was cancelled stays, struck through; a corrected entry and the reversals are told by the entry that stands. */
export const shownOperations = <T extends Pick<CashOperation, "kind" | "replacedBy">>(operations: readonly T[], admin: boolean): T[] =>
  operations.filter((item) => item.kind !== "reversal" && item.replacedBy === null && (admin || item.kind !== "opening_balance"));

/** Rows under a heading for each day, in the order they came. */
export function byDay<T>(rows: readonly T[], dayOf: (row: T) => string): { day: string; rows: T[] }[] {
  const days: { day: string; rows: T[] }[] = [];
  for (const row of rows) {
    const last = days.at(-1);
    if (last?.day === dayOf(row)) last.rows.push(row);
    else days.push({ day: dayOf(row), rows: [row] });
  }
  return days;
}

/** What of a transfer a desk sees: money in is plus. `desk` null is the owner's. */
export const transferSign = (transfer: Pick<DeskTransfer, "to">, desk: number | null): "in" | "out" => ((transfer.to?.id ?? null) === desk ? "in" : "out");

/**
 * What a driver will have to be given when this payment is agreed to: the same sum the server works out (docs/spec.md,
 * section 20): the amount less what he holds, with the money on its way to him for other payments and less what those take.
 */
export function moreForPayment(payment: PaymentRequest, held: string, money: readonly MoneyRequest[], payments: readonly PaymentRequest[]): string {
  const his = (item: { driver: { id: number }; currency: string }) => item.driver.id === payment.driver.id && item.currency === payment.currency;
  const sum = (list: readonly { amountMinor: string }[]) => list.reduce((total, item) => total + BigInt(item.amountMinor), 0n);
  const coming = sum(money.filter((item) => his(item) && item.paymentRequestId !== null && (item.state === "approved" || item.state === "issued")));
  const taken = sum(payments.filter((item) => his(item) && item.status === "approved" && item.id !== payment.id));
  const free = BigInt(held) + coming - taken;
  const amount = BigInt(payment.amountMinor);
  return String(free <= 0n ? amount : amount > free ? amount - free : 0n);
}
