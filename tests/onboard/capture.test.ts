/**
 * The read-only capture boundary and the private capture files.
 * Mirrors tests/test_onboard_capture.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Capability } from "../../packages/core/src/domain/capabilities.js";
import { ValueError } from "../../packages/core/src/domain/python.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { Session } from "../../packages/sigaa-client/src/http/session.js";
import { PROFILE as UFPB, UfpbNavigator } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import {
  capture,
  privateDirectory,
  privateWrite,
  ReadOnlySession,
  ReadOnlyViolation,
  validateOutput,
} from "../../packages/sigaa-client/src/onboard/capture.js";
import { FEATURES, type Feature } from "../../packages/sigaa-client/src/onboard/features.js";
import { probe } from "../../packages/sigaa-client/src/onboard/probe.js";
import { startMockUfpb } from "../mock-ufpb/server.js";
import { installMockOrigin } from "../support/mock-origin.js";
import { html, loopbackProfile, redirect, startServer } from "../support/loopback.js";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const PERMISSION_BITS = 0o777;
const USERNAME = "test-student";

function secret(): string {
  return randomBytes(16).toString("base64url");
}

function scratch(t: { after: (fn: () => void) => void }): string {
  // realpath: macOS's tmpdir sits behind the /var symlink, which capture refuses.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sigaa-capture-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function modeOf(path: string): number {
  return lstatSync(path).mode & PERMISSION_BITS;
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

const SUBMISSIONS: ReadonlyArray<Record<string, string | string[]>> = [
  { "form:botaoSubmissao": "x" }, { form: "CONFIRMAR" },
  { "form:btaoSelecionarTurmas": ["x"] }, { foo: ["ok", "submeter"] },
];

for (const data of SUBMISSIONS) {
  test(`read-only capture refuses the submission control ${JSON.stringify(data)}`, () => {
    assert.throws(() => ReadOnlySession.validatePost(data), ReadOnlyViolation);
  });
}

test("the transport guard cannot be bypassed by a navigator", async t => {
  const server = await startServer(() => html("ok"));
  t.after(() => server.close());
  const profile = loopbackProfile(UFPB, server.origin);
  const session = new Session(USERNAME, secret(), { profile, navigator: new UfpbNavigator(profile) });
  t.after(() => session.close());
  new ReadOnlySession(session);
  await assert.rejects(session.client.post(profile.avaUrl, { data: { "form:botaoSubmissao": "x" } }), ReadOnlyViolation);
  await assert.rejects(session.client.request("PUT", profile.avaUrl, { data: { form: "form" } }),
    { name: "ReadOnlyViolation", message: "capture refused a non-navigation HTTP method" });
  await assert.rejects(session.client.post(profile.avaUrl, { content: Buffer.from("{}"), headers: { "Content-Type": "application/json" } }),
    { name: "ReadOnlyViolation", message: "capture only allows URL-encoded navigation forms" });
  assert.deepEqual(server.requests, []);
  await session.client.post(profile.avaUrl, { data: { formMenu: "formMenu" } });
  assert.equal(server.requests.length, 1);
});

test("private writes refuse symlinks and overwrites", t => {
  const root = scratch(t);
  const directory = join(root, "private");
  privateDirectory(directory);
  const target = join(directory, "body");
  privateWrite(target, Buffer.from("original"));
  assert.equal(modeOf(directory), PRIVATE_DIRECTORY_MODE);
  assert.equal(modeOf(target), PRIVATE_FILE_MODE);
  assert.throws(() => privateWrite(target, Buffer.from("replacement")), { name: "FileExistsError" });
  const link = join(root, "link");
  symlinkSync(directory, link);
  assert.throws(() => privateDirectory(join(link, "child")), { name: "ValueError", message: /symlinks/ });
  assert.equal(readFileSync(target, "utf8"), "original");
});

test("the recorder keeps only the last non-redirect response", async t => {
  const server = await startServer(request => (request.path === "/start" ? redirect("/final") : html(request.path)));
  t.after(() => server.close());
  const profile = loopbackProfile(UFPB, server.origin);
  const session = new Session(USERNAME, secret(), { profile, navigator: new UfpbNavigator(profile) });
  t.after(() => session.close());
  const recorder = new ReadOnlySession(session);
  await session.client.get(`${server.origin}/start`);
  assert.equal(recorder.lastResponse?.text, "/final");
  await session.client.get(`${server.origin}/other`);
  assert.equal(recorder.lastResponse?.text, "/other");
});

test("the capture destination must be ignored and untracked", t => {
  const root = scratch(t);
  git(root, "init", "-q");
  writeFileSync(join(root, ".gitignore"), "/captures/\n");
  assert.equal(validateOutput(join(root, "captures")), join(root, "captures"));
  assert.throws(() => validateOutput(join(root, "tests", "fixtures")), { name: "ValueError", message: /Git-ignored/ });
  assert.ok(!existsSync(join(root, "tests")));
  mkdirSync(join(root, "captures"));
  writeFileSync(join(root, "captures", "tracked.body"), "synthetic");
  git(root, "add", "-f", "captures/tracked.body");
  assert.throws(() => validateOutput(join(root, "captures")), { name: "ValueError", message: /tracked/ });
  assert.throws(() => validateOutput(join(root, ".git", "captures")), { name: "ValueError", message: /metadata/ });
});

test("a nested repository cannot bypass the outer ignore rules", t => {
  const root = scratch(t);
  git(root, "init", "-q");
  const nested = join(root, "nested");
  mkdirSync(nested);
  git(nested, "init", "-q");
  writeFileSync(join(nested, ".git", "info", "exclude"), "/captures/\n");
  assert.throws(() => validateOutput(join(nested, "captures")), { name: "ValueError", message: /Git-ignored/ });
});

/** A capture run against the mock UFPB in this process. */
async function mockCapture(
  t: { after: (fn: () => void | Promise<void>) => void },
  options: { features?: readonly Feature[]; failTurmas?: () => Error } = {},
) {
  const password = secret();
  const mock = await startMockUfpb({ password });
  t.after(() => mock.close());
  t.after(installMockOrigin(mock.origin));
  const root = scratch(t);
  const settings = { institution: "ufpb", requireCredentials: (): [string, string] => [USERNAME, password] };
  const failTurmas = options.failTurmas;
  const openClient = failTurmas
    ? (username: string, pass: string, institution: string) => {
      const client = new SigaaClient(username, pass, { institution });
      client.listTurmas = () => Promise.reject(failTurmas());
      return client;
    }
    : undefined;
  const [directory, manifest] = await capture(settings, { output: join(root, "captures"), features: options.features, openClient });
  return { mock, directory, manifest };
}

test("capture keeps HTTP bytes, metadata and two class contexts", async t => {
  const classPage: Feature = {
    ...FEATURES.find(feature => feature.key === "news") as Feature,
    key: "class",
    capability: Capability.PORTAL,
  };
  const enroll: Feature = { ...classPage, key: "enroll", needsTurma: false, optIn: true };
  const cached: Feature = { ...classPage, key: "cached", needsTurma: false, fetcher: async () => "<html>served from memory</html>" };
  const { directory, manifest } = await mockCapture(t, { features: [classPage, enroll, cached] });
  const entries = manifest.entries;
  assert.deepEqual(entries.slice(0, 2).map(entry => entry.turma_id), ["369279", "369164"]);
  assert.ok(entries.slice(2).every(entry => entry.status === "not_captured"));
  assert.equal(entries.at(-1)?.feature, "cached");
  assert.equal(entries.at(-1)?.error_type, "CaptureUnavailable");
  assert.ok(!("file" in (entries.at(-1) as object)));
  assert.ok(!("error_type" in entries[2]));
  for (const entry of entries.slice(0, 2)) {
    const body = readFileSync(join(directory, entry.file as string));
    assert.equal(entry.sha256, createHash("sha256").update(body).digest("hex"));
    assert.equal(entry.method, "POST");
    assert.equal(entry.http_status, 200);
    assert.equal(entry.status, "captured");
  }
  for (const name of readdirSync(directory)) assert.equal(modeOf(join(directory, name)), PRIVATE_FILE_MODE);
  assert.equal(modeOf(directory), PRIVATE_DIRECTORY_MODE);
  assert.equal(JSON.parse(readFileSync(join(directory, "identity.json"), "utf8")).username, USERNAME);
});

for (const failure of [() => new ValueError("private exception details"), () => new RangeError("private exception details")]) {
  test(`a failed class lookup (${failure().name}) survives capture and probe`, async t => {
    const { directory, manifest } = await mockCapture(t, { failTurmas: failure });
    const classKeys = new Set(FEATURES.filter(feature => feature.needsTurma).map(feature => feature.key));
    const entries = manifest.entries.filter(entry => classKeys.has(entry.feature));
    assert.ok(entries.length && entries.every(entry => entry.status === "nav_failed"));
    assert.ok(entries.every(entry => entry.error_type === failure().name));
    assert.ok(!JSON.stringify(manifest).includes("private exception details"));
    const rows = probe(directory).features.filter(row => classKeys.has(row.feature));
    assert.ok(rows.length && rows.every(row => row.status === "nav_failed"));
  });
}
