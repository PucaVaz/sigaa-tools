/**
 * PDF objects and their syntax, ported from pypdf's `generic` package and
 * `_utils` stream helpers in non-strict mode. The byte-level quirks (what a
 * truncated token reads as, when a dictionary returns partial data) follow
 * pypdf so damaged files fail or recover the same way.
 */
import { latin1, UnicodeDecodeError, utf8Strict } from "./py.js";

export class PdfReadError extends Error {
  override name = "PdfReadError";
}

/** pypdf's PdfStreamError: truncated or malformed bytes, which some callers tolerate. */
export class PdfStreamError extends PdfReadError {
  override name = "PdfStreamError";
}

export class PdfName {
  /** The decoded name, including its leading `/`. */
  constructor(readonly value: string) {}
}

export class PdfString {
  constructor(readonly bytes: Uint8Array) {}
}

export class PdfRef {
  constructor(readonly num: number, readonly gen: number) {}
}

export type PdfValue = null | boolean | number | PdfName | PdfString | PdfRef | PdfDict | PdfValue[];

export class PdfDict {
  readonly entries = new Map<string, PdfValue>();

  /** The raw value, an unresolved reference included (pypdf's `dict.get`). */
  get(key: string): PdfValue | undefined {
    return this.entries.get(key);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }
}

export class PdfStream extends PdfDict {
  constructor(public data: Uint8Array) {
    super();
  }
}

/** What object parsing needs from the document: references and xref offsets. */
export interface ObjectSource {
  getObject(ref: PdfRef): PdfValue | undefined;
  xrefOffsets(): number[];
}

const PDF_WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
// `bytes.isspace()`: ASCII whitespace, which differs from PDF whitespace (NUL, VT).
const ASCII_SPACE = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);
const NAME_DELIMITERS = new Set([...ASCII_SPACE, ...Array.from("()<>[]{}/%", char => char.charCodeAt(0))]);
const NUMBER_CHARS = new Set(Array.from("+,-.0123456789", char => char.charCodeAt(0)));
const NOT_NUMBER_CHARS = new Set(Array.from({ length: 256 }, (_, byte) => byte).filter(byte => !NUMBER_CHARS.has(byte)));
// Python's `int(text, 16)` on the one or two characters after `#`.
const NAME_ESCAPE = /^[+-]?[0-9a-fA-F]{1,2}$/;
const HEX_DIGITS = /^[0-9a-fA-F]$/;
const INDIRECT_PATTERN = /^[+-]?(\d+)[ \t\n\r\f\v]+(\d+)[ \t\n\r\f\v]+R[^a-zA-Z]/;
const INDIRECT_PEEK = 20;
const ENDSTREAM = "endstream";
const BACKSLASH = 0x5c;
const ESCAPES = new Map<number, number>([
  ["n", 0x0a], ["r", 0x0d], ["t", 0x09], ["b", 0x08], ["f", 0x0c],
  ...Array.from("()/\\ %<>[]#_&$", char => [char, char.charCodeAt(0)] as [string, number]),
].map(([char, code]) => [(char as string).charCodeAt(0), code as number]));
const EOF = -1;
const OCTAL_MAX_BYTE = 255;
const GBK = new TextDecoder("gbk", { fatal: true });

export const isPdfWhitespace = (byte: number) => PDF_WHITESPACE.has(byte);
export const isAsciiSpace = (byte: number) => ASCII_SPACE.has(byte);

export function ascii(data: Uint8Array): string {
  return latin1(data);
}

/** An in-memory stream with Python BytesIO positioning. */
export class ByteStream {
  pos = 0;

  constructor(readonly data: Uint8Array) {}

  get length(): number {
    return this.data.length;
  }

  read(count = 1): Uint8Array {
    if (this.pos >= this.data.length) return this.data.subarray(0, 0);
    const end = count < 0 ? this.data.length : Math.min(this.pos + count, this.data.length);
    const out = this.data.subarray(this.pos, end);
    this.pos = end;
    return out;
  }

  /** One byte, or EOF at the end. */
  readByte(): number {
    if (this.pos >= this.data.length) {
      return EOF;
    }
    return this.data[this.pos++];
  }

  /** BytesIO.seek: a negative absolute position fails, relative ones clamp at the start. */
  seek(offset: number, whence: 0 | 1 | 2 = 0): void {
    if (whence === 0) {
      if (offset < 0) throw new PdfReadError("negative seek value");
      this.pos = offset;
      return;
    }
    this.pos = Math.max(0, (whence === 1 ? this.pos : this.data.length) + offset);
  }

  tell(): number {
    return this.pos;
  }

  peek(count: number): Uint8Array {
    const start = Math.min(this.pos, this.data.length);
    return this.data.subarray(start, Math.min(start + count, this.data.length));
  }
}

export { EOF };

/** `read_non_whitespace`: the next non-whitespace byte, consumed. */
export function readNonWhitespace(stream: ByteStream): number {
  let byte = stream.readByte();
  while (byte !== EOF && isPdfWhitespace(byte)) byte = stream.readByte();
  return byte;
}

/** `skip_over_whitespace`: whether any whitespace was skipped; the next byte is consumed too. */
export function skipOverWhitespace(stream: ByteStream): boolean {
  let byte = stream.readByte();
  let count = 0;
  while (byte !== EOF && isPdfWhitespace(byte)) {
    count++;
    byte = stream.readByte();
  }
  return count > 0;
}

/** `read_until_whitespace`: the token; the whitespace byte after it is consumed. */
export function readUntilWhitespace(stream: ByteStream): Uint8Array {
  const out: number[] = [];
  for (let byte = stream.readByte(); byte !== EOF && !isAsciiSpace(byte); byte = stream.readByte()) out.push(byte);
  return Uint8Array.from(out);
}

export function skipOverComment(stream: ByteStream): void {
  const byte = stream.peek(1)[0];
  if (byte !== 0x25) return;
  let current = stream.readByte();
  while (current !== 0x0a && current !== 0x0d) {
    current = stream.readByte();
    if (current === EOF) throw new PdfStreamError("File ended unexpectedly.");
  }
}

/** `read_until_regex` with a single-byte delimiter set: the token before it, which stays unread. */
function readUntilDelimiter(stream: ByteStream, delimiters: Set<number>): Uint8Array {
  const start = Math.min(stream.tell(), stream.length);
  let end = start;
  while (end < stream.length && !delimiters.has(stream.data[end])) end++;
  stream.pos = end;
  return stream.data.subarray(start, end);
}

function indexOf(data: Uint8Array, needle: string, from = 0): number {
  const first = needle.charCodeAt(0);
  outer: for (let index = Math.max(from, 0); index + needle.length <= data.length; index++) {
    if (data[index] !== first) continue;
    for (let offset = 1; offset < needle.length; offset++) {
      if (data[index + offset] !== needle.charCodeAt(offset)) continue outer;
    }
    return index;
  }
  return -1;
}

export { indexOf as indexOfBytes };

function equalsAscii(data: Uint8Array, text: string): boolean {
  return data.length === text.length && ascii(data) === text;
}

export function readObject(stream: ByteStream, pdf: ObjectSource | null, rawStrings = false): PdfValue {
  const token = stream.peek(1);
  const first = token.length ? token[0] : EOF;
  if (first === 0x2f) return readName(stream);
  if (first === 0x3c) {
    if (equalsAscii(stream.peek(2), "<<")) return readDictionary(stream, pdf, rawStrings);
    return readHexString(stream);
  }
  if (first === 0x5b) return readArray(stream, pdf, rawStrings);
  if (first === 0x74 || first === 0x66) return readBoolean(stream);
  if (first === 0x28) return readLiteralString(stream);
  if (first === 0x65) {
    if (equalsAscii(stream.read(6), "endobj")) return null;
  } else if (first === 0x6e) {
    if (!equalsAscii(stream.read(4), "null")) throw new PdfReadError("Could not read Null object");
    return null;
  } else if (first === 0x25) {
    skipOverComment(stream);
    readNonWhitespace(stream);
    stream.seek(-1, 1);
    return readObject(stream, pdf, rawStrings);
  } else if (first === EOF || NUMBER_CHARS.has(first) && first !== 0x2c) {
    if (INDIRECT_PATTERN.test(ascii(stream.peek(INDIRECT_PEEK)))) {
      if (pdf === null) throw new PdfReadError("indirect reference outside a document");
      return readReference(stream);
    }
    return readNumber(stream);
  }
  // pypdf skips the bad token before failing, so a dictionary can resume after it.
  readUntilWhitespace(stream);
  throw new PdfReadError("Invalid Elementary Object");
}

function readName(stream: ByteStream): PdfName {
  stream.read(1);
  const raw = readUntilDelimiter(stream, NAME_DELIMITERS);
  const bytes: number[] = [0x2f];
  for (let index = 0; index < raw.length; index++) {
    const hex = raw[index] === 0x23 ? ascii(raw.subarray(index + 1, index + 3)) : "";
    if (NAME_ESCAPE.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(raw[index]);
    }
  }
  const data = Uint8Array.from(bytes);
  try {
    return new PdfName(utf8Strict(data));
  } catch (error) {
    if (!(error instanceof UnicodeDecodeError)) throw error;
  }
  try {
    return new PdfName(GBK.decode(data));
  } catch {
    return new PdfName(latin1(data));
  }
}

/** Python's `int()` / `float()` on a number token; pypdf falls back to zero when they fail. */
export function readNumber(stream: ByteStream): number {
  const token = ascii(readUntilDelimiter(stream, NOT_NUMBER_CHARS));
  if (token.includes(".")) {
    const value = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(token) ? Number(token) : Number.NaN;
    return Number.isNaN(value) ? 0 : value;
  }
  return /^[+-]?\d+$/.test(token) ? Number(token) : 0;
}

function readReference(stream: ByteStream): PdfRef {
  let idnum = "";
  for (;;) {
    const byte = stream.readByte();
    if (byte === EOF) throw new PdfStreamError("Stream has ended unexpectedly");
    if (isAsciiSpace(byte)) break;
    idnum += String.fromCharCode(byte);
  }
  let generation = "";
  for (;;) {
    const byte = stream.readByte();
    if (byte === EOF) throw new PdfStreamError("Stream has ended unexpectedly");
    if (isAsciiSpace(byte)) {
      if (!generation) continue;
      break;
    }
    generation += String.fromCharCode(byte);
  }
  if (readNonWhitespace(stream) !== 0x52) throw new PdfReadError("Error reading indirect object reference");
  return new PdfRef(Number(idnum), Number(generation));
}

function readBoolean(stream: ByteStream): boolean {
  const word = ascii(stream.read(4));
  if (word === "true") return true;
  if (word === "fals") {
    stream.read(1);
    return false;
  }
  throw new PdfReadError("Could not read Boolean object");
}

function readHexString(stream: ByteStream): PdfString {
  stream.read(1);
  const out: number[] = [];
  let pending = "";
  for (;;) {
    const byte = readNonWhitespace(stream);
    if (byte === EOF) throw new PdfStreamError("Stream has ended unexpectedly");
    if (byte === 0x3e) break;
    const char = String.fromCharCode(byte);
    if (!HEX_DIGITS.test(char)) throw new PdfStreamError("Invalid hexadecimal character in hex string");
    pending += char;
    if (pending.length === 2) {
      out.push(Number.parseInt(pending, 16));
      pending = "";
    }
  }
  if (pending.length === 1) out.push(Number.parseInt(`${pending}0`, 16));
  return new PdfString(Uint8Array.from(out));
}

const isOctal = (byte: number) => byte >= 0x30 && byte <= 0x37;

function readLiteralString(stream: ByteStream): PdfString {
  stream.read(1);
  let parens = 1;
  const out: number[] = [];
  for (;;) {
    let byte = stream.readByte();
    if (byte === EOF) throw new PdfStreamError("Stream has ended unexpectedly");
    if (byte === 0x28) {
      parens++;
    } else if (byte === 0x29) {
      parens--;
      if (parens === 0) break;
    } else if (byte === BACKSLASH) {
      byte = stream.readByte();
      const escaped = ESCAPES.get(byte);
      if (escaped !== undefined) {
        out.push(escaped);
        continue;
      }
      if (isOctal(byte)) {
        const saved = stream.tell() - 1;
        let digits = String.fromCharCode(byte);
        for (let count = 0; count < 2; count++) {
          const next = stream.readByte();
          if (isOctal(next)) {
            digits += String.fromCharCode(next);
          } else {
            if (next !== EOF) stream.seek(-1, 1);
            break;
          }
        }
        const value = Number.parseInt(digits, 8);
        if (value > OCTAL_MAX_BYTE) {
          out.push(BACKSLASH);
          stream.seek(saved);
        } else {
          out.push(value);
        }
        continue;
      }
      if (byte === EOF) throw new PdfStreamError("Stream has ended unexpectedly");
      if (byte === 0x0a || byte === 0x0d) {
        const next = stream.readByte();
        if (next !== 0x0a && next !== 0x0d && next !== EOF) stream.seek(-1, 1);
        continue;
      }
      out.push(BACKSLASH);
    }
    out.push(byte);
  }
  return new PdfString(Uint8Array.from(out));
}

function readArray(stream: ByteStream, pdf: ObjectSource | null, rawStrings: boolean): PdfValue[] {
  const array: PdfValue[] = [];
  stream.read(1);
  for (;;) {
    let byte = stream.readByte();
    while (byte !== EOF && isAsciiSpace(byte)) byte = stream.readByte();
    if (byte === EOF) break;
    if (byte === 0x25) {
      stream.seek(-1, 1);
      skipOverComment(stream);
      continue;
    }
    if (byte === 0x5d) break;
    stream.seek(-1, 1);
    array.push(readObject(stream, pdf, rawStrings));
  }
  return array;
}

/** Python truthiness of a PDF value (pypdf tests stored dictionary values and page-tree kids with it). */
export function isTruthy(value: PdfValue | undefined): boolean {
  if (value === undefined || value === null || value === false || value === 0) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof PdfString) return value.bytes.length > 0;
  if (value instanceof PdfDict) return value.entries.size > 0;
  return true;
}

function readDictionary(stream: ByteStream, pdf: ObjectSource | null, rawStrings: boolean): PdfDict {
  stream.read(2);
  const data = new Map<string, PdfValue>();
  const partial = () => {
    const dict = new PdfDict();
    for (const [key, value] of data) dict.entries.set(key, value);
    return dict;
  };
  for (;;) {
    const byte = readNonWhitespace(stream);
    if (byte === 0x00) continue;
    if (byte === 0x25) {
      stream.seek(-1, 1);
      skipOverComment(stream);
      continue;
    }
    if (byte === EOF) throw new PdfStreamError("Stream has ended unexpectedly");
    if (byte === 0x3e) {
      stream.read(1);
      break;
    }
    stream.seek(-1, 1);
    let key: PdfValue;
    let value: PdfValue;
    try {
      try {
        key = readObject(stream, pdf);
        if (key === null) break;
        if (!(key instanceof PdfName)) throw new PdfReadError("Expecting a NameObject for key");
      } catch (error) {
        if (error instanceof PdfReadError) continue;
        throw error;
      }
      readNonWhitespace(stream);
      stream.seek(-1, 1);
      value = readObject(stream, pdf, rawStrings);
    } catch (error) {
      if (error instanceof RangeError) throw new PdfReadError("recursion limit");
      return partial();
    }
    if (!isTruthy(data.get(key.value))) data.set(key.value, value);
  }

  const position = stream.tell();
  const next = readNonWhitespace(stream);
  if (next === 0x73 && equalsAscii(stream.read(5), "tream")) {
    return readStreamBody(stream, data, pdf);
  }
  stream.seek(position);
  return partial();
}

function readStreamBody(stream: ByteStream, data: Map<string, PdfValue>, pdf: ObjectSource | null): PdfStream {
  let eol = stream.readByte();
  while (eol === 0x20) eol = stream.readByte();
  if (eol !== 0x0a && eol !== 0x0d) throw new PdfStreamError("Stream data must be followed by a newline");
  if (eol === 0x0d && stream.readByte() !== 0x0a) stream.seek(-1, 1);
  if (!data.has("/Length")) data.set("/Length", -1);
  let length: PdfValue | undefined = data.get("/Length");
  if (length instanceof PdfRef) {
    const position = stream.tell();
    if (pdf === null) throw new PdfReadError("indirect length outside a document");
    length = pdf.getObject(length);
    stream.seek(position);
  }
  if (length === undefined) length = -1;
  if (typeof length !== "number") throw new PdfReadError("invalid stream length");
  const start = stream.tell();
  let body: Uint8Array;
  if (length >= 0) {
    body = stream.read(Math.floor(length));
  } else {
    const end = indexOf(stream.data, ENDSTREAM, start);
    body = stream.data.subarray(start, end < 0 ? stream.length : end);
    stream.pos = end < 0 ? stream.length : end;
  }
  const marker = readNonWhitespace(stream);
  const rest = stream.read(8);
  if (!(marker === 0x65 && equalsAscii(rest, "ndstream"))) {
    stream.seek(-10, 1);
    const end = stream.read(9);
    if (equalsAscii(end, ENDSTREAM)) {
      body = body.subarray(0, body.length - 1);
    } else if (pdf !== null) {
      stream.seek(start);
      body = readUnsized(stream, pdf);
    } else {
      throw new PdfReadError("Unable to find 'endstream' marker");
    }
  }
  const result = new PdfStream(body);
  data.delete("/Length");
  for (const [key, value] of data) result.entries.set(key, value);
  return result;
}

/** A stream whose /Length is wrong ends at its `endstream`, searched up to the next object. */
function readUnsized(stream: ByteStream, pdf: ObjectSource): Uint8Array {
  const current = stream.tell();
  let objectPosition = stream.length;
  for (const offset of pdf.xrefOffsets()) {
    if (current < offset && offset <= stream.length) objectPosition = Math.min(objectPosition, offset);
  }
  const value = stream.read(objectPosition - current);
  const end = indexOf(value, ENDSTREAM);
  if (end < 0) throw new PdfReadError("Unable to find 'endstream' marker");
  stream.seek(current + end + ENDSTREAM.length);
  // Python's `value[: end - 1]`: at offset zero that drops only the last byte.
  return value.subarray(0, end - 1 < 0 ? value.length - 1 : end - 1);
}
