/**
 * `sigaa onboard init`: an explicit, unsupported TypeScript provider skeleton.
 * Mirrors the scaffold tests of tests/test_onboard_verify.py; the generated
 * module is compiled and registered from a scratch copy of the packages.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { CORE_CAPABILITIES_PATH, REGISTRY_PATH, scaffold } from "../../packages/sigaa-client/src/onboard/scaffold.js";
import { pristineRegistry } from "../support/pristine-registry.js";

const PROVIDER_DIR = "packages/sigaa-client/src/institutions";
const REGISTRY = pristineRegistry();
const CORE_TABLE = readFileSync(resolve(CORE_CAPABILITIES_PATH), "utf8");
const TSC = resolve("node_modules/typescript/bin/tsc");
const COMPILE_TIMEOUT_MS = 120_000;

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sigaa-scaffold-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A root with the real registry, as `onboard init` finds it in a checkout. */
function checkoutRoot(t: { after: (fn: () => void) => void }): string {
  const root = scratch(t);
  mkdirSync(join(root, PROVIDER_DIR), { recursive: true });
  writeFileSync(join(root, REGISTRY_PATH), REGISTRY);
  mkdirSync(join(root, CORE_CAPABILITIES_PATH, ".."), { recursive: true });
  writeFileSync(join(root, CORE_CAPABILITIES_PATH), CORE_TABLE);
  return root;
}

test("init refuses keys that would not compile as a registry import, before writing anything", t => {
  // Python imports providers by module path, so any short module name works there.
  // Here the key becomes an identifier in registry.ts, so these would break the build.
  for (const [key, message] of [
    ["class", "institution key 'class' is a reserved word in TypeScript"],
    ["await", "institution key 'await' is a reserved word in TypeScript"],
    ["arguments", "institution key 'arguments' is a reserved word in TypeScript"],
    ["discover", "institution key 'discover' clashes with a name already declared in the registry"],
  ]) {
    const root = checkoutRoot(t);
    assert.throws(() => scaffold(root, key, "https://sigaa.example.edu"), { name: "ValueError", message }, key);
    assert.equal(readFileSync(join(root, REGISTRY_PATH), "utf8"), REGISTRY, key);
    assert.equal(readFileSync(join(root, CORE_CAPABILITIES_PATH), "utf8"), CORE_TABLE, key);
    assert.ok(!existsSync(join(root, PROVIDER_DIR, `${key}.ts`)), key);
  }
});

test("init writes the skeleton, adds it to the registry in module order and refuses an existing provider", t => {
  const root = checkoutRoot(t);
  const target = scaffold(root, "example", "https://sigaa.example.edu/");
  assert.equal(target, join(root, PROVIDER_DIR, "example.ts"));
  const source = readFileSync(target, "utf8");
  assert.match(source, /export const HOST = "https:\/\/sigaa\.example\.edu";/);
  assert.match(source, /capabilities: new Set\(\),/);
  assert.match(source, /provisional: true,/);
  assert.match(source, /keyringService: "sigaa-example",/);
  assert.match(source, /label: "EXAMPLE",/);
  assert.ok(existsSync(join(root, "tests/fixtures/example/.gitkeep")));
  const registry = readFileSync(join(root, REGISTRY_PATH), "utf8");
  assert.equal(registry, REGISTRY
    .replace('import * as ufcg from "./ufcg.js";\n', 'import * as example from "./example.js";\nimport * as ufcg from "./ufcg.js";\n')
    .replace("const MODULES = [ufcg, ufg, ufpb];", "const MODULES = [example, ufcg, ufg, ufpb];"));
  scaffold(root, "ufpc", "https://sigaa.ufpc.edu");
  scaffold(root, "zeta", "https://sigaa.zeta.edu");
  const registryAfter = readFileSync(join(root, REGISTRY_PATH), "utf8");
  assert.match(registryAfter, /import \* as ufg from "\.\/ufg\.js";\nimport \* as ufpb from "\.\/ufpb\.js";\nimport \* as ufpc from "\.\/ufpc\.js";\nimport \* as zeta from "\.\/zeta\.js";\n/);
  assert.match(registryAfter, /const MODULES = \[example, ufcg, ufg, ufpb, ufpc, zeta\];/);
  const coreAfter = readFileSync(join(root, CORE_CAPABILITIES_PATH), "utf8");
  for (const key of ["example", "ufpc", "zeta"]) {
    assert.ok(coreAfter.includes(`  ["${key}", {\n    key: "${key}",\n    capabilities: new Set<Capability>(),\n    slotTimes: {},\n    slotMinutes: CLASS_MINUTES,\n  }],\n`), key);
  }
  assert.throws(() => scaffold(root, "example", "https://sigaa.example.edu"), { name: "ValueError", message: "institution already exists" });
  assert.equal(readFileSync(join(root, REGISTRY_PATH), "utf8"), registryAfter);
  assert.equal(readFileSync(join(root, CORE_CAPABILITIES_PATH), "utf8"), coreAfter);
});

test("the scaffolded provider compiles, registers and inherits nothing", async t => {
  const root = scratch(t);
  cpSync(resolve("packages"), join(root, "packages"), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: JSON.parse(readFileSync(resolve("tsconfig.json"), "utf8")).compilerOptions,
    include: ["packages/**/*.ts"],
  }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  scaffold(root, "example", "https://sigaa.example.edu");
  const compiled = spawnSync(process.execPath, [TSC, "-p", root], { encoding: "utf8", timeout: COMPILE_TIMEOUT_MS });
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  const registry = await import(pathToFileURL(join(root, "dist", REGISTRY_PATH.replace(/\.ts$/, ".js"))).href);
  const errors = await import(pathToFileURL(join(root, "dist/packages/core/src/domain/errors.js")).href);
  const core = await import(pathToFileURL(join(root, "dist/packages/core/src/domain/capabilities.js")).href);
  // Store-side commands and MCP tools resolve the institution through core's table, not the registry.
  const coreEntry = core.institutionCapabilities("example");
  assert.equal(coreEntry.key, "example");
  assert.equal(coreEntry.capabilities.size, 0);
  assert.deepEqual(coreEntry.slotTimes, {});
  assert.equal(coreEntry.slotMinutes, 50);
  assert.equal(registry.allInstitutions()[0].profile.key, "ufpb");
  const { profile, navigator } = registry.getInstitution("example");
  assert.equal(profile.host, "https://sigaa.example.edu");
  assert.equal(profile.logonUrl, "https://sigaa.example.edu/sigaa/logon.jsf");
  assert.equal(profile.capabilities.size, 0);
  assert.deepEqual(profile.menuLabels, {});
  assert.deepEqual(profile.slotTimes, {});
  assert.equal(profile.slotMinutes, 50);
  assert.equal(profile.provisional, true);
  assert.equal(profile.keyringService, "sigaa-example");
  const urls = Object.entries(profile).filter(([name]) => name.endsWith("Url") && name !== "logonUrl");
  assert.ok(urls.length && urls.every(([, url]) => url === ""));
  assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(navigator)), Object.prototype, "inherits from no other navigator");
  const steps: Array<[string, unknown[], string]> = [
    ["login", [null], "login"], ["looksLoggedOut", ["<html></html>"], "session check"], ["portalReached", ["<html></html>"], "portal check"],
    ["portalMenuPost", [null, "", "Minhas Notas"], "portal navigation"], ["enterTurma", [null, "", null], "class navigation"],
    ["turmaMenuPost", [null, "", "Ver Notas"], "class menu"], ["openEvent", [null, "", "1"], "event navigation"],
  ];
  for (const [name, args, step] of steps) {
    await assert.rejects(async () => navigator[name](...args), (error: Error) => {
      assert.ok(error instanceof errors.NavigationError, name);
      assert.equal(error.message, `example ${step} requires live onboarding captures`);
      return true;
    });
  }
});
