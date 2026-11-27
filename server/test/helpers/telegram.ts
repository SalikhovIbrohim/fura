import { createHash, createHmac } from "node:crypto";

function dataCheckString(fields: Array<[string, string]>): string {
  return fields
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
}

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/**
 * The launch data Telegram hands to a Mini App, signed the way Telegram signs it: the query string a client reads
 * from `Telegram.WebApp.initData`.
 */
export function signInitData(
  botToken: string,
  input: { telegramId: number | string; authDate?: Date; firstName?: string; withoutUser?: boolean },
): string {
  const fields: Array<[string, string]> = [
    ["auth_date", String(seconds(input.authDate ?? new Date()))],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
  ];
  if (!input.withoutUser) {
    // The id is written as a bare number, as Telegram does, even when it is larger than a script can count to.
    fields.push(["user", `{"id":${input.telegramId},"first_name":${JSON.stringify(input.firstName ?? "Тест")},"language_code":"ru"}`]);
  }
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(dataCheckString([...fields])).digest("hex");
  return new URLSearchParams([...fields, ["hash", hash]]).toString();
}

export type WidgetData = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  auth_date: number;
  hash: string;
};

/** What the Telegram Login Widget hands to a web page, signed the way Telegram signs it. */
export function signWidgetData(
  botToken: string,
  input: { telegramId: number; authDate?: Date; firstName?: string; username?: string },
): WidgetData {
  const data: Omit<WidgetData, "hash"> = {
    id: input.telegramId,
    first_name: input.firstName ?? "Тест",
    ...(input.username ? { username: input.username } : {}),
    auth_date: seconds(input.authDate ?? new Date()),
  };
  const secret = createHash("sha256").update(botToken).digest();
  const hash = createHmac("sha256", secret)
    .update(dataCheckString(Object.entries(data).map(([name, value]) => [name, String(value)])))
    .digest("hex");
  return { ...data, hash };
}
