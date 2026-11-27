import type { Lang, TextKey } from "./i18n";

/** The calls of the server's API, as the contract of the first ticket gives them. Errors carry a machine code. */

export const ROLES = ["admin", "owner", "driver", "office"] as const;
export type Role = (typeof ROLES)[number];

export type Me = {
  user: { id: number; name: string; lang: Lang };
  company: { id: number; name: string; appName: string };
  role: Role;
};

export type Config = { botUsername: string | null; devLogin: boolean };

/** `telegramId` is a string: a Telegram id may be larger than a JavaScript number holds exactly. */
export type Member = { userId: number; telegramId: string; name: string; role: Role; isActive: boolean };

export type InviteStatus = "pending" | "used" | "revoked" | "expired";

/**
 * An invite: a personal one-time link that lets a person into the company under this name and role. The links (the
 * one that opens the app inside Telegram, the one for a browser) are there only while it is pending, and either is
 * null when the server does not know the bot or its own address.
 */
export type Invite = {
  id: number;
  name: string;
  role: Role;
  status: InviteStatus;
  createdAt: string;
  expiresAt: string;
  telegramLink: string | null;
  webLink: string | null;
};

/** What the Telegram Login Widget hands to the page; sent to the server as it is, the server checks `hash`. */
export type TelegramWidgetUser = {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  auth_date: number;
  hash: string;
};

/** The server said no (`code` is its machine code), or could not be reached (`code` "network", `status` 0). */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

const STATUS_CODES: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found" };

/** The machine code of a failed answer: the one in its body, or (a proxy's page, an empty body) one by its status. */
export function errorCodeOf(status: number, body: unknown): string {
  if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" && body.error !== "") return body.error;
  return STATUS_CODES[status] ?? "unknown";
}

const ERROR_TEXT = {
  bad_signature: "error.bad_signature",
  expired: "error.expired",
  no_access: "error.no_access",
  unauthorized: "error.unauthorized",
  forbidden: "error.forbidden",
  bad_request: "error.bad_request",
  not_found: "error.not_found",
  already_member: "error.already_member",
  last_admin: "error.last_admin",
  invite_invalid: "error.invite_invalid",
  invite_expired: "error.invite_expired",
  invite_revoked: "error.invite_revoked",
  invite_used: "error.invite_used",
  network: "error.network",
} as const satisfies Record<string, TextKey>;

/** The key of the dictionary for a machine code (or for whatever was thrown); a code the app does not know is "unknown". */
export function errorTextKey(error: unknown): TextKey {
  const code = error instanceof ApiError ? error.code : typeof error === "string" ? error : "";
  return Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code as keyof typeof ERROR_TEXT] : "error.unknown";
}

const INVITE_ERRORS = ["invite_invalid", "invite_expired", "invite_revoked", "invite_used"] as const;

/**
 * For a sign-in that failed: the text of what is wrong with the invite link the person came by, or null when the
 * failure is about something else. Such a person is not at fault and nothing is broken: they need a new link.
 */
export function inviteErrorKey(error: unknown): TextKey | null {
  const code = INVITE_ERRORS.find((item) => isApiError(error, item));
  return code === undefined ? null : ERROR_TEXT[code];
}

export const isApiError = (error: unknown, code: string): boolean => error instanceof ApiError && error.code === code;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("network", 0);
  }
  if (response.status === 204) return undefined as T;
  const parsed: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(errorCodeOf(response.status, parsed), response.status);
  if (parsed === null) throw new ApiError("unknown", response.status);
  return parsed as T;
}

export const fetchConfig = () => request<Config>("GET", "/api/config");
export const fetchMe = () => request<Me>("GET", "/api/me");
export const saveLang = (lang: Lang) => request<Me>("PATCH", "/api/me", { lang });

/** The body of a sign-in, with the code of the invite link the person came by, when there is one. */
export function withInvite<Body extends object>(body: Body, invite: string | null): Body & { invite?: string } {
  return invite === null ? body : { ...body, invite };
}

export const signInWithTelegram = (initData: string, invite: string | null = null) =>
  request<Me>("POST", "/api/auth/telegram", withInvite({ initData }, invite));
export const signInWithWidget = (user: TelegramWidgetUser, invite: string | null = null) =>
  request<Me>("POST", "/api/auth/telegram-widget", withInvite(user, invite));
export const signInDev = (telegramId: number, invite: string | null = null) =>
  request<Me>("POST", "/api/auth/dev", withInvite({ telegramId }, invite));
export const signOut = () => request<void>("POST", "/api/auth/logout");

export const fetchMembers = () => request<{ members: Member[] }>("GET", "/api/members").then((answer) => answer.members);
export const addMember = (input: { telegramId: string; name: string; role: Role }) =>
  request<{ member: Member }>("POST", "/api/members", input).then((answer) => answer.member);
export const changeMember = (userId: number, change: { name?: string; role?: Role; isActive?: boolean }) =>
  request<{ member: Member }>("PATCH", `/api/members/${userId}`, change).then((answer) => answer.member);

export const fetchInvites = () => request<{ invites: Invite[] }>("GET", "/api/invites").then((answer) => answer.invites);
export const createInvite = (input: { name: string; role: Role }) =>
  request<{ invite: Invite }>("POST", "/api/invites", input).then((answer) => answer.invite);
export const revokeInvite = (id: number) => request<{ invite: Invite }>("POST", `/api/invites/${id}/revoke`).then((answer) => answer.invite);
