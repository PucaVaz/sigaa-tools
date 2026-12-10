import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { openStore } from "../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { referencePython } from "../support/reference-python.js";
import { listTools, runParity } from "../support/parity.js";

const SD = "369279";
const OTHER = "380001";
const CLI = resolve("dist/apps/cli/src/main.js");

function seededStore(dir: string): string {
  const path = join(dir, "seed.db");
  const repo = new SqliteRepository(openStore(path));
  repo.upsertTurma({ id_turma: SD, name: "SISTEMAS DISTRIBUÍDOS", code: "DSCO00022", room: "CI 103", schedule_raw: "35M45 (27/04/2026 - 13/08/2026)", semester: "2026.1" });
  repo.upsertTurma({ id_turma: OTHER, name: "COMPILADORES", code: "DSCO00031", room: null, schedule_raw: "246T12", semester: "2026.1" });
  repo.replaceProfessors(SD, [
    { id_turma: SD, name: "JOSÉ DA SILVA", department: "DEPARTAMENTO DE INFORMÁTICA", email: "jose@example.invalid" },
    { id_turma: SD, name: "ANA SOUZA", department: null, email: null },
  ]);
  repo.replaceProfessors(OTHER, [{ id_turma: OTHER, name: "BRUNO LIMA", department: null, email: null }]);
  repo.insertNews({ id: "46214565", id_turma: SD, date: "03/06/2026 10:57", title: "Feriado, sem aula", body: "Não haverá aula; bom descanso." });
  repo.insertNews({ id: "46214566", id_turma: SD, date: "2026-02-10", title: "Prova remarcada", body: null });
  repo.insertNews({ id: "46214567", id_turma: OTHER, date: "2026-01-05", title: "Boas-vindas", body: null });
  repo.markNewsSeen(["46214567"]);
  repo.insertMaterial({ id: "990001", id_turma: SD, topic: "Unidade 1 (02/03 - 20/03)", title: "Slides RPC", kind: "file", url: null });
  repo.insertMaterial({ id: "https://example.invalid/lista", id_turma: OTHER, topic: "Listas", title: "Lista 1", kind: "link", url: "https://example.invalid/lista" });
  repo.upsertGrade({ semester: "2025.2", code: "DSCO00010", discipline: "ESTRUTURAS DE DADOS COM NOME BEM LONGO PARA CORTE", units: ["8,0", "7,5"], exam: null, result: "7,8", absences: "2", status: "APROVADO" });
  repo.upsertGrade({ semester: "2026.1", code: "DSCO00022", discipline: "SISTEMAS DISTRIBUÍDOS", units: [], exam: null, result: null, absences: null, status: "MATRICULADO" });
  repo.upsertTurmaGrade({ id_turma: SD, units: ["8,0"], exam: null, result: null, absences: "4", status: "MATRICULADO", assessments: [{ unit: "Unid. 1", label: "Avaliação 1", grade: "7,5" }] });
  repo.upsertTurmaGrade({ id_turma: OTHER, units: [], exam: null, result: null, absences: "0", status: "MATRICULADO", assessments: [] });
  repo.upsertAttendance({ id_turma: SD, records: [{ date: "07/05/2026", status: "2 Falta(s)", justified: false }], total_absences: 2, justified_absences: 0, max_absences: 15 });
  repo.upsertAttendance({ id_turma: SD, records: [{ date: "07/05/2026", status: "2 Falta(s)", justified: false }, { date: "12/06/2026", status: "2 Falta(s)", justified: true }], total_absences: 4, justified_absences: 2, max_absences: 15 });
  repo.upsertDeadline({ id: "e1", id_turma: SD, kind: "avaliacao", title: "Prova 1; capítulo 2", date: "Ter, 16/06", detail: "em 10 dias", body: null });
  repo.upsertDeadline({ id: "e2", id_turma: OTHER, kind: "tarefa", title: "Trabalho", date: "19/05 à 02/06", detail: null, body: null });
  repo.upsertDeadline({ id: "e3", id_turma: SD, kind: "atividade", title: "Data impossível", date: "31/02", detail: null, body: null });
  repo.markDeadlinesSeen(["e2"]);
  repo.recordSync(4);
  repo.recordSync(0, false, "network: timed out");
  repo.close();
  return path;
}

test("store-backed CLI and MCP surfaces match the Python reference on a disposable store", async (t) => {
  const python = referencePython();
  if (!python) { t.skip("SIGAA_REFERENCE_PYTHON not configured"); return; }
  const dir = mkdtempSync(join(tmpdir(), "sigaa-surfaces-"));
  try {
    const store = seededStore(dir);
    const before = readFileSync(store);
    const { checked, mismatches } = await runParity({ python, store });
    assert.deepEqual(mismatches, [], `${mismatches.length}/${checked} cases differ`);
    assert.deepEqual(readFileSync(store), before, "the source store is never written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an empty or missing store answers like the reference: created, empty and successful", async (t) => {
  const python = referencePython();
  if (!python) { t.skip("SIGAA_REFERENCE_PYTHON not configured"); return; }
  const dir = mkdtempSync(join(tmpdir(), "sigaa-surfaces-empty-"));
  try {
    const store = join(dir, "empty.db");
    new SqliteRepository(openStore(store)).close();
    const { mismatches } = await runParity({
      python, store,
      cliCases: ["classes", "grades", "deadlines", "news", "materials", "whatsnew", "ics"].flatMap(command => [
        { name: command, steps: [{ args: [command], compareOutput: true }] },
        { name: `${command} --json`, steps: [{ args: command === "ics" ? [command] : [command, "--json"], compareOutput: true }] },
      ]),
      mcpCases: [{ name: "empty", calls: [{ tool: "sigaa_list_classes", arguments: {} }, { tool: "sigaa_whats_new", arguments: {} }] }],
    });
    assert.deepEqual(mismatches, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI reads a store it creates, writes ics files and keeps unported commands explicit", () => {
  const dir = mkdtempSync(join(tmpdir(), "sigaa-surfaces-cli-"));
  try {
    const store = seededStore(dir);
    const env = { PATH: process.env.PATH ?? "", HOME: dir, SIGAA_DB: store, SIGAA_INSTITUTION: "ufpb", PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring" };
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });

    const classes = run("classes", "--professors", "--json");
    assert.equal(classes.status, 0, classes.stderr);
    assert.deepEqual(JSON.parse(classes.stdout).map((c: { code: string }) => c.code), ["DSCO00031", "DSCO00022"]);

    const out = join(dir, "cal.ics");
    const ics = run("ics", "--out", out);
    assert.equal(ics.stdout, `wrote ${out}\n`);
    assert.match(readFileSync(out, "utf8"), /^BEGIN:VCALENDAR\r\n[\s\S]*UID:deadline-e1@sigaa\r\n[\s\S]*END:VCALENDAR\r\n$/);

    const fresh = join(dir, "nested", "new.db");
    const created = run("--db", fresh, "deadlines", "--json");
    assert.equal(created.status, 0, created.stderr);
    assert.equal(created.stdout, "[]\n");
    assert.ok(existsSync(fresh));

    const download = run("materials", "--download", "990001");
    assert.equal(download.status, 1);
    assert.match(download.stderr, /not available/);
    const onboard = run("onboard");
    assert.equal(onboard.status, 2);
    assert.match(onboard.stderr, /not ported/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("MCP advertises exactly the ported store-backed tools, in reference order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sigaa-surfaces-mcp-"));
  try {
    const store = seededStore(dir);
    const env = { PATH: process.env.PATH ?? "", HOME: dir, SIGAA_DB: store, SIGAA_INSTITUTION: "ufpb", PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring" };
    const expected = [
      "sigaa_list_classes", "sigaa_list_professors", "sigaa_list_news", "sigaa_get_news_body",
      "sigaa_list_materials", "sigaa_get_schedule", "sigaa_list_grades", "sigaa_get_turma_grades",
      "sigaa_list_deadlines", "sigaa_export_ics", "sigaa_whats_new", "sigaa_sync",
    ];
    assert.deepEqual((await listTools(env)).map(tool => tool.name), expected);
    assert.deepEqual((await listTools({ ...env, SIGAA_MODE: "hosted" })).map(tool => tool.name), expected,
      "hosted mode only withholds download tools, none of which are ported yet");
    const typo = spawnSync(process.execPath, [resolve("dist/apps/mcp-local/src/main.js")], { env: { ...env, SIGAA_MODE: "hostd" }, encoding: "utf8", timeout: 5000 });
    assert.equal(typo.status, 1, "an unknown mode never starts with the full surface");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
