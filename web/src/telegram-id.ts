/** The largest id the server keeps: 2^63 - 1, the end of a 64-bit number in its database. */
const MAX_TELEGRAM_ID = 9223372036854775807n;

/**
 * A Telegram id as the person typed it: digits only, kept as text because it may be larger than a JavaScript number
 * holds exactly. Spaces around and inside are dropped (an id copied from a chat). Null when it is not an id. The rule
 * is the server's (`parseTelegramId` in server/src/telegram-auth.ts): at most 19 digits, and not above 2^63 - 1.
 */
export function parseTelegramId(text: string): string | null {
  const digits = text.replace(/\s+/g, "");
  if (!/^[1-9][0-9]{0,18}$/.test(digits)) return null;
  return BigInt(digits) > MAX_TELEGRAM_ID ? null : digits;
}

/**
 * Who opened the Mini App, read from Telegram's launch data (a query string whose field `user` is JSON): the id (as
 * text, see above) and the language of the person's Telegram. The server checks the signature; this is only for showing
 * the id on the "no access" screen and for the language of the first screen.
 */
export function launchUser(initData: string): { id: string | null; languageCode: string | null } {
  let user: string | null = null;
  try {
    user = new URLSearchParams(initData).get("user");
  } catch {
    // not a query string: nobody
  }
  if (!user) return { id: null, languageCode: null };
  // Not JSON.parse: it would round an id above 2^53.
  const id = /"id"\s*:\s*(\d+)/.exec(user)?.[1] ?? null;
  const languageCode = /"language_code"\s*:\s*"([A-Za-z_-]+)"/.exec(user)?.[1] ?? null;
  return { id, languageCode };
}
