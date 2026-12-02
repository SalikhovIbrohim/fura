import { createHash } from "node:crypto";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Lang, Role } from "./accounts.js";
import { businessDay } from "./days.js";
import { withTransaction } from "./db.js";
import { expensesWhere } from "./expense-view.js";
import { toMyExpense } from "./expenses.js";
import { UUID } from "./forms.js";
import { MIRROR_CHANNELS } from "./journal.js";
import { ID_PARAMS, Refusal, idOf } from "./reference.js";
import { MAX_DOWNLOAD_BYTES, TelegramError, WEBHOOK_PATH, secretMatches, type BotClient, type TelegramMessage, type TelegramUpdate } from "./telegram-bot.js";
import type { WebhookWatch } from "./telegram-webhook.js";
import { requireDriver, sessionDriver } from "./wallet.js";

/**
 * The proofs of expenses. A category may ask for a proof (a photo, or a photo or a video); an expense of it is then
 * recorded "waiting", the bot tells the driver what to send, and the driver sends the file to the bot in their chat.
 * See docs/spec.md, section 9, and docs/data-model.md, 5.6.
 *
 * Why the chat and not the form: inside a Mini App on Android the file picker often opens the gallery, where an old
 * file can be slipped in; a video note is recorded only at the moment it is sent. A file stays in Telegram: the table
 * `attachments` keeps its `file_id`, by which the bot forwards it (without a size limit) and downloads it (up to 20 MB).
 *
 * WHAT HAPPENS, AND WHERE
 *
 *   proofs.prompt(companyId, expenseId)
 *     Called by the routes that record or correct an expense, AFTER their transaction has committed: an expense that
 *     waits and has no message of the bot yet gets one, in the language of its driver, and the id of the message is
 *     kept in `expenses.bot_prompt_message_id`. It never throws and never fails a request: when the driver has not
 *     started the bot (Telegram answers 403) the expense simply goes on waiting, and the web app shows the driver a
 *     link to the bot. While Telegram does not deliver the updates of the bot to this installation (the webhook is
 *     not ours, telegram-webhook.ts) the bot asks nobody: the answer to its message would never come here.
 *
 *   GET /api/telegram/status                                                       the admin
 *     { configured, webhookIsOurs, lastError }: whether the bot can take proofs, see telegram-webhook.ts.
 *
 *   POST /api/telegram/webhook
 *     Where Telegram delivers the updates of the bot. No session and no Origin check: the header
 *     X-Telegram-Bot-Api-Secret-Token must carry the secret (telegram-bot.ts), compared in constant time before the
 *     body is read: 401 without it, 403 with a wrong one. An update from a group is not a proof's business: there the
 *     bot hears one command, /bind from an admin of a company (telegram-group.ts), and is silent about everything else.
 *     Anything the bot does not understand is answered 200, or
 *     Telegram would deliver it again and again; that includes an update whose numbers are not whole numbers the
 *     database keeps exactly, or whose names of files are not texts it can store (Telegram sends no such thing). An
 *     update is handled once: its id is stored in `telegram_updates` in the transaction that handles it, and a
 *     redelivered one is answered 200 and not looked at.
 *
 *   WHOSE FILE, AND FOR WHICH EXPENSE
 *     The sender is known by `message.from.id` = `users.telegram_id`: an active member with the role "driver" and a
 *     driver's card linked to him, in whichever companies he drives for. A file is taken only in the private chat
 *     with the bot. Which expense it proves, in this order:
 *       1. a file of an album whose earlier file was taken: the same expense;
 *       2. a reply to the message the bot asked with: that expense (of his own: the id of a message means nothing
 *          outside his chat);
 *       3. otherwise his oldest expense that waits, across his companies.
 *     No such expense: the bot says so and nothing is stored. A video or a video note for a category that asks for a
 *     photo is refused with an explanation. A cancelled expense takes no proof. The same file a second time is
 *     acknowledged and not stored again; a file that already proves another expense is refused (the database keeps
 *     that: attachments_file_key). A file from anybody but a driver is politely refused, and nothing is said of any expense.
 *     Whatever has become of the trip (closed, confirmed), the proof is taken.
 *
 *   POST /api/me/expenses/:id/photo
 *     A convenience: a photo picked in the form. The body is the bytes of the picture (JPEG, PNG or WebP by what the
 *     bytes say, never by the header; 10 MB at most). The server sends it to the driver's own chat with the bot
 *     (sendPhoto), which gives it a `file_id`, and records it like a photo sent in the chat, marked `source: "form"`.
 *     Telegram out of reach: 502 `telegram_unavailable`, and the expense goes on waiting; the driver has not started
 *     the bot: 409 `bot_not_started`; Telegram cannot make a photo of the bytes: 415. The same bytes again for the
 *     same expense (a double tap, a request sent again) store nothing more and answer 200; the same bytes for another
 *     expense: 409 `file_used` (one picture does not prove two expenses). A video goes through the chat only.
 *
 *   GET /api/expenses/:id/attachments and GET /api/attachments/:id/file          the owner and the admin
 *   GET /api/me/expenses/:id/attachments and GET /api/me/attachments/:id/file    a driver
 *     The files of an expense, and the bytes of one: the server asks Telegram for the file and passes the bytes on,
 *     so neither the token of the bot nor the address of the file at Telegram ever reaches a browser. The owner and
 *     the admin read every file of their company; a driver, through his own routes (as everything of a driver's is
 *     under /api/me), the files he sent himself. A file above 20 MB cannot be downloaded by a bot: 409 `too_large_to_show`.
 *
 * NOTHING IS SENT TO TELEGRAM INSIDE A TRANSACTION OF THE DATABASE: a request that is rolled back has told nobody anything.
 *
 * THE ORDER OF THE LOCKS: an advisory lock of the transaction on the Telegram account (so the files of one person,
 * which Telegram may deliver side by side, are taken one after another), then the row of the expense (FOR UPDATE).
 */

/** The largest picture the form may send: what sendPhoto takes. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** The largest update the webhook reads. A message with a file is a few kilobytes: the bytes of the file are not in it. */
export const MAX_UPDATE_BYTES = 128 * 1024;

export type AttachmentKind = "photo" | "video" | "video_note";

/** A file of an expense as the API shows it. `tooLarge`: above what a bot may download, so it cannot be shown here. */
export type Attachment = {
  id: number;
  kind: AttachmentKind;
  source: "chat" | "form";
  sizeBytes: number | null;
  durationSeconds: number | null;
  createdAt: string;
  sentBy: string | null;
  tooLarge: boolean;
};

type Queryable = pg.Pool | pg.PoolClient;

// ---------------------------------------------------------------------------------------------------------------
// What the bot says

type Texts = {
  promptPhoto: string;
  promptAny: string;
  howPhoto: string;
  howAny: string;
  accepted: (what: string) => string;
  stillWaiting: (count: number) => string;
  nothingWaits: string;
  noWaiting: string;
  wrongKind: (category: string) => string;
  duplicate: (what: string) => string;
  usedElsewhere: string;
  cancelled: string;
  notNeeded: string;
  notDriver: string;
  hint: string;
  welcome: string;
  stranger: string;
  fromForm: (what: string) => string;
};

const TEXTS: Record<Lang, Texts> = {
  ru: {
    promptPhoto: "Нужно фото к расходу:",
    promptAny: "Нужно фото или видео к расходу:",
    howPhoto: "Ответьте на это сообщение фотографией.",
    howAny: "Ответьте на это сообщение фотографией, видео или видео-кружком.",
    accepted: (what) => `Принято: ${what}.`,
    stillWaiting: (count) => `Ещё ждут доказательства: ${count}.`,
    nothingWaits: "Больше ничего не ждёт.",
    noWaiting: "Сейчас ни один ваш расход не ждёт доказательства. Файл не сохранён.",
    wrongKind: (category) => `Для расхода «${category}» нужно фото. Видео не принято, пришлите фотографию.`,
    duplicate: (what) => `Этот файл уже принят: ${what}.`,
    usedElsewhere: "Этот файл уже приложен к другому расходу. Пришлите новый снимок.",
    cancelled: "Этот расход отменён, доказательство к нему не нужно. Файл не сохранён.",
    notNeeded: "Для этого расхода доказательство не нужно. Файл не сохранён.",
    notDriver: "Фото и видео я принимаю только от водителя, который внёс расход. Файл не сохранён.",
    hint: "Пришлите фото, видео или видео-кружок. Документы, стикеры, голосовые и текст я не разбираю.",
    welcome: "Сюда присылают фото и видео к расходам.",
    stranger: "Это бот учёта рейсов. Откройте приложение кнопкой меню.",
    fromForm: (what) => `Фото из формы расхода: ${what}`,
  },
  uz: {
    promptPhoto: "Xarajat uchun foto kerak:",
    promptAny: "Xarajat uchun foto yoki video kerak:",
    howPhoto: "Shu xabarga foto bilan javob bering.",
    howAny: "Shu xabarga foto, video yoki dumaloq video bilan javob bering.",
    accepted: (what) => `Qabul qilindi: ${what}.`,
    stillWaiting: (count) => `Yana dalil kutilmoqda: ${count}.`,
    nothingWaits: "Boshqa hech narsa kutilmayapti.",
    noWaiting: "Hozir birorta xarajatingiz dalil kutmayapti. Fayl saqlanmadi.",
    wrongKind: (category) => `«${category}» xarajati uchun foto kerak. Video qabul qilinmadi, foto yuboring.`,
    duplicate: (what) => `Bu fayl allaqachon qabul qilingan: ${what}.`,
    usedElsewhere: "Bu fayl boshqa xarajatga biriktirilgan. Yangi foto yuboring.",
    cancelled: "Bu xarajat bekor qilingan, unga dalil kerak emas. Fayl saqlanmadi.",
    notNeeded: "Bu xarajat uchun dalil kerak emas. Fayl saqlanmadi.",
    notDriver: "Foto va videoni faqat xarajatni kiritgan haydovchidan qabul qilaman. Fayl saqlanmadi.",
    hint: "Foto, video yoki dumaloq video yuboring. Hujjat, stiker, ovozli xabar va matnni tushunmayman.",
    welcome: "Bu yerga xarajatlar uchun foto va video yuboriladi.",
    stranger: "Bu reyslar hisobi boti. Ilovani menyu tugmasi orqali oching.",
    fromForm: (what) => `Xarajat shaklidan foto: ${what}`,
  },
};

/** An amount of minor units as the app writes it everywhere: "1 234 567.50". */
export function formatMinor(amountMinor: string, exponent: number): string {
  const negative = amountMinor.startsWith("-");
  const digits = (negative ? amountMinor.slice(1) : amountMinor).padStart(exponent + 1, "0");
  const whole = digits.slice(0, digits.length - exponent).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${negative ? "-" : ""}${whole}${exponent > 0 ? `.${digits.slice(-exponent)}` : ""}`;
}

/** "2026-11-26" as "26.11.2026". */
const formatDay = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** An expense as the bot names it. */
type Named = {
  name_ru: string;
  name_uz: string;
  parent_name_ru: string | null;
  parent_name_uz: string | null;
  amount_minor: string;
  currency_code: string;
  minor_exponent: number;
};

const categoryName = (row: Named, lang: Lang): string => {
  const [name, parent] = lang === "uz" ? [row.name_uz, row.parent_name_uz] : [row.name_ru, row.parent_name_ru];
  return parent === null ? name : `${parent} · ${name}`;
};
const amountOf = (row: Named): string => `${formatMinor(row.amount_minor, row.minor_exponent)} ${row.currency_code}`;
const whatOf = (row: Named, lang: Lang): string => `${categoryName(row, lang)} ${amountOf(row)}`;

// ---------------------------------------------------------------------------------------------------------------
// The file of a message, and of a body

/** The file a message carries as a proof may be. */
export type ProofFile = { kind: AttachmentKind; fileId: string; fileUniqueId: string; sizeBytes: number | null; durationSeconds: number | null; /** The SHA-256 of the bytes, in hex: only of a photo that came through the form. */ contentSha256?: string };

/** A whole number PostgreSQL keeps exactly and a message of Telegram may carry: an id of an update, a chat, a message. */
const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

const numberOrNull = (value: unknown, max = Number.MAX_SAFE_INTEGER): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? Math.trunc(value) : null);

/** The longest name of a file Telegram gives is far below this; a longer one is no name of a file (and would not fit an index). */
const FILE_ID_MAX = 512;
/** A text of Telegram that names something and can be stored: not empty, not endless, and without the NUL PostgreSQL keeps in no text. */
const isName = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= FILE_ID_MAX && !value.includes("\u0000");
/** The longest video a proof may be said to last, in seconds: what an `integer` of PostgreSQL holds. */
const DURATION_MAX = 2_147_483_647;

/** The photo, the video or the video note of a message; null when it has none. Of the sizes of a photo, the largest. */
export function fileOfMessage(message: TelegramMessage): ProofFile | null {
  // Whatever is not what Telegram describes (a size that is no object, a name that is no text) is no file at all.
  const sizes = Array.isArray(message.photo) ? message.photo.filter((size) => typeof size === "object" && size !== null && isName(size.file_id) && isName(size.file_unique_id)) : [];
  if (sizes.length > 0) {
    const side = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
    const area = (size: { width?: number; height?: number }) => side(size.width) * side(size.height);
    // Telegram lists the sizes smallest first; the areas say so again, should the order ever differ.
    const largest = sizes.reduce((best, size) => (area(size) >= area(best) ? size : best));
    return { kind: "photo", fileId: largest.file_id, fileUniqueId: largest.file_unique_id, sizeBytes: numberOrNull(largest.file_size), durationSeconds: null };
  }
  for (const kind of ["video", "video_note"] as const) {
    const file = message[kind];
    if (typeof file === "object" && file !== null && isName(file.file_id) && isName(file.file_unique_id)) {
      return { kind, fileId: file.file_id, fileUniqueId: file.file_unique_id, sizeBytes: numberOrNull(file.file_size), durationSeconds: numberOrNull(file.duration, DURATION_MAX) };
    }
  }
  return null;
}

/** What the bytes of a picture say they are: the type, or null for anything that is not a JPEG, a PNG or a WebP. */
export function sniffImage(bytes: Uint8Array): { mimeType: "image/jpeg" | "image/png" | "image/webp"; extension: string } | null {
  const starts = (signature: number[], offset = 0) => bytes.length >= offset + signature.length && signature.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0xff, 0xd8, 0xff])) return { mimeType: "image/jpeg", extension: "jpg" };
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mimeType: "image/png", extension: "png" };
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return { mimeType: "image/webp", extension: "webp" };
  return null;
}

/** The content type a file is handed to a browser with: what the bytes of a picture say, the extension of a video. */
function contentTypeOf(kind: AttachmentKind, bytes: Uint8Array, filePath: string): string {
  if (kind === "photo") return sniffImage(bytes)?.mimeType ?? "image/jpeg";
  const extension = /\.([A-Za-z0-9]+)$/.exec(filePath)?.[1]?.toLowerCase();
  if (extension === "mov") return "video/quicktime";
  if (extension === "webm") return "video/webm";
  return "video/mp4";
}

// ---------------------------------------------------------------------------------------------------------------
// The service

export type ProofsOptions = {
  pool: pg.Pool;
  now: () => Date;
  timeZone: string;
  /** The bot; null when the installation has no token: nothing is asked and nothing is taken. */
  bot: BotClient | null;
  /** The username of the bot, for the link to its chat. */
  botUsername: string | undefined;
  log: FastifyBaseLogger;
  /** Whether Telegram delivers the updates of the bot here: while it does not, the bot asks nobody for a proof. */
  webhook: WebhookWatch;
};

/** How old the remembered answer about the webhook may be before the bot asks Telegram again, in milliseconds. */
export const WEBHOOK_STATUS_MAX_AGE_MS = 60_000;

export type AttachOutcome = "stored" | "duplicate" | "used_elsewhere";

export type Proofs = {
  readonly bot: BotClient | null;
  /** "https://t.me/<bot>", or null when the installation does not say what the bot is called. */
  readonly botLink: string | null;
  /** See the top of this file. Never throws. */
  prompt(companyId: string | number, expenseId: string): Promise<void>;
  /** Handles one update of the bot: see the top of this file. Throws only when the database fails (Telegram then delivers again). */
  handleUpdate(update: unknown): Promise<void>;
  /**
   * Stores a file as a proof of an expense whose row the caller has locked: the attachment, the status "received"
   * (once), and a row of the queue of the mirrors per channel. A file that is there already is not stored again.
   */
  attach(
    client: pg.PoolClient,
    target: { id: string; company_id: string; document_id: string; proof_status: "not_required" | "waiting" | "received" },
    file: ProofFile,
    carried: { chatId: number | string; messageId: number; mediaGroupId: string | null; sentBy: string; source: "chat" | "form"; at: Date },
  ): Promise<{ outcome: AttachOutcome; attachmentId: string | null }>;
  /** The files of one Telegram account are taken one after another: held until the transaction ends. */
  lockSender(client: pg.PoolClient, telegramId: number | string): Promise<unknown>;
};

/** What a transaction of the webhook decided to say, sent after it has committed. */
type Reply = { chatId: number; text: string; replyTo?: number };
type Handled = { replies: Reply[]; prompts: Array<{ companyId: string; expenseId: string }> };

type Card = { company_id: string; driver_id: string; user_id: string };

type TargetRow = Named & {
  id: string;
  company_id: string;
  document_id: string;
  proof_status: "not_required" | "waiting" | "received";
  proof: "none" | "photo" | "photo_or_video";
  hidden_at: Date | null;
};

/** An expense as the bot needs it: `e` the form, `d` its current document, `c` its category, `p` the category above it. */
const TARGET_SQL = `
  SELECT e.id, e.company_id, e.document_id, e.proof_status, c.proof, d.hidden_at,
         c.name_ru, c.name_uz, p.name_ru AS parent_name_ru, p.name_uz AS parent_name_uz,
         e.amount_minor::text AS amount_minor, e.currency_code, cur.minor_exponent
    FROM expenses e
    JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
    JOIN expense_categories c ON c.company_id = e.company_id AND c.id = e.category_id
    LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
    JOIN currencies cur ON cur.code = e.currency_code`;

/** Every expense of these cards that waits and stands: `$1` the companies, `$2` the drivers, pair by pair. */
const WAITING_OF_CARDS = `e.paid_from = 'wallet' AND e.proof_status = 'waiting' AND d.hidden_at IS NULL
   AND (e.company_id, e.driver_id) IN (SELECT * FROM unnest($1::bigint[], $2::bigint[]))`;

/**
 * Runs the works of one key one after another, in the order they came; another key does not wait. In this process
 * only, which is what an installation is: one server. It is how two requests about one thing are kept from both
 * talking to Telegram, where no transaction of the database reaches.
 */
function inTurn() {
  const queues = new Map<string, Promise<unknown>>();
  return <Result>(key: string, work: () => Promise<Result>): Promise<Result> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
  };
}

export function createProofs(options: ProofsOptions): Proofs {
  const { pool, bot, log } = options;
  const botLink = options.botUsername ? `https://t.me/${options.botUsername}` : null;

  /** A message of the bot that must not fail anything: a refusal of Telegram is noted in the log, by its code alone. */
  const say = async (reply: Reply): Promise<void> => {
    if (!bot) return;
    try {
      await bot.sendMessage(reply.chatId, reply.text, reply.replyTo === undefined ? {} : { replyToMessageId: reply.replyTo });
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      log.warn({ telegram: error.code, status: error.status }, "The bot could not answer a message");
    }
  };

  // One expense is asked about by one request at a time: the same request sent twice at once (the app sends it again
  // while the first is on its way) would otherwise write to the driver twice, and only one of the two messages is kept.
  const promptInTurn = inTurn();
  const prompt = (companyId: string | number, expenseId: string): Promise<void> => promptInTurn(`${companyId}:${expenseId}`, () => promptNow(companyId, expenseId));

  const promptNow = async (companyId: string | number, expenseId: string): Promise<void> => {
    if (!bot) return;
    try {
      // "Answer this message with a photo" is said only when the answer will come here.
      const delivery = await options.webhook.fresh(WEBHOOK_STATUS_MAX_AGE_MS);
      if (!delivery.webhookIsOurs) return;
      // Telegram did not answer the question this very call waited for: it would not take the message either, and
      // the request that waits for us has waited long enough. The expense waits; the driver's /start asks for it later.
      if (delivery.asked && delivery.lastError !== null) return;
      const found = await pool.query<Named & { doc_date: string; proof: "none" | "photo" | "photo_or_video"; telegram_id: string; lang: Lang }>(
        `SELECT c.name_ru, c.name_uz, p.name_ru AS parent_name_ru, p.name_uz AS parent_name_uz,
                e.amount_minor::text AS amount_minor, e.currency_code, cur.minor_exponent,
                to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, c.proof, u.telegram_id::text AS telegram_id, u.lang
           FROM expenses e
           JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
           JOIN expense_categories c ON c.company_id = e.company_id AND c.id = e.category_id
           LEFT JOIN expense_categories p ON p.company_id = c.company_id AND p.id = c.parent_id
           JOIN currencies cur ON cur.code = e.currency_code
           JOIN drivers dr ON dr.company_id = e.company_id AND dr.id = e.driver_id
           JOIN memberships m ON m.company_id = dr.company_id AND m.user_id = dr.user_id AND m.is_active AND m.role = 'driver'
           JOIN users u ON u.id = m.user_id
          WHERE e.company_id = $1 AND e.id = $2 AND e.paid_from = 'wallet' AND e.proof_status = 'waiting'
            AND e.bot_prompt_message_id IS NULL AND d.hidden_at IS NULL AND c.proof <> 'none'`,
        [companyId, expenseId],
      );
      const expense = found.rows[0];
      // Nothing waits, the bot has asked already, or the card of the driver is linked to nobody the bot could write to.
      if (!expense) return;
      const texts = TEXTS[expense.lang] ?? TEXTS.ru;
      const photoOnly = expense.proof === "photo";
      const text = [photoOnly ? texts.promptPhoto : texts.promptAny, `${categoryName(expense, expense.lang)} · ${amountOf(expense)} · ${formatDay(expense.doc_date)}`, "", photoOnly ? texts.howPhoto : texts.howAny].join("\n");
      const sent = await bot.sendMessage(expense.telegram_id, text);
      // Only an expense that still waits and still has no message: a file that came in the meantime has settled it.
      await pool.query("UPDATE expenses SET bot_prompt_message_id = $3 WHERE company_id = $1 AND id = $2 AND proof_status = 'waiting' AND bot_prompt_message_id IS NULL", [companyId, expenseId, sent.message_id]);
    } catch (error) {
      // The expense is recorded and waits; the web app tells the driver to open the chat with the bot.
      if (error instanceof TelegramError) log.warn({ telegram: error.code, status: error.status }, "The bot could not ask a driver for a proof");
      else log.error({ err: error instanceof Error ? new Error(error.message) : new Error("unknown") }, "Asking a driver for a proof failed");
    }
  };

  /** The driver's cards of a Telegram account: every company he is an active driver of, with a card linked. */
  const cardsOf = async (db: Queryable, telegramId: number): Promise<{ lang: Lang | null; cards: Card[] }> => {
    const user = await db.query<{ id: string; lang: Lang }>("SELECT id, lang FROM users WHERE telegram_id = $1", [telegramId]);
    if (!user.rows[0]) return { lang: null, cards: [] };
    const cards = await db.query<Card>(
      `SELECT d.company_id, d.id AS driver_id, m.user_id
         FROM memberships m JOIN drivers d ON d.company_id = m.company_id AND d.user_id = m.user_id
        WHERE m.user_id = $1 AND m.role = 'driver' AND m.is_active
        ORDER BY d.company_id`,
      [user.rows[0].id],
    );
    return { lang: user.rows[0].lang, cards: cards.rows };
  };

  const pairs = (cards: readonly Card[]): [string[], string[]] => [cards.map((card) => card.company_id), cards.map((card) => card.driver_id)];

  const waitingCount = async (db: Queryable, cards: readonly Card[]): Promise<number> => {
    const counted = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM expenses e JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id WHERE ${WAITING_OF_CARDS}`, pairs(cards));
    return counted.rows[0]!.n;
  };

  const attach: Proofs["attach"] = async (client, target, file, carried) => {
    const contentSha256 = file.contentSha256 ?? null;
    // Whichever of the two says "this file is here already": the name Telegram gave it, or (a photo of the form) its bytes.
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO attachments (company_id, expense_id, kind, source, telegram_file_id, telegram_file_unique_id, size_bytes, duration_seconds,
                                telegram_chat_id, telegram_message_id, telegram_media_group_id, sent_by, created_at, content_sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [target.company_id, target.id, file.kind, carried.source, file.fileId, file.fileUniqueId, file.sizeBytes, file.durationSeconds, carried.chatId, carried.messageId, carried.mediaGroupId, carried.sentBy, carried.at, contentSha256],
    );
    if (!inserted.rows[0]) {
      const taken = await client.query<{ expense_id: string }>("SELECT expense_id FROM attachments WHERE company_id = $1 AND (telegram_file_unique_id = $2 OR content_sha256 = $3) ORDER BY id LIMIT 1", [target.company_id, file.fileUniqueId, contentSha256]);
      return { outcome: taken.rows[0]?.expense_id === target.id ? "duplicate" : "used_elsewhere", attachmentId: null };
    }
    const attachmentId = inserted.rows[0].id;
    if (target.proof_status === "waiting") await client.query("UPDATE expenses SET proof_status = 'received' WHERE company_id = $1 AND id = $2", [target.company_id, target.id]);
    // The mirrors forward the file with the entry it proves: one row per channel and per file.
    await client.query(
      `INSERT INTO outbox_messages (company_id, channel, event, document_id, attachment_id, next_try_at, created_at, created_by)
       SELECT $1, channel, 'proof_added', $2, $3, $4, $4, $5 FROM unnest($6::text[]) AS channel`,
      [target.company_id, target.document_id, attachmentId, carried.at, carried.sentBy, [...MIRROR_CHANNELS]],
    );
    return { outcome: "stored", attachmentId };
  };

  /** The files of one Telegram account are taken one after another: Telegram may deliver the photos of an album side by side. */
  const lockSender = (client: pg.PoolClient, telegramId: number | string) => client.query("SELECT pg_advisory_xact_lock(7412, hashtext($1))", [String(telegramId)]);

  /** One message of the private chat, inside the transaction of its update. */
  const handleMessage = async (client: pg.PoolClient, message: TelegramMessage, at: Date): Promise<Handled> => {
    const from = message.from!;
    const chatId = message.chat.id;
    const { lang: knownLang, cards } = await cardsOf(client, from.id);
    const lang: Lang = knownLang ?? (from.language_code?.toLowerCase().startsWith("uz") ? "uz" : "ru");
    const texts = TEXTS[lang] ?? TEXTS.ru;
    const answer = (text: string): Handled => ({ replies: [{ chatId, text, replyTo: message.message_id }], prompts: [] });
    const file = fileOfMessage(message);

    if (!file) {
      // Nobody the bot knows as a driver learns anything from it.
      if (cards.length === 0) return answer(texts.stranger);
      const count = await waitingCount(client, cards);
      const tail = count > 0 ? texts.stillWaiting(count) : texts.nothingWaits;
      if (typeof message.text === "string" && /^\/start\b/.test(message.text)) {
        // He has just started the bot: what waits and was never asked for is asked for now.
        const unasked = await client.query<{ company_id: string; id: string }>(
          `SELECT e.company_id, e.id FROM expenses e JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
            WHERE ${WAITING_OF_CARDS} AND e.bot_prompt_message_id IS NULL ORDER BY e.created_at, e.id LIMIT 20`,
          pairs(cards),
        );
        return { replies: [{ chatId, text: `${texts.welcome} ${tail}` }], prompts: unasked.rows.map((row) => ({ companyId: row.company_id, expenseId: row.id })) };
      }
      return answer(`${texts.hint} ${tail}`);
    }

    // A file from anybody but a driver: refused, and nothing is said of any expense.
    if (cards.length === 0) return answer(texts.notDriver);
    await lockSender(client, from.id);
    const userId = cards[0]!.user_id;
    await client.query("SELECT set_config('safar.user_id', $1, true)", [userId]);

    const mediaGroupId = isName(message.media_group_id) ? message.media_group_id : null;
    let targetId: { company_id: string; id: string } | undefined;
    let albumGoesOn = false;
    if (mediaGroupId !== null) {
      // The earlier files of the album went to an expense: this one follows them, whatever waits now.
      const earlier = await client.query<{ company_id: string; id: string }>(
        `SELECT a.company_id, a.expense_id AS id FROM attachments a JOIN expenses e ON e.company_id = a.company_id AND e.id = a.expense_id
          WHERE a.telegram_chat_id = $3 AND a.telegram_media_group_id = $4 AND (e.company_id, e.driver_id) IN (SELECT * FROM unnest($1::bigint[], $2::bigint[]))
          ORDER BY a.id LIMIT 1`,
        [...pairs(cards), chatId, mediaGroupId],
      );
      targetId = earlier.rows[0];
      albumGoesOn = targetId !== undefined;
    }
    const repliedTo = typeof message.reply_to_message === "object" && message.reply_to_message !== null ? message.reply_to_message.message_id : undefined;
    if (!targetId && isId(repliedTo)) {
      // The message he answers is one the bot asked with, in his own chat: an expense of one of his own cards.
      const asked = await client.query<{ company_id: string; id: string }>(
        `SELECT e.company_id, e.id FROM expenses e
          WHERE e.paid_from = 'wallet' AND e.bot_prompt_message_id = $3 AND (e.company_id, e.driver_id) IN (SELECT * FROM unnest($1::bigint[], $2::bigint[]))
          ORDER BY e.created_at DESC, e.id LIMIT 1`,
        [...pairs(cards), repliedTo],
      );
      targetId = asked.rows[0];
    }
    if (!targetId) {
      const oldest = await client.query<{ company_id: string; id: string }>(
        `SELECT e.company_id, e.id FROM expenses e JOIN documents d ON d.company_id = e.company_id AND d.id = e.document_id
          WHERE ${WAITING_OF_CARDS} ORDER BY e.created_at, d.seq LIMIT 1`,
        pairs(cards),
      );
      targetId = oldest.rows[0];
    }
    if (!targetId) return answer(texts.noWaiting);

    // The row of the expense, locked; then what it says now.
    await client.query("SELECT 1 FROM expenses WHERE company_id = $1 AND id = $2 FOR UPDATE", [targetId.company_id, targetId.id]);
    const target = (await client.query<TargetRow>(`${TARGET_SQL} WHERE e.company_id = $1 AND e.id = $2`, [targetId.company_id, targetId.id])).rows[0]!;
    if (target.hidden_at !== null) return answer(texts.cancelled);
    if (target.proof_status === "not_required" || target.proof === "none") {
      // Nothing is asked of it, and a file that proves nothing is not kept; unless it has proofs already and this is one more.
      if (target.proof_status !== "received") return answer(texts.notNeeded);
    }
    if (target.proof === "photo" && file.kind !== "photo") return answer(texts.wrongKind(categoryName(target, lang)));

    const sentBy = cards.find((card) => card.company_id === target.company_id)!.user_id;
    const { outcome } = await attach(client, target, file, { chatId, messageId: message.message_id, mediaGroupId, sentBy, source: "chat", at });
    if (outcome === "duplicate") return answer(texts.duplicate(whatOf(target, lang)));
    if (outcome === "used_elsewhere") return answer(texts.usedElsewhere);
    // The further photos of an album are taken quietly: one "accepted" per album.
    if (albumGoesOn) return { replies: [], prompts: [] };
    const count = await waitingCount(client, cards);
    return answer(`${texts.accepted(whatOf(target, lang))} ${count > 0 ? texts.stillWaiting(count) : texts.nothingWaits}`);
  };

  const handleUpdate = async (update: unknown): Promise<void> => {
    if (typeof update !== "object" || update === null) return;
    const { update_id: updateId, message } = update as Partial<TelegramUpdate>;
    // Every number that goes on to the database is a whole one it keeps exactly. Telegram sends no other; whoever
    // does (with the secret in hand) is not understood, and is answered like anything else that is not understood.
    if (!isId(updateId)) return;
    // Only a message a person wrote to the bot in their own chat with it: a group (the mirror) is not listened to.
    if (typeof message !== "object" || message === null || typeof message.chat !== "object" || message.chat === null || message.chat.type !== "private") return;
    if (!isId(message.message_id) || !isId(message.chat.id)) return;
    if (typeof message.from !== "object" || message.from === null || !isId(message.from.id) || message.from.id <= 0 || message.from.is_bot === true) return;
    if (message.from.id !== message.chat.id) return;
    const at = options.now();

    const handled = await withTransaction(pool, null, async (client): Promise<Handled | null> => {
      // An update is handled once: delivered again, its id is here already, and nothing is done or said a second time.
      const first = await client.query("INSERT INTO telegram_updates (update_id, received_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [updateId, at]);
      if (first.rowCount !== 1) return null;
      return handleMessage(client, message, at);
    });
    if (!handled) return;
    // After the commit, and only then: what was decided is said.
    for (const asked of handled.prompts) await prompt(asked.companyId, asked.expenseId);
    for (const reply of handled.replies) await say(reply);
  };

  return { bot, botLink, prompt, handleUpdate, attach, lockSender };
}

// ---------------------------------------------------------------------------------------------------------------
// The routes

const READER_ROLES: readonly Role[] = ["admin", "owner"];
const EXPENSE_PARAMS = { type: "object", required: ["id"], properties: { id: UUID } } as const;

type AttachmentRow = {
  id: string;
  kind: AttachmentKind;
  source: "chat" | "form";
  size_bytes: string | null;
  duration_seconds: number | null;
  created_at: Date;
  sent_by_name: string | null;
};

const toAttachment = (row: AttachmentRow): Attachment => ({
  id: idOf(row.id),
  kind: row.kind,
  source: row.source,
  sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
  durationSeconds: row.duration_seconds,
  createdAt: row.created_at.toISOString(),
  sentBy: row.sent_by_name,
  tooLarge: row.size_bytes !== null && Number(row.size_bytes) > MAX_DOWNLOAD_BYTES,
});

/** The files of an expense, in the order they came. */
export async function attachmentsOf(db: Queryable, companyId: string, expenseId: string): Promise<Attachment[]> {
  const rows = await db.query<AttachmentRow>(
    `SELECT a.id, a.kind, a.source, a.size_bytes::text AS size_bytes, a.duration_seconds, a.created_at, sender.name AS sent_by_name
       FROM attachments a
       LEFT JOIN memberships sender ON sender.company_id = a.company_id AND sender.user_id = a.sent_by
      WHERE a.company_id = $1 AND a.expense_id = $2
      ORDER BY a.id`,
    [companyId, expenseId],
  );
  return rows.rows.map(toAttachment);
}

export type ProofRoutesOptions = {
  pool: pg.Pool;
  now: () => Date;
  timeZone: string;
  proofs: Proofs;
  webhookSecret: string | undefined;
  webhook: WebhookWatch;
  /**
   * Who else reads the updates of the bot, before the proofs do: the command /bind of the mirror group
   * (telegram-group.ts) and the /start of an owner the bot could not write to (notifications.ts). Answers true when
   * the update was theirs alone (one from a group); the proofs then do not look at it. Throws only when the database fails.
   */
  otherUpdates?: (update: unknown) => Promise<boolean>;
};

export async function registerProofs(app: FastifyInstance, options: ProofRoutesOptions) {
  const { pool, now, timeZone, proofs, webhookSecret, webhook } = options;
  const bot = proofs.bot;

  // The bytes of a picture, as they are: the form sends the file itself, and what it is the bytes say, not this header.
  app.addContentTypeParser(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/gif", "image/svg+xml", "application/octet-stream"], { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  const requireReader = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !READER_ROLES.includes(request.auth.role)) {
      return reply.code(403).send({ error: "forbidden" });
    }
  };
  const readers = { onRequest: [app.authenticate, requireReader] };
  const drivers = { onRequest: [app.authenticate, requireDriver] };

  // -------------------------------------------------------------------------------------------------------------
  // The webhook

  // The secret first, before a byte of the body is read: nobody but Telegram gets any further.
  const requireTelegram = async (request: FastifyRequest, reply: FastifyReply) => {
    const given = request.headers["x-telegram-bot-api-secret-token"];
    if (given === undefined || webhookSecret === undefined) return reply.code(401).send({ error: "unauthorized" });
    if (!secretMatches(webhookSecret, given)) return reply.code(403).send({ error: "forbidden" });
  };

  app.post(WEBHOOK_PATH, { onRequest: requireTelegram, bodyLimit: MAX_UPDATE_BYTES }, async (request, reply) => {
    // Telegram delivers here: whatever was remembered of the webhook, it is this installation's.
    webhook.delivered();
    try {
      // A group is the mirror's: of everything said there only the command /bind is heard (telegram-group.ts).
      if (!(await options.otherUpdates?.(request.body))) await proofs.handleUpdate(request.body);
    } catch (error) {
      // A value the database cannot take (SQLSTATE class 22: a number out of range, a text it keeps in no column)
      // will not be taken the next time either: answered, or Telegram would deliver this one update for ever and
      // hold back everything behind it. Any other failure (the database is away) is a 500, and Telegram tries again.
      const code = (error as { code?: unknown }).code;
      if (typeof code !== "string" || !code.startsWith("22")) throw error;
      request.log.error({ sqlstate: code }, "An update of the bot carried a value the database does not take; it was dropped");
    }
    // Whatever it was, understood or not: answered, so Telegram does not deliver it again.
    return reply.code(200).send({ ok: true });
  });

  // Whether the bot can take proofs: the installation has a bot, and Telegram delivers its updates here. The admin
  // sees a banner with the command to run when it does not. Asked of Telegram anew when what is remembered is older
  // than a few seconds, so the banner goes as soon as `set-webhook` was run; no restart is needed.
  app.get("/api/telegram/status", { onRequest: [app.authenticate, app.requireAdmin] }, async () => {
    const { configured, webhookIsOurs, lastError } = await webhook.fresh(10_000);
    return { configured, webhookIsOurs, lastError };
  });

  // -------------------------------------------------------------------------------------------------------------
  // The driver

  const oneAtATime = inTurn();

  /** The driver of the session for a route that only reads; null when its refusal was sent as the answer. */
  const driverOf = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return await sessionDriver(pool, request.auth);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await reply.code(error.status).send({ error: error.code });
      return null;
    }
  };

  // What waits for a proof from him, oldest first (the order the bot takes files in), and where the bot is.
  app.get("/api/me/proofs", drivers, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const today = businessDay(now(), timeZone);
    const rows = await expensesWhere(pool, companyId, "e.paid_from = 'wallet' AND e.driver_id = $2 AND e.proof_status = 'waiting' AND d.hidden_at IS NULL", [driver.id], "ORDER BY e.created_at, d.seq");
    // `webhookIsOurs` false: the bot takes no files yet, and the app must not send him to it as if it did.
    return { bot: { configured: bot !== null, link: proofs.botLink, webhookIsOurs: webhook.glance(WEBHOOK_STATUS_MAX_AGE_MS).webhookIsOurs }, waiting: rows.map((row) => toMyExpense(row, today)) };
  });

  // The files he sent for an expense of his own. Another driver's expense is no expense at all.
  app.get<{ Params: { id: string } }>("/api/me/expenses/:id/attachments", { ...drivers, schema: { params: EXPENSE_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const own = await pool.query("SELECT 1 FROM expenses WHERE company_id = $1 AND id = $2 AND paid_from = 'wallet' AND driver_id = $3", [companyId, request.params.id, driver.id]);
    if (own.rowCount !== 1) return reply.code(404).send({ error: "not_found" });
    return { attachments: await attachmentsOf(pool, companyId, request.params.id) };
  });

  // A photo from the form: see the top of this file.
  app.post<{ Params: { id: string } }>("/api/me/expenses/:id/photo", { ...drivers, bodyLimit: MAX_PHOTO_BYTES, schema: { params: EXPENSE_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const expenseId = request.params.id;
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    const refuse = (status: number, error: string) => reply.code(status).send({ error });

    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return refuse(400, "bad_request");
    const image = sniffImage(body);
    if (!image) return refuse(415, "unsupported_media_type");

    /** The expense as it stands: his own, standing, and of a category that asks for a proof. */
    const eligible = async (db: Queryable): Promise<TargetRow | Refusal> => {
      const found = await db.query<TargetRow>(`${TARGET_SQL} WHERE e.company_id = $1 AND e.id = $2 AND e.paid_from = 'wallet' AND e.driver_id = $3`, [companyId, expenseId, driver.id]);
      const expense = found.rows[0];
      if (!expense) return new Refusal(404, "not_found");
      if (expense.hidden_at !== null) return new Refusal(409, "already_hidden");
      if (expense.proof_status === "not_required" || (expense.proof === "none" && expense.proof_status !== "received")) return new Refusal(409, "proof_not_required");
      return expense;
    };
    const answerWith = async (status: number) => {
      const [row] = await expensesWhere(pool, companyId, "e.id = $2", [expenseId]);
      return reply.code(status).send({ expense: toMyExpense(row!, businessDay(now(), timeZone)), attachments: await attachmentsOf(pool, companyId, expenseId) });
    };

    // The same picture is one file, however many times it is sent: a double tap, or a request sent again after its
    // answer was lost, stores nothing more and sends Telegram nothing more. The bytes say what "the same" is (Telegram
    // names every upload anew). Requests with the same bytes go one after another, so the second finds what the
    // first stored; the database keeps the rule besides (attachments_content_key).
    const contentSha256 = createHash("sha256").update(body).digest("hex");
    return oneAtATime(`${companyId}:${contentSha256}`, async () => {
      const seen = await eligible(pool);
      if (seen instanceof Refusal) return refuse(seen.status, seen.code);
      const known = await pool.query<{ expense_id: string }>("SELECT expense_id FROM attachments WHERE company_id = $1 AND content_sha256 = $2", [companyId, contentSha256]);
      if (known.rows[0]) return known.rows[0].expense_id === expenseId ? answerWith(200) : refuse(409, "file_used");
      if (!bot) return refuse(502, "telegram_unavailable");

      // To his own chat with the bot: Telegram keeps the file and names it. No transaction is open while it is asked.
      const account = await pool.query<{ telegram_id: string; lang: Lang }>("SELECT telegram_id::text AS telegram_id, lang FROM users WHERE id = $1", [request.auth!.user.id]);
      const texts = TEXTS[account.rows[0]!.lang] ?? TEXTS.ru;
      let sent: TelegramMessage;
      try {
        sent = await bot.sendPhoto(account.rows[0]!.telegram_id, { bytes: body, mimeType: image.mimeType, fileName: `expense.${image.extension}` }, texts.fromForm(whatOf(seen, account.rows[0]!.lang)));
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        request.log.warn({ telegram: error.code, status: error.status }, "A photo from the form did not reach Telegram");
        if (error.code === "forbidden") return refuse(409, "bot_not_started");
        // Telegram is there and says the picture is none it can take (broken, of impossible dimensions): trying again will not help.
        if (error.code === "refused" && error.status === 400 && /image|photo|dimensions/i.test(error.description ?? "")) return refuse(415, "unsupported_media_type");
        return refuse(502, "telegram_unavailable");
      }
      const file = fileOfMessage(sent);
      if (!file || file.kind !== "photo") return refuse(502, "telegram_unavailable");

      const at = now();
      const stored = await withTransaction(pool, request.auth!.user.id, async (client) => {
        await proofs.lockSender(client, account.rows[0]!.telegram_id);
        await client.query("SELECT 1 FROM expenses WHERE company_id = $1 AND id = $2 FOR UPDATE", [companyId, expenseId]);
        // Looked at again under the lock: it may have been cancelled while the photo was on its way.
        const target = await eligible(client);
        if (target instanceof Refusal) return target;
        return proofs.attach(client, target, { ...file, contentSha256 }, { chatId: sent.chat.id, messageId: sent.message_id, mediaGroupId: null, sentBy: request.auth!.user.id, source: "form", at });
      });
      if (stored instanceof Refusal) return refuse(stored.status, stored.code);
      if (stored.outcome === "used_elsewhere") return refuse(409, "file_used");
      return answerWith(stored.outcome === "stored" ? 201 : 200);
    });
  });

  // -------------------------------------------------------------------------------------------------------------
  // The owner and the admin

  // The files of an expense of the company: what each is, how large, when it came and from whom.
  app.get<{ Params: { id: string } }>("/api/expenses/:id/attachments", { ...readers, schema: { params: EXPENSE_PARAMS } }, async (request, reply) => {
    const companyId = request.auth!.company.id;
    const found = await pool.query("SELECT 1 FROM expenses WHERE company_id = $1 AND id = $2", [companyId, request.params.id]);
    if (found.rowCount !== 1) return reply.code(404).send({ error: "not_found" });
    return { attachments: await attachmentsOf(pool, companyId, request.params.id) };
  });

  /**
   * The bytes of a file of the company, through the server: the browser never learns the token of the bot or where
   * Telegram keeps the file. With `sentBy`, only a file that member sent: any other is, from there, no file at all.
   */
  const sendFile = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, sentBy?: string) => {
    const found = await pool.query<{ kind: AttachmentKind; telegram_file_id: string; size_bytes: string | null; sent_by: string }>(
      "SELECT kind, telegram_file_id, size_bytes::text AS size_bytes, sent_by FROM attachments WHERE company_id = $1 AND id = $2",
      [request.auth!.company.id, request.params.id],
    );
    const attachment = found.rows[0];
    if (!attachment || (sentBy !== undefined && attachment.sent_by !== sentBy)) return reply.code(404).send({ error: "not_found" });
    // A bot downloads 20 MB at most: a larger video is in the chat with the bot (and in the group, once the mirror forwards it).
    if (attachment.size_bytes !== null && Number(attachment.size_bytes) > MAX_DOWNLOAD_BYTES) return reply.code(409).send({ error: "too_large_to_show" });
    if (!bot) return reply.code(502).send({ error: "telegram_unavailable" });
    try {
      const { bytes, filePath } = await bot.downloadFile(attachment.telegram_file_id);
      return await reply.header("Content-Type", contentTypeOf(attachment.kind, bytes, filePath)).header("Content-Disposition", "inline").header("X-Content-Type-Options", "nosniff").send(bytes);
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      if (error.code === "too_large") return reply.code(409).send({ error: "too_large_to_show" });
      request.log.warn({ telegram: error.code, status: error.status }, "A file could not be read from Telegram");
      return reply.code(502).send({ error: "telegram_unavailable" });
    }
  };

  // The owner and the admin: any file of the company.
  app.get<{ Params: { id: string } }>("/api/attachments/:id/file", { ...readers, schema: { params: ID_PARAMS } }, (request, reply) => sendFile(request, reply));

  // A driver: a file he sent himself. Another driver's file, one of another company and one that is not there are one and the same 404.
  app.get<{ Params: { id: string } }>("/api/me/attachments/:id/file", { ...drivers, schema: { params: ID_PARAMS } }, async (request, reply) => {
    const driver = await driverOf(request, reply);
    if (!driver) return reply;
    return sendFile(request, reply, request.auth!.user.id);
  });
}
