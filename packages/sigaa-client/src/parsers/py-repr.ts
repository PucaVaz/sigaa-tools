/**
 * Python's `repr()` of a str, for error messages that quote page text with
 * `{value!r}`: parity compares those messages verbatim.
 */
const NON_PRINTABLE_RE = /[\p{C}\p{Z}]/u;
const SPECIAL_ESCAPES: Readonly<Record<string, string>> = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
const LATIN1_LIMIT = 0xff;
const BMP_LIMIT = 0xffff;

function escapeCharacter(character: string, quote: string): string {
  if (character === quote) return `\\${quote}`;
  if (SPECIAL_ESCAPES[character] !== undefined) return SPECIAL_ESCAPES[character];
  if (character === " " || !NON_PRINTABLE_RE.test(character)) return character;
  const code = character.codePointAt(0)!;
  if (code <= LATIN1_LIMIT) return `\\x${code.toString(16).padStart(2, "0")}`;
  if (code <= BMP_LIMIT) return `\\u${code.toString(16).padStart(4, "0")}`;
  return `\\U${code.toString(16).padStart(8, "0")}`;
}

export function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  return quote + [...value].map(character => escapeCharacter(character, quote)).join("") + quote;
}
