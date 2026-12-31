import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Capability, institutionCapabilities, requireCapability } from "../../packages/core/src/domain/capabilities.js";
import { KEYRING_BACKEND_ENV, NULL_BACKEND, SECRET_TOOL_COMMAND, SECURITY_COMMAND, selectKeyring } from "../../packages/credentials/src/keyring.js";
import type { CommandRunner } from "../../packages/credentials/src/keyring.js";
import { KEYRING_ACTIVE_INSTITUTION, KEYRING_SETTINGS_SERVICE, defaultInstitution } from "../../packages/credentials/src/settings.js";
import { listTools } from "../support/parity.js";

function savedInstitution(command: string, key: string): CommandRunner {
  return (called, args) => {
    assert.equal(called, command);
    assert.ok(args.includes(KEYRING_SETTINGS_SERVICE) && args.includes(KEYRING_ACTIVE_INSTITUTION));
    if (command === SECURITY_COMMAND) {
      assert.ok(args.includes("-g"));
      return { status: 0, stdout: "", stderr: `password: "${key}"\n`, missing: false };
    }
    return { status: 0, stdout: key, stderr: "", missing: false };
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
