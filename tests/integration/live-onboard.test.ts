/**
 * `sigaa onboard probe --from` and `onboard report --from` over local capture
 * directories built from the sanitized fixtures, compared with the reference.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { type MockUfpbOptions, PORTAL_ACTION_PATH, requestTo, startMockUfpb } from "../mock-ufpb/server.js";
import { readFixture } from "../support/parser-parity.js";
import { referencePython } from "../support/reference-python.js";
import { pristineRegistry } from "../support/pristine-registry.js";
import {
  type CliResult,
  type FileSnapshot,
  liveEnv,
  portOf,
  removeSandbox,
  runCli,
  sandbox,
  type Sandbox,
  type Side,
  snapshot,
} from "../support/live-parity.js";

interface CaptureEntry {
  feature: string;
  fixture?: string;
  status?: string;
  turma_id?: string;
  encoding?: string;
  sigaa_version?: string;
  tamper?: boolean;
}

function buildCapture(root: string, name: string, institution: string, entries: CaptureEntry[]): string {
  const directory = join(root, name);
  mkdirSync(directory);
  const manifestEntries = entries.map((entry, index) => {
    if (!entry.fixture) return { feature: entry.feature, status: entry.status ?? "nav_failed" };
    const body = Buffer.from(readFixture(entry.fixture), "utf8");
    const file = `${index}.body`;
    writeFileSync(join(directory, file), body);
    const sha256 = createHash("sha256").update(entry.tamper ? Buffer.from("other") : body).digest("hex");
    return {
      feature: entry.feature, status: entry.status ?? "captured", file, sha256,
      turma_id: entry.turma_id ?? "369279", encoding: entry.encoding ?? "utf-8",
      ...(entry.sigaa_version ? { sigaa_version: entry.sigaa_version } : {}),
    };
  });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ institution, captured_at: "2026-09-21T000000Z", entries: manifestEntries }));
  return directory;
}

const FULL: CaptureEntry[] = [
  { feature: "student", fixture: "portal.html", sigaa_version: "3.12.40" },
  { feature: "turmas", fixture: "portal.html" },
  { feature: "deadlines", fixture: "portal.html" },
  { feature: "grades", fixture: "grades.html", sigaa_version: "3.12.41" },
  { feature: "extension", fixture: "extensao_documentos.html" },
  { feature: "curriculum", fixture: "curriculum.json" },
  { feature: "turma_grades", fixture: "vernotas.html" },
  { feature: "attendance", fixture: "frequencia.html" },
  { feature: "plan", fixture: "plano.html" },
  { feature: "professors", fixture: "participantes.html" },
  { feature: "classmates", fixture: "participantes.html" },
  { feature: "materials", fixture: "materials.html" },
  { feature: "news", fixture: "turma.html" },
  { feature: "news", fixture: "news_empty.html" },
  { feature: "activity_topics", fixture: "turma_topicos.html" },
  { feature: "task_list", fixture: "tarefas.html" },
  { feature: "news_body", fixture: "news_remote_class_body.html" },
  { feature: "task", fixture: "tarefa.html" },
  { feature: "matricula", status: "unsupported" },
];

const BROKEN: CaptureEntry[] = [
  { feature: "student", fixture: "auth_redirect.html" },
  { feature: "grades", fixture: "grades_changed_markup.html" },
  { feature: "attendance", fixture: "frequencia.html", tamper: true },
  { feature: "plan", fixture: "plano.html", encoding: "no-such-codec" },
  { feature: "task", status: "weird" },
  { feature: "news", status: "nav_failed" },
];

async function runSide(side: Side, python: string, commands: string[][]): Promise<{ results: CliResult[]; files: ReturnType<typeof snapshot> }> {
  const box = sandbox();
  try {
    const env = liveEnv(side, box, { credentials: null });
    const results: CliResult[] = [];
    for (const args of commands) results.push(await runCli(side, python, box, args, env));
    return { results, files: snapshot(box.work) };
  } finally {
    removeSandbox(box);
  }
}

test("onboard probe and report match the reference over local captures", async t => {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "sigaa-captures-"));
  try {
    const full = buildCapture(root, "full", "ufpb", FULL);
    const broken = buildCapture(root, "broken", "ufpb", BROKEN);
    const ufg = buildCapture(root, "ufg", "ufg", [{ feature: "student", fixture: "ufg/portal.html" }]);
    const linked = buildCapture(root, "linked", "ufpb", [{ feature: "student", fixture: "portal.html" }]);
    rmSync(join(linked, "0.body"));
    symlinkSync(resolve("tests/fixtures/portal.html"), join(linked, "0.body"));
    const commands = [
      ["onboard", "probe", "--from", full], ["onboard", "probe", "--from", full, "--json"],
      ["onboard", "probe", "--from", broken], ["onboard", "probe", "--from", ufg], ["onboard", "probe", "--from", linked],
      ["onboard", "report", "--from", full], ["onboard", "report", "--from", broken], ["onboard", "report", "--from", ufg],
    ];
    const reference = await runSide("python", python, commands);
    const candidate = await runSide("typescript", python, commands);
    commands.forEach((args, index) => assert.deepStrictEqual(candidate.results[index], reference.results[index], args.join(" ")));
    assert.deepStrictEqual(candidate.files, reference.files, "written reports");
    assert.match(reference.results[0].stdout, /"status": "ok"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


// --- live capture against the mock UFPB ------------------------------------

const USERNAME = "aluno.teste";
// A capture directory is named after the UTC time it started, to the microsecond.
const STAMP_RE = /\d{4}-\d{2}-\d{2}T\d{6}\.\d{6}Z/g;
const STAMP = "<stamp>";

interface LiveScenario {
  mock?: MockUfpbOptions;
  withPassword?: boolean;
  /** Leave the providers on their real hosts: for commands refused before any request. */
  realOrigin?: boolean;
  /** Prepare the working directory before the commands run. */
  setup?: (work: string) => void;
  commands: string[][];
}

interface LiveRun {
  results: CliResult[];
  files: FileSnapshot[];
}

/**
 * An uncaught exception's traceback reduced to what the TypeScript CLI prints:
 * the exception lines after the indented stack frames.
 */
function exceptionLines(stderr: string): string {
  const start = stderr.indexOf("Traceback (most recent call last):\n");
  if (start === -1) return stderr;
  const lines = stderr.slice(start).split("\n");
  const lastFrame = lines.findLastIndex(line => line.startsWith("  "));
  return stderr.slice(0, start) + lines.slice(lastFrame + 1).join("\n");
}

function withoutStamps(text: string): string {
  return text.replace(STAMP_RE, STAMP);
}

/** Capture times are per run: normalize them in output, file names and JSON files; leave Git metadata out. */
function normalizeRun(run: LiveRun): LiveRun {
  return {
    results: run.results.map(result => ({ ...result, stdout: withoutStamps(result.stdout), stderr: withoutStamps(exceptionLines(result.stderr)) })),
    // Git metadata carries commit times and index stat data, not command output.
    files: run.files.filter(file => !file.name.startsWith(".git/")).map(file => ({
      ...file,
      name: withoutStamps(file.name),
      content: file.name.endsWith(".json")
        ? Buffer.from(withoutStamps(Buffer.from(file.content, "base64").toString("utf8"))).toString("base64")
        : file.content,
    })),
  };
}

async function runLiveSide(side: Side, python: string, scenario: LiveScenario, ports: { sigaa: number }): Promise<LiveRun> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ password, ...scenario.mock, port: ports.sigaa });
  ports.sigaa = portOf(mock.origin);
  let box: Sandbox | null = null;
  try {
    box = sandbox();
    scenario.setup?.(box.work);
    const credentials = scenario.withPassword === false ? { username: USERNAME } : { username: USERNAME, password };
    const env = liveEnv(side, box, { credentials, origin: scenario.realOrigin ? undefined : mock.origin });
    const results: CliResult[] = [];
    for (const args of scenario.commands) results.push(await runCli(side, python, box, args, env));
    return normalizeRun({ results, files: snapshot(box.work) });
  } finally {
    if (box) removeSandbox(box);
    await mock.close();
  }
}

async function assertLiveParity(t: { skip: (message: string) => void }, scenario: LiveScenario): Promise<LiveRun | null> {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return null;
  }
  const ports = { sigaa: 0 };
  const reference = await runLiveSide("python", python, scenario, ports);
  const candidate = await runLiveSide("typescript", python, scenario, ports);
  for (const [index, args] of scenario.commands.entries()) {
    assert.deepStrictEqual(candidate.results[index], reference.results[index], `sigaa ${args.join(" ")}`);
  }
  assert.deepStrictEqual(candidate.files, reference.files, "written files");
  return reference;
}

function gitInit(work: string, ignore?: string): void {
  spawnSync("git", ["init", "-q", work], { stdio: "ignore" });
  if (ignore !== undefined) writeFileSync(join(work, ".gitignore"), ignore);
}

test("onboard capture and live probe match the reference against the mock", async t => {
  const reference = await assertLiveParity(t, {
    commands: [
      ["onboard", "capture"],
      ["onboard", "capture", "--json", "--include-matricula", "--out", "private/caps"],
      ["onboard", "probe", "--institution", "ufpb"],
      ["onboard", "probe", "--json"],
    ],
  });
  if (reference) {
    assert.equal(reference.results[0].status, 0, reference.results[0].stderr);
    assert.match(reference.results[0].stdout, /"captured": 27/);
    assert.ok(reference.files.some(file => file.name.endsWith("matricula.body")), "the opt-in page was captured");
  }
});

test("capture failures match the reference: HTTP errors, empty news, changed markup", async t => {
  const portalPost = requestTo("POST", PORTAL_ACTION_PATH);
  const scenarios: Array<[MockUfpbOptions, string]> = [
    [{ faults: [{ match: portalPost, kind: "500", times: 1 }] }, '"error_type": "HTTPStatusError"'],
    [{ emptyNews: true }, '"error_type": "CaptureUnavailable"'],
    [{ changedMarkup: true }, '"error_type": "NewsParseError"'],
  ];
  for (const [mock, expected] of scenarios) {
    const reference = await assertLiveParity(t, { mock, commands: [["onboard", "capture"], ["onboard", "probe"]] });
    if (reference) {
      const manifest = reference.files.find(file => file.name.endsWith("manifest.json"));
      assert.ok(manifest && Buffer.from(manifest.content, "base64").toString("utf8").includes(expected), expected);
    }
  }
});

test("capture refusals match the reference: credentials, login, destination", async t => {
  const stderrOf = (run: LiveRun | null) => run?.results.map(result => result.stderr) ?? [];
  const noPassword = await assertLiveParity(t, { withPassword: false, commands: [["onboard", "capture"], ["onboard", "probe"]] });
  assert.ok(stderrOf(noPassword).every(line => line.startsWith("sigaa.errors.MissingCredentialsError: ")), stderrOf(noPassword).join());
  const rejected = await assertLiveParity(t, { mock: { rejectLogin: true }, commands: [["onboard", "capture"], ["onboard", "probe"]] });
  assert.ok(stderrOf(rejected).every(line => line.startsWith("sigaa.errors.LoginRejectedError: ")), stderrOf(rejected).join());
  const unignored = await assertLiveParity(t, {
    setup: work => gitInit(work),
    commands: [["onboard", "capture"], ["onboard", "capture", "--out", ".git/captures"], ["onboard", "probe"]],
  });
  assert.deepEqual(stderrOf(unignored), [
    "ValueError: capture output must be Git-ignored and contain no tracked files\n",
    "ValueError: capture output cannot be Git metadata\n",
    "ValueError: capture output must be Git-ignored and contain no tracked files\n",
  ].slice(0, unignored ? 3 : 0));
  const linked = await assertLiveParity(t, {
    setup: work => {
      gitInit(work, "/captures/\n");
      // Outside the working directory: the file snapshot does not follow links.
      symlinkSync(work, join(work, "..", "worklink"));
    },
    commands: [["onboard", "capture"], ["onboard", "capture", "--out", "../worklink/captures"], ["--user", "other", "onboard", "capture"]],
  });
  if (linked) {
    assert.deepEqual(linked.results.map(result => result.status), [0, 1, 0]);
    assert.equal(linked.results[1].stderr, "ValueError: capture path cannot contain symlinks\n");
  }
});

// --- login-probe ---------------------------------------------------------------

test("onboard login-probe matches the reference against the mock", async t => {
  const reference = await assertLiveParity(t, { commands: [["onboard", "login-probe"], ["onboard", "login-probe", "--json", "--institution", "ufpb"]] });
  if (reference) {
    assert.equal(reference.results[0].status, 0, reference.results[0].stderr);
    assert.match(reference.results[0].stdout, /"strategy": "jsf-logon"/);
  }
  const formless = await assertLiveParity(t, { mock: { pages: { logon: "portal.html" } }, commands: [["onboard", "login-probe"]] });
  if (formless) assert.equal(formless.results[0].status, 1);
  const failed = await assertLiveParity(t, {
    mock: { faults: [{ match: requestTo("GET", "/sigaa/logon.jsf"), kind: "500" }] },
    commands: [["onboard", "login-probe"]],
  });
  if (failed) assert.match(failed.results[0].stderr, /^httpx\.HTTPStatusError: Server error '500/);
});

test("onboard login-probe refuses unsafe URLs and unknown institutions before any request", async t => {
  const reference = await assertLiveParity(t, {
    realOrigin: true,
    commands: [
      ["onboard", "login-probe", "--url", "http://sigaa.example.invalid/sigaa/logon.jsf"],
      ["onboard", "login-probe", "--url", "https://user:secret@sigaa.example.invalid/"],
      ["onboard", "login-probe", "--url", "https://sigaa.example.invalid:8443/"],
      ["onboard", "login-probe", "--institution", "ufcg", "--url", "ftp://sigaa.example.invalid/"],
      ["onboard", "login-probe", "--institution", "nope"],
    ],
  });
  if (reference) {
    assert.ok(reference.results.every(result => result.status === 1 && result.stdout === ""));
    assert.match(reference.results[0].stderr, /^sigaa\.errors\.UnsafeUrlError: request blocked/);
  }
});

// --- init ------------------------------------------------------------------------

test("onboard init refuses bad keys and hosts like the reference", async t => {
  const reference = await assertLiveParity(t, {
    realOrigin: true,
    commands: [
      ["onboard", "init", "../bad", "--host", "https://sigaa.example.edu"],
      ["onboard", "init", "auth_x", "--host", "https://sigaa.example.edu"],
      ["onboard", "init", "example", "--host", "http://sigaa.example.edu"],
      ["onboard", "init", "example", "--host", "https://sigaa.example.edu:abc"],
      ["onboard", "init", "example"],
    ],
  });
  if (reference) {
    assert.deepEqual(reference.results.map(result => result.status), [1, 1, 1, 1, 2]);
    assert.equal(reference.results[0].stderr, "ValueError: institution key must be a short Python module name\n");
    assert.deepEqual(reference.files, []);
  }
});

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

// --- check -----------------------------------------------------------------------

const CHECK_IDENTITY = { username: "aluno.teste", name: "Fulano Beltrano", matricula: "20269999999" };

/** A capture beside the working directory (so the scan does not see it) and a Git checkout as the working directory. */
function checkSetup(
  identity: Record<string, unknown> | null, repoFiles: Record<string, string> = {}, git: "none" | "init" | "commit" = "init",
): (work: string) => void {
  return work => {
    const directory = join(work, "..", "capture");
    mkdirSync(directory);
    const body = Buffer.from(readFixture("portal.html"), "utf8");
    writeFileSync(join(directory, "page.body"), body);
    writeFileSync(join(directory, "manifest.json"), JSON.stringify({
      institution: "ufpb", captured_at: "2026-09-21T000000Z", entries: [
        { feature: "student", status: "captured", file: "page.body", turma_id: "123", sha256: createHash("sha256").update(body).digest("hex"), encoding: "utf-8" },
        { feature: "grades", status: "nav_failed" },
      ],
    }));
    if (identity) writeFileSync(join(directory, "identity.json"), JSON.stringify(identity));
    if (git !== "none") gitInit(work);
    for (const [name, content] of Object.entries(repoFiles)) writeFileSync(join(work, name), content);
    if (git === "commit") {
      const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
      spawnSync("git", [...author, "-C", work, "add", "."], { stdio: "ignore" });
      spawnSync("git", [...author, "-C", work, "commit", "-qm", "fixture"], { stdio: "ignore" });
    }
  };
}

test("onboard check refusals match the reference byte for byte", async t => {
  const check = ["onboard", "check", "--from", "../capture"];
  const scenarios: Array<[LiveScenario, RegExp]> = [
    [{ setup: checkSetup({ username: "aluno.teste" }), commands: [check, [...check, "--json"]] }, /"error": "private identity.json lacks/],
    [{ setup: checkSetup(CHECK_IDENTITY, { "fixture.html": "<td>Beltrano</td>", "cookies.txt": "Set-Cookie: a=b" }), commands: [check] }, /"privacy_findings"/],
    [{ setup: checkSetup(null), commands: [check] }, /^ValueError: invalid capture file\n$/],
    [{ setup: checkSetup(CHECK_IDENTITY, { README: "public" }, "commit"), commands: [[...check, "--base", "missing-base"]] }, /^ValueError: privacy scan base ref/],
    [{ setup: checkSetup(CHECK_IDENTITY), commands: [[...check, "--explanations", "missing.json"]] }, /^FileNotFoundError: \[Errno 2\] No such file or directory: 'missing.json'\n$/],
    [{ setup: checkSetup(CHECK_IDENTITY, {}, "none"), commands: [check] }, /^subprocess\.CalledProcessError: Command '\['git', 'diff', '--cached'/],
  ];
  for (const [scenario, expected] of scenarios) {
    const reference = await assertLiveParity(t, { ...scenario, realOrigin: true });
    if (reference) {
      for (const result of reference.results) {
        assert.equal(result.status, 1);
        assert.match(result.stdout + result.stderr, expected);
      }
    }
  }
});

test("onboard check verdict matches the reference; the gate runs npm test and lint", async t => {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return;
  }
  const scripts = JSON.stringify({ name: "fixture", private: true, scripts: { test: "node -e \"process.exit(0)\"", lint: "node -e \"process.exit(3)\"" } });
  const files = { "package.json": scripts, "explained.json": JSON.stringify({ grades: "SIGAA answered 500 during the live run" }) };
  const commands = [
    ["onboard", "check", "--from", "../capture"],
    ["onboard", "check", "--from", "../capture", "--explanations", "explained.json", "--json"],
  ];
  const verdicts: Record<Side, Array<{ status: number | null; verdict: Record<string, unknown> }>> = { python: [], typescript: [] };
  for (const side of ["python", "typescript"] as const) {
    const box = sandbox();
    try {
      checkSetup(CHECK_IDENTITY, files)(box.work);
      const env = liveEnv(side, box, { credentials: null });
      for (const args of commands) {
        const result = await runCli(side, python, box, args, env);
        assert.equal(result.stderr, "", `${side}: ${result.stderr}`);
        verdicts[side].push({ status: result.status, verdict: JSON.parse(result.stdout) as Record<string, unknown> });
      }
    } finally {
      removeSandbox(box);
    }
  }
  const withoutChecks = (runs: typeof verdicts.python) => runs.map(({ verdict: { checks: _checks, ...rest } }) => rest);
  assert.deepStrictEqual(withoutChecks(verdicts.typescript), withoutChecks(verdicts.python));
  assert.deepEqual(verdicts.typescript.map(run => run.verdict.checks), [{ test: 0, lint: 3 }, { test: 0, lint: 3 }]);
  assert.deepEqual(verdicts.typescript.map(run => run.status), [1, 1]);
  assert.deepEqual(verdicts.python.map(run => run.verdict.unresolved_features), [["grades"], []]);
});
