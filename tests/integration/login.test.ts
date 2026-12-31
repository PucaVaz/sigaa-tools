/**
 * Login verification against the loopback mock UFPB.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ConfigContext, Settings } from "../../packages/credentials/src/settings.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { getInstitution } from "../../packages/sigaa-client/src/institutions/registry.js";
import { verifyAndStoreLogin, type WizardDeps } from "../../apps/cli/src/setup-wizard.js";
import { startMockUfpb } from "../mock-ufpb/server.js";
import { MemoryKeyring } from "../support/credentials-fixtures.js";
import { installMockOrigin } from "../support/mock-origin.js";

const USERNAME = "aluno.teste";
const secret = () => randomBytes(16).toString("base64url");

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
