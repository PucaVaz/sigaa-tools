import type {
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
} from "../domain/models.js";

export interface NewsFilter {
  id_turma?: string | null;
  unread_only?: boolean;
  since?: string | null;
}

export interface MaterialFilter {
  id_turma?: string | null;
  kind?: string | null;
  unread_only?: boolean;
}

export interface UnreadFilter {
  id_turma?: string | null;
  unread_only?: boolean;
}

/**
 * Persistence used by the application services. The unread (`is_new`) flags
 * and the watcher's fingerprints are separate feeds: clearing one must never
 * touch the other.
 */
export interface Repository {
  upsertStudent(student: Student): void;
  getStudent(): Student | null;

  upsertTurma(turma: Turma): void;
  getTurmas(): Turma[];
  getTurma(codeOrId: string): Turma | null;

  replaceProfessors(idTurma: string, professors: Professor[]): void;
  getProfessors(idTurma?: string | null): Professor[];

  knownNewsIds(idTurma: string): Set<string>;
  insertNews(item: NewsItem): void;
  updateNewsBody(newsId: string, body: string): void;
  getNews(filter?: NewsFilter): NewsItem[];
  markNewsSeen(ids: string[]): void;

  knownMaterialIds(idTurma: string): Set<string>;
  insertMaterial(item: Material): void;
  getMaterials(filter?: MaterialFilter): Material[];
  markMaterialsSeen(ids: string[]): void;

  upsertGrade(grade: Grade): void;
  getGrades(semester?: string | null, code?: string | null): Grade[];

  upsertTurmaGrade(item: TurmaGrade): boolean;
  getTurmaGrades(filter?: UnreadFilter): TurmaGrade[];
  markTurmaGradesSeen(idTurmas: string[]): void;

  upsertAttendance(item: Attendance): boolean;
  getAttendance(filter?: UnreadFilter): Attendance[];
  markAttendanceSeen(idTurmas: string[]): void;

  knownDeadlineIds(): Set<string>;
  upsertDeadline(item: StoredDeadline): boolean;
  updateDeadlineBody(deadlineId: string, body: string): void;
  getDeadlines(filter?: UnreadFilter): StoredDeadline[];
  markDeadlinesSeen(ids: string[]): void;

  recordSync(newCount: number, ok?: boolean, detail?: string | null): void;
  lastSync(): SyncRunSummary | null;

  watchFingerprints(): Map<string, string>;
  saveWatchFingerprints(fingerprints: Map<string, string>): void;

  transaction<T>(work: () => T): T;
}
