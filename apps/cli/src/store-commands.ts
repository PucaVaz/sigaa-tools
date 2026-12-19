import { writeFileSync } from "node:fs";
import type { Attendance, Grade, Material, NewsItem, Professor, StoredDeadline, Turma, TurmaGrade } from "../../../packages/core/src/domain/models.js";
import type { Repository } from "../../../packages/core/src/ports/repository.js";
import { dayName, decodeSchedule } from "../../../packages/core/src/domain/schedule.js";
import { buildCalendar } from "../../../packages/core/src/features/ics.js";
import type { CalendarDate } from "../../../packages/core/src/features/ics.js";
import {
  collectWhatsNew,
  filterByProfessor,
  markWhatsNewSeen,
  professorsByTurma,
  resolveClassId,
  whatsNewTotal,
} from "../../../packages/core/src/features/store-queries.js";
import type { WhatsNew } from "../../../packages/core/src/features/store-queries.js";
import type { ParsedValues } from "./args.js";
import { pyPad, pyRepr, pyStr, pyTruncate } from "./python-format.js";

// Every handler mirrors its _cmd_* function in sigaa/cli.py, output included.

export interface CommandContext {
  repo: Repository;
  values: ParsedValues;
  institution: string;
  today: CalendarDate;
  out: (text: string) => void;
  err: (text: string) => void;
}

export type StoreCommand = (context: CommandContext) => number;

const DASH = "—";

function printJson(context: CommandContext, value: unknown): void {
  context.out(`${JSON.stringify(value, null, 2)}\n`);
}

function line(context: CommandContext, text = ""): void {
  context.out(`${text}\n`);
}

function classFilter(context: CommandContext): string | null {
  return resolveClassId(context.repo, context.values.klass as string | undefined);
}

export const classes: StoreCommand = context => {
  const { repo, values } = context;
  const stored = repo.getTurmas();
  const professors = professorsByTurma(repo);
  const query = values.professor as string | undefined;
  const turmas = query ? filterByProfessor(stored, professors, query) : stored;
  const showProfessors = Boolean(values.professors) || Boolean(query);
  const withSchedule = Boolean(values.schedule);
  if (values.json) {
    printJson(context, turmas.map(turma =>
      turmaJson(turma, withSchedule, showProfessors ? professors.get(turma.id_turma) ?? [] : null)));
    return 0;
  }
  if (!stored.length) {
    line(context, "no classes in store — run `sigaa sync` first");
    return 0;
  }
  if (!turmas.length && query) {
    line(context, `no class taught by a teacher matching ${pyRepr(query)}`);
    return 0;
  }
  for (const turma of turmas) {
    let text = `${pyPad(turma.code || "?", 12)} ${pyStr(turma.name)}`;
    if (withSchedule && turma.schedule_raw) text += `  [${formatSchedule(turma.schedule_raw)}]`;
    else if (turma.schedule_raw) text += `  (${turma.schedule_raw})`;
    line(context, text);
    if (showProfessors) {
      for (const professor of professors.get(turma.id_turma) ?? []) line(context, `             ${professor.name}`);
    }
  }
  return 0;
};

export const news: StoreCommand = context => {
  const items = context.repo.getNews({ id_turma: classFilter(context), unread_only: Boolean(context.values.unread) });
  if (context.values.json) {
    printJson(context, items.map(newsJson));
  } else {
    if (!items.length) line(context, "no news in store — run `sigaa sync` first");
    for (const item of items) line(context, `  [${pyStr(item.date)}] ${pyStr(item.title)}`);
  }
  if (context.values.mark_seen) context.repo.markNewsSeen(items.map(item => item.id));
  return 0;
};

export const grades: StoreCommand = context => {
  if (context.values.klass) return turmaGrades(context);
  const rows = context.repo.getGrades(context.values.semester as string | undefined);
  if (context.values.json) {
    printJson(context, rows.map(gradeJson));
    return 0;
  }
  if (!rows.length) {
    line(context, "no grades in store — run `sigaa sync` first");
    return 0;
  }
  let current: string | null = null;
  for (const grade of rows) {
    if (grade.semester !== current) {
      current = grade.semester;
      line(context, `\n${current}`);
    }
    const units = grade.units.length ? grade.units.join(" ") : DASH;
    const result = grade.result || DASH;
    line(context, `  ${pyPad(grade.code, 12)} ${pyPad(pyTruncate(grade.discipline, 40), 40)} ${pyPad(units, 20)} = ${pyPad(result, 5)} ${grade.status || ""}`);
  }
  return 0;
};

function turmaGrades(context: CommandContext): number {
  const { repo } = context;
  const rows = repo.getTurmaGrades({ id_turma: classFilter(context) });
  if (context.values.json) {
    printJson(context, rows.map(grade => turmaGradeJson(repo, grade)));
    return 0;
  }
  if (!rows.length) {
    line(context, "no per-class grades in store — run `sigaa sync` first");
    return 0;
  }
  for (const grade of rows) {
    const name = repo.getTurma(grade.id_turma)?.name ?? grade.id_turma;
    const units = grade.units.length ? grade.units.join(" ") : DASH;
    line(context, pyStr(name));
    line(context, `  units: ${units}   exame: ${grade.exam || DASH}   resultado: ${grade.result || DASH}`);
    if (grade.assessments.length) line(context, `  avaliações: ${assessmentMarks(grade)}`);
    line(context, `  faltas: ${grade.absences || DASH}   situação: ${grade.status || DASH}`);
  }
  return 0;
}

export const deadlines: StoreCommand = context => {
  const items = context.repo.getDeadlines({ id_turma: classFilter(context) });
  if (context.values.json) {
    printJson(context, items.map(deadlineJson));
    return 0;
  }
  if (!items.length) line(context, "no deadlines in store — run `sigaa sync` first");
  for (const item of items) line(context, `  [${pyStr(item.date)}] (${pyStr(item.kind)}) ${pyStr(item.title)}  ${item.detail || ""}`);
  return 0;
};

export const ics: StoreCommand = context => {
  const calendar = buildCalendar(context.repo.getTurmas(), context.repo.getDeadlines(), {
    institution: context.institution, today: context.today,
  });
  const out = context.values.out as string | undefined;
  if (out) {
    writeFileSync(out, calendar, "utf8");
    line(context, `wrote ${out}`);
  } else {
    context.out(calendar);
  }
  return 0;
};

export const materials: StoreCommand = context => {
  if (context.values.download || context.values.download_all) {
    context.err("material downloads are not available in this TypeScript build yet\n");
    return 1;
  }
  const items = context.repo.getMaterials({ id_turma: classFilter(context), kind: context.values.kind as string | undefined });
  if (context.values.json) {
    printJson(context, items.map(materialJson));
    return 0;
  }
  if (!items.length) {
    line(context, "no materials in store — run `sigaa sync` first");
    return 0;
  }
  for (const item of items) {
    const tag = item.kind === "file" ? "file" : "link";
    line(context, `  [${tag}] ${pyPad(item.id, 10, "right")}  ${pyStr(item.title)}`);
    if (item.url) line(context, `             ${item.url}`);
  }
  return 0;
};

export const whatsnew: StoreCommand = context => {
  const { repo } = context;
  const feed = collectWhatsNew(repo);
  const lastSync = repo.lastSync();
  if (lastSync && !lastSync.ok) {
    // This command only reads the store; a failed last sync means it may be stale.
    context.err(`warning: last sync failed at ${lastSync.started_at}: ${pyStr(lastSync.detail)}\n`);
  }
  if (context.values.json) {
    printJson(context, { ...whatsNewJson(repo, feed), last_sync: lastSync });
  } else if (whatsNewTotal(feed) === 0) {
    line(context, "nothing new — run `sigaa sync` to check");
  } else {
    for (const item of feed.news) line(context, `  news      [${pyStr(item.date)}] ${pyStr(item.title)}`);
    for (const item of feed.materials) line(context, `  material  (${pyStr(item.kind)}) ${pyStr(item.title)}`);
    for (const item of feed.deadlines) line(context, `  deadline  [${pyStr(item.date)}] (${pyStr(item.kind)}) ${pyStr(item.title)}`);
    for (const grade of feed.grades) {
      const name = repo.getTurma(grade.id_turma)?.name ?? grade.id_turma;
      line(context, `  grade     ${pyStr(name)}: ${gradeMarks(grade)} → ${grade.result || grade.status || DASH}`);
    }
    for (const item of feed.attendance) {
      const name = repo.getTurma(item.id_turma)?.name ?? item.id_turma;
      const lastRecord = item.records[item.records.length - 1];
      const last = lastRecord ? ` (última: ${lastRecord.date} ${lastRecord.status})` : "";
      line(context, `  falta     ${pyStr(name)}: ${pyStr(item.total_absences)}/${pyStr(item.max_absences)}${last}`);
    }
  }
  if (context.values.mark_seen) markWhatsNewSeen(repo, feed);
  return 0;
};

function formatSchedule(raw: string): string {
  const parts = decodeSchedule(raw).map(session =>
    `${session.days.map(dayName).join("/")} ${session.shift}${session.slots.join("")}`);
  return parts.length ? parts.join("; ") : raw;
}

function turmaJson(turma: Turma, withSchedule: boolean, professors: Professor[] | null): Record<string, unknown> {
  const data: Record<string, unknown> = { code: turma.code, name: turma.name, room: turma.room, schedule_raw: turma.schedule_raw };
  if (professors !== null) {
    data.professors = professors.map(professor => ({ name: professor.name, email: professor.email, department: professor.department }));
  }
  if (withSchedule) {
    data.schedule = decodeSchedule(turma.schedule_raw).map(session => ({ days: session.days, shift: session.shift, slots: session.slots }));
  }
  return data;
}

function newsJson(item: NewsItem) {
  return { id: item.id, id_turma: item.id_turma, date: item.date, title: item.title, body: item.body };
}

function materialJson(item: Material) {
  return { id: item.id, id_turma: item.id_turma, topic: item.topic, title: item.title, kind: item.kind, url: item.url };
}

function gradeJson(grade: Grade) {
  return {
    semester: grade.semester, code: grade.code, discipline: grade.discipline, units: grade.units,
    exam: grade.exam, result: grade.result, absences: grade.absences, status: grade.status,
  };
}

function deadlineJson(item: StoredDeadline) {
  return { id: item.id, id_turma: item.id_turma, kind: item.kind, title: item.title, date: item.date, detail: item.detail };
}

function attendanceJson(item: Attendance) {
  return {
    class_id: item.id_turma,
    records: item.records.map(record => ({ date: record.date, status: record.status, justified: record.justified })),
    total_absences: item.total_absences,
    justified_absences: item.justified_absences,
    max_absences: item.max_absences,
  };
}

function turmaGradeJson(repo: Repository, grade: TurmaGrade) {
  const turma = repo.getTurma(grade.id_turma);
  return {
    class_id: grade.id_turma, code: turma ? turma.code : null, name: turma ? turma.name : null,
    units: grade.units, exam: grade.exam, result: grade.result, absences: grade.absences, status: grade.status,
    assessments: grade.assessments.map(({ unit, label, grade: value }) => ({ unit, label, grade: value })),
  };
}

function whatsNewJson(repo: Repository, feed: WhatsNew) {
  return {
    total: whatsNewTotal(feed),
    news: feed.news.map(newsJson),
    materials: feed.materials.map(materialJson),
    deadlines: feed.deadlines.map(deadlineJson),
    grades: feed.grades.map(grade => turmaGradeJson(repo, grade)),
    attendance: feed.attendance.map(attendanceJson),
  };
}

function assessmentMarks(grade: TurmaGrade): string {
  return grade.assessments.map(item => `${item.unit} ${item.label}=${item.grade}`).join(" ");
}

/** Posted unit grades, then any sub-assessment grades, for one-line summaries. */
function gradeMarks(grade: TurmaGrade): string {
  return [grade.units.join(" "), assessmentMarks(grade)].filter(Boolean).join(" ") || DASH;
}
