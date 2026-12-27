/**
 * Sync: fetch live SIGAA state, diff against the store, persist new news.
 *
 * Idempotent. A news id already in the store is not new, so re-running is safe
 * and reports zero new items once caught up.
 *
 * Every failure is recorded in `sync_run` and tagged with a stage (see
 * core/domain/errors). A class page that cannot be read is reported in its
 * `ClassSummary` and fails the run, while the other classes still sync.
 *
 * Each class is read through a login of its own, all at the same time. SIGAA
 * keeps the current turma in per-session state, so requests inside one session
 * can never overlap; separate logins have separate state.
 *
 * Mirrors sigaa/services/sync.py.
 */
import { Capability } from "../../../core/src/domain/capabilities.js";
import { errorStage, NavigationError } from "../../../core/src/domain/errors.js";
import type {
  Attendance,
  ClassActivity,
  CoursePlan,
  Deadline,
  Grade,
  Material,
  NewsItem,
  Professor,
  Student,
  Turma,
  TurmaGrade,
} from "../../../core/src/domain/models.js";
import { pyRepr } from "../../../core/src/domain/python.js";
import { pythonJsonDumps } from "../../../storage-sqlite/src/python-json.js";
import { SqliteRepository } from "../../../storage-sqlite/src/repository.js";
import { openStore } from "../../../storage-sqlite/src/store.js";
import { SigaaClient } from "../client.js";
import type { InstitutionProfile } from "../institutions/base.js";
import { getInstitution } from "../institutions/registry.js";

export const UNTITLED_EVALUATION_SLUG = "avaliacao";
export const PLAN_SOURCE = "plan";
export const TOPIC_SOURCE = "topico";
export const TAREFA_LIST_SOURCE = "tarefa";
export const TOPIC_DETAIL = "tópico de aula";
export const TAREFA_LIST_DETAIL = "tarefas";
export const PASSWORD_AUTH = "password";
const PLAN_DETAIL = "plano de curso";
const EVALUATION_KIND = "avaliacao";
// str.isdigit(): SIGAA ids of portal events are all digits.
const ALL_DIGITS = /^\p{Nd}+$/u;
const NON_ASCII = /[^\x00-\x7f]/g;
const NON_SLUG_RUN = /[^a-z0-9]+/g;
const EDGE_DASHES = /^-+|-+$/g;

type Awaitable<T> = T | Promise<T>;

/** What sync needs from a SigaaClient; tests pass scripted stand-ins. */
export interface SyncClient {
  getStudent(): Awaitable<Student>;
  listTurmas(): Awaitable<Turma[]>;
  listDeadlines(): Awaitable<Deadline[]>;
  getGrades(): Awaitable<Grade[]>;
  enterTurma(turma: Turma): Awaitable<string>;
  listNews(turma: Turma, turmaHtml?: string | null): Awaitable<NewsItem[]>;
  getNewsBody(turma: Turma, newsId: string, turmaHtml?: string | null): Awaitable<string | null>;
  listMaterials(turma: Turma, turmaHtml?: string | null): Awaitable<Material[]>;
  getTurmaGrades(turma: Turma, turmaHtml?: string | null): Awaitable<TurmaGrade | null>;
  getCoursePlan(turma: Turma, turmaHtml?: string | null): Awaitable<CoursePlan | null>;
  listActivityTopics(turma: Turma, turmaHtml?: string | null): Awaitable<ClassActivity[]>;
  listTarefas(turma: Turma, turmaHtml?: string | null): Awaitable<ClassActivity[]>;
  getAttendance(turma: Turma, turmaHtml?: string | null): Awaitable<Attendance | null>;
  listProfessors(turma: Turma, turmaHtml?: string | null): Awaitable<Professor[]>;
  close(): void;
}

/** Opens one login; called once per session. */
export type ClientFactory = (username: string, password: string, institution: string) => SyncClient;

/** The slice of Settings (packages/credentials) a sync reads. */
export interface SyncSettings {
  readonly dbPath: string;
  readonly institution: string;
  readonly syncSessions: number;
  requireCredentials(): [string, string];
}

export interface SyncDependencies {
  clientFactory?: ClientFactory;
  /**
   * An open client to sync through instead of logging in from the settings'
   * credentials (a hosted tenant's session-cookie client). It is the run's
   * only session, and the sync closes it.
   */
  client?: SyncClient;
}

export interface SyncIssue {
  stage: string;
  message: string;
}

/** Per-class counts for one run; `errors` is empty when the class synced cleanly. */
export interface ClassSummary {
  id_turma: string;
  code: string | null;
  news_found: number;
  news_new: number;
  materials_new: number;
  deadlines_new: number;
  grades_changed: number;
  attendance_changed: number;
  errors: SyncIssue[];
}

export interface SyncResult {
  student: Student | null;
  turma_count: number;
  new_items: NewsItem[];
  new_materials: Material[];
  grade_updates: TurmaGrade[];
  attendance_updates: Attendance[];
  new_deadlines: Deadline[];
  grade_count: number;
  ok: boolean;
  error: string | null;
  // auth / network / parse / sync; set whenever ok is false.
  error_stage: string | null;
  classes: ClassSummary[];
  // Features the institution declares it does not support, never fetched. Named
  // so that "not supported here" is never read as "nothing new".
  unsupported: string[];
}

type Repo = SqliteRepository;
type Supported = ReadonlySet<Capability>;
type Synced = [ClassSummary, SyncResult];

// What sync reads beyond the portal, in the order it reads them.
const SYNCED: readonly Capability[] = [
  Capability.NEWS,
  Capability.MATERIALS,
  Capability.GRADES,
  Capability.PLAN,
  Capability.ACTIVITY_TOPICS,
  Capability.TASK_LIST,
  Capability.ATTENDANCE,
  Capability.PARTICIPANTS,
];
const ALL_CAPABILITIES: Supported = new Set(Object.values(Capability));

const defaultClientFactory: ClientFactory = (username, password, institution) =>
  new SigaaClient(username, password, { institution });

export function newSyncResult(): SyncResult {
  return {
    student: null,
    turma_count: 0,
    new_items: [],
    new_materials: [],
    grade_updates: [],
    attendance_updates: [],
    new_deadlines: [],
    grade_count: 0,
    ok: true,
    error: null,
    error_stage: null,
    classes: [],
    unsupported: [],
  };
}

function newClassSummary(idTurma: string, code: string | null): ClassSummary {
  return {
    id_turma: idTurma,
    code,
    news_found: 0,
    news_new: 0,
    materials_new: 0,
    deadlines_new: 0,
    grades_changed: 0,
    attendance_changed: 0,
    errors: [],
  };
}

/** Python's `str(exc)`. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openRepository(settings: SyncSettings): Repo {
  return new SqliteRepository(openStore(settings.dbPath));
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Observe a rejection at once, so a session failing early is never an unhandled rejection. */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
}

export async function sync(settings: SyncSettings, fetchBodies = false, dependencies: SyncDependencies = {}): Promise<SyncResult> {
  const clientFactory = dependencies.clientFactory ?? defaultClientFactory;
  const given = dependencies.client;
  let repo: Repo;
  try {
    repo = openRepository(settings);
  } catch (error) {
    given?.close();
    throw error;
  }
  const result = newSyncResult();
  const supported = getInstitution(settings.institution).profile.capabilities;
  result.unsupported = SYNCED.filter(capability => !supported.has(capability)).map(capability => capability.valueOf());
  try {
    const credentials = given === undefined ? settings.requireCredentials() : null;
    const client = credentials === null ? given as SyncClient : clientFactory(credentials[0], credentials[1], settings.institution);
    try {
      result.student = await client.getStudent();
      repo.upsertStudent(result.student);

      const turmas = await client.listTurmas();
      result.turma_count = turmas.length;
      // Stored before the classes, so a class activity the portal already
      // lists under its SIGAA id is not stored a second time.
      const freshPortal = (await client.listDeadlines()).filter(item => repo.upsertDeadline(item));
      // A given client is one session: there are no credentials to open another.
      const [firstShare, ...otherShares] = credentials === null ? [turmas] : splitBetweenSessions(turmas, settings);
      const pending = credentials === null ? [] : otherShares.map(share =>
        settle(syncShareInNewSession(settings, credentials, share, fetchBodies, supported, clientFactory)));
      const synced: Synced[] = [];
      try {
        for (const turma of firstShare) synced.push(await syncTurmaAlone(client, repo, turma, fetchBodies, supported));
      } catch (error) {
        // The other sessions still finish before the failure is reported.
        await Promise.all(pending);
        throw error;
      }
      const failures: unknown[] = [];
      for (const outcome of await Promise.all(pending)) {
        if (outcome.ok) synced.push(...outcome.value);
        else failures.push(outcome.error);
      }
      // Merged before a session's failure is raised, so the classes that
      // did sync are still reported next to the error.
      mergeInPortalOrder(result, turmas, synced);
      if (failures.length) throw failures[0];
      countPortalDeadlines(result, freshPortal);

      if (supported.has(Capability.GRADES)) {
        const grades = await client.getGrades();
        for (const grade of grades) repo.upsertGrade(grade);
        result.grade_count = grades.length;
      }
    } finally {
      client.close();
    }
    failOnClassErrors(result);
  } catch (error) {
    // Every failure is recorded and staged.
    fail(result, error);
  } finally {
    repo.recordSync(result.new_items.length, result.ok, result.error);
    repo.close();
  }
  return result;
}

/** One list of classes per login; the first belongs to the session already open. */
function splitBetweenSessions(turmas: Turma[], settings: SyncSettings): Turma[][] {
  const sessions = usableSessions(getInstitution(settings.institution).profile, settings, turmas.length);
  return Array.from({ length: sessions }, (_, offset) => turmas.filter((_turma, index) => index % sessions === offset));
}

function usableSessions(profile: InstitutionProfile, settings: SyncSettings, turmaCount: number): number {
  // An imported browser session is one server session however many clients
  // replay its cookies: sharing it between sessions crosses turma content.
  if (profile.authMode !== PASSWORD_AUTH) return 1;
  return Math.max(1, Math.min(settings.syncSessions, turmaCount));
}

/** Sync `share` through a login and a store connection of its own. */
async function syncShareInNewSession(
  settings: SyncSettings,
  credentials: [string, string],
  share: Turma[],
  fetchBodies: boolean,
  supported: Supported,
  clientFactory: ClientFactory,
): Promise<Synced[]> {
  const repo = openRepository(settings);
  try {
    const client = clientFactory(credentials[0], credentials[1], settings.institution);
    try {
      // The JSF hooks that open a turma belong to the portal render they
      // were read from, so each session uses the ones from its own portal.
      const ownTurmas = new Map((await client.listTurmas()).map(turma => [turma.id_turma, turma]));
      const missing = share.filter(turma => !ownTurmas.has(turma.id_turma)).map(turma => turma.id_turma);
      if (missing.length) {
        throw new NavigationError(`class ${pyRepr(missing[0])} is not on the second session's portal`);
      }
      const synced: Synced[] = [];
      for (const turma of share) {
        synced.push(await syncTurmaAlone(client, repo, ownTurmas.get(turma.id_turma) as Turma, fetchBodies, supported));
      }
      return synced;
    } finally {
      client.close();
    }
  } finally {
    repo.close();
  }
}

/** Sync one class into a result of its own, so sessions never share a list. */
async function syncTurmaAlone(client: SyncClient, repo: Repo, turma: Turma, fetchBodies: boolean, supported: Supported): Promise<Synced> {
  const found = newSyncResult();
  return [await syncTurma(client, repo, turma, fetchBodies, found, supported), found];
}

function mergeInPortalOrder(result: SyncResult, turmas: Turma[], synced: Synced[]): void {
  const byTurma = new Map(synced.map(entry => [entry[0].id_turma, entry]));
  for (const turma of turmas) {
    const entry = byTurma.get(turma.id_turma);
    if (entry === undefined) continue;
    const [summary, found] = entry;
    result.classes.push(summary);
    result.new_items.push(...found.new_items);
    result.new_materials.push(...found.new_materials);
    result.grade_updates.push(...found.grade_updates);
    result.new_deadlines.push(...found.new_deadlines);
    result.attendance_updates.push(...found.attendance_updates);
  }
}

type ClassReader<T> = (client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string) => Promise<T[]>;

export async function syncTurma(
  client: SyncClient,
  repo: Repo,
  turma: Turma,
  fetchBodies: boolean,
  result: SyncResult,
  supported: Supported = ALL_CAPABILITIES,
): Promise<ClassSummary> {
  const summary = newClassSummary(turma.id_turma, turma.code);
  repo.upsertTurma(turma);
  const turmaHtml = await client.enterTurma(turma); // one fetch feeds all parsers
  let freshNews: NewsItem[] = [];
  if (supported.has(Capability.NEWS)) {
    try {
      const [found, fresh] = await syncTurmaNews(client, repo, turma, fetchBodies, turmaHtml);
      freshNews = fresh;
      summary.news_found = found.length;
    } catch (error) {
      summary.errors.push({ stage: errorStage(error), message: errorMessage(error) });
    }
  }

  const fetch = async <T>(capability: Capability, feature: string, reader: ClassReader<T>): Promise<T[]> => {
    // Undeclared features are listed in SyncResult.unsupported, not fetched.
    if (!supported.has(capability)) return [];
    return classFetch(summary, feature, () => reader(client, repo, turma, turmaHtml));
  };

  const freshMaterials = await fetch(Capability.MATERIALS, "materials", syncTurmaMaterials);
  const gradeUpdates = await fetch(Capability.GRADES, "grades", syncTurmaGrades);
  const classDeadlines = await fetch(Capability.PLAN, "plan", syncTurmaPlan);
  classDeadlines.push(...await fetch(Capability.ACTIVITY_TOPICS, "activity_topics", syncTurmaActivityTopics));
  classDeadlines.push(...await fetch(Capability.TASK_LIST, "task_list", syncTurmaTaskList));
  const attendanceUpdates = await fetch(Capability.ATTENDANCE, "attendance", syncTurmaAttendance);
  await fetch(Capability.PARTICIPANTS, "professors", syncTurmaProfessors);

  summary.news_new = freshNews.length;
  summary.materials_new = freshMaterials.length;
  summary.grades_changed = gradeUpdates.length;
  summary.deadlines_new = classDeadlines.length;
  summary.attendance_changed = attendanceUpdates.length;
  result.new_items.push(...freshNews);
  result.new_materials.push(...freshMaterials);
  result.grade_updates.push(...gradeUpdates);
  result.new_deadlines.push(...classDeadlines);
  result.attendance_updates.push(...attendanceUpdates);
  return summary;
}

function countPortalDeadlines(result: SyncResult, freshPortal: Deadline[]): void {
  result.new_deadlines.push(...freshPortal);
  const perClass = new Map<string, number>();
  for (const item of freshPortal) perClass.set(item.id_turma, (perClass.get(item.id_turma) ?? 0) + 1);
  for (const summary of result.classes) summary.deadlines_new += perClass.get(summary.id_turma) ?? 0;
}

function fail(result: SyncResult, error: unknown): void {
  result.ok = false;
  result.error = errorMessage(error);
  result.error_stage = errorStage(error);
}

/** A class that could not be read fails the run, even though the rest synced. */
function failOnClassErrors(result: SyncResult): void {
  const broken = result.classes.filter(summary => summary.errors.length);
  if (!broken.length) return;
  const details = broken.map(summary => `${summary.code || summary.id_turma}: ${summary.errors[0].message}`).join("; ");
  result.ok = false;
  result.error = `${broken.length} class(es) could not be read: ${details}`;
  result.error_stage = broken[0].errors[0].stage;
}

/** Return `[all news on the page, the ones not stored before]`. */
async function syncTurmaNews(
  client: SyncClient,
  repo: Repo,
  turma: Turma,
  fetchBodies: boolean,
  turmaHtml: string,
): Promise<[NewsItem[], NewsItem[]]> {
  const known = repo.knownNewsIds(turma.id_turma);
  const found = await client.listNews(turma, turmaHtml);
  const fresh: NewsItem[] = [];
  for (const item of found) {
    if (known.has(item.id)) continue;
    if (fetchBodies) item.body = await client.getNewsBody(turma, item.id, turmaHtml);
    repo.insertNews(item);
    fresh.push(item);
  }
  return [found, fresh];
}

async function syncTurmaMaterials(client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string): Promise<Material[]> {
  const known = repo.knownMaterialIds(turma.id_turma);
  const fresh: Material[] = [];
  for (const item of await client.listMaterials(turma, turmaHtml)) {
    if (known.has(item.id)) continue;
    repo.insertMaterial(item);
    fresh.push(item);
  }
  return fresh;
}

/**
 * Persist the class grade report; failures are recorded by the caller.
 * Returns the grade in a list only when a real grade was posted or changed.
 */
async function syncTurmaGrades(client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string): Promise<TurmaGrade[]> {
  const grade = await client.getTurmaGrades(turma, turmaHtml);
  if (grade == null) return [];
  return repo.upsertTurmaGrade(grade) ? [grade] : [];
}

/** Persist Plano de Curso evaluation dates as deadlines. */
export async function syncTurmaPlan(
  client: Pick<SyncClient, "getCoursePlan">,
  repo: Repo,
  turma: Turma,
  turmaHtml: string,
): Promise<Deadline[]> {
  const plan = await client.getCoursePlan(turma, turmaHtml);
  if (plan == null) return [];
  if (plan.id_turma !== turma.id_turma) {
    // Never stored, and never read as "no evaluations": the navigation went wrong.
    throw new NavigationError("course plan belongs to a different class");
  }
  const fresh: Deadline[] = [];
  const seen = new Map<string, number>();
  for (const evaluation of plan.evaluations) {
    const key = slug(evaluation.description) || UNTITLED_EVALUATION_SLUG;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const item: Deadline = {
      id: derivedDeadlineId(PLAN_SOURCE, turma.id_turma, key, occurrence),
      id_turma: turma.id_turma,
      kind: EVALUATION_KIND,
      title: evaluation.description,
      date: evaluation.date,
      detail: PLAN_DETAIL,
      body: null,
    };
    if (repo.upsertDeadline(item)) fresh.push(item);
  }
  return fresh;
}

/**
 * Identify an item SIGAA lists without an id by turma and title, never by date.
 *
 * Teachers reschedule evaluations and activities, so a date in the id turns
 * every move into a brand-new deadline. `occurrence` disambiguates a listing
 * that repeats the same title.
 */
export function derivedDeadlineId(source: string, idTurma: string, key: string, occurrence: number): string {
  const suffix = occurrence ? `:${occurrence}` : "";
  return `${source}:${idTurma}:${key}${suffix}`;
}

/** Persist assignments posted as Tópicos de Aula. */
async function syncTurmaActivityTopics(client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string): Promise<Deadline[]> {
  return storeActivities(repo, TOPIC_SOURCE, await client.listActivityTopics(turma, turmaHtml));
}

/** Persist every row of the class's Tarefas page. */
async function syncTurmaTaskList(client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string): Promise<Deadline[]> {
  return storeActivities(repo, TAREFA_LIST_SOURCE, await client.listTarefas(turma, turmaHtml));
}

/** Store class activities, skipping the ones the portal lists under a SIGAA id. */
function storeActivities(repo: Repo, source: string, activities: ClassActivity[]): Deadline[] {
  if (!activities.length) return [];
  const portalTitles = portalEventTitles(repo, activities[0].id_turma);
  const fresh: Deadline[] = [];
  for (const item of activityDeadlines(source, activities)) {
    if (portalTitles.has(slug(item.title))) continue;
    if (repo.upsertDeadline(item)) fresh.push(item);
  }
  return fresh;
}

function activityDeadlines(source: string, activities: ClassActivity[]): Deadline[] {
  const seen = new Map<string, number>();
  return activities.map(activity => {
    const key = slug(activity.title) || activity.kind;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return {
      id: derivedDeadlineId(source, activity.id_turma, key, occurrence),
      id_turma: activity.id_turma,
      kind: activity.kind,
      title: activity.title,
      date: activity.period,
      detail: activityDetail(source, activity),
      body: pythonJsonDumps(activityFields(activity), { ensureAscii: false }),
    };
  });
}

function activityDetail(source: string, activity: ClassActivity): string {
  if (source === TOPIC_SOURCE) return TOPIC_DETAIL;
  return activity.group || TAREFA_LIST_DETAIL;
}

/** Same shape as a portal tarefa body, so `get_tarefa_body` serves both. */
function activityFields(activity: ClassActivity): Record<string, unknown> {
  return {
    "Descrição": activity.description,
    "Período": activity.period,
    "Links": activity.links,
  };
}

/** Slugged titles of this class's portal events (the ones with a SIGAA id). */
function portalEventTitles(repo: Repo, idTurma: string): Set<string> {
  return new Set(repo.getDeadlines({ id_turma: idTurma })
    .filter(item => ALL_DIGITS.test(item.id))
    .map(item => slug(item.title as string)));
}

/** Persist the Frequência map; notable only after a baseline. */
async function syncTurmaAttendance(client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string): Promise<Attendance[]> {
  const attendance = await client.getAttendance(turma, turmaHtml);
  if (attendance == null) return [];
  return repo.upsertAttendance(attendance) ? [attendance] : [];
}

/** Persist the turma's teaching staff (Participantes). */
async function syncTurmaProfessors(client: SyncClient, repo: Repo, turma: Turma, turmaHtml: string): Promise<Professor[]> {
  const professors = await client.listProfessors(turma, turmaHtml);
  if (professors.length) repo.replaceProfessors(turma.id_turma, professors);
  return professors;
}

export function slug(text: string): string {
  const asciiText = text.normalize("NFKD").replace(NON_ASCII, "");
  return asciiText.toLowerCase().replace(NON_SLUG_RUN, "-").replace(EDGE_DASHES, "");
}

/** Run one class read; a failure is recorded against the class, never swallowed. */
async function classFetch<T>(summary: ClassSummary, feature: string, read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (error) {
    summary.errors.push({ stage: errorStage(error), message: `${feature}: ${errorMessage(error)}` });
    return [];
  }
}
