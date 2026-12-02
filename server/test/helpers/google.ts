import { createVerify, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { ServiceAccount } from "../../src/sheets-api.js";

/**
 * Google, for tests: a `fetch` that never leaves the process. It hands out tokens to a service account whose key it
 * made (and checks the signature of the JWT it is asked with), and keeps spreadsheets in memory, so the mirror in the
 * Google sheet is seen at work without Google. A test may reorder a sheet as an owner would (sort it, insert rows),
 * take the sharing away, revoke the key, or make Google refuse. No test reaches the real Google.
 */

export const SHEETS_API = "https://sheets.googleapis.com";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const TEST_SERVICE_EMAIL = "safar-mirror@safar-test.iam.gserviceaccount.com";

/**
 * A request the stub got. Of a write or an append: `input` is the valueInputOption of the address, and `values` the
 * cells of the body as the JSON carried them (a number is a number, a text a text), before the sheet keeps them as text.
 */
export type GoogleCall = { method: string; what: "token" | "tabs" | "addTab" | "read" | "write" | "append"; range?: string; input?: string | null; values?: unknown[][] };

export type GoogleStub = {
  fetch: typeof fetch;
  /** Whether an address is Google's: the stub answers those and nothing else. */
  handles(url: string): boolean;
  /** The service account the stub knows: what the key file of an installation would hold. */
  readonly account: ServiceAccount;
  /** Every request, taken or refused, in order. */
  readonly calls: GoogleCall[];
  /** A spreadsheet shared with the service account as an editor; with one empty tab of the owner's own. Answers its id. */
  newSheet(id?: string): string;
  /** The cells of a tab, row by row (row 1 first); undefined when there is no such spreadsheet or tab. The array is the sheet itself: a test may reorder it. */
  rows(id: string, tab?: string): string[][] | undefined;
  /** The names of the tabs of a spreadsheet. */
  tabs(id: string): string[];
  /** From now on the spreadsheet is not shared with the account (403); `false` shares it again. */
  unshare(id: string, unshared?: boolean): void;
  /** From now on the key of the account is revoked: no token is given and the ones given are not taken (`false`: it works again). */
  revoke(revoked?: boolean): void;
  /** Refuse the next `times` requests of the Sheets API (not of the token) with this status. */
  failNext(status: number, times?: number): void;
  /** From now on Google cannot be reached (`false`: it can again). */
  down(isDown?: boolean): void;
  /** Every request takes this long from now on (0: no wait). */
  delay(ms: number): void;
  /** How many tokens were handed out. */
  readonly tokens: number;
  /** Forgets the calls (not the sheets). */
  reset(): void;
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, message: string, state = "FAILED_PRECONDITION"): Response => json({ error: { code: status, message, status: state } }, status);

let keys: { privateKey: string; publicKey: KeyObject } | undefined;
/** One key pair for the whole run: making one takes a moment. */
function keyPair() {
  if (!keys) {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    keys = { privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKey: pair.publicKey };
  }
  return keys;
}

let sheetCount = 0;

/** "A", "N", "AA" as a number from 0. */
const columnIndex = (letters: string): number => [...letters].reduce((sum, letter) => sum * 26 + (letter.charCodeAt(0) - 64), 0) - 1;

/** "'Safar'!A5:N5" as the tab and the corners of the range; an end that is not said is open. */
function parseRange(text: string): { tab: string; fromColumn: number; fromRow: number; toColumn: number; toRow: number | undefined } | null {
  const match = /^(?:'((?:[^']|'')+)'|([^!]+))!([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/.exec(text);
  if (!match) return null;
  const [, quoted, plain, fromLetters, fromDigits, toLetters, toDigits] = match;
  const fromColumn = columnIndex(fromLetters!);
  const fromRow = fromDigits ? Number(fromDigits) : 1;
  return {
    tab: (quoted ?? plain ?? "").replace(/''/g, "'"),
    fromColumn,
    fromRow,
    toColumn: toLetters === undefined ? fromColumn : columnIndex(toLetters),
    // One cell ("N5") ends where it starts; a whole column ("N:N") or an open range ends with the sheet.
    toRow: toLetters === undefined ? fromRow : toDigits ? Number(toDigits) : undefined,
  };
}

/**
 * `audience`: the address the service account asks its tokens at, which its JWT names as `aud`. Google's own unless a
 * stand-in of the token service is put behind another address (the smoke test runs the stub as a local server).
 */
export function googleStub(options: { audience?: string } = {}): GoogleStub {
  const audience = options.audience ?? TOKEN_URL;
  const { privateKey, publicKey } = keyPair();
  const calls: GoogleCall[] = [];
  const sheets = new Map<string, { tabs: Map<string, string[][]>; shared: boolean }>();
  const issued = new Set<string>();
  let failures: number[] = [];
  let unreachable = false;
  let revoked = false;
  let wait = 0;

  const stub: GoogleStub = {
    account: { clientEmail: TEST_SERVICE_EMAIL, privateKey, tokenUrl: TOKEN_URL },
    calls,
    handles: (url) => url.startsWith(`${SHEETS_API}/`) || url === TOKEN_URL,
    newSheet(id = `1SafarTestSheet_${String(++sheetCount).padStart(4, "0")}_abcdefghij`) {
      sheets.set(id, { tabs: new Map([["Лист1", []]]), shared: true });
      return id;
    },
    rows: (id, tab = "Safar") => sheets.get(id)?.tabs.get(tab),
    tabs: (id) => [...(sheets.get(id)?.tabs.keys() ?? [])],
    unshare(id, unshared = true) {
      const sheet = sheets.get(id);
      if (sheet) sheet.shared = !unshared;
    },
    revoke(isRevoked = true) {
      revoked = isRevoked;
      if (isRevoked) issued.clear();
    },
    failNext(status, times = 1) {
      failures = [...failures, ...Array.from({ length: times }, () => status)];
    },
    down(isDown = true) {
      unreachable = isDown;
    },
    delay(ms) {
      wait = ms;
    },
    get tokens() {
      return issued.size;
    },
    reset() {
      calls.length = 0;
      failures = [];
    },

    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (unreachable) throw new TypeError("fetch failed");

      if (url === TOKEN_URL) {
        calls.push({ method, what: "token" });
        const assertion = new URLSearchParams(String(init?.body ?? "")).get("assertion") ?? "";
        const [header, claims, signature] = assertion.split(".");
        const valid = header !== undefined && claims !== undefined && createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature ?? "", "base64url"));
        const claim = JSON.parse(Buffer.from(claims ?? "", "base64url").toString() || "{}") as { iss?: string; scope?: string; aud?: string };
        if (revoked || !valid || claim.iss !== TEST_SERVICE_EMAIL || !claim.scope?.includes("spreadsheets") || claim.aud !== audience) return json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400);
        const token = `ya29.test-token-${issued.size + 1}-${Math.random().toString(36).slice(2)}`;
        issued.add(token);
        return json({ access_token: token, expires_in: 3600, token_type: "Bearer" });
      }

      const address = new URL(url);
      const match = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(address.pathname);
      if (!match) throw new Error("A test asked the Google stub for something that is no call of the Sheets API");
      const id = decodeURIComponent(match[1]!);
      const rest = match[2]!;
      const values = /^\/values\/([^:]+?)(:append)?$/.exec(rest);
      const what: GoogleCall["what"] = rest === ":batchUpdate" ? "addTab" : values ? (values[2] ? "append" : method === "PUT" ? "write" : "read") : "tabs";
      const rangeText = values ? decodeURIComponent(values[1]!) : undefined;
      const inputOption = what === "write" || what === "append" ? address.searchParams.get("valueInputOption") : undefined;
      const sentValues = what === "write" || what === "append" ? ((JSON.parse(String(init?.body ?? "{}")) as { values?: unknown[][] }).values ?? []) : undefined;
      calls.push({ method, what, range: rangeText, ...(inputOption === undefined ? {} : { input: inputOption }), ...(sentValues === undefined ? {} : { values: sentValues }) });

      const bearer = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      if (!issued.has(bearer)) return refusal(401, "Request had invalid authentication credentials.", "UNAUTHENTICATED");
      const failure = failures.shift();
      if (failure !== undefined) return refusal(failure, `fake refusal ${failure}`, failure === 429 ? "RESOURCE_EXHAUSTED" : "UNAVAILABLE");
      const sheet = sheets.get(id);
      if (!sheet) return refusal(404, "Requested entity was not found.", "NOT_FOUND");
      if (!sheet.shared) return refusal(403, "The caller does not have permission", "PERMISSION_DENIED");

      if (what === "tabs") return json({ sheets: [...sheet.tabs.keys()].map((title) => ({ properties: { title } })) });
      if (what === "addTab") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { requests?: Array<{ addSheet?: { properties?: { title?: string } } }> };
        for (const request of body.requests ?? []) {
          const title = request.addSheet?.properties?.title;
          if (!title) continue;
          if (sheet.tabs.has(title)) return refusal(400, `Invalid requests[0].addSheet: A sheet with the name "${title}" already exists.`, "INVALID_ARGUMENT");
          sheet.tabs.set(title, []);
        }
        return json({ replies: [{}] });
      }

      const range = parseRange(rangeText!);
      const grid = range ? sheet.tabs.get(range.tab) : undefined;
      if (!range || !grid) return refusal(400, `Unable to parse range: ${rangeText}`, "INVALID_ARGUMENT");
      // As Google: values are written only when the request says how they are to be read, and only RAW keeps a text
      // that looks like a formula a text. Anything else would let a name like "=IMPORTXML(...)" run in the sheet.
      if (inputOption === null) return refusal(400, "'valueInputOption' is required but not specified", "INVALID_ARGUMENT");
      const kept = (cell: unknown): string => (inputOption !== "RAW" && typeof cell === "string" && /^[=+@-]/.test(cell) ? "#EVALUATED!" : String(cell));

      if (what === "append") {
        const row = ((JSON.parse(String(init?.body ?? "{}")) as { values?: unknown[][] }).values ?? [])[0] ?? [];
        // Under the last row that holds anything, as Google finds the end of a table.
        let last = grid.length;
        while (last > 0 && (grid[last - 1] ?? []).every((cell) => cell === "")) last -= 1;
        grid.length = last;
        grid.push(row.map(kept));
        return json({ updates: { updatedRange: `'${range.tab}'!A${grid.length}:N${grid.length}`, updatedRows: 1 } });
      }
      if (what === "read") {
        const end = range.toRow ?? grid.length;
        const rows = grid.slice(range.fromRow - 1, end).map((cells) => {
          const picked = cells.slice(range.fromColumn, range.toColumn + 1);
          while (picked.length > 0 && picked.at(-1) === "") picked.pop();
          return picked;
        });
        // Google leaves the empty rows at the end out, and the whole `values` when nothing is there.
        while (rows.length > 0 && rows.at(-1)!.length === 0) rows.pop();
        return json(rows.length === 0 ? { range: rangeText } : { range: rangeText, values: rows });
      }
      const rows = (JSON.parse(String(init?.body ?? "{}")) as { values?: unknown[][] }).values ?? [];
      rows.forEach((cells, index) => {
        const at = range.fromRow - 1 + index;
        while (grid.length <= at) grid.push([]);
        const target = grid[at]!;
        cells.forEach((cell, offset) => {
          while (target.length <= range.fromColumn + offset) target.push("");
          target[range.fromColumn + offset] = kept(cell);
        });
      });
      return json({ updatedRange: rangeText, updatedRows: rows.length });
    },
  };
  return stub;
}
