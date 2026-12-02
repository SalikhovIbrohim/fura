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

export type SentMessage = { chatId: string; text: string; replyTo: number | undefined; messageId: number; button: { text: string; url: string } | undefined };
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
  /** What setWebhook was last told. */
  webhook: { url: string; secret: string; allowedUpdates: string[] } | null;
  /** From now on a chat answers 403: the person has not started the bot. `false` takes it back. */
  notStarted(chatId: string | number, blocked?: boolean): void;
  /** Refuse the next `times` requests with this status, as the Bot API words a refusal. */
  failNext(status: number, times?: number, description?: string): void;
  /** From now on Telegram cannot be reached (`false`: it can again). */
  down(isDown?: boolean): void;
  /** A file the bot can download: what getFile and the download answer for a `file_id`. */
  putFile(fileId: string, file: { bytes: Uint8Array; path?: string; size?: number }): void;
  /** Forgets what was sent and asked (not the files, the chats or the webhook). */
  reset(): void;
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, description: string): Response => json({ ok: false, error_code: status, description }, status);

export function botStub(): BotStub {
  const calls: BotCall[] = [];
  const messages: SentMessage[] = [];
  const photos: SentPhoto[] = [];
  const closed = new Set<string>();
  const files = new Map<string, { bytes: Uint8Array; path: string; size: number }>();
  let failures: Array<{ status: number; description: string }> = [];
  let unreachable = false;
  let nextMessageId = 500;
  let nextFile = 0;

  const stub: BotStub = {
    calls,
    messages,
    photos,
    webhook: null,
    handles: (url) => url.startsWith(`${TELEGRAM_API}/`),
    notStarted(chatId, blocked = true) {
      if (blocked) closed.add(String(chatId));
      else closed.delete(String(chatId));
    },
    failNext(status, times = 1, description = `fake refusal ${status}`) {
      failures = [...failures, ...Array.from({ length: times }, () => ({ status, description }))];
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
      failures = [];
    },
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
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
      if (failure) return refusal(failure.status, failure.description);

      if (method === "sendPhoto") {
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
        if (closed.has(chatId)) return refusal(403, "Forbidden: bot can't initiate conversation with a user");
        const messageId = nextMessageId++;
        const keyboard = (body.reply_markup as { inline_keyboard?: Array<Array<{ text: string; url: string }>> } | undefined)?.inline_keyboard;
        messages.push({ chatId, text: String(body.text), replyTo: (body.reply_parameters as { message_id?: number } | undefined)?.message_id, messageId, button: keyboard?.[0]?.[0] });
        return json({ ok: true, result: { message_id: messageId, chat: { id: Number(chatId), type: "private" }, text: body.text } });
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
