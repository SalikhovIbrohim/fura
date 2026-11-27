/** The path part of a request URL, without the query string. */
export function pathnameOf(url: string): string {
  return new URL(url, "http://localhost").pathname;
}

export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/**
 * A request URL as it may be logged: the code of an invite link is a secret, and it travels in the query of the page's
 * address ("?invite=..." in a browser, "?tgWebAppStartParam=..." when Telegram opens the Mini App by a link).
 */
export function withoutInviteCode(url: string): string {
  return url.replace(/([?&](?:invite|tgWebAppStartParam|startapp)=)[^&#]*/gi, "$1[redacted]");
}
