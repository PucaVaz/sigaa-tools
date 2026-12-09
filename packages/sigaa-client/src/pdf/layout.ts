/**
 * pypdf's layout-mode text extraction (`page.extract_text(extraction_mode=
 * "layout")`, pypdf/_text_extraction/_layout_mode/): text show operations are
 * positioned with the text state, grouped into lines by their rendered y
 * coordinate and laid out on a fixed-width character grid. The CRA search
 * reads columns off that grid, so the spacing rules are ported one to one.
 */
import { type Font, decodeWithCodec, textWidth, unknownFont } from "./font.js";
import {
  ByteStream, EOF, isPdfWhitespace, PdfName, PdfReadError, PdfStreamError, PdfString, type PdfValue, readNonWhitespace, readObject,
} from "./objects.js";
import {
  codePointLength, hasNonWhitespace, pyDiv, pyFloorDiv, pyRound, pyRoundTo, UnicodeDecodeError, utf8Replace, utf8Strict,
} from "./py.js";

const WHITESPACE_LIMIT = 10_000;
const NEWLINE_LIMIT = 1_000;
// A text show starting more than this many space widths left of the previous
// one starts a new group, as text drawn out of order would.
const LAYOUT_NEW_BT_GROUP_SPACE_WIDTHS = 5;
const SCALE_WEIGHT = 1.25;
const FONT_HEIGHT_WEIGHT = 1;
const ORIENTATION_EPSILON = 1e-6;
const SPACE_TX_EPSILON = 1e-6;
const DISPLACEMENT_DIGITS = 3;
const GLYPH_SPACE = 1000;
const PERCENT = 100;
const OPERATOR_LENGTH_LIMIT = 128;
// Control characters U+000E..U+001F become spaces on the fixed-width page.
const CONTROL_CHARACTERS = /[\u000e-\u001f]/g;
const OPERATOR_DELIMITERS = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, ...Array.from("()<>[]{}/%", char => char.charCodeAt(0))]);

type Matrix = number[];

export interface Operation {
  operands: PdfValue[];
  operator: string;
}

const isAlpha = (byte: number) => (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);

/** `ContentStream._parse_content_stream` with string operands kept as bytes. */
export function parseContentStream(data: Uint8Array): Operation[] {
  const stream = new ByteStream(data);
  const operations: Operation[] = [];
  let operands: PdfValue[] = [];
  for (;;) {
    const peek = readNonWhitespace(stream);
    if (peek === EOF) break;
    stream.seek(-1, 1);
    if (isAlpha(peek) || peek === 0x27 || peek === 0x22) {
      const start = stream.tell();
      let end = start;
      while (end < data.length && !OPERATOR_DELIMITERS.has(data[end])) end++;
      if (end - start >= OPERATOR_LENGTH_LIMIT) throw new PdfReadError("operator too long");
      stream.seek(end);
      const operator = String.fromCharCode(...data.subarray(start, end));
      if (operator === "BI") {
        if (operands.length) throw new PdfReadError("assertion failed: operands before BI");
        skipInlineImage(stream);
        operations.push({ operands: [], operator: "INLINE IMAGE" });
      } else {
        operations.push({ operands, operator });
        operands = [];
      }
    } else if (peek === 0x25) {
      let byte = peek;
      while (byte !== 0x0d && byte !== 0x0a && byte !== EOF) byte = stream.readByte();
    } else {
      operands.push(readObject(stream, null, true));
    }
  }
  return operations;
}

const isWhitespaceAt = (data: Uint8Array, index: number) => index < data.length && isPdfWhitespace(data[index]);
const BINARY_PEEK = 10;
const CONTROL_LIMIT = 32;
const MAX_OPERATOR_LENGTH = 3;
const BITS_PER_BYTE = 8;
const GRAY_COLOR_SPACES = new Set(["/I", "/G", "/Indexed", "/DeviceGray"]);

/** `is_followed_by_binary_data`: whether the bytes after an `EI` look like image data, not content. */
function isFollowedByBinaryData(data: Uint8Array, position: number): boolean {
  const peek = data.subarray(position, position + BINARY_PEEK);
  if (peek.length === 0) return false;
  let start: number | null = null;
  let end: number | null = null;
  for (let index = 0; index < peek.length; index++) {
    const byte = peek[index];
    const whitespace = isPdfWhitespace(byte);
    if (byte < CONTROL_LIMIT && !whitespace) return true;
    if (start === null && !whitespace) start = index;
    if (start !== null && whitespace) {
      end = index;
      break;
    }
  }
  if (start === null) return false;
  end ??= BINARY_PEEK;
  const operator = String.fromCharCode(...peek.subarray(start, end));
  if (operator.startsWith("/") && end - start > 1) return false;
  if (/^\d+$/.test(operator.replaceAll(".", ""))) return false;
  return end - start > MAX_OPERATOR_LENGTH;
}

/** `_is_followed_by_closing_operator`: an exact `Q` or `EMC` starting at `index`. */
function isClosingOperator(data: Uint8Array, index: number): boolean {
  if (data[index] === 0x51) return index + 1 >= data.length || isWhitespaceAt(data, index + 1);
  if (data[index] === 0x45) {
    return data[index + 1] === 0x4d && data[index + 2] === 0x43 && (index + 3 >= data.length || isWhitespaceAt(data, index + 3));
  }
  return false;
}

/** `extract_inline_default`: move the stream onto the `E` of the `EI` that ends the image data. */
function extractInlineDefault(stream: ByteStream): void {
  const data = stream.data;
  const start = stream.tell();
  let cursor = start;
  for (;;) {
    const marker = data.indexOf(0x45, cursor);
    if (marker < 0) throw new PdfReadError("Unexpected end of stream.");
    cursor = marker + 1;
    if (data[marker + 1] !== 0x49) continue;
    if (marker + 2 >= data.length) break;
    if (!isPdfWhitespace(data[marker + 2])) continue;
    let next = marker + 2;
    while (isWhitespaceAt(data, next)) next++;
    // EI should be whitespace-delimited; a missing leading delimiter is only
    // tolerated before an exact closing operator.
    const preceded = marker - start > 0 && isPdfWhitespace(data[marker - 1]);
    if (!preceded && !isClosingOperator(data, next)) continue;
    if (isFollowedByBinaryData(data, Math.min(next + 1, data.length))) continue;
    break;
  }
  stream.seek(cursor - 1);
}

/** Read the three bytes after the image data: an `EI` followed by whitespace or the end. */
function atEndImage(stream: ByteStream): boolean {
  const marker = stream.read(3);
  if (marker.length === 3) stream.seek(-1, 1);
  return marker[0] === 0x45 && marker[1] === 0x49 && (marker.length < 3 || isPdfWhitespace(marker[2]));
}

function nameValue(value: PdfValue | undefined): string | undefined {
  if (Array.isArray(value)) return value.length ? nameValue(value[0]) : undefined;
  return value instanceof PdfName ? value.value : undefined;
}

/**
 * Skip a `BI ... ID ... EI` inline image (`_read_inline_image`). Layout mode
 * ignores images, so only where parsing resumes matters: unfiltered samples
 * of a known size are skipped by length, anything else up to its `EI`.
 */
function skipInlineImage(stream: ByteStream): void {
  const settings = new Map<string, PdfValue>();
  for (;;) {
    const token = readNonWhitespace(stream);
    if (token === EOF) throw new PdfReadError("Unexpected end of stream.");
    stream.seek(-1, 1);
    if (token === 0x49) break;
    const key = readObject(stream, null);
    readNonWhitespace(stream);
    stream.seek(-1, 1);
    const value = readObject(stream, null);
    if (key instanceof PdfName) settings.set(key.value, value);
  }
  stream.read(3);
  const start = stream.tell();
  const filter = settings.has("/F") ? settings.get("/F") : settings.get("/Filter");
  if (filter === undefined || nameValue(filter) === undefined) {
    const colorSpace = nameValue(settings.get("/CS")) ?? "";
    let bytesPerSample = -1;
    if (colorSpace.includes("RGB")) bytesPerSample = 3;
    else if (colorSpace.includes("CMYK")) bytesPerSample = 4;
    else {
      const bits = settings.get("/BPC") ?? (GRAY_COLOR_SPACES.has(colorSpace) ? BITS_PER_BYTE : -1);
      if (typeof bits === "number" && bits > 0) bytesPerSample = bits / BITS_PER_BYTE;
      else extractInlineDefault(stream);
    }
    const width = settings.get("/W");
    const height = settings.get("/H");
    if (bytesPerSample > 0 && typeof width === "number" && Number.isInteger(width) && typeof height === "number" && Number.isInteger(height)) {
      stream.read(Math.ceil(width * bytesPerSample) * height);
    } else if (bytesPerSample > 0) {
      extractInlineDefault(stream);
    }
    readNonWhitespace(stream);
    stream.seek(-1, 1);
  } else {
    // pypdf has dedicated scanners per filter; the default scan finds the same EI for well-formed data.
    extractInlineDefault(stream);
  }
  if (atEndImage(stream)) return;
  stream.seek(start);
  extractInlineDefault(stream);
  if (!atEndImage(stream)) throw new PdfStreamError("Could not extract inline image");
}

interface Transform {
  matrix: Matrix;
  isText: boolean;
  isRender: boolean;
}

/** pypdf's `mult`: the product of two affine matrices in PDF's six-number form. */
function mult(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function orient(m: Matrix): number {
  if (m[3] > ORIENTATION_EPSILON) return 0;
  if (m[3] < -ORIENTATION_EPSILON) return 180;
  if (m[1] > 0) return 90;
  return 270;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function toNumber(value: PdfValue | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  throw new PdfReadError("expected a number operand");
}

/** `new_transform(*operands)`: missing positional values keep the identity's. */
function newTransform(operands: PdfValue[], isText = false, isRender = false): Transform {
  if (operands.length > IDENTITY.length) throw new PdfReadError("too many matrix operands");
  const matrix = IDENTITY.map((fallback, index) => (index < operands.length ? toNumber(operands[index]) : fallback));
  return { matrix, isText, isRender };
}

/** One text show operation and the text state it was drawn with (`TextStateParams`). */
class TextStateParams {
  readonly text: string;
  readonly decodedValue: string;
  transform: Matrix;
  readonly tx: number;
  readonly ty: number;
  readonly displacedTx: number;
  readonly spaceTx: number;
  readonly fontHeight: number;
  readonly flipVertical: boolean;
  rotated = false;

  constructor(
    readonly value: Uint8Array | string,
    readonly font: Font,
    readonly fontSize: number,
    readonly Tc: number,
    readonly Tw: number,
    readonly Tz: number,
    readonly Ts: number,
    transform: Matrix,
  ) {
    if (typeof value === "string") {
      this.decodedValue = "";
      this.text = value;
    } else {
      this.decodedValue = decodeValue(value, font);
      let text = "";
      for (const char of this.decodedValue) text += font.characterMap.get(char) ?? char;
      this.text = text;
    }
    this.transform = transform;
    if ([90, 270].includes(orient(this.transform))) {
      this.transform = mult([1, -this.transform[1], -this.transform[2], 1, 0, 0], this.transform);
      this.rotated = true;
    }
    if (orient(this.transform) === 180 && this.transform[0] < -ORIENTATION_EPSILON) {
      this.transform = mult([-1, 0, 0, -1, 0, 0], this.transform);
      this.rotated = true;
    }
    this.displacedTx = mult(this.displacementMatrix(), this.transform)[4];
    this.tx = this.transform[4];
    this.ty = mult([this.fontSize * (this.Tz / PERCENT), 0, 0, this.fontSize, 0, this.Ts], this.transform)[5];
    let spaceTx = pyRoundTo(this.wordTx(font.spaceChar), DISPLACEMENT_DIGITS);
    if (spaceTx < SPACE_TX_EPSILON) {
      // A zero-width space (fine-tuned spacing with TJ offsets) is measured as
      // a TJ offset of one font space width instead.
      spaceTx = pyRoundTo(this.wordTx("", -font.spaceWidth), DISPLACEMENT_DIGITS);
    }
    this.spaceTx = spaceTx;
    this.fontHeight = this.fontSize * Math.sqrt(this.transform[1] ** 2 + this.transform[3] ** 2);
    // Microsoft Word's "publish" output inverts the y axis.
    this.flipVertical = this.transform[3] < -ORIENTATION_EPSILON;
  }

  displacementMatrix(word?: Uint8Array | string, tdOffset = 0): Matrix {
    return [1, 0, 0, 1, this.wordTx(word ?? this.value, tdOffset), 0];
  }

  wordTx(rawWord: Uint8Array | string, tdOffset = 0): number {
    const word = typeof rawWord === "string" ? rawWord : this.decodedValue;
    const spaceChar = this.font.spaceChar;
    let width = 0;
    let length = 0;
    for (const char of word) {
      width += char === spaceChar ? this.font.spaceWidth : textWidth(this.font, char);
      length++;
    }
    const spaces = spaceChar === "" ? length + 1 : word.split(spaceChar).length - 1;
    return (this.fontSize * ((width - tdOffset) / GLYPH_SPACE) + length * this.Tc + spaces * this.Tw) * (this.Tz / PERCENT);
  }
}

/** How TextStateParams decodes string bytes with the font encoding. */
function decodeValue(value: Uint8Array, font: Font): string {
  const encoding = font.encoding;
  try {
    if (typeof encoding === "string") return decodeWithCodec(value, encoding);
    let decoded = "";
    for (const byte of value) decoded += encoding.get(byte) ?? utf8Strict(Uint8Array.of(byte));
    return decoded;
  } catch (error) {
    if (!(error instanceof UnicodeDecodeError)) throw error;
    return utf8Replace(value);
  }
}

/** The cm/Tm/Trm transform stack and text state (`TextStateManager`). */
class TextStateManager {
  // Newest transform first, like the ChainMap pypdf keeps.
  stack: Transform[] = [newTransform([])];
  private readonly qQueue = new Map<number, number>();
  private readonly qDepth = [0];
  // Kept as given: like pypdf, a malformed operand only fails once a text show uses it.
  Tc: PdfValue = 0;
  Tw: PdfValue = 0;
  Tz: PdfValue = 100;
  TL: PdfValue = 0;
  Ts: PdfValue = 0;
  private readonly fontStack: [Font | null, PdfValue | undefined][] = [];
  font: Font | null = null;
  fontSize: PdfValue | undefined = 0;

  setStateParam(operator: string, value: PdfValue | PdfValue[]): void {
    if (!["Tc", "Tz", "Tw", "TL", "Ts"].includes(operator)) return;
    let parameter = value;
    if (Array.isArray(value)) {
      if (value.length === 0) throw new PdfReadError("list index out of range");
      parameter = value[0];
    }
    if (operator === "Tc") this.Tc = parameter;
    else if (operator === "Tz") this.Tz = parameter;
    else if (operator === "Tw") this.Tw = parameter;
    else if (operator === "TL") this.TL = parameter;
    else this.Ts = parameter;
  }

  setFont(font: Font, size: PdfValue | undefined): void {
    if (size === undefined) throw new PdfReadError("list index out of range");
    this.font = font;
    this.fontSize = size;
  }

  /** `-TL`, as the T*, ' and " operators move to the next line. */
  negativeLeading(): number {
    return -toNumber(this.TL);
  }

  textStateParams(value: Uint8Array | string = ""): TextStateParams {
    if (this.font === null) throw new PdfReadError("font not set: is PDF missing a Tf operator?");
    return new TextStateParams(
      value, this.font, toNumber(this.fontSize), toNumber(this.Tc), toNumber(this.Tw), toNumber(this.Tz), toNumber(this.Ts),
      this.effectiveTransform(),
    );
  }

  private pop(): void {
    if (this.stack.length > 1) this.stack = this.stack.slice(1);
    else throw new PdfReadError("transform stack exhausted");
  }

  resetTm(): void {
    while (this.stack[0].isText || this.stack[0].isRender) this.pop();
  }

  resetTrm(): void {
    while (this.stack[0].isRender) this.pop();
  }

  removeQ(): void {
    const saved = this.fontStack.pop();
    if (saved === undefined) throw new PdfReadError("pop from empty list");
    [this.font, this.fontSize] = saved;
    this.resetTm();
    const depth = this.qDepth.pop()!;
    const count = this.qQueue.get(depth) ?? 0;
    this.qQueue.delete(depth);
    this.stack = this.stack.slice(count);
  }

  addQ(): void {
    this.fontStack.push([this.font, this.fontSize]);
    this.qDepth.push(this.qDepth.length);
  }

  addCm(operands: PdfValue[]): void {
    this.resetTm();
    const depth = this.qDepth[this.qDepth.length - 1];
    this.qQueue.set(depth, (this.qQueue.get(depth) ?? 0) + 1);
    this.stack = [newTransform(operands), ...this.stack];
  }

  private static complete(operands: PdfValue[]): PdfValue[] {
    return operands.length === 2 ? [1, 0, 0, 1, ...operands] : operands;
  }

  addTm(operands: PdfValue[]): void {
    this.stack = [newTransform(TextStateManager.complete(operands), true), ...this.stack];
  }

  addTrm(operands: PdfValue[]): void {
    this.stack = [newTransform(TextStateManager.complete(operands), true, true), ...this.stack];
  }

  effectiveTransform(): Matrix {
    let transform = this.stack[0].matrix;
    for (const parent of this.stack.slice(1)) transform = mult(transform, parent.matrix);
    return transform;
  }
}

/** A line of text drawn within one BT/ET pair (pypdf's BTGroup). */
interface BTGroup {
  tx: number;
  ty: number;
  fontSize: number;
  fontHeight: number;
  text: string;
  displacedTx: number;
  flipSort: 1 | -1;
}

function btGroup(params: TextStateParams, text: string, displacedTx: number): BTGroup {
  return {
    tx: params.tx, ty: params.ty, fontSize: params.fontSize, fontHeight: params.fontHeight, text, displacedTx,
    flipSort: params.flipVertical ? -1 : 1,
  };
}

class OperationCursor {
  private index = 0;

  constructor(private readonly operations: Operation[]) {}

  next(): Operation | undefined {
    return this.operations[this.index++];
  }
}

function resolveFont(fonts: Map<string, Font>, name: PdfValue | undefined): Font {
  const key = name instanceof PdfName ? name.value : undefined;
  return (key !== undefined ? fonts.get(key) : undefined) ?? unknownFont();
}

function textOperand(value: PdfValue | undefined): Uint8Array | string {
  if (value instanceof PdfString) return value.bytes;
  if (value === undefined) throw new PdfReadError("list index out of range");
  throw new PdfReadError("text operand is not a string");
}

/** The groups of one BT/ET pair once its ET arrives (the `op == b"ET"` branch). */
function groupTextShows(tjOps: TextStateParams[]): BTGroup[] {
  const groups: BTGroup[] = [];
  let text = "";
  let btIndex = 0;
  let lastDisplacedTx = tjOps[0].displacedTx;
  let lastTy = tjOps[0].ty;
  tjOps.forEach((tj, index) => {
    if (tj.rotated || !tj.font.interpretable) return;
    // A y offset beyond the font height starts a new line.
    if (Math.abs(tj.ty - lastTy) > tj.fontHeight) {
      if (hasNonWhitespace(text)) groups.push(btGroup(tjOps[btIndex], text, lastDisplacedTx));
      btIndex = index;
      text = "";
    }
    if (lastDisplacedTx - tj.tx > tj.spaceTx * LAYOUT_NEW_BT_GROUP_SPACE_WIDTHS) {
      if (hasNonWhitespace(text)) groups.push(btGroup(tjOps[btIndex], text, lastDisplacedTx));
      btIndex = index;
      lastDisplacedTx = tj.displacedTx;
      text = "";
    }
    // Spaces come from the gap after the previous show; the first show of a
    // group is positioned by fixed_width_page instead.
    const excessTx = pyRoundTo(tj.tx - lastDisplacedTx, DISPLACEMENT_DIGITS) * (index !== btIndex ? 1 : 0);
    let spaces = excessTx > 0 ? pyRound(pyDiv(excessTx, tj.spaceTx)) : 0;
    if (spaces > WHITESPACE_LIMIT) spaces = WHITESPACE_LIMIT;
    lastTy = tj.ty;
    text = `${text}${" ".repeat(spaces)}${tj.text}`;
    lastDisplacedTx = tj.displacedTx;
  });
  if (text) groups.push(btGroup(tjOps[btIndex], text, lastDisplacedTx));
  return groups;
}

/** `recurse_to_target_op`: walk operators until the Q or ET that closes this level. */
function recurseToTargetOp(
  ops: OperationCursor, state: TextStateManager, endTarget: "Q" | "ET", fonts: Map<string, Font>,
): [BTGroup[], TextStateParams[]] {
  const groups: BTGroup[] = [];
  const tjOps: TextStateParams[] = [];
  if (endTarget === "Q") state.addQ();
  for (let operation = ops.next(); operation !== undefined; operation = ops.next()) {
    const { operator } = operation;
    let { operands } = operation;
    if (operator === endTarget) {
      if (operator === "Q") state.removeQ();
      if (operator === "ET") {
        if (tjOps.length === 0) return [groups, tjOps];
        groups.push(...groupTextShows(tjOps));
        state.resetTm();
      }
      return [groups, tjOps];
    }
    if (operator === "q" || operator === "BT") {
      const [nestedGroups, nestedTjs] = recurseToTargetOp(ops, state, operator === "q" ? "Q" : "ET", fonts);
      groups.push(...nestedGroups);
      tjOps.push(...nestedTjs);
    } else if (operator === "cm") {
      state.addCm(operands);
    } else if (operator === "Tj") {
      tjOps.push(state.textStateParams(textOperand(operands[0])));
    } else if (operator === "TJ") {
      let tj = state.textStateParams();
      const items = operands[0];
      if (!Array.isArray(items)) throw new PdfReadError("TJ operand is not an array");
      for (const item of items) {
        if (item instanceof PdfString) {
          tj = state.textStateParams(item.bytes);
          tjOps.push(tj);
        } else {
          state.addTrm(tj.displacementMatrix(undefined, toNumber(item)));
        }
      }
    } else if (operator === "'") {
      state.resetTrm();
      state.addTm([0, state.negativeLeading()]);
      tjOps.push(state.textStateParams(textOperand(operands[0])));
    } else if (operator === "\"") {
      state.resetTrm();
      if (operands.length < 2) throw new PdfReadError("list index out of range");
      state.setStateParam("Tw", operands[0]);
      state.setStateParam("Tc", operands[1]);
      state.addTm([0, state.negativeLeading()]);
      tjOps.push(state.textStateParams(textOperand(operands[2])));
    } else if (operator === "Td" || operator === "Tm" || operator === "TD" || operator === "T*") {
      state.resetTrm();
      if (operator === "Tm") state.resetTm();
      else if (operator === "TD") state.setStateParam("TL", -toNumber(operands[1]));
      else if (operator === "T*") operands = [0, state.negativeLeading()];
      state.addTm(operands);
    } else if (operator === "Tf") {
      state.setFont(resolveFont(fonts, operands[0]), operands[1]);
    } else {
      state.setStateParam(operator, operands);
    }
  }
  // Unbalanced operators: pypdf keeps the groups closed so far and drops the rest.
  return [groups, tjOps];
}

/** `text_show_operations`: every BT/ET group, sorted top to bottom and left-aligned at x = 0. */
function textShowOperations(operations: Operation[], fonts: Map<string, Font>): BTGroup[] {
  const ops = new OperationCursor(operations);
  const state = new TextStateManager();
  const groups: BTGroup[] = [];
  for (let operation = ops.next(); operation !== undefined; operation = ops.next()) {
    const { operator, operands } = operation;
    if (operator === "BT" || operator === "q") {
      groups.push(...recurseToTargetOp(ops, state, operator === "BT" ? "ET" : "Q", fonts)[0]);
    } else if (operator === "Tf") {
      state.setFont(resolveFont(fonts, operands[0]), operands[1]);
    } else {
      state.setStateParam(operator, operands);
    }
  }
  const minX = groups.reduce((min, group) => Math.min(min, group.tx), Number.POSITIVE_INFINITY);
  const shift = groups.length ? minX : 0;
  return [...groups]
    .sort((left, right) => {
      const leftKey = left.ty * left.flipSort;
      const rightKey = right.ty * right.flipSort;
      if (leftKey !== rightKey) return rightKey - leftKey;
      return left.tx - right.tx;
    })
    .map(group => ({ ...group, tx: group.tx - shift, displacedTx: group.displacedTx - shift }));
}

const byTx = (left: BTGroup, right: BTGroup) => left.tx - right.tx;

function textColumns(groups: BTGroup[]): Set<number> {
  return new Set(groups.filter(group => hasNonWhitespace(group.text)).map(group => Math.trunc(group.tx)));
}

/** `y_coordinate_groups`: lines keyed by truncated y, merging lines closer than a font height. */
function yCoordinateGroups(groups: BTGroup[]): Map<number, BTGroup[]> {
  const lines = new Map<number, BTGroup[]>();
  let currentKey: number | null = null;
  let current: BTGroup[] = [];
  const flush = () => {
    if (currentKey !== null) lines.set(currentKey, [...current].sort(byTx));
  };
  for (const group of groups) {
    const key = Math.trunc(group.ty * group.flipSort);
    if (key !== currentKey) {
      flush();
      currentKey = key;
      current = [];
    }
    current.push(group);
  }
  flush();
  const keys = [...lines.keys()];
  let lastTy = keys[0];
  let lastTxs = textColumns(lines.get(lastTy)!);
  for (const ty of keys.slice(1)) {
    const fontHeight = Math.min(lines.get(ty)![0].fontHeight, lines.get(lastTy)![0].fontHeight);
    const txs = textColumns(lines.get(ty)!);
    // Lines drawn at the same x position are never merged.
    const noTextOverlap = ![...txs].some(tx => lastTxs.has(tx));
    if (noTextOverlap && Math.abs(ty - lastTy) < fontHeight) {
      const merged = [...lines.get(ty)!, ...lines.get(lastTy)!].sort(byTx);
      lines.delete(ty);
      lines.set(lastTy, merged);
      for (const tx of txs) lastTxs.add(tx);
    } else {
      lastTy = ty;
      lastTxs = txs;
    }
  }
  return lines;
}

/** `fixed_char_width`: average character width, weighted by each group's length. */
function fixedCharWidth(groups: BTGroup[]): number {
  let weighted = 0;
  let total = 0;
  for (const group of groups) {
    const length = codePointLength(group.text) * SCALE_WEIGHT;
    weighted += ((group.displacedTx - group.tx) / length) * length;
    total += length;
  }
  return weighted / total;
}

function rstrip(text: string): string {
  let end = text.length;
  while (end > 0 && !hasNonWhitespace(text[end - 1])) end--;
  return text.slice(0, end);
}

/** `fixed_width_page`: each line's groups placed at `tx // char_width` columns. */
function fixedWidthPage(lines: Map<number, BTGroup[]>, charWidth: number): string {
  const output: string[] = [];
  let lastY = 0;
  for (const [y, groups] of lines) {
    if (output.length) {
      const fontHeight = groups[0].fontHeight;
      let blankLines = fontHeight === 0 ? 0 : Math.trunc(Math.abs(y - lastY) / (fontHeight * FONT_HEIGHT_WEIGHT)) - 1;
      if (blankLines > NEWLINE_LIMIT) blankLines = NEWLINE_LIMIT;
      for (let count = 0; count < blankLines; count++) output.push("");
    }
    let line = "";
    let length = 0;
    let lastDisplaced = 0;
    for (const group of groups) {
      const offset = Math.trunc(pyFloorDiv(group.tx, charWidth));
      let needed = offset - length;
      if (needed > 0 && Math.ceil(lastDisplaced) < Math.trunc(group.tx)) {
        if (needed > WHITESPACE_LIMIT) needed = WHITESPACE_LIMIT;
        line += " ".repeat(needed);
        length += needed;
      }
      const text = group.text.replace(CONTROL_CHARACTERS, " ");
      line += text;
      length += codePointLength(text);
      lastDisplaced = group.displacedTx;
    }
    const fullLine = rstrip(line);
    if (hasNonWhitespace(fullLine) || output.length) output.push(fullLine);
    lastY = y;
  }
  return output.join("\n");
}

/** `PageObject._layout_mode_text` with pypdf's defaults. */
export function layoutText(operations: Operation[], fonts: Map<string, Font>): string {
  const groups = textShowOperations(operations, fonts);
  if (groups.length === 0) return "";
  return fixedWidthPage(yCoordinateGroups(groups), fixedCharWidth(groups));
}
