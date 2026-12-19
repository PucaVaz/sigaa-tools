import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  Assessment,
  Attendance,
  Grade,
  Material,
  NewsItem,
  Professor,
  StoredDeadline,
  Student,
  SyncRunSummary,
  Turma,
  TurmaGrade,
} from "../../core/src/domain/models.js";
import type { MaterialFilter, NewsFilter, Repository, UnreadFilter } from "../../core/src/ports/repository.js";
import { pythonJsonDumps } from "./python-json.js";

type Row = Record<string, SQLInputValue>;
const ENROLLED_ONLY = "MATRICULADO";

/** The reference Repository (sigaa/store/repository.py) over node:sqlite. */
export class SqliteRepository implements Repository {
  constructor(private readonly db: DatabaseSync) {}

  close(): void {
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec("BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // --- student ---------------------------------------------------------
  upsertStudent(student: Student): void {
    this.db.prepare(
      `INSERT INTO student (matricula, name, course, email, semester, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(matricula) DO UPDATE SET
         name=excluded.name, course=excluded.course, email=excluded.email,
         semester=excluded.semester, updated_at=datetime('now')`,
    ).run(student.matricula, student.name, student.course, student.email, student.semester);
  }

  getStudent(): Student | null {
    const row = this.db.prepare("SELECT * FROM student LIMIT 1").get();
    return row ? toStudent(row) : null;
  }

  // --- turmas ----------------------------------------------------------
  upsertTurma(turma: Turma): void {
    this.db.prepare(
      `INSERT INTO turma (id_turma, code, name, room, schedule_raw, semester, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id_turma) DO UPDATE SET
         code=excluded.code, name=excluded.name, room=excluded.room,
         schedule_raw=excluded.schedule_raw, semester=excluded.semester,
         updated_at=datetime('now')`,
    ).run(turma.id_turma, turma.code, turma.name, turma.room, turma.schedule_raw, turma.semester);
  }

  getTurmas(): Turma[] {
    return this.db.prepare("SELECT * FROM turma ORDER BY name").all().map(toTurma);
  }

  getTurma(codeOrId: string): Turma | null {
    const row = this.db.prepare("SELECT * FROM turma WHERE id_turma = ? OR code = ? LIMIT 1").get(codeOrId, codeOrId);
    return row ? toTurma(row) : null;
  }

  // --- professors ------------------------------------------------------
  replaceProfessors(idTurma: string, professors: Professor[]): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM professor WHERE id_turma = ?").run(idTurma);
      const insert = this.db.prepare(
        `INSERT INTO professor (id_turma, name, department, email, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))`,
      );
      for (const professor of professors) {
        insert.run(professor.id_turma, professor.name, professor.department, professor.email);
      }
    });
  }

  getProfessors(idTurma?: string | null): Professor[] {
    const query = select("professor", [["id_turma = ?", idTurma || null]], "id_turma, name");
    return this.all(query).map(toProfessor);
  }

  // --- news ------------------------------------------------------------
  knownNewsIds(idTurma: string): Set<string> {
    return this.ids("SELECT id FROM news WHERE id_turma = ?", idTurma);
  }

  insertNews(item: NewsItem): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO news (id, id_turma, date, title, body, is_new)
       VALUES (?, ?, ?, ?, ?, 1)`,
    ).run(item.id, item.id_turma, item.date, item.title, item.body);
  }

  updateNewsBody(newsId: string, body: string): void {
    this.db.prepare("UPDATE news SET body = ? WHERE id = ?").run(body, newsId);
  }

  getNews(filter: NewsFilter = {}): NewsItem[] {
    const query = select("news", [
      ["id_turma = ?", filter.id_turma || null],
      ["is_new = 1", filter.unread_only ? true : null],
      ["date >= ?", filter.since || null],
    ], "date DESC");
    return this.all(query).map(toNews);
  }

  markNewsSeen(ids: string[]): void {
    this.markSeen("news", "id", ids);
  }

  // --- materials -------------------------------------------------------
  knownMaterialIds(idTurma: string): Set<string> {
    return this.ids("SELECT id FROM material WHERE id_turma = ?", idTurma);
  }

  insertMaterial(item: Material): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO material (id, id_turma, topic, title, kind, url, is_new)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    ).run(item.id, item.id_turma, item.topic, item.title, item.kind, item.url);
  }

  getMaterials(filter: MaterialFilter = {}): Material[] {
    const query = select("material", [
      ["id_turma = ?", filter.id_turma || null],
      ["kind = ?", filter.kind || null],
      ["is_new = 1", filter.unread_only ? true : null],
    ], "id_turma, fetched_at");
    return this.all(query).map(toMaterial);
  }

  markMaterialsSeen(ids: string[]): void {
    this.markSeen("material", "id", ids);
  }

  // --- grades ----------------------------------------------------------
  upsertGrade(grade: Grade): void {
    this.db.prepare(
      `INSERT INTO grade (semester, code, discipline, units, exam, result,
                          absences, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(semester, code) DO UPDATE SET
         discipline=excluded.discipline, units=excluded.units, exam=excluded.exam,
         result=excluded.result, absences=excluded.absences, status=excluded.status,
         updated_at=datetime('now')`,
    ).run(grade.semester, grade.code, grade.discipline, pythonJsonDumps(grade.units),
      grade.exam, grade.result, grade.absences, grade.status);
  }

  getGrades(semester?: string | null, code?: string | null): Grade[] {
    const query = select("grade", [
      ["semester = ?", semester || null],
      ["code = ?", code || null],
    ], "semester DESC, code");
    return this.all(query).map(toGrade);
  }

  // --- turma grades ----------------------------------------------------
  /** True when a real grade was posted or changed; empty refreshes are not notable. */
  upsertTurmaGrade(item: TurmaGrade): boolean {
    const previous = this.db.prepare(
      "SELECT units, exam, result, status, assessments FROM turma_grade WHERE id_turma = ?",
    ).get(item.id_turma);
    const notable = gradeChanged(previous, item);
    this.db.prepare(
      `INSERT INTO turma_grade
         (id_turma, units, exam, result, absences, status, assessments, is_new,
          updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id_turma) DO UPDATE SET
         units=excluded.units, exam=excluded.exam, result=excluded.result,
         absences=excluded.absences, status=excluded.status,
         assessments=excluded.assessments,
         is_new=CASE WHEN excluded.is_new = 1 THEN 1 ELSE turma_grade.is_new END,
         updated_at=datetime('now')`,
    ).run(item.id_turma, pythonJsonDumps(item.units), item.exam, item.result, item.absences,
      item.status, assessmentsJson(item.assessments), notable ? 1 : 0);
    return notable;
  }

  getTurmaGrades(filter: UnreadFilter = {}): TurmaGrade[] {
    return this.all(unreadSelect("turma_grade", filter, "id_turma")).map(toTurmaGrade);
  }

  markTurmaGradesSeen(idTurmas: string[]): void {
    this.markSeen("turma_grade", "id_turma", idTurmas);
  }

  // --- attendance ------------------------------------------------------
  /** True when the map changed after a baseline exists; the first sync is never notable. */
  upsertAttendance(item: Attendance): boolean {
    const previous = this.db.prepare(
      "SELECT records, total_absences FROM attendance WHERE id_turma = ?",
    ).get(item.id_turma);
    const recordsJson = pythonJsonDumps(
      item.records.map(record => ({ date: record.date, status: record.status, justified: record.justified })),
    );
    const notable = previous !== undefined && (
      previous.records !== recordsJson || previous.total_absences !== item.total_absences
    );
    this.db.prepare(
      `INSERT INTO attendance
         (id_turma, records, total_absences, justified_absences, max_absences,
          is_new, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id_turma) DO UPDATE SET
         records=excluded.records, total_absences=excluded.total_absences,
         justified_absences=excluded.justified_absences,
         max_absences=excluded.max_absences,
         is_new=CASE WHEN excluded.is_new = 1 THEN 1 ELSE attendance.is_new END,
         updated_at=datetime('now')`,
    ).run(item.id_turma, recordsJson, item.total_absences, item.justified_absences,
      item.max_absences, notable ? 1 : 0);
    return notable;
  }

  getAttendance(filter: UnreadFilter = {}): Attendance[] {
    return this.all(unreadSelect("attendance", filter, "id_turma")).map(toAttendance);
  }

  markAttendanceSeen(idTurmas: string[]): void {
    this.markSeen("attendance", "id_turma", idTurmas);
  }

  // --- deadlines -------------------------------------------------------
  knownDeadlineIds(): Set<string> {
    return this.ids("SELECT id FROM deadline");
  }

  /** True if the deadline was new. A refresh without a body keeps the cached one. */
  upsertDeadline(item: StoredDeadline): boolean {
    const isNew = !this.db.prepare("SELECT 1 FROM deadline WHERE id = ?").get(item.id);
    this.db.prepare(
      `INSERT INTO deadline (id, id_turma, kind, title, date, detail, body, is_new)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, date=excluded.date, detail=excluded.detail,
         body=COALESCE(excluded.body, deadline.body)`,
    ).run(item.id, item.id_turma, item.kind, item.title, item.date, item.detail, item.body);
    return isNew;
  }

  updateDeadlineBody(deadlineId: string, body: string): void {
    this.db.prepare("UPDATE deadline SET body = ? WHERE id = ?").run(body, deadlineId);
  }

  getDeadlines(filter: UnreadFilter = {}): StoredDeadline[] {
    return this.all(unreadSelect("deadline", filter, "date")).map(toDeadline);
  }

  markDeadlinesSeen(ids: string[]): void {
    this.markSeen("deadline", "id", ids);
  }

  // --- audit -----------------------------------------------------------
  recordSync(newCount: number, ok = true, detail: string | null = null): void {
    this.db.prepare("INSERT INTO sync_run (new_count, ok, detail) VALUES (?, ?, ?)").run(newCount, ok ? 1 : 0, detail);
  }

  lastSync(): SyncRunSummary | null {
    const row = this.db.prepare(
      "SELECT started_at, new_count, ok, detail FROM sync_run ORDER BY id DESC LIMIT 1",
    ).get();
    if (!row) return null;
    return {
      started_at: String(row.started_at),
      new_count: Number(row.new_count),
      ok: Boolean(row.ok),
      detail: nullableString(row.detail),
    };
  }

  // --- watcher state ---------------------------------------------------
  watchFingerprints(): Map<string, string> {
    const rows = this.db.prepare("SELECT key, fingerprint FROM watch_state").all();
    return new Map(rows.map(row => [String(row.key), String(row.fingerprint)]));
  }

  saveWatchFingerprints(fingerprints: Map<string, string>): void {
    const upsert = this.db.prepare(
      `INSERT INTO watch_state (key, fingerprint) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET
         fingerprint=excluded.fingerprint, emitted_at=datetime('now')`,
    );
    this.transaction(() => {
      for (const [key, fingerprint] of [...fingerprints].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        upsert.run(key, fingerprint);
      }
    });
  }

  // --- helpers ---------------------------------------------------------
  private all(query: Query): Row[] {
    return this.db.prepare(query.sql).all(...query.params) as Row[];
  }

  private ids(sql: string, ...params: SQLInputValue[]): Set<string> {
    return new Set(this.db.prepare(sql).all(...params).map(row => String(row.id)));
  }

  private markSeen(table: string, column: string, ids: string[]): void {
    if (!ids.length) return;
    const placeholders = ids.map(() => "?").join(",");
    this.db.prepare(`UPDATE ${table} SET is_new = 0 WHERE ${column} IN (${placeholders})`).run(...ids);
  }
}

interface Query {
  sql: string;
  params: SQLInputValue[];
}

/** Build a SELECT whose clauses apply only when their value is non-null. */
function select(table: string, clauses: [string, SQLInputValue | boolean | null][], orderBy: string): Query {
  const active = clauses.filter(([, value]) => value !== null);
  const where = active.length ? `WHERE ${active.map(([clause]) => clause).join(" AND ")}` : "";
  const params = active
    .filter(([clause]) => clause.includes("?"))
    .map(([, value]) => value as SQLInputValue);
  return { sql: `SELECT * FROM ${table} ${where} ORDER BY ${orderBy}`, params };
}

function unreadSelect(table: string, filter: UnreadFilter, orderBy: string): Query {
  return select(table, [
    ["id_turma = ?", filter.id_turma || null],
    ["is_new = 1", filter.unread_only ? true : null],
  ], orderBy);
}

function nullableString(value: SQLInputValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: SQLInputValue | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function parseUnits(value: SQLInputValue | undefined): string[] {
  return value ? JSON.parse(String(value)) as string[] : [];
}

/**
 * Notable means real content (a unit, assessment, exam, result or terminal
 * status) that differs from what was stored, so the empty MATRICULADO rows of
 * a new term never flood the what's-new feed.
 */
function gradeChanged(previous: Row | undefined, item: TurmaGrade): boolean {
  const hasContent = item.units.length > 0 || item.assessments.length > 0 || Boolean(item.exam)
    || Boolean(item.result) || !(item.status === null || item.status === "" || item.status === ENROLLED_ONLY);
  if (!hasContent) return false;
  if (previous === undefined) return true;
  return JSON.stringify(parseUnits(previous.units)) !== JSON.stringify(item.units)
    || (previous.assessments || null) !== assessmentsJson(item.assessments)
    || (previous.exam || null) !== (item.exam || null)
    || (previous.result || null) !== (item.result || null)
    || (previous.status || null) !== (item.status || null);
}

/** NULL when there are none, like the rows stored before the column existed. */
function assessmentsJson(assessments: Assessment[]): string | null {
  if (!assessments.length) return null;
  return pythonJsonDumps(
    assessments.map(({ unit, label, grade }) => ({ unit, label, grade })),
    { ensureAscii: false },
  );
}

function toStudent(row: Row): Student {
  return {
    matricula: String(row.matricula), name: String(row.name), course: nullableString(row.course),
    email: nullableString(row.email), semester: nullableString(row.semester),
  };
}

function toTurma(row: Row): Turma {
  return {
    id_turma: String(row.id_turma), name: nullableString(row.name) as string, code: nullableString(row.code),
    room: nullableString(row.room), schedule_raw: nullableString(row.schedule_raw), semester: nullableString(row.semester),
  };
}

function toProfessor(row: Row): Professor {
  return {
    id_turma: String(row.id_turma), name: String(row.name),
    department: nullableString(row.department), email: nullableString(row.email),
  };
}

function toNews(row: Row): NewsItem {
  return {
    id: String(row.id), id_turma: String(row.id_turma), date: nullableString(row.date) as string,
    title: nullableString(row.title) as string, body: nullableString(row.body),
  };
}

function toMaterial(row: Row): Material {
  return {
    id: String(row.id), id_turma: String(row.id_turma), topic: nullableString(row.topic) as string,
    title: nullableString(row.title) as string, kind: nullableString(row.kind) as string, url: nullableString(row.url),
  };
}

function toGrade(row: Row): Grade {
  return {
    semester: String(row.semester), code: String(row.code), discipline: nullableString(row.discipline) as string,
    units: parseUnits(row.units), exam: nullableString(row.exam), result: nullableString(row.result),
    absences: nullableString(row.absences), status: nullableString(row.status),
  };
}

function toTurmaGrade(row: Row): TurmaGrade {
  const assessments = JSON.parse(String(row.assessments || "[]")) as Assessment[];
  return {
    id_turma: String(row.id_turma), units: parseUnits(row.units), exam: nullableString(row.exam),
    result: nullableString(row.result), absences: nullableString(row.absences), status: nullableString(row.status),
    assessments: assessments.map(({ unit, label, grade }) => ({ unit, label, grade })),
  };
}

function toAttendance(row: Row): Attendance {
  const records = row.records ? JSON.parse(String(row.records)) as Attendance["records"] : [];
  return {
    id_turma: String(row.id_turma),
    records: records.map(({ date, status, justified }) => ({ date, status, justified })),
    total_absences: nullableNumber(row.total_absences),
    justified_absences: nullableNumber(row.justified_absences),
    max_absences: nullableNumber(row.max_absences),
  };
}

function toDeadline(row: Row): StoredDeadline {
  return {
    id: String(row.id), id_turma: nullableString(row.id_turma), kind: nullableString(row.kind),
    title: nullableString(row.title), date: nullableString(row.date), detail: nullableString(row.detail),
    body: nullableString(row.body),
  };
}
