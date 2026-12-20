/**
 * Stream filters, ported from pypdf's `filters.decode_stream_data`. Only the
 * filters that carry text are decoded; image filters pass their data through
 * as pypdf does, and anything else fails like pypdf's NotImplementedError.
 */
import { constants, inflateSync, unzipSync } from "node:zlib";

import { PdfDict, PdfName, PdfReadError, PdfRef, type PdfStream, type PdfValue } from "./objects.js";

type Resolve = (value: PdfValue | undefined) => PdfValue | undefined;

// pypdf first cuts up to this many bytes off a damaged stream's tail, a known
// fault of early Adobe Distiller / Pitstop output.
const MAX_TAIL_CUT_OFF_BYTES = 8;
const PNG_PREDICTORS_FIRST = 10;
const PNG_PREDICTORS_LAST = 15;
const TIFF_PREDICTOR = 2;
const NO_PREDICTOR = 1;
const BYTE = 256;
const BITS_PER_BYTE = 8;
const MAX_COLORS = 16;
const MAX_BITS_PER_COMPONENT = 16;
const ASCII85_GROUP = 5;
const ASCII85_BASE = 85;
const ASCII85_FIRST = 0x21;
const ASCII85_LAST = 0x75;
const ASCII85_ZERO_GROUP = 0x7a;
const RUN_LENGTH_EOD = 128;
const RUN_LENGTH_REPEAT_BASE = 257;
// PDF whitespace as pypdf strips it (`WHITESPACES_AS_BYTES`).
const PDF_WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
// `bytes.split()` separators: ASCII whitespace.
const ASCII_WHITESPACE = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);

class NotImplementedFilterError extends Error {
  override name = "NotImplementedError";
}

function inflatePartial(data: Uint8Array, detectHeader: boolean): Uint8Array {
  // Python's zlib.decompressobj() returns what it decoded from a truncated
  // stream instead of failing; a sync flush makes Node do the same.
  const options = { finishFlush: constants.Z_SYNC_FLUSH };
  return detectHeader ? unzipSync(data, options) : inflateSync(data, options);
}

/** pypdf's `decompress`: zlib, then a few tail cuts, then whatever a header-detecting inflater decodes. */
export function decompress(data: Uint8Array): Uint8Array {
  try {
    return inflatePartial(data, false);
  } catch {
    for (let cut = 1; cut < Math.min(MAX_TAIL_CUT_OFF_BYTES + 1, data.length); cut++) {
      try {
        return inflatePartial(data.subarray(0, data.length - cut), false);
      } catch {
        // try a shorter tail
      }
    }
  }
  // pypdf feeds the rest byte by byte and keeps the output decoded before the
  // first error: the longest prefix that still inflates.
  let good = 0;
  let output: Uint8Array = new Uint8Array(0);
  let low = 1;
  let high = data.length;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    try {
      output = inflatePartial(data.subarray(0, middle), true);
      good = middle;
      low = middle + 1;
    } catch {
      high = middle - 1;
    }
  }
  return good === 0 ? new Uint8Array(0) : inflatePartial(data.subarray(0, good), true);
}

function positiveInteger(params: PdfDict, key: string, fallback: number, resolve: Resolve): number {
  const value = resolve(params.get(key)) ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new PdfReadError(`Expected positive number for ${key}`);
  }
  return value;
}

function decodePngPrediction(input: Uint8Array, columns: number, rowLength: number): Uint8Array {
  let data = input;
  const remainder = data.length % rowLength;
  if (remainder !== 0) {
    const padded = new Uint8Array(data.length + rowLength - remainder);
    padded.set(data);
    data = padded;
  }
  const output: number[] = [];
  let previous = new Uint8Array(rowLength);
  const bpp = Math.floor((rowLength - 1) / columns);
  for (let row = 0; row < data.length; row += rowLength) {
    const current = Uint8Array.from(data.subarray(row, row + rowLength));
    const filter = current[0];
    if (filter === 1) {
      for (let index = bpp + 1; index < rowLength; index++) current[index] = (current[index] + current[index - bpp]) % BYTE;
    } else if (filter === 2) {
      for (let index = 1; index < rowLength; index++) current[index] = (current[index] + previous[index]) % BYTE;
    } else if (filter === 3) {
      for (let index = 1; index < bpp + 1; index++) current[index] = (current[index] + Math.floor(previous[index] / 2)) % BYTE;
      for (let index = bpp + 1; index < rowLength; index++) {
        current[index] = (current[index] + Math.floor((current[index - bpp] + previous[index]) / 2)) % BYTE;
      }
    } else if (filter === 4) {
      for (let index = 1; index < bpp + 1; index++) current[index] = (current[index] + previous[index]) % BYTE;
      for (let index = bpp + 1; index < rowLength; index++) {
        const left = current[index - bpp];
        const up = previous[index];
        const upLeft = previous[index - bpp];
        const estimate = left + up - upLeft;
        const distLeft = Math.abs(estimate - left);
        const distUp = Math.abs(estimate - up);
        const distUpLeft = Math.abs(estimate - upLeft);
        const paeth = distLeft <= distUp && distLeft <= distUpLeft ? left : distUp <= distUpLeft ? up : upLeft;
        current[index] = (current[index] + paeth) % BYTE;
      }
    } else if (filter !== 0) {
      throw new PdfReadError("Unsupported PNG filter");
    }
    previous = current;
    for (let index = 1; index < current.length; index++) output.push(current[index]);
  }
  return Uint8Array.from(output);
}

function flateDecode(data: Uint8Array, rawParams: PdfValue | undefined, resolve: Resolve): Uint8Array {
  let decoded = decompress(data);
  const resolved = resolve(rawParams);
  const params = resolved instanceof PdfDict ? resolved : new PdfDict();
  const predictor = resolve(params.get("/Predictor")) ?? NO_PREDICTOR;
  if (predictor === NO_PREDICTOR) return decoded;
  const columns = positiveInteger(params, "/Columns", 1, resolve);
  const colors = positiveInteger(params, "/Colors", 1, resolve);
  if (colors > MAX_COLORS) throw new PdfReadError("Color value exceeds limit");
  const bitsPerComponent = positiveInteger(params, "/BitsPerComponent", BITS_PER_BYTE, resolve);
  if (bitsPerComponent > MAX_BITS_PER_COMPONENT) throw new PdfReadError("More than 16 bits per component");
  let rowLength = Math.ceil((columns * colors * bitsPerComponent) / BITS_PER_BYTE) + 1;
  if (predictor === TIFF_PREDICTOR) {
    rowLength -= 1;
    const bpp = Math.floor(rowLength / columns);
    decoded = Uint8Array.from(decoded);
    for (let index = 0; index < decoded.length; index++) {
      if (index % rowLength >= bpp) decoded[index] = (decoded[index] + decoded[index - bpp]) % BYTE;
    }
    return decoded;
  }
  if (typeof predictor === "number" && predictor >= PNG_PREDICTORS_FIRST && predictor <= PNG_PREDICTORS_LAST) {
    return decodePngPrediction(decoded, columns, rowLength);
  }
  throw new PdfReadError("Unsupported flatedecode predictor");
}

function asciiHexDecode(data: Uint8Array): Uint8Array {
  const end = data.indexOf(0x3e);
  const hex = Array.from(end < 0 ? data : data.subarray(0, end)).filter(byte => !ASCII_WHITESPACE.has(byte));
  if (hex.length % 2 === 1) hex.push(0x30);
  const text = String.fromCharCode(...hex);
  if (!/^[0-9a-fA-F]*$/.test(text)) throw new PdfReadError("Invalid ASCIIHexDecode data");
  return Uint8Array.from(text.match(/../g) ?? [], pair => Number.parseInt(pair, 16));
}

function stripBytes(data: Uint8Array, set: Set<number>, left = true): Uint8Array {
  let start = 0;
  let end = data.length;
  while (left && start < end && set.has(data[start])) start++;
  while (end > start && set.has(data[end - 1])) end--;
  return data.subarray(start, end);
}

/** Python's `base64.a85decode(data, adobe=..., ignorechars=whitespace)`. */
function a85decode(input: Uint8Array, adobe: boolean): Uint8Array {
  let data = input;
  if (adobe) {
    const text = String.fromCharCode(...data.subarray(Math.max(data.length - 2, 0)));
    if (text !== "~>") throw new PdfReadError("Ascii85 encoded byte sequences must end with b'~>'");
    data = data[0] === 0x3c && data[1] === 0x7e ? data.subarray(2, data.length - 2) : data.subarray(0, data.length - 2);
  }
  const output: number[] = [];
  let group: number[] = [];
  const flush = (values: number[]) => {
    let accumulator = 0;
    for (const value of values) accumulator = accumulator * ASCII85_BASE + (value - ASCII85_FIRST);
    if (accumulator > 0xffffffff) throw new PdfReadError("Ascii85 overflow");
    return [accumulator >>> 24, (accumulator >>> 16) & 0xff, (accumulator >>> 8) & 0xff, accumulator & 0xff];
  };
  for (const byte of data) {
    if (byte >= ASCII85_FIRST && byte <= ASCII85_LAST) {
      group.push(byte);
      if (group.length === ASCII85_GROUP) {
        output.push(...flush(group));
        group = [];
      }
    } else if (byte === ASCII85_ZERO_GROUP) {
      if (group.length) throw new PdfReadError("z inside Ascii85 5-tuple");
      output.push(0, 0, 0, 0);
    } else if (!PDF_WHITESPACE.has(byte)) {
      throw new PdfReadError("Non-Ascii85 digit found");
    }
  }
  if (group.length) {
    const padding = ASCII85_GROUP - group.length;
    output.push(...flush([...group, ...Array<number>(padding).fill(ASCII85_LAST)]).slice(0, 4 - padding));
  }
  return Uint8Array.from(output);
}

function ascii85Decode(input: Uint8Array): Uint8Array {
  let data = stripBytes(input, PDF_WHITESPACE);
  if (data.length > 2 && data[data.length - 1] === 0x3e) {
    data = Uint8Array.from([...stripBytes(data.subarray(0, data.length - 1), PDF_WHITESPACE, false), 0x3e]);
  }
  try {
    return a85decode(data, true);
  } catch (error) {
    if ((error as Error).message === "Ascii85 encoded byte sequences must end with b'~>'") return a85decode(data, false);
    throw error;
  }
}

function runLengthDecode(data: Uint8Array): Uint8Array {
  const output: number[] = [];
  let index = 0;
  while (index < data.length) {
    const length = data[index++];
    if (length === RUN_LENGTH_EOD) break;
    if (length < RUN_LENGTH_EOD) {
      output.push(...data.subarray(index, index + length + 1));
      index += length + 1;
    } else {
      output.push(...Array<number>(RUN_LENGTH_REPEAT_BASE - length).fill(data[index]));
      index++;
    }
  }
  return Uint8Array.from(output);
}

const PASS_THROUGH = new Set(["/DCTDecode", "/DCT", "/JPXDecode"]);

/** `decode_stream_data`: apply each filter with its parameters, zipped like Python's `zip`. */
export function decodeStreamData(stream: PdfStream, resolve: Resolve): Uint8Array {
  const rawFilters = resolve(stream.get("/Filter"));
  const filters: (PdfValue | undefined)[] = Array.isArray(rawFilters) ? rawFilters : [rawFilters ?? undefined];
  if (rawFilters === undefined) filters.length = 0;
  const rawParams = stream.get("/DecodeParms");
  const params: (PdfValue | undefined)[] = rawParams === undefined
    ? filters.map(() => new PdfDict())
    : Array.isArray(rawParams) ? rawParams : [rawParams];
  let data = stream.data;
  if (data.length === 0) return data;
  const count = Math.min(filters.length, params.length);
  for (let index = 0; index < count; index++) {
    const filter = filters[index];
    const name = filter instanceof PdfName ? filter.value : null;
    const param = params[index] === null ? new PdfDict() : params[index];
    if (name === "/ASCIIHexDecode" || name === "/AHx") data = asciiHexDecode(data);
    else if (name === "/ASCII85Decode" || name === "/A85") data = ascii85Decode(data);
    else if (name === "/FlateDecode" || name === "/Fl") data = flateDecode(data, param instanceof PdfRef ? resolve(param) : param, resolve);
    else if (name === "/RunLengthDecode" || name === "/RL") data = runLengthDecode(data);
    else if (name !== null && PASS_THROUGH.has(name)) continue;
    else if (name === "/Crypt") {
      const crypt = resolve(param);
      if (crypt instanceof PdfDict && (crypt.has("/Name") || crypt.has("/Type"))) {
        throw new NotImplementedFilterError("/Crypt filter with /Name or /Type not supported yet");
      }
    } else throw new NotImplementedFilterError("Unsupported filter");
  }
  return data;
}
