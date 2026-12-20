/**
 * `sigaa onboard probe --from` and `onboard report --from` over local capture
 * directories built from the sanitized fixtures, compared with the reference.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { readFixture } from "../support/parser-parity.js";
import { referencePython } from "../support/reference-python.js";
import { type CliResult, liveEnv, removeSandbox, runCli, sandbox, type Side, snapshot } from "../support/live-parity.js";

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

test("unported onboard sub-commands fail explicitly", async () => {
  const box = sandbox();
  try {
    const result = await runCli("typescript", "", box, ["onboard", "capture"], liveEnv("typescript", box, { credentials: null }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /onboard capture is not ported/);
  } finally {
    removeSandbox(box);
  }
});
