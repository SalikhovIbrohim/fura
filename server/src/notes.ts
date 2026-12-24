import { badRequest } from "./reference.js";
import { conflict } from "./forms.js";

/** Where a driver is, and the few words he may add to what he spends or asks for (docs/spec.md, sections 20 to 22). */

export const COUNTRIES = ["uz", "kz", "ru", "by", "cn"] as const;
export type Country = (typeof COUNTRIES)[number];

export const NOTE_MAX = 200;
export const NOTE = { type: "string", maxLength: NOTE_MAX } as const;
/** The shortest comment that says something, where one is asked for. */
const NOTE_MIN = 3;

/** A comment as it is stored: one line without the spaces around it, null when there is none. 409 `note_required` when the category asks for one. */
export function noteOf(text: string | undefined, required: boolean): string | null {
  if (text !== undefined && text.includes("\u0000")) throw badRequest();
  const note = (text ?? "").replace(/\s+/g, " ").trim();
  if (required && note.length < NOTE_MIN) throw conflict("note_required");
  return note === "" ? null : note;
}
