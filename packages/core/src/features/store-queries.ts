import type {
  Attendance,
  Material,
  NewsItem,
  Professor,
  StoredDeadline,
  Turma,
  TurmaGrade,
} from "../domain/models.js";
import type { Repository } from "../ports/repository.js";

/** A class filter accepts a component code or a SIGAA id; unknown values pass through. */
export function resolveClassId(repo: Repository, classCode?: string | null): string | null {
  if (!classCode) return null;
  return repo.getTurma(classCode)?.id_turma ?? classCode;
}

export function professorsByTurma(repo: Repository): Map<string, Professor[]> {
  const grouped = new Map<string, Professor[]>();
  for (const professor of repo.getProfessors()) {
    const list = grouped.get(professor.id_turma) ?? [];
    list.push(professor);
    grouped.set(professor.id_turma, list);
  }
  return grouped;
}

/** Casefold and strip accents so "jose" matches "José". */
export function foldName(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/ß/g, "ss");
}

export function filterByProfessor(turmas: Turma[], professors: Map<string, Professor[]>, query: string): Turma[] {
  const needle = foldName(query);
  return turmas.filter(turma =>
    (professors.get(turma.id_turma) ?? []).some(professor => foldName(professor.name).includes(needle)),
  );
}

export interface WhatsNew {
  news: NewsItem[];
  materials: Material[];
  deadlines: StoredDeadline[];
  grades: TurmaGrade[];
  attendance: Attendance[];
}

export function collectWhatsNew(repo: Repository): WhatsNew {
  return {
    news: repo.getNews({ unread_only: true }),
    materials: repo.getMaterials({ unread_only: true }),
    deadlines: repo.getDeadlines({ unread_only: true }),
    grades: repo.getTurmaGrades({ unread_only: true }),
    attendance: repo.getAttendance({ unread_only: true }),
  };
}

export function whatsNewTotal(feed: WhatsNew): number {
  return feed.news.length + feed.materials.length + feed.deadlines.length
    + feed.grades.length + feed.attendance.length;
}

/** Clears only the unread flags; the watcher's fingerprints are a separate feed. */
export function markWhatsNewSeen(repo: Repository, feed: WhatsNew): void {
  repo.transaction(() => {
    repo.markNewsSeen(feed.news.map(item => item.id));
    repo.markMaterialsSeen(feed.materials.map(item => item.id));
    repo.markDeadlinesSeen(feed.deadlines.map(item => item.id));
    repo.markTurmaGradesSeen(feed.grades.map(item => item.id_turma));
    repo.markAttendanceSeen(feed.attendance.map(item => item.id_turma));
  });
}
