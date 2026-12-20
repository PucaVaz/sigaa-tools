/**
 * Mirrors tests/test_setup_wizard.py: login verification and keyring writes,
 * the institution picker, the init wizard and the config/schedule helpers.
 * Keyrings, SIGAA clients and sync are fakes; nothing reaches the OS keyring.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoginRejectedError } from "../../packages/core/src/domain/errors.js";
import { FailKeyring } from "../../packages/credentials/src/keyring.js";
import type { KeyringBackend } from "../../packages/credentials/src/keyring.js";
import { KEYRING_ACTIVE_INSTITUTION, KEYRING_ACTIVE_USERNAME, KEYRING_SETTINGS_SERVICE, Settings } from "../../packages/credentials/src/settings.js";
import type { ConfigContext } from "../../packages/credentials/src/settings.js";
import { InstitutionProfile } from "../../packages/sigaa-client/src/institutions/base.js";
import { getInstitution, replaceInstitutionForTesting } from "../../packages/sigaa-client/src/institutions/registry.js";
import { PROFILE as UFPB_PROFILE, NAVIGATOR as UFPB_NAVIGATOR } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import {
  NPM_PACKAGE,
  buildCronLine,
  buildLaunchdPlist,
  buildMcpServer,
  mergeMcpConfig,
  resolveScript,
  runInit,
  selectInstitution,
  verifyAndStoreLogin,
  initCommand,
} from "../../apps/cli/src/setup-wizard.js";
import type { InitSyncResult, LoginClient, WizardDeps, WizardIO } from "../../apps/cli/src/setup-wizard.js";
import { MemoryKeyring, generatedSecret } from "../support/credentials-fixtures.js";

const UFPB_SERVICE = "sigaa-ufpb";
const STUDENT = { name: "ALICE", matricula: "00000000000", course: null, email: null, semester: null };

interface Recorder extends WizardIO {
  stdout: string;
  stderr: string;
}

/** Scripted terminal: `answers` feed input(), `secrets` feed getpass(). */
function terminal(answers: string[], secrets: string[] = []): Recorder {
  const recorder: Recorder = {
    stdout: "",
    stderr: "",
    input: async prompt => {
      recorder.stdout += prompt;
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`unexpected prompt ${prompt}`);
      return answer;
    },
    getpass: async prompt => {
      recorder.stderr += prompt;
      const secret = secrets.shift();
      if (secret === undefined) throw new Error(`unexpected secret prompt ${prompt}`);
      return secret;
    },
    out: text => { recorder.stdout += text; },
    err: text => { recorder.stderr += text; },
  };
  return recorder;
}

function context(home: string, keyring: KeyringBackend = new MemoryKeyring(), env: Record<string, string> = {}): ConfigContext {
  return {
    env: { ...env },
    platform: "darwin",
    keyring,
    home,
    institutions: key => getInstitution(key).profile,
    warn: () => {},
  };
}

function fakeClient(onCreate?: (username: string | null, password: string | null, institution: string | null | undefined) => void): WizardDeps["clientFactory"] {
  return (username, password, institution): LoginClient => {
    onCreate?.(username, password, institution);
    return { getStudent: async () => STUDENT, close: () => {} };
  };
}

const okSync = async (): Promise<InitSyncResult> => ({ ok: true, turma_count: 1, new_items: [], error: null });

function deps(home: string, io: WizardIO, overrides: Partial<WizardDeps> = {}): WizardDeps {
  return {
    context: context(home),
    io,
    clientFactory: fakeClient(),
    sync: okSync,
    which: name => `/opt/bin/${name}`,
    executable: "/opt/venv/bin/node",
    cwd: home,
    systemName: "Darwin",
    ...overrides,
  };
}

function withTemp(body: (dir: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "sigaa-wizard-"));
    try {
      await body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Register `profile` like the reference tests' `registry._PROVIDERS[...] = ...`. */
function registerExample(fields: Partial<InstitutionProfile>): () => void {
  const profile = new InstitutionProfile({ ...UFPB_PROFILE, key: "example", label: "EXAMPLE", ...fields });
  return replaceInstitutionForTesting("example", { profile, navigator: UFPB_NAVIGATOR });
}

class RecordingKeyring extends MemoryKeyring {
  constructor(private readonly events: string[]) {
    super();
  }

  override setPassword(service: string, account: string, password: string): void {
    this.events.push(`stored:${account}`);
    super.setPassword(service, account, password);
  }
}

test("login persists username for the next process", withTemp(async home => {
  const password = generatedSecret();
  const events: string[] = [];
  const keyring = new RecordingKeyring(events);
  const io = terminal([]);
  await verifyAndStoreLogin(deps(home, io, {
    context: context(home, keyring),
    clientFactory: (username, secret) => {
      assert.deepEqual([username, secret], ["alice", password]);
      events.push("verified");
      return { getStudent: async () => STUDENT, close: () => {} };
    },
  }), "alice", password);
  const fresh = new Settings(context(home, keyring));

  assert.equal(keyring.getPassword(UFPB_SERVICE, KEYRING_ACTIVE_USERNAME), "alice");
  assert.equal(keyring.getPassword(KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION), "ufpb");
  assert.equal(fresh.username, "alice");
  assert.equal(fresh.resolvePassword(), password);
  assert.deepEqual(events, ["verified", "stored:alice", `stored:${KEYRING_ACTIVE_USERNAME}`, "stored:__active_institution__"]);
}));

test("a rejected login is an incorrect username or password; a session login keeps the reason", withTemp(async home => {
  const rejecting: WizardDeps["clientFactory"] = () => ({
    getStudent: async () => { throw new LoginRejectedError("login failed: SIGAA rejected the credentials or showed a CAPTCHA"); },
    close: () => {},
  });
  await assert.rejects(verifyAndStoreLogin(deps(home, terminal([]), { clientFactory: rejecting }), "alice", generatedSecret()), {
    name: "ValueError", message: "incorrect username or password. check credentials and try again.",
  });
  const restore = registerExample({ authMode: "session" });
  try {
    await assert.rejects(verifyAndStoreLogin(deps(home, terminal([]), { clientFactory: rejecting }), "alice", "JSESSIONID=x", { institution: "example" }), {
      name: "ValueError", message: "login failed: SIGAA rejected the credentials or showed a CAPTCHA",
    });
  } finally {
    restore();
  }
}));

test("other login failures are classified by their message", withTemp(async home => {
  const failing = (message: string): WizardDeps["clientFactory"] => () => ({
    getStudent: async () => { throw new Error(message); },
    close: () => {},
  });
  for (const [message, expected] of [
    ["HTTP 401 Unauthorized", "incorrect username or password. check credentials and try again."],
    ["Connection refused", "network error. check your internet connection and try again."],
    ["read Timeout", "network error. check your internet connection and try again."],
    ["boom", "login failed: boom"],
  ]) {
    await assert.rejects(verifyAndStoreLogin(deps(home, terminal([]), { clientFactory: failing(message) }), "alice", generatedSecret()), { name: "ValueError", message: expected });
  }
}));

test("build mcp server prefers npx when it is installed", () => {
  assert.deepEqual(buildMcpServer({}, { which: () => "/opt/bin/npx", executable: "/x/node" }), {
    command: "npx", args: ["-y", "--package", NPM_PACKAGE, "sigaa-mcp"],
  });
});

test("build mcp server falls back to the installed script without npx", () => {
  assert.deepEqual(buildMcpServer({}, { which: name => (name === "npx" ? null : `/opt/bin/${name}`), executable: "/x/node" }), { command: "/opt/bin/sigaa-mcp" });
});

test("build mcp server sets username only when keyring cannot hold it", () => {
  assert.deepEqual(buildMcpServer({ username: "alice" }, { which: () => "/opt/bin/npx", executable: "/x/node" }), {
    command: "npx", args: ["-y", "--package", NPM_PACKAGE, "sigaa-mcp"], env: { SIGAA_USER: "alice" },
  });
});

test("merge mcp config preserves existing servers", withTemp(dir => {
  const path = join(dir, ".mcp.json");
  writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: "/bin/other" }, sigaa: { command: "/old/sigaa-mcp", env: { SIGAA_USER: "old" } } } }));
  assert.equal(mergeMcpConfig(path, { command: "uvx", args: ["sigaa-mcp"] }, dir), true);
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(data.mcpServers.other, { command: "/bin/other" });
  assert.deepEqual(data.mcpServers.sigaa, { command: "uvx", args: ["sigaa-mcp"] });
}));

test("merge mcp config creates parent and file in json.dumps(indent=2) layout", withTemp(dir => {
  const path = join(dir, "project", ".mcp.json");
  assert.equal(mergeMcpConfig(path, { command: "/opt/bin/sigaa-mcp" }, dir), true);
  assert.equal(readFileSync(path, "utf8"), "{\n  \"mcpServers\": {\n    \"sigaa\": {\n      \"command\": \"/opt/bin/sigaa-mcp\"\n    }\n  }\n}\n");
}));

test("merge mcp config reports unchanged when server already matches", withTemp(dir => {
  const path = join(dir, ".mcp.json");
  const server = { command: "uvx", args: ["sigaa-mcp"] };
  mergeMcpConfig(path, server, dir);
  assert.equal(mergeMcpConfig(path, server, dir), false);
}));

async function runInitWritingMcp(home: string, passwordStored: boolean) {
  const mcpPath = join(home, ".mcp.json");
  const answers = ["1"];
  if (!passwordStored) answers.push("n");
  answers.push("y", mcpPath, "n");
  const io = terminal(answers, [generatedSecret()]);
  const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice" });
  const wizard = deps(home, io, {
    context: context(home, passwordStored ? new MemoryKeyring() : new FailKeyring()),
    which: () => "/opt/bin/npx",
  });
  const status = await runInit(wizard, settings, { settingsFor: key => assert.fail(`settings rebuilt for ${key}`) });
  assert.equal(status, 0, io.stderr);
  return { server: JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.sigaa, io };
}

test("run init writes mcp config without personal data", withTemp(async home => {
  const { server, io } = await runInitWritingMcp(home, true);
  assert.deepEqual(server, { command: "npx", args: ["-y", "--package", NPM_PACKAGE, "sigaa-mcp"], env: { SIGAA_INSTITUTION: "ufpb" } });
  assert.equal(NPM_PACKAGE, "sigaa-tools");
  assert.equal(io.stdout, [
    "sigaa init\n",
    "Institution:\n",
    "  1. UFPB\n",
    "Choose institution [1]: ",
    "Using UFPB.\n",
    "login ok: ALICE (00000000000) - password stored in keyring\n",
    "Running first sync...\n",
    "synced 1 classes, 0 news\n",
    "Wire MCP for Claude Code in .mcp.json? [y/N]: ",
    `MCP config path [${join(home, ".mcp.json")}]: `,
    `wrote MCP server config to ${join(home, ".mcp.json")}\n`,
    "Install scheduled sync? [y/N]: ",
    "\nNext commands:\n",
    "  sigaa whatsnew\n",
    "  sigaa classes --schedule\n",
    "  sigaa news --unread\n",
    "  sigaa sync\n",
  ].join(""));
  assert.equal(io.stderr, "SIGAA password: ");
}));

test("run init pins username when keyring is unavailable", withTemp(async home => {
  const { server } = await runInitWritingMcp(home, false);
  assert.deepEqual(server.env, { SIGAA_USER: "alice", SIGAA_INSTITUTION: "ufpb" });
}));

test("run init stops when the first sync fails", withTemp(async home => {
  const io = terminal([], [generatedSecret()]);
  const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice" });
  const failing = async (): Promise<InitSyncResult> => ({ ok: false, turma_count: 0, new_items: [], error: "network down" });
  assert.equal(await runInit(deps(home, io, { sync: failing }), settings), 1);
  assert.ok(io.stderr.endsWith("sync failed: network down\n"));
}));

test("run init gives the first sync the verified secret without reading the keyring", withTemp(async home => {
  const password = generatedSecret();
  const io = terminal(["n", "n", "n"], [password]);
  const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice" });
  let seen: [string | null, string | null, string] | null = null;
  const sync = async (synced: Settings): Promise<InitSyncResult> => {
    seen = [synced.username, synced.resolvePassword(), synced.dbPath];
    return { ok: true, turma_count: 2, new_items: [{}, {}, {}], error: null };
  };
  assert.equal(await runInit(deps(home, io, { context: context(home, new FailKeyring()), sync }), settings), 0);
  assert.deepEqual(seen, ["alice", password, join(home, "sigaa.db")]);
  assert.ok(io.stdout.includes("synced 2 classes, 3 news\n"));
}));

test("a failed login offers another try and gives up on no", withTemp(async home => {
  const io = terminal(["y", "n"], [generatedSecret(), generatedSecret()]);
  const rejecting: WizardDeps["clientFactory"] = () => ({
    getStudent: async () => { throw new LoginRejectedError("rejected"); },
    close: () => {},
  });
  const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice" });
  assert.equal(await runInit(deps(home, io, { clientFactory: rejecting }), settings), 1);
  const failure = "login failed: incorrect username or password. check credentials and try again.\n";
  assert.equal(io.stderr, `SIGAA password: ${failure}SIGAA password: ${failure}`);
  assert.ok(io.stdout.endsWith("Try again? [y/N]: Try again? [y/N]: "));
}));

test("build launchd plist runs the resolved command with an absolute node, and the username", () => {
  const plist = buildLaunchdPlist({ nodeCmd: "/opt/node/bin/node", sigaaCmd: "/opt/bin/sigaa", username: "alice" });
  assert.ok(plist.includes("<key>Label</key><string>ai.sigaa.sync</string>"));
  // launchd's PATH has no node, so `#!/usr/bin/env node` would fail: node is named explicitly.
  assert.ok(plist.includes("  <array>\n    <string>/opt/node/bin/node</string>\n    <string>/opt/bin/sigaa</string>\n    <string>sync</string>\n  </array>\n"));
  assert.ok(plist.includes("<dict><key>SIGAA_USER</key><string>alice</string></dict>"));
  assert.ok(plist.includes("<key>StartInterval</key><integer>1800</integer>"));
  assert.ok(buildLaunchdPlist({ nodeCmd: "/n", sigaaCmd: "/a&b<c>", username: "x" }).includes("<string>/a&amp;b&lt;c&gt;</string>"));
});

test("build cron line runs the resolved command with an absolute node, and the username", () => {
  const nodeCmd = "/opt/node/bin/node";
  assert.equal(buildCronLine({ nodeCmd, sigaaCmd: "/opt/bin/sigaa", username: "alice" }), "*/30 * * * * SIGAA_USER=alice /opt/node/bin/node /opt/bin/sigaa sync");
  assert.equal(buildCronLine({ nodeCmd, sigaaCmd: "/opt/bin/sigaa", username: "o'brien" }), "*/30 * * * * SIGAA_USER='o'\"'\"'brien' /opt/node/bin/node /opt/bin/sigaa sync");
  assert.equal(buildCronLine({ nodeCmd, sigaaCmd: "/opt/bin/sigaa", username: "" }), "*/30 * * * * SIGAA_USER='' /opt/node/bin/node /opt/bin/sigaa sync");
});

test("schedules pin the institution", () => {
  const plist = buildLaunchdPlist({ nodeCmd: "/opt/bin/node", sigaaCmd: "/opt/bin/sigaa", username: "alice", institution: "ufpb" });
  const line = buildCronLine({ nodeCmd: "/opt/my node/node", sigaaCmd: "/opt/bin/my sigaa", username: "alice", institution: "ufpb" });
  assert.ok(plist.includes("<key>SIGAA_INSTITUTION</key><string>ufpb</string></dict>"));
  assert.equal(line, "*/30 * * * * SIGAA_USER=alice SIGAA_INSTITUTION=ufpb '/opt/my node/node' '/opt/bin/my sigaa' sync");
});

test("resolve script prefers path lookup", () => {
  assert.equal(resolveScript("sigaa-mcp", { which: name => `/usr/local/bin/${name}`, executable: "/x/node" }), "/usr/local/bin/sigaa-mcp");
});

test("resolve script falls back to the current interpreter's directory", () => {
  assert.equal(resolveScript("sigaa-mcp", { which: () => null, executable: "/opt/venv/bin/python" }), "/opt/venv/bin/sigaa-mcp");
});

test("init offers the picker only without an explicit institution", withTemp(async home => {
  const calls: boolean[] = [];
  const run = async (_settings: Settings, options: { settingsFor?: unknown } = {}) => {
    calls.push(Boolean(options.settingsFor));
    return 0;
  };
  const settings = new Settings(context(home));
  const settingsFor = () => settings;
  assert.equal(await initCommand({ settings, institutionOption: undefined, env: {}, settingsFor, runInit: run }), 0);
  assert.equal(await initCommand({ settings, institutionOption: "ufpb", env: {}, settingsFor, runInit: run }), 0);
  assert.equal(await initCommand({ settings, institutionOption: undefined, env: { SIGAA_INSTITUTION: "ufpb" }, settingsFor, runInit: run }), 0);
  assert.deepEqual(calls, [true, false, false]);
}));

test("picker rebuilds settings for another institution", withTemp(async home => {
  const restore = registerExample({});
  try {
    const rebuilt = new Settings(context(home), { dbPath: join(home, "other.db"), username: "bob", institution: "example" });
    const logins: [string | null, string | null | undefined][] = [];
    const io = terminal(["2", "n"], [generatedSecret()]);
    const rejecting: WizardDeps["clientFactory"] = (username, _password, institution) => {
      logins.push([username, institution]);
      return { getStudent: async () => { throw new LoginRejectedError("rejected"); }, close: () => {} };
    };
    const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice", institution: "ufpb" });
    assert.equal(await runInit(deps(home, io, { clientFactory: rejecting }), settings, { settingsFor: () => rebuilt }), 1);
    assert.ok(io.stdout.includes("1. UFPB") && io.stdout.includes("2. EXAMPLE"));
    assert.ok(!io.stdout.includes("UFCG"));
    assert.ok(io.stdout.includes("Using EXAMPLE."));
    assert.deepEqual(logins, [["bob", "example"]]);
  } finally {
    restore();
  }
}));

test("provisional institutions are selectable only explicitly", withTemp(async home => {
  assert.ok(getInstitution("ufcg").profile.provisional && !getInstitution("ufpb").profile.provisional);
  const picked: string[] = [];
  const run = async (settings: Settings) => {
    picked.push(settings.institution);
    return 0;
  };
  const settings = new Settings(context(home), { institution: "ufcg" });
  assert.equal(await initCommand({ settings, institutionOption: "ufcg", env: {}, settingsFor: () => settings, runInit: run }), 0);
  assert.equal(await initCommand({ settings, institutionOption: undefined, env: { SIGAA_INSTITUTION: "ufcg" }, settingsFor: () => settings, runInit: run }), 0);
  assert.deepEqual(picked, ["ufcg", "ufcg"]);

  const io = terminal([""]);
  assert.equal((await selectInstitution(io, { default: "ufcg" })).key, "ufpb");
}));

test("an unknown institution choice falls back with a notice", async () => {
  const io = terminal(["9"]);
  assert.equal((await selectInstitution(io)).key, "ufpb");
  assert.ok(io.stdout.endsWith("Choose institution [1]: Unknown choice '9'; using UFPB.\n"));
});

test("session setup without keyring points at SIGAA_SESSION", withTemp(async home => {
  const restore = registerExample({ authMode: "session" });
  try {
    const io = terminal(["y", "n", "y"], ["  JSESSIONID=test  "]);
    let secret: string | null = null;
    const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice", institution: "example" });
    const wizard = deps(home, io, {
      context: context(home, new FailKeyring()),
      clientFactory: fakeClient((_username, password) => { secret = password; }),
      which: () => null,
      executable: "/opt/bin/node",
      systemName: "Linux",
    });
    assert.equal(await runInit(wizard, settings), 0);
    const env = readFileSync(join(home, ".env"), "utf8");
    assert.equal(secret, "JSESSIONID=test");
    assert.ok(!io.stdout.includes("SIGAA_PASS") && !env.includes("SIGAA_PASS"));
    assert.ok(io.stdout.includes("Set SIGAA_SESSION"));
    assert.ok(io.stdout.includes("keyring or SIGAA_SESSION"));
    assert.ok(io.stdout.includes("Log in to SIGAA in your browser, then copy the request's whole Cookie value\n"));
    assert.ok(io.stdout.includes("*/30 * * * * SIGAA_USER=alice SIGAA_INSTITUTION=example /opt/bin/node /opt/bin/sigaa sync\n"));
    assert.deepEqual(env.split("\n").filter(Boolean), ["SIGAA_USER=alice", "SIGAA_SESSION=replace-with-your-cookie-header"]);
    assert.equal(io.stderr, "SIGAA Cookie header: ");
  } finally {
    restore();
  }
}));

test("keyring failure message names the session variable", withTemp(async home => {
  const restore = registerExample({ authMode: "session" });
  try {
    const broken: KeyringBackend = {
      getPassword: () => null,
      setPassword: () => { throw new Error("no keyring backend"); },
      deletePassword: () => {},
    };
    const result = await verifyAndStoreLogin(deps(home, terminal([]), { context: context(home, broken) }), "alice", "JSESSIONID=test", { institution: "example" });
    assert.equal(result.password_stored, false);
    assert.equal(result.storage_message, "keyring unavailable; set SIGAA_USER and SIGAA_SESSION in your shell");
  } finally {
    restore();
  }
}));

test("the macOS schedule writes a launchd plist under the home directory", withTemp(async home => {
  const io = terminal(["n", "y"], [generatedSecret()]);
  const settings = new Settings(context(home), { dbPath: join(home, "sigaa.db"), username: "alice" });
  assert.equal(await runInit(deps(home, io, { which: () => null, executable: "/opt/bin/node" }), settings), 0);
  const plistPath = join(home, "Library", "LaunchAgents", "ai.sigaa.sync.plist");
  assert.ok(existsSync(plistPath));
  assert.equal(readFileSync(plistPath, "utf8"), buildLaunchdPlist({ nodeCmd: "/opt/bin/node", sigaaCmd: "/opt/bin/sigaa", username: "alice", institution: "ufpb" }));
  assert.ok(io.stdout.includes(`wrote ${plistPath}\nload it with: launchctl load ${plistPath}\n`));
}));
