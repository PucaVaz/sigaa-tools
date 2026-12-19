import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { FAIL_BACKEND, KEYRING_BACKEND_ENV, NULL_BACKEND } from "../../packages/credentials/src/keyring.js";
import { referencePython } from "../support/reference-python.js";

// Both CLIs build the full Settings before running any command (sigaa/cli.py
// `main` -> `_settings`), so keyring warnings and invalid settings surface the
// same way. Python ends with an uncaught traceback for invalid settings; its
// last line is the part that is not interpreter-specific.

const CLI = resolve("dist/apps/cli/src/main.js");

interface Run { status: number | null; stdout: string; stderr: string }

function run(side: "python" | "typescript", python: string, extra: Record<string, string>, args: string[]): Run {
  const home = mkdtempSync(join(tmpdir(), "sigaa-startup-"));
  try {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, TZ: "America/Fortaleza", ...extra };
    if (side === "python") Object.assign(env, { PYTHONPATH: resolve("."), PYTHONIOENCODING: "utf-8" });
    const [command, prefix] = side === "python" ? [python, ["-m", "sigaa.cli"]] : [process.execPath, [CLI]];
    const result = spawnSync(command, [...prefix, ...args], { env, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const lastLine = (text: string) => `${text.trimEnd().split("\n").at(-1)}\n`;

for (const [name, extra, args] of [
  ["a failing keyring warns about the unreadable account", { [KEYRING_BACKEND_ENV]: FAIL_BACKEND }, ["classes", "--json"]],
  ["--user still reads the saved account first", { [KEYRING_BACKEND_ENV]: FAIL_BACKEND }, ["--user", "x", "whatsnew"]],
  ["--db overrides the store path after settings resolve", { [KEYRING_BACKEND_ENV]: NULL_BACKEND }, ["--db", "~/elsewhere.db", "news", "--json"]],
] as const) {
  test(`startup: ${name}, byte for byte`, t => {
    const python = referencePython();
    if (python === null) return t.skip("no Python reference interpreter configured");
    assert.deepEqual(run("typescript", python, extra, [...args]), run("python", python, extra, [...args]));
  });
}

for (const [name, extra] of [
  ["an invalid SIGAA_SYNC_SESSIONS stops every command", { [KEYRING_BACKEND_ENV]: NULL_BACKEND, SIGAA_SYNC_SESSIONS: "9" }],
  ["an unknown SIGAA_INSTITUTION stops every command", { [KEYRING_BACKEND_ENV]: NULL_BACKEND, SIGAA_INSTITUTION: "bad" }],
] as const) {
  test(`startup: ${name} with the reference's error line and exit status`, t => {
    const python = referencePython();
    if (python === null) return t.skip("no Python reference interpreter configured");
    const reference = run("python", python, extra, ["classes"]);
    const candidate = run("typescript", python, extra, ["classes"]);
    assert.equal(reference.status, 1);
    assert.match(reference.stderr, /^Traceback/);
    assert.deepEqual(candidate, { status: reference.status, stdout: reference.stdout, stderr: lastLine(reference.stderr) });
  });
}
