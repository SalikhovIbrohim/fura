import type { FastifyBaseLogger } from "fastify";
import { TelegramError, type BotClient } from "./telegram-bot.js";

/**
 * Whether Telegram delivers what people send to the bot to THIS installation.
 *
 * The server never registers the webhook by itself. A bot may be shared with another program of the same owner that
 * reads the bot's updates by long polling (getUpdates): setWebhook would silently stop that program from receiving
 * anything. So telling Telegram the address is a step a person takes on purpose (the admin command `set-webhook`), and
 * the server only ASKS Telegram where the bot delivers (getWebhookInfo) and remembers the answer:
 *
 *   configured     the installation has a bot (TELEGRAM_BOT_TOKEN)
 *   webhookIsOurs  the last answer of Telegram named this installation's own address (<PUBLIC_ORIGIN>/api/telegram/webhook)
 *   lastError      why the last question could not tell, as a machine code, or null:
 *                    no_public_origin  PUBLIC_ORIGIN is not set, so the server does not know its own address
 *                    unreachable, forbidden, rate_limited, too_large, refused   what the Bot API client says (telegram-bot.ts)
 *                    failed            anything else
 *
 * While `webhookIsOurs` is false the bot asks no driver for a proof (the answer would not come here), and the web app
 * tells the driver that proofs through the bot are not switched on yet and the admin what to run. A photo from the
 * form goes on working: it only SENDS to Telegram.
 *
 * The question is asked when the server is ready (not waited for: a Telegram out of reach never holds the start and
 * is never fatal), and again when somebody needs the answer and the remembered one is older than they accept: after
 * `set-webhook` is run next to a running server, nothing has to be restarted. An update that arrives at the webhook
 * with the secret is an answer too: Telegram delivers here.
 */

export type WebhookStatus = { configured: boolean; webhookIsOurs: boolean; lastError: string | null };

export type WebhookWatch = {
  /** What is remembered, without asking anybody. */
  status(): WebhookStatus;
  /** Asks Telegram now. Never throws: a failure is logged and remembered as `lastError`. */
  check(): Promise<WebhookStatus>;
  /**
   * What is remembered when it is younger than `maxAgeMs`; otherwise asks first. A question under way is waited for,
   * not doubled. `asked`: this call waited for Telegram (so a caller that goes on to Telegram knows what the wait said).
   */
  fresh(maxAgeMs: number): Promise<WebhookStatus & { asked: boolean }>;
  /** Asks in the background when the remembered answer is older than `maxAgeMs`; answers what is remembered now. */
  glance(maxAgeMs: number): WebhookStatus;
  /** Telegram has just delivered an update of the bot here, with the secret: the webhook is this installation's. */
  delivered(): void;
};

export type WebhookWatchOptions = {
  bot: BotClient | null;
  /** The address Telegram must deliver to for the webhook to be this installation's; undefined when it is not known. */
  expectedUrl: string | undefined;
  now: () => Date;
  log: FastifyBaseLogger;
};

export function watchWebhook(options: WebhookWatchOptions): WebhookWatch {
  const { bot, expectedUrl, now, log } = options;
  let webhookIsOurs = false;
  let lastError: string | null = null;
  let checkedAt: number | null = null;
  let underWay: Promise<WebhookStatus> | null = null;

  const status = (): WebhookStatus => ({ configured: bot !== null, webhookIsOurs, lastError });

  const ask = async (): Promise<WebhookStatus> => {
    try {
      if (bot === null) return status();
      if (expectedUrl === undefined) {
        [webhookIsOurs, lastError] = [false, "no_public_origin"];
        return status();
      }
      const info = await bot.getWebhookInfo();
      const ours = info.url === expectedUrl;
      if (ours !== webhookIsOurs || lastError !== null || checkedAt === null) {
        if (ours) log.info("Telegram delivers the updates of the bot to this server");
        else log.warn({ webhookSet: info.url !== "" }, "Telegram does not deliver the updates of the bot to this server: proofs through the bot are off until the admin command set-webhook is run");
      }
      [webhookIsOurs, lastError] = [ours, null];
    } catch (error) {
      // What was known stays known: one question lost on the way does not switch the proofs off.
      lastError = error instanceof TelegramError ? error.code : "failed";
      log.warn({ telegram: lastError }, "Telegram could not be asked where it delivers the updates of the bot");
    } finally {
      checkedAt = now().getTime();
    }
    return status();
  };

  const check = (): Promise<WebhookStatus> => {
    underWay ??= ask().finally(() => {
      underWay = null;
    });
    return underWay;
  };

  // The clock of a test may stand still or go back: an answer from another time, either side, is old.
  const stale = (maxAgeMs: number): boolean => checkedAt === null || Math.abs(now().getTime() - checkedAt) > maxAgeMs;

  return {
    status,
    check,
    fresh: async (maxAgeMs) => (underWay !== null || stale(maxAgeMs) ? { ...(await check()), asked: true } : { ...status(), asked: false }),
    glance(maxAgeMs) {
      if (underWay === null && stale(maxAgeMs)) void check();
      return status();
    },
    delivered() {
      if (!webhookIsOurs) log.info("Telegram delivers the updates of the bot to this server");
      [webhookIsOurs, lastError] = [true, null];
      checkedAt = now().getTime();
    },
  };
}
