import type { MonthEndLine, MonthEndStatus, Period } from "./api";
import { formatAmount } from "./cash";
import type { TextKey } from "./i18n";

/**
 * What the screen of the closing of the month works out, kept apart from the screen so it can be tested: how the
 * next closing stands in a sentence, the balances of a revaluation by their kind with what each kind gained, and how
 * a difference in dollars reads.
 *
 * A sum is never a JavaScript number here: US cents come as decimal strings and are added as BigInt.
 */

/**
 * How the next closing stands:
 *  - "none": the company has no documents, there is no month to close;
 *  - "running": the month is still running, its last day has not come;
 *  - "lastDay": today is its last day: the server closes it once the day is over, the admin may close it now;
 *  - "grace": the month has ended and is in its days of grace: the server closes it on the day it names, and until
 *    then takes what is dated in it;
 *  - "soon": the month has ended and the server closes it at its next turn (within minutes);
 *  - "noRate": the month has ended and waits for a rate of its last day;
 *  - "admin": the month ended before the books of the company began: the server leaves it to the admin;
 *  - "autoOff": the server is told not to close months by itself.
 */
export type NextState = "none" | "running" | "lastDay" | "grace" | "soon" | "noRate" | "admin" | "autoOff";

export function nextStateOf(status: Pick<MonthEndStatus, "next">): NextState {
  const next = status.next;
  if (next === null) return "none";
  if (!next.canRun) return "running";
  if (!next.due) return "lastDay";
  if (next.waitsFor === "grace") return "grace";
  if (next.waitsFor === "no_rate") return "noRate";
  if (next.waitsFor === "admin") return "admin";
  if (next.waitsFor === "auto_off") return "autoOff";
  return "soon";
}

/** The sentence of each state. "running" and "lastDay" have a second one for a server that does not close months by itself. */
export const NEXT_TEXT = {
  none: "closing.next.none",
  running: "closing.next.running",
  lastDay: "closing.next.lastDay",
  grace: "closing.next.grace",
  soon: "closing.next.soon",
  noRate: "closing.next.noRate",
  admin: "closing.next.admin",
  autoOff: "closing.next.autoOff",
} as const satisfies Record<NextState, TextKey>;

/** The sentence about the next closing: what happens to the month, and when. */
export function nextTextOf(status: Pick<MonthEndStatus, "next" | "auto">): TextKey {
  const state = nextStateOf(status);
  if (!status.auto && state === "running") return "closing.next.running.byHand";
  if (!status.auto && state === "lastDay") return "closing.next.lastDay.byHand";
  return NEXT_TEXT[state];
}

/**
 * What the settings say of the month that is closed next, under the day the periods are closed through: the day the
 * server closes it by itself (the server names that day), that the day has come, or that the month has ended and is
 * the admin's to close. Nothing for a company without documents, and nothing for a month that is still running on a
 * server that does not close months by itself.
 */
export function periodNextTextOf(period: Pick<Period, "today" | "next">): TextKey | null {
  const next = period.next;
  if (next === null) return null;
  if (next.autoCloseOn === null) return next.due ? "closing.period.next.byHand" : null;
  return next.autoCloseOn > period.today ? "closing.period.next.auto" : "closing.period.next.due";
}

/**
 * Whether the button that closes the month is offered: the last day has come and every balance has its rate. Without
 * a rate the server refuses the run, and the screen says which rate to set instead of offering a button that fails.
 */
export const canClose = (status: Pick<MonthEndStatus, "next">): boolean => status.next !== null && status.next.canRun && status.next.missingRates.length === 0;

export const BALANCE_KINDS = ["cash", "wallet", "debt"] as const;
export type BalanceKind = (typeof BALANCE_KINDS)[number];

export const KIND_TEXT = { cash: "closing.kind.cash", wallet: "closing.kind.wallet", debt: "closing.kind.debt" } as const satisfies Record<BalanceKind, TextKey>;

/** US cents as decimal strings, added up. A text that is no whole number counts as nothing. */
export function sumMinor(values: ReadonlyArray<string | null>): string {
  let sum = 0n;
  for (const value of values) if (value !== null && /^-?\d+$/.test(value)) sum += BigInt(value);
  return sum.toString();
}

export type LineGroup = { kind: BalanceKind; lines: MonthEndLine[]; differenceUsdMinor: string; unknown: boolean };

/**
 * The lines of a revaluation by their kind, in the order of the screen: the cash desk, the wallets of the drivers,
 * the debts of the clients. A kind without lines is left out. `differenceUsdMinor` is what the kind gains in all;
 * `unknown` says that a line of it has no rate yet, so the sum is of the other lines only.
 */
export function groupLines(lines: readonly MonthEndLine[]): LineGroup[] {
  return BALANCE_KINDS.map((kind) => {
    const own = lines.filter((line) => line.kind === kind);
    return { kind, lines: own, differenceUsdMinor: sumMinor(own.map((line) => line.differenceUsdMinor)), unknown: own.some((line) => line.differenceUsdMinor === null) };
  }).filter((group) => group.lines.length > 0);
}

/** Whose balance a line is: the driver of a wallet, the client of a debt; null for the cash desk. */
export const partyOf = (line: Pick<MonthEndLine, "driver" | "client">): string | null => line.driver?.name ?? line.client?.name ?? null;

/** A difference in US cents as dollars with its sign: "+37.50", "−73.30"; nothing at all is "0.00". */
export function signedUsd(minor: string): string {
  const text = formatAmount(minor, 2);
  return /^-?0*$/.test(minor) || minor.startsWith("-") ? text : `+${text}`;
}

/** Which way a difference goes: what the screen colours by. */
export function signOf(minor: string | null): "gain" | "loss" | "none" {
  if (minor === null || /^-?0*$/.test(minor)) return "none";
  return minor.startsWith("-") ? "loss" : "gain";
}

/** Whether a revaluation changes anything: a line of it differs from what is carried, or has no rate yet. */
export const changesAnything = (lines: readonly MonthEndLine[]): boolean => lines.some((line) => line.differenceUsdMinor === null || signOf(line.differenceUsdMinor) !== "none");
