import type { OpeningCash, OpeningDebt, OpeningOverview, OpeningWallet } from "./api";
import { dayProblem } from "./cash";
import type { TextKey } from "./i18n";

/**
 * What the launch screen works out, kept apart from the screen so it can be tested: the day a new opening balance
 * is offered, what is wrong with a form before anything is sent, whether a balance may still be corrected, and what
 * is left of an opening debt.
 */

/** The three kinds of opening balance, in the order of the screen. */
export const OPENING_KINDS = ["cash", "wallet", "debt"] as const;
export type OpeningKind = (typeof OPENING_KINDS)[number];

/** An opening balance of any kind, as the form of a correction takes it. */
export type OpeningEntry = { kind: "cash"; entry: OpeningCash } | { kind: "wallet"; entry: OpeningWallet } | { kind: "debt"; entry: OpeningDebt };

/**
 * The day a new opening balance is offered with: the launch day the company already has (every balance of a launch
 * is of one day), or today when there is none yet. A launch day in a closed period is not offered: a new balance
 * cannot be dated there, so the first open day is.
 */
export function defaultDay(overview: Pick<OpeningOverview, "today" | "closedThrough" | "launchDate">): string {
  const day = overview.launchDate ?? overview.today;
  return dayProblem(day, overview.today, overview.closedThrough) === null ? day : overview.today;
}

/**
 * Whether the day of a balance stays as it is: the balance is of a closed period. Its correction keeps the day (the
 * server writes it today, valued on the launch day), so the form does not offer to change it.
 */
export const dayIsFixed = (entry: Pick<OpeningCash, "docDate">, overview: Pick<OpeningOverview, "today" | "closedThrough">): boolean =>
  dayProblem(entry.docDate, overview.today, overview.closedThrough) === "closed";

export type OpeningForm = { kind: OpeningKind; docDate: string; loadDate: string; partyId: string; currency: string; amountMinor: string | null };

/**
 * What a person must correct in the form of an opening balance before it is sent, by the server's own rules; null
 * when it may be sent. `fixedDay`: the day is not asked (see `dayIsFixed`). A wallet names its driver and a debt its
 * client; a debt says the day it arose, which is the launch day or earlier.
 */
export function formProblem(form: OpeningForm, overview: Pick<OpeningOverview, "today" | "closedThrough">, fixedDay: boolean): TextKey | null {
  if (!fixedDay && dayProblem(form.docDate, overview.today, overview.closedThrough) !== null) return "cash.badDate";
  if (form.kind === "wallet" && form.partyId === "") return "launch.badDriver";
  if (form.kind === "debt" && form.partyId === "") return "launch.badClient";
  if (form.kind === "debt" && (!/^\d{4}-\d{2}-\d{2}$/.test(form.loadDate) || form.loadDate > form.docDate)) return "launch.badLoadDate";
  if (form.currency === "") return "cash.badCurrency";
  if (form.amountMinor === null) return "cash.badAmount";
  return null;
}

/** What a client still owes of an opening debt, in minor units: the debt less what was paid of it, never below nothing. */
export function leftOf(debt: Pick<OpeningDebt, "amountMinor" | "paidMinor">): string {
  if (!/^\d+$/.test(debt.amountMinor) || !/^\d+$/.test(debt.paidMinor)) return debt.amountMinor;
  const left = BigInt(debt.amountMinor) - BigInt(debt.paidMinor);
  return (left < 0n ? 0n : left).toString();
}

/** Why a balance is corrected no more, in the words of its kind. */
export const IN_USE_TEXT = { cash: "launch.inUse.cash", wallet: "launch.inUse.wallet", debt: "launch.inUse.debt" } as const satisfies Record<OpeningKind, TextKey>;

/** How many balances the company has entered in all. */
export const entryCount = (overview: Pick<OpeningOverview, "cash" | "wallets" | "debts">): number => overview.cash.length + overview.wallets.length + overview.debts.length;
