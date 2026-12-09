import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Capability, institutionCapabilities, requireCapability } from "../../packages/core/src/domain/capabilities.js";
import { FAIL_BACKEND, KEYRING_BACKEND_ENV, NULL_BACKEND, SECRET_TOOL_COMMAND, SECURITY_COMMAND, selectKeyring } from "../../packages/credentials/src/keyring.js";
import type { CommandRunner } from "../../packages/credentials/src/keyring.js";
import { KEYRING_ACTIVE_INSTITUTION, KEYRING_SETTINGS_SERVICE, defaultInstitution } from "../../packages/credentials/src/settings.js";
import { referencePython } from "../support/reference-python.js";
import { listTools } from "../support/parity.js";

// The active institution resolves as in sigaa/cli.py and sigaa/mcp_server.py:
// SIGAA_INSTITUTION, else the keyring entry `sigaa login` saves, else ufpb.
// Every subprocess here names a test keyring backend: none reaches the OS keyring.

const CLI = resolve("dist/apps/cli/src/main.js");
const FIXED_KEYRING = "tests.support.fixed_keyring.Keyring";
const UFCG_REFUSAL = "{\"error\": \"ufcg: unsupported feature portal\", \"status\": \"unsupported\"}\n";

type Side = "python" | "typescript";

function run(side: Side, python: string, home: string, extra: Record<string, string>, args: string[]) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, TZ: "America/Fortaleza", ...extra };
  if (side === "python") Object.assign(env, { PYTHONPATH: resolve("."), PYTHONIOENCODING: "utf-8" });
  const [command, prefix] = side === "python" ? [python, ["-m", "sigaa.cli"]] : [process.execPath, [CLI]];
  const result = spawnSync(command, [...prefix, ...args], { env, encoding: "utf8", timeout: 30_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function withHomes(body: (homes: Record<Side, string>) => void): void {
  const homes = { python: mkdtempSync(join(tmpdir(), "sigaa-active-py-")), typescript: mkdtempSync(join(tmpdir(), "sigaa-active-ts-")) };
  try {
    body(homes);
  } finally {
    for (const home of Object.values(homes)) rmSync(home, { recursive: true, force: true });
  }
}

const defaultStore = (home: string) => join(home, ".local", "share", "sigaa-tools", "sigaa.db");

test("with no SIGAA_INSTITUTION and an empty keyring both CLIs use ufpb's store byte for byte", t => {
  const python = referencePython();
  if (python === null) return t.skip("no Python reference interpreter configured");
  withHomes(homes => {
    const env = { [KEYRING_BACKEND_ENV]: NULL_BACKEND };
    const reference = run("python", python, homes.python, env, ["classes", "--json"]);
    const candidate = run("typescript", python, homes.typescript, env, ["classes", "--json"]);
    assert.deepEqual(candidate, reference);
    assert.ok(existsSync(defaultStore(homes.python)) && existsSync(defaultStore(homes.typescript)));
  });
});

test("a failing keyring falls back to ufpb on both sides", t => {
  const python = referencePython();
  if (python === null) return t.skip("no Python reference interpreter configured");
  withHomes(homes => {
    const env = { [KEYRING_BACKEND_ENV]: FAIL_BACKEND };
    const reference = run("python", python, homes.python, env, ["classes", "--json"]);
    const candidate = run("typescript", python, homes.typescript, env, ["classes", "--json"]);
    assert.deepEqual([candidate.status, candidate.stdout], [reference.status, reference.stdout]);
    assert.ok(existsSync(defaultStore(homes.typescript)));
    // Python also warns that the saved account is unreadable: TypeScript store
    // commands do not resolve the account until institution profiles are ported.
    assert.equal(reference.stderr, "Cannot read account from OS keyring (NoKeyringError); check session D-Bus and keyring availability\n");
    assert.equal(candidate.stderr, "");
  });
});

test("the reference honors a keyring-selected ufcg with the refusal the TypeScript CLI prints for ufcg", t => {
  const python = referencePython();
  if (python === null) return t.skip("no Python reference interpreter configured");
  withHomes(homes => {
    const keyring = JSON.stringify([[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufcg"]]);
    const reference = run("python", python, homes.python, { [KEYRING_BACKEND_ENV]: FIXED_KEYRING, SIGAA_TEST_KEYRING: keyring }, ["classes", "--json"]);
    const candidate = run("typescript", python, homes.typescript, { [KEYRING_BACKEND_ENV]: NULL_BACKEND, SIGAA_INSTITUTION: "ufcg" }, ["classes", "--json"]);
    assert.deepEqual(reference, { status: 1, stdout: UFCG_REFUSAL, stderr: "" });
    assert.deepEqual(candidate, reference);
  });
});

function savedInstitution(command: string, key: string): CommandRunner {
  return (called, args) => {
    assert.equal(called, command);
    assert.ok(args.includes(KEYRING_SETTINGS_SERVICE) && args.includes(KEYRING_ACTIVE_INSTITUTION));
    return { status: 0, stdout: command === SECURITY_COMMAND ? `${key}\n` : key, stderr: "", missing: false };
  };
}

test("the institution saved in the OS keyring selects ufcg and its capability gate", () => {
  for (const [platform, command] of [["darwin", SECURITY_COMMAND], ["linux", SECRET_TOOL_COMMAND]] as const) {
    const env = {};
    const keyring = selectKeyring({ env, platform, runner: savedInstitution(command, "ufcg") });
    const institution = defaultInstitution({ env, platform, keyring, institutions: institutionCapabilities, sessionBus: { uid: () => 0, lstat: () => { throw new Error("none"); } } });
    assert.equal(institution, "ufcg");
    assert.throws(() => requireCapability(institution, Capability.PORTAL), { message: "ufcg: unsupported feature portal" });
  }
});

test("SIGAA_INSTITUTION wins over the keyring without reading it", () => {
  const env = { SIGAA_INSTITUTION: "ufg" };
  const keyring = selectKeyring({ env, platform: "darwin", runner: () => assert.fail("keyring read") });
  assert.equal(defaultInstitution({ env, platform: "darwin", keyring, institutions: institutionCapabilities }), "ufg");
});

test("the MCP server starts on the default institution with an empty keyring", async () => {
  const home = mkdtempSync(join(tmpdir(), "sigaa-active-mcp-"));
  try {
    const tools = await listTools({ PATH: process.env.PATH ?? "", HOME: home, [KEYRING_BACKEND_ENV]: NULL_BACKEND });
    assert.ok(tools.some(tool => tool.name === "sigaa_list_classes"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
