/**
 * A SigaaClient that runs on an exported SIGAA session and never on a password
 * (TS port of the hosted cookie client, PR #50), against the loopback mock UFPB.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";

import { LoginRejectedError } from "../../packages/core/src/domain/errors.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { parseCookieHeader } from "../../packages/sigaa-client/src/institutions/auth-session.js";
import { installMockOrigin } from "../support/mock-origin.js";
import {
  CHALLENGE_PATH,
  LOGON_PATH,
  type MockUfpb,
  type MockUfpbOptions,
  startMockUfpb,
} from "../mock-ufpb/server.js";

const USERNAME = "aluno.teste";
const SESSION_COOKIE = "JSESSIONID";
const SIGSCOOKIE = "sigscookie";
// The password login's portal entry: GET portal/discente/ and its redirect.
const LOGIN_PORTAL_REQUESTS = 2;

interface Exported {
  mock: MockUfpb;
  header: string;
  password: string;
  /** Requests the mock had served when the header was exported. */
  exportedAt: number;
}

async function withExportedSession(
  options: MockUfpbOptions,
  use: (exported: Exported) => Promise<void>,
): Promise<void> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const restore = installMockOrigin(mock.origin);
  try {
    const client = new SigaaClient(USERNAME, password, { institution: "ufpb" });
    let header: string;
    try {
      header = await client.exportSessionCookie();
    } finally {
      client.close();
    }
    await use({ mock, header, password, exportedAt: mock.requests.length });
  } finally {
    restore();
    await mock.close();
  }
}

function since(exported: Exported) {
  return exported.mock.requests.slice(exported.exportedAt);
}

function assertNoPasswordLogin(exported: Exported): void {
  const logins = since(exported).filter(request => request.path.split("?")[0] === LOGON_PATH
    || request.path.split("?")[0] === CHALLENGE_PATH);
  assert.deepEqual(logins, []);
  assert.equal(exported.mock.state.logins, 1);
}

test("exportSessionCookie returns the SIGAA session cookies of a password login", async () => {
  await withExportedSession({ sigscookie: true }, async ({ header }) => {
    assert.deepEqual(Object.keys(parseCookieHeader(header)).sort(), [SESSION_COOKIE, SIGSCOOKIE]);
  });
});

test("an exported cookie drives a fresh client that never logs in with a password", async () => {
  await withExportedSession({ sigscookie: true }, async exported => {
    const client = SigaaClient.fromSessionCookie(USERNAME, exported.header, { institution: "ufpb" });
    try {
      assert.equal(client.session.password, null);
      const turmas = await client.listTurmas();
      assert.ok(turmas.length > 0);
      await client.getGrades();
    } finally {
      client.close();
    }
    assertNoPasswordLogin(exported);
  });
});

test("a session expired before the first read fails with an auth error, without a password", async () => {
  await withExportedSession({ expireAfter: LOGIN_PORTAL_REQUESTS }, async exported => {
    const client = SigaaClient.fromSessionCookie(USERNAME, exported.header, { institution: "ufpb" });
    try {
      await assert.rejects(client.listTurmas(), (error: unknown) =>
        error instanceof LoginRejectedError && /expired/.test(error.message));
    } finally {
      client.close();
    }
    assertNoPasswordLogin(exported);
  });
});

test("a session dying mid-use fails with an auth error instead of re-logging in", async () => {
  // The replay's portal entry is two more requests; the next one finds the session dead.
  await withExportedSession({ expireAfter: LOGIN_PORTAL_REQUESTS * 2 }, async exported => {
    const client = SigaaClient.fromSessionCookie(USERNAME, exported.header, { institution: "ufpb" });
    try {
      await client.listTurmas();
      const error = await client.getGrades().then(() => null, (failure: unknown) => failure);
      assert.ok(error instanceof LoginRejectedError, String(error));
      assert.match(error.message, /expired/);
      assert.ok(!error.message.includes(exported.header) && !String(error.stack).includes(exported.header));
      // Every later call fails the same way, without another request or replay.
      const before = exported.mock.requests.length;
      await assert.rejects(client.getGrades(), LoginRejectedError);
      assert.equal(exported.mock.requests.length, before);
    } finally {
      client.close();
    }
    assertNoPasswordLogin(exported);
  });
});

test("a JSESSIONID rotated mid-use replaces the replayed one and is what gets exported", async () => {
  await withExportedSession({ rotateSessionAfter: LOGIN_PORTAL_REQUESTS * 2 }, async exported => {
    const client = SigaaClient.fromSessionCookie(USERNAME, exported.header, { institution: "ufpb" });
    try {
      await client.listTurmas();
      const rotatedAt = exported.mock.requests.length;
      await client.getGrades();
      await client.getGrades();
      // Sent once, never as the replayed value next to the rotated one.
      for (const names of exported.mock.sentCookieNames.slice(rotatedAt)) {
        assert.equal(names.filter(name => name === SESSION_COOKIE).length, 1, names.join("; "));
      }
      const rotated = await client.exportSessionCookie();
      assert.notEqual(parseCookieHeader(rotated)[SESSION_COOKIE], parseCookieHeader(exported.header)[SESSION_COOKIE]);
      assert.deepEqual(Object.keys(parseCookieHeader(rotated)), [SESSION_COOKIE]);
      // The rotated export drives another fresh client.
      const next = SigaaClient.fromSessionCookie(USERNAME, rotated, { institution: "ufpb" });
      try {
        assert.ok((await next.listTurmas()).length > 0);
      } finally {
        next.close();
      }
    } finally {
      client.close();
    }
    assertNoPasswordLogin(exported);
  });
});

test("the export carries only cookies SIGAA itself receives, one per name", async () => {
  await withExportedSession({}, async ({ password }) => {
    // A password login holds SIGAA's own Set-Cookie (Path=/sigaa), not a replayed copy.
    const client = new SigaaClient(USERNAME, password, { institution: "ufpb" });
    try {
      await client.listTurmas();
      // The mailbox keeps its own session cookie on its own path (another host at UFPB).
      await client.listMessages();
      const jar = client.session.client.cookies;
      jar.set("tracker", randomBytes(4).toString("hex"), { domain: "example.org", path: "/" });
      jar.set("sigadmin", randomBytes(4).toString("hex"), { domain: "sigadmin.ufpb.br", path: "/" });
      // Same name, another path: SIGAA reads the most specific one, so only it is exported.
      const shadowed = randomBytes(8).toString("hex");
      jar.set(SESSION_COOKIE, shadowed, { domain: "127.0.0.1", path: "/" });
      const exported = parseCookieHeader(await client.exportSessionCookie());
      assert.deepEqual(Object.keys(exported), [SESSION_COOKIE]);
      assert.notEqual(exported[SESSION_COOKIE], shadowed);
    } finally {
      client.close();
    }
  });
});

test("neither the client nor its errors show the session cookie", async () => {
  await withExportedSession({}, async ({ header }) => {
    const value = parseCookieHeader(header)[SESSION_COOKIE];
    const client = SigaaClient.fromSessionCookie(USERNAME, header, { institution: "ufpb" });
    try {
      await client.listTurmas();
      assert.ok(!inspect(client, { depth: Infinity, showHidden: true }).includes(value));
    } finally {
      client.close();
    }
  });
});

test("a header that is not a SIGAA session is refused before any request", async () => {
  await withExportedSession({}, async exported => {
    const notACookie = randomBytes(12).toString("base64url");
    const client = SigaaClient.fromSessionCookie(USERNAME, notACookie, { institution: "ufpb" });
    try {
      const error = await client.listTurmas().then(() => null, (failure: unknown) => failure);
      assert.ok(error instanceof Error && !error.message.includes(notACookie));
    } finally {
      client.close();
    }
    assert.deepEqual(since(exported), []);
  });
});
