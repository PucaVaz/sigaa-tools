// `sync` and `watch`: the commands that hit SIGAA. Each mirrors its _cmd_*
// function in sigaa/cli.py, output and exit codes included.
import type { Attendance, Deadline, Material, NewsItem, TurmaGrade } from "../../../packages/core/src/domain/models.js";
import { setTimeout as delay } from "node:timers/promises";
import { PY_WHITESPACE } from "../../../packages/sigaa-client/src/html/soup.js";
import { sync, type SyncResult, type SyncSettings } from "../../../packages/sigaa-client/src/services/sync.js";
import {
  classSummaries,
  EVENT_ERROR,
  runOnce,
  STATUS_BASELINE,
  STATUS_FAILED,
  STATUS_NO_CHANGES,
  type RunOnceOptions,
  type WatchRun,
} from "../../../packages/sigaa-client/src/services/watch.js";
import { pythonJsonDumps } from "../../../packages/storage-sqlite/src/python-json.js";
import { pyRepr } from "../../../packages/core/src/domain/python.js";
import type { ExclusiveGroup, OptionSpec, ParsedValues, TypeSpec } from "./args.js";
import { ArgumentTypeError, UsageError } from "./args.js";
import { pyStr } from "./python-format.js";

export const DEFAULT_WATCH_INTERVAL_SECONDS = 900;
export const EXIT_WATCH_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_FAILURE = 1;
const MILLISECONDS = 1000;
const DASH = "—";
const INTERVAL_RE = /^([0-9]+)([smh]?)$/;
const INTERVAL_UNIT_SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600 };
const TRAILING_WHITESPACE = new RegExp(`[${PY_WHITESPACE}]+$`);

const flag = (name: string, help?: string): OptionSpec => ({ name, takesValue: false, help });

export const SYNC_DESCRIPTION = "Fetch SIGAA and persist changes. Credentials come from `sigaa login` "
  + "(OS keyring); SIGAA_USER/SIGAA_PASS are optional overrides.";
export const WATCH_DESCRIPTION = "Sync SIGAA and report what changed since the last watch run. "
  + "Every run ends with a sync event whose status is changes, no_changes, "
  + "failed, or baseline; a failure is never reported as no_changes. "
  + "Setup: `sigaa login`, then `sigaa watch --once --bodies --json --fail-on-error`.";

/** argparse `type=_parse_interval`: seconds, or a count of s/m/h. */
export const INTERVAL_TYPE: TypeSpec = {
  name: "_parse_interval",
  convert: raw => {
    const match = INTERVAL_RE.exec(raw.trim().toLowerCase());
    const seconds = match ? Number(match[1]) * INTERVAL_UNIT_SECONDS[match[2]] : 0;
    if (seconds <= 0) throw new ArgumentTypeError(`invalid interval ${pyRepr(raw)} (use e.g. 900, 45s, 30m, 1h)`);
    return seconds;
  },
};

export const SYNC_OPTIONS: OptionSpec[] = [flag("--bodies", "also fetch full news bodies"), flag("--json")];
export const WATCH_OPTIONS: OptionSpec[] = [
  {
    name: "--interval", takesValue: true, type: INTERVAL_TYPE, default: DEFAULT_WATCH_INTERVAL_SECONDS,
    help: "time between runs: seconds, or 45s / 30m / 1h (default 900)",
  },
  flag("--once", "run a single time and exit"),
  flag("--json", "with --once: print one JSON document"),
  flag("--jsonl", "print one JSON event per line"),
  flag("--bodies", "also fetch full news bodies"),
  flag("--fail-on-error", `exit ${EXIT_WATCH_FAILED} when a run fails (a loop stops at the first failure)`),
  flag("--baseline", "mark everything currently stored as already reported, without emitting it"),
];
export const WATCH_EXCLUSIVE: ExclusiveGroup[] = [{ options: ["--json", "--jsonl"], required: false }];

export interface LiveContext {
  settings: SyncSettings;
  values: ParsedValues;
  out: (text: string) => void;
  err: (text: string) => void;
  runSync?: (settings: SyncSettings, fetchBodies: boolean) => Promise<SyncResult>;
  runWatch?: (settings: SyncSettings, options: RunOnceOptions) => Promise<WatchRun>;
  /** Wait between watch runs; resolves early when interrupted. */
  sleep?: (seconds: number) => Promise<void>;
  /** Resolves on Ctrl-C (SIGINT), Python's KeyboardInterrupt. */
  interrupted?: Promise<void>;
  /** Local wall clock for the human watch output. */
  now?: () => Date;
}

export type LiveCommand = (context: LiveContext) => Promise<number>;

export interface Interrupt {
  readonly promise: Promise<void>;
  readonly fired: () => boolean;
  dispose(): void;
}

/** Ctrl-C as Python's KeyboardInterrupt: observed by the watch loop instead of killing the process. */
export function sigintInterrupt(): Interrupt {
  let fired = false;
  let onSignal = () => {};
  const promise = new Promise<void>(resolve => {
    onSignal = () => {
      fired = true;
      resolve();
    };
  });
  process.once("SIGINT", onSignal);
  return { promise, fired: () => fired, dispose: () => process.removeListener("SIGINT", onSignal) };
}

/** `--json`/`--jsonl` exclusion and `--interval` parsing, raised as argparse usage errors. */
export function validateWatchValues(values: ParsedValues): void {
  if (values.json && values.jsonl) throw new UsageError("argument --jsonl: not allowed with argument --json");
  if (values.interval !== undefined) values.interval = String(parseInterval(values.interval as string));
}

export function parseInterval(raw: string): number {
  try {
    return INTERVAL_TYPE.convert(raw) as number;
  } catch (error) {
    if (error instanceof ArgumentTypeError) throw new UsageError(`argument --interval: ${error.message}`);
    throw error;
  }
}

function printJson(context: LiveContext, value: unknown): void {
  context.out(`${JSON.stringify(value, null, 2)}\n`);
}

function line(context: LiveContext, text = ""): void {
  context.out(`${text}\n`);
}

export const syncCommand: LiveCommand = async context => {
  const result = await (context.runSync ?? sync)(context.settings, Boolean(context.values.bodies));
  if (context.values.json) {
    printJson(context, syncJson(result));
    return result.ok ? 0 : EXIT_FAILURE;
  }
  if (!result.ok) {
    context.err(`sync failed (${pyStr(result.error_stage)}): ${pyStr(result.error)}\n`);
    return EXIT_FAILURE;
  }
  line(context,
    `synced ${result.turma_count} classes, ${result.grade_count} grade rows ${DASH} ` +
    `${result.new_items.length} new news, ${result.new_deadlines.length} new deadlines`);
  for (const item of result.new_items) line(context, `  news + [${item.date}] ${item.title}`);
  for (const material of result.new_materials) line(context, `  material + (${material.kind}) ${material.title}`);
  for (const grade of result.grade_updates) {
    line(context, `  grade + ${grade.id_turma}: ${gradeMarks(grade)} → ${grade.result || grade.status || DASH}`);
  }
  for (const attendance of result.attendance_updates) {
    line(context, `  falta + ${attendance.id_turma}: ${pyStr(attendance.total_absences)}/${pyStr(attendance.max_absences)}`);
  }
  for (const item of result.new_deadlines) line(context, `  ${item.kind} + [${item.date}] ${item.title}`);
  return 0;
};

type Interruptible<T> = { interrupted: true } | { interrupted: false; value: T };

async function unlessInterrupted<T>(context: LiveContext, work: Promise<T>): Promise<Interruptible<T>> {
  const interrupt = (context.interrupted ?? new Promise<never>(() => {})).then(() => ({ interrupted: true as const }));
  return Promise.race([work.then(value => ({ interrupted: false as const, value })), interrupt]);
}

async function realSleep(seconds: number, signal: AbortSignal): Promise<void> {
  // Node clamps larger delays to 1 ms. Keep Python's long intervals by
  // waiting in supported chunks, each of which can be cancelled on Ctrl-C.
  let remaining = seconds * MILLISECONDS;
  while (remaining > 0) {
    const milliseconds = Math.min(remaining, 2 ** 31 - 1);
    await delay(milliseconds, undefined, { signal });
    remaining -= milliseconds;
  }
}

export const watchCommand: LiveCommand = async context => {
  const { values } = context;
  const interval = values.interval === undefined ? DEFAULT_WATCH_INTERVAL_SECONDS : Number(values.interval);
  if (values.json && !values.once) {
    context.err("--json needs --once; use --jsonl for a continuous stream\n");
    return EXIT_USAGE;
  }
  const machineOutput = Boolean(values.json || values.jsonl);
  const notice = (text: string) => (machineOutput ? context.err : context.out)(`${text}\n`);
  if (!values.once) notice(`watching: sync every ${interval}s (Ctrl-C to stop)`);
  const runWatch = context.runWatch ?? runOnce;
  for (;;) {
    const run = await unlessInterrupted(context, runWatch(context.settings, {
      fetchBodies: Boolean(values.bodies),
      baseline: Boolean(values.baseline),
    }));
    if (run.interrupted) break;
    printWatchRun(context, run.value);
    if (run.value.failed && values.fail_on_error) return EXIT_WATCH_FAILED;
    if (values.once) return 0;
    const sleeping = new AbortController();
    try {
      const wait = context.sleep ? context.sleep(interval) : realSleep(interval, sleeping.signal);
      if ((await unlessInterrupted(context, wait)).interrupted) break;
    } finally {
      sleeping.abort();
    }
  }
  notice("\nstopped");
  return 0;
};

function printWatchRun(context: LiveContext, run: WatchRun): void {
  if (context.values.json) {
    printJson(context, run.document());
  } else if (context.values.jsonl) {
    for (const event of [...run.events, run.summaryEvent()]) line(context, pythonJsonDumps(event, { ensureAscii: false }));
  } else {
    printWatchHuman(context, run);
  }
}

function clockStamp(moment: Date): string {
  return [moment.getHours(), moment.getMinutes(), moment.getSeconds()].map(part => String(part).padStart(2, "0")).join(":");
}

function rstrip(text: string): string {
  return text.replace(TRAILING_WHITESPACE, "");
}

function printWatchHuman(context: LiveContext, run: WatchRun): void {
  const stamp = clockStamp((context.now ?? (() => new Date()))());
  if (run.status === STATUS_FAILED) line(context, `[${stamp}] FAILED`);
  else if (run.status === STATUS_BASELINE) line(context, `[${stamp}] baseline recorded; later runs report only changes`);
  else if (run.status === STATUS_NO_CHANGES) line(context, `[${stamp}] no changes`);
  else line(context, `[${stamp}] ${run.events.length} change(s)`);
  for (const event of run.events) {
    if (event.type === EVENT_ERROR) {
      const where = event.class_id ? ` ${(event.class_code || event.class_id) as string}` : "";
      line(context, `  error (${event.stage as string})${where}: ${event.message as string}`);
      continue;
    }
    const when = event.published_at || event.due;
    const date = when ? ` [${when as string}]` : "";
    line(context, rstrip(`  ${event.type as string} ${event.status as string}${date} ${(event.class_code || "") as string} ` +
      `${pyStr(event.title as string | null)}`));
  }
}

// --- JSON shapes (sigaa/cli.py _sync_json and friends) ---------------------

function syncJson(result: SyncResult): Record<string, unknown> {
  return {
    ok: result.ok,
    error: result.error,
    classes: result.turma_count,
    grade_rows: result.grade_count,
    new_news: result.new_items.map(newsJson),
    new_materials: result.new_materials.map(materialJson),
    grade_updates: result.grade_updates.map(grade => ({
      class_id: grade.id_turma, units: grade.units, exam: grade.exam,
      result: grade.result, status: grade.status,
      assessments: grade.assessments.map(({ unit, label, grade: value }) => ({ unit, label, grade: value })),
    })),
    new_deadlines: result.new_deadlines.map(deadlineJson),
    attendance_updates: result.attendance_updates.map(attendanceJson),
    error_stage: result.error_stage,
    class_summaries: classSummaries(result),
    unsupported: result.unsupported,
  };
}

function newsJson(item: NewsItem) {
  return { id: item.id, id_turma: item.id_turma, date: item.date, title: item.title, body: item.body };
}

function materialJson(item: Material) {
  return { id: item.id, id_turma: item.id_turma, topic: item.topic, title: item.title, kind: item.kind, url: item.url };
}

function deadlineJson(item: Deadline) {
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

function assessmentMarks(grade: TurmaGrade): string {
  return grade.assessments.map(item => `${item.unit} ${item.label}=${item.grade}`).join(" ");
}

/** Posted unit grades, then any sub-assessment grades, for one-line summaries. */
function gradeMarks(grade: TurmaGrade): string {
  return [grade.units.join(" "), assessmentMarks(grade)].filter(Boolean).join(" ") || DASH;
}
