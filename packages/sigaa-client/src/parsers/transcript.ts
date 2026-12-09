/**
 * Extract the official CRA value from an academic transcript.
 * Mirrors sigaa/parsers/transcript.py.
 *
 * The PDF entry point keeps the private document in memory and returns only
 * the CRA. Public errors are deliberately static so malformed documents
 * cannot leak transcript text or bytes through exception messages. The CRA is
 * returned as Decimal text (Python's `str(Decimal)`).
 */
import { ParseError } from "../../../core/src/domain/errors.js";
import { PY_WHITESPACE, pyStrip } from "../html/soup.js";
import { PdfDocument, pageLayoutText } from "../pdf/text.js";

/** The transcript is invalid or does not expose an unambiguous CRA. */
export class TranscriptParseError extends ParseError {}

/** The transcript is valid but does not report a CRA yet. */
export class CraUnavailableError extends TranscriptParseError {}

const S = `[${PY_WHITESPACE}]`;
const CRA_LABEL_RE = new RegExp(`(?<![A-Za-z0-9])C(?:${S}|[._-])*R(?:${S}|[._-])*A(?![A-Za-z0-9])`, "giu");
// Python's `\d` is any Unicode decimal digit.
const NUMBER_RE = /(?<![\p{Nd}.,])[-+]?\p{Nd}{1,3}(?:[.,]\p{Nd}+)?(?![\p{Nd}.,])/gu;
const VALUE_DELIMITER_RE = /[:=]/;
const NON_WHITESPACE_RE = new RegExp(`[^${PY_WHITESPACE}]+`, "gu");
const DECIMAL_DIGIT_RE = /\p{Nd}/u;
const MAX_ADJACENT_LINES = 3;
// SIGAA centers the boxed CRA value farther right than its label in the
// layout-extracted text. Neighboring table headers still provide tighter cell
// bounds when they exist.
const MAX_COLUMN_DISTANCE = 40;
const MAX_CRA_INTEGER = 10;
const DIGITS_PER_BLOCK = 10;
// A gap of at least two spaces separates layout-extracted table cells.
const MIN_CELL_GAP = 2;
const UNAVAILABLE = "CRA is not available in transcript";
const PDF_HEADER = "%PDF-";

/** A regex match measured in code points, as Python's string indices are. */
interface Span {
  start: number;
  end: number;
  text: string;
}

function spans(pattern: RegExp, line: string): Span[] {
  return [...line.matchAll(pattern)].map(match => {
    const start = Array.from(line.slice(0, match.index)).length;
    return { start, end: start + Array.from(match[0]).length, text: match[0] };
  });
}

/** The value of a Unicode decimal digit: digits come in aligned blocks of ten. */
function digitValue(char: string): number {
  let code = char.codePointAt(0)!;
  let offset = 0;
  while (offset < DIGITS_PER_BLOCK * DIGITS_PER_BLOCK && DECIMAL_DIGIT_RE.test(String.fromCodePoint(code - 1))) {
    code--;
    offset++;
  }
  return offset % DIGITS_PER_BLOCK;
}

interface DecimalValue {
  negative: boolean;
  integer: string;
  fraction: string | null;
}

/** `Decimal(raw.replace(",", "."))` for a NUMBER_RE match. */
function parseDecimal(raw: string): DecimalValue {
  const sign = raw[0] === "-" || raw[0] === "+" ? raw[0] : "";
  const [integer, fraction] = raw.slice(sign.length).replace(",", ".").split(".");
  const ascii = (digits: string) => Array.from(digits, digit => String(digitValue(digit))).join("");
  return {
    negative: sign === "-",
    integer: ascii(integer).replace(/^0+(?=\d)/, ""),
    fraction: fraction === undefined ? null : ascii(fraction),
  };
}

function decimalText(value: DecimalValue): string {
  return `${value.negative ? "-" : ""}${value.integer}${value.fraction === null ? "" : `.${value.fraction}`}`;
}

function isZero(value: DecimalValue): boolean {
  return /^0+$/.test(value.integer) && /^0*$/.test(value.fraction ?? "");
}

function inRange(value: DecimalValue): boolean {
  if (value.negative && !isZero(value)) return false;
  const integer = Number(value.integer);
  return integer < MAX_CRA_INTEGER || (integer === MAX_CRA_INTEGER && /^0*$/.test(value.fraction ?? ""));
}

function sameNumber(left: DecimalValue, right: DecimalValue): boolean {
  if (isZero(left) || isZero(right)) return isZero(left) && isZero(right);
  const fraction = (value: DecimalValue) => (value.fraction ?? "").replace(/0+$/, "");
  return left.negative === right.negative && left.integer === right.integer && fraction(left) === fraction(right);
}

function isPdfHeader(content: Uint8Array): boolean {
  return content.length >= PDF_HEADER.length
    && Array.from(PDF_HEADER).every((char, index) => content[index] === char.charCodeAt(0));
}

/**
 * Return the transcript's official CRA from PDF bytes.
 *
 * The PDF is validated and parsed directly from memory. The returned value is
 * always between `0.00` and `10.00`, inclusive.
 */
export function parseCraPdf(content: Uint8Array): string {
  if (!(content instanceof Uint8Array)) throw new TypeError("transcript PDF content must be bytes");
  if (!isPdfHeader(content)) throw new TranscriptParseError("transcript content is not a valid PDF");

  const pageText: string[] = [];
  try {
    const reader = new PdfDocument(content);
    if (reader.isEncrypted) throw new TranscriptParseError("encrypted transcripts are not supported");
    if (reader.pages.length === 0) throw new TranscriptParseError("transcript PDF contains no pages");
    for (const page of reader.pages) {
      const text = pageLayoutText(reader, page);
      if (text) pageText.push(text);
    }
  } catch (error) {
    if (error instanceof TranscriptParseError) throw error;
    throw new TranscriptParseError("transcript PDF could not be read");
  }

  if (pageText.length === 0) throw new TranscriptParseError("transcript PDF contains no readable text");
  return parseCraText(pageText.join("\n"));
}

/**
 * Return the CRA associated with a `CRA` label in extracted PDF text.
 *
 * The value may share the label's line or appear up to three lines below it.
 * Bare labels also support a preceding value, while explicit `CRA:` and
 * `CRA =` fields never fall back upward. Comma and dot decimal separators
 * are accepted. Conflicting repeated values fail instead of being guessed.
 */
export function parseCraText(text: string): string {
  if (typeof text !== "string") throw new TypeError("transcript text must be a string");

  const lines = text.normalize("NFKC").replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const labels = lines.flatMap((line, lineIndex) => spans(CRA_LABEL_RE, line).map(label => ({ lineIndex, label })));
  if (labels.length === 0) throw new CraUnavailableError(UNAVAILABLE);

  const values: DecimalValue[] = [];
  for (const { lineIndex, label } of labels) {
    const rawValue = findValueForLabel(lines, lineIndex, label);
    if (rawValue !== null) values.push(parseCraValue(rawValue));
  }
  if (values.length === 0) throw new CraUnavailableError(UNAVAILABLE);

  // Like a Python set of Decimals: equal values collapse onto the first one seen.
  const distinct = values.filter((value, index) => values.findIndex(other => sameNumber(other, value)) === index);
  if (distinct.length !== 1) throw new TranscriptParseError("transcript contains conflicting CRA values");
  return decimalText(distinct[0]);
}

function codePointSlice(line: string, start: number, end?: number): string {
  return Array.from(line).slice(start, end).join("");
}

function findValueForLabel(lines: string[], lineIndex: number, label: Span): string | null {
  const line = lines[lineIndex];
  const columnBounds = labelColumnBounds(line, label);
  const afterLabel = codePointSlice(line, label.end);

  const explicitDelimiter = VALUE_DELIMITER_RE.exec(afterLabel);
  if (explicitDelimiter !== null) {
    const candidate = firstNumber(afterLabel.slice(explicitDelimiter.index + explicitDelimiter[0].length));
    if (candidate !== null) return candidate;
  } else {
    const candidate = firstNumber(afterLabel);
    if (candidate !== null) return candidate;

    const candidatesBefore = spans(NUMBER_RE, codePointSlice(line, 0, label.start));
    if (candidatesBefore.length > 0) return candidatesBefore.at(-1)!.text;
  }

  for (let distance = 1; distance <= MAX_ADJACENT_LINES; distance++) {
    const adjacentIndex = lineIndex + distance;
    if (adjacentIndex < lines.length) {
      const candidate = numberNearestColumn(lines[adjacentIndex], label.start, columnBounds);
      if (candidate !== null) return candidate;
    }
  }

  // `CRA:` and `CRA =` introduce a value on the same line or below. Looking
  // above them can capture an unrelated field such as the current academic
  // period.
  if (explicitDelimiter !== null) return null;

  for (let distance = 1; distance <= MAX_ADJACENT_LINES; distance++) {
    const adjacentIndex = lineIndex - distance;
    if (adjacentIndex >= 0) {
      const candidate = numberNearestColumn(lines[adjacentIndex], label.start, columnBounds);
      if (candidate !== null) return candidate;
    }
  }
  return null;
}

function firstNumber(text: string): string | null {
  return spans(NUMBER_RE, text)[0]?.text ?? null;
}

/** Python's `str.isspace()` on a cell gap that is at least two characters wide. */
function isCellGap(gap: string): boolean {
  return Array.from(gap).length >= MIN_CELL_GAP && pyStrip(gap) === "";
}

type ColumnBounds = [number | null, number | null];

/** Bound an adjacent value to the CRA cell in a layout-extracted table. */
function labelColumnBounds(line: string, label: Span): ColumnBounds {
  const tokens = spans(NON_WHITESPACE_RE, line);
  const previous = [...tokens].reverse().find(token =>
    token.end <= label.start && isCellGap(codePointSlice(line, token.end, label.start)));
  const following = tokens.find(token =>
    token.start >= label.end && isCellGap(codePointSlice(line, label.end, token.start)));
  return [
    previous !== undefined ? (previous.start + label.start) / 2 : null,
    following !== undefined ? (label.start + following.start) / 2 : null,
  ];
}

function numberNearestColumn(line: string, labelColumn: number, [left, right]: ColumnBounds): string | null {
  const matches = spans(NUMBER_RE, line).filter(match =>
    (left === null || match.start >= left)
    && (right === null || match.start < right)
    && Math.abs(match.start - labelColumn) <= MAX_COLUMN_DISTANCE);
  if (matches.length === 0) return null;

  const valid = matches.filter(match => inRange(parseDecimal(match.text)));
  const candidates = valid.length > 0 ? valid : matches;
  const distance = (match: Span) => Math.abs(match.start - labelColumn);
  const nearest = candidates.reduce((best, match) =>
    distance(match) < distance(best) || (distance(match) === distance(best) && match.start < best.start) ? match : best);
  return nearest.text;
}

function parseCraValue(rawValue: string): DecimalValue {
  const value = parseDecimal(rawValue);
  if (!inRange(value)) throw new TranscriptParseError("CRA value is outside the supported range");
  return value;
}
