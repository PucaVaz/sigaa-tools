/**
 * The Python codecs SIGAA pages and forms use, with Python's semantics.
 *
 * Node's WHATWG decoders treat ISO-8859-1 as Windows-1252, but the reference
 * decodes it as true Latin-1 (0x96 stays U+0096, which the parsers' `clean`
 * relies on), so the codecs are implemented here instead.
 */
import { LookupError } from "../python.js";

export type Codec = "utf-8" | "latin-1" | "cp1252" | "ascii";

const CODEC_ALIASES: ReadonlyMap<string, Codec> = new Map([
  ...["utf_8", "utf8", "u8", "utf", "utf8_ucs2", "utf8_ucs4", "cp65001"].map(name => [name, "utf-8"] as const),
  ...["latin_1", "latin1", "latin", "l1", "iso_8859_1", "iso8859_1", "iso8859", "8859", "cp819", "iso_ir_100", "csisolatin1"]
    .map(name => [name, "latin-1"] as const),
  ...["cp1252", "windows_1252", "1252"].map(name => [name, "cp1252"] as const),
  ...["ascii", "us_ascii", "646", "us", "ansi_x3.4_1968", "ansi_x3_4_1968", "ansi_x3.4_1986", "cp367", "csascii", "ibm367", "iso646_us", "iso_646.irv_1991", "iso_ir_6"]
    .map(name => [name, "ascii"] as const),
]);

// Windows-1252 bytes 0x80-0x9F; null marks the five bytes Python leaves undefined.
const CP1252_HIGH: ReadonlyArray<number | null> = [
  0x20ac, null, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, null, 0x017d, null,
  null, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, null, 0x017e, 0x0178,
];
const CP1252_HIGH_START = 0x80;
const CP1252_ENCODE: ReadonlyMap<number, number> = new Map(
  CP1252_HIGH.flatMap((code, index) => (code === null ? [] : [[code, CP1252_HIGH_START + index] as [number, number]])),
);
const ASCII_LIMIT = 0x80;
const LATIN1_LIMIT = 0x100;
const C1_END = 0xa0;
// A lone surrogate code unit; a well-formed pair is one astral character.
const SURROGATE_RE = /^[\ud800-\udfff]$/;

/** `codecs.lookup(name)`: the codec a Python charset label names. */
export function lookupCodec(name: string): Codec {
  const normalized = name.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const codec = CODEC_ALIASES.get(normalized);
  if (codec === undefined) throw new LookupError(`unknown encoding: ${name}`);
  return codec;
}

/** Python's UnicodeEncodeError: the first run of characters the codec lacks. */
export class UnicodeEncodeError extends Error {
  constructor(readonly codec: Codec, readonly unencodable: string) {
    super(`'${codec}' codec can't encode characters`);
    this.name = "UnicodeEncodeError";
  }
}

function byteFor(codec: Codec, char: string): number | null {
  const code = char.codePointAt(0) as number;
  switch (codec) {
    case "ascii": return code < ASCII_LIMIT ? code : null;
    case "latin-1": return code < LATIN1_LIMIT ? code : null;
    case "cp1252":
      if (code < CP1252_HIGH_START || (code >= C1_END && code < LATIN1_LIMIT)) return code;
      return CP1252_ENCODE.get(code) ?? null;
    default: return null;
  }
}

/** `text.encode(charset, "strict")`. */
export function encodeText(text: string, charset: string): Buffer {
  const codec = lookupCodec(charset);
  if (codec === "utf-8") {
    const surrogates = [...text].filter(char => SURROGATE_RE.test(char));
    if (surrogates.length > 0) throw new UnicodeEncodeError(codec, firstRun(text, char => SURROGATE_RE.test(char)));
    return Buffer.from(text, "utf8");
  }
  const bytes: number[] = [];
  for (const char of text) {
    const byte = byteFor(codec, char);
    if (byte === null) throw new UnicodeEncodeError(codec, firstRun(text, candidate => byteFor(codec, candidate) === null));
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

function firstRun(text: string, unencodable: (char: string) => boolean): string {
  const chars = [...text];
  const start = chars.findIndex(unencodable);
  let end = start + 1;
  while (end < chars.length && unencodable(chars[end])) end++;
  return chars.slice(start, end).join("");
}

function decodeSingleByte(codec: Codec, content: Buffer, strict: boolean): string {
  let text = "";
  for (const byte of content) {
    let code: number | null = byte;
    if (codec === "ascii" && byte >= ASCII_LIMIT) code = null;
    if (codec === "cp1252" && byte >= CP1252_HIGH_START && byte < C1_END) code = CP1252_HIGH[byte - CP1252_HIGH_START];
    if (code === null) {
      if (strict) throw new UnicodeDecodeError(codec);
      text += "�";
    } else {
      text += String.fromCharCode(code);
    }
  }
  return text;
}

export class UnicodeDecodeError extends Error {
  constructor(readonly codec: Codec) {
    super(`'${codec}' codec can't decode bytes`);
    this.name = "UnicodeDecodeError";
  }
}

/** `content.decode(charset)` (strict) or with `errors="replace"`. */
export function decodeBytes(content: Buffer, charset: string, errors: "strict" | "replace" = "strict"): string {
  const codec = lookupCodec(charset);
  const strict = errors === "strict";
  if (codec === "utf-8") {
    try {
      return new TextDecoder("utf-8", { fatal: strict, ignoreBOM: true }).decode(content);
    } catch {
      throw new UnicodeDecodeError(codec);
    }
  }
  return decodeSingleByte(codec, content, strict);
}

/** A response body's text the way httpx decodes it: header charset, else UTF-8, never failing. */
export function decodeResponseText(content: Buffer, charset: string | null): string {
  if (charset) {
    try {
      return decodeBytes(content, charset, "replace");
    } catch (error) {
      if (!(error instanceof LookupError)) throw error;
      // Labels outside this module's table go to the WHATWG decoder, then to
      // UTF-8, httpx's default for a charset it cannot use.
      try {
        return new TextDecoder(charset).decode(content);
      } catch {
        // fall through to UTF-8
      }
    }
  }
  return decodeBytes(content, "utf-8", "replace");
}
