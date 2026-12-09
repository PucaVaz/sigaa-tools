import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissingCredentialsError, STAGE_AUTH } from "../../packages/core/src/domain/errors.js";
import { KEYRING_ACTIVE_USERNAME, Settings } from "../../packages/credentials/src/settings.js";
import type { KeyringEntries } from "../support/settings-probe.js";
import { TEST_USERNAME, UFPB_SERVICE, generatedSecret, testContext } from "../support/credentials-fixtures.js";

// Mirrors tests/test_credentials.py: keyring first, environment as an optional
// override. The sync/watch cases there need the live client and arrive with it.

function savedLogin(username: string, password: string): KeyringEntries {
  return [[UFPB_SERVICE, KEYRING_ACTIVE_USERNAME, username], [UFPB_SERVICE, username, password]];
}

function settingsFor(env: Record<string, string>, entries: KeyringEntries): Settings {
  const home = mkdtempSync(join(tmpdir(), "sigaa-credentials-"));
  try {
    return new Settings(testContext(env, entries, home), { dbPath: join(home, "t.db") });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("keyring-only login resolves both username and password", () => {
  const password = generatedSecret();
  const settings = settingsFor({}, savedLogin(TEST_USERNAME, password));
  assert.deepEqual(settings.requireCredentials(), [TEST_USERNAME, password]);
  assert.equal(settings.credentialsProblem(), null);
});

test("environment overrides username and supplies password", () => {
  const password = generatedSecret();
  const settings = settingsFor({ SIGAA_USER: TEST_USERNAME, SIGAA_PASS: password }, savedLogin("someone.else", generatedSecret()));
  assert.deepEqual(settings.requireCredentials(), [TEST_USERNAME, password]);
});

test("keyring password wins over environment password", () => {
  const password = generatedSecret();
  const settings = settingsFor({ SIGAA_PASS: generatedSecret() }, savedLogin(TEST_USERNAME, password));
  assert.equal(settings.requireCredentials()[1], password);
});

test("environment username with keyring password needs no SIGAA_PASS", () => {
  const password = generatedSecret();
  const settings = settingsFor({ SIGAA_USER: TEST_USERNAME }, [[UFPB_SERVICE, TEST_USERNAME, password]]);
  assert.deepEqual(settings.requireCredentials(), [TEST_USERNAME, password]);
});

test("missing account fails clearly", () => {
  assert.throws(() => settingsFor({}, []).requireCredentials(), (error: Error) =>
    error instanceof MissingCredentialsError
      && error.stage === STAGE_AUTH
      && error.message.includes("no SIGAA account configured")
      && error.message.includes("sigaa login"));
});

test("missing password names the account and the fix", () => {
  const problem = settingsFor({ SIGAA_USER: TEST_USERNAME }, []).credentialsProblem() ?? "";
  assert.ok(problem.startsWith("missing credentials: no password for account"));
  assert.ok(problem.includes(TEST_USERNAME));
  assert.ok(problem.includes("sigaa login"));
});

test("no secret is in the problem when the password is missing", () => {
  const password = generatedSecret();
  const problem = settingsFor({ SIGAA_USER: TEST_USERNAME }, [[UFPB_SERVICE, "unrelated", password]]).credentialsProblem() ?? "";
  assert.ok(problem.startsWith("missing credentials"));
  assert.ok(!problem.includes(password));
});
