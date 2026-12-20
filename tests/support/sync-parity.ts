/**
 * Live-command parity: the Python reference CLI/MCP and the TypeScript build,
 * each against its own loopback mock UFPB started with the same scenario, each
 * with its own temporary HOME and store. Compares exit status, stdout and
 * stderr bytes, the requests each side sent, and the resulting store.
 *
 * Only what differs by run is normalized: the wall clock (`detected_at` in
 * watch events, `started_at` in whatsnew, the `[HH:MM:SS]` stamp of the human
 * watch output) and each mock's port. Nothing here leaves 127.0.0.1;
 * credentials are generated per run.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { type MockUfpb, type MockUfpbOptions, type MockUpdate, startMockUfpb } from "../mock-ufpb/server.js";
import { ORIGIN_ENV } from "./mock-origin.js";
import type { Side } from "./parity.js";

export const TEST_USERNAME = "aluno.teste";
const CLI_TIMEOUT_MS = 60_000;
const SHIM_DIR = resolve("tests/support/python-mock-shim");
const DETECTED_AT = /"detected_at": "[^"]+"/g;
const HUMAN_STAMP = /^\[\d\d:\d\d:\d\d\]/gm;
// whatsnew --json reports when the last sync started.
const STARTED_AT = /"started_at": "[^"]+"/g;

// Store columns compared after a scenario: everything but the clock columns.
const STORE_QUERIES: Record<string, string> = {
  student: "SELECT matricula, name, course, email, semester FROM student ORDER BY matricula",
  turma: "SELECT id_turma, code, name, room, schedule_raw, semester FROM turma ORDER BY id_turma",
  professor: "SELECT id_turma, name, department, email FROM professor ORDER BY id_turma, name",
  news: "SELECT id, id_turma, date, title, body, is_new FROM news ORDER BY id",
  material: "SELECT id, id_turma, topic, title, kind, url, is_new FROM material ORDER BY id",
  grade: "SELECT semester, code, discipline, units, exam, result, absences, status FROM grade ORDER BY semester, code",
  turma_grade: "SELECT id_turma, units, exam, result, absences, status, assessments, is_new FROM turma_grade ORDER BY id_turma",
  attendance: "SELECT id_turma, records, total_absences, justified_absences, max_absences, is_new FROM attendance ORDER BY id_turma",
  deadline: "SELECT id, id_turma, kind, title, date, detail, body, is_new FROM deadline ORDER BY id",
  sync_run: "SELECT id, new_count, ok, detail FROM sync_run ORDER BY id",
  watch_state: "SELECT key, fingerprint FROM watch_state ORDER BY key",
};

export interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type Step =
  | { kind: "cli"; args: string[] }
  | { kind: "mcp"; calls: Array<{ tool: string; arguments: Record<string, unknown> }> }
  | { kind: "update"; changes: MockUpdate };

export interface SyncScenario {
  name: string;
  mock?: MockUfpbOptions;
  /** Extra environment; a `null` value removes the variable. */
  env?: Record<string, string | null>;
  steps: Step[];
  /** Compare the method and path of every request (only deterministic with one session). */
  compareRequests?: boolean;
}

export interface SideOutcome {
  outputs: unknown[];
  requests: string[];
  store: Record<string, unknown[]>;
  logins: number;
  rejectedLogins: number;
}

/** Remove what differs by run only: the clock and the mock's port. */
// Also applied to the store snapshot: sync_run.detail may quote a mock URL.
export function normalizeRun(text: string, origin: string): string {
  return text
    .replace(DETECTED_AT, '"detected_at": "<clock>"')
    .replace(STARTED_AT, '"started_at": "<clock>"')
    .replace(HUMAN_STAMP, "[<clock>]")
    .replaceAll(origin, "<mock>");
}

function environment(side: Side, home: string, store: string, origin: string, password: string, extra: Record<string, string | null> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    SIGAA_DB: store,
    SIGAA_INSTITUTION: "ufpb",
    SIGAA_USER: TEST_USERNAME,
    SIGAA_PASS: password,
    SIGAA_ALTCHA_BACKEND: "cpu",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    [ORIGIN_ENV]: origin,
    TZ: process.env.TZ ?? "America/Fortaleza",
  };
  if (side === "python") {
    env.PYTHONPATH = `${SHIM_DIR}:${resolve(".")}`;
    env.PYTHONIOENCODING = "utf-8";
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  return env;
}

function command(side: Side, python: string, entry: "cli" | "mcp"): [string, string[]] {
  if (side === "python") return [python, ["-m", entry === "cli" ? "sigaa.cli" : "sigaa.mcp_server"]];
  const main = entry === "cli" ? "dist/apps/cli/src/main.js" : "dist/apps/mcp-local/src/main.js";
  return [process.execPath, [
    "--import", resolve("dist/tests/support/mock-origin.js"),
    "--import", resolve("dist/tests/support/reference-surface.js"),
    resolve(main),
  ]];
}

/** Asynchronous: the mock answers from this same process. */
export function runProcess(executable: string, args: string[], env: Record<string, string>): Promise<CliRun> {
  return new Promise((done, fail) => {
    const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), CLI_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", fail);
    child.on("close", status => {
      clearTimeout(timer);
      done({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
}

async function callMcp(executable: string, args: string[], env: Record<string, string>, calls: Array<{ tool: string; arguments: Record<string, unknown> }>): Promise<unknown[]> {
  const client = new Client({ name: "sync-parity", version: "1" });
  await client.connect(new StdioClientTransport({ command: executable, args, env, stderr: "pipe" }));
  try {
    const responses: unknown[] = [];
    for (const call of calls) {
      const response = await client.callTool({ name: call.tool, arguments: call.arguments });
      responses.push({ content: response.content, structuredContent: response.structuredContent, isError: response.isError ?? false });
    }
    return responses;
  } finally {
    await client.close();
  }
}

function snapshot(path: string): Record<string, unknown[]> {
  if (!existsSync(path)) return {};
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Object.fromEntries(Object.entries(STORE_QUERIES).map(([table, sql]) => [table, db.prepare(sql).all()]));
  } finally {
    db.close();
  }
}

export async function runSide(side: Side, python: string, scenario: SyncScenario): Promise<SideOutcome> {
  const home = mkdtempSync(join(tmpdir(), `sigaa-sync-parity-${side}-`));
  const store = join(home, "sigaa.db");
  const password = randomBytes(16).toString("base64url");
  const mock: MockUfpb = await startMockUfpb({ ...scenario.mock, password });
  try {
    const env = environment(side, home, store, mock.origin, password, scenario.env);
    const outputs: unknown[] = [];
    for (const step of scenario.steps) {
      if (step.kind === "update") {
        mock.update(step.changes);
      } else if (step.kind === "cli") {
        const [executable, prefix] = command(side, python, "cli");
        const run = await runProcess(executable, [...prefix, ...step.args], env);
        outputs.push({
          args: step.args,
          status: run.status,
          stdout: normalizeRun(run.stdout, mock.origin),
          stderr: normalizeRun(run.stderr, mock.origin),
        });
      } else {
        const [executable, args] = command(side, python, "mcp");
        outputs.push(JSON.parse(normalizeRun(JSON.stringify(await callMcp(executable, args, env, step.calls)), mock.origin)));
      }
    }
    return {
      outputs,
      requests: mock.requests.map(request => `${request.method} ${request.path} ${request.fields.map(([key]) => key).join(",")}`),
      store: JSON.parse(normalizeRun(JSON.stringify(snapshot(store)), mock.origin)),
      logins: mock.state.logins,
      rejectedLogins: mock.state.rejectedLogins,
    };
  } finally {
    await mock.close();
    rmSync(home, { recursive: true, force: true });
  }
}

/** Both sides of one scenario, run at the same time against their own mocks. */
export async function runScenario(python: string, scenario: SyncScenario): Promise<{ python: SideOutcome; typescript: SideOutcome }> {
  const [reference, candidate] = await Promise.all([
    runSide("python", python, scenario),
    runSide("typescript", python, scenario),
  ]);
  return { python: reference, typescript: candidate };
}
