// Python's str()/format-spec/repr behaviour for the reference CLI's text output.
// Widths count code points, as Python's len() does.

export function pyStr(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

function codePoints(text: string): string[] {
  return Array.from(text);
}

/** f"{text:width}" (left) or f"{text:>width}" (right); never truncates. */
export function pyPad(text: string, width: number, align: "left" | "right" = "left"): string {
  const padding = " ".repeat(Math.max(0, width - codePoints(text).length));
  return align === "left" ? text + padding : padding + text;
}

/** text[:limit] */
export function pyTruncate(text: string, limit: number): string {
  return codePoints(text).slice(0, limit).join("");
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
    else if (code < 0x20 || code === 0x7f) body += `\\x${code.toString(16).padStart(2, "0")}`;
    else body += char;
  }
  return `${quote}${body}${quote}`;
}
