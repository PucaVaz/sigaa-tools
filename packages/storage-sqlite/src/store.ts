import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_INSTITUTION = "ufpb";
const IN_MEMORY = ":memory:";

// Byte-for-byte the reference schema in sigaa/store/db.py.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS student (
    matricula TEXT PRIMARY KEY,
    name      TEXT,
    course    TEXT,
    email     TEXT,
    semester  TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS turma (
    id_turma     TEXT PRIMARY KEY,
    code         TEXT,
    name         TEXT,
    room         TEXT,
    schedule_raw TEXT,
    semester     TEXT,
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS professor (
    id_turma   TEXT NOT NULL REFERENCES turma(id_turma),
    name       TEXT NOT NULL,
    department TEXT,
    email      TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (id_turma, name)
);

CREATE TABLE IF NOT EXISTS news (
    id         TEXT PRIMARY KEY,
    id_turma   TEXT NOT NULL REFERENCES turma(id_turma),
    date       TEXT,
    title      TEXT,
    body       TEXT,
    is_new     INTEGER NOT NULL DEFAULT 1,
    fetched_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_news_turma ON news(id_turma);
CREATE INDEX IF NOT EXISTS idx_news_new ON news(is_new);

CREATE TABLE IF NOT EXISTS material (
    id         TEXT PRIMARY KEY,
    id_turma   TEXT NOT NULL REFERENCES turma(id_turma),
    topic      TEXT,
    title      TEXT,
    kind       TEXT,
    url        TEXT,
    is_new     INTEGER NOT NULL DEFAULT 1,
    fetched_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_material_turma ON material(id_turma);

CREATE TABLE IF NOT EXISTS grade (
    semester   TEXT NOT NULL,
    code       TEXT NOT NULL,
    discipline TEXT,
    units      TEXT,
    exam       TEXT,
    result     TEXT,
    absences   TEXT,
    status     TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (semester, code)
);

CREATE TABLE IF NOT EXISTS turma_grade (
    id_turma   TEXT PRIMARY KEY REFERENCES turma(id_turma),
    units      TEXT,
    exam       TEXT,
    result     TEXT,
    absences   TEXT,
    status     TEXT,
    assessments TEXT,
    is_new     INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS attendance (
    id_turma   TEXT PRIMARY KEY REFERENCES turma(id_turma),
    records    TEXT,
    total_absences     INTEGER,
    justified_absences INTEGER,
    max_absences       INTEGER,
    is_new     INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deadline (
    id         TEXT PRIMARY KEY,
    id_turma   TEXT,
    kind       TEXT,
    title      TEXT,
    date       TEXT,
    detail     TEXT,
    body       TEXT,
    is_new     INTEGER NOT NULL DEFAULT 1,
    fetched_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_deadline_turma ON deadline(id_turma);

CREATE TABLE IF NOT EXISTS sync_run (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at  TEXT NOT NULL DEFAULT (datetime('now')),
    new_count   INTEGER NOT NULL DEFAULT 0,
    ok          INTEGER NOT NULL DEFAULT 1,
    detail      TEXT
);

-- What \`\`sigaa watch\`\` has already emitted: one row per item, keyed by
-- \`\`<type>:<SIGAA id>\`\`, with a fingerprint of the fields worth re-notifying.
CREATE TABLE IF NOT EXISTS watch_state (
    key         TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    emitted_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

interface AddedColumn {
  table: string;
  column: string;
  definition: string;
}

const ADDED_COLUMNS: AddedColumn[] = [
  { table: "turma_grade", column: "is_new", definition: "INTEGER NOT NULL DEFAULT 0" },
  { table: "turma_grade", column: "assessments", definition: "TEXT" },
  { table: "deadline", column: "body", definition: "TEXT" },
];

// Plan deadlines once keyed by date made a rescheduled evaluation look new
// forever; the current id is plan:<turma>:<slug> and is rebuilt on next sync.
const LEGACY_PLAN_DEADLINES = "id GLOB 'plan:*:??/??/????:*'";

export interface OpenStoreOptions {
  now?: () => Date;
}

/**
 * Open (creating if needed) the writable store and bring its schema up to date.
 * A store that needs a schema-changing migration is copied aside first.
 */
export function openStore(path: string, options: OpenStoreOptions = {}): DatabaseSync {
  if (path !== IN_MEMORY) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const pending = pendingMigrations(db);
    if (pending.length && path !== IN_MEMORY) backup(db, path, options.now ?? (() => new Date()));
    // VACUUM INTO must run outside the schema transaction.
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(SCHEMA);
      applyMigrations(db, pending);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Migration = AddedColumn | "legacy-plan-deadlines";

function pendingMigrations(db: DatabaseSync): Migration[] {
  const pending: Migration[] = ADDED_COLUMNS.filter(
    ({ table, column }) => tableExists(db, table) && !hasColumn(db, table, column),
  );
  if (tableExists(db, "deadline") && db.prepare(`SELECT 1 FROM deadline WHERE ${LEGACY_PLAN_DEADLINES} LIMIT 1`).get()) {
    pending.push("legacy-plan-deadlines");
  }
  return pending;
}

function applyMigrations(db: DatabaseSync, pending: Migration[]): void {
  for (const migration of pending) {
    if (migration === "legacy-plan-deadlines") {
      db.exec(`DELETE FROM deadline WHERE ${LEGACY_PLAN_DEADLINES}`);
    } else {
      db.exec(`ALTER TABLE ${migration.table} ADD COLUMN ${migration.column} ${migration.definition}`);
    }
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare("SELECT name FROM pragma_table_info(?)").all(table).some(row => row.name === column);
}

function backup(db: DatabaseSync, path: string, now: () => Date): void {
  const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let target = `${path}.bak-${stamp}`;
  for (let attempt = 1; existsSync(target); attempt++) target = `${path}.bak-${stamp}-${attempt}`;
  db.prepare("VACUUM INTO ?").run(target);
}

/** The reference default_db_path, with every input passed explicitly. */
export function defaultDbPath(
  env: Record<string, string | undefined>,
  home: string,
  institution: string = DEFAULT_INSTITUTION,
): string {
  const override = env.SIGAA_DB;
  if (override) return expandHome(override, home);
  const base = env.XDG_DATA_HOME || join(home, ".local", "share");
  const directory = join(base, "sigaa-tools");
  return institution === DEFAULT_INSTITUTION
    ? join(directory, "sigaa.db")
    : join(directory, institution, "sigaa.db");
}

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}
