import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import type { Lang } from "./accounts.js";
import { readableDocuments } from "./history.js";
import { SHEET_ID_COLUMN, SHEET_LAST_COLUMN, SHEET_STATUS_COLUMN, documentRow, proofRow, sheetHeader, sheetStatusText, tripClosedRow } from "./mirror-texts.js";
import { MirrorError, type MirrorChannel, type OutboxRow } from "./outbox.js";
import { SheetsError, type SheetsClient } from "./sheets-api.js";
import { attachmentOf, closedTripOf, exponentsOf, pacer } from "./telegram-group.js";

/**
 * The mirror in the owner's Google sheet (ticket 15): every money event is a row of a spreadsheet, a second copy of
 * the records that lives outside the server and that the owner reads, sorts and filters as he likes. See
 * docs/spec.md, section 13, and docs/data-model.md, 5.1 and 5.6.
 *
 * CONFIGURED means two things at once: the installation has the key of a Google service account
 * (GOOGLE_SERVICE_ACCOUNT_FILE), and the company names a spreadsheet (`company_settings.google_sheet_id`) that its
 * owner shared with the address of that account as an editor. Without either, the rows of the queue are skipped.
 *
 * THE SHEET. The rows go to a tab called "Safar", made when the spreadsheet does not have one (the owner's own tabs
 * are never touched). Its first row is the header, written when the tab is empty, in the language of the company:
 *   date and time (in the time zone of the installation), who entered it, the operation, the truck, the trip, the
 *   driver, the client, the category, the amount, the currency, the rate, the amount in dollars, the status, the id
 *   of the record.
 * One row per event of the queue:
 *   created      a row for the document; its id is the id of the document, its status what the document is at that
 *                moment: "действует", or "отменена" / "исправлена" for a record that reaches the sheet after its end.
 *   hidden       no new row: the row of the document is found and its status cell says "отменена" (or "исправлена",
 *                when a correction replaced it; the corrected record is a new row of its own).
 *   trip_closed  a row for the closing, id "trip-<id>-closed".
 *   proof_added  a row for the file, id "proof-<id>-<id of the document>" (the file itself stays in Telegram).
 *
 * THE ID COLUMN IS THE KEY. The owner may sort the sheet, insert rows and delete them, so the number of a row means
 * little: a row is always found by the id of its record in the last column. The number kept in `external_ref` is
 * only a first guess (one cell is read; when it is not the id, the whole id column is searched).
 * A row is added once: on the second and every later try of a row of the queue, the id column is searched first, and
 * a record that is there already is not added again (the first try may have added it and died before saying so).
 *
 * FAILURES, as the worker reads them (outbox.ts): 401 and a refused token (the key is revoked), 403 (the sheet is
 * not shared with the account), 404 (no such spreadsheet), 429 and 5xx are the channel's: the lane waits and is tried
 * again, and the admin sees the code ("unauthorized", "forbidden", "not_found", "rate_limited", "unreachable").
 * Anything else Google refuses is the row's.
 *
 * PACING: the Sheets API allows 60 requests of one account a minute. A lane has a bucket of 10 events that refills
 * one every 2 seconds, so a backlog goes out at 30 events a minute at most.
 */

/** The tab of the spreadsheet the records go to. */
export const SHEET_TAB = "Safar";

export const SHEET_BUCKET_CAPACITY = 10;
export const SHEET_BUCKET_REFILL_MS = 2_000;

export type SheetMirrorOptions = {
  pool: pg.Pool;
  /** The Sheets API as the service account of the installation; null when it has no key: the channel is configured for nobody. */
  sheets: SheetsClient | null;
  timeZone: string;
  log: FastifyBaseLogger;
  pacing?: { capacity: number; refillMs: number };
};

export type SheetMirror = MirrorChannel & {
  /** The address of the service account the owner shares the sheet with; null when the installation has no key. */
  readonly clientEmail: string | null;
  /** Asks Google whether the sheet of a company can be read and written now; answers the code of what is wrong, or null. */
  check(companyId: string): Promise<string | null>;
};

/** A failure of Google as the worker of the queue reads it. */
function mirrorError(error: unknown): unknown {
  if (!(error instanceof SheetsError)) return error;
  return new MirrorError(error.code, error.code === "refused" ? "row" : "channel", error.message);
}

export function createSheetMirror(options: SheetMirrorOptions): SheetMirror {
  const { pool, sheets, timeZone } = options;
  const bucket = pacer(options.pacing?.capacity ?? SHEET_BUCKET_CAPACITY, options.pacing?.refillMs ?? SHEET_BUCKET_REFILL_MS);
  /** The spreadsheets whose tab and header were seen to be there by this process. */
  const prepared = new Set<string>();

  const settingsOf = async (companyId: string): Promise<{ sheetId: string | null; lang: Lang } | null> => {
    const found = await pool.query<{ google_sheet_id: string | null; lang: Lang }>("SELECT google_sheet_id, lang FROM company_settings WHERE company_id = $1", [companyId]);
    return found.rows[0] ? { sheetId: found.rows[0].google_sheet_id, lang: found.rows[0].lang } : null;
  };

  /** The tab is there and starts with the names of the columns. */
  const prepare = async (client: SheetsClient, sheetId: string, lang: Lang): Promise<void> => {
    if (prepared.has(sheetId)) return;
    if (!(await client.tabs(sheetId)).includes(SHEET_TAB)) await client.addTab(sheetId, SHEET_TAB);
    const [first] = await client.read(sheetId, SHEET_TAB, `A1:${SHEET_LAST_COLUMN}1`);
    // Only an empty tab gets the header: a first row the owner changed is the owner's.
    if (first === undefined || first.every((cell) => String(cell ?? "") === "")) await client.write(sheetId, SHEET_TAB, `A1:${SHEET_LAST_COLUMN}1`, [sheetHeader(lang)]);
    prepared.add(sheetId);
  };

  /** The number of the row that carries the id of a record, by the id column; undefined when no row does. `hint`: a row to look at first. */
  const rowOf = async (client: SheetsClient, sheetId: string, id: string, hint?: number): Promise<number | undefined> => {
    if (hint !== undefined && hint > 1) {
      const [cells] = await client.read(sheetId, SHEET_TAB, `${SHEET_ID_COLUMN}${hint}`);
      if (cells?.[0] === id) return hint;
    }
    const column = await client.read(sheetId, SHEET_TAB, `${SHEET_ID_COLUMN}:${SHEET_ID_COLUMN}`);
    const index = column.findIndex((cells) => cells[0] === id);
    return index < 0 ? undefined : index + 1;
  };

  /** The row number the sheet mirror kept for the "created" of a document, as a first guess of where its row is. */
  const hintOf = async (companyId: string, documentId: string): Promise<number | undefined> => {
    const found = await pool.query<{ external_ref: string | null }>("SELECT external_ref FROM outbox_messages WHERE company_id = $1 AND channel = 'sheets' AND event = 'created' AND document_id = $2 AND status = 'sent'", [companyId, documentId]);
    const ref = found.rows[0]?.external_ref;
    return ref !== null && ref !== undefined && /^[1-9][0-9]{0,8}$/.test(ref) ? Number(ref) : undefined;
  };

  /** The record a row of the queue adds to the sheet: its id and its cells. */
  const recordOf = async (row: OutboxRow, lang: Lang): Promise<{ id: string; cells: Array<string | number> }> => {
    const exponents = await exponentsOf(pool);
    if (row.event === "trip_closed") {
      const trip = row.tripId === null ? null : await closedTripOf(pool, row.companyId, row.tripId);
      if (!trip) throw new MirrorError("no_trip", "row", `The trip of the row ${row.id} is not there`);
      const id = `trip-${row.tripId}-closed`;
      return { id, cells: tripClosedRow(trip, id, trip.closedAt ?? row.createdAt, lang, timeZone) };
    }
    if (row.documentId === null) throw new MirrorError("no_document", "row", `The row ${row.id} names no document`);
    const [document] = await readableDocuments(pool, row.companyId, [row.documentId]);
    if (!document) throw new MirrorError("no_document", "row", `The document of the row ${row.id} is not there`);
    if (row.event === "proof_added") {
      const file = row.attachmentId === null ? null : await attachmentOf(pool, row.companyId, row.attachmentId);
      if (!file) throw new MirrorError("no_attachment", "row", `The file of the row ${row.id} is not there`);
      const id = `proof-${row.attachmentId}-${document.id}`;
      return { id, cells: proofRow(file.kind, document, id, file.createdAt, file.sentBy, lang, exponents, timeZone) };
    }
    return { id: document.id, cells: documentRow(document, lang, exponents, timeZone) };
  };

  return {
    clientEmail: sheets?.clientEmail ?? null,

    async ready(companyId) {
      if (sheets === null) return false;
      return (await settingsOf(companyId))?.sheetId != null;
    },

    waitMs(companyId, at) {
      return bucket.waitMs(companyId, at.getTime());
    },

    async check(companyId) {
      if (sheets === null) return "no_key";
      const settings = await settingsOf(companyId);
      if (!settings || settings.sheetId === null) return "no_sheet";
      try {
        prepared.delete(settings.sheetId);
        await prepare(sheets, settings.sheetId, settings.lang);
        return null;
      } catch (error) {
        if (error instanceof SheetsError) return error.code;
        throw error;
      }
    },

    async send(row, at) {
      if (sheets === null) throw new MirrorError("not_configured", "channel");
      const settings = await settingsOf(row.companyId);
      if (!settings || settings.sheetId === null) throw new MirrorError("not_configured", "channel");
      const sheetId = settings.sheetId;
      bucket.take(row.companyId, at.getTime());
      try {
        await prepare(sheets, sheetId, settings.lang);
        if (row.event === "hidden") {
          if (row.documentId === null) throw new MirrorError("no_document", "row", `The row ${row.id} names no document`);
          const replaced = await pool.query<{ replaced: boolean }>("SELECT replaced_by_document_id IS NOT NULL AS replaced FROM documents WHERE company_id = $1 AND id = $2", [row.companyId, row.documentId]);
          const found = await rowOf(sheets, sheetId, row.documentId, await hintOf(row.companyId, row.documentId));
          // The record never reached the sheet (it was skipped, or its row was deleted there): there is nothing to mark.
          if (found === undefined) return { externalRef: null };
          await sheets.write(sheetId, SHEET_TAB, `${SHEET_STATUS_COLUMN}${found}`, [[sheetStatusText(replaced.rows[0]?.replaced ? "corrected" : "cancelled", settings.lang)]]);
          return { externalRef: String(found) };
        }
        const record = await recordOf(row, settings.lang);
        // A second try: the first may have added the row and died before it was marked. The id column says.
        if (row.attempts > 1) {
          const there = await rowOf(sheets, sheetId, record.id);
          if (there !== undefined) return { externalRef: String(there) };
        }
        return { externalRef: String(await sheets.append(sheetId, SHEET_TAB, record.cells)) };
      } catch (error) {
        // A tab or a header that could not be read is read again the next time.
        if (error instanceof SheetsError) prepared.delete(sheetId);
        throw mirrorError(error);
      }
    },
  };
}
