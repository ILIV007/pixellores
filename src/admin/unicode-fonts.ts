/**
 * Unicode styled text for the Telegram admin panel (owner order 2026-12-05):
 * Telegram has no custom fonts, so visual hierarchy comes from the
 * mathematical alphanumeric blocks — one style per element type, applied
 * consistently, never gaudy:
 *
 *   - bold  (𝐁𝐨𝐥𝐝)  — screen titles;
 *   - sans  (𝖲𝖺𝗇𝗌)  — section labels / group headers;
 *   - mono  (𝙼𝚘𝚗𝚘)  — values, ids, counts.
 *
 * Only ASCII letters + digits have styled forms; every other character
 * (Persian, emoji, punctuation) passes through unchanged, so the FA
 * strings keep their text and only their Latin/digit parts are styled.
 * Pure functions, no I/O — trivially testable.
 */

const BOLD_UPPER = 0x1d400; // 𝐀
const BOLD_LOWER = 0x1d41a; // 𝐚
const BOLD_DIGIT = 0x1d7ce; // 𝟎
const SANS_BOLD_UPPER = 0x1d5d4; // 𝗔
const SANS_BOLD_LOWER = 0x1d5ee; // 𝗮
const SANS_BOLD_DIGIT = 0x1d7ec; // 𝟬
const MONO_UPPER = 0x1d670; // 𝙰
const MONO_LOWER = 0x1d68a; // 𝚊
const MONO_DIGIT = 0x1d7f6; // 𝟶

function mapAscii(text: string, upperBase: number, lowerBase: number, digitBase: number): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCodePoint(upperBase + (code - 0x41));
    } else if (code >= 0x61 && code <= 0x7a) {
      out += String.fromCodePoint(lowerBase + (code - 0x61));
    } else if (code >= 0x30 && code <= 0x39) {
      out += String.fromCodePoint(digitBase + (code - 0x30));
    } else {
      out += ch;
    }
  }
  return out;
}

/** Screen titles. */
export function toBoldUnicode(text: string): string {
  return mapAscii(text, BOLD_UPPER, BOLD_LOWER, BOLD_DIGIT);
}

/** Section labels / group headers. */
export function toSansUnicode(text: string): string {
  return mapAscii(text, SANS_BOLD_UPPER, SANS_BOLD_LOWER, SANS_BOLD_DIGIT);
}

/** Values, ids, counts. */
export function toMonoUnicode(text: string): string {
  return mapAscii(text, MONO_UPPER, MONO_LOWER, MONO_DIGIT);
}
