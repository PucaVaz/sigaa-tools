/**
 * `sigaa onboard check`: the test and lint gate run through an injected runner.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, type CheckRunner } from "../../packages/sigaa-client/src/onboard/check.js";
import { readFixture } from "../support/fixtures.js";

type Identity = Record<string, unknown>;

function token(): string {
  return randomBytes(16).toString("hex");
}

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sigaa-check-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(root: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function repo(t: { after: (fn: () => void) => void }): string {
  const root = scratch(t);
  git(root, "init", "-q");
  return root;
}

function captureDir(parent: string, identity: Identity | null, feature = "student", fixture = "portal.html"): string {
  const directory = join(parent, `capture-${token()}`);
  mkdirSync(directory);
  const body = Buffer.from(readFixture(fixture), "utf8");
  writeFileSync(join(directory, "page.body"), body);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    institution: "ufpb", captured_at: "2026-09-21T000000Z", entries: [
      { feature, status: "captured", file: "page.body", turma_id: "123", sha256: createHash("sha256").update(body).digest("hex"), encoding: "utf-8" },
      { feature: "grades", status: "nav_failed" },
      { feature: "plan", status: "weird" },
    ],
  }));
  if (identity !== null) writeFileSync(join(directory, "identity.json"), JSON.stringify(identity));
  return directory;
}

const passing: CheckRunner = () => 0;

test("the test and lint gate runs npm test and npm run lint in the checkout and reports failures", t => {
  const root = repo(t);
  const identity = { username: token(), name: "Fulano Beltrano", matricula: token() };
  const directory = captureDir(scratch(t), identity);
  const calls: Array<[string, string[], string]> = [];
  const runner: CheckRunner = (command, args, cwd) => {
    calls.push([command, args, cwd]);
    return args[0] === "test" ? 0 : 3;
  };
  const result = check(root, directory, { grades: "explained", plan: "explained" }, null, runner) as Record<string, unknown>;
  assert.deepEqual(calls, [["npm", ["test"], root], ["npm", ["run", "lint"], root]]);
  assert.deepEqual(result.checks, { test: 0, lint: 3 });
  assert.equal(result.ok, false);
  assert.deepEqual(Object.keys(result), ["ok", "checks", "unresolved_features", "not_captured"]);
  const passed = check(root, directory, { grades: "explained", plan: "explained" }, null, passing) as Record<string, unknown>;
  assert.equal(passed.ok, true);
  assert.ok((passed.not_captured as string[]).includes("attendance"));
});
