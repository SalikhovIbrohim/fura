import { isApiError, type Advance, type AdvanceInput, type Currency, type MyAdvance, type Trip, type Wallet } from "./api";
import { formatAmount } from "./cash";
import type { TextKey } from "./i18n";
import { isNegative, isZero } from "./payments";
import { OPEN_TRIP_STATUSES } from "./trips";

/**
 * What the screens of the wallets work out, kept apart from the screens so it can be tested: what a movement is
 * called, which trips an advance may name, what a correction changes, how money reads with its sign, and what a
 * refused confirmation means for the card it was pressed on.
 */

/** The kinds of documents that move a wallet which the app has a name for. */
const MOVEMENT_TEXT = {
  advance_confirm: "wallet.movement.advance_confirm",
  wallet_return: "wallet.movement.wallet_return",
  driver_expense: "wallet.movement.driver_expense",
  exchange: "wallet.movement.exchange",
  salary_offset: "wallet.movement.salary_offset",
  wallet_setoff: "wallet.movement.wallet_setoff",
  wallet_difference: "wallet.movement.wallet_difference",
  opening_balance: "wallet.movement.opening_balance",
} as const satisfies Record<string, TextKey>;

/**
 * What a movement of a wallet is called, by the kind of its document. A kind the app has no name for yet (the server
 * lists every document that moves a wallet, and later sections bring new ones) is "an operation": shown, not dropped.
 *
 * An exchange is two movements, and each says its side when its amount is given: the currency the driver gave (the
 * amount below zero) and the one he got.
 */
export function movementKey(kind: string, amountMinor?: string): TextKey {
  if (kind === "exchange" && amountMinor !== undefined && !isZero(amountMinor)) return isNegative(amountMinor) ? "wallet.movement.exchange.gave" : "wallet.movement.exchange.got";
  return Object.hasOwn(MOVEMENT_TEXT, kind) ? MOVEMENT_TEXT[kind as keyof typeof MOVEMENT_TEXT] : "wallet.movement.other";
}

/**
 * An amount with its sign and its currency, as a movement reads: "+500.00 USD", "−1 250 000.00 UZS". Nothing at all
 * has no sign.
 */
export function signedMoney(minor: string, exponent: number, currency: string): string {
  const sign = isZero(minor) || isNegative(minor) ? "" : "+";
  return `${sign}${formatAmount(minor, exponent)}\u{A0}${currency}`;
}

/** An amount with its currency, the sign said by a real minus when it is below zero: "8 000 000.00 UZS", "−100.00 USD". */
export const money = (minor: string, exponent: number, currency: string): string => `${formatAmount(minor, exponent)}\u{A0}${currency}`;

type TripChoice = Pick<Trip, "id" | "number" | "status" | "truck" | "driver">;

/**
 * The trips an advance to a driver may name, by the server's rule: his own that are created or on the road. The one
 * on the road comes first (there is one at most), the rest newest first. `keepId` is the trip the advance names
 * already: it stays in the list whatever has become of it, when it is among the trips given.
 */
export function tripChoices<T extends TripChoice>(trips: readonly T[], driverId: number, keepId: number | null = null): T[] {
  return trips
    .filter((trip) => trip.driver.id === driverId && (OPEN_TRIP_STATUSES.includes(trip.status) || trip.id === keepId))
    .sort((a, b) => Number(b.status === "in_transit") - Number(a.status === "in_transit") || b.id - a.id);
}

/** The trip a new advance starts with: the one the driver is on the road with, as the server itself would pick; none otherwise. */
export function defaultTripId(choices: readonly TripChoice[]): number | null {
  return choices.find((trip) => trip.status === "in_transit")?.id ?? null;
}

/** Whether a correction says anything the advance does not say already: the server writes a new document only then. */
export function advanceChanged(advance: Pick<Advance, "driver" | "trip" | "docDate" | "currency" | "amountMinor">, input: Omit<AdvanceInput, "documentId">): boolean {
  return (
    input.driverId !== advance.driver.id ||
    input.tripId !== (advance.trip?.id ?? null) ||
    input.docDate !== advance.docDate ||
    input.currency !== advance.currency ||
    input.amountMinor !== advance.amountMinor
  );
}

/**
 * The currency a return starts with: the first one the driver holds more than nothing of (that is what he can hand
 * back), or the first currency in use when he holds none.
 */
export function returnCurrency(wallet: Pick<Wallet, "balances">, currencies: readonly Pick<Currency, "code" | "isActive">[]): string {
  const held = wallet.balances.find((balance) => !balance.negative && !isZero(balance.amountMinor) && currencies.some((currency) => currency.code === balance.currency && currency.isActive));
  return held?.currency ?? currencies.find((currency) => currency.isActive)?.code ?? "";
}

/** Whether a wallet holds nothing and awaits nothing: there is nothing to show of it but the word. */
export const isEmptyWallet = (wallet: Pick<Wallet, "balances" | "pending">): boolean => wallet.balances.length === 0 && wallet.pending.length === 0;

/**
 * What the card of an advance that waits for the driver is known by: the advance and the issue it shows. An advance
 * that was corrected is another card: it starts again at its first step, with the amount it says now, so nobody
 * answers "yes" to a question that was asked about another amount.
 */
export const pendingCardKey = (advance: Pick<MyAdvance, "id" | "issueDocumentId">): string => `${advance.id}:${advance.issueDocumentId}`;

/**
 * What a refusal of the driver's confirmation means for the card: "gone" (the issue was cancelled, or the advance is
 * not his any more: there is nothing to confirm), "changed" (it was corrected while the card was on the screen: the
 * wallet is read again and the driver looks at the amount before he confirms), or an "error" to show on the card.
 */
export function confirmRefusal(error: unknown): "gone" | "changed" | "error" {
  if (isApiError(error, "advance_cancelled") || isApiError(error, "not_found")) return "gone";
  return isApiError(error, "advance_changed") ? "changed" : "error";
}

/**
 * Which day of the road it is: the day he left is the first. Both days are counted by the calendar of the device; a
 * day of leaving that is still ahead (a clock that is behind) reads as the first day too.
 */
export function daysOnRoad(startedOn: string, now: Date): number {
  const [year, month, day] = startedOn.split("-").map(Number);
  const start = Date.UTC(year!, month! - 1, day!);
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(1, Math.round((today - start) / 86_400_000) + 1);
}
