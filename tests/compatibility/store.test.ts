import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { openStore, defaultDbPath } from "../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { pythonJsonDumps } from "../../packages/storage-sqlite/src/python-json.js";
import type { TurmaGrade, Attendance } from "../../packages/core/src/domain/models.js";
import { referencePython } from "../support/reference-python.js";

const ID_TURMA = "369279";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "sigaa-store-"));
}

function freshRepo(dir: string, name = "t.db"): SqliteRepository {
  const repo = new SqliteRepository(openStore(join(dir, name)));
  repo.upsertTurma({ id_turma: ID_TURMA, name: "SD", code: "DSCO00022", room: null, schedule_raw: null, semester: null });
  return repo;
}

function turmaGrade(partial: Partial<TurmaGrade>): TurmaGrade {
  return { id_turma: ID_TURMA, units: [], exam: null, result: null, absences: null, status: null, assessments: [], ...partial };
}

function attendance(total = 6, records = [{ date: "07/05/2026", status: "2 Falta(s)", justified: false }]): Attendance {
  return { id_turma: ID_TURMA, records, total_absences: total, justified_absences: 0, max_absences: 15 };
}

test("schema creates every reference table and a missing parent directory", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "nested", "deeper", "sigaa.db");
    const db = openStore(path);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    assert.deepEqual(tables, ["attendance", "deadline", "grade", "material", "news", "professor", "student", "sync_run", "turma", "turma_grade", "watch_state"]);
    assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    db.close();
    openStore(path).close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("student and turma upserts are idempotent and lookups accept code or id", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    repo.upsertStudent({ matricula: "1", name: "A", course: "C", email: "e", semester: "2026.1" });
    repo.upsertStudent({ matricula: "1", name: "A2", course: "C", email: "e", semester: "2026.1" });
    assert.equal(repo.getStudent()?.name, "A2");
    repo.upsertTurma({ id_turma: ID_TURMA, name: "SD", code: "DSCO00022", room: null, schedule_raw: "35M45", semester: null });
    assert.equal(repo.getTurmas().length, 1);
    assert.equal(repo.getTurma("DSCO00022")?.id_turma, ID_TURMA);
    assert.equal(repo.getTurma(ID_TURMA)?.schedule_raw, "35M45");
    assert.equal(repo.getTurma("missing"), null);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("news duplicates are ignored, filters apply and mark-seen clears only is_new", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    const item = { id: "46214565", id_turma: ID_TURMA, date: "03/06/2026 10:57", title: "Feriado", body: null };
    repo.insertNews(item);
    repo.insertNews({ ...item, title: "changed" });
    assert.equal(repo.getNews().length, 1);
    assert.equal(repo.getNews()[0].title, "Feriado");
    assert.deepEqual(repo.knownNewsIds(ID_TURMA), new Set(["46214565"]));
    repo.insertNews({ id: "b", id_turma: ID_TURMA, date: "2026-02-01", title: "new", body: null });
    repo.saveWatchFingerprints(new Map([["news:b", "fp"]]));
    assert.equal(repo.getNews({ unread_only: true }).length, 2);
    assert.deepEqual(repo.getNews({ since: "2026-01-01" }).map(n => n.id), ["b"]);
    repo.markNewsSeen(["46214565", "b"]);
    repo.markNewsSeen([]);
    assert.deepEqual(repo.getNews({ unread_only: true }), []);
    assert.deepEqual(repo.watchFingerprints(), new Map([["news:b", "fp"]]));
    repo.updateNewsBody("b", "full text");
    assert.equal(repo.getNews({ id_turma: ID_TURMA }).find(n => n.id === "b")?.body, "full text");
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("professors are replaced atomically and a failed replacement keeps the old staff", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    repo.replaceProfessors(ID_TURMA, [{ id_turma: ID_TURMA, name: "ANA", department: null, email: null }]);
    repo.replaceProfessors(ID_TURMA, [{ id_turma: ID_TURMA, name: "BRUNO", department: "DI", email: null }]);
    assert.deepEqual(repo.getProfessors().map(p => p.name), ["BRUNO"]);
    assert.throws(() => repo.replaceProfessors(ID_TURMA, [
      { id_turma: ID_TURMA, name: "CARLA", department: null, email: null },
      { id_turma: ID_TURMA, name: "CARLA", department: null, email: null },
    ]));
    assert.deepEqual(repo.getProfessors(ID_TURMA).map(p => p.name), ["BRUNO"]);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("materials dedupe by id and filter by kind and unread", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    repo.insertMaterial({ id: "m1", id_turma: ID_TURMA, topic: "T", title: "Slides", kind: "file", url: null });
    repo.insertMaterial({ id: "m1", id_turma: ID_TURMA, topic: "T", title: "Other", kind: "file", url: null });
    repo.insertMaterial({ id: "https://example.invalid/x", id_turma: ID_TURMA, topic: "T", title: "Link", kind: "link", url: "https://example.invalid/x" });
    assert.deepEqual(repo.getMaterials({ kind: "file" }).map(m => m.title), ["Slides"]);
    repo.markMaterialsSeen(["m1"]);
    assert.deepEqual(repo.getMaterials({ unread_only: true }).map(m => m.kind), ["link"]);
    assert.deepEqual(repo.knownMaterialIds(ID_TURMA).size, 2);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("grades round-trip their units list and order by semester descending", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    repo.upsertGrade({ semester: "2025.2", code: "X", discipline: "D", units: ["7.0", ""], exam: null, result: "7.0", absences: "0", status: "APROVADO" });
    repo.upsertGrade({ semester: "2026.1", code: "Y", discipline: "E", units: [], exam: null, result: null, absences: null, status: null });
    repo.upsertGrade({ semester: "2026.1", code: "Y", discipline: "E2", units: ["5.0"], exam: null, result: null, absences: null, status: null });
    assert.deepEqual(repo.getGrades().map(g => [g.semester, g.discipline, g.units]), [["2026.1", "E2", ["5.0"]], ["2025.2", "D", ["7.0", ""]]]);
    assert.deepEqual(repo.getGrades("2025.2").map(g => g.code), ["X"]);
    assert.deepEqual(repo.getGrades(null, "Y").map(g => g.code), ["Y"]);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("turma grades are notable only when real content is posted or changed", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    assert.equal(repo.upsertTurmaGrade(turmaGrade({ absences: "0", status: "MATRICULADO" })), false);
    assert.deepEqual(repo.getTurmaGrades({ unread_only: true }), []);
    assert.equal(repo.upsertTurmaGrade(turmaGrade({ units: ["8.0"] })), true);
    assert.equal(repo.upsertTurmaGrade(turmaGrade({ units: ["8.0"] })), false);
    assert.equal(repo.getTurmaGrades({ unread_only: true }).length, 1, "unchanged refresh keeps the unread flag");
    assert.equal(repo.upsertTurmaGrade(turmaGrade({ units: ["8.0"], result: "8.0", status: "APROVADO" })), true);
    repo.markTurmaGradesSeen([ID_TURMA]);
    assert.deepEqual(repo.getTurmaGrades({ unread_only: true }), []);
    const posted = turmaGrade({ status: "APROVADO", units: ["8.0"], result: "8.0", assessments: [{ unit: "Unid. 1", label: "T1", grade: "7,5" }] });
    assert.equal(repo.upsertTurmaGrade(posted), true);
    assert.deepEqual(repo.getTurmaGrades({ unread_only: true }), [posted]);
    assert.equal(repo.upsertTurmaGrade(posted), false);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("attendance baseline is silent and later changes are notable", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    assert.equal(repo.upsertAttendance(attendance()), false);
    assert.deepEqual(repo.getAttendance({ unread_only: true }), []);
    assert.equal(repo.upsertAttendance(attendance()), false);
    const grown = attendance(8, [
      { date: "07/05/2026", status: "2 Falta(s)", justified: false },
      { date: "12/06/2026", status: "2 Falta(s)", justified: false },
    ]);
    assert.equal(repo.upsertAttendance(grown), true);
    const [stored] = repo.getAttendance({ id_turma: ID_TURMA, unread_only: true });
    assert.equal(stored.total_absences, 8);
    assert.equal(stored.records[1].justified, false);
    repo.markAttendanceSeen([ID_TURMA]);
    assert.deepEqual(repo.getAttendance({ unread_only: true }), []);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("deadlines report newness once and keep a cached body when a refresh has none", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    const deadline = { id: "e1", id_turma: ID_TURMA, kind: "avaliacao", title: "Prova", date: "11/06/2026", detail: null, body: "{\"Descrição\": \"x\"}" };
    assert.equal(repo.upsertDeadline(deadline), true);
    assert.equal(repo.upsertDeadline({ ...deadline, title: "Prova 1", body: null }), false);
    const [stored] = repo.getDeadlines();
    assert.equal(stored.title, "Prova 1");
    assert.equal(stored.body, deadline.body);
    repo.updateDeadlineBody("e1", "new body");
    assert.equal(repo.getDeadlines({ id_turma: ID_TURMA })[0].body, "new body");
    repo.markDeadlinesSeen(["e1"]);
    assert.deepEqual(repo.getDeadlines({ unread_only: true }), []);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sync runs record staged failures and watch_state upserts never touch unread flags", () => {
  const dir = tempDir();
  try {
    const repo = freshRepo(dir);
    assert.equal(repo.lastSync(), null);
    repo.recordSync(3);
    repo.recordSync(0, false, "network: timed out");
    const last = repo.lastSync();
    assert.equal(last?.ok, false);
    assert.equal(last?.new_count, 0);
    assert.equal(last?.detail, "network: timed out");
    assert.match(String(last?.started_at), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    repo.insertNews({ id: "n", id_turma: ID_TURMA, date: "d", title: "t", body: null });
    repo.saveWatchFingerprints(new Map([["news:n", "a"], ["deadline:e", "b"]]));
    repo.saveWatchFingerprints(new Map([["news:n", "c"]]));
    assert.deepEqual(repo.watchFingerprints(), new Map([["deadline:e", "b"], ["news:n", "c"]]));
    assert.equal(repo.getNews({ unread_only: true }).length, 1);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("legacy stores gain missing columns, drop date-keyed plan deadlines and are backed up first", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "legacy.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE turma (id_turma TEXT PRIMARY KEY, code TEXT, name TEXT, room TEXT, schedule_raw TEXT, semester TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE turma_grade (id_turma TEXT PRIMARY KEY, units TEXT, exam TEXT, result TEXT, absences TEXT, status TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE deadline (id TEXT PRIMARY KEY, id_turma TEXT, kind TEXT, title TEXT, date TEXT, detail TEXT, is_new INTEGER NOT NULL DEFAULT 1, fetched_at TEXT NOT NULL DEFAULT (datetime('now')));
      INSERT INTO turma (id_turma, name) VALUES ('${ID_TURMA}', 'SD');
      INSERT INTO turma_grade (id_turma, units) VALUES ('${ID_TURMA}', '["8.0"]');
      INSERT INTO deadline (id, id_turma, kind, title, date) VALUES ('plan:${ID_TURMA}:17/12/2026:exame-final', '${ID_TURMA}', 'avaliacao', 'Exame Final', '17/12/2026');
      INSERT INTO deadline (id, id_turma, kind, title, date) VALUES ('portal-event-1', '${ID_TURMA}', 'avaliacao', 'Prova', '11/06/2026');
    `);
    legacy.close();

    const repo = new SqliteRepository(openStore(path, { now: () => new Date("2026-12-08T12:00:00Z") }));
    assert.deepEqual(repo.getDeadlines().map(d => d.id), ["portal-event-1"]);
    const [grade] = repo.getTurmaGrades({ id_turma: ID_TURMA });
    assert.deepEqual(grade.units, ["8.0"]);
    assert.deepEqual(grade.assessments, []);
    repo.close();

    const backups = readdirSync(dir).filter(name => name.startsWith("legacy.db.bak-"));
    assert.deepEqual(backups, ["legacy.db.bak-20261208T120000Z"]);
    const backup = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
    assert.equal(backup.prepare("SELECT count(*) AS n FROM deadline").get()?.n, 2);
    backup.close();

    openStore(path, { now: () => new Date("2026-12-09T12:00:00Z") }).close();
    assert.equal(readdirSync(dir).filter(name => name.includes(".bak-")).length, 1, "an up-to-date store needs no backup");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("python-compatible JSON matches json.dumps spacing and escaping", () => {
  assert.equal(pythonJsonDumps(["8.0", ""]), "[\"8.0\", \"\"]");
  assert.equal(pythonJsonDumps([{ date: "07/05/2026", status: "Presente", justified: false }]), "[{\"date\": \"07/05/2026\", \"status\": \"Presente\", \"justified\": false}]");
  assert.equal(pythonJsonDumps(["Distribuídos 😀"]), "[\"Distribu\\u00eddos \\ud83d\\ude00\"]");
  assert.equal(pythonJsonDumps(["Distribuídos"], { ensureAscii: false }), "[\"Distribuídos\"]");
  assert.equal(pythonJsonDumps([]), "[]");
  assert.equal(pythonJsonDumps({}), "{}");
});

test("default database path follows SIGAA_DB, XDG_DATA_HOME and institution subdirectories", () => {
  assert.equal(defaultDbPath({ SIGAA_DB: "~/x/s.db" }, "/home/u", "ufpb"), "/home/u/x/s.db");
  assert.equal(defaultDbPath({}, "/home/u", "ufpb"), "/home/u/.local/share/sigaa-tools/sigaa.db");
  assert.equal(defaultDbPath({ XDG_DATA_HOME: "/data" }, "/home/u", "ufg"), "/data/sigaa-tools/ufg/sigaa.db");
});

test("stores written by the Python reference and by TypeScript are interchangeable", (t) => {
  const PYTHON = referencePython();
  if (!PYTHON) { t.skip("reference python virtualenv not present"); return; }
  const dir = tempDir();
  try {
    const path = join(dir, "shared.db");
    const script = `
import sys
from pathlib import Path
from sigaa.models import Turma, TurmaGrade, Assessment, Attendance, AttendanceRecord, Grade
from sigaa.store.db import connect
from sigaa.store.repository import Repository
repo = Repository(connect(Path(sys.argv[1])))
repo.upsert_turma(Turma(id_turma="${ID_TURMA}", name="SISTEMAS DISTRIBUÍDOS", code="DSCO00022"))
repo.upsert_turma_grade(TurmaGrade(id_turma="${ID_TURMA}", units=["8.0"], assessments=[Assessment(unit="Unid. 1", label="Avaliação", grade="7,5")]))
repo.upsert_attendance(Attendance(id_turma="${ID_TURMA}", records=[AttendanceRecord(date="07/05/2026", status="2 Falta(s)")], total_absences=2, justified_absences=0, max_absences=15))
repo.upsert_grade(Grade(semester="2026.1", code="DSCO00022", discipline="SISTEMAS DISTRIBUÍDOS", units=["8.0", "Ação"]))
`;
    const env = { PATH: process.env.PATH ?? "", HOME: dir, PYTHONPATH: resolve("."), PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring" };
    const py = spawnSync(PYTHON, ["-c", script, path], { env, encoding: "utf8" });
    assert.equal(py.status, 0, py.stderr);
    const before = new DatabaseSync(path, { readOnly: true });
    const pythonRows = before.prepare("SELECT (SELECT units || '|' || assessments FROM turma_grade) AS tg, (SELECT records FROM attendance) AS att, (SELECT units FROM grade) AS g").get();
    before.close();

    const repo = new SqliteRepository(openStore(path));
    assert.equal(repo.upsertTurmaGrade(turmaGrade({ units: ["8.0"], assessments: [{ unit: "Unid. 1", label: "Avaliação", grade: "7,5" }] })), false);
    assert.equal(repo.upsertAttendance(attendance(2, [{ date: "07/05/2026", status: "2 Falta(s)", justified: false }])), false);
    repo.upsertGrade({ semester: "2026.1", code: "DSCO00022", discipline: "SISTEMAS DISTRIBUÍDOS", units: ["8.0", "Ação"], exam: null, result: null, absences: null, status: null });
    repo.close();

    const after = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(after.prepare("SELECT (SELECT units || '|' || assessments FROM turma_grade) AS tg, (SELECT records FROM attendance) AS att, (SELECT units FROM grade) AS g").get(), pythonRows);
    after.close();
    assert.deepEqual(readdirSync(dir).filter(name => name.includes(".bak-")), [], "a current Python store needs no backup");

    const read = spawnSync(PYTHON, ["-c", "import sys; from pathlib import Path; from sigaa.store.db import connect; from sigaa.store.repository import Repository; r = Repository(connect(Path(sys.argv[1]))); print(r.get_turma_grades()[0].assessments[0].label, r.get_attendance()[0].records[0].justified)", path], { env, encoding: "utf8" });
    assert.equal(read.status, 0, read.stderr);
    assert.equal(read.stdout.trim(), "Avaliação False");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failing migration rolls back schema creation and earlier ALTERs", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "legacy.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE turma_grade (id_turma TEXT PRIMARY KEY);
      CREATE TABLE deadline (id TEXT PRIMARY KEY, id_turma TEXT, date TEXT, is_new INTEGER);
      INSERT INTO deadline VALUES ('plan:t:17/12/2026:test', 't', NULL, 1);
      CREATE TRIGGER prevent_cleanup BEFORE DELETE ON deadline
        BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END;
    `);
    legacy.close();
    assert.throws(() => openStore(path), /cleanup failed/);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("PRAGMA table_info(turma_grade)").all().map(row => row.name), ["id_turma"]);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='student'").get(), undefined);
      assert.equal(db.prepare("SELECT count(*) AS n FROM deadline").get()?.n, 1);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
