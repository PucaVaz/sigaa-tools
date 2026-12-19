/**
 * The networked CLI commands against loopback SIGAA and SIPAC mocks: the Python
 * reference `sigaa` and the TypeScript CLI run the same command lines, each in
 * its own sandbox, and must print the same bytes, exit with the same status and
 * write the same files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { type MockUfpbOptions, startMockUfpb } from "../mock-ufpb/server.js";
import { referencePython } from "../support/reference-python.js";
import { syntheticTextPdf } from "../support/synthetic-pdf.js";
import {
  type CliResult,
  type LiveEnvOptions,
  liveEnv,
  portOf,
  removeSandbox,
  runCli,
  sandbox,
  type Sandbox,
  type Side,
  snapshot,
  startMockSipac,
} from "../support/live-parity.js";

const SD = "369279";
const INGLES = "369164";
const SD_FILE = "1012156";
const OPPORTUNITY = "14225";
const PROCESS_NUMBER = "23074.000001/2099-10";
const USERNAME = "aluno.teste";

function seed(repo: SqliteRepository): void {
  repo.upsertTurma({ id_turma: SD, name: "SISTEMAS DISTRIBUÍDOS", code: "DSCO00022", room: "CI 103", schedule_raw: "35M45", semester: "2026.1" });
  repo.upsertTurma({ id_turma: INGLES, name: "LINGUA INGLESA I", code: "1404138", room: null, schedule_raw: "7M1", semester: "2026.1" });
  repo.upsertTurma({ id_turma: "999999", name: "TURMA ANTIGA", code: "DSCO00001", room: null, schedule_raw: null, semester: "2025.2" });
  repo.insertMaterial({ id: SD_FILE, id_turma: SD, topic: "Unidade 1", title: "Slides", kind: "file", url: null });
  repo.insertMaterial({ id: "555", id_turma: "999999", topic: "Antigo", title: "Arquivo antigo", kind: "file", url: null });
  repo.insertMaterial({ id: "https://example.invalid/lista", id_turma: SD, topic: "Listas", title: "Lista 1", kind: "link", url: "https://example.invalid/lista" });
}

interface Scenario {
  mock?: MockUfpbOptions;
  env?: Omit<LiveEnvOptions, "origin" | "sipacOrigin" | "credentials">;
  withPassword?: boolean;
  /** Files placed in the working directory before the commands run. */
  existing?: string[];
  commands: string[][];
}

interface SideRun {
  results: CliResult[];
  files: ReturnType<typeof snapshot>;
}

async function runSide(side: Side, python: string, scenario: Scenario, ports: { sigaa: number; sipac: number }): Promise<SideRun> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ password, ...scenario.mock, port: ports.sigaa });
  const sipac = await startMockSipac(undefined, ports.sipac);
  ports.sigaa = portOf(mock.origin);
  ports.sipac = portOf(sipac.origin);
  let box: Sandbox | null = null;
  try {
    box = sandbox(seed);
    for (const name of scenario.existing ?? []) writeFileSync(join(box.work, name), "already here\n");
    const credentials = scenario.withPassword === false ? { username: USERNAME } : { username: USERNAME, password };
    const env = liveEnv(side, box, { ...scenario.env, credentials, origin: mock.origin, sipacOrigin: sipac.origin });
    const results: CliResult[] = [];
    for (const args of scenario.commands) results.push(await runCli(side, python, box, args, env));
    return { results, files: snapshot(box.work) };
  } finally {
    if (box) removeSandbox(box);
    await sipac.close();
    await mock.close();
  }
}

async function assertCliParity(t: { skip: (message: string) => void }, scenario: Scenario): Promise<SideRun | null> {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return null;
  }
  const ports = { sigaa: 0, sipac: 0 };
  const reference = await runSide("python", python, scenario, ports);
  const candidate = await runSide("typescript", python, scenario, ports);
  for (const [index, args] of scenario.commands.entries()) {
    assert.deepStrictEqual(candidate.results[index], reference.results[index], `sigaa ${args.join(" ")}`);
  }
  assert.deepStrictEqual(candidate.files, reference.files, "written files");
  return reference;
}

const CLASS_REPORTS = [
  ["attendance", "--class", "DSCO00022"],
  ["attendance", "--class", SD, "--json"],
  ["attendance", "--class", "NOPE"],
  ["plan", "--class", "DSCO00022"],
  ["plan", "--class", "1404138", "--json"],
  ["classmates", "aluno"],
  ["classmates", "aluno", "--json"],
  ["classmates", "ninguém"],
];

const DOCUMENTS = [
  ["historico"],
  ["historico"],
  ["historico", "--force"],
  ["declaracao-vinculo", "--out", "vinculo.pdf"],
  ["atestado-matricula", "--out", "existing.html"],
  ["atestado-matricula"],
];

const MATERIALS = [
  ["materials", "--download", SD_FILE],
  ["materials", "--download", "missing"],
  ["materials", "--download-all", "--dir", "./out/"],
  ["materials", "--class", "DSCO00022", "--download-all", "--dir", "cls"],
];

const ACADEMIC = [
  ["curriculum"],
  ["curriculum", "--json"],
  ["curriculum", "--status", "all", "--required-only", "--period", "2", "--requirements", "--no-cra"],
  ["curriculum", "--status", "pending", "--json", "--no-cra"],
  ["cra"],
  ["cra", "--json"],
  ["extensao"],
  ["extensao", "--json"],
  ["selecao-extensao", "--search", "acervo"],
  ["selecao-extensao", "--year", "2026", "--json"],
  ["selecao-extensao", "--apply", OPPORTUNITY],
  ["selecao-extensao", "--apply", OPPORTUNITY, "--json"],
  ["selecao-extensao", "--confirm"],
  ["selecao-extensao", "--apply", OPPORTUNITY, "--confirm"],
  ["selecao-extensao", "--apply", OPPORTUNITY, "--confirm", "--qualifications", "Experiência com acervos – voluntário"],
  ["matricula"],
  ["matricula", "--json"],
  ["matricula", "--confirm"],
  ["matricula", "--select", SD],
  ["matricula", "--select", SD, INGLES, "--confirm"],
];

const SIPAC = [
  ["sipac", "process", PROCESS_NUMBER],
  ["sipac", "process", PROCESS_NUMBER, "--json"],
  ["sipac", "process", "not a number"],
  ["sipac", "search", "--name", "MARIA"],
  ["sipac", "search", "--identifier", "12345678900", "--json"],
  ["sipac", "search", "--name", "MARIA", "--page", "0"],
];

test("per-class live reports match the reference", async t => {
  const reference = await assertCliParity(t, { commands: CLASS_REPORTS });
  if (reference) assert.equal(reference.results[0].status, 0, reference.results[0].stderr);
});

test("document and material downloads match the reference, files and permissions included", async t => {
  const reference = await assertCliParity(t, { existing: ["existing.html"], commands: [...DOCUMENTS, ...MATERIALS] });
  if (reference) assert.ok(reference.files.length > 4, "the reference wrote files");
});

test("curriculum, CRA, extension, selection and matrícula match the reference", async t => {
  const reference = await assertCliParity(t, { commands: ACADEMIC });
  // The mock's synthetic transcript has no CRA text, so only --no-cra reaches the full report.
  if (reference) {
    for (const index of [2, 3, 6, 8, 10, 15, 18]) {
      assert.equal(reference.results[index].status, 0, `${ACADEMIC[index].join(" ")}: ${reference.results[index].stderr}`);
    }
  }
});

test("a transcript that reports a CRA prints like the reference", async t => {
  for (const cra of ["CRA: 8.125", "CRA: 7,25", "CRA: 10.0"]) {
    const reference = await assertCliParity(t, {
      mock: { historicoPdf: syntheticTextPdf(["HISTORICO ACADEMICO", cra]) },
      commands: [["cra"], ["cra", "--json"], ["curriculum"], ["curriculum", "--json"]],
    });
    if (reference) assert.match(reference.results[0].stdout, /^CRA: \d+\.\d\d\n/);
  }
});

test("public SIPAC lookups match the reference", async t => {
  const reference = await assertCliParity(t, { commands: SIPAC, withPassword: false });
  if (reference) assert.equal(reference.results[0].status, 0, reference.results[0].stderr);
});

const EVERY_LIVE = [
  ...CLASS_REPORTS.slice(0, 1), ["plan", "--class", "DSCO00022"], ["classmates", "aluno"],
  ["historico"], ["materials", "--download", SD_FILE], ["curriculum"], ["cra", "--json"], ["extensao"],
  ["selecao-extensao", "--search", "acervo"], ["selecao-extensao", "--apply", OPPORTUNITY], ["matricula"],
];

test("failures match the reference: no password, rejected login, unrecognized pages", async t => {
  await assertCliParity(t, { withPassword: false, commands: EVERY_LIVE });
  await assertCliParity(t, { mock: { rejectLogin: true }, commands: EVERY_LIVE });
  await assertCliParity(t, { mock: { changedMarkup: true }, commands: EVERY_LIVE });
});

test("unsupported institutions are refused like the reference, as text and JSON", async t => {
  const commands = [
    ["attendance", "--class", "DSCO00022"], ["attendance", "--class", "DSCO00022", "--json"], ["classmates", "aluno"],
    ["historico"], ["curriculum", "--json"], ["cra"], ["extensao"], ["selecao-extensao"], ["matricula", "--json"],
    ["sipac", "process", PROCESS_NUMBER], ["sipac", "search", "--name", "MARIA", "--json"],
    ["materials", "--download", SD_FILE],
  ];
  await assertCliParity(t, { env: { institution: "ufg" }, commands });
  await assertCliParity(t, { env: { institution: "ufcg" }, commands });
});

test("usage errors exit like the reference", async t => {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return;
  }
  const commands = [
    ["attendance"], ["classmates"], ["sipac", "search"], ["sipac", "search", "--name", "a", "--identifier", "1"],
    ["sipac", "bogus"], ["curriculum", "--period", "x"], ["curriculum", "--status", "nope"], ["matricula", "--select"],
    ["selecao-extensao", "--year", "-3", "--confirm"], ["sipac"],
  ];
  const ports = { sigaa: 0, sipac: 0 };
  const reference = await runSide("python", python, { commands, withPassword: false }, ports);
  const candidate = await runSide("typescript", python, { commands, withPassword: false }, ports);
  assert.deepStrictEqual(candidate.results.map(result => result.status), reference.results.map(result => result.status));
});
