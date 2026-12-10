import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Capability, requireCapability } from "../../core/src/domain/capabilities.js";
import type { Attendance, TurmaGrade } from "../../core/src/domain/models.js";
import type { Repository } from "../../core/src/ports/repository.js";
import { dayName, decodeSchedule } from "../../core/src/domain/schedule.js";
import { buildCalendar } from "../../core/src/features/ics.js";
import type { CalendarDate } from "../../core/src/features/ics.js";
import { collectWhatsNew, markWhatsNewSeen, resolveClassId, whatsNewTotal } from "../../core/src/features/store-queries.js";

// Store-backed tools of sigaa/mcp_server.py, with its wire format: lists and
// strings come back as {result} structured content plus one text block per
// item, dicts as a single JSON text block, and failures as
// "Error executing tool <name>: <message>".

export interface ClosableRepository extends Repository {
  close(): void;
}

export interface StoreToolDependencies {
  institution: string;
  openRepository: () => ClosableRepository;
  today: () => CalendarDate;
}

type TextBlock = { type: "text"; text: string };
type ToolResult = { content: TextBlock[]; structuredContent?: Record<string, unknown>; isError: boolean };

const optionalText = z.string().nullable().optional();
const anyObjects = { result: z.array(z.record(z.unknown())) };
const text = { result: z.string() };

function jsonText(value: unknown): TextBlock {
  return { type: "text", text: JSON.stringify(value, null, 2) };
}

function listResult(rows: Record<string, unknown>[]): ToolResult {
  return { content: rows.map(jsonText), structuredContent: { result: rows }, isError: false };
}

function stringResult(value: string): ToolResult {
  return { content: [{ type: "text", text: value }], structuredContent: { result: value }, isError: false };
}

function dictResult(value: Record<string, unknown>): ToolResult {
  return { content: [jsonText(value)], isError: false };
}

export function registerStoreTools(server: McpServer, deps: StoreToolDependencies): void {
  const tool = <Args>(
    name: string,
    description: string,
    capability: Capability,
    inputSchema: z.ZodType<Args>,
    outputSchema: z.ZodRawShape | undefined,
    handler: (repo: ClosableRepository, args: Args) => ToolResult,
  ) => {
    const callback = async (args: Args): Promise<ToolResult> => {
      try {
        requireCapability(deps.institution, capability);
        const repo = deps.openRepository();
        try {
          return handler(repo, args);
        } finally {
          repo.close();
        }
      } catch (error) {
        return { content: [{ type: "text", text: `Error executing tool ${name}: ${(error as Error).message}` }], isError: true };
      }
    };
    server.registerTool(name, { description, inputSchema: inputSchema as never, outputSchema }, callback as never);
  };

  tool("sigaa_list_classes", "List enrolled classes, with their teachers, from the local store.",
    Capability.PORTAL, z.object({}), anyObjects, repo => {
      const professors = new Map<string, string[]>();
      for (const professor of repo.getProfessors()) {
        professors.set(professor.id_turma, [...(professors.get(professor.id_turma) ?? []), professor.name]);
      }
      return listResult(repo.getTurmas().map(turma => ({
        code: turma.code, name: turma.name, room: turma.room, schedule_raw: turma.schedule_raw,
        id_turma: turma.id_turma, professors: professors.get(turma.id_turma) ?? [],
      })));
    });

  tool("sigaa_list_professors", "List class teachers (name, e-mail, department) from the store, optionally for one class.",
    Capability.PARTICIPANTS, z.object({ class_code: optionalText }), anyObjects, (repo, { class_code }) =>
      listResult(repo.getProfessors(resolveClassId(repo, class_code)).map(professor => ({
        class_id: professor.id_turma, name: professor.name, email: professor.email, department: professor.department,
      }))));

  tool("sigaa_list_news", "List class news from the store. Optionally filter by class, unread, or date (DD/MM/YYYY ...).",
    Capability.NEWS, z.object({ class_code: optionalText, unread_only: z.boolean().optional(), since: optionalText }), anyObjects,
    (repo, { class_code, unread_only, since }) =>
      listResult(repo.getNews({ id_turma: resolveClassId(repo, class_code), unread_only: Boolean(unread_only), since })
        .map(item => ({ id: item.id, class_id: item.id_turma, date: item.date, title: item.title }))));

  tool("sigaa_get_news_body", "Get a news item's full text. Served from cache; fetched live if missing.",
    Capability.NEWS, z.object({ news_id: z.string() }), text, (repo, { news_id }) => {
      const item = repo.getNews().find(candidate => candidate.id === news_id);
      if (!item) return stringResult(`news id ${news_id} not found in store; run sigaa_sync first`);
      if (item.body) return stringResult(item.body);
      return stringResult("body not cached and live fetching is not available in the TypeScript build yet");
    });

  tool("sigaa_list_materials", "List class materials (slides, lists, links) from the store. Filter by class or kind (file/link).",
    Capability.MATERIALS, z.object({ class_code: optionalText, kind: optionalText }), anyObjects, (repo, { class_code, kind }) =>
      listResult(repo.getMaterials({ id_turma: resolveClassId(repo, class_code), kind }).map(item => ({
        id: item.id, class_id: item.id_turma, topic: item.topic, title: item.title, kind: item.kind, url: item.url,
      }))));

  tool("sigaa_get_schedule", "Decoded weekly schedule (days/shift/slots) for one or all classes.",
    Capability.PORTAL, z.object({ class_code: optionalText }), anyObjects, (repo, { class_code }) => {
      const turmas = class_code ? [repo.getTurma(class_code)] : repo.getTurmas();
      return listResult(turmas.filter(turma => turma !== null).map(turma => ({
        code: turma.code,
        name: turma.name,
        sessions: decodeSchedule(turma.schedule_raw).map(session => ({
          days: session.days.map(dayName), shift: session.shift, slots: session.slots,
        })),
      })));
    });

  tool("sigaa_list_grades", "List grades from the store, optionally filtered by semester (e.g. 2025.1).",
    Capability.GRADES, z.object({ semester: optionalText }), anyObjects, (repo, { semester }) =>
      listResult(repo.getGrades(semester).map(grade => ({
        semester: grade.semester, code: grade.code, discipline: grade.discipline, units: grade.units,
        result: grade.result, absences: grade.absences, status: grade.status,
      }))));

  tool("sigaa_get_turma_grades", "Per-class grade breakdown (Ver Notas): Unid. 1..N, Exame, Resultado, Faltas, Situação.",
    Capability.GRADES, z.object({ class_code: optionalText }), anyObjects, (repo, { class_code }) =>
      listResult(repo.getTurmaGrades({ id_turma: resolveClassId(repo, class_code) }).map(grade => {
        const turma = repo.getTurma(grade.id_turma);
        return {
          class_id: grade.id_turma, code: turma ? turma.code : null, name: turma ? turma.name : null,
          units: grade.units, exam: grade.exam, result: grade.result, absences: grade.absences, status: grade.status,
          assessments: assessments(grade),
        };
      })));

  tool("sigaa_list_deadlines", "List assessment/task deadlines from the store, optionally filtered by class.",
    Capability.PORTAL, z.object({ class_code: optionalText }), anyObjects, (repo, { class_code }) =>
      listResult(repo.getDeadlines({ id_turma: resolveClassId(repo, class_code) }).map(item => ({
        id: item.id, class_id: item.id_turma, kind: item.kind, title: item.title, date: item.date, detail: item.detail,
      }))));

  tool("sigaa_export_ics", "Return an iCalendar (.ics) feed of classes + deadlines from the store.",
    Capability.CALENDAR, z.object({}), text, repo =>
      stringResult(buildCalendar(repo.getTurmas(), repo.getDeadlines(), { institution: deps.institution, today: deps.today() })));

  tool("sigaa_whats_new", "Everything unseen since last check: news, materials, deadlines, and posted\n    grade changes. Pass mark_seen=true to clear them after reading.",
    Capability.PORTAL, z.object({ mark_seen: z.boolean().optional() }), undefined, (repo, { mark_seen }) => {
      const feed = collectWhatsNew(repo);
      const result = {
        total: whatsNewTotal(feed),
        news: feed.news.map(item => ({ id: item.id, class_id: item.id_turma, date: item.date, title: item.title })),
        materials: feed.materials.map(item => ({ id: item.id, class_id: item.id_turma, topic: item.topic, title: item.title, kind: item.kind, url: item.url })),
        deadlines: feed.deadlines.map(item => ({ id: item.id, class_id: item.id_turma, kind: item.kind, title: item.title, date: item.date })),
        grades: feed.grades.map(grade => gradeUpdate(repo, grade)),
        attendance: feed.attendance.map(item => attendanceUpdate(repo, item)),
      };
      if (mark_seen) markWhatsNewSeen(repo, feed);
      return dictResult(result);
    });
}

function assessments(grade: TurmaGrade) {
  return grade.assessments.map(({ unit, label, grade: value }) => ({ unit, label, grade: value }));
}

export function gradeUpdate(repo: Repository, grade: TurmaGrade) {
  const turma = repo.getTurma(grade.id_turma);
  return {
    class_id: grade.id_turma, code: turma ? turma.code : null, name: turma ? turma.name : null,
    units: grade.units, exam: grade.exam, result: grade.result, status: grade.status, assessments: assessments(grade),
  };
}

export function attendanceUpdate(repo: Repository, item: Attendance) {
  const turma = repo.getTurma(item.id_turma);
  const last = item.records[item.records.length - 1];
  return {
    class_id: item.id_turma, code: turma ? turma.code : null, name: turma ? turma.name : null,
    total_absences: item.total_absences, max_absences: item.max_absences,
    last_record: last ? { date: last.date, status: last.status } : null,
  };
}
