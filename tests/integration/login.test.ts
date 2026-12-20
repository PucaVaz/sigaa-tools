/**
 * `sigaa login` against the loopback mock UFPB, Python reference and
 * TypeScript CLI side by side: same stdin, same scratch keyring file format,
 * compared on stdout, stderr, exit status and the keyring entries written.
 * Both children run in a new session (no controlling terminal), so getpass
 * falls back to reading stdin on both sides. Nothing reaches the OS keyring.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { NULL_BACKEND } from "../../packages/credentials/src/keyring.js";
import { KEYRING_ACTIVE_INSTITUTION, KEYRING_ACTIVE_USERNAME, KEYRING_SETTINGS_SERVICE, Settings } from "../../packages/credentials/src/settings.js";
import type { ConfigContext } from "../../packages/credentials/src/settings.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { getInstitution } from "../../packages/sigaa-client/src/institutions/registry.js";
import { verifyAndStoreLogin } from "../../apps/cli/src/setup-wizard.js";
import type { WizardDeps } from "../../apps/cli/src/setup-wizard.js";
import { startMockUfpb } from "../mock-ufpb/server.js";
import type { MockUfpb } from "../mock-ufpb/server.js";
import { installMockOrigin, ORIGIN_ENV } from "../support/mock-origin.js";
import { KEYRING_FILE_ENV, readKeyringFile } from "../support/file-keyring.js";
import type { KeyringEntry } from "../support/file-keyring.js";
import { MemoryKeyring } from "../support/credentials-fixtures.js";
import { referencePython } from "../support/reference-python.js";

const USERNAME = "aluno.teste";
const UFPB_SERVICE = "sigaa-ufpb";
const CHILD_TIMEOUT_MS = 120_000;

type Side = "python" | "typescript";

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
  keyring: KeyringEntry[];
}

function secret(): string {
  return randomBytes(16).toString("base64url");
}

interface LoginCommand {
  command: string;
  argv: string[];
  env: Record<string, string>;
}

/** The side's `login` invocation against the mock, writing only to `keyringFile`. */
function loginCommand(side: Side, python: string, mock: MockUfpb, home: string, keyringFile: string, args: string[]): LoginCommand {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    [ORIGIN_ENV]: mock.origin,
    [KEYRING_FILE_ENV]: keyringFile,
    SIGAA_ALTCHA_BACKEND: "cpu",
    TZ: "America/Fortaleza",
  };
  const [command, prefix] = side === "python"
    ? [python, ["-m", "sigaa.cli"]]
    : [process.execPath, ["--import", resolve("dist/tests/support/mock-origin.js"), "--import", resolve("dist/tests/support/file-keyring.js"), "--import", resolve("dist/tests/support/reference-surface.js"), resolve("dist/apps/cli/src/main.js")]];
  if (side === "python") {
    Object.assign(env, {
      PYTHONPATH: [resolve("tests/support/python-mock-shim"), resolve(".")].join(":"),
      PYTHON_KEYRING_BACKEND: "tests.support.file_keyring.Keyring",
      PYTHONIOENCODING: "utf-8",
    });
  } else {
    // If the scratch keyring hook failed to load, writes vanish instead of reaching the OS keyring.
    env.PYTHON_KEYRING_BACKEND = NULL_BACKEND;
  }
  return { command, argv: [...prefix, ...args, "login"], env };
}

async function runLogin(side: Side, python: string, mock: MockUfpb, stdin: string, args: string[] = []): Promise<Outcome> {
  const home = mkdtempSync(join(tmpdir(), `sigaa-login-${side}-`));
  const keyringFile = join(home, "keyring.json");
  try {
    const { command, argv, env } = loginCommand(side, python, mock, home, keyringFile, args);
    const child = spawn(command, argv, { env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.end(stdin);
    const status = await new Promise<number | null>((done, fail) => {
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error(`${side} login timed out`));
      }, CHILD_TIMEOUT_MS);
      child.on("error", fail);
      child.on("close", code => {
        clearTimeout(timer);
        done(code);
      });
    });
    return {
      status,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      keyring: readKeyringFile(keyringFile),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Python's stderr without what only an interpreter prints: getpass's
 * GetPassWarning (with its source line) and an uncaught exception's traceback
 * above its final line.
 */
function referenceStderr(stderr: string): string {
  const lines = stderr.split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].includes("GetPassWarning: Can not control echo on the terminal.")) {
      index++;
      continue;
    }
    if (lines[index] === "Traceback (most recent call last):") {
      const rest = lines.slice(index).filter(Boolean);
      kept.push(rest.at(-1) ?? "", "");
      break;
    }
    kept.push(lines[index]);
  }
  return kept.join("\n");
}

async function compareLogin(t: { skip: (message: string) => void }, options: { password?: string; stdin: (password: string) => string; args?: string[] }) {
  const python = referencePython();
  if (python === null) {
    t.skip("no Python reference interpreter configured");
    return null;
  }
  const accepted = secret();
  const outcomes: Record<Side, Outcome> = {} as Record<Side, Outcome>;
  for (const side of ["python", "typescript"] as const) {
    const mock = await startMockUfpb({ password: options.password ?? accepted });
    try {
      outcomes[side] = await runLogin(side, python, mock, options.stdin(accepted), options.args);
    } finally {
      await mock.close();
    }
  }
  const reference = { ...outcomes.python, stderr: referenceStderr(outcomes.python.stderr) };
  assert.deepEqual(outcomes.typescript, reference);
  return { reference, accepted };
}

test("login prompts for the account and password, verifies and stores both sides alike", async t => {
  const result = await compareLogin(t, { stdin: password => `${USERNAME}\n${password}\n` });
  if (result === null) return;
  const { reference, accepted } = result;
  assert.equal(reference.status, 0);
  assert.match(reference.stdout, /^SIGAA username: login ok: .+ \(\d+\) - password stored in keyring\n$/);
  assert.equal(reference.stderr, "Warning: Password input may be echoed.\nSIGAA password: \n");
  assert.deepEqual(reference.keyring, [
    [UFPB_SERVICE, USERNAME, accepted],
    [UFPB_SERVICE, KEYRING_ACTIVE_USERNAME, USERNAME],
    [KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufpb"],
  ]);
});

test("login with --user asks only for the password", async t => {
  const result = await compareLogin(t, { stdin: password => `${password}\n`, args: ["--user", USERNAME] });
  if (result === null) return;
  assert.equal(result.reference.status, 0);
  assert.match(result.reference.stdout, /^login ok: /);
});

test("a rejected password ends login with the reference's error and stores nothing", async t => {
  const result = await compareLogin(t, { password: secret(), stdin: password => `${USERNAME}\n${password}\n` });
  if (result === null) return;
  assert.equal(result.reference.status, 1);
  assert.ok(result.reference.stderr.endsWith("ValueError: incorrect username or password. check credentials and try again.\n"));
  assert.deepEqual(result.reference.keyring, []);
});

test("login with no input ends like an EOF at the first prompt", async t => {
  const result = await compareLogin(t, { stdin: () => "" });
  if (result === null) return;
  assert.equal(result.reference.status, 1);
  assert.equal(result.reference.stderr, "EOFError: EOF when reading a line\n");
});

interface TerminalOutcome {
  status: number;
  transcript: string;
}

/** `login` on a pseudo-terminal, each answer typed the moment its prompt appears. */
async function runLoginInTerminal(side: Side, python: string, mock: MockUfpb, answers: [string, string][]): Promise<TerminalOutcome> {
  const home = mkdtempSync(join(tmpdir(), `sigaa-login-tty-${side}-`));
  try {
    const { command, argv, env } = loginCommand(side, python, mock, home, join(home, "keyring.json"), []);
    const driver = spawn(python, [resolve("tests/support/pty_drive.py")], { stdio: ["pipe", "pipe", "inherit"] });
    const output: Buffer[] = [];
    driver.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    driver.stdin.end(JSON.stringify({ argv: [command, ...argv], env, answers }));
    await new Promise<void>((done, fail) => {
      driver.on("error", fail);
      driver.on("close", code => (code === 0 ? done() : fail(new Error(`pty driver exited ${code}`))));
    });
    return JSON.parse(Buffer.concat(output).toString("utf8")) as TerminalOutcome;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("on a terminal, a password typed right after its prompt is never echoed", async t => {
  const python = referencePython();
  if (python === null) {
    t.skip("no Python reference interpreter configured");
    return;
  }
  const password = secret();
  const outcomes = {} as Record<Side, TerminalOutcome>;
  for (const side of ["python", "typescript"] as const) {
    const mock = await startMockUfpb({ password });
    try {
      outcomes[side] = await runLoginInTerminal(side, python, mock, [["username: ", USERNAME], ["password: ", password]]);
    } finally {
      await mock.close();
    }
  }
  assert.equal(outcomes.typescript.status, 0);
  assert.ok(!outcomes.typescript.transcript.includes(password), "the password was echoed to the terminal");
  assert.deepEqual(outcomes.typescript, outcomes.python);
});

test("the verification login uses the real SigaaClient against the mock", async () => {
  const password = secret();
  const mock = await startMockUfpb({ password });
  const restore = installMockOrigin(mock.origin);
  const home = mkdtempSync(join(tmpdir(), "sigaa-login-inproc-"));
  try {
    const keyring = new MemoryKeyring();
    const context: ConfigContext = {
      env: {}, platform: "darwin", keyring, home, institutions: key => getInstitution(key).profile, warn: () => {},
    };
    const deps: WizardDeps = {
      context,
      io: { input: async () => assert.fail("no prompt"), getpass: async () => assert.fail("no prompt"), out: () => {}, err: () => {} },
      clientFactory: (username, secretValue, institution) => new SigaaClient(username, secretValue, { institution }),
      sync: async () => assert.fail("no sync"),
      which: () => null,
      executable: process.execPath,
      cwd: home,
      systemName: "Darwin",
    };
    const result = await verifyAndStoreLogin(deps, USERNAME, password);
    assert.equal(result.password_stored, true);
    assert.equal(result.storage_message, "password stored in keyring");
    assert.ok(result.name && /^\d+$/.test(result.matricula));
    assert.equal(mock.state.logins, 1);
    assert.equal(new Settings(context).resolvePassword(), password);
    await assert.rejects(verifyAndStoreLogin(deps, USERNAME, secret()), {
      name: "ValueError", message: "incorrect username or password. check credentials and try again.",
    });
  } finally {
    restore();
    rmSync(home, { recursive: true, force: true });
    await mock.close();
  }
});
