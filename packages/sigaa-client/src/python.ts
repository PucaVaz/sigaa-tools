/**
 * Python built-in behavior the reference surfaces in its messages and errors.
 *
 * Errors keep the Python built-in class names because parity compares them;
 * `pyRepr` reproduces `repr(str)` for the `{value!r}` messages.
 */

/** Python's `ValueError`: an argument the reference refuses. */
export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Python's `LookupError` (raised for an unknown codec name). */
export class LookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Python's `FileExistsError`: an exclusive create found the path taken. */
export class FileExistsError extends Error {
  readonly code = "EEXIST";

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

// Python's str.isprintable() is false for these categories, except the space.
const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function escapeNonPrintable(code: number): string {
  if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
  if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
  return `\\U${code.toString(16).padStart(8, "0")}`;
}

/** `repr(text)` for a Python str: single quotes unless only a double quote avoids escaping. */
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
    else if (char !== " " && NON_PRINTABLE_RE.test(char)) body += escapeNonPrintable(code);
    else body += char;
  }
  return `${quote}${body}${quote}`;
}

/** Python's code-point ordering of str, unlike JS's UTF-16 default sort. */
export function compareCodePoints(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const difference = (a[index].codePointAt(0) as number) - (b[index].codePointAt(0) as number);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}
