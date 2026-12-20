/**
 * Parse SIGAA's curriculum integration JSON response.
 * Mirrors sigaa/parsers/curriculum.py.
 */
import { ParseError } from "../../../core/src/domain/errors.js";
import type { CurriculumComponent, CurriculumStatus, WorkloadProgress } from "../../../core/src/domain/models.js";
import { pyRepr } from "../../../core/src/domain/python.js";
import { PY_WHITESPACE, pyStrip } from "../html/soup.js";

export class CurriculumDataError extends ParseError {}

const STATUS_MAP: Readonly<Record<string, string>> = {
  CONCLUIDO: "completed",
  MATRICULADO: "enrolled",
  PENDENTE: "pending",
};
const INVALID_RESPONSE = "Invalid curriculum response";
const FULL_PERCENT = 100;
const PERCENT_DECIMALS = 2;
// Python's int() and float() literal syntax (underscores allowed between digits).
const PY_INT_RE = /^[+-]?\d(?:_?\d)*$/;
const PY_FLOAT_RE = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

function get(object: JsonObject, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/**
 * Python's `round(x, 2)`: the nearest two-decimal value, with exact binary
 * ties (such as 0.125) going to the even neighbour.
 */
function pyRound2(value: number): number {
  const scale = 10 ** PERCENT_DECIMALS;
  const doubled = Math.round(value * scale * 2);
  if (doubled / (scale * 2) === value && doubled % 2 !== 0) {
    const lower = (doubled - 1) / 2;
    return (lower % 2 === 0 ? lower : lower + 1) / scale;
  }
  return Number(value.toFixed(PERCENT_DECIMALS));
}

/**
 * Validate and normalize a curriculum integration payload.
 *
 * `data` may be an already-decoded JSON object, a JSON string, or UTF-8
 * bytes. Error messages intentionally omit response bodies because an
 * authentication failure can return a page containing private data.
 */
export function parseCurriculum(data: unknown): CurriculumStatus {
  const payload = decodePayload(data);
  const progressData = requiredList(payload, "integralizacoes");
  const componentsData = requiredList(payload, "disciplinas");

  const progress = progressData.map(parseProgress);
  const components = componentsData.map(parseComponent);
  const completedCodes = new Set(components.filter(c => c.status === "completed").map(c => c.code));
  for (const component of components) {
    component.prerequisite_met = prerequisiteMet(component.prerequisite, completedCodes);
  }

  return {
    curriculum: requiredString(payload, "curriculo"),
    max_semester_workload_hours: optionalInt(get(payload, "cargaHorariaMaximaSemestre")),
    min_semester_workload_hours: optionalInt(get(payload, "cargaHorariaMinimaSemestre")),
    maximum_completion_term: optionalString(get(payload, "prazoMaximo")),
    progress,
    components,
    cra: null,
    cra_source: "unavailable",
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CurriculumDataError(INVALID_RESPONSE);
  }
}

function decodePayload(data: unknown): JsonObject {
  let decoded: unknown;
  if (data instanceof Uint8Array) {
    let text: string;
    try {
      // TextDecoder drops a leading BOM, like Python's "utf-8-sig".
      text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new CurriculumDataError(INVALID_RESPONSE);
    }
    decoded = parseJson(text);
  } else if (typeof data === "string") {
    decoded = parseJson(data);
  } else {
    decoded = data;
  }
  if (!isObject(decoded)) throw new CurriculumDataError(INVALID_RESPONSE);
  return decoded;
}

function requiredList(payload: JsonObject, key: string): unknown[] {
  const value = get(payload, key);
  if (!Array.isArray(value)) throw new CurriculumDataError(`Invalid curriculum field: ${key}`);
  return value;
}

function requiredString(payload: JsonObject, key: string): string {
  const value = get(payload, key);
  if (typeof value !== "string" || !pyStrip(value)) throw new CurriculumDataError(`Invalid curriculum field: ${key}`);
  return pyStrip(value);
}

function parseProgress(item: unknown, index: number): WorkloadProgress {
  if (!isObject(item)) throw new CurriculumDataError(`Invalid curriculum progress entry at index ${index}`);

  const completed = requiredNonNegativeInt(get(item, "concluido"), "concluido");
  const total = requiredNonNegativeInt(get(item, "total"), "total");
  const remainingRaw = get(item, "porcentagem");
  const reportedCompleted = completedFromRemaining(remainingRaw);

  let completedPercent: number;
  if (total > 0) completedPercent = pyRound2((completed / total) * FULL_PERCENT);
  else if (completed === 0 && reportedCompleted !== null) completedPercent = reportedCompleted;
  else completedPercent = 0;

  return {
    description: requiredString(item, "descricao"),
    completed_hours: completed,
    total_hours: total,
    completed_percent: completedPercent,
    remaining_percent_raw: typeof remainingRaw === "string" || typeof remainingRaw === "number" ? remainingRaw : null,
  };
}

function pyFloat(text: string): number | null {
  return PY_FLOAT_RE.test(text) ? Number(text.replaceAll("_", "")) : null;
}

function completedFromRemaining(value: unknown): number | null {
  let remaining: number | null;
  if (typeof value === "string") {
    const normalized = pyStrip(value).replaceAll(",", ".");
    if (!normalized) return null;
    remaining = pyFloat(normalized);
  } else if (typeof value === "number") {
    remaining = value;
  } else {
    return null;
  }
  if (remaining === null || !Number.isFinite(remaining)) return null;
  return pyRound2(FULL_PERCENT - remaining);
}

function parseComponent(item: unknown, index: number): CurriculumComponent {
  if (!isObject(item)) throw new CurriculumDataError(`Invalid curriculum component entry at index ${index}`);

  const periodRaw = get(item, "periodo");
  const periodNumber = optionalInt(periodRaw);
  const period = periodNumber !== null && periodNumber > 0 ? periodNumber : null;

  const statusRaw = get(item, "situacao") ?? null;
  if (statusRaw !== null && typeof statusRaw !== "string") {
    throw new CurriculumDataError(`Invalid curriculum component status at index ${index}`);
  }
  const statusKey = statusRaw !== null ? pyStrip(statusRaw).toUpperCase() : "";
  const status = Object.hasOwn(STATUS_MAP, statusKey) ? STATUS_MAP[statusKey] : "unknown";

  const required = get(item, "obrigatoria");
  if (typeof required !== "boolean") {
    throw new CurriculumDataError(`Invalid curriculum component requirement at index ${index}`);
  }

  return {
    code: requiredString(item, "codigo"),
    name: requiredString(item, "nome"),
    integration_type: requiredString(item, "tipoIntegralizacao"),
    period,
    workload_hours: requiredNonNegativeInt(get(item, "cargaHoraria"), "cargaHoraria"),
    required,
    status,
    status_raw: statusRaw,
    prerequisite: optionalString(get(item, "expressaoPreRequisito")),
    corequisite: optionalString(get(item, "expressaoCoRequisito")),
    period_raw: typeof periodRaw === "number" || typeof periodRaw === "string" ? periodRaw : null,
    prerequisite_met: true,
  };
}

function requiredNonNegativeInt(value: unknown, field: string): number {
  const parsed = optionalInt(value);
  if (parsed === null || parsed < 0) throw new CurriculumDataError(`Invalid curriculum field: ${field}`);
  return parsed;
}

function optionalInt(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value === "string") {
    const normalized = pyStrip(value);
    return PY_INT_RE.test(normalized) ? Number.parseInt(normalized.replaceAll("_", ""), 10) : null;
  }
  return null;
}

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return pyStrip(value) || null;
}

const COMPONENT_CODE_RE = /[A-Z0-9]{7,9}/g;
const SAFE_BOOL_EXPR_RE = new RegExp(`^[${PY_WHITESPACE}TrueFalsandor()]+$`, "u");

/**
 * Evaluate a SIGAA prerequisite expression like `( A ) E ( B OU C )`.
 *
 * Component codes are substituted with True/False by membership in
 * `completedCodes`; the substituted expression is validated to contain only
 * boolean tokens before evaluation.
 */
export function prerequisiteMet(expression: string | null, completedCodes: ReadonlySet<string>): boolean {
  if (!expression || !pyStrip(expression)) return true;
  const substituted = expression
    .replace(COMPONENT_CODE_RE, code => (completedCodes.has(code) ? "True" : "False"))
    .replaceAll(" E ", " and ")
    .replaceAll(" OU ", " or ");
  if (!SAFE_BOOL_EXPR_RE.test(substituted)) {
    throw new CurriculumDataError(`unparseable prerequisite expression: ${pyRepr(expression)}`);
  }
  return isTruthy(evaluate(parseBoolExpression(substituted)));
}

// The reference hands the vetted text to Python's eval(). The tokens it can
// contain are True, False, and, or, parentheses and other names, so this is
// that slice of Python's grammar, including its runtime errors.

/** Python's NameError, raised when the expression names anything but True/False. */
export class NameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

type BoolNode =
  | { kind: "constant"; value: boolean }
  | { kind: "name"; name: string }
  | { kind: "tuple" }
  | { kind: "call"; callee: BoolNode; argument: BoolNode | null }
  | { kind: "and" | "or"; operands: BoolNode[] };

type BoolValue = boolean | "tuple";

const PYTHON_KEYWORDS = new Set(["and", "or", "as", "del", "else"]);
const TOKEN_RE = /\s*([A-Za-z_][A-Za-z0-9_]*|[()])/y;
const INVALID_SYNTAX = "invalid syntax (<string>, line 1)";

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(source)) !== null) tokens.push(match[1]);
  return tokens;
}

function parseBoolExpression(source: string): BoolNode {
  const tokens = tokenize(source);
  let position = 0;
  const peek = () => tokens[position];

  const parseAtom = (): BoolNode => {
    const token = tokens[position++];
    let node: BoolNode;
    if (token === "(") {
      if (peek() === ")") {
        position++;
        node = { kind: "tuple" };
      } else {
        node = parseOr();
        if (peek() === undefined) throw new SyntaxError("'(' was never closed (<string>, line 1)");
        if (tokens[position++] !== ")") throw new SyntaxError(INVALID_SYNTAX);
      }
    } else if (token === "True" || token === "False") {
      node = { kind: "constant", value: token === "True" };
    } else if (token !== undefined && token !== ")" && !PYTHON_KEYWORDS.has(token)) {
      node = { kind: "name", name: token };
    } else {
      throw new SyntaxError(token === ")" ? "unmatched ')' (<string>, line 1)" : INVALID_SYNTAX);
    }
    while (peek() === "(") {
      position++;
      let argument: BoolNode | null = null;
      if (peek() !== ")") argument = parseOr();
      if (peek() === undefined) throw new SyntaxError("'(' was never closed (<string>, line 1)");
      if (tokens[position++] !== ")") throw new SyntaxError(INVALID_SYNTAX);
      node = { kind: "call", callee: node, argument };
    }
    return node;
  };
  const parseChain = (operator: "and" | "or", operand: () => BoolNode): BoolNode => {
    const operands = [operand()];
    while (peek() === operator) {
      position++;
      operands.push(operand());
    }
    return operands.length === 1 ? operands[0] : { kind: operator, operands };
  };
  const parseAnd = () => parseChain("and", parseAtom);
  const parseOr = (): BoolNode => parseChain("or", parseAnd);

  const tree = parseOr();
  if (position < tokens.length) {
    throw new SyntaxError(peek() === ")" ? "unmatched ')' (<string>, line 1)" : INVALID_SYNTAX);
  }
  return tree;
}

function isTruthy(value: BoolValue): boolean {
  return value === true;
}

function evaluate(node: BoolNode): BoolValue {
  switch (node.kind) {
    case "constant":
      return node.value;
    case "tuple":
      return "tuple";
    case "name":
      throw new NameError(`name '${node.name}' is not defined`);
    case "call": {
      const callee = evaluate(node.callee);
      if (node.argument !== null) evaluate(node.argument);
      throw new TypeError(`'${callee === "tuple" ? "tuple" : "bool"}' object is not callable`);
    }
    case "and": {
      let value: BoolValue = true;
      for (const operand of node.operands) {
        value = evaluate(operand);
        if (!isTruthy(value)) return value;
      }
      return value;
    }
    case "or": {
      let value: BoolValue = false;
      for (const operand of node.operands) {
        value = evaluate(operand);
        if (isTruthy(value)) return value;
      }
      return value;
    }
  }
}
