import { pyRepr } from "../../core/src/domain/python.js";
import type { ToolArgs, ToolParam, ToolSpec } from "./tool-registry.js";

// Match the lax JSON argument validation of the reference's Pydantic 2.13
// models. Do this before invoking a handler, including handlers that write.
const TRUE_VALUES = new Set(["1", "true", "t", "on", "yes", "y"]);
const FALSE_VALUES = new Set(["0", "false", "f", "off", "no", "n"]);
const INTEGER = /^[+-]?[0-9]+(?:_[0-9]+)*(?:\.0+)?$/;
const ERROR_URL = "https://errors.pydantic.dev/2.13/v/";

function typeName(value: unknown): string {
  if (value === null) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  return "dict";
}

function repr(value: unknown): string {
  if (value === null) return "None";
  if (typeof value === "string") return pyRepr(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return `[${value.map(repr).join(", ")}]`;
  return `{${Object.entries(value as ToolArgs).map(([key, item]) => `${pyRepr(key)}: ${repr(item)}`).join(", ")}}`;
}

function inputRepr(value: unknown): string {
  const chars = [...repr(value)];
  if (Buffer.byteLength(chars.join("")) <= 50) return chars.join("");
  const takeBytes = (characters: string[], limit: number): string[] => {
    const kept: string[] = [];
    let size = 0;
    for (const char of characters) {
      size += Buffer.byteLength(char);
      if (size > limit) break;
      kept.push(char);
    }
    return kept;
  };
  return `${takeBytes(chars, 25).join("")}...${takeBytes([...chars].reverse(), 24).reverse().join("")}`;
}

interface Problem { code: string; message: string }

function coerce(param: ToolParam, value: unknown): { value: unknown } | Problem {
  if (value === null && param.nullable) return { value };
  if (param.enum) {
    if (typeof value === "string" && param.enum.includes(value)) return { value };
    const expected = param.enum.map(pyRepr);
    const choices = expected.length > 1 ? `${expected.slice(0, -1).join(", ")} or ${expected.at(-1)}` : expected[0];
    return { code: "literal_error", message: `Input should be ${choices}` };
  }
  if (param.type === "string") {
    return typeof value === "string" ? { value } : { code: "string_type", message: "Input should be a valid string" };
  }
  if (param.type === "boolean") {
    if (typeof value === "boolean") return { value };
    if (value === 0 || value === 1) return { value: Boolean(value) };
    if (typeof value === "string") {
      if (TRUE_VALUES.has(value.toLowerCase())) return { value: true };
      if (FALSE_VALUES.has(value.toLowerCase())) return { value: false };
    }
    return typeof value === "string" || (typeof value === "number" && Number.isInteger(value))
      ? { code: "bool_parsing", message: "Input should be a valid boolean, unable to interpret input" }
      : { code: "bool_type", message: "Input should be a valid boolean" };
  }
  if (typeof value === "boolean") return { value: Number(value) };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { value: value || 0 } : {
      code: "int_from_float", message: "Input should be a valid integer, got a number with a fractional part",
    };
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (INTEGER.test(text) && Number.isFinite(Number(text.replaceAll("_", "")))) return { value: Number(text.replaceAll("_", "")) || 0 };
    return { code: "int_parsing", message: "Input should be a valid integer, unable to parse string as an integer" };
  }
  return { code: "int_type", message: "Input should be a valid integer" };
}

export function validateArguments(spec: ToolSpec, args: ToolArgs): ToolArgs {
  const values: ToolArgs = {};
  const errors: string[] = [];
  for (const param of spec.params) {
    const missing = args[param.name] === undefined;
    if (missing && "default" in param) {
      values[param.name] = param.default;
      continue;
    }
    const result = missing ? { code: "missing", message: "Field required" } : coerce(param, args[param.name]);
    if ("value" in result) { values[param.name] = result.value; continue; }
    const input = missing ? args : args[param.name];
    errors.push(`${param.name}\n  ${result.message} [type=${result.code}, input_value=${inputRepr(input)}, input_type=${typeName(input)}]\n    For further information visit ${ERROR_URL}${result.code}`);
  }
  if (errors.length) throw new Error(`${errors.length} validation error${errors.length === 1 ? "" : "s"} for ${spec.name}Arguments\n${errors.join("\n")}`);
  return values;
}
