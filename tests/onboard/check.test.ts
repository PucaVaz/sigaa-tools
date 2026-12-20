/**
 * `sigaa onboard check`: the private-data scan and the probe gate compared
 * with sigaa/onboard/check.py on the same Git repositories and captures, and
 * the test/lint gate run through an injected runner (never this repository's
 * own `npm test`). Mirrors the check tests of tests/test_onboard_verify.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { check, type CheckRunner, privacyFindings } from "../../packages/sigaa-client/src/onboard/check.js";
import { readFixture } from "../support/parser-parity.js";
import { referencePython } from "../support/reference-python.js";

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

function commit(root: string): void {
  git(root, "add", ".");
  git(root, "commit", "-qm", "Test fixture");
}

/** A capture with one sample of `feature` read from `fixture`, as tests/test_onboard_verify.py builds it. */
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

// Python's check() with the pytest/ruff runs stubbed out: only the scan and the probe gate are compared.
const PYTHON_CHECK = `
import json, subprocess, sys
from pathlib import Path
from sigaa.onboard import check as module
real_run = subprocess.run
def run(command, *args, **kwargs):
    if command[0] == sys.executable:
        return subprocess.CompletedProcess(command, 0)
    return real_run(command, *args, **kwargs)
module.subprocess.run = run
outcomes = []
for call in json.load(sys.stdin):
    try:
        if call["kind"] == "privacy":
            ok = module.privacy_findings(Path(call["root"]), call["identity"], call.get("base"))
        else:
            ok = module.check(Path(call["root"]), Path(call["directory"]), call.get("explanations"), base_ref=call.get("base"))
            ok.pop("checks", None)
        outcomes.append({"ok": ok})
    except Exception as exc:
        outcomes.append({"error": f"{type(exc).__name__}: {exc}"})
print(json.dumps(outcomes))
`;

interface Call {
  kind: "privacy" | "check";
  root: string;
  identity?: Identity;
  directory?: string;
  explanations?: unknown;
  base?: string;
}

function pythonOutcomes(calls: Call[]): unknown[] | null {
  const python = referencePython();
  if (!python) return null;
  const run = spawnSync(python, ["-c", PYTHON_CHECK], {
    input: JSON.stringify(calls), encoding: "utf8", env: { PATH: process.env.PATH ?? "", PYTHONPATH: resolve(".") },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as unknown[];
}

const passing: CheckRunner = () => 0;

function tsOutcome(call: Call): unknown {
  try {
    if (call.kind === "privacy") return { ok: privacyFindings(call.root, call.identity as Identity, call.base ?? null) };
    const { checks: _checks, ...rest } = check(call.root, call.directory as string, call.explanations, call.base ?? null, passing) as Record<string, unknown>;
    return { ok: rest };
  } catch (error) {
    return { error: `${(error as Error).name}: ${(error as Error).message}` };
  }
}

function assertMatchesReference(t: { skip: (message: string) => void }, calls: Call[]): unknown[] | null {
  const reference = pythonOutcomes(calls);
  if (reference === null) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return null;
  }
  calls.forEach((call, index) => assert.deepStrictEqual(tsOutcome(call), reference[index], JSON.stringify(call)));
  return reference;
}

const CLAUDIA = { name: "Cláudia Vieira" };

function nameIdentity(): Identity {
  return { username: token(), matricula: token(), name: "JOSÉ ANTÔNIO DA COSTA", email: "jose.costa@academico.ufpb.br" };
}

/** One file per case, each in its own repository: [content, identity]. */
function singleFileCases(t: { after: (fn: () => void) => void }): Call[] {
  const cases: Array<[string | Buffer, Identity]> = [
    ["<td>Antonio</td>", nameIdentity()], ["<p>Prof. COSTA</p>", nameIdentity()], ["contato: jose.costa", nameIdentity()],
    ["<td>COSTAS</td>", nameIdentity()], ["<td>da</td>", nameIdentity()], ["<td>José Silva</td>", nameIdentity()],
    ["<p>Cl&aacute;udia</p>", CLAUDIA], ["<p>Cl&#225;udia</p>", CLAUDIA], ["<b>Cl</b>áudia", CLAUDIA],
    ["<span>Cláudia</span><span>Vieira</span>", CLAUDIA],
    ...["latin1", "utf16le"].map((encoding): [Buffer, Identity] => [Buffer.from("<p>Cláudia Vieira</p>", encoding as BufferEncoding), CLAUDIA]),
    [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>Cláudia Vieira</p>", "utf16le")]), CLAUDIA],
    [Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("<p>Cláudia Vieira</p>", "utf16le").swap16()]), CLAUDIA],
    [Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), ...[..."<p>Cláudia Vieira</p>"].map(char => {
      const unit = Buffer.alloc(4);
      unit.writeUInt32LE(char.codePointAt(0) as number);
      return unit;
    })]), CLAUDIA],
    [Buffer.concat([Buffer.from("<p>Cl"), Buffer.from([0xe1, 0x80, 0x81]), Buffer.from("udia Vieira \x93</p>", "latin1")]), CLAUDIA],
    [Buffer.from([0xff, 0xfe, 0x01]), {}], [Buffer.from([0xff, 0xfe, 0, 0, 0, 0, 0x11, 0]), {}], [Buffer.from([0xfe, 0xff, 0xd8, 0x00]), {}],
    [`<input value="${token()}" name="javax.faces.ViewState">`, {}],
    [`<input name="javax.faces.ViewState" value="j_id12"><input type="password" value="${token()}"><input type="password" value="${token()}">`, {}],
    ["cpf 529.982.247-25 and 52998224725", {}], ["cpf 11111111111 12345678901", {}], ["valid ５２９９８２２４７２５ digits", {}],
    ["JSESSIONID=ABCDEF0123456789", {}], ["Set-Cookie: sigscookie=abc; Path=/", {}], ["cookie : a=b", {}],
    ["jseſſionid: ABCDEFGH12", {}], ["JSESSİONID=abcdefgh1", {}],
    ['<input name="javax.faces.ViewState" id="x" value="AbC123">', {}], ["<input name='javax.faces.ViewState' value='j_id3'>", {}],
    ["nothing here", { username: "", name: null, nested: { list: ["Fulano Beltrano", 3] } }], ["fulano beltrano", { nested: { list: ["Fulano Beltrano"] } }],
  ];
  return cases.map(([content, identity]) => {
    const root = repo(t);
    writeFileSync(join(root, "fixture.html"), content);
    return { kind: "privacy" as const, root, identity };
  });
}

test("the privacy scan matches the reference file by file", t => {
  const reference = assertMatchesReference(t, singleFileCases(t));
  if (reference) assert.ok(reference.some(outcome => JSON.stringify(outcome).includes('"identity"')));
});

test("the privacy scan matches the reference across committed, staged, working and untracked sources", t => {
  const secret = token();
  const identity = { matricula: secret, name: "Fulano Beltrano", username: token() };
  const root = repo(t);
  writeFileSync(join(root, "README"), "base");
  commit(root);
  git(root, "branch", "-M", "fixture-work");
  git(root, "branch", "scan-base");
  writeFileSync(join(root, "committed.html"), secret);
  mkdirSync(join(root, "tests", "captures"), { recursive: true });
  writeFileSync(join(root, "tests", "captures", "page.body"), "private");
  writeFileSync(join(root, "store.db"), "x");
  writeFileSync(join(root, ".env.local"), "x");
  writeFileSync(join(root, "clean.txt"), "public");
  commit(root);
  writeFileSync(join(root, "committed.html"), "sanitized working copy");
  writeFileSync(join(root, "staged.html"), `<p>${identity.name}</p>`);
  git(root, "add", "staged.html");
  writeFileSync(join(root, "staged.html"), "sanitized");
  writeFileSync(join(root, "clean.txt"), "Set-Cookie: a=b");
  writeFileSync(join(root, "notes.PDF"), "fine");
  writeFileSync(join(root, "report.pdf"), "x");
  symlinkSync("README", join(root, "link"));
  writeFileSync(join(root, "Beltrano.txt"), "file names are scanned too");
  const unborn = repo(t);
  writeFileSync(join(unborn, "a.html"), secret);
  git(unborn, "add", "a.html");
  const calls: Call[] = [
    { kind: "privacy", root, identity, base: "scan-base" },
    { kind: "privacy", root, identity },
    { kind: "privacy", root, identity, base: "missing-base" },
    { kind: "privacy", root: unborn, identity },
    { kind: "privacy", root: scratch(t), identity },
  ];
  const reference = assertMatchesReference(t, calls);
  if (reference) {
    const sources = new Set((reference[0] as { ok: Array<{ source: string }> }).ok.map(finding => finding.source));
    assert.deepEqual([...sources].sort(), ["committed", "staged", "untracked", "working"]);
    assert.ok(!JSON.stringify(reference).includes(secret));
  }
});

test("the check verdict matches the reference: identity, findings, unresolved features, explanations", t => {
  const root = repo(t);
  const outside = scratch(t);
  const identity = { username: token(), name: "Fulano Beltrano", matricula: token() };
  const complete = captureDir(outside, identity);
  const calls: Call[] = [
    { kind: "check", root, directory: captureDir(outside, {}) },
    { kind: "check", root, directory: captureDir(outside, { ...identity, matricula: "" }) },
    { kind: "check", root, directory: captureDir(outside, null) },
    { kind: "check", root, directory: complete },
    { kind: "check", root, directory: complete, explanations: { grades: "SIGAA answered 500 on the live run" } },
    { kind: "check", root, directory: complete, explanations: { grades: "  ", plan: null } },
    { kind: "check", root, directory: complete, explanations: { grades: 0, plan: "covered" } },
    { kind: "check", root, directory: complete, explanations: [] },
    { kind: "check", root, directory: captureDir(outside, identity, "professors", "professors_empty.html") },
    { kind: "check", root, directory: captureDir(outside, identity, "grades", "auth_redirect.html") },
    { kind: "check", root, directory: complete, base: "missing-base" },
  ];
  const leaky = repo(t);
  writeFileSync(join(leaky, "fixture.html"), "<td>Beltrano</td>");
  calls.push({ kind: "check", root: leaky, directory: complete });
  const reference = assertMatchesReference(t, calls);
  if (reference) assert.ok(reference.some(outcome => JSON.stringify(outcome).includes('"unresolved_features":[]')));
});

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
