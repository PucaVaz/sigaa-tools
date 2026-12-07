/**
 * Python built-in behaviour that error messages and payloads depend on.
 * Kept I/O-free so core and the client can share one definition.
 */

// str.isprintable() is false for these categories, except the ASCII space.
const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;
const HEX = 16;
const BYTE_LIMIT = 0xff;
const BMP_LIMIT = 0xffff;

function escapeCodePoint(code: number): string {
  if (code <= BYTE_LIMIT) return `\\x${code.toString(HEX).padStart(2, "0")}`;
  if (code <= BMP_LIMIT) return `\\u${code.toString(HEX).padStart(4, "0")}`;
  return `\\U${code.toString(HEX).padStart(8, "0")}`;
}

/** repr() of a str: single quotes unless the text has one and no double quote. */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes("\"") ? "\"" : "'";
  let body = "";
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (char === "\\") body += "\\\\";
    else if (char === quote) body += `\\${quote}`;
    else if (char === "\n") body += "\\n";
    else if (char === "\r") body += "\\r";
    else if (char === "\t") body += "\\t";
    else if (char !== " " && NON_PRINTABLE_RE.test(char)) body += escapeCodePoint(code);
    else body += char;
  }
  return `${quote}${body}${quote}`;
}

/** Python's ValueError, for callers that catch the reference's exception class. */
export class ValueError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}
