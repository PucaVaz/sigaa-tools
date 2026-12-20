import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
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
  /** Compare stdout and stderr byte for byte. */
  compareOutput?: boolean;
  /** Terminal width both sides see through COLUMNS; argparse wraps help to it. */
  columns?: number;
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
// argparse sizes help from COLUMNS (80 when unset and stdout is not a tty);
// pinned so a developer's environment never changes the compared bytes.
const DEFAULT_COLUMNS = 80;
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
  { name: "unknown flag", steps: [{ args: ["classes", "--bogus"], compareOutput: true }] },
  { name: "invalid kind", steps: [{ args: ["materials", "--kind", "video"], compareOutput: true }] },
  { name: "global flag after command", steps: [{ args: ["news", "--db", "x.db"], compareOutput: true }] },
  { name: "no command", steps: [{ args: [], compareOutput: true }] },
];

// Every command and sub-command of the reference parser, in its order.
const COMMANDS = [
  "login", "init", "sync", "classes", "grades", "curriculum", "cra", "extensao", "selecao-extensao", "sipac",
  "deadlines", "ics", "matricula", "historico", "declaracao-vinculo", "atestado-matricula", "news", "materials",
  "attendance", "plan", "classmates", "whatsnew", "watch", "onboard",
];
const SUBCOMMANDS: Record<string, string[]> = {
  sipac: ["process", "search"],
  onboard: ["login-probe", "capture", "probe", "init", "check", "report"],
};
// Narrow, default and wide terminals: each wraps usage and help differently.
const HELP_WIDTHS = [40, 80, 132];

const HELP_COMMAND_LINES: string[][] = [
  ["-h"], ["--help"],
  ...COMMANDS.flatMap(command => [
    [command, "-h"],
    ...(SUBCOMMANDS[command] ?? []).map(sub => [command, sub, "-h"]),
  ]),
];

// Each fails in the parser, before any command runs, so no store or network is touched.
const USAGE_ERROR_LINES: string[][] = [
  [], ["bogus"], ["bogus", "-h"], ["-h", "bogus"], ["--user"], ["--user", "someone"], ["--us", "x"],
  ["classes", "--bogus"], ["classes", "extra"], ["classes", "-x"], ["classes", "--json=1"], ["classes", "-h", "--bogus"],
  ["news", "--db", "x.db"], ["materials", "--kind", "video"], ["materials", "--kind"], ["attendance"],
  ["attendance", "--class"], ["classmates"], ["sipac"], ["sipac", "bogus"], ["sipac", "process"], ["sipac", "search"],
  ["sipac", "search", "--name", "a", "--identifier", "1"], ["sipac", "search", "--name", "a", "--page", "x"],
  ["curriculum", "--period", "x"], ["curriculum", "--status", "nope"], ["curriculum", "--re"], ["matricula", "--select"],
  ["watch", "--interval", "5d"], ["watch", "--json", "--jsonl"], ["watch", "--js"], ["onboard"], ["onboard", "bogus"],
  ["onboard", "init"], ["onboard", "report"], ["onboard", "check"], ["historico", "--out"],
];

/** `-h` of every command at several widths, and usage errors, byte for byte. */
export const HELP_CLI_CASES: CliCase[] = [
  ...HELP_WIDTHS.flatMap(columns => HELP_COMMAND_LINES.map(args => ({
    name: `COLUMNS=${columns} ${args.join(" ")}`, steps: [{ args, columns, compareOutput: true }],
  }))),
  ...USAGE_ERROR_LINES.map(args => ({ name: `usage: ${args.join(" ") || "(no command)"}`, steps: [{ args, compareOutput: true }] })),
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
  /** CLI cases run at once; each has its own sandboxes, so they never share state. */
  concurrency?: number;
}

export async function runParity(options: ParityOptions): Promise<{ checked: number; mismatches: Mismatch[] }> {
  const mismatches: Mismatch[] = [];
  let checked = 0;
  const cliCases = options.cliCases ?? STORE_CLI_CASES;
  const details: (string | null)[] = new Array(cliCases.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < cliCases.length) {
      const index = next++;
      details[index] = await compareCliCase(options, cliCases[index]);
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? 1 }, worker));
  cliCases.forEach((cliCase, index) => {
    checked++;
    if (details[index]) mismatches.push({ name: `cli: ${cliCase.name}`, detail: details[index] });
  });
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

function environment(side: Side, box: Sandbox, institution = "ufpb", columns = DEFAULT_COLUMNS): Record<string, string> {
  const env: Record<string, string> = {
    COLUMNS: String(columns),
    PATH: process.env.PATH ?? "",
    HOME: box.dir,
    SIGAA_DB: box.store,
    SIGAA_INSTITUTION: institution,
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    TZ: process.env.TZ ?? "America/Fortaleza",
  };
  if (side === "python") {
    env.PYTHONPATH = resolve(".");
    env.PYTHONIOENCODING = "utf-8";
  }
  return env;
}

const CLI_TIMEOUT_MS = 30_000;
// Hides the TS-only commands and tools, so the TypeScript side shows the reference's surface.
const REFERENCE_SURFACE = ["--import", resolve("dist/tests/support/reference-surface.js")];

export function runCli(side: Side, python: string, box: Sandbox, step: CliStep): Promise<CliResult> {
  const args = step.args.map(arg => arg.replace("{store}", box.store));
  const command = side === "python" ? python : process.execPath;
  const prefix = side === "python" ? ["-m", "sigaa.cli"] : [...REFERENCE_SURFACE, resolve("dist/apps/cli/src/main.js")];
  const child = spawn(command, [...prefix, ...args], {
    env: environment(side, box, step.institution, step.columns), timeout: CLI_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", status => done({
      status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
    }));
  });
}

async function compareCliCase(options: ParityOptions, cliCase: CliCase): Promise<string | null> {
  const boxes = { python: sandbox(options.store), typescript: sandbox(options.store) };
  try {
    for (const [index, step] of cliCase.steps.entries()) {
      const [reference, candidate] = await Promise.all([
        runCli("python", options.python, boxes.python, step),
        runCli("typescript", options.python, boxes.typescript, step),
      ]);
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
  const args = side === "python" ? ["-m", "sigaa.mcp_server"] : [...REFERENCE_SURFACE, resolve("dist/apps/mcp-local/src/main.js")];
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

/** Tool names the TypeScript server advertises, in order; the reference's surface unless `full`. */
export async function listTools(
  env: Record<string, string>, options: { full?: boolean } = {},
): Promise<{ name: string; description?: string; inputSchema: unknown }[]> {
  const client = new Client({ name: "parity", version: "1" });
  const surface = options.full ? [] : REFERENCE_SURFACE;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [...surface, resolve("dist/apps/mcp-local/src/main.js")], env, stderr: "pipe",
  }));
  try {
    return (await client.listTools()).tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  } finally {
    await client.close();
  }
}
