/**
 * Fonts for layout-mode text extraction, ported from pypdf's `_font.Font`
 * (`from_font_resource`) and `_cmap.get_encoding`: how character codes become
 * text (encodings, /Differences, ToUnicode CMaps) and how wide each one is.
 */
import { CORE_FONT_METRICS } from "./core-font-metrics.js";
import { ADOBE_GLYPHS, CHARSET_ENCODINGS } from "./encodings.js";
import { ascii, indexOfBytes, PdfDict, PdfName, PdfReadError, PdfStream, PdfString, type PdfValue } from "./objects.js";
import { latin1, pyFloorDiv, UnicodeDecodeError, utf16be } from "./py.js";
import type { PdfDocument } from "./reader.js";

/** Font descriptor /Flags bit for fixed-pitch fonts. */
const FIXED_PITCH = 1;
// pypdf's FontDescriptor defaults: "non-serif, non-symbolic, not fixed width".
const DEFAULT_FLAGS = 32;
const DEFAULT_WIDTH = 500;
const MAX_SINGLE_BYTE_CODE = 255;
const MAX_CID_WIDTH_ENTRY_COUNT = 65_536;
const MAX_WIDTH_ENTRY_COUNT = 100_000;
const SIMPLE_FONT_SUBTYPES = new Set(["/Type1", "/MMType1", "/TrueType", "/Type3"]);
const FONT_FILE_KEYS = ["/FontFile", "/FontFile2", "/FontFile3"];
const UTF16 = "utf-16-be";
// pypdf's `_predefined_cmap`: CMap names mapped to Python codecs.
const PREDEFINED_CMAPS = new Map([
  ["/Identity-H", UTF16], ["/Identity-V", UTF16], ["/GB-EUC-H", "gbk"], ["/GB-EUC-V", "gbk"],
  ["/GBpc-EUC-H", "gb2312"], ["/GBpc-EUC-V", "gb2312"], ["/GBK-EUC-H", "gbk"], ["/GBK-EUC-V", "gbk"],
  ["/GBK2K-H", "gb18030"], ["/GBK2K-V", "gb18030"], ["/ETen-B5-H", "cp950"], ["/ETen-B5-V", "cp950"],
  ["/ETenms-B5-H", "cp950"], ["/ETenms-B5-V", "cp950"], ["/UniCNS-UTF16-H", UTF16], ["/UniCNS-UTF16-V", UTF16],
  ["/UniGB-UTF16-H", "gb18030"], ["/UniGB-UTF16-V", "gb18030"], ["/90ms-RKSJ-H", "cp932"], ["/90ms-RKSJ-V", "cp932"],
  ["/UniJIS-UTF16-H", UTF16], ["/UniJIS-UTF16-V", UTF16],
]);
// The closest WHATWG decoders for the Python codecs above.
const WHATWG_LABELS = new Map([["gbk", "gbk"], ["gb2312", "gbk"], ["gb18030", "gb18030"], ["cp950", "big5"], ["cp932", "shift_jis"]]);
const MAX_CMAP_CODE_HEX = 16;
const MAX_CMAP_STRING_HEX = 1024;

export type FontEncoding = string | Map<number, string>;

export interface Font {
  name: string;
  encoding: FontEncoding;
  characterMap: Map<string, string>;
  characterWidths: Map<string, number>;
  spaceWidth: number;
  spaceChar: string;
  interpretable: boolean;
}

export class LookupError extends Error {
  override name = "LookupError";
}

const nameOf = (value: PdfValue | undefined) =>
  value instanceof PdfName ? value.value : value instanceof PdfString ? latin1(value.bytes) : undefined;

/** pypdf's placeholder for a font the page resources do not declare. */
export function unknownFont(): Font {
  return {
    name: "Unknown", encoding: new Map(), characterMap: new Map(), characterWidths: new Map([["default", DEFAULT_WIDTH]]),
    spaceWidth: DEFAULT_WIDTH / 2, spaceChar: " ", interpretable: false,
  };
}

/** `bytes.decode(codec, "surrogatepass")` for the codecs a font encoding can name. */
export function decodeWithCodec(data: Uint8Array, codec: string): string {
  if (codec === UTF16) return utf16be(data);
  const label = WHATWG_LABELS.get(codec);
  if (label === undefined) throw new LookupError(`unknown encoding: ${codec}`);
  try {
    return new TextDecoder(label, { fatal: true }).decode(data);
  } catch {
    throw new UnicodeDecodeError(`cannot decode ${codec}`);
  }
}

function charsetEncoding(name: string): Map<number, string> | undefined {
  const table = CHARSET_ENCODINGS.get(name);
  return table === undefined ? undefined : new Map(table.map((char, code) => [code, char]));
}

function standardEncoding(): Map<number, string> {
  return charsetEncoding("/StandardEncoding")!;
}

function parseEncoding(doc: PdfDocument, font: PdfDict): FontEncoding {
  if (!font.has("/Encoding")) {
    const baseFont = nameOf(doc.item(font, "/BaseFont"));
    return (baseFont !== undefined ? charsetEncoding(baseFont) : undefined) ?? standardEncoding();
  }
  const encodingValue = doc.item(font, "/Encoding");
  let encoding: FontEncoding;
  const named = nameOf(encodingValue);
  if (named !== undefined) {
    encoding = charsetEncoding(named) ?? PREDEFINED_CMAPS.get(named) ?? (named.includes("-UCS2-") ? UTF16 : named);
  } else if (encodingValue instanceof PdfDict && encodingValue.has("/BaseEncoding")) {
    const base = nameOf(doc.item(encodingValue, "/BaseEncoding"));
    encoding = (base !== undefined ? charsetEncoding(base) : undefined) ?? standardEncoding();
  } else {
    encoding = standardEncoding();
  }
  if (encodingValue instanceof PdfDict && encodingValue.has("/Differences") && encoding instanceof Map) {
    const differences = doc.item(encodingValue, "/Differences");
    if (!Array.isArray(differences)) throw new PdfReadError("invalid /Differences");
    let code = 0;
    for (const item of differences) {
      if (typeof item === "number" && Number.isInteger(item)) {
        code = item;
        continue;
      }
      if (code < encoding.size) {
        const glyph = item instanceof PdfName ? item.value : String(item);
        // Python list assignment: a negative code counts from the end.
        encoding.set(code < 0 ? encoding.size + code : code, ADOBE_GLYPHS.get(glyph) ?? glyph);
      }
      code++;
    }
  }
  return encoding;
}

/** `prepare_cm`: normalize a ToUnicode CMap so each bfchar/bfrange entry sits on its own line. */
function prepareCMap(doc: PdfDocument, font: PdfDict): string {
  const toUnicode = doc.item(font, "/ToUnicode");
  let cmap = toUnicode instanceof PdfStream ? latin1(doc.streamData(toUnicode)) : "beginbfrange\n<0000> <0001> <0000>\nendbfrange";
  cmap = cmap.replace(/^[\t\n\x0b\x0c\r ]+|[\t\n\x0b\x0c\r ]+$/g, "")
    .replaceAll("beginbfchar", "\nbeginbfchar\n").replaceAll("endbfchar", "\nendbfchar\n")
    .replaceAll("beginbfrange", "\nbeginbfrange\n").replaceAll("endbfrange", "\nendbfrange\n")
    .replaceAll("<<", "\n{\n").replaceAll(">>", "\n}\n");
  const parts = cmap.split("<");
  for (let index = 0; index < parts.length; index++) {
    const end = parts[index].indexOf(">");
    if (end >= 0) {
      // An empty `<>` becomes a "." placeholder: it maps to the empty string.
      const content = end === 0 ? "." : parts[index].slice(0, end).replaceAll(" ", "");
      parts[index] = `${content} ${parts[index].slice(end + 1)}`;
    }
  }
  return parts.join(" ").replaceAll("[", " [ ").replaceAll("]", " ]\n ").replaceAll("\r", "\n");
}

/** Python's `binascii.unhexlify`. */
function unhexlify(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new PdfReadError("Non-hexadecimal digit found");
  return Uint8Array.from(hex.match(/../g) ?? [], pair => Number.parseInt(pair, 16));
}

/** Python's `int(text, 16)`. */
function hexInt(text: string): number {
  if (!/^[+-]?[0-9a-fA-F]+$/.test(text)) throw new PdfReadError("invalid literal for int() with base 16");
  return Number.parseInt(text, 16);
}

function codeBytes(code: number, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let rest = code;
  for (let index = width - 1; index >= 0; index--) {
    out[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  if (rest !== 0) throw new PdfReadError("int too big to convert");
  return out;
}

class CMapState {
  readonly map = new Map<string, string>();
  readonly codes: number[] = [];
  byteWidth: number | undefined;

  decodeCode(code: number): string {
    if (this.byteWidth === undefined) throw new PdfReadError("code width unknown");
    const data = codeBytes(code, this.byteWidth);
    return this.byteWidth === 1 ? latin1(data) : utf16be(data);
  }
}

function checkLength(token: string, limit: number): void {
  if (token.length > limit) throw new PdfReadError("Maximum /ToUnicode token length exceeded");
}

function parseBfrange(line: string, state: CMapState, pending: [number, number] | null): [number, number] | null {
  const tokens = line.split(/[\t\n\x0b\x0c\r ]+/).filter(Boolean);
  let closed = false;
  let code: number;
  let last: number;
  const takeList = (items: string[]) => {
    for (const item of items) {
      if (item === "]") {
        closed = true;
        break;
      }
      checkLength(item, MAX_CMAP_STRING_HEX);
      state.map.set(state.decodeCode(code), utf16be(unhexlify(item)));
      state.codes.push(code);
      code++;
    }
  };
  if (pending !== null) {
    [code, last] = pending;
    takeList(tokens);
  } else {
    checkLength(tokens[0], MAX_CMAP_CODE_HEX);
    checkLength(tokens[1], MAX_CMAP_CODE_HEX);
    code = hexInt(tokens[0]);
    last = hexInt(tokens[1]);
    state.byteWidth = Math.floor((Math.max(tokens[0].length, tokens[1].length) + 1) / 2);
    if (tokens[2] === "[") {
      takeList(tokens.slice(3));
    } else {
      if (tokens[2] === undefined) throw new PdfReadError("list index out of range");
      checkLength(tokens[2], MAX_CMAP_STRING_HEX);
      let destination = hexInt(tokens[2]);
      const width = Math.max(4, tokens[2].length);
      closed = true;
      if (state.codes.length + Math.max(0, last - code + 1) > MAX_WIDTH_ENTRY_COUNT) throw new PdfReadError("Maximum /ToUnicode size limit reached");
      while (code <= last) {
        const target = unhexlify(destination.toString(16).toUpperCase().padStart(width, "0"));
        checkLength(ascii(target), MAX_CMAP_CODE_HEX);
        state.map.set(state.decodeCode(code), utf16be(target));
        state.codes.push(code);
        code++;
        destination++;
      }
    }
  }
  return closed ? null : [code, last];
}

function parseBfchar(line: string, state: CMapState): void {
  let tokens = line.split(" ").filter(Boolean);
  state.byteWidth = Math.floor(tokens[0].length / 2);
  while (tokens.length > 1) {
    let target = "";
    if (tokens[1] !== ".") {
      try {
        const data = unhexlify(tokens[1]);
        target = tokens[1].length < 4 ? latin1(data) : utf16be(data);
      } catch (error) {
        if (error instanceof UnicodeDecodeError) throw error;
      }
    }
    const source = unhexlify(tokens[0]);
    state.map.set(state.byteWidth === 1 ? latin1(source) : utf16be(source), target);
    state.codes.push(hexInt(tokens[0]));
    tokens = tokens.slice(2);
  }
}

function parseToUnicode(doc: PdfDocument, font: PdfDict): CMapState {
  const state = new CMapState();
  if (!font.has("/ToUnicode")) {
    if (nameOf(font.get("/Subtype")) === "/Type1") type1Alternative(doc, font, state);
    return state;
  }
  let inRange = false;
  let inChar = false;
  let pending: [number, number] | null = null;
  for (const rawLine of prepareCMap(doc, font).split("\n")) {
    let line = rawLine.replace(/^[ \t]+|[ \t]+$/g, "");
    if (line === "" || line.startsWith("%")) continue;
    line = line.replaceAll("\t", " ");
    if (line.includes("beginbfrange")) inRange = true;
    else if (line.includes("endbfrange")) inRange = false;
    else if (line.includes("beginbfchar")) inChar = true;
    else if (line.includes("endbfchar")) inChar = false;
    else if (inRange || inChar) {
      // pypdf skips a broken line (ValueError / IndexError) and keeps what it already mapped.
      try {
        if (inRange) pending = parseBfrange(line, state, pending);
        else parseBfchar(line, state);
      } catch (error) {
        if (!(error instanceof PdfReadError || error instanceof UnicodeDecodeError || error instanceof TypeError)) throw error;
        if (error instanceof PdfReadError && error.message.startsWith("Maximum /ToUnicode")) throw error;
      }
    }
  }
  return state;
}

/** `_type1_alternative`: an embedded Type 1 font program's own `/Encoding` vector. */
function type1Alternative(doc: PdfDocument, font: PdfDict, state: CMapState): void {
  const descriptor = doc.item(font, "/FontDescriptor");
  if (!(descriptor instanceof PdfDict)) {
    if (font.has("/FontDescriptor")) throw new PdfReadError("invalid /FontDescriptor");
    return;
  }
  const fontFile = doc.item(descriptor, "/FontFile");
  if (fontFile === undefined || fontFile === null) return;
  if (!(fontFile instanceof PdfStream)) throw new PdfReadError("invalid /FontFile");
  const program = doc.streamData(fontFile);
  const clearEnd = indexOfBytes(program, "eexec\n");
  const clear = latin1(clearEnd < 0 ? program : program.subarray(0, clearEnd));
  const encodingPart = clear.split("/Encoding");
  if (encodingPart.length < 2) return;
  for (const line of encodingPart[1].replaceAll("\r", "\n").split("\n")) {
    if (!line.startsWith("dup")) continue;
    const words = line.split(" ").filter(word => word !== "");
    if (words.length < 3 || (words.length > 3 && words[3] !== "put")) continue;
    if (!/^[\t\n\x0b\x0c\r ]*[+-]?\d+[\t\n\x0b\x0c\r ]*$/.test(words[1])) continue;
    const code = Number(words[1]);
    let value = ADOBE_GLYPHS.get(words[2]);
    if (value === undefined) {
      if (!words[2].startsWith("/uni")) continue;
      const hex = words[2].slice(4);
      if (!/^[+-]?[0-9a-fA-F]+$/.test(hex)) continue;
      value = String.fromCodePoint(Number.parseInt(hex, 16));
    }
    state.map.set(String.fromCharCode(code), value);
    state.codes.push(code);
  }
}

function getEncoding(doc: PdfDocument, font: PdfDict): [FontEncoding, Map<string, string>] {
  const encoding = parseEncoding(doc, font);
  const cmap = parseToUnicode(doc, font);
  if (encoding instanceof Map) {
    // PDF 1.7 §5.9.1: with a ToUnicode CMap the encoding is discarded for the codes it maps.
    for (const code of cmap.codes) if (code <= MAX_SINGLE_BYTE_CODE) encoding.set(code, String.fromCharCode(code));
  }
  return [encoding, cmap.map];
}

function asNumber(doc: PdfDocument, value: PdfValue | undefined): number {
  const resolved = doc.resolve(value);
  if (typeof resolved !== "number") throw new PdfReadError("expected a number");
  return resolved;
}

function collectCidWidths(doc: PdfDocument, descendant: PdfDict, widths: Map<string, number>): void {
  const raw = doc.item(descendant, "/W") ?? [];
  if (!Array.isArray(raw)) throw new PdfReadError("invalid /W");
  let skip = 0;
  let entries = 0;
  for (let index = 0; index < raw.length; index++) {
    if (skip) {
      skip--;
      continue;
    }
    const entry = doc.resolve(raw[index]);
    if (typeof entry !== "number") continue;
    const next = index + 1 < raw.length ? doc.resolve(raw[index + 1]) : undefined;
    if (Array.isArray(next)) {
      const start = Math.trunc(entry);
      if (next.length > MAX_CID_WIDTH_ENTRY_COUNT) throw new PdfReadError("CID width range too large");
      entries += next.length;
      if (entries > MAX_WIDTH_ENTRY_COUNT) throw new PdfReadError("Too many character widths");
      next.forEach((width, offset) => widths.set(String.fromCodePoint(start + offset), asNumber(doc, width)));
      skip = 1;
    } else if (typeof next === "number" && index + 2 < raw.length && typeof doc.resolve(raw[index + 2]) === "number") {
      const start = Math.trunc(entry);
      const stop = Math.trunc(next);
      const width = doc.resolve(raw[index + 2]) as number;
      if (stop + 1 < start) throw new PdfReadError("Invalid CID width range");
      if (stop + 1 - start > MAX_CID_WIDTH_ENTRY_COUNT) throw new PdfReadError("CID width range too large");
      entries += stop - start + 1;
      if (entries > MAX_WIDTH_ENTRY_COUNT) throw new PdfReadError("Too many character widths");
      for (let cid = start; cid <= stop; cid++) widths.set(String.fromCodePoint(cid), width);
      skip = 2;
    }
  }
}

/** The /Flags of a font descriptor, after pypdf's checks while reading it. */
function descriptorFlags(doc: PdfDocument, descriptor: PdfValue | undefined): number {
  if (!(descriptor instanceof PdfDict)) return DEFAULT_FLAGS;
  let fontFile = false;
  for (const key of FONT_FILE_KEYS.filter(candidate => descriptor.has(candidate))) {
    // `descriptor[key].get_object()`: a reference to a missing object fails.
    if (doc.item(descriptor, key) === undefined) throw new PdfReadError(`${key} is missing`);
    if (fontFile) throw new PdfReadError("More than one /FontFile found");
    fontFile = true;
  }
  if (!descriptor.has("/Flags")) return DEFAULT_FLAGS;
  const flags = doc.item(descriptor, "/Flags");
  if (typeof flags !== "number" || !Number.isInteger(flags)) throw new PdfReadError("invalid /Flags");
  return flags;
}

function spaceCharOf(encoding: FontEncoding, characterMap: Map<string, string>): string {
  if (encoding instanceof Map) {
    for (const [code, char] of encoding) if (char === " ") return String.fromCharCode(code);
  }
  for (const [glyph, char] of characterMap) if (char === " ") return glyph;
  return " ";
}

function addDefaultWidth(widths: Map<string, number>, flags: number, spaceChar: string): void {
  if (widths.size === 0) {
    widths.set("default", DEFAULT_WIDTH);
    return;
  }
  const space = widths.get(spaceChar);
  if (space !== undefined && space !== 0) {
    widths.set("default", (flags & FIXED_PITCH) === FIXED_PITCH ? space : Math.trunc(2 * space));
    return;
  }
  const valid = [...widths.values()].filter(width => width > 0);
  widths.set("default", valid.length ? pyFloorDiv(valid.reduce((sum, width) => sum + width, 0), valid.length) : DEFAULT_WIDTH);
}

function spaceWidthOf(widths: Map<string, number>, flags: number, spaceChar: string): number {
  const space = widths.get(spaceChar) ?? 0;
  if (space !== 0) return space;
  const fallback = widths.get("default")!;
  return (flags & FIXED_PITCH) === FIXED_PITCH ? fallback : pyFloorDiv(fallback, 2);
}

/** `font.get(key, "Unknown").removeprefix(...)`: only a name or text string has that method. */
function textEntry(doc: PdfDocument, font: PdfDict, key: string): string {
  if (!font.has(key)) return "Unknown";
  const text = nameOf(doc.item(font, key));
  if (text === undefined) throw new PdfReadError(`${key} is not a name`);
  return text;
}

/** `Font.from_font_resource`. */
export function fontFromResource(doc: PdfDocument, value: PdfValue | undefined): Font {
  if (!(value instanceof PdfDict)) throw new PdfReadError("font resource is not a dictionary");
  const font = value;
  const name = textEntry(doc, font, "/BaseFont").replace(/^\//, "");
  textEntry(doc, font, "/Subtype");
  const subtype = nameOf(doc.item(font, "/Subtype"));
  const [encoding, characterMap] = getEncoding(doc, font);
  const widths = new Map<string, number>();
  let interpretable = true;
  let flags = DEFAULT_FLAGS;
  if (subtype !== undefined && SIMPLE_FONT_SUBTYPES.has(subtype)) {
    if (subtype === "/Type3" && !font.has("/ToUnicode")) {
      const procs = doc.item(font, "/CharProcs");
      interpretable = !(procs instanceof PdfDict) || [...procs.entries.keys()].every(glyph => ADOBE_GLYPHS.has(glyph));
    }
    if (interpretable) {
      const core = CORE_FONT_METRICS.get(name);
      if (font.has("/Widths")) {
        const array = doc.item(font, "/Widths");
        if (!Array.isArray(array)) throw new PdfReadError("invalid /Widths");
        const firstChar = font.has("/FirstChar") ? asNumber(doc, font.get("/FirstChar")) : 0;
        array.forEach((width, index) => widths.set(String.fromCodePoint(index + firstChar), Math.trunc(asNumber(doc, width))));
      } else if (core !== undefined) {
        flags = core.flags;
        if (encoding instanceof Map) {
          for (const [code, char] of encoding) {
            const width = core.characterWidths.get(char);
            if (width !== undefined && char.length > 0 && char !== "default") widths.set(String.fromCharCode(code), width);
          }
        } else {
          for (let code = 0; code <= MAX_SINGLE_BYTE_CODE; code++) {
            const width = core.characterWidths.get(String.fromCharCode(code));
            if (width !== undefined) widths.set(String.fromCharCode(code), width);
          }
        }
      }
      if (font.has("/FontDescriptor")) {
        const descriptor = doc.item(font, "/FontDescriptor");
        if (descriptor instanceof PdfDict && descriptor.has("/MissingWidth")) {
          widths.set("default", asNumber(doc, descriptor.get("/MissingWidth")));
        }
        flags = descriptorFlags(doc, descriptor);
      } else if (font.has("/FontBBox")) {
        flags = DEFAULT_FLAGS;
      }
    }
  } else {
    const descendants = doc.item(font, "/DescendantFonts");
    if (!Array.isArray(descendants)) throw new PdfReadError("missing /DescendantFonts");
    for (const raw of descendants) {
      const descendant = doc.resolve(raw);
      if (!(descendant instanceof PdfDict)) throw new PdfReadError("invalid descendant font");
      collectCidWidths(doc, descendant, widths);
      if (descendant.has("/DW")) widths.set("default", asNumber(doc, descendant.get("/DW")));
      flags = descriptorFlags(doc, doc.item(descendant, "/FontDescriptor"));
    }
  }
  const spaceChar = spaceCharOf(encoding, characterMap);
  if ((widths.get("default") ?? 0) === 0) addDefaultWidth(widths, flags, spaceChar);
  return {
    name, encoding, characterMap, characterWidths: widths,
    spaceWidth: spaceWidthOf(widths, flags, spaceChar), spaceChar, interpretable,
  };
}

/** `Font.get_text_width`. */
export function textWidth(font: Font, text: string): number {
  let width = 0;
  for (const char of text) width += font.characterWidths.get(char) ?? font.characterWidths.get("default")!;
  return width;
}
