import type { MirrorChannel, MirrorsStatus, QueueStatus } from "./api";
import type { TextKey } from "./i18n";

/**
 * What the admin is told about the mirrors (the company's Telegram group and its Google sheet) and about the
 * notifications of the owners: pure helpers of the block "Зеркала" in the settings. See docs/spec.md, section 13.
 */

/**
 * How a channel stands, in one word for its badge:
 *   "off"      not configured: nothing is sent, and what happens is skipped
 *   "problem"  configured, and something holds it up now (the bot was removed from the group, the sheet is not shared)
 *   "failed"   configured and running, but some events were given up
 *   "waiting"  configured, and events wait their turn (the pacing, or a turn of the worker that has not come yet)
 *   "ok"       configured, and nothing waits
 */
export type ChannelState = "off" | "problem" | "failed" | "waiting" | "ok";

export function channelStateOf(status: QueueStatus & { configured: boolean }): ChannelState {
  if (!status.configured) return "off";
  if (status.problem !== null) return "problem";
  if (status.failed > 0) return "failed";
  return status.pending > 0 ? "waiting" : "ok";
}

export const STATE_TEXT: Record<ChannelState, TextKey> = {
  off: "mirrors.state.off",
  problem: "mirrors.state.problem",
  failed: "mirrors.state.failed",
  waiting: "mirrors.state.waiting",
  ok: "mirrors.state.ok",
};

/** The words for what holds a channel up, by the machine code of the failure. A code the app does not know gets the general ones. */
const PROBLEM_TEXT: Record<MirrorChannel, Record<string, TextKey>> = {
  telegram: {
    forbidden: "mirrors.problem.telegram.forbidden",
    no_topic_rights: "mirrors.problem.telegram.noTopicRights",
    unreachable: "mirrors.problem.telegram.unreachable",
    rate_limited: "mirrors.problem.rateLimited",
    refused: "mirrors.problem.refused",
  },
  sheets: {
    forbidden: "mirrors.problem.sheets.forbidden",
    unauthorized: "mirrors.problem.sheets.unauthorized",
    not_found: "mirrors.problem.sheets.notFound",
    unreachable: "mirrors.problem.sheets.unreachable",
    rate_limited: "mirrors.problem.rateLimited",
    refused: "mirrors.problem.refused",
  },
};

export function problemTextOf(channel: MirrorChannel, code: string): TextKey {
  // By its own keys only: a code like "toString" names nothing of the list.
  return Object.hasOwn(PROBLEM_TEXT[channel], code) ? PROBLEM_TEXT[channel][code]! : "mirrors.problem.other";
}

/**
 * What a channel that is not configured still needs, as the text of the next step; null when it is configured.
 * Telegram: a bot on the server, then the command /bind in the group. The sheet: the key of a service account on the
 * server, then the spreadsheet named here.
 */
export function setupTextOf(status: MirrorsStatus, channel: MirrorChannel): TextKey | null {
  if (channel === "telegram") {
    if (status.telegram.configured) return null;
    return status.telegram.botConfigured ? "mirrors.setup.telegram.bind" : "mirrors.setup.telegram.noBot";
  }
  if (status.sheets.configured) return null;
  return status.sheets.keyConfigured ? "mirrors.setup.sheets.name" : "mirrors.setup.sheets.noKey";
}

/** A moment as both languages write it, by the clock of the device: "05.12.2026 14:05". Empty when the moment cannot be read. */
export function formatMoment(iso: string | null): string {
  if (iso === null) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(at.getDate())}.${two(at.getMonth() + 1)}.${at.getFullYear()} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** A moment as a day of the calendar the person reads it in: "YYYY-MM-DD", for the field "send what was skipped since". */
export function dayOf(moment: string | null, today: string): string {
  if (moment === null) return today;
  const at = new Date(moment);
  if (Number.isNaN(at.getTime())) return today;
  const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  return day > today ? today : day;
}

/**
 * What the field "send what was skipped since" offers: today, and no day before the oldest skipped event. The day it
 * starts at is today on purpose: the oldest day would make one tap send everything that was ever skipped (after an
 * update, thousands of events of the years before the mirror, at twenty a minute, with every new event waiting behind
 * them). An earlier day is the admin's own choice, never the form's.
 */
export function sinceChoice(skippedSince: string | null, today: string): { value: string; min: string } {
  return { value: today, min: dayOf(skippedSince, today) };
}

/** Today as "YYYY-MM-DD" by the clock of the device: the latest day the field "since" takes. */
export function localToday(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Whether the text is a day the calendar has, not after `today`: what "send what was skipped since" takes. */
export function isSinceDay(text: string, today: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && text <= today;
}

/**
 * How many days a client has to pay, out of what a person typed: a whole number from 0 to 3650, or null when the
 * text is none.
 */
export function parseDueDays(text: string): number | null {
  const typed = text.trim();
  if (!/^[0-9]{1,4}$/.test(typed)) return null;
  const days = Number(typed);
  return days <= 3650 ? days : null;
}

/**
 * Why a driver cannot confirm an advance now, for the warning on his page and on the form of an advance; null when he
 * can. "noAccount": nobody is linked to his card. "noAccess": the account linked to the card has no working access
 * (the admin switched the member off).
 */
export function confirmProblemOf(driver: { hasAccount: boolean; canConfirm: boolean }): "noAccount" | "noAccess" | null {
  if (driver.canConfirm) return null;
  return driver.hasAccount ? "noAccess" : "noAccount";
}
