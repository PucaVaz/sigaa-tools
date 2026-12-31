/**
 * `sigaa onboard init` CLI behavior in a sandbox checkout.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { liveEnv, removeSandbox, runCli, sandbox } from "../support/live-parity.js";
import { pristineRegistry } from "../support/pristine-registry.js";

test("onboard init writes a TypeScript provider into the checkout and prints its path", async () => {
  const box = sandbox();
  try {
    const registry = "packages/sigaa-client/src/institutions/registry.ts";
    const coreTable = "packages/core/src/domain/capabilities.ts";
    mkdirSync(join(box.work, "packages/sigaa-client/src/institutions"), { recursive: true });
    mkdirSync(join(box.work, "packages/core/src/domain"), { recursive: true });
    writeFileSync(join(box.work, registry), pristineRegistry());
    writeFileSync(join(box.work, coreTable), readFileSync(resolve(coreTable)));
    const env = liveEnv("typescript", box, { credentials: null });
    const created = await runCli("typescript", "", box, ["onboard", "init", "example", "--host", "https://sigaa.example.edu"], env);
    assert.deepEqual(created, { status: 0, stdout: "<sandbox>/work/packages/sigaa-client/src/institutions/example.ts\n", stderr: "" });
    assert.match(readFileSync(join(box.work, registry), "utf8"), /const MODULES = \[example, ufcg, ufg, ufpb\];/);
    const again = await runCli("typescript", "", box, ["onboard", "init", "example", "--host", "https://sigaa.example.edu"], env);
    assert.deepEqual(again, { status: 1, stdout: "", stderr: "ValueError: institution already exists\n" });
    rmSync(join(box.work, "packages"), { recursive: true });
    const outside = await runCli("typescript", "", box, ["onboard", "init", "other", "--host", "https://sigaa.example.edu"], env);
    assert.deepEqual(outside, {
      status: 1, stdout: "",
      stderr: `FileNotFoundError: [Errno 2] No such file or directory: '<sandbox>/work/${registry}'\n`,
    });
  } finally {
    removeSandbox(box);
  }
});
