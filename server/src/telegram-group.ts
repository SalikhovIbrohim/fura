import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import type { Lang } from "./accounts.js";
import { businessDay } from "./days.js";
import { withTransaction } from "./db.js";
import { readableDocuments, type ReadableDocument } from "./history.js";
import { cancelledText, correctedText, createdText, proofCaption, tripClosedText, wordsOf, type ClosedTrip, type Exponents } from "./mirror-texts.js";
import { MirrorError, skipPending, type MirrorChannel, type OutboxRow } from "./outbox.js";
import { TelegramError, type BotClient, type ForwardedKind, type TelegramMessage } from "./telegram-bot.js";

/**
 * The mirror in the company's Telegram group (ticket 14): every money event is a message of the bot in the group of
 * the owner, in the topic of its truck. See docs/spec.md, section 13, and docs/data-model.md, 5.1 and 5.6.
 *
 * THE GROUP is `company_settings.telegram_group_id`: a supergroup, with topics or without. It is bound in one of
 * two ways, and both ask Telegram the same questions first (`inspectGroup`: getChat, getChatMember):
 *   - in the group itself, a member of the company who is an ACTIVE ADMIN sends the command /bind to the bot (with
 *     the number of the company after it when he is the admin of several). The webhook listens to nothing else in a
 *     group, and to nobody else: a message that is not this command, or the command from an owner, a driver or a
 *     stranger, is neither handled nor answered. The bot answers in the group that it is bound, or why not;
 *   - the admin command `set-group --company <id> --chat-id <id>` (and `unset-group`).
 *   What is refused: a basic group (its id changes when it is upgraded, and it cannot have topics); a group with
 *   topics where the bot is not an admin who may manage topics; a group the bot cannot write to; a group that
 *   mirrors another company already. One group per company: binding another one replaces it, the topics kept for the
 *   old group are forgotten, and what was still waiting to be sent is skipped (outbox.ts, `skipPending`). Binding
 *   the same group again (after the topics were switched on, or the rights of the bot repaired) skips nothing.
 *
 * TOPICS. In a group with topics a truck has a topic of its own, named by its plate and made on first use
 * (createForumTopic); its id is kept in `trucks.telegram_thread_id`. Everything that names no truck (the cash desk,
 * the expenses of the company, the payments of clients) goes to a topic called "Касса", kept in
 * `company_settings.telegram_cash_thread_id`. In a group without topics everything goes to the main chat. A topic
 * that was deleted (Telegram answers "message thread not found") is made again, once, and the message sent there. A
 * topic is made by one worker at a time: only the head of a lane is ever being sent (outbox.ts).
 *
 * WHAT A ROW OF THE QUEUE BECOMES
 *   created      a message with the entry. When the document corrects another one, the message says what changed
 *                and is a REPLY to the message of the version it replaced.
 *   hidden       a cancellation: a message that names the entry in full, as a REPLY to the message of the entry.
 *                The "hidden" of a version that a correction replaced sends nothing: the message of the new version
 *                has told it.
 *   proof_added  the file itself, sent again by its `file_id` (never downloaded: sendPhoto, sendVideo or
 *                sendVideoNote), as a REPLY to the message of the expense.
 *   trip_closed  one message in the topic of the truck: the trip, the driver, the kilometres, the count of expenses.
 *   A reply is sent anyway when the message it answers is gone or was never sent (`allow_sending_without_reply`).
 *   A row keeps the chat with the id of its message ("<chat>:<message>" in `external_ref`), and a message is answered
 *   only in the chat it was sent to: after another group was bound, nothing is a reply to a message of the old one.
 *   An entry whose row comes up after the group was told of its end (cancelled or corrected) sends nothing.
 *   The text is plain (no parse mode), in the language of the company (`company_settings.lang`).
 *
 * PACING. Telegram takes about 20 messages a minute in one group. Each group has a bucket of 5 tokens that refills
 * one token every 4 seconds: 5 at once, then one every 4 seconds, never more than 20 in any minute. A 429 empties
 * the bucket for as long as Telegram asks (`retry_after`).
 */

export const GROUP_BUCKET_CAPACITY = 5;
export const GROUP_BUCKET_REFILL_MS = 4_000;

/** A token bucket per key, counted by a clock that is handed in. */
export function pacer(capacity: number, refillMs: number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const bucketOf = (key: string, nowMs: number) => {
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, (bucket = { tokens: capacity, at: nowMs }));
    // `at` is the moment the wait for the next token began. A clock that went back gains nothing until it is past it again.
    const gained = Math.floor(Math.max(0, nowMs - bucket.at) / refillMs);
    if (gained > 0) {
      bucket.tokens = Math.min(capacity, bucket.tokens + gained);
      bucket.at = bucket.tokens === capacity ? nowMs : bucket.at + gained * refillMs;
    }
    return bucket;
  };
  return {
    /** How long until a token is there, in milliseconds; 0 when one is. */
    waitMs(key: string, nowMs: number): number {
      const bucket = bucketOf(key, nowMs);
      return bucket.tokens >= 1 ? 0 : Math.max(1, bucket.at + refillMs * (1 - bucket.tokens) - nowMs);
    },
    take(key: string, nowMs: number): void {
      bucketOf(key, nowMs).tokens -= 1;
    },
    /** Nothing is sent before `untilMs`: the bucket is empty, and its first token comes then. */
    block(key: string, untilMs: number): void {
      buckets.set(key, { tokens: 0, at: untilMs - refillMs });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The group

export type GroupRefusal = "not_supergroup" | "bot_not_admin" | "no_topic_rights" | "cannot_send" | "group_taken";
export type GroupInspection = { ok: true; chatId: string; isForum: boolean; title: string | null } | { ok: false; reason: Exclude<GroupRefusal, "group_taken"> };

/**
 * What Telegram says of a chat as a mirror: a supergroup the bot can write to and, when it has topics, make topics
 * in. Throws a `TelegramError` when Telegram cannot be asked (or does not know the chat: "forbidden").
 */
export async function inspectGroup(bot: BotClient, chatId: string | number): Promise<GroupInspection> {
  const chat = await bot.getChat(chatId);
  if (chat.type !== "supergroup") return { ok: false, reason: "not_supergroup" };
  const me = await bot.getMe();
  const member = await bot.getChatMember(chatId, me.id);
  const isForum = chat.is_forum === true;
  if (isForum) {
    if (member.status !== "administrator" && member.status !== "creator") return { ok: false, reason: "bot_not_admin" };
    if (member.status === "administrator" && member.can_manage_topics !== true) return { ok: false, reason: "no_topic_rights" };
  } else {
    const writes = member.status === "administrator" || member.status === "creator" || member.status === "member" || (member.status === "restricted" && member.can_send_messages === true);
    if (!writes) return { ok: false, reason: "cannot_send" };
  }
  return { ok: true, chatId: String(chat.id ?? chatId), isForum, title: typeof chat.title === "string" ? chat.title : null };
}

export type BindResult = { bound: true; replaced: boolean; skipped: number } | { bound: false; reason: "group_taken" | "company_not_found" | "not_admin" | "handled_before" };

export type BindInput = {
  companyId: string | number;
  chatId: string;
  isForum: boolean;
  /** The member who does it; null: the command line. */
  actor: string | number | null;
  /** The command /bind: the actor must still be an active admin of the company when the group is written. */
  asAdmin?: boolean;
  /** The update of the bot that asked for it: recorded as handled in the same transaction, and never handled twice. */
  update?: { id: number; at: Date };
};

/**
 * Makes a chat the mirror of a company, in one transaction. A group that mirrors another company is refused. See the
 * top of this file for what a new group resets.
 */
export async function bindGroup(pool: pg.Pool, input: BindInput): Promise<BindResult> {
  try {
    return await withTransaction(pool, input.actor, async (client): Promise<BindResult> => {
      if (input.update) {
        const first = await client.query("INSERT INTO telegram_updates (update_id, received_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [input.update.id, input.update.at]);
        if (first.rowCount !== 1) return { bound: false, reason: "handled_before" };
      }
      if (input.asAdmin) {
        // Held until the group is written: a closing of the access that runs beside the command waits, one that got there first is seen.
        const admin = await client.query("SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2 AND role = 'admin' AND is_active FOR SHARE", [input.companyId, input.actor]);
        if (admin.rowCount !== 1) return { bound: false, reason: "not_admin" };
      }
      const settings = await client.query<{ telegram_group_id: string | null }>("SELECT telegram_group_id::text AS telegram_group_id FROM company_settings WHERE company_id = $1 FOR UPDATE", [input.companyId]);
      if (!settings.rows[0]) return { bound: false, reason: "company_not_found" };
      const taken = await client.query("SELECT 1 FROM company_settings WHERE telegram_group_id = $1 AND company_id <> $2", [input.chatId, input.companyId]);
      if (taken.rowCount !== 0) return { bound: false, reason: "group_taken" };
      const before = settings.rows[0].telegram_group_id;
      const another = before !== input.chatId;
      let skipped = 0;
      if (another) {
        // The topics belong to the group they were made in.
        await client.query("UPDATE trucks SET telegram_thread_id = NULL WHERE company_id = $1 AND telegram_thread_id IS NOT NULL", [input.companyId]);
        skipped = await skipPending(client, input.companyId, "telegram");
      }
      await client.query(
        "UPDATE company_settings SET telegram_group_id = $2, telegram_group_is_forum = $3, telegram_cash_thread_id = CASE WHEN $4 THEN NULL ELSE telegram_cash_thread_id END WHERE company_id = $1",
        [input.companyId, input.chatId, input.isForum, another],
      );
      return { bound: true, replaced: another && before !== null, skipped };
    });
  } catch (error) {
    // Two companies at the same moment: the unique index of the group is the judge.
    if ((error as { constraint?: unknown }).constraint === "company_settings_telegram_group_key") return { bound: false, reason: "group_taken" };
    throw error;
  }
}

/** Takes the mirror group away from a company. What waits to be sent is skipped by the worker ("not_configured"). */
export async function unbindGroup(pool: pg.Pool, companyId: string | number, actor: string | number | null): Promise<boolean> {
  return withTransaction(pool, actor, async (client) => {
    const cleared = await client.query("UPDATE company_settings SET telegram_group_id = NULL, telegram_group_is_forum = false, telegram_cash_thread_id = NULL WHERE company_id = $1 AND telegram_group_id IS NOT NULL", [companyId]);
    if (cleared.rowCount !== 1) return false;
    await client.query("UPDATE trucks SET telegram_thread_id = NULL WHERE company_id = $1 AND telegram_thread_id IS NOT NULL", [companyId]);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The channel

type Settings = { groupId: string | null; isForum: boolean; cashThreadId: string | null; lang: Lang };
type Queryable = pg.Pool | pg.PoolClient;

const SETTINGS_SQL = "SELECT telegram_group_id::text AS group_id, telegram_group_is_forum AS is_forum, telegram_cash_thread_id::text AS cash_thread_id, lang FROM company_settings WHERE company_id = $1";

async function settingsOf(db: Queryable, companyId: string): Promise<Settings | null> {
  const found = await db.query<{ group_id: string | null; is_forum: boolean; cash_thread_id: string | null; lang: Lang }>(SETTINGS_SQL, [companyId]);
  const row = found.rows[0];
  return row ? { groupId: row.group_id, isForum: row.is_forum, cashThreadId: row.cash_thread_id, lang: row.lang } : null;
}

export async function exponentsOf(db: Queryable): Promise<Exponents> {
  const known = await db.query<{ code: string; minor_exponent: number }>("SELECT code, minor_exponent FROM currencies");
  return new Map(known.rows.map((row) => [row.code, row.minor_exponent]));
}

/** The trip a "trip_closed" row is about, as the mirrors tell it; null when the company has no such trip. */
export async function closedTripOf(db: Queryable, companyId: string, tripId: string): Promise<(ClosedTrip & { truckId: string; closedAt: Date | null }) | null> {
  const found = await db.query<{ number: number; plate: string; truck_id: string; driver: string; driver_user_id: string | null; closed_by: string | null; closed_by_name: string | null; closed_at: Date | null; odometer_start_km: number | null; odometer_end_km: number | null; expenses: number }>(
    `SELECT t.number, k.plate, t.truck_id, d.name AS driver, d.user_id AS driver_user_id, t.closed_by, closer.name AS closed_by_name, t.closed_at,
            t.odometer_start_km, t.odometer_end_km,
            (SELECT count(*)::int FROM expenses e JOIN documents x ON x.company_id = e.company_id AND x.id = e.document_id
              WHERE e.company_id = t.company_id AND e.trip_id = t.id AND x.hidden_at IS NULL) AS expenses
       FROM trips t
       JOIN trucks k ON k.company_id = t.company_id AND k.id = t.truck_id
       JOIN drivers d ON d.company_id = t.company_id AND d.id = t.driver_id
       LEFT JOIN memberships closer ON closer.company_id = t.company_id AND closer.user_id = t.closed_by
      WHERE t.company_id = $1 AND t.id = $2`,
    [companyId, tripId],
  );
  const row = found.rows[0];
  if (!row) return null;
  return {
    number: row.number,
    plate: row.plate,
    truckId: row.truck_id,
    driver: row.driver,
    closedBy: row.closed_by_name,
    byDriver: row.closed_by !== null && row.closed_by === row.driver_user_id,
    closedAt: row.closed_at,
    distanceKm: row.odometer_start_km === null || row.odometer_end_km === null ? null : row.odometer_end_km - row.odometer_start_km,
    expenses: row.expenses,
  };
}

/** The file a "proof_added" row is about. */
export async function attachmentOf(db: Queryable, companyId: string, attachmentId: string): Promise<{ kind: ForwardedKind; fileId: string; createdAt: Date; sentBy: string | null } | null> {
  const found = await db.query<{ kind: ForwardedKind; telegram_file_id: string; created_at: Date; sent_by_name: string | null }>(
    `SELECT a.kind, a.telegram_file_id, a.created_at, sender.name AS sent_by_name
       FROM attachments a LEFT JOIN memberships sender ON sender.company_id = a.company_id AND sender.user_id = a.sent_by
      WHERE a.company_id = $1 AND a.id = $2`,
    [companyId, attachmentId],
  );
  const row = found.rows[0];
  return row ? { kind: row.kind, fileId: row.telegram_file_id, createdAt: row.created_at, sentBy: row.sent_by_name } : null;
}

/** The version a document replaced (the one whose `replaced_by_document_id` names it); null when it corrects nothing. */
export async function replacedBy(db: Queryable, companyId: string, documentId: string): Promise<string | null> {
  const found = await db.query<{ id: string }>("SELECT id FROM documents WHERE company_id = $1 AND replaced_by_document_id = $2", [companyId, documentId]);
  return found.rows[0]?.id ?? null;
}

/**
 * What a row of the queue keeps of the message the group got for it (`outbox_messages.external_ref`): the chat and the
 * id of the message, "-1001234567890:501". The id of a message counts within its chat only.
 */
export const messageRef = (chatId: string | number, messageId: number): string => `${chatId}:${messageId}`;

export function parseMessageRef(ref: string | null | undefined): { chatId: string; messageId: number } | null {
  const match = /^(-[1-9][0-9]{0,18}):([1-9][0-9]{0,15})$/.exec(ref ?? "");
  return match ? { chatId: match[1]!, messageId: Number(match[2]) } : null;
}

const isThreadGone = (error: unknown): boolean => error instanceof TelegramError && error.code === "refused" && /thread not found|topic.?(deleted|id.?invalid)/i.test(error.description ?? "");
const isNotForum = (error: unknown): boolean => error instanceof TelegramError && error.code === "refused" && /not a forum|forum.*(disabled|not.*enabled)/i.test(error.description ?? "");

/** A failure of Telegram as the worker of the queue reads it: whose failure it is, and how long to wait. */
function mirrorError(error: unknown, pace?: (retryAfterSeconds: number) => void): unknown {
  if (!(error instanceof TelegramError)) return error;
  switch (error.code) {
    case "rate_limited": {
      const wait = error.retryAfterSeconds ?? 30;
      pace?.(wait);
      return new MirrorError("rate_limited", "channel", error.message, wait);
    }
    case "unreachable":
      return new MirrorError("unreachable", "channel", error.message);
    case "forbidden":
      // The bot was removed from the group, or the group is gone: nothing of this lane can be sent until that is repaired.
      return new MirrorError("forbidden", "channel", error.message);
    default:
      return new MirrorError(error.code, "row", error.message);
  }
}

export type GroupMirrorOptions = {
  pool: pg.Pool;
  /** The bot; null when the installation has none: the channel is then configured for nobody. */
  bot: BotClient | null;
  timeZone: string;
  log: FastifyBaseLogger;
  /** The bucket of a group: 5 tokens, one more every 4 seconds, unless a test says otherwise. */
  pacing?: { capacity: number; refillMs: number };
};

export type GroupMirror = MirrorChannel & {
  /** For the status the admin reads: the group of a company, as the settings have it. */
  groupOf(companyId: string): Promise<{ chatId: string; isForum: boolean } | null>;
};

export function createGroupMirror(options: GroupMirrorOptions): GroupMirror {
  const { pool, bot, timeZone, log } = options;
  const bucket = pacer(options.pacing?.capacity ?? GROUP_BUCKET_CAPACITY, options.pacing?.refillMs ?? GROUP_BUCKET_REFILL_MS);

  /** Where a message goes: the topic of a truck, or the topic of the cash desk. */
  type Place = { truckId: string | null };

  /** The id of the topic a message goes to, made when it is not there yet (`fresh`: made anew whatever is kept). */
  const topicOf = async (companyId: string, settings: Settings, place: Place, fresh = false): Promise<number | undefined> => {
    if (!settings.isForum || bot === null) return undefined;
    const groupId = settings.groupId!;
    const make = async (name: string): Promise<number | undefined> => {
      try {
        return (await bot.createForumTopic(groupId, name)).threadId;
      } catch (error) {
        if (isNotForum(error)) {
          // The topics were switched off since the group was bound: everything goes to the main chat from now on.
          await pool.query("UPDATE company_settings SET telegram_group_is_forum = false WHERE company_id = $1 AND telegram_group_id = $2", [companyId, groupId]);
          settings.isForum = false;
          return undefined;
        }
        // The bot may not make topics any more: the whole lane waits for its rights, not this one row.
        if (error instanceof TelegramError && error.code === "refused") throw new MirrorError("no_topic_rights", "channel", error.message);
        throw error;
      }
    };
    if (place.truckId === null) {
      if (!fresh && settings.cashThreadId !== null) return Number(settings.cashThreadId);
      const made = await make(wordsOf(settings.lang).cashTopic);
      if (made === undefined) return undefined;
      await pool.query("UPDATE company_settings SET telegram_cash_thread_id = $2 WHERE company_id = $1 AND telegram_group_id = $3", [companyId, made, groupId]);
      settings.cashThreadId = String(made);
      return made;
    }
    const truck = await pool.query<{ plate: string; thread_id: string | null }>("SELECT plate, telegram_thread_id::text AS thread_id FROM trucks WHERE company_id = $1 AND id = $2", [companyId, place.truckId]);
    if (!truck.rows[0]) return undefined;
    if (!fresh && truck.rows[0].thread_id !== null) return Number(truck.rows[0].thread_id);
    const made = await make(truck.rows[0].plate);
    if (made === undefined) return undefined;
    await pool.query("UPDATE trucks SET telegram_thread_id = $3 WHERE company_id = $1 AND id = $2", [companyId, place.truckId, made]);
    return made;
  };

  /**
   * The id of the message the group got for the "created" of a document; undefined when none was sent to THIS group.
   * A row says where its message went (`external_ref` is "<id of the chat>:<id of the message>"): the ids of the
   * messages of a group mean nothing in another one, so after the company was bound to another group nothing is sent
   * as an answer to a message of the old one.
   */
  const messageOf = async (companyId: string, groupId: string, documentId: string): Promise<number | undefined> => {
    const found = await pool.query<{ external_ref: string | null }>("SELECT external_ref FROM outbox_messages WHERE company_id = $1 AND channel = 'telegram' AND event = 'created' AND document_id = $2 AND status = 'sent'", [companyId, documentId]);
    const sent = parseMessageRef(found.rows[0]?.external_ref);
    return sent !== null && sent.chatId === groupId ? sent.messageId : undefined;
  };

  /** Whether the group was told of the end of a document already: its "hidden" was worked through (sent, given up or skipped). */
  const endTold = async (companyId: string, documentId: string): Promise<boolean> =>
    (await pool.query("SELECT 1 FROM outbox_messages WHERE company_id = $1 AND channel = 'telegram' AND event = 'hidden' AND document_id = $2 AND status <> 'pending'", [companyId, documentId])).rowCount !== 0;

  type Outgoing = { place: Place; replyTo: number | undefined } & ({ text: string } | { file: { kind: ForwardedKind; fileId: string }; caption: string });

  /** What a row of the queue says to the group; null when it has nothing to say. */
  const outgoingOf = async (row: OutboxRow, settings: Settings): Promise<Outgoing | null> => {
    const lang = settings.lang;
    const exponents = await exponentsOf(pool);
    const dayOf = (at: Date) => businessDay(at, timeZone);
    const truckOf = async (documentId: string): Promise<string | null> => (await pool.query<{ truck_id: string | null }>("SELECT truck_id FROM documents WHERE company_id = $1 AND id = $2", [row.companyId, documentId])).rows[0]?.truck_id ?? null;
    const one = async (documentId: string): Promise<ReadableDocument> => {
      const [document] = await readableDocuments(pool, row.companyId, [documentId]);
      if (!document) throw new MirrorError("no_document", "row", `The document of the row ${row.id} is not there`);
      return document;
    };

    if (row.event === "trip_closed") {
      const trip = row.tripId === null ? null : await closedTripOf(pool, row.companyId, row.tripId);
      if (!trip) throw new MirrorError("no_trip", "row", `The trip of the row ${row.id} is not there`);
      return { place: { truckId: trip.truckId }, replyTo: undefined, text: tripClosedText(trip, lang) };
    }
    if (row.documentId === null) throw new MirrorError("no_document", "row", `The row ${row.id} names no document`);
    const place: Place = { truckId: await truckOf(row.documentId) };

    if (row.event === "proof_added") {
      const file = row.attachmentId === null ? null : await attachmentOf(pool, row.companyId, row.attachmentId);
      if (!file) throw new MirrorError("no_attachment", "row", `The file of the row ${row.id} is not there`);
      const document = await one(row.documentId);
      return { place, replyTo: await messageOf(row.companyId, settings.groupId!, row.documentId), file: { kind: file.kind, fileId: file.fileId }, caption: proofCaption(file.kind, document, lang, exponents) };
    }

    const document = await one(row.documentId);
    if (row.event === "hidden") {
      // Replaced by a correction: the message of the new version says what changed, as a reply to this one's.
      if (document.replacedBy !== null) return null;
      return { place, replyTo: await messageOf(row.companyId, settings.groupId!, document.id), text: cancelledText(document, lang, exponents, dayOf(document.createdAt)) };
    }
    // An entry that comes up after the group has read of its end (its row was given up and the admin sends it again
    // when the cancellation or the correction has gone out already): told now, it would read as a new entry that stands.
    if (document.hiddenAt !== null && (await endTold(row.companyId, document.id))) return null;
    const previousId = await replacedBy(pool, row.companyId, document.id);
    if (previousId === null) return { place, replyTo: undefined, text: createdText(document, lang, exponents, dayOf(document.createdAt)) };
    const previous = await one(previousId);
    return { place, replyTo: await messageOf(row.companyId, settings.groupId!, previousId), text: correctedText(document, previous, lang, exponents, dayOf(document.createdAt), dayOf(previous.createdAt)) };
  };

  return {
    async ready(companyId) {
      if (bot === null) return false;
      return (await settingsOf(pool, companyId))?.groupId != null;
    },

    waitMs(companyId, at) {
      return bucket.waitMs(companyId, at.getTime());
    },

    async groupOf(companyId) {
      const settings = await settingsOf(pool, companyId);
      return settings?.groupId != null ? { chatId: settings.groupId, isForum: settings.isForum } : null;
    },

    async send(row, at) {
      if (bot === null) throw new MirrorError("not_configured", "channel");
      const settings = await settingsOf(pool, row.companyId);
      if (!settings || settings.groupId === null) throw new MirrorError("not_configured", "channel");
      const groupId = settings.groupId;
      const outgoing = await outgoingOf(row, settings);
      if (outgoing === null) return { externalRef: null };

      const deliver = (threadId: number | undefined): Promise<TelegramMessage> => {
        const where = { ...(threadId === undefined ? {} : { threadId }), ...(outgoing.replyTo === undefined ? {} : { replyToMessageId: outgoing.replyTo }) };
        bucket.take(row.companyId, at.getTime());
        return "text" in outgoing ? bot.sendMessage(groupId, outgoing.text, where) : bot.sendFile(groupId, outgoing.file.kind, outgoing.file.fileId, { ...where, caption: outgoing.caption });
      };
      const pace = (seconds: number) => bucket.block(row.companyId, at.getTime() + seconds * 1000);
      try {
        const threadId = await topicOf(row.companyId, settings, outgoing.place);
        let sent: TelegramMessage;
        try {
          sent = await deliver(threadId);
        } catch (error) {
          if (threadId === undefined || !isThreadGone(error)) throw error;
          // The topic was deleted in the group: made again, once, and the message goes there.
          log.warn({ companyId: row.companyId, truckId: outgoing.place.truckId }, "A topic of the mirror group is gone; it is made again");
          sent = await deliver(await topicOf(row.companyId, settings, outgoing.place, true));
        }
        return { externalRef: messageRef(groupId, sent.message_id) };
      } catch (error) {
        throw mirrorError(error, pace);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The command /bind, as the webhook hears it

export type GroupCommandsOptions = { pool: pg.Pool; bot: BotClient | null; botUsername: string | undefined; now: () => Date; log: FastifyBaseLogger };

/** A whole number Telegram may carry and PostgreSQL keeps exactly. */
const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

type GroupMessage = { message_id: number; chat: { id: number; type: string }; from: { id: number; is_bot?: boolean }; text: string; message_thread_id?: number; is_topic_message?: boolean };

/**
 * Handles an update that came from a chat that is not private. Answers true when the update was such a one (handled
 * or left alone: the caller has nothing more to do with it), false when it is not about a group at all. Only the
 * command /bind from an active admin of a company does anything; everything else is silence. Throws only when the
 * database fails (Telegram then delivers the update again).
 */
export function groupCommands(options: GroupCommandsOptions) {
  const { pool, bot, log } = options;

  const reply = async (message: GroupMessage, text: string): Promise<void> => {
    if (!bot) return;
    try {
      await bot.sendMessage(message.chat.id, text, { replyToMessageId: message.message_id, ...(message.is_topic_message === true && isId(message.message_thread_id) ? { threadId: message.message_thread_id } : {}) });
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      log.warn({ telegram: error.code, status: error.status }, "The bot could not answer the command /bind in a group");
    }
  };

  /** What the bot is called: as the installation says (TELEGRAM_BOT_USERNAME), or as Telegram says, asked once. */
  let known = options.botUsername;
  const ownUsername = async (): Promise<string | undefined> => {
    if (known !== undefined || bot === null) return known;
    try {
      known = (await bot.getMe()).username || undefined;
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      log.warn({ telegram: error.code }, "The bot could not ask Telegram for its own name");
    }
    return known;
  };

  return async (update: unknown): Promise<boolean> => {
    if (typeof update !== "object" || update === null) return false;
    const { update_id: updateId, message } = update as { update_id?: unknown; message?: Partial<GroupMessage> };
    if (typeof message !== "object" || message === null || typeof message.chat !== "object" || message.chat === null) return false;
    if (message.chat.type === "private") return false;
    // From here on the update is a group's, and nobody else's business.
    if (bot === null || !isId(updateId) || !isId(message.message_id) || !isId(message.chat.id)) return true;
    if (typeof message.from !== "object" || message.from === null || !isId(message.from.id) || message.from.id <= 0 || message.from.is_bot === true) return true;
    if (typeof message.text !== "string") return true;
    const command = /^\/bind(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([1-9][0-9]{0,15}))?\s*$/.exec(message.text);
    if (!command) return true;
    const asked = message as GroupMessage;

    // Who asks: an active admin of a company, or nobody at all. Nothing is said to anybody else, in the group or elsewhere.
    const admin = await pool.query<{ company_id: string; user_id: string; name: string; lang: Lang }>(
      `SELECT m.company_id, m.user_id, c.name, cs.lang
         FROM users u
         JOIN memberships m ON m.user_id = u.id AND m.role = 'admin' AND m.is_active
         JOIN companies c ON c.id = m.company_id
         JOIN company_settings cs ON cs.company_id = m.company_id
        WHERE u.telegram_id = $1
        ORDER BY m.company_id`,
      [asked.from.id],
    );
    if (admin.rows.length === 0) return true;
    // The command of another bot of the same group ("/bind@other_bot") is not ours. When the installation does not
    // say what its bot is called, Telegram is asked, once; while it cannot be asked, a command that names a bot is left alone.
    if (command[1] !== undefined) {
      const own = await ownUsername();
      if (own === undefined || command[1].toLowerCase() !== own.toLowerCase()) return true;
    }
    // Telegram delivers an update again when the answer was lost: one that was handled is not handled twice.
    if ((await pool.query("SELECT 1 FROM telegram_updates WHERE update_id = $1", [updateId])).rowCount !== 0) return true;
    const once = async (): Promise<boolean> => (await pool.query("INSERT INTO telegram_updates (update_id, received_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [updateId, options.now()])).rowCount === 1;

    const list = admin.rows.map((row) => `${row.company_id} (${row.name})`).join(", ");
    const company = command[2] === undefined ? (admin.rows.length === 1 ? admin.rows[0]! : null) : (admin.rows.find((row) => row.company_id === command[2]) ?? null);
    if (company === null) {
      const words = wordsOf(admin.rows[0]!.lang).bind;
      if (await once()) await reply(asked, command[2] === undefined ? words.several(list) : words.unknownCompany(list));
      return true;
    }
    const words = wordsOf(company.lang).bind;

    // What Telegram says of the group. No transaction is open while it is asked.
    let inspection: GroupInspection;
    try {
      inspection = await inspectGroup(bot, asked.chat.id);
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      log.warn({ telegram: error.code, status: error.status }, "The group of the command /bind could not be inspected");
      // Not recorded as handled: the admin sends the command again.
      await reply(asked, words.failed);
      return true;
    }
    if (!inspection.ok) {
      const why = { not_supergroup: words.notSupergroup, bot_not_admin: words.botNotAdmin, no_topic_rights: words.noTopicRights, cannot_send: words.cannotSend }[inspection.reason];
      if (await once()) await reply(asked, why);
      return true;
    }
    // The update and the group are written together; the admin is read again there (his access may have been closed while Telegram was asked).
    const bound = await bindGroup(pool, { companyId: company.company_id, chatId: String(asked.chat.id), isForum: inspection.isForum, actor: company.user_id, asAdmin: true, update: { id: updateId, at: options.now() } });
    if (!bound.bound) {
      if (bound.reason === "group_taken") await reply(asked, words.taken);
      return true;
    }
    log.info({ companyId: company.company_id, topics: inspection.isForum, skipped: bound.skipped }, "A Telegram group was bound as the mirror of a company");
    await reply(asked, [words.bound(company.name), inspection.isForum ? words.topics : words.noTopics, ...(bound.skipped > 0 ? [words.skipped(bound.skipped)] : [])].join("\n"));
    return true;
  };
}
