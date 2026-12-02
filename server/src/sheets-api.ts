import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * The Google Sheets API, as much of it as the mirror uses (sheet-mirror.ts): a service account of Google Cloud writes
 * rows into a spreadsheet its owner shared with it. No library: the access token is asked for with a JWT signed by
 * the key of the account (RS256, node:crypto) and kept until it is about to run out; every call is one HTTPS request
 * through the `fetch` it is given, with a timeout.
 *
 *   readServiceAccountFile(path) -> ServiceAccount     the JSON key file Google gives to download (GOOGLE_SERVICE_ACCOUNT_FILE)
 *   sheetsClient({ account, fetch?, apiBase?, tokenUrl?, now? }) -> SheetsClient
 *
 * A failure is a `SheetsError` with a machine `code`:
 *   unreachable   no connection, no answer in time, 5xx, or a success that is not JSON (try again later)
 *   rate_limited  429 (try again later)
 *   unauthorized  401, or the token was refused: the key of the account is revoked or is not a key
 *   forbidden     403: the spreadsheet is not shared with the account as an editor (or the Sheets API is off)
 *   not_found     404: no such spreadsheet (a wrong id)
 *   refused       anything else Google answered that is not a success
 * Neither the key nor a token is ever part of an error or of a log line.
 */

export const DEFAULT_SHEETS_API_BASE = "https://sheets.googleapis.com";
export const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

export type SheetsErrorCode = "unreachable" | "rate_limited" | "unauthorized" | "forbidden" | "not_found" | "refused";

export class SheetsError extends Error {
  constructor(
    readonly code: SheetsErrorCode,
    message: string,
    /** The HTTP status, when there was an answer. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "SheetsError";
  }
}

/** A service account: its address (the spreadsheet is shared with it as an editor), its private key, and where it gets tokens. */
export type ServiceAccount = { clientEmail: string; privateKey: string; tokenUrl: string };

/** The service account out of the text of its key file. Throws, in words a person can act on, when the text is not one. */
export function parseServiceAccount(text: string): ServiceAccount {
  let key: { client_email?: unknown; private_key?: unknown; token_uri?: unknown };
  try {
    key = JSON.parse(text) as typeof key;
  } catch {
    throw new Error("The key file of the Google service account is not JSON: download it again (Keys, Add key, JSON)");
  }
  if (typeof key !== "object" || key === null || typeof key.client_email !== "string" || typeof key.private_key !== "string" || key.client_email === "" || key.private_key === "") {
    throw new Error("The key file of the Google service account has no client_email or private_key: is it the key of a service account?");
  }
  return { clientEmail: key.client_email, privateKey: key.private_key, tokenUrl: typeof key.token_uri === "string" && key.token_uri !== "" ? key.token_uri : DEFAULT_TOKEN_URL };
}

/** Reads the key file of GOOGLE_SERVICE_ACCOUNT_FILE. The path is named in the error, the content never. */
export function readServiceAccountFile(path: string): ServiceAccount {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`GOOGLE_SERVICE_ACCOUNT_FILE names a file that cannot be read: ${path}`);
  }
  return parseServiceAccount(text);
}

export type SheetsOptions = {
  account: ServiceAccount;
  fetch?: typeof fetch;
  /** https://sheets.googleapis.com unless a test or a local stand-in is named (GOOGLE_SHEETS_API_BASE). */
  apiBase?: string;
  /** Where the tokens are asked for instead of what the key file says (GOOGLE_TOKEN_URL): a test, a local stand-in. */
  tokenUrl?: string;
  /** The clock the life of a token is counted by. */
  now?: () => Date;
  timeoutMs?: number;
};

export type SheetsClient = {
  readonly clientEmail: string;
  /** The titles of the tabs of a spreadsheet. */
  tabs(spreadsheetId: string): Promise<string[]>;
  addTab(spreadsheetId: string, title: string): Promise<void>;
  /** The values of a range of a tab ("A1:N1", "N:N"), row by row; empty rows at the end are left out by Google. */
  read(spreadsheetId: string, tab: string, cells: string): Promise<unknown[][]>;
  /** Writes the rows from the first cell of `cells` on, as they are (no formulas, no guessing of dates). */
  write(spreadsheetId: string, tab: string, cells: string, rows: unknown[][]): Promise<void>;
  /** Adds a row under the last one of the tab; answers its number. */
  append(spreadsheetId: string, tab: string, row: unknown[]): Promise<number>;
};

const base64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

export function sheetsClient(options: SheetsOptions): SheetsClient {
  const { account } = options;
  const apiBase = (options.apiBase ?? DEFAULT_SHEETS_API_BASE).replace(/\/+$/, "");
  const tokenUrl = options.tokenUrl ?? account.tokenUrl;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? 20_000;
  // Looked up at each call, not once: whoever replaces the global `fetch` later is still heard.
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  let token: { value: string; until: number } | undefined;

  /** One request. What went wrong is said in words of its own: the error of a failed request may hold a header. */
  const call = async (what: string, url: string, init: RequestInit, forToken = false): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const reason = (error as { name?: string }).name === "TimeoutError" ? "no answer in time" : "no connection";
      throw new SheetsError("unreachable", `Google cannot be reached (${reason})`);
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      // The answer broke off half way: nothing says whether the request was taken.
      throw new SheetsError("unreachable", "Google cannot be reached (the answer broke off)", response.status);
    }
    if (response.ok) {
      try {
        return text === "" ? {} : (JSON.parse(text) as unknown);
      } catch {
        // The page of a gateway, not Google's API: the trouble is the network's, not the request's.
        throw new SheetsError("unreachable", `Google answered ${what} with something that is not JSON`, response.status);
      }
    }
    // Google says what is wrong in error.message (or error_description of the token endpoint); never more than that.
    let said = `HTTP ${response.status}`;
    try {
      const body = JSON.parse(text) as { error?: { message?: unknown } | string; error_description?: unknown };
      const worded = typeof body.error_description === "string" ? body.error_description : typeof body.error === "object" && body.error !== null ? body.error.message : body.error;
      if (typeof worded === "string" && worded !== "") said = worded.slice(0, 200);
    } catch {
      // not JSON: the status will do
    }
    const message = `Google refused ${what} (${response.status}): ${said}`;
    const status = response.status;
    if (status === 429) throw new SheetsError("rate_limited", message, status);
    if (status >= 500) throw new SheetsError("unreachable", message, status);
    // The token endpoint answers 400 "invalid_grant" for a key that is revoked or is no key of this account.
    if (status === 401 || (forToken && (status === 400 || status === 403))) throw new SheetsError("unauthorized", message, status);
    if (status === 403) throw new SheetsError("forbidden", message, status);
    if (status === 404) throw new SheetsError("not_found", message, status);
    throw new SheetsError("refused", message, status);
  };

  const accessToken = async (): Promise<string> => {
    const at = now().getTime();
    if (token && at < token.until) return token.value;
    const seconds = Math.floor(at / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iss: account.clientEmail, scope: SCOPE, aud: tokenUrl, iat: seconds, exp: seconds + 3600 }))}`;
    let signature: Buffer;
    try {
      signature = createSign("RSA-SHA256").update(unsigned).sign(account.privateKey);
    } catch {
      // What is in the file is no private key: nothing Google could be asked with.
      throw new SheetsError("unauthorized", "The private key of the Google service account cannot sign: the key file is damaged");
    }
    const answer = (await call(
      "the request for a token",
      tokenUrl,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${base64url(signature)}` }).toString() },
      true,
    )) as { access_token?: unknown; expires_in?: unknown };
    if (typeof answer.access_token !== "string" || answer.access_token === "") throw new SheetsError("unauthorized", "Google gave no access token");
    const life = typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600;
    // Asked for anew two minutes before it runs out.
    token = { value: answer.access_token, until: at + Math.max(60, life - 120) * 1000 };
    return token.value;
  };

  /** A call of the Sheets API with the token; a token Google no longer takes is asked for anew, once. */
  const authorized = async (what: string, path: string, init: RequestInit = {}): Promise<unknown> => {
    const send = async () => call(what, `${apiBase}${path}`, { ...init, headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" } });
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof SheetsError) || error.code !== "unauthorized" || token === undefined) throw error;
      token = undefined;
      return send();
    }
  };

  const sheet = (spreadsheetId: string, rest: string) => `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}${rest}`;
  /** A range of a tab, like 'Safar'!A1:N1; the name of the tab is quoted, as it may have spaces or not be Latin. */
  const range = (tab: string, cells: string) => encodeURIComponent(`'${tab.replace(/'/g, "''")}'!${cells}`);

  return {
    clientEmail: account.clientEmail,

    async tabs(spreadsheetId) {
      const found = (await authorized("the reading of the spreadsheet", sheet(spreadsheetId, "?fields=sheets.properties.title"))) as { sheets?: Array<{ properties?: { title?: unknown } }> };
      return (found.sheets ?? []).map((item) => item.properties?.title).filter((title): title is string => typeof title === "string");
    },

    async addTab(spreadsheetId, title) {
      await authorized("the making of a tab", sheet(spreadsheetId, ":batchUpdate"), { method: "POST", body: JSON.stringify({ requests: [{ addSheet: { properties: { title } } }] }) });
    },

    async read(spreadsheetId, tab, cells) {
      const answer = (await authorized("the reading of a range", sheet(spreadsheetId, `/values/${range(tab, cells)}`))) as { values?: unknown[][] };
      return Array.isArray(answer.values) ? answer.values : [];
    },

    async write(spreadsheetId, tab, cells, rows) {
      await authorized("the writing of a range", sheet(spreadsheetId, `/values/${range(tab, cells)}?valueInputOption=RAW`), { method: "PUT", body: JSON.stringify({ values: rows }) });
    },

    async append(spreadsheetId, tab, row) {
      const answer = (await authorized("the adding of a row", sheet(spreadsheetId, `/values/${range(tab, "A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`), { method: "POST", body: JSON.stringify({ values: [row] }) })) as {
        updates?: { updatedRange?: unknown };
      };
      const where = typeof answer.updates?.updatedRange === "string" ? answer.updates.updatedRange : "";
      const number = /![A-Z]+(\d+)/.exec(where)?.[1];
      if (!number) throw new SheetsError("refused", "Google did not say where the row went");
      return Number(number);
    },
  };
}
