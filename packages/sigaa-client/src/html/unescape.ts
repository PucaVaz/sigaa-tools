/**
 * Python's `html.unescape`: HTML5 character references, decoded the way the
 * standard library does it (numeric references with its replacement tables,
 * named references by longest matching prefix).
 */
import { parseFragment } from "parse5";

const CHARREF_RE = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/g;
const HEX = 16;
const DECIMAL = 10;
const SURROGATE_START = 0xd800;
const SURROGATE_END = 0xdfff;
const MAX_CODE_POINT = 0x10ffff;
const REPLACEMENT = "�";
// No entity name contains these, and parse5's input stream would rewrite them.
const NAME_STOP_RE = /[\r\0]/;

/** Windows-1252 and other references the standard replaces (Python's `_invalid_charrefs`). */
const INVALID_CHARREFS = new Map<number, string>([
  [0x00, "�"], [0x0d, "\r"], [0x80, "€"], [0x81, "\x81"], [0x82, "‚"],
  [0x83, "ƒ"], [0x84, "„"], [0x85, "…"], [0x86, "†"], [0x87, "‡"],
  [0x88, "ˆ"], [0x89, "‰"], [0x8a, "Š"], [0x8b, "‹"], [0x8c, "Œ"],
  [0x8d, "\x8d"], [0x8e, "Ž"], [0x8f, "\x8f"], [0x90, "\x90"], [0x91, "‘"],
  [0x92, "’"], [0x93, "“"], [0x94, "”"], [0x95, "•"], [0x96, "–"],
  [0x97, "—"], [0x98, "˜"], [0x99, "™"], [0x9a, "š"], [0x9b, "›"],
  [0x9c, "œ"], [0x9d, "\x9d"], [0x9e, "ž"], [0x9f, "Ÿ"],
]);

/** Code points Python drops entirely (its `_invalid_codepoints`). */
function isInvalidCodePoint(code: number): boolean {
  return (code >= 0x1 && code <= 0x8)
    || code === 0xb
    || (code >= 0xe && code <= 0x1f)
    || (code >= 0x7f && code <= 0x9f)
    || (code >= 0xfdd0 && code <= 0xfdef)
    || (code & 0xfffe) === 0xfffe;
}

function numericReference(reference: string): string {
  const isHex = reference[1] === "x" || reference[1] === "X";
  const digits = reference.slice(isHex ? 2 : 1).replace(/;+$/, "");
  const code = parseInt(digits, isHex ? HEX : DECIMAL);
  const replacement = INVALID_CHARREFS.get(code);
  if (replacement !== undefined) return replacement;
  if ((code >= SURROGATE_START && code <= SURROGATE_END) || code > MAX_CODE_POINT) return REPLACEMENT;
  if (isInvalidCodePoint(code)) return "";
  return String.fromCodePoint(code);
}

/**
 * The HTML5 tokenizer resolves a named reference in text by the longest
 * matching entity name, which is what Python's prefix search does.
 */
function namedReference(reference: string): string {
  const stop = reference.search(NAME_STOP_RE);
  const name = stop === -1 ? reference : reference.slice(0, stop);
  const rest = stop === -1 ? "" : reference.slice(stop);
  const fragment = parseFragment(`&${name}`);
  const text = fragment.childNodes.map(node => ("value" in node ? node.value : "")).join("");
  return text + rest;
}

export function htmlUnescape(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(CHARREF_RE, (_match, reference: string) =>
    reference.startsWith("#") ? numericReference(reference) : namedReference(reference));
}
