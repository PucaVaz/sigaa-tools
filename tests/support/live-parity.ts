import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { openStore } from "../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { readFixture } from "./parser-parity.js";
import { type LoopbackServer, type Reply, startServer } from "./loopback.js";

// Runs the Python reference and the TypeScript build of the live CLI commands
// and MCP tools against loopback mocks of SIGAA and SIPAC, each side in its own
// sandbox (HOME, store, download directory), so their outputs, exit codes and
// written files can be compared. Spawns are asynchronous: the mocks live in the
// test process and must keep answering while a child runs.

export type Side = "python" | "typescript";
export const SIDES: readonly Side[] = ["python", "typescript"];

const CHILD_TIMEOUT_MS = 120_000;
const SANDBOX_PLACEHOLDER = "<sandbox>";
const RESOURCE_URI_RE = /sigaa-document:\/\/(pdf|html)\/[A-Za-z0-9_-]{32}/g;

export interface Sandbox {
  dir: string;
  home: string;
  store: string;
  downloads: string;
  /** Working directory of CLI runs (relative output paths land here). */
  work: string;
}

export function sandbox(seed?: (repo: SqliteRepository) => void): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "sigaa-live-"));
  const box = {
    dir,
    home: join(dir, "home"),
    store: join(dir, "store", "sigaa.db"),
    downloads: join(dir, "downloads"),
    work: join(dir, "work"),
  };
  mkdirSync(box.home);
  mkdirSync(box.work);
  const repo = new SqliteRepository(openStore(box.store));
  try {
    seed?.(repo);
  } finally {
    repo.close();
  }
  return box;
}

export function removeSandbox(box: Sandbox): void {
  rmSync(box.dir, { recursive: true, force: true });
}

export interface LiveEnvOptions {
  origin?: string;
  sipacOrigin?: string;
  institution?: string;
  /** null: no account at all; omitted password: an account without a secret. */
  credentials?: { username: string; password?: string } | null;
  mode?: string;
  extra?: Record<string, string>;
}

export function liveEnv(side: Side, box: Sandbox, options: LiveEnvOptions = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: box.home,
    SIGAA_DB: box.store,
    SIGAA_DOWNLOAD_DIR: box.downloads,
    SIGAA_INSTITUTION: options.institution ?? "ufpb",
    SIGAA_ALTCHA_BACKEND: "cpu",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    TZ: process.env.TZ ?? "America/Fortaleza",
    ...options.extra,
  };
  if (options.origin) env.SIGAA_TEST_MOCK_ORIGIN = options.origin;
  if (options.sipacOrigin) env.SIGAA_TEST_SIPAC_ORIGIN = options.sipacOrigin;
  if (options.mode) env.SIGAA_MODE = options.mode;
  if (options.credentials) {
    env.SIGAA_USER = options.credentials.username;
    if (options.credentials.password !== undefined) env.SIGAA_PASS = options.credentials.password;
  }
  if (side === "python") {
    env.PYTHONPATH = [resolve("tests/support/python-mock-shim"), resolve(".")].join(":");
    env.PYTHONIOENCODING = "utf-8";
  }
  return env;
}

/** Parity runs compare the reference's surface; TS-only tests ask for the full one. */
export interface SurfaceOptions {
  surface?: "reference" | "full";
}

function command(side: Side, python: string, module: "cli" | "mcp", options: SurfaceOptions = {}): [string, string[]] {
  if (side === "python") return [python, ["-m", module === "cli" ? "sigaa.cli" : "sigaa.mcp_server"]];
  const entry = module === "cli" ? "dist/apps/cli/src/main.js" : "dist/apps/mcp-local/src/main.js";
  const surface = options.surface === "full" ? [] : ["--import", resolve("dist/tests/support/reference-surface.js")];
  return [process.execPath, [
    "--import", resolve("dist/tests/support/mock-origin.js"),
    "--import", resolve("dist/tests/support/mock-sipac.js"),
    ...surface,
    resolve(entry),
  ]];
}

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export async function runCli(
  side: Side, python: string, box: Sandbox, args: string[], env: Record<string, string>, options: SurfaceOptions = {},
): Promise<CliResult> {
  const [program, prefix] = command(side, python, "cli", options);
  const child = spawn(program, [...prefix, ...args], { env, cwd: box.work, stdio: ["ignore", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const status = await new Promise<number | null>((done, fail) => {
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`${side} CLI timed out: ${args.join(" ")}`));
    }, CHILD_TIMEOUT_MS);
    child.on("error", fail);
    child.on("close", code => {
      clearTimeout(timer);
      done(code);
    });
  });
  return {
    status,
    stdout: normalize(Buffer.concat(stdout).toString("utf8"), box),
    stderr: normalize(Buffer.concat(stderr).toString("utf8"), box),
  };
}

export interface McpSession {
  client: Client;
  close(): Promise<void>;
}

export async function mcpSession(
  side: Side, python: string, env: Record<string, string>, options: SurfaceOptions = {},
): Promise<McpSession> {
  const [program, args] = command(side, python, "mcp", options);
  const client = new Client({ name: "live-parity", version: "1" });
  await client.connect(new StdioClientTransport({ command: program, args, env, stderr: "pipe" }));
  return { client, close: () => client.close() };
}

export type CallOutcome = Record<string, unknown>;

/** A tool call's wire result, or the JSON-RPC error it raised; sandbox paths and tokens normalized. */
export async function callTool(session: McpSession, box: Sandbox, name: string, args: Record<string, unknown>): Promise<CallOutcome> {
  try {
    const response = await session.client.callTool({ name, arguments: args });
    const outcome = { content: response.content, structuredContent: response.structuredContent, isError: response.isError ?? false };
    const raw = JSON.stringify(outcome);
    const resources = [];
    // A download links a session resource: read it back while the session lives.
    for (const [uri] of raw.matchAll(RESOURCE_URI_RE)) resources.push(await readResource(session, uri));
    return JSON.parse(normalize(JSON.stringify({ ...outcome, resources }), box)) as CallOutcome;
  } catch (error) {
    return { rpcError: normalize((error as Error).message, box) };
  }
}

export async function readResource(session: McpSession, uri: string): Promise<unknown> {
  try {
    return (await session.client.readResource({ uri })).contents;
  } catch (error) {
    return { rpcError: (error as Error).message };
  }
}

export function normalize(text: string, box: Sandbox): string {
  let normalized = text;
  const roots = [box.dir];
  if (existsSync(box.dir)) roots.unshift(realpathSync(box.dir));
  for (const root of roots) normalized = normalized.split(root).join(SANDBOX_PLACEHOLDER);
  return normalized.replace(RESOURCE_URI_RE, (_, kind: string) => `sigaa-document://${kind}/<token>`);
}

export interface FileSnapshot {
  name: string;
  mode: string;
  content: string;
  size: number;
}

/** Names, permissions and contents of every file under `dir`, sorted. */
export function snapshot(dir: string): FileSnapshot[] {
  if (!existsSync(dir)) return [];
  const files: FileSnapshot[] = [];
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path, `${prefix}${entry}/`);
      else {
        const content = readFileSync(path);
        files.push({
          name: `${prefix}${entry}`,
          mode: (info.mode & 0o777).toString(8),
          content: content.toString("base64"),
          size: content.length,
        });
      }
    }
  };
  walk(dir, "");
  return files;
}

export type SipacHandler = (request: { method: string; path: string; body: string }) => Reply;

/** The public SIPAC GET-POST-GET lookup and interested-party search, from the sipac_*.html fixtures. */
export const SIPAC_FIXTURE_FLOW: SipacHandler = request => {
  if (request.method === "GET" && request.path.includes("consulta_processo")) {
    return { body: readFixture("sipac_search_form.html") };
  }
  if (request.method === "POST" && /tipo_consulta=(200|300)/.test(request.body)) {
    return { body: readFixture("sipac_interested_results.html") };
  }
  if (request.method === "POST") return { body: readFixture("sipac_search_results.html") };
  return { body: readFixture("sipac_process.html") };
};

export async function startMockSipac(handler: SipacHandler = SIPAC_FIXTURE_FLOW, port = 0): Promise<LoopbackServer> {
  return startServer(request => handler({ method: request.method, path: request.target, body: request.body.toString("latin1") }), port);
}

/** The port of a loopback origin, to start the other side's mock on the same one. */
export function portOf(origin: string): number {
  return Number(new URL(origin).port);
}
