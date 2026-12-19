/**
 * `node --import tests/support/mock-origin.js` points an unmodified process at
 * the mock UFPB, like the Python shim does for the reference.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

import { getInstitution } from "../../packages/sigaa-client/src/institutions/registry.js";
import { PROFILE } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { installMockOrigin, ORIGIN_ENV } from "../support/mock-origin.js";
import { startMockUfpb } from "../mock-ufpb/server.js";

// Runs inside the child: builds a client through the registry and reads the portal.
const CHILD_SCRIPT = `
const { SigaaClient } = await import(${JSON.stringify(resolve("dist/packages/sigaa-client/src/client.js"))});
const client = new SigaaClient(process.argv[1], process.argv[2]);
try {
  process.stdout.write(JSON.stringify((await client.listTurmas()).map(turma => turma.code)));
} finally {
  client.close();
}
`;

test("installMockOrigin swaps the UFPB provider and restores it", () => {
  const restore = installMockOrigin("http://127.0.0.1:9");
  try {
    assert.equal(getInstitution("ufpb").profile.logonUrl, "http://127.0.0.1:9/sigaa/logon.jsf");
    assert.equal(getInstitution().profile.key, "ufpb");
  } finally {
    restore();
  }
  assert.equal(getInstitution("ufpb").profile, PROFILE);
});

test("a process started with --import mock-origin signs in to the mock", async () => {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ password });
  try {
    const child = spawn(
      process.execPath,
      ["--import", resolve("dist/tests/support/mock-origin.js"), "--input-type=module", "-e", CHILD_SCRIPT, "aluno.teste", password],
      { env: { PATH: process.env.PATH ?? "", [ORIGIN_ENV]: mock.origin, SIGAA_ALTCHA_BACKEND: "cpu" } },
    );
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
    const status = await new Promise<number | null>(done => child.on("close", done));
    const text = Buffer.concat(output).toString("utf8");
    assert.equal(status, 0, text);
    assert.deepEqual(JSON.parse(text), ["DSCO00022", "1404138"]);
    assert.equal(mock.state.logins, 1);
  } finally {
    await mock.close();
  }
});
