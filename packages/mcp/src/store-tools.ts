import { Capability, requireCapability } from "../../core/src/domain/capabilities.js";
import type { Attendance, TurmaGrade } from "../../core/src/domain/models.js";
import type { Repository } from "../../core/src/ports/repository.js";
import { dayName, decodeSchedule } from "../../core/src/domain/schedule.js";
import { buildCalendar } from "../../core/src/features/ics.js";
import { collectWhatsNew, markWhatsNewSeen, resolveClassId, whatsNewTotal } from "../../core/src/features/store-queries.js";
import type { ClosableRepository, McpContext } from "./context.js";
import { isLiveError } from "../../sigaa-client/src/live-errors.js";
import { dictResult, listResult, stringResult } from "./tool-registry.js";
import type { ToolArgs, ToolOutput, ToolParam, ToolResult, ToolSpec } from "./tool-registry.js";

// Store-backed tools of sigaa/mcp_server.py, plus the live fallback of
// sigaa_get_news_body.

export type { ClosableRepository };

const optionalText = (name: string): ToolParam => ({ name, type: "string", nullable: true, default: null });
const flag = (name: string): ToolParam => ({ name, type: "boolean", default: false });

type StoreHandler = (repo: ClosableRepository, args: ToolArgs) => ToolResult | Promise<ToolResult>;

function storeTool(
  context: McpContext,
  name: string,
  description: string,
  capability: Capability,
  params: ToolParam[],
  output: ToolOutput,
  handler: StoreHandler,
): ToolSpec {
  return {
    name, description, params, output,
    run: async args => {
      requireCapability(context.institution(), capability);
      const repo = context.openRepository();
      try {
        return await handler(repo, args);
      } finally {
        repo.close();
      }
    },
  };
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Fetch an uncached news body live and cache it, as the reference does. */
async function liveNewsBody(context: McpContext, repo: Repository, newsId: string, idTurma: string): Promise<string> {
  const settings = context.settings();
  const password = settings.resolvePassword();
  if (!settings.username || !password) return "body not cached and no credentials available to fetch it";
  let body: string;
  const client = context.createClient(settings.username, password, { institution: settings.institution });
  try {
    const turma = (await client.listTurmas()).find(candidate => candidate.id_turma === idTurma);
    if (turma === undefined) return "could not locate the class to fetch this news body";
    body = await client.getNewsBody(turma, newsId);
  } catch (error) {
    if (!isLiveError(error)) throw error;
    return `could not fetch this news body: ${(error as Error).message}`;
  } finally {
    client.close();
  }
  if (body) repo.updateNewsBody(newsId, body);
  return body;
}

/** Store-backed tool specs by name; the server lists them in the reference's order. */
export function storeToolSpecs(context: McpContext): Map<string, ToolSpec> {
  const tools: ToolSpec[] = [
    storeTool(context, "sigaa_list_classes", "List enrolled classes, with their teachers, from the local store.",
      Capability.PORTAL, [], "list", repo => {
        const professors = new Map<string, string[]>();
        for (const professor of repo.getProfessors()) {
          professors.set(professor.id_turma, [...(professors.get(professor.id_turma) ?? []), professor.name]);
        }
        return listResult(repo.getTurmas().map(turma => ({
          code: turma.code, name: turma.name, room: turma.room, schedule_raw: turma.schedule_raw,
          id_turma: turma.id_turma, professors: professors.get(turma.id_turma) ?? [],
        })));
      }),

    storeTool(context, "sigaa_list_professors", "List class teachers (name, e-mail, department) from the store, optionally for one class.",
      Capability.PARTICIPANTS, [optionalText("class_code")], "list", (repo, { class_code }) =>
        listResult(repo.getProfessors(resolveClassId(repo, text(class_code))).map(professor => ({
          class_id: professor.id_turma, name: professor.name, email: professor.email, department: professor.department,
        })))),

    storeTool(context, "sigaa_list_news", "List class news from the store. Optionally filter by class, unread, or date (DD/MM/YYYY ...).",
      Capability.NEWS, [optionalText("class_code"), flag("unread_only"), optionalText("since")], "list",
      (repo, { class_code, unread_only, since }) =>
        listResult(repo.getNews({ id_turma: resolveClassId(repo, text(class_code)), unread_only: Boolean(unread_only), since: text(since) })
          .map(item => ({ id: item.id, class_id: item.id_turma, date: item.date, title: item.title })))),

    storeTool(context, "sigaa_get_news_body", "Get a news item's full text. Served from cache; fetched live if missing.",
      Capability.NEWS, [{ name: "news_id", type: "string" }], "string", async (repo, { news_id }) => {
        const newsId = news_id as string;
        const item = repo.getNews().find(candidate => candidate.id === newsId);
        if (!item) return stringResult(`news id ${newsId} not found in store; run sigaa_sync first`);
        if (item.body) return stringResult(item.body);
        return stringResult(await liveNewsBody(context, repo, newsId, item.id_turma));
      }),

    storeTool(context, "sigaa_list_materials", "List class materials (slides, lists, links) from the store. Filter by class or kind (file/link).",
      Capability.MATERIALS, [optionalText("class_code"), optionalText("kind")], "list", (repo, { class_code, kind }) =>
        listResult(repo.getMaterials({ id_turma: resolveClassId(repo, text(class_code)), kind: text(kind) }).map(item => ({
          id: item.id, class_id: item.id_turma, topic: item.topic, title: item.title, kind: item.kind, url: item.url,
        })))),

    storeTool(context, "sigaa_get_schedule", "Decoded weekly schedule (days/shift/slots) for one or all classes.",
      Capability.PORTAL, [optionalText("class_code")], "list", (repo, { class_code }) => {
        const code = text(class_code);
        const turmas = code ? [repo.getTurma(code)] : repo.getTurmas();
        return listResult(turmas.filter(turma => turma !== null).map(turma => ({
          code: turma.code,
          name: turma.name,
          sessions: decodeSchedule(turma.schedule_raw).map(session => ({
            days: session.days.map(dayName), shift: session.shift, slots: session.slots,
          })),
        })));
      }),

    storeTool(context, "sigaa_list_grades", "List grades from the store, optionally filtered by semester (e.g. 2025.1).",
      Capability.GRADES, [optionalText("semester")], "list", (repo, { semester }) =>
        listResult(repo.getGrades(text(semester)).map(grade => ({
          semester: grade.semester, code: grade.code, discipline: grade.discipline, units: grade.units,
          result: grade.result, absences: grade.absences, status: grade.status,
        })))),

    storeTool(context, "sigaa_get_turma_grades", "Per-class grade breakdown (Ver Notas): Unid. 1..N, Exame, Resultado, Faltas, Situação.",
      Capability.GRADES, [optionalText("class_code")], "list", (repo, { class_code }) =>
        listResult(repo.getTurmaGrades({ id_turma: resolveClassId(repo, text(class_code)) }).map(grade => {
          const turma = repo.getTurma(grade.id_turma);
          return {
            class_id: grade.id_turma, code: turma ? turma.code : null, name: turma ? turma.name : null,
            units: grade.units, exam: grade.exam, result: grade.result, absences: grade.absences, status: grade.status,
            assessments: assessments(grade),
          };
        }))),

    storeTool(context, "sigaa_list_deadlines", "List assessment/task deadlines from the store, optionally filtered by class.",
      Capability.PORTAL, [optionalText("class_code")], "list", (repo, { class_code }) =>
        listResult(repo.getDeadlines({ id_turma: resolveClassId(repo, text(class_code)) }).map(item => ({
          id: item.id, class_id: item.id_turma, kind: item.kind, title: item.title, date: item.date, detail: item.detail,
        })))),

    storeTool(context, "sigaa_export_ics", "Return an iCalendar (.ics) feed of classes + deadlines from the store.",
      Capability.CALENDAR, [], "string", repo =>
        stringResult(buildCalendar(repo.getTurmas(), repo.getDeadlines(), { institution: context.settings().institution, today: context.today() }))),

    storeTool(context, "sigaa_whats_new", "Everything unseen since last check: news, materials, deadlines, and posted\n    grade changes. Pass mark_seen=true to clear them after reading.",
      Capability.PORTAL, [flag("mark_seen")], "none", (repo, { mark_seen }) => {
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
      }),
  ];
  return new Map(tools.map(spec => [spec.name, spec]));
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
