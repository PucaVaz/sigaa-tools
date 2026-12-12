/**
 * The single inventory used by capture, probe, and compatibility reports.
 * Mirrors sigaa/onboard/features.py.
 */
import { Capability as C } from "../../../core/src/domain/capabilities.js";
import type { Turma } from "../../../core/src/domain/models.js";
import { ValueError, KeyError, pyRepr } from "../python.js";
import type { SigaaClient } from "../client.js";
import { extractViewstate } from "../http/session.js";
import { MenuLabel as M } from "../institutions/base.js";
import { parseAttendance } from "../parsers/attendance.js";
import { parseCurriculum } from "../parsers/curriculum.js";
import { parseExtensionParticipations } from "../parsers/extensao.js";
import { parseGrades, parseTurmaGrades } from "../parsers/grades.js";
import { parseMaterials } from "../parsers/materials.js";
import { parseOpenTurmas } from "../parsers/matricula.js";
import { buildBodyPostback, parseNewsBody, parseNewsList } from "../parsers/news.js";
import { parseClassmates, parseProfessors } from "../parsers/participantes.js";
import { parseCoursePlan } from "../parsers/plano.js";
import { parseDeadlines, parseStudent, parseTurmas } from "../parsers/portal.js";
import { parseTarefaBody } from "../parsers/tarefa.js";
import { parseTarefaList } from "../parsers/tarefa-list.js";
import { parseActivityTopics } from "../parsers/topicos.js";
import type { Variant } from "../parsers/variants.js";
import type { FormData } from "../http/client.js";

/** The current account has no instance of this feature to capture. */
export class CaptureUnavailable extends ValueError {}

/** The session calls a fetcher may make itself; capture hands it the read-only recorder. */
export interface CaptureSession {
  get(url: string): Promise<string>;
  post(url: string, data: FormData): Promise<string>;
}

export type Fetcher = (client: SigaaClient, turma: Turma | null, session: CaptureSession) => Promise<string>;
export type Parser = ((html: string, ...args: never[]) => unknown) & { variants?: readonly Variant<never[], unknown>[] };

export interface Feature {
  readonly key: string;
  readonly capability: C;
  readonly fetcher: Fetcher;
  readonly parser: Parser;
  readonly needsTurma: boolean;
  readonly optIn: boolean;
  /** The parser returns a plain dict (task fields), not a model. */
  readonly returnsDict: boolean;
}

interface FeatureOptions {
  needsTurma?: boolean;
  optIn?: boolean;
  returnsDict?: boolean;
}

const feature = (key: string, capability: C, fetcher: Fetcher, parser: unknown, options: FeatureOptions = {}): Feature => ({
  key,
  capability,
  fetcher,
  parser: parser as Parser,
  needsTurma: options.needsTurma ?? false,
  optIn: options.optIn ?? false,
  returnsDict: options.returnsDict ?? false,
});

function classContext(turma: Turma | null): Turma {
  // Capture passes a turma to every needs_turma feature; Python would fail on None the same way.
  if (turma === null) throw new TypeError("a class feature needs a turma");
  return turma;
}

const portal: Fetcher = client => client.portal();

const principal: Fetcher = (client, turma) => client.enterTurma(classContext(turma));

function menu(label: M, perClass = false): Fetcher {
  return (client, turma) => {
    const text = client.profile.menuLabels[label];
    if (text === undefined) return Promise.reject(new KeyError(pyRepr(label)));
    return perClass ? client.turmaMenuPost(classContext(turma), text) : client.portalMenuPost(text);
  };
}

const newsBody: Fetcher = async (client, turma, session) => {
  const context = classContext(turma);
  const html = await client.enterTurma(context);
  const items = parseNewsList(html, context.id_turma);
  if (!items.length) throw new CaptureUnavailable("no news body to capture");
  const fields = buildBodyPostback(html, items[0].id, extractViewstate(html));
  if (fields === null) throw new CaptureUnavailable("news body link unavailable");
  return session.post(client.profile.avaUrl, fields);
};

const TASK_KINDS: ReadonlySet<string> = new Set(["tarefa", "atividade"]);

const task: Fetcher = async client => {
  const events = await client.listDeadlines();
  const event = events.find(candidate => TASK_KINDS.has(candidate.kind));
  if (event === undefined) throw new CaptureUnavailable("no task to capture");
  return client.openEvent(event.id);
};

const matricula: Fetcher = client => client.openMatriculaCurriculo();

const curriculum: Fetcher = async (client, _turma, session) => {
  await session.get(client.profile.curriculumEntryUrl);
  return session.get(client.profile.curriculumDataUrl);
};

/** The inventory, in sigaa/onboard/features.py's order. */
export const FEATURES: readonly Feature[] = [
  feature("student", C.PORTAL, portal, parseStudent),
  feature("turmas", C.PORTAL, portal, parseTurmas),
  feature("deadlines", C.PORTAL, portal, parseDeadlines),
  feature("grades", C.GRADES, menu(M.GRADES), parseGrades),
  feature("extension", C.EXTENSAO, menu(M.EXTENSION_DOCS), parseExtensionParticipations),
  feature("curriculum", C.CURRICULUM_JSON, curriculum, parseCurriculum),
  feature("turma_grades", C.GRADES, menu(M.TURMA_GRADES, true), parseTurmaGrades, { needsTurma: true }),
  feature("attendance", C.ATTENDANCE, menu(M.ATTENDANCE, true), parseAttendance, { needsTurma: true }),
  feature("plan", C.PLAN, menu(M.PLAN, true), parseCoursePlan, { needsTurma: true }),
  feature("professors", C.PARTICIPANTS, menu(M.PARTICIPANTS, true), parseProfessors, { needsTurma: true }),
  feature("classmates", C.CLASSMATES, menu(M.PARTICIPANTS, true), parseClassmates, { needsTurma: true }),
  feature("materials", C.MATERIALS, principal, parseMaterials, { needsTurma: true }),
  feature("news", C.NEWS, principal, parseNewsList, { needsTurma: true }),
  feature("activity_topics", C.ACTIVITY_TOPICS, principal, parseActivityTopics, { needsTurma: true }),
  feature("task_list", C.TASK_LIST, menu(M.TASK_LIST, true), parseTarefaList, { needsTurma: true }),
  feature("news_body", C.NEWS, newsBody, (html: string) => parseNewsBody(html), { needsTurma: true }),
  feature("task", C.TASKS, task, parseTarefaBody, { returnsDict: true }),
  feature("matricula", C.MATRICULA, matricula, parseOpenTurmas, { optIn: true }),
];
