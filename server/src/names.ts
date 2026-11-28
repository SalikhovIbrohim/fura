/**
 * Names typed by a person: of a member, an invite, a truck (its plate), a driver, a client, a city, a category, an
 * income type. The one place that says which of them is a name at all.
 */

/**
 * What the eye does not see: blanks of every kind (the no-break space and the other spaces of Unicode among them),
 * control and format characters (the zero-width space U+200B, the joiners U+200C and U+200D, the byte order mark
 * U+FEFF, the soft hyphen), everything else Unicode calls ignorable (the Hangul fillers, the variation selectors)
 * and the blank of Braille.
 */
const UNSEEN = /[\s\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** What is cut off the ends of a name: blanks, and the characters of no width that cling to pasted text. */
const EDGES = /^[\s\u200B-\u200D\u2060]+|[\s\u200B-\u200D\u2060]+$/g;

/**
 * A name as it is stored: without the blanks around it. Null when it is no name: it has the NUL character in it
 * (PostgreSQL keeps that in no text), or it is empty to the eye, made of nothing but blanks and characters that
 * are not seen.
 */
export function cleanName(value: string): string | null {
  if (value.includes("\u0000")) return null;
  if (value.replace(UNSEEN, "") === "") return null;
  return value.replace(EDGES, "");
}
