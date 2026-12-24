import type pg from "pg";
import { DAY_PATTERN } from "./days.js";
import { JournalError, journalStatus, UUID_PATTERN } from "./journal.js";
import { Refusal, badRequest, notFound } from "./reference.js";

/**
 * What the routes of the forms that post to the journal have in common (the cash desk, trips and loads, payments): how a value
 * of a form looks in a request, and how a refusal becomes an answer. Amounts travel as decimal strings of minor units
 * ("123456" is 1 234.56): a JSON number would have been through floating point. The ids of documents and forms are
 * UUIDs the client makes, so a request sent twice is stored once.
 */

export const UUID = { type: "string", pattern: UUID_PATTERN } as const;
export const DAY = { type: "string", pattern: DAY_PATTERN } as const;
export const CURRENCY = { type: "string", pattern: "^[A-Z]{3}$" } as const;
/** Minor units, more than zero, eighteen digits at most: it fits a bigint with room to spare, and no JSON number. */
/** The reading of an odometer, whole kilometres. */
export const ODOMETER = { type: "integer", minimum: 0, maximum: 9_999_999 } as const;
export const AMOUNT = { type: "string", pattern: "^[1-9][0-9]{0,17}$" } as const;

/** The request asks for something the state of the data does not allow: 409 with the machine code of why. */
export const conflict = (code: string) => new Refusal(409, code);

/** A refusal of the journal as the answer of a route: its own code for a conflict, the plain one for the rest. */
export function journalRefusal(error: unknown): unknown {
  if (!(error instanceof JournalError)) return error;
  const status = journalStatus(error.code);
  if (status === 409) return conflict(error.code);
  return status === 404 ? notFound() : badRequest();
}

/** What the database refuses about a document on its own, should a request get past the checks of the code (two requests at once). */
export const DOCUMENT_CONSTRAINTS: Record<string, Refusal> = {
  documents_period_closed: conflict("period_closed"),
  documents_reverses_key: conflict("already_hidden"),
  documents_reversal_once: conflict("already_hidden"),
  documents_pkey: conflict("id_conflict"),
  documents_company_id_key: conflict("id_conflict"),
  documents_kind_key: conflict("id_conflict"),
};

/** Whether a document by this id is there, in whatever company: an id that is used is taken for everybody. */
export const documentExists = async (client: pg.PoolClient, id: string): Promise<boolean> => (await client.query("SELECT 1 FROM documents WHERE id = $1", [id])).rowCount === 1;

/** A currency money may be recorded in: one the company works with now. Locked, so it is the same when the document is written. */
export async function requireCurrency(client: pg.PoolClient, companyId: string, currency: string): Promise<void> {
  const found = await client.query<{ is_active: boolean }>("SELECT is_active FROM company_currencies WHERE company_id = $1 AND currency_code = $2 FOR SHARE", [companyId, currency]);
  if (!found.rows[0]) throw badRequest();
  if (!found.rows[0].is_active) throw conflict("inactive");
}

/**
 * A row of a reference list a form may pick: of this company (a row of another company is, from here, no row at
 * all) and in use. Locked, so it is the same when the form is written. The table is named in the code, never taken
 * from a request.
 */
export async function requireActive(client: pg.PoolClient, table: "trucks" | "drivers" | "clients" | "suppliers" | "cities" | "income_types", companyId: string, id: number | string): Promise<void> {
  const found = await client.query<{ is_active: boolean }>(`SELECT is_active FROM ${table} WHERE company_id = $1 AND id = $2 FOR SHARE`, [companyId, id]);
  if (!found.rows[0]) throw notFound();
  if (!found.rows[0].is_active) throw conflict("inactive");
}
