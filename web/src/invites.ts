import type { Invite } from "./api";

/**
 * The link to hand over: the one that opens the app inside Telegram when the server knows its bot, otherwise the one
 * for a browser. Null when the invite has no link (it is not pending any more, or the server knows neither address).
 */
export function inviteLinkOf(invite: Pick<Invite, "telegramLink" | "webLink">): string | null {
  return invite.telegramLink ?? invite.webLink;
}

/** Telegram's own "share" page for a link: the person picks a chat, and the link goes there with the words under it. */
export function shareUrl(link: string, text: string): string {
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}

/** A day as both languages write it: 05.12.2026, by the clock of the device. Empty when the moment cannot be read. */
export function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}.${date.getFullYear()}`;
}
