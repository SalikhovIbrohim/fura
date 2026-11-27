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
  network: "error.network",
} as const satisfies Record<string, TextKey>;

/** The key of the dictionary for a machine code (or for whatever was thrown); a code the app does not know is "unknown". */
export function errorTextKey(error: unknown): TextKey {
  const code = error instanceof ApiError ? error.code : typeof error === "string" ? error : "";
  return Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code as keyof typeof ERROR_TEXT] : "error.unknown";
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

export const signInWithTelegram = (initData: string) => request<Me>("POST", "/api/auth/telegram", { initData });
export const signInWithWidget = (user: TelegramWidgetUser) => request<Me>("POST", "/api/auth/telegram-widget", user);
export const signInDev = (telegramId: number) => request<Me>("POST", "/api/auth/dev", { telegramId });
export const signOut = () => request<void>("POST", "/api/auth/logout");

export const fetchMembers = () => request<{ members: Member[] }>("GET", "/api/members").then((answer) => answer.members);
export const addMember = (input: { telegramId: string; name: string; role: Role }) =>
  request<{ member: Member }>("POST", "/api/members", input).then((answer) => answer.member);
export const changeMember = (userId: number, change: { name?: string; role?: Role; isActive?: boolean }) =>
  request<{ member: Member }>("PATCH", `/api/members/${userId}`, change).then((answer) => answer.member);
