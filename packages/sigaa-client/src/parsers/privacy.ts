/**
 * Text representations used by the onboarding privacy scanner.
 * Mirrors sigaa/parsers/privacy.py.
 */
import { htmlParserStrings } from "../html/html-parser.js";
import { htmlUnescape } from "../html/unescape.js";

export function textRepresentations(text: string): [string, string, string, string] {
  const decoded = htmlUnescape(text);
  const strings = htmlParserStrings(decoded);
  // Both separators matter: inline tags can split a name, while separate
  // cells can supply the whitespace between full-name components.
  return [text, decoded, strings.join(""), strings.join(" ")];
}
