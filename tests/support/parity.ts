import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Runs the same CLI invocations and MCP calls against the Python reference and
// the TypeScript build, each on its own disposable copy of one store, and
// reports which outputs differ. Reports carry case names and sizes only, never
// output content, so a run against a personal store prints nothing private.

export type Side = "python" | "typescript";

export interface CliStep {
  args: string[];
  institution?: string;
  /** Compare stdout and stderr byte for byte; off for usage errors, whose text differs by parser. */
  compareOutput?: boolean;
}

export interface CliCase {
  name: string;
  steps: CliStep[];
}

export interface McpCall {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface McpCase {
  name: string;
  institution?: string;
  calls: McpCall[];
}

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface Mismatch {
  name: string;
  detail: string;
}

const STORE_FILE = "sigaa.db";
const UNREAD_TABLES = ["news", "material", "deadline", "turma_grade", "attendance"];

export const STORE_CLI_CASES: CliCase[] = [
  ...[
    ["classes"], ["classes", "--json"], ["classes", "--schedule"], ["classes", "--schedule", "--json"],
    ["classes", "--professors"], ["classes", "--professors", "--json"], ["classes", "--professor", "jose"],
    ["classes", "--professor", "JOSE", "--json"], ["classes", "--professor", "nobody"],
    ["grades"], ["grades", "--json"], ["grades", "--semester", "2025.2", "--json"],
    ["grades", "--class", "DSCO00022"], ["grades", "--class", "DSCO00022", "--json"],
    ["grades", "--class", "missing"], ["grades", "--class", "missing", "--json"],
    ["deadlines"], ["deadlines", "--json"], ["deadlines", "--class", "DSCO00022"],
    ["news"], ["news", "--json"], ["news", "--unread"], ["news", "--class", "369279", "--json"],
    ["materials"], ["materials", "--json"], ["materials", "--kind", "link", "--json"],
    ["whatsnew"], ["whatsnew", "--json"], ["ics"],
    ["--db", "{store}", "news", "--json"],
  ].map(args => ({ name: args.join(" "), steps: [{ args, compareOutput: true }] })),
  {
    name: "news --mark-seen clears what was listed",
    steps: [
      { args: ["news", "--class", "DSCO00022", "--unread", "--mark-seen"], compareOutput: true },
      { args: ["news", "--unread", "--json"], compareOutput: true },
      { args: ["whatsnew", "--json"], compareOutput: true },
    ],
  },
  {
    name: "whatsnew --mark-seen empties the feed",
    steps: [
      { args: ["whatsnew", "--mark-seen", "--json"], compareOutput: true },
      { args: ["whatsnew"], compareOutput: true },
      { args: ["whatsnew", "--json"], compareOutput: true },
    ],
  },
  { name: "ufg lists classes", steps: [{ args: ["classes", "--json"], institution: "ufg", compareOutput: true }] },
  { name: "ufg refuses ics", steps: [{ args: ["ics"], institution: "ufg", compareOutput: true }] },
  { name: "ufcg refuses classes", steps: [{ args: ["classes"], institution: "ufcg", compareOutput: true }] },
  { name: "ufcg refuses classes as JSON", steps: [{ args: ["classes", "--json"], institution: "ufcg", compareOutput: true }] },
  { name: "ufcg still reads whatsnew", steps: [{ args: ["whatsnew", "--json"], institution: "ufcg", compareOutput: true }] },
  { name: "unknown flag", steps: [{ args: ["classes", "--bogus"] }] },
  { name: "invalid kind", steps: [{ args: ["materials", "--kind", "video"] }] },
  { name: "global flag after command", steps: [{ args: ["news", "--db", "x.db"] }] },
  { name: "no command", steps: [{ args: [] }] },
];

export const STORE_MCP_CASES: McpCase[] = [
  {
    name: "store-backed reads",
    calls: [
      { tool: "sigaa_list_classes", arguments: {} },
      { tool: "sigaa_list_professors", arguments: {} },
      { tool: "sigaa_list_professors", arguments: { class_code: "DSCO00022" } },
      { tool: "sigaa_list_professors", arguments: { class_code: null } },
      { tool: "sigaa_list_news", arguments: {} },
      { tool: "sigaa_list_news", arguments: { unread_only: true } },
      { tool: "sigaa_list_news", arguments: { class_code: "DSCO00022", since: "2026-02-01" } },
      { tool: "sigaa_get_news_body", arguments: { news_id: "46214565" } },
      { tool: "sigaa_get_news_body", arguments: { news_id: "missing" } },
      { tool: "sigaa_list_materials", arguments: { kind: "file" } },
      { tool: "sigaa_get_schedule", arguments: {} },
      { tool: "sigaa_get_schedule", arguments: { class_code: "DSCO00022" } },
      { tool: "sigaa_get_schedule", arguments: { class_code: "missing" } },
      { tool: "sigaa_list_grades", arguments: {} },
      { tool: "sigaa_list_grades", arguments: { semester: "2025.2" } },
      { tool: "sigaa_get_turma_grades", arguments: {} },
      { tool: "sigaa_get_turma_grades", arguments: { class_code: "DSCO00022" } },
      { tool: "sigaa_list_deadlines", arguments: { class_code: "369279" } },
      { tool: "sigaa_export_ics", arguments: {} },
      { tool: "sigaa_whats_new", arguments: {} },
      { tool: "sigaa_whats_new", arguments: { mark_seen: true } },
      { tool: "sigaa_whats_new", arguments: {} },
      { tool: "sigaa_list_news", arguments: { unread_only: true } },
    ],
  },
  {
    name: "ufg capability gates",
    institution: "ufg",
    calls: [
      { tool: "sigaa_list_classes", arguments: {} },
      { tool: "sigaa_export_ics", arguments: {} },
      { tool: "sigaa_list_professors", arguments: {} },
    ],
  },
  {
    name: "ufcg capability gates",
    institution: "ufcg",
    calls: [
      { tool: "sigaa_list_classes", arguments: {} },
      { tool: "sigaa_whats_new", arguments: {} },
    ],
  },
];

export interface ParityOptions {
  python: string;
  /** Store to copy. It is only ever read, never opened for writing. */
  store: string;
  cliCases?: CliCase[];
  mcpCases?: McpCase[];
}

export async function runParity(options: ParityOptions): Promise<{ checked: number; mismatches: Mismatch[] }> {
  const mismatches: Mismatch[] = [];
  let checked = 0;
  for (const cliCase of options.cliCases ?? STORE_CLI_CASES) {
    checked++;
    const detail = compareCliCase(options, cliCase);
    if (detail) mismatches.push({ name: `cli: ${cliCase.name}`, detail });
  }
  for (const mcpCase of options.mcpCases ?? STORE_MCP_CASES) {
    checked++;
    const detail = await compareMcpCase(options, mcpCase);
    if (detail) mismatches.push({ name: `mcp: ${mcpCase.name}`, detail });
  }
  return { checked, mismatches };
}

interface Sandbox {
  dir: string;
  store: string;
}

function sandbox(source: string): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "sigaa-parity-"));
  const store = join(dir, STORE_FILE);
  copyFileSync(source, store);
  return { dir, store };
}

function environment(side: Side, box: Sandbox, institution = "ufpb"): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: box.dir,
    SIGAA_DB: box.store,
    SIGAA_INSTITUTION: institution,
    TZ: process.env.TZ ?? "America/Fortaleza",
  };
  if (side === "python") {
    env.PYTHONPATH = resolve(".");
    env.PYTHON_KEYRING_BACKEND = "keyring.backends.null.Keyring";
    env.PYTHONIOENCODING = "utf-8";
  }
  return env;
}

export function runCli(side: Side, python: string, box: Sandbox, step: CliStep): CliResult {
  const args = step.args.map(arg => arg.replace("{store}", box.store));
  const command = side === "python" ? python : process.execPath;
  const prefix = side === "python" ? ["-m", "sigaa.cli"] : [resolve("dist/apps/cli/src/main.js")];
  const result = spawnSync(command, [...prefix, ...args], {
    env: environment(side, box, step.institution), encoding: "utf8", timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function compareCliCase(options: ParityOptions, cliCase: CliCase): string | null {
  const boxes = { python: sandbox(options.store), typescript: sandbox(options.store) };
  try {
    for (const [index, step] of cliCase.steps.entries()) {
      const reference = runCli("python", options.python, boxes.python, step);
      const candidate = runCli("typescript", options.python, boxes.typescript, step);
      const where = `step ${index + 1}`;
      if (reference.status !== candidate.status) {
        return `${where}: exit ${candidate.status} != reference ${reference.status}`;
      }
      if (!step.compareOutput) continue;
      if (reference.stdout !== candidate.stdout) return `${where}: stdout differs (${describeDiff(reference.stdout, candidate.stdout)})`;
      if (reference.stderr !== candidate.stderr) return `${where}: stderr differs (${describeDiff(reference.stderr, candidate.stderr)})`;
    }
    const stateDiff = compareUnreadState(boxes.python.store, boxes.typescript.store);
    return stateDiff ? `store state: ${stateDiff}` : null;
  } finally {
    for (const box of Object.values(boxes)) rmSync(box.dir, { recursive: true, force: true });
  }
}

function compareUnreadState(reference: string, candidate: string): string | null {
  const snapshot = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return UNREAD_TABLES.map(table => JSON.stringify(
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => row.is_new),
      ));
    } finally { db.close(); }
  };
  const [left, right] = [snapshot(reference), snapshot(candidate)];
  const differing = UNREAD_TABLES.filter((_, index) => left[index] !== right[index]);
  return differing.length ? `is_new differs in ${differing.join(", ")}` : null;
}

type ToolResponse = Record<string, unknown>;

async function callAll(side: Side, python: string, box: Sandbox, mcpCase: McpCase): Promise<ToolResponse[]> {
  const command = side === "python" ? python : process.execPath;
  const args = side === "python" ? ["-m", "sigaa.mcp_server"] : [resolve("dist/apps/mcp-local/src/main.js")];
  const client = new Client({ name: "parity", version: "1" });
  await client.connect(new StdioClientTransport({
    command, args, env: environment(side, box, mcpCase.institution), stderr: "pipe",
  }));
  try {
    const responses: ToolResponse[] = [];
    for (const call of mcpCase.calls) {
      const response = await client.callTool({ name: call.tool, arguments: call.arguments });
      responses.push({ content: response.content, structuredContent: response.structuredContent, isError: response.isError ?? false });
    }
    return responses;
  } finally {
    await client.close();
  }
}

async function compareMcpCase(options: ParityOptions, mcpCase: McpCase): Promise<string | null> {
  const boxes = { python: sandbox(options.store), typescript: sandbox(options.store) };
  try {
    const reference = await callAll("python", options.python, boxes.python, mcpCase);
    const candidate = await callAll("typescript", options.python, boxes.typescript, mcpCase);
    for (const [index, call] of mcpCase.calls.entries()) {
      const [left, right] = [JSON.stringify(reference[index]), JSON.stringify(candidate[index])];
      if (left !== right) return `call ${index + 1} ${call.tool}: response differs (${describeDiff(left, right)})`;
    }
    const stateDiff = compareUnreadState(boxes.python.store, boxes.typescript.store);
    return stateDiff ? `store state: ${stateDiff}` : null;
  } finally {
    for (const box of Object.values(boxes)) rmSync(box.dir, { recursive: true, force: true });
  }
}

/** Position and lengths only: never the differing text itself. */
function describeDiff(reference: string, candidate: string): string {
  let index = 0;
  while (index < reference.length && reference[index] === candidate[index]) index++;
  return `first difference at char ${index}; lengths ${reference.length} vs ${candidate.length}`;
}

/** Tool names the TypeScript server advertises, in order. */
export async function listTools(env: Record<string, string>): Promise<{ name: string; inputSchema: unknown }[]> {
  const client = new Client({ name: "parity", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/apps/mcp-local/src/main.js")], env, stderr: "pipe",
  }));
  try {
    return (await client.listTools()).tools.map(({ name, inputSchema }) => ({ name, inputSchema }));
  } finally {
    await client.close();
  }
}
