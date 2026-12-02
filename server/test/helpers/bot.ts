import { webhookSecretOf } from "../../src/telegram-bot.js";
import type { TestApp } from "./test-app.js";

/** The token of a bot that does not exist: tests sign Telegram's data with it the way Telegram would. */
export const TEST_BOT_TOKEN = "7000000001:AAF-test-token-of-no-real-bot_0123456789";

/**
 * The Bot API of Telegram, for tests: a `fetch` that never leaves the process. It keeps what the bot was asked to do,
 * answers as Telegram would, and can be told to refuse, to be out of reach, or to treat a chat as one the person has
 * never started. No test reaches the real Telegram.
 */

export const TELEGRAM_API = "https://api.telegram.org";

export type SentMessage = { chatId: string; text: string; replyTo: number | undefined; messageId: number; button: { text: string; url: string } | undefined; threadId?: number };
/** A file the bot sent again by its `file_id` (sendPhoto, sendVideo or sendVideoNote with a JSON body: nothing uploaded). */
export type SentFile = { chatId: string; kind: "photo" | "video" | "video_note"; fileId: string; caption: string | undefined; replyTo: number | undefined; messageId: number; threadId: number | undefined };
/** A group as the stub keeps it: what getChat and getChatMember answer, and the topics the bot made in it. */
export type StubGroup = {
  type: "supergroup" | "group";
  title: string;
  isForum: boolean;
  /** The status of the bot in the group, as getChatMember says it. */
  botStatus: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
  canManageTopics: boolean;
  canSendMessages: boolean;
  /** The topics the bot made, by their id: the name, and whether somebody deleted it since. */
  topics: Map<number, { name: string; deleted: boolean }>;
};
export type SentPhoto = { chatId: string; caption: string | undefined; bytes: Buffer; mimeType: string; messageId: number; fileId: string; fileUniqueId: string };
export type BotCall = { method: string; token: string };

export type BotStub = {
  fetch: typeof fetch;
  /** Whether an address is the Bot API's: the stub answers those and nothing else. */
  handles(url: string): boolean;
  /** Every request, taken or refused, in order. */
  readonly calls: BotCall[];
  /** The messages the bot sent, in order. */
  readonly messages: SentMessage[];
  /** The photos the bot sent, in order. */
  readonly photos: SentPhoto[];
  /** The files the bot sent again by their `file_id`, in order. */
  readonly files: SentFile[];
  /** Everything the bot sent to a chat, messages and files, in the order it was taken: the id of the message, the topic, what it answers. */
  readonly sent: Array<{ chatId: string; messageId: number; threadId: number | undefined; replyTo: number | undefined; text?: string; file?: { kind: string; fileId: string; caption: string | undefined }; at: number }>;
  /** A group the bot is in. Unless said: a supergroup with topics where the bot is an admin who may manage them. */
  addGroup(chatId: number | string, group?: Partial<Omit<StubGroup, "topics">>): StubGroup;
  group(chatId: number | string): StubGroup | undefined;
  /** Somebody deleted a topic in the group: a message sent there is answered "message thread not found". */
  deleteTopic(chatId: number | string, threadId: number): void;
  /** Every request takes this long from now on (0: no wait). */
  delay(ms: number): void;
  /** What setWebhook was last told. */
  webhook: { url: string; secret: string; allowedUpdates: string[] } | null;
  /** From now on a chat answers 403: the person has not started the bot. `false` takes it back. */
  notStarted(chatId: string | number, blocked?: boolean): void;
  /** Refuse the next `times` requests with this status, as the Bot API words a refusal. `retryAfter`: what a 429 asks to wait, in seconds. */
  failNext(status: number, times?: number, description?: string, retryAfter?: number): void;
  /** From now on Telegram cannot be reached (`false`: it can again). */
  down(isDown?: boolean): void;
  /** A file the bot can download: what getFile and the download answer for a `file_id`. */
  putFile(fileId: string, file: { bytes: Uint8Array; path?: string; size?: number }): void;
  /** Forgets what was sent and asked (not the files, the chats or the webhook). */
  reset(): void;
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, description: string, retryAfter?: number): Response => json({ ok: false, error_code: status, description, ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }) }, status);

export function botStub(): BotStub {
  const calls: BotCall[] = [];
  const messages: SentMessage[] = [];
  const photos: SentPhoto[] = [];
  const sentFiles: SentFile[] = [];
  const sent: BotStub["sent"] = [];
  const groups = new Map<string, StubGroup>();
  let wait = 0;
  let nextThreadId = 2;
  const closed = new Set<string>();
  const files = new Map<string, { bytes: Uint8Array; path: string; size: number }>();
  let failures: Array<{ status: number; description: string; retryAfter?: number }> = [];
  let unreachable = false;
  let nextMessageId = 500;
  let nextFile = 0;

  const stub: BotStub = {
    calls,
    messages,
    photos,
    files: sentFiles,
    sent,
    addGroup(chatId, group = {}) {
      const made: StubGroup = { type: "supergroup", title: "Зеркало", isForum: true, botStatus: "administrator", canManageTopics: true, canSendMessages: true, ...group, topics: new Map() };
      groups.set(String(chatId), made);
      return made;
    },
    group: (chatId) => groups.get(String(chatId)),
    deleteTopic(chatId, threadId) {
      const topic = groups.get(String(chatId))?.topics.get(threadId);
      if (topic) topic.deleted = true;
    },
    delay(ms) {
      wait = ms;
    },
    webhook: null,
    handles: (url) => url.startsWith(`${TELEGRAM_API}/`),
    notStarted(chatId, blocked = true) {
      if (blocked) closed.add(String(chatId));
      else closed.delete(String(chatId));
    },
    failNext(status, times = 1, description = `fake refusal ${status}`, retryAfter) {
      failures = [...failures, ...Array.from({ length: times }, () => ({ status, description, retryAfter }))];
    },
    down(isDown = true) {
      unreachable = isDown;
    },
    putFile(fileId, file) {
      files.set(fileId, { bytes: file.bytes, path: file.path ?? `files/${fileId}.bin`, size: file.size ?? file.bytes.byteLength });
    },
    reset() {
      calls.length = 0;
      messages.length = 0;
      photos.length = 0;
      sentFiles.length = 0;
      sent.length = 0;
      failures = [];
    },
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (unreachable) throw new TypeError("fetch failed");
      const download = /^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)$/.exec(url);
      if (download) {
        calls.push({ method: "download", token: download[1]! });
        const file = [...files.values()].find((item) => item.path === download[2]);
        if (!file) return refusal(404, "Not Found");
        return new Response(Buffer.from(file.bytes), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(file.bytes.byteLength) } });
      }
      const match = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
      if (!match) throw new Error(`A test asked the Bot API stub for something that is no method of it`);
      const [, token, method] = match as unknown as [string, string, string];
      calls.push({ method, token });
      const failure = failures.shift();
      if (failure) return refusal(failure.status, failure.description, failure.retryAfter);

      /** A chat the bot may write to, or the refusal Telegram gives; for a group, the topic must be there. */
      const refusedBy = (chatId: string, threadId: number | undefined): Response | null => {
        if (closed.has(chatId)) return refusal(403, "Forbidden: bot can't initiate conversation with a user");
        const group = groups.get(chatId);
        if (!group) return chatId.startsWith("-") ? refusal(400, "Bad Request: chat not found") : null;
        if (group.botStatus === "left" || group.botStatus === "kicked") return refusal(403, "Forbidden: bot was kicked from the supergroup chat");
        if (group.botStatus === "restricted" && !group.canSendMessages) return refusal(400, "Bad Request: not enough rights to send text messages to the chat");
        if (threadId !== undefined && (!group.isForum || group.topics.get(threadId)?.deleted !== false)) return refusal(400, "Bad Request: message thread not found");
        return null;
      };
      const typeOf = (chatId: string) => groups.get(chatId)?.type ?? "private";

      if (method === "sendPhoto" && typeof init?.body !== "string") {
        const form = init?.body as FormData;
        const chatId = String(form.get("chat_id"));
        if (closed.has(chatId)) return refusal(403, "Forbidden: bot can't initiate conversation with a user");
        const blob = form.get("photo") as Blob;
        const bytes = Buffer.from(await blob.arrayBuffer());
        const messageId = nextMessageId++;
        const [fileId, fileUniqueId] = [`form-photo-${++nextFile}`, `form-unique-${nextFile}`];
        const caption = form.get("caption");
        photos.push({ chatId, caption: caption === null ? undefined : String(caption), bytes, mimeType: blob.type, messageId, fileId, fileUniqueId });
        files.set(fileId, { bytes, path: `photos/${fileId}.jpg`, size: bytes.byteLength });
        return json({
          ok: true,
          result: {
            message_id: messageId,
            chat: { id: Number(chatId), type: "private" },
            photo: [
              { file_id: `${fileId}-small`, file_unique_id: `${fileUniqueId}-small`, width: 90, height: 60, file_size: 900 },
              { file_id: fileId, file_unique_id: fileUniqueId, width: 1280, height: 853, file_size: bytes.byteLength },
            ],
          },
        });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (method === "sendMessage") {
        const chatId = String(body.chat_id);
        const threadId = typeof body.message_thread_id === "number" ? body.message_thread_id : undefined;
        const refused = refusedBy(chatId, threadId);
        if (refused) return refused;
        const messageId = nextMessageId++;
        const keyboard = (body.reply_markup as { inline_keyboard?: Array<Array<{ text: string; url: string }>> } | undefined)?.inline_keyboard;
        const replyTo = (body.reply_parameters as { message_id?: number } | undefined)?.message_id;
        messages.push({ chatId, text: String(body.text), replyTo, messageId, button: keyboard?.[0]?.[0], ...(threadId === undefined ? {} : { threadId }) });
        sent.push({ chatId, messageId, threadId, replyTo, text: String(body.text), at: Date.now() });
        return json({ ok: true, result: { message_id: messageId, chat: { id: Number(chatId), type: typeOf(chatId) }, text: body.text } });
      }
      if (method === "sendPhoto" || method === "sendVideo" || method === "sendVideoNote") {
        // By `file_id`: the body is JSON, and no byte of the file travels.
        const kind = method === "sendPhoto" ? "photo" : method === "sendVideo" ? "video" : "video_note";
        const chatId = String(body.chat_id);
        const threadId = typeof body.message_thread_id === "number" ? body.message_thread_id : undefined;
        const refused = refusedBy(chatId, threadId);
        if (refused) return refused;
        const fileId = body[kind];
        if (typeof fileId !== "string" || fileId === "") return refusal(400, "Bad Request: wrong file identifier/HTTP URL specified");
        // A video note has no caption in the Bot API.
        if (kind === "video_note" && body.caption !== undefined) return refusal(400, "Bad Request: a video note has no caption");
        const messageId = nextMessageId++;
        const replyTo = (body.reply_parameters as { message_id?: number } | undefined)?.message_id;
        const caption = typeof body.caption === "string" ? body.caption : undefined;
        sentFiles.push({ chatId, kind, fileId, caption, replyTo, messageId, threadId });
        sent.push({ chatId, messageId, threadId, replyTo, file: { kind, fileId, caption }, at: Date.now() });
        return json({ ok: true, result: { message_id: messageId, chat: { id: Number(chatId), type: typeOf(chatId) } } });
      }
      if (method === "getChat") {
        const group = groups.get(String(body.chat_id));
        if (!group) return refusal(400, "Bad Request: chat not found");
        return json({ ok: true, result: { id: Number(body.chat_id), type: group.type, title: group.title, ...(group.isForum ? { is_forum: true } : {}) } });
      }
      if (method === "getChatMember") {
        const group = groups.get(String(body.chat_id));
        if (!group) return refusal(400, "Bad Request: chat not found");
        return json({ ok: true, result: { status: group.botStatus, user: { id: body.user_id, is_bot: true }, ...(group.botStatus === "administrator" ? { can_manage_topics: group.canManageTopics } : {}), ...(group.botStatus === "restricted" ? { can_send_messages: group.canSendMessages } : {}) } });
      }
      if (method === "createForumTopic") {
        const group = groups.get(String(body.chat_id));
        if (!group) return refusal(400, "Bad Request: chat not found");
        if (group.botStatus === "left" || group.botStatus === "kicked") return refusal(403, "Forbidden: bot was kicked from the supergroup chat");
        if (!group.isForum) return refusal(400, "Bad Request: the chat is not a forum");
        if (!(group.botStatus === "creator" || (group.botStatus === "administrator" && group.canManageTopics))) return refusal(400, "Bad Request: not enough rights to create a topic");
        const threadId = nextThreadId++;
        group.topics.set(threadId, { name: String(body.name), deleted: false });
        return json({ ok: true, result: { message_thread_id: threadId, name: body.name, icon_color: 7322096 } });
      }
      if (method === "getMe") return json({ ok: true, result: { id: 7000000001, is_bot: true, username: "safar_test_bot" } });
      if (method === "setWebhook") {
        stub.webhook = { url: String(body.url), secret: String(body.secret_token), allowedUpdates: (body.allowed_updates as string[] | undefined) ?? [] };
        return json({ ok: true, result: true });
      }
      if (method === "getWebhookInfo") return json({ ok: true, result: { url: stub.webhook?.url ?? "", pending_update_count: 0, allowed_updates: stub.webhook?.allowedUpdates } });
      if (method === "getFile") {
        const file = files.get(String(body.file_id));
        if (!file) return refusal(400, "Bad Request: invalid file_id");
        if (file.size > 20 * 1024 * 1024) return refusal(400, "Bad Request: file is too big");
        return json({ ok: true, result: { file_id: body.file_id, file_size: file.size, file_path: file.path } });
      }
      return refusal(404, "Not Found");
    },
  };
  return stub;
}

// ---------------------------------------------------------------------------------------------------------------
// Updates, as Telegram delivers them

/** The secret Telegram would send for the bot of the tests: derived from its token, as the server derives it. */
export const TEST_WEBHOOK_SECRET = webhookSecretOf(TEST_BOT_TOKEN);

let nextUpdateId = 880_000;
let nextIncomingMessageId = 9_000;
let nextIncomingFile = 0;

export type Incoming = {
  /** The Telegram account that writes, in its private chat with the bot. */
  from: number;
  replyTo?: number;
  mediaGroupId?: string;
  languageCode?: string;
  updateId?: number;
  messageId?: number;
  /** The chat, when it is not the private one (a group). */
  chat?: { id: number; type: string };
};

/** An update with a message of a person; `content` is what the message carries (a photo, a video, a text). */
export function update(incoming: Incoming, content: Record<string, unknown>) {
  return {
    update_id: incoming.updateId ?? nextUpdateId++,
    message: {
      message_id: incoming.messageId ?? nextIncomingMessageId++,
      from: { id: incoming.from, is_bot: false, first_name: "Test", language_code: incoming.languageCode ?? "ru" },
      chat: incoming.chat ?? { id: incoming.from, type: "private" },
      date: 1_795_000_000,
      ...(incoming.replyTo === undefined ? {} : { reply_to_message: { message_id: incoming.replyTo, chat: { id: incoming.from, type: "private" } } }),
      ...(incoming.mediaGroupId === undefined ? {} : { media_group_id: incoming.mediaGroupId }),
      ...content,
    },
  };
}

/** A photo as Telegram describes it: three sizes of one picture, each a file of its own. `name` makes the ids. */
export const photo = (name = `photo-${++nextIncomingFile}`) => ({
  photo: [
    { file_id: `${name}-s`, file_unique_id: `${name}-us`, width: 90, height: 67, file_size: 1_200 },
    { file_id: `${name}-m`, file_unique_id: `${name}-um`, width: 320, height: 240, file_size: 18_000 },
    { file_id: `${name}-l`, file_unique_id: `${name}-ul`, width: 1280, height: 960, file_size: 140_000 },
  ],
});
export const video = (name = `video-${++nextIncomingFile}`, size = 3_500_000) => ({ video: { file_id: name, file_unique_id: `${name}-u`, width: 1280, height: 720, duration: 12, file_size: size, mime_type: "video/mp4" } });
export const videoNote = (name = `note-${++nextIncomingFile}`) => ({ video_note: { file_id: name, file_unique_id: `${name}-u`, length: 384, duration: 7, file_size: 640_000 } });

/** Delivers an update to the webhook as Telegram does: with the secret in its header, unless said otherwise. */
export function deliver(app: TestApp, body: unknown, secret: string | null = TEST_WEBHOOK_SECRET, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return fetch(`${app.baseUrl}/api/telegram/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "x-telegram-bot-api-secret-token": secret }), ...extraHeaders },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A real picture, as small as one gets: a 1x1 PNG and a 1x1 JPEG. */
export const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
export const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=",
  "base64",
);
