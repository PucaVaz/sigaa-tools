// Field names mirror the Python dataclasses in sigaa/models.py so the stored
// rows and the CLI/MCP JSON stay wire-compatible with the reference.

export interface Student {
  matricula: string;
  name: string;
  course: string | null;
  email: string | null;
  semester: string | null;
}

export interface Turma {
  id_turma: string;
  name: string;
  code: string | null;
  room: string | null;
  schedule_raw: string | null;
  semester: string | null;
}

export interface Professor {
  id_turma: string;
  name: string;
  department: string | null;
  email: string | null;
}

export interface NewsItem {
  id: string;
  id_turma: string;
  date: string;
  title: string;
  body: string | null;
}

export interface Material {
  id: string;
  id_turma: string;
  topic: string;
  title: string;
  kind: string;
  url: string | null;
}

export interface Grade {
  semester: string;
  code: string;
  discipline: string;
  units: string[];
  exam: string | null;
  result: string | null;
  absences: string | null;
  status: string | null;
}

export interface Assessment {
  unit: string;
  label: string;
  grade: string;
}

export interface TurmaGrade {
  id_turma: string;
  units: string[];
  exam: string | null;
  result: string | null;
  absences: string | null;
  status: string | null;
  assessments: Assessment[];
}

export interface AttendanceRecord {
  date: string;
  status: string;
  justified: boolean;
}

export interface Attendance {
  id_turma: string;
  records: AttendanceRecord[];
  total_absences: number | null;
  justified_absences: number | null;
  max_absences: number | null;
}

export interface StoredDeadline {
  id: string;
  id_turma: string | null;
  kind: string | null;
  title: string | null;
  date: string | null;
  detail: string | null;
  body: string | null;
}

export interface SyncRunSummary {
  started_at: string;
  new_count: number;
  ok: boolean;
  detail: string | null;
}
