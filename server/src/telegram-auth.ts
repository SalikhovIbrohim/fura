import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** How old Telegram's signed data may be. A copy that was taken is useless after this. */
export const MAX_AGE_SECONDS = 24 * 60 * 60;
/** A clock that is a little ahead of ours is no reason to refuse. */
export const MAX_FUTURE_SECONDS = 5 * 60;

export type TelegramCheck =
  | { ok: true; telegramId: string }
  | { ok: false; reason: "bad_signature" | "expired" };

/**
 * A Telegram account id as text, or null when the value is not one. Ids are 64-bit in the database, so they travel
 * as decimal strings; a JavaScript number is accepted only while it is exact (a safe integer).
 */
export function parseTelegramId(value: unknown): string | null {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    return null;
  }
  if (!/^[1-9][0-9]{0,18}$/.test(text)) return null;
  // bigint in PostgreSQL ends at 2^63 - 1.
  if (BigInt(text) > 9223372036854775807n) return null;
  return text;
}

function signatureMatches(expected: Buffer, hash: unknown): boolean {
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/i.test(hash)) return false;
  const given = Buffer.from(hash, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function checkAge(authDate: unknown, nowMs: number): boolean {
  const seconds = typeof authDate === "number" ? authDate : typeof authDate === "string" && /^[0-9]{1,12}$/.test(authDate) ? Number(authDate) : NaN;
  if (!Number.isFinite(seconds)) return false;
  const age = nowMs / 1000 - seconds;
  return age <= MAX_AGE_SECONDS && age >= -MAX_FUTURE_SECONDS;
}

/**
 * A JSON.parse reviver that keeps an integer too large for a JavaScript number as its digits, exactly as written,
 * instead of the nearest number a double can hold.
 */
const exactIntegers = ((_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === "number" && !Number.isSafeInteger(value) && context?.source !== undefined && /^-?[0-9]+$/.test(context.source)
    ? context.source
    : value) as (key: string, value: unknown) => unknown;

function sortedLines(fields: Array<[string, string]>): string {
  return fields
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
}

/**
 * Checks what Telegram hands to a Mini App when it opens (`initData`): that it was signed with the key of this bot,
 * and that it is recent. The rule is Telegram's own: the fields except `hash`, sorted by name and written
 * `name=value` one per line, are signed with HMAC-SHA256 under a key that is itself the HMAC of the bot's token
 * under the word "WebAppData". Nothing in it is believed before the signature agrees.
 */
export function checkInitData(initData: string, botToken: string, nowMs: number): TelegramCheck {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  params.delete("hash");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(sortedLines([...params.entries()])).digest();
  if (!signatureMatches(expected, hash)) return { ok: false, reason: "bad_signature" };

  if (!checkAge(params.get("auth_date"), nowMs)) return { ok: false, reason: "expired" };

  // Signed, but not the launch data of a person (a channel, say): nobody to sign in.
  let user: unknown;
  try {
    user = JSON.parse(params.get("user") ?? "null", exactIntegers);
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
  const telegramId = parseTelegramId((user as { id?: unknown } | null)?.id);
  if (telegramId === null) return { ok: false, reason: "bad_signature" };
  return { ok: true, telegramId };
}

/**
 * Checks what the Telegram Login Widget hands to a web page. Same idea, another key: the fields except `hash`,
 * sorted and written `name=value` one per line, are signed with HMAC-SHA256 under the SHA-256 of the bot's token.
 */
export function checkWidgetData(data: Record<string, unknown>, botToken: string, nowMs: number): TelegramCheck {
  const fields: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(data)) {
    if (name === "hash") continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return { ok: false, reason: "bad_signature" };
    }
    fields.push([name, String(value)]);
  }
  const secret = createHash("sha256").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(sortedLines(fields)).digest();
  if (!signatureMatches(expected, data.hash)) return { ok: false, reason: "bad_signature" };

  if (!checkAge(data.auth_date, nowMs)) return { ok: false, reason: "expired" };

  const telegramId = parseTelegramId(data.id);
  if (telegramId === null) return { ok: false, reason: "bad_signature" };
  return { ok: true, telegramId };
}
