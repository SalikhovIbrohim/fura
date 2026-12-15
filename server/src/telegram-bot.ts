import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The Telegram Bot API, as much of it as Trucknote uses: the bot writes to a driver, takes the files he sends, and hands
 * a file back to the owner's browser. Nothing here knows about expenses; proofs.ts does.
 *
 *   botClient({ token, apiBase?, fetch?, timeoutMs? }) -> BotClient
 *     Every call is one HTTPS request with a timeout and answers the `result` of the Bot API, or throws a
 *     `TelegramError` with a machine `code`:
 *       unreachable  no connection, no answer in time, or an answer that is not the Bot API's JSON (try again later)
 *       forbidden    the person has not started the bot, or has blocked it (403, or 400 "chat not found")
 *       too_large    the file is more than a bot may download (20 MB)
 *       rate_limited 429 (`retryAfterSeconds` says how long Telegram asks to wait)
 *       refused      anything else Telegram answered that is not "ok" (`description` is what it said)
 *     The token is part of the address of every request, so the error of a failed request is never passed on or
 *     logged as it is: a `TelegramError` says what happened in words of its own and never holds the address.
 *
 *   webhookSecretOf(token, configured?) -> the secret Telegram sends back with every update (the header
 *     X-Telegram-Bot-Api-Secret-Token): TELEGRAM_WEBHOOK_SECRET when it is set, otherwise derived from the token with
 *     HMAC-SHA256, so nothing else needs configuring and nobody who lacks the token can make it.
 *   secretMatches(expected, given): the comparison, in constant time.
 *
 * Limits of the Bot API that shape the product: a bot uploads at most 50 MB and downloads at most 20 MB. So a file is
 * never downloaded and sent again: its `file_id` is kept, and forwarding by `file_id` has no limit.
 *
 * The mirror in the company's group (telegram-group.ts) uses the same client: a message into a topic of a group
 * (`threadId`), a file sent again by its `file_id` (`sendFile`: nothing is downloaded or uploaded), the questions the
 * binding of a group asks (`getChat`, `getChatMember`) and the making of a topic (`createForumTopic`).
 */

export const DEFAULT_API_BASE = "https://api.telegram.org";
/** What a bot may download through getFile. */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export type TelegramErrorCode = "unreachable" | "forbidden" | "too_large" | "rate_limited" | "refused";

export class TelegramError extends Error {
  constructor(
    readonly code: TelegramErrorCode,
    message: string,
    /** The HTTP status or the error_code of the Bot API, when there was an answer. */
    readonly status?: number,
    readonly retryAfterSeconds?: number,
    /** What the Bot API said of a refusal, in its own words; never an address. */
    readonly description?: string,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

type Fetch = typeof fetch;

export type BotOptions = {
  token: string;
  /** `https://api.telegram.org` unless a test or a local stand-in is named (TELEGRAM_API_BASE). */
  apiBase?: string;
  fetch?: Fetch;
  /** How long a request may take, in milliseconds. */
  timeoutMs?: number;
};

export type PhotoSize = { file_id: string; file_unique_id: string; width?: number; height?: number; file_size?: number };
export type TelegramFile = { file_id: string; file_unique_id: string; file_size?: number; duration?: number; mime_type?: string };

/** A message as the Bot API gives it, as much of it as is read here. */
export type TelegramMessage = {
  message_id: number;
  from?: { id: number; is_bot?: boolean; language_code?: string };
  chat: { id: number; type: string };
  date?: number;
  text?: string;
  caption?: string;
  media_group_id?: string;
  reply_to_message?: { message_id: number };
  photo?: PhotoSize[];
  video?: TelegramFile;
  video_note?: TelegramFile;
  document?: TelegramFile;
  animation?: TelegramFile;
  sticker?: unknown;
  voice?: unknown;
  audio?: unknown;
};

export type TelegramUpdate = { update_id: number; message?: TelegramMessage };

export type SendOptions = {
  /** The message this one answers; sent anyway when that message is gone. */
  replyToMessageId?: number;
  /** A button under the message that opens an address. */
  linkButton?: { text: string; url: string };
  /** The topic of a group with topics the message goes to (`message_thread_id`); the main chat without it. */
  threadId?: number;
};

/** A chat as getChat describes it, as much of it as is read here. */
export type TelegramChat = { id: number; type: string; title?: string; is_forum?: boolean };
/** A member of a chat as getChatMember describes one: the status, and the rights that matter to the mirror. */
export type TelegramChatMember = { status: string; can_manage_topics?: boolean; can_send_messages?: boolean };
/** The kinds of files the bot sends again by their `file_id`. */
export type ForwardedKind = "photo" | "video" | "video_note";

export type WebhookInfo = { url: string; pendingUpdateCount: number; lastErrorMessage: string | null; lastErrorAt: Date | null; allowedUpdates: string[] | null };

export type BotClient = {
  getMe(): Promise<{ id: number; username: string }>;
  sendMessage(chatId: string | number, text: string, options?: SendOptions): Promise<TelegramMessage>;
  /** Sends the bytes of a picture as a photo: the answer carries the `file_id` Telegram gave it. */
  sendPhoto(chatId: string | number, photo: { bytes: Uint8Array; mimeType: string; fileName: string }, caption?: string): Promise<TelegramMessage>;
  setWebhook(url: string, secret: string, allowedUpdates?: readonly string[]): Promise<void>;
  getWebhookInfo(): Promise<WebhookInfo>;
  /** The bytes of a file the bot was sent, read whole, never more than `MAX_DOWNLOAD_BYTES` (`too_large` otherwise). */
  downloadFile(fileId: string): Promise<{ bytes: Buffer; filePath: string }>;
  /**
   * Sends a file Telegram already keeps, by its `file_id`: a photo, a video or a video note. Nothing is downloaded or
   * uploaded, so the size of the file does not matter. A video note takes no caption (the Bot API has none for it).
   */
  sendFile(chatId: string | number, kind: ForwardedKind, fileId: string, options?: SendOptions & { caption?: string }): Promise<TelegramMessage>;
  getChat(chatId: string | number): Promise<TelegramChat>;
  getChatMember(chatId: string | number, userId: number): Promise<TelegramChatMember>;
  /** Makes a topic in a group with topics; answers its id (`message_thread_id`). The bot must be an admin who may manage topics. */
  createForumTopic(chatId: string | number, name: string): Promise<{ threadId: number }>;
};

type BotApiAnswer = { ok?: boolean; error_code?: number; description?: string; parameters?: { retry_after?: number }; result?: unknown };

export function botClient(options: BotOptions): BotClient {
  const base = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 10_000;
  // Looked up at each call, not once: whoever replaces the global `fetch` later is still heard.
  const fetchImpl: Fetch = options.fetch ?? ((input, init) => fetch(input, init));

  /** One request. The error of a failed one is not passed on: the address in it holds the token. */
  const request = async (path: string, init: RequestInit, wait = timeoutMs): Promise<Response> => {
    try {
      return await fetchImpl(`${base}${path}`, { ...init, signal: AbortSignal.timeout(wait) });
    } catch (error) {
      const reason = (error as { name?: string }).name === "TimeoutError" ? "no answer in time" : "no connection";
      throw new TelegramError("unreachable", `Telegram cannot be reached (${reason})`);
    }
  };

  const refusal = (method: string, status: number, answer: BotApiAnswer | null): TelegramError => {
    const code = answer?.error_code ?? status;
    const said = answer?.description ?? `HTTP ${status}`;
    const text = `Telegram refused ${method} (${code}): ${said}`;
    // A person the bot may not write to. Telegram answers 403 for one who blocked the bot or whom it may not write
    // to first, and 400 "chat not found" for one it has never met: he has not opened the chat with the bot either.
    if (code === 403 || (code === 400 && /chat not found/i.test(said))) return new TelegramError("forbidden", text, code);
    if (code === 429) return new TelegramError("rate_limited", text, code, answer?.parameters?.retry_after);
    if (code === 400 && /file is too big/i.test(said)) return new TelegramError("too_large", text, code);
    // A gateway between us and Telegram that is down is the network's trouble, not the request's.
    if (code >= 500) return new TelegramError("unreachable", text, code);
    return new TelegramError("refused", text, code, undefined, said);
  };

  const call = async <Result>(method: string, init: RequestInit, wait?: number): Promise<Result> => {
    const response = await request(`/bot${options.token}/${method}`, init, wait);
    const answer = (await response.json().catch(() => null)) as BotApiAnswer | null;
    // The Bot API answers every request with a JSON object, a refusal too. Anything else (the page of a gateway, an
    // answer that broke off half way) was not said by Telegram: the trouble is the network's, never the request's.
    if (typeof answer !== "object" || answer === null) throw new TelegramError("unreachable", `Telegram cannot be reached (${method} was answered with something that is not its JSON)`, response.status);
    if (response.ok && answer.ok) return answer.result as Result;
    throw refusal(method, response.status, answer);
  };

  const json = <Result>(method: string, body: unknown): Promise<Result> => call<Result>(method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  /** Where a message goes and what hangs on it: the topic, the message it answers, the button under it. */
  const placed = (send: SendOptions) => ({
    ...(send.threadId === undefined ? {} : { message_thread_id: send.threadId }),
    ...(send.replyToMessageId === undefined ? {} : { reply_parameters: { message_id: send.replyToMessageId, allow_sending_without_reply: true } }),
    ...(send.linkButton === undefined ? {} : { reply_markup: { inline_keyboard: [[{ text: send.linkButton.text, url: send.linkButton.url }]] } }),
  });

  return {
    async getMe() {
      const me = await json<{ id: number; username?: string }>("getMe", {});
      return { id: me.id, username: me.username ?? "" };
    },

    sendMessage(chatId, text, send = {}) {
      return json<TelegramMessage>("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...placed(send) });
    },

    sendFile(chatId, kind, fileId, send = {}) {
      const method = kind === "photo" ? "sendPhoto" : kind === "video" ? "sendVideo" : "sendVideoNote";
      const caption = kind === "video_note" || send.caption === undefined ? {} : { caption: send.caption };
      return json<TelegramMessage>(method, { chat_id: chatId, [kind]: fileId, ...caption, ...placed(send) });
    },

    getChat(chatId) {
      return json<TelegramChat>("getChat", { chat_id: chatId });
    },

    getChatMember(chatId, userId) {
      return json<TelegramChatMember>("getChatMember", { chat_id: chatId, user_id: userId });
    },

    async createForumTopic(chatId, name) {
      const topic = await json<{ message_thread_id?: number }>("createForumTopic", { chat_id: chatId, name });
      if (typeof topic.message_thread_id !== "number") throw new TelegramError("refused", "Telegram made no topic");
      return { threadId: topic.message_thread_id };
    },

    sendPhoto(chatId, photo, caption) {
      const form = new FormData();
      form.set("chat_id", String(chatId));
      if (caption !== undefined) form.set("caption", caption);
      form.set("photo", new Blob([photo.bytes as BlobPart], { type: photo.mimeType }), photo.fileName);
      // An upload of up to ten megabytes takes longer than a line of text.
      return call<TelegramMessage>("sendPhoto", { method: "POST", body: form }, Math.max(timeoutMs, 30_000));
    },

    async setWebhook(url, secret, allowedUpdates = ["message"]) {
      await json<boolean>("setWebhook", { url, secret_token: secret, allowed_updates: allowedUpdates });
    },

    async getWebhookInfo() {
      const info = await json<{ url?: string; pending_update_count?: number; last_error_message?: string; last_error_date?: number; allowed_updates?: string[] }>("getWebhookInfo", {});
      return {
        url: info.url ?? "",
        pendingUpdateCount: info.pending_update_count ?? 0,
        lastErrorMessage: info.last_error_message ?? null,
        lastErrorAt: info.last_error_date === undefined ? null : new Date(info.last_error_date * 1000),
        allowedUpdates: info.allowed_updates ?? null,
      };
    },

    async downloadFile(fileId) {
      const file = await json<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
      if (!file.file_path) throw new TelegramError("refused", "Telegram gave no path for the file");
      if ((file.file_size ?? 0) > MAX_DOWNLOAD_BYTES) throw new TelegramError("too_large", "The file is larger than a bot may download");
      const response = await request(`/file/bot${options.token}/${file.file_path}`, { method: "GET" }, Math.max(timeoutMs, 60_000));
      if (!response.ok) throw refusal("the download", response.status, null);
      if (Number(response.headers.get("content-length") ?? 0) > MAX_DOWNLOAD_BYTES) throw new TelegramError("too_large", "The file is larger than a bot may download");
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        if (response.body) {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            size += chunk.byteLength;
            if (size > MAX_DOWNLOAD_BYTES) throw new TelegramError("too_large", "The file is larger than a bot may download");
            chunks.push(Buffer.from(chunk));
          }
        }
      } catch (error) {
        if (error instanceof TelegramError) throw error;
        throw new TelegramError("unreachable", "Telegram cannot be reached (the download broke off)");
      }
      return { bytes: Buffer.concat(chunks), filePath: file.file_path };
    },
  };
}

/** See the top of this file. */
export function webhookSecretOf(token: string, configured?: string): string {
  const said = configured?.trim();
  if (said) return said;
  return createHmac("sha256", token).update("safar:telegram-webhook-secret").digest("hex");
}

/** What Telegram takes as a secret token: 1 to 256 of A-Z, a-z, 0-9, "_" and "-". */
export const isWebhookSecret = (text: string): boolean => /^[A-Za-z0-9_-]{1,256}$/.test(text);

/** Whether the secret a request carries is the expected one, compared in constant time whatever their lengths. */
export function secretMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  // Hashed first: timingSafeEqual needs two buffers of one length, and the length of the secret is not told either.
  const digest = (text: string) => createHmac("sha256", "safar:compare").update(text).digest();
  return timingSafeEqual(digest(expected), digest(given));
}

/** The address Telegram delivers the updates to, for an app reached at `publicOrigin`. */
export const WEBHOOK_PATH = "/api/telegram/webhook";
export const webhookUrlOf = (publicOrigin: string): string => `${publicOrigin.replace(/\/+$/, "")}${WEBHOOK_PATH}`;
