import type { BotInfo, TelegramStatus } from "./api";

/**
 * What the app tells people about the bot that takes the proofs of expenses (docs/spec.md, section 9).
 *
 * The bot takes files only while Telegram delivers its updates to this installation (the webhook is ours). The server
 * never registers the webhook by itself (the bot may be shared with a program that reads it by polling), so until the
 * admin has run `set-webhook` the bot takes nothing: a driver must not be sent to it as if it did. The admin sees in
 * the settings that it is not set up; what to run is in docs/deploy-windows.md, not on a screen.
 */

/**
 * How the bot stands for a driver whose expenses wait:
 *   "ready"  the bot takes files and has told him what to send
 *   "start"  the bot takes files but could not write to him: he has to open the chat and press Start
 *   "off"    proofs through the bot are not switched on (no bot, or the webhook is not ours): only the photo from the form
 * Not known yet (the answer has not come): "off", so nothing is promised that may not be true.
 */
export type BotState = "ready" | "start" | "off";

export function botStateOf(bot: BotInfo | null | undefined, everyExpensePrompted: boolean): BotState {
  if (!bot || !bot.configured || !bot.webhookIsOurs) return "off";
  return everyExpensePrompted ? "ready" : "start";
}

/** Whether the bot takes files, for the admin's settings: null when there is no bot, or Telegram could not be asked. */
export function botTakesFiles(status: TelegramStatus | null | undefined): boolean | null {
  if (!status || !status.configured) return null;
  if (status.webhookIsOurs) return true;
  return status.lastError === null ? false : null;
}
