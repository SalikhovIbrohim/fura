/**
 * Names that are empty to the eye: nothing but blanks and characters that are not seen. Every route that takes a
 * name typed by a person refuses them, as it refuses an empty one.
 */
export const UNSEEN_NAMES: string[] = [
  " ",
  "\t \n",
  // The no-break space, the narrow one, the ideographic one.
  "\u{A0}",
  "\u{A0}\u{202F}\u{3000}",
  // The zero-width space, the two joiners, the word joiner, the byte order mark.
  "\u{200B}",
  "\u{200C}",
  "\u{200D}",
  "\u{2060}",
  "\u{FEFF}",
  " \u{200B}\u{A0}\u{200D}\u{FEFF} ",
  // The soft hyphen, a direction mark, the Hangul filler, the blank of Braille.
  "\u{AD}",
  "\u{200E}\u{202E}",
  "\u{3164}",
  "\u{2800}",
];

/** A name with the NUL character in it: PostgreSQL keeps it in no text. */
export const NUL_NAMES: string[] = ["\u{0}", "Ali\u{0}", "A\u{0}B", "\u{0}Ali"];

/** How a name reads in the title of a test: its code points. */
export const codePoints = (text: string): string => [...text].map((char) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
