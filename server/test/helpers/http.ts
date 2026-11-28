import type { TestApp } from "./test-app.js";

export const SESSION_COOKIE = "safar_session";

function send(method: string, app: TestApp, path: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) {
  return fetch(`${app.baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
    body: JSON.stringify(body),
  });
}

export function postJson(app: TestApp, path: string, body: unknown, cookie?: string, headers?: Record<string, string>) {
  return send("POST", app, path, body, cookie, headers);
}

export function patchJson(app: TestApp, path: string, body: unknown, cookie?: string, headers?: Record<string, string>) {
  return send("PATCH", app, path, body, cookie, headers);
}

export function putJson(app: TestApp, path: string, body: unknown, cookie?: string, headers?: Record<string, string>) {
  return send("PUT", app, path, body, cookie, headers);
}

export function get(app: TestApp, path: string, cookie?: string) {
  return fetch(`${app.baseUrl}${path}`, { headers: cookie ? { cookie } : {} });
}

/** The raw Set-Cookie header for the session cookie, if the response has one. */
export function sessionSetCookie(response: Response): string | undefined {
  return response.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
}

/** What a browser would send back: `name=value` without the attributes. */
export function cookieToSend(setCookie: string): string {
  return setCookie.split(";")[0] ?? "";
}

/** Signs in through the development route and returns the cookie to send. */
export async function signInAs(app: TestApp, telegramId: string | number): Promise<string> {
  const response = await postJson(app, "/api/auth/dev", { telegramId });
  const setCookie = sessionSetCookie(response);
  if (response.status !== 200 || !setCookie) {
    throw new Error(`Sign-in for Telegram account ${telegramId} failed with status ${response.status}`);
  }
  return cookieToSend(setCookie);
}
