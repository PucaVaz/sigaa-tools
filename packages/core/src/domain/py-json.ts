// Python's JSON text and float formatting for the CLI and MCP outputs that the
// reference prints with json.dumps(..., indent=N) or pydantic's to_json(indent=2).
// The layout equals JSON.stringify's with an indent; the difference is floats:
// Python writes 8.0 where JavaScript writes 8, so a value that is a Python
// float is wrapped in PyFloat by the code that builds the dict.

const NON_ASCII = /[\u007f-￿]/g;
const FIXED_EXPANSION_DIGITS = 100;

/** A number the reference holds as a Python float. */
export class PyFloat {
  constructor(readonly value: number) {}
}

/** repr(float) for the finite values these outputs carry. */
export function pyFloatRepr(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  const text = String(value);
  if (/[.e]/.test(text)) return text.replace(/e([+-])(\d)$/, "e$10$2");
  return `${text}.0`;
}

export interface PyJsonOptions {
  indent?: number | null;
  ensureAscii?: boolean;
}

/** json.dumps(value, indent=indent, ensure_ascii=ensureAscii). */
export function pyJsonDumps(value: unknown, { indent = null, ensureAscii = true }: PyJsonOptions = {}): string {
  return serialize(value, indent, ensureAscii, 0);
}

function serialize(value: unknown, indent: number | null, ensureAscii: boolean, depth: number): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : pyFloatRepr(value);
  if (typeof value === "string") return serializeString(value, ensureAscii);
  const items: string[] = Array.isArray(value)
    ? value.map(item => serialize(item, indent, ensureAscii, depth + 1))
    : Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => `${serializeString(key, ensureAscii)}: ${serialize(item, indent, ensureAscii, depth + 1)}`,
    );
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (!items.length) return `${open}${close}`;
  if (indent === null) return `${open}${items.join(", ")}${close}`;
  const inner = "\n" + " ".repeat(indent * (depth + 1));
  const outer = "\n" + " ".repeat(indent * depth);
  return `${open}${inner}${items.join(`,${inner}`)}${outer}${close}`;
}

function serializeString(value: string, ensureAscii: boolean): string {
  const encoded = JSON.stringify(value);
  if (!ensureAscii) return encoded;
  return encoded.replace(NON_ASCII, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * f"{value:.{digits}f}": the exact binary value rounded half to even.
 *
 * Number.toFixed rounds an exact tie up (0.125 -> "0.13"); Python gives "0.12".
 */
export function pyFormatFixed(value: number, digits: number): string {
  const rounded = value.toFixed(digits);
  const exact = Math.abs(value).toFixed(FIXED_EXPANSION_DIGITS);
  const point = exact.indexOf(".");
  const rest = exact.slice(point + 1 + digits);
  if (!/^50*$/.test(rest)) return rounded;
  const kept = exact.slice(0, point + 1 + digits).replace(".", "");
  const lastDigit = Number(kept[kept.length - 1]);
  if (lastDigit % 2 === 1) return rounded;
  const truncated = (Math.sign(value) < 0 ? "-" : "") + exact.slice(0, digits ? point + 1 + digits : point);
  return truncated;
}
