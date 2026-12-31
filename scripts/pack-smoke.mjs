#!/usr/bin/env node
// Pack the build, install the tarball into a throwaway prefix and drive both
// installed bins: the CLI on a fresh store and the MCP server over stdio in
// local and hosted mode. Proves the published file list and dependencies are
// enough to run; touches no real store, keyring or network endpoint.
//
// Usage: node scripts/pack-smoke.mjs [--cache <npm cache dir>]
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PRIVATE_DIR_MODE = 0o700;
const HOSTED_HIDDEN_COUNT = 6;
const cacheIndex = process.argv.indexOf("--cache");
const cache = cacheIndex > 0 ? process.argv[cacheIndex + 1] : null;

const root = resolve(".");
const work = mkdtempSync(join(tmpdir(), "sigaa-pack-smoke-"));
chmodSync(work, PRIVATE_DIR_MODE);
const home = join(work, "home");
mkdirSync(home, { mode: PRIVATE_DIR_MODE });
const failures = [];

function check(name, condition, detail = "") {
  console.log(`${condition ? "ok" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!condition) failures.push(name);
}

// Only what the bins need: a disposable HOME and store, the null keyring.
const childEnv = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
  SIGAA_DB: join(home, "sigaa.db"),
};

try {
  execFileSync("npm", ["pack", "--pack-destination", work], { cwd: root, stdio: "ignore" });
  const tarball = readdirSync(work).find(name => name.endsWith(".tgz"));
  const prefix = join(work, "prefix");
  mkdirSync(prefix);
  execFileSync("npm", ["init", "-y"], { cwd: prefix, stdio: "ignore" });
  const install = ["install", "--no-audit", "--no-fund", join(work, tarball)];
  if (cache) install.push("--offline", "--cache", cache);
  execFileSync("npm", install, { cwd: prefix, stdio: "ignore" });
  const bin = name => join(prefix, "node_modules", ".bin", name);

  const helpRun = spawnSync(bin("sigaa"), ["--help"], { env: childEnv, encoding: "utf8" });
  check("sigaa --help", helpRun.status === 0 && helpRun.stdout.startsWith("usage: sigaa "));
  const classes = spawnSync(bin("sigaa"), ["classes", "--json"], { env: childEnv, encoding: "utf8" });
  check("sigaa classes --json on a new store", classes.status === 0 && classes.stdout === "[]\n", (classes.stderr ?? String(classes.error)).trim());
  const cra = spawnSync(bin("sigaa"), ["cra"], { env: childEnv, encoding: "utf8" });
  check("sigaa cra without credentials fails cleanly", cra.status === 1 && /missing credentials/.test(cra.stderr));

  const sdk = join(prefix, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "client");
  const { Client } = await import(pathToFileURL(join(sdk, "index.js")).href);
  const { StdioClientTransport } = await import(pathToFileURL(join(sdk, "stdio.js")).href);
  const listTools = async extra => {
    const client = new Client({ name: "pack-smoke", version: "0" });
    await client.connect(new StdioClientTransport({ command: bin("sigaa-mcp"), env: { ...childEnv, ...extra } }));
    try {
      const tools = (await client.listTools()).tools.map(tool => tool.name);
      const schedule = await client.callTool({ name: "sigaa_list_classes", arguments: {} });
      return { tools, scheduleError: Boolean(schedule.isError) };
    } finally {
      await client.close();
    }
  };
  const local = await listTools({});
  // The reference's tools end with sigaa_sync; the TS-only tools follow it.
  const referenceEnd = local.tools.indexOf("sigaa_sync");
  check("sigaa-mcp lists tools", local.tools[0] === "sigaa_list_classes"
    && local.tools.slice(referenceEnd + 1).join(",") === "sigaa_list_messages,sigaa_get_message,sigaa_submit_tarefa", `${local.tools.length} tools`);
  check("sigaa-mcp answers a store tool", !local.scheduleError);
  const hosted = await listTools({ SIGAA_MODE: "hosted" });
  check("sigaa-mcp hosted mode withholds the download and task submission tools", local.tools.length - hosted.tools.length === HOSTED_HIDDEN_COUNT);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`${failures.length} pack smoke check(s) failed`);
  process.exitCode = 1;
}
