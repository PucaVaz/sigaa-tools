/**
 * Watcher: sync, then turn store changes into a deterministic event stream.
 *
 * Each run ends with exactly one `sync` event whose status is `changes`,
 * `no_changes`, `failed`, or `baseline`. A failed sync always yields `error`
 * events and a `failed` status, never `no_changes`.
 *
 * What was already emitted lives in the `watch_state` table, keyed by SIGAA's
 * stable ids, so the watcher's memory is independent of the `is_new` flags that
 * `whatsnew` and the MCP server clear. Item events carry `detected_at`; the
 * closing `sync` event and error events carry no clock, so an unchanged state
 * serializes to identical bytes run after run.
 *
 * Mirrors sigaa/services/watch.py.
 */
import { pythonJsonDumps } from "../../../storage-sqlite/src/python-json.js";
import { SqliteRepository } from "../../../storage-sqlite/src/repository.js";
import { openStore } from "../../../storage-sqlite/src/store.js";
import { sync, type SyncResult, type SyncSettings } from "./sync.js";

export const EVENT_NEWS = "news";
export const EVENT_DEADLINE = "deadline";
export const EVENT_MATERIAL = "material";
export const EVENT_GRADE = "grade";
export const EVENT_ATTENDANCE = "attendance";
export const EVENT_ERROR = "error";
export const EVENT_SYNC = "sync";

export const STATUS_NEW = "new";
export const STATUS_CHANGED = "changed";
export const STATUS_FAILED = "failed";
export const STATUS_CHANGES = "changes";
export const STATUS_NO_CHANGES = "no_changes";
export const STATUS_BASELINE = "baseline";

const DEFAULT_ERROR_STAGE = "sync";
const DEFAULT_ERROR_MESSAGE = "sync failed";

// Emission order: what a student must act on first.
const TYPE_ORDER: readonly string[] = [EVENT_NEWS, EVENT_DEADLINE, EVENT_ATTENDANCE, EVENT_GRADE, EVENT_MATERIAL];
// Python's `\s` (str.isspace), which differs from JavaScript's: it includes
// U+001C..U+001F and U+0085 and excludes U+FEFF.
const PY_WHITESPACE = "\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const URL_RE = new RegExp(`https?://[^${PY_WHITESPACE})<>"']+`, "u");

/** One watcher event: plain JSON in the reference's key order. */
export type WatchEvent = Record<string, unknown>;

export interface ClassSummaryEvent {
  class_id: string;
  class_code: string | null;
  news_found: number;
  news_new: number;
  materials_new: number;
  deadlines_new: number;
  grades_changed: number;
  attendance_changed: number;
  errors: Array<{ stage: string; message: string }>;
}

export interface SummaryEvent {
  type: string;
  status: string;
  event_count: number;
  classes: ClassSummaryEvent[];
  unsupported: string[];
}

export type SyncRunner = (settings: SyncSettings, fetchBodies: boolean) => Promise<SyncResult>;

export interface RunOnceOptions {
  fetchBodies?: boolean;
  baseline?: boolean;
  now?: () => Date;
  runner?: SyncRunner;
}

export class WatchRun {
  constructor(
    readonly status: string,
    readonly events: WatchEvent[] = [],
    readonly classes: ClassSummaryEvent[] = [],
    // Features the institution does not declare, so this run never checked
    // them: `no_changes` says nothing about them.
    readonly unsupported: string[] = [],
  ) {}

  get failed(): boolean {
    return this.status === STATUS_FAILED;
  }

  summaryEvent(): SummaryEvent {
    return {
      type: EVENT_SYNC,
      status: this.status,
      event_count: this.events.length,
      classes: this.classes,
      unsupported: this.unsupported,
    };
  }

  /** The single JSON document printed by `--once --json`. */
  document(): SummaryEvent & { events: WatchEvent[] } {
    return { ...this.summaryEvent(), events: this.events };
  }
}

interface Candidate {
  key: string;
  fingerprint: string;
  event: WatchEvent;
}

/**
 * Sync once and report what changed since the watcher last emitted.
 *
 * `baseline` records the current store as already seen without emitting item
 * events, so a first run does not replay every old announcement.
 */
export async function runOnce(settings: SyncSettings, options: RunOnceOptions = {}): Promise<WatchRun> {
  const runner = options.runner ?? sync;
  const result = await runner(settings, options.fetchBodies ?? false);
  const repo = new SqliteRepository(openStore(settings.dbPath));
  let events: WatchEvent[];
  let errors: WatchEvent[];
  try {
    errors = errorEvents(result);
    const candidates = changedCandidates(repo);
    if (options.baseline && !errors.length) {
      repo.saveWatchFingerprints(fingerprints(candidates));
      return new WatchRun(STATUS_BASELINE, [], classSummaries(result), result.unsupported);
    }

    const detectedAt = timestamp(options.now);
    events = candidates.map(candidate => {
      candidate.event.detected_at = detectedAt;
      return candidate.event;
    });
    repo.saveWatchFingerprints(fingerprints(candidates));
  } finally {
    repo.close();
  }

  let status: string;
  if (errors.length) status = STATUS_FAILED;
  else if (events.length) status = STATUS_CHANGES;
  else status = STATUS_NO_CHANGES;
  return new WatchRun(status, [...events, ...errors], classSummaries(result), result.unsupported);
}

function fingerprints(candidates: Candidate[]): Map<string, string> {
  return new Map(candidates.map(candidate => [candidate.key, candidate.fingerprint]));
}

function changedCandidates(repo: SqliteRepository): Candidate[] {
  const emitted = repo.watchFingerprints();
  const changed: Candidate[] = [];
  for (const candidate of candidates(repo)) {
    const previous = emitted.get(candidate.key);
    if (previous === candidate.fingerprint) continue;
    candidate.event.status = previous === undefined ? STATUS_NEW : STATUS_CHANGED;
    changed.push(candidate);
  }
  return changed.sort(compareCandidates);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCandidates(left: Candidate, right: Candidate): number {
  const a = left.event;
  const b = right.event;
  return TYPE_ORDER.indexOf(a.type as string) - TYPE_ORDER.indexOf(b.type as string)
    || compareText((a.class_id as string | null) || "", (b.class_id as string | null) || "")
    || compareText(a.item_id as string, b.item_id as string);
}

function candidates(repo: SqliteRepository): Candidate[] {
  const codes = new Map(repo.getTurmas().map(turma => [turma.id_turma, turma.code]));
  const found: Candidate[] = [];
  for (const news of repo.getNews()) {
    found.push(candidate(EVENT_NEWS, news.id, [news.date, news.title],
      itemEvent(EVENT_NEWS, codes, news.id_turma, news.id, news.title,
        { published_at: news.date, body: news.body, url: firstUrl(news.body) })));
  }
  for (const item of repo.getDeadlines()) {
    found.push(candidate(EVENT_DEADLINE, item.id, [item.date, item.title],
      itemEvent(EVENT_DEADLINE, codes, item.id_turma, item.id, item.title,
        { body: item.detail }, { kind: item.kind, due: item.date })));
  }
  for (const material of repo.getMaterials()) {
    found.push(candidate(EVENT_MATERIAL, material.id, [material.title, material.url],
      itemEvent(EVENT_MATERIAL, codes, material.id_turma, material.id, material.title,
        { url: material.url }, { kind: material.kind, topic: material.topic })));
  }
  for (const grade of repo.getTurmaGrades()) {
    const values: Record<string, unknown> = {
      units: grade.units, exam: grade.exam, result: grade.result,
      absences: grade.absences, grade_status: grade.status,
    };
    if (grade.assessments.length) {
      // Only when present, so grades without sub-assessments keep the
      // fingerprint they had before this key existed.
      values.assessments = grade.assessments.map(item => ({ unit: item.unit, label: item.label, grade: item.grade }));
    }
    found.push(candidate(EVENT_GRADE, grade.id_turma, values,
      itemEvent(EVENT_GRADE, codes, grade.id_turma, grade.id_turma, "grade", {}, values)));
  }
  for (const attendance of repo.getAttendance()) {
    const values = {
      total_absences: attendance.total_absences,
      justified_absences: attendance.justified_absences,
      max_absences: attendance.max_absences,
      record_count: attendance.records.length,
    };
    found.push(candidate(EVENT_ATTENDANCE, attendance.id_turma, values,
      itemEvent(EVENT_ATTENDANCE, codes, attendance.id_turma, attendance.id_turma, "attendance", {}, values)));
  }
  return found;
}

/** `json.dumps(..., sort_keys=True)`: every object's keys in code point order. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort(compareText)
      .map(key => [key, sortKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function candidate(eventType: string, itemId: string, watched: unknown, event: WatchEvent): Candidate {
  const fingerprint = pythonJsonDumps(sortKeys(watched), { ensureAscii: false });
  return { key: `${eventType}:${itemId}`, fingerprint, event };
}

interface ItemFields {
  published_at?: string | null;
  body?: string | null;
  url?: string | null;
}

function itemEvent(
  eventType: string,
  codes: Map<string, string | null>,
  classId: string | null,
  itemId: string,
  title: string | null,
  fields: ItemFields,
  extra: Record<string, unknown> = {},
): WatchEvent {
  return {
    type: eventType,
    status: STATUS_NEW,
    class_id: classId,
    class_code: classId ? codes.get(classId) ?? null : null,
    item_id: itemId,
    title,
    published_at: fields.published_at ?? null,
    body: fields.body ?? null,
    url: fields.url ?? null,
    ...extra,
  };
}

function errorEvents(result: SyncResult): WatchEvent[] {
  const perClass = result.classes.flatMap(summary =>
    summary.errors.map(issue => errorEvent(issue.stage, issue.message, summary.id_turma, summary.code)));
  if (perClass.length) return perClass;
  if (!result.ok) return [errorEvent(result.error_stage || DEFAULT_ERROR_STAGE, result.error || DEFAULT_ERROR_MESSAGE)];
  return [];
}

function errorEvent(stage: string, message: string, classId: string | null = null, classCode: string | null = null): WatchEvent {
  return {
    type: EVENT_ERROR,
    status: STATUS_FAILED,
    stage,
    message,
    class_id: classId,
    class_code: classCode,
  };
}

export function classSummaries(result: SyncResult): ClassSummaryEvent[] {
  return [...result.classes]
    .sort((left, right) => compareText(left.id_turma, right.id_turma))
    .map(summary => ({
      class_id: summary.id_turma,
      class_code: summary.code,
      news_found: summary.news_found,
      news_new: summary.news_new,
      materials_new: summary.materials_new,
      deadlines_new: summary.deadlines_new,
      grades_changed: summary.grades_changed,
      attendance_changed: summary.attendance_changed,
      errors: summary.errors.map(issue => ({ stage: issue.stage, message: issue.message })),
    }));
}

function firstUrl(text: string | null): string | null {
  const match = URL_RE.exec(text || "");
  return match ? match[0] : null;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `datetime.isoformat(timespec="seconds")` of an aware UTC moment. */
function timestamp(now?: () => Date): string {
  const moment = now ? now() : new Date();
  const date = `${moment.getUTCFullYear()}-${pad(moment.getUTCMonth() + 1)}-${pad(moment.getUTCDate())}`;
  const time = `${pad(moment.getUTCHours())}:${pad(moment.getUTCMinutes())}:${pad(moment.getUTCSeconds())}`;
  return `${date}T${time}+00:00`;
}
