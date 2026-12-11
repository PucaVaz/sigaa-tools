import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { pyJsonDumps } from "../../core/src/domain/py-json.js";

// The tool surface of sigaa/mcp_server.py with FastMCP's wire format: lists and
// strings come back as {result} structured content plus one text block per
// item, dicts as a single JSON text block, explicit CallToolResults as built,
// and failures as "Error executing tool <name>: <message>". Each tool declares
// its parameters once; that yields both the argument validation and the JSON
// Schema pydantic generates for the reference (sorted keys, "Class Code" titles).

export type TextBlock = { type: "text"; text: string };
export type ResourceLinkBlock = {
  type: "resource_link";
  name: string;
  title: string;
  uri: string;
  description: string;
  mimeType: string;
  size: number;
};
export type ToolResult = {
  content: (TextBlock | ResourceLinkBlock)[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
};

/** A FastMCP `ToolError`: its message reaches the client as the tool error. */
export class ToolError extends Error {}

export type ParamType = "string" | "boolean" | "integer";

export interface ToolParam {
  name: string;
  type: ParamType;
  /** `X | None`. */
  nullable?: boolean;
  /** Absent: the parameter is required. */
  default?: unknown;
  /** A `Literal[...]` of strings. */
  enum?: readonly string[];
}

/** What the reference's return annotation makes FastMCP advertise and wrap. */
export type ToolOutput = "list" | "string" | "none";

export type ToolArgs = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  params: ToolParam[];
  output: ToolOutput;
  /** Arguments arrive with the reference's defaults filled in. */
  run: (args: ToolArgs) => Promise<ToolResult> | ToolResult;
}

export function jsonText(value: unknown): TextBlock {
  return { type: "text", text: pyJsonDumps(value, { indent: 2, ensureAscii: false }) };
}

export function listResult(rows: unknown[]): ToolResult {
  return { content: rows.map(jsonText), structuredContent: { result: rows }, isError: false };
}

export function stringResult(value: string): ToolResult {
  return { content: [{ type: "text", text: value }], structuredContent: { result: value }, isError: false };
}

export function dictResult(value: Record<string, unknown>): ToolResult {
  return { content: [jsonText(value)], isError: false };
}

function errorResult(name: string, error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Error executing tool ${name}: ${message}` }], isError: true };
}

/** pydantic's default field title: "class_code" -> "Class Code". */
function fieldTitle(name: string): string {
  return name.split("_").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function sortedKeys(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

function paramSchema(param: ToolParam): Record<string, unknown> {
  const schema: Record<string, unknown> = { title: fieldTitle(param.name) };
  if (param.nullable) schema.anyOf = [{ type: param.type }, { type: "null" }];
  else schema.type = param.type;
  if (param.enum) schema.enum = [...param.enum];
  if ("default" in param) schema.default = param.default;
  return sortedKeys(schema);
}

export function pythonInputSchema(spec: ToolSpec): Record<string, unknown> {
  const required = spec.params.filter(param => !("default" in param)).map(param => param.name);
  const schema: Record<string, unknown> = {
    properties: Object.fromEntries(spec.params.map(param => [param.name, paramSchema(param)])),
    title: `${spec.name}Arguments`,
    type: "object",
  };
  if (required.length) schema.required = required;
  return sortedKeys(schema);
}

export function pythonOutputSchema(spec: ToolSpec): Record<string, unknown> | undefined {
  if (spec.output === "none") return undefined;
  const result = spec.output === "list"
    ? { items: { additionalProperties: true, type: "object" }, title: "Result", type: "array" }
    : { title: "Result", type: "string" };
  return { properties: { result }, required: ["result"], title: `${spec.name}Output`, type: "object" };
}

function zodParam(param: ToolParam): z.ZodTypeAny {
  let schema: z.ZodTypeAny = param.enum
    ? z.enum(param.enum as [string, ...string[]])
    : param.type === "string" ? z.string() : param.type === "boolean" ? z.boolean() : z.number().int();
  if (param.nullable) schema = schema.nullable();
  if ("default" in param) schema = schema.optional();
  return schema;
}

const OUTPUT_SHAPES: Record<Exclude<ToolOutput, "none">, z.ZodRawShape> = {
  list: { result: z.array(z.record(z.unknown())) },
  string: { result: z.string() },
};

function withDefaults(spec: ToolSpec, args: ToolArgs): ToolArgs {
  const filled: ToolArgs = { ...args };
  for (const param of spec.params) {
    if (filled[param.name] === undefined && "default" in param) filled[param.name] = param.default;
  }
  return filled;
}

/**
 * The description FastMCP derives from a docstring: the first line as written,
 * the common indentation of the following lines removed, blank lines emptied.
 */
export function docstringDescription(text: string): string {
  const [first, ...rest] = text.split("\n");
  const indents = rest.filter(line => line.trim()).map(line => line.length - line.trimStart().length);
  const margin = indents.length ? Math.min(...indents) : 0;
  return [first, ...rest.map(line => (line.trim() ? line.slice(margin) : ""))].join("\n");
}

export function registerToolSpec(server: McpServer, spec: ToolSpec): void {
  const shape = Object.fromEntries(spec.params.map(param => [param.name, zodParam(param)]));
  const callback = async (args: ToolArgs): Promise<ToolResult> => {
    try {
      return await spec.run(withDefaults(spec, args ?? {}));
    } catch (error) {
      return errorResult(spec.name, error);
    }
  };
  server.registerTool(spec.name, {
    description: docstringDescription(spec.description),
    inputSchema: z.object(shape) as never,
    outputSchema: spec.output === "none" ? undefined : OUTPUT_SHAPES[spec.output],
  }, callback as never);
}

type ListHandler = (request: unknown, extra: unknown) => Promise<{ tools: Record<string, unknown>[] }>;
type CallHandler = (request: unknown, extra: unknown) => Promise<ToolResult>;

// McpServer's answer for a tool it does not have (e.g. one hosted mode withholds).
const UNKNOWN_TOOL_RE = /^MCP error -32602: Tool (.+) not found$/;

/**
 * Advertise the reference's exact JSON Schemas for the given tools.
 *
 * McpServer renders schemas from zod, which differs from pydantic's in titles
 * and layout. Wrapping its tools/list handler keeps validation, ordering and
 * any tool registered elsewhere untouched while the listed schemas match.
 * Call after every tool is registered.
 */
export function advertisePythonSchemas(server: McpServer, specs: readonly ToolSpec[]): void {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, ListHandler> })._requestHandlers;
  const original = handlers?.get("tools/list");
  const originalCall = handlers?.get("tools/call") as CallHandler | undefined;
  if (original === undefined || originalCall === undefined) return;
  // FastMCP reports an unknown tool as the tool error "Unknown tool: <name>".
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await originalCall(request, extra);
    const first = result.isError && result.content.length === 1 ? result.content[0] : undefined;
    const unknown = first?.type === "text" ? UNKNOWN_TOOL_RE.exec(first.text) : null;
    if (unknown) return { content: [{ type: "text", text: `Unknown tool: ${unknown[1]}` }], isError: true };
    return result as never;
  });
  const byName = new Map(specs.map(spec => [spec.name, spec]));
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const listed = await original(request, extra);
    return {
      ...listed,
      tools: listed.tools.map(listedTool => {
        // FastMCP advertises no task support field; the SDK's default says "forbidden".
        const { execution, ...tool } = listedTool;
        const kept = (execution as { taskSupport?: string } | undefined)?.taskSupport === "forbidden" ? tool : listedTool;
        const spec = byName.get(kept.name as string);
        if (spec === undefined) return kept;
        const { outputSchema: _ignored, ...rest } = kept;
        const outputSchema = pythonOutputSchema(spec);
        return { ...rest, inputSchema: pythonInputSchema(spec), ...(outputSchema ? { outputSchema } : {}) };
      }),
    } as never;
  });
}
