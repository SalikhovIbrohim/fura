import type { BotInfo, TelegramStatus } from "./api";
import type { TextKey } from "./i18n";

/**
 * What the app tells people about the bot that takes the proofs of expenses (docs/spec.md, section 9).
 *
 * The bot takes files only while Telegram delivers its updates to this installation (the webhook is ours). The server
 * never registers the webhook by itself (the bot may be shared with a program that reads it by polling), so until the
 * admin has run `set-webhook` the bot takes nothing: a driver must not be sent to it as if it did, and the admin is
 * told what to run.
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

/**
 * The lines of the admin's banner about the bot, or null when there is nothing to say: no bot at all (signing in
 * through Telegram is off too, and the admin knows), or the webhook is this installation's.
 *   title    always "the bot does not take photos and videos yet"
 *   reason   why the server could not tell, when it could not; null when Telegram answered and the webhook is not ours
 *   command  whether the command to run is shown: not when the question itself failed (running it would not help)
 */
export function botBannerOf(status: TelegramStatus | null | undefined): { title: TextKey; reason: TextKey | null; command: boolean } | null {
  if (!status || !status.configured || status.webhookIsOurs) return null;
  if (status.lastError === null) return { title: "telegram.banner.title", reason: null, command: true };
  if (status.lastError === "no_public_origin") return { title: "telegram.banner.title", reason: "telegram.banner.noOrigin", command: false };
  return { title: "telegram.banner.title", reason: "telegram.banner.unknown", command: false };
}
