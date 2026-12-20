/**
 * Python numeric and codec behaviors the pypdf port depends on. Layout-mode
 * columns come from `round()`, `int()` and `//` on floats, so JavaScript's
 * Math.round (half up) or truncating division would shift text by a column.
 */

import { PY_WHITESPACE } from "../html/soup.js";

const NON_WHITESPACE = new RegExp(`[^${PY_WHITESPACE}]`, "u");
const MANTISSA_BITS = 52n;
const EXPONENT_MASK = 0x7ffn;
const EXPONENT_BIAS = 1075n;
const HALF_EVEN_TIE = 0n;

/** Python's `round(value)`: the nearest integer, ties to even. */
export function pyRound(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction > 0.5) return floor + 1;
  if (fraction < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** `value` as an exact decimal: `digits / 10 ** scale`. Every finite double is one. */
function exactDecimal(value: number): { negative: boolean; digits: bigint; scale: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = bits >> 63n === 1n;
  const biased = (bits >> MANTISSA_BITS) & EXPONENT_MASK;
  const fraction = bits & ((1n << MANTISSA_BITS) - 1n);
  const mantissa = biased === 0n ? fraction : fraction | (1n << MANTISSA_BITS);
  const exponent = (biased === 0n ? 1n : biased) - EXPONENT_BIAS;
  if (exponent >= 0n) return { negative, digits: mantissa << exponent, scale: 0 };
  return { negative, digits: mantissa * 5n ** -exponent, scale: Number(-exponent) };
}

/** Python's `round(value, ndigits)`: correctly rounded on the exact binary value, ties to even. */
export function pyRoundTo(value: number, ndigits: number): number {
  if (!Number.isFinite(value)) return value;
  const { negative, digits, scale } = exactDecimal(value);
  if (scale <= ndigits) return value;
  const divisor = 10n ** BigInt(scale - ndigits);
  let quotient = digits / divisor;
  const twiceRemainder = (digits % divisor) * 2n;
  if (twiceRemainder > divisor || (twiceRemainder === divisor && quotient % 2n !== HALF_EVEN_TIE)) quotient += 1n;
  return Number(`${negative ? "-" : ""}${quotient}e-${ndigits}`);
}

export class ZeroDivisionError extends Error {
  override name = "ZeroDivisionError";
}

/**
 * Python's float `//` (CPython's float_floor_div): computed from the exact
 * `fmod` remainder, so `1 // 0.1` is 9 where `Math.floor(1 / 0.1)` is 10.
 */
export function pyFloorDiv(dividend: number, divisor: number): number {
  if (divisor === 0) throw new ZeroDivisionError("float floor division by zero");
  let mod = dividend % divisor;
  let div = (dividend - mod) / divisor;
  if (mod && divisor < 0 !== mod < 0) {
    mod += divisor;
    div -= 1;
  }
  if (!div) return Math.sign(dividend / divisor) < 0 || Object.is(dividend / divisor, -0) ? -0 : 0;
  let floor = Math.floor(div);
  if (div - floor > 0.5) floor += 1;
  return floor;
}

/** Python's `/`, which raises instead of returning Infinity. */
export function pyDiv(dividend: number, divisor: number): number {
  if (divisor === 0) throw new ZeroDivisionError("float division by zero");
  return dividend / divisor;
}

export class UnicodeDecodeError extends Error {
  override name = "UnicodeDecodeError";
}

/** `bytes.decode("latin-1")`, which is also what Python's `charmap` codec does without a table. */
export function latin1(data: Uint8Array): string {
  let text = "";
  for (const byte of data) text += String.fromCharCode(byte);
  return text;
}

/** `bytes.decode("utf-16-be", "surrogatepass")`: lone surrogates survive, odd lengths fail. */
export function utf16be(data: Uint8Array): string {
  if (data.length % 2 !== 0) throw new UnicodeDecodeError("truncated data");
  let text = "";
  for (let index = 0; index < data.length; index += 2) text += String.fromCharCode((data[index] << 8) | data[index + 1]);
  return text;
}

const UTF8_REPLACE = new TextDecoder("utf-8", { ignoreBOM: true });
const UTF8_STRICT = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

/** `bytes.decode("utf-8", "replace")`. */
export function utf8Replace(data: Uint8Array): string {
  return UTF8_REPLACE.decode(data);
}

/** `bytes.decode("utf-8")`. */
export function utf8Strict(data: Uint8Array): string {
  try {
    return UTF8_STRICT.decode(data);
  } catch {
    throw new UnicodeDecodeError("invalid utf-8");
  }
}

/** Python's `str.strip()` emptiness test: is anything left but Unicode whitespace? */
export function hasNonWhitespace(text: string): boolean {
  return NON_WHITESPACE.test(text);
}

/** Python's `len(str)`, which counts code points. */
export function codePointLength(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return length;
}
