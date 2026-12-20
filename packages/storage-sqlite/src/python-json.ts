// Several columns hold JSON text that is later compared as a string to decide
// whether something changed (attendance records, turma grade assessments).
// Writing it with Python's json.dumps layout keeps a store shared with the
// Python reference from flagging every row as changed on the first TS sync.

const ITEM_SEPARATOR = ", ";
const KEY_SEPARATOR = ": ";
const NON_ASCII = /[\u007f-￿]/g;

export interface PythonJsonOptions {
  ensureAscii?: boolean;
}

export function pythonJsonDumps(value: unknown, options: PythonJsonOptions = {}): string {
  const ensureAscii = options.ensureAscii ?? true;
  return serialize(value, ensureAscii);
}

function serialize(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return serializeNumber(value);
  if (typeof value === "string") return serializeString(value, ensureAscii);
  if (Array.isArray(value)) {
    return `[${value.map(item => serialize(item, ensureAscii)).join(ITEM_SEPARATOR)}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => `${serializeString(key, ensureAscii)}${KEY_SEPARATOR}${serialize(item, ensureAscii)}`,
    );
    return `{${entries.join(ITEM_SEPARATOR)}}`;
  }
  throw new TypeError(`Object of type ${typeof value} is not JSON serializable`);
}

function serializeNumber(value: number): string {
  if (!Number.isInteger(value)) {
    throw new TypeError("only integers have a Python-identical JSON form");
  }
  return String(value);
}

function serializeString(value: string, ensureAscii: boolean): string {
  const encoded = JSON.stringify(value);
  if (!ensureAscii) return encoded;
  return encoded.replace(NON_ASCII, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
