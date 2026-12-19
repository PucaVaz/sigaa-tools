/**
 * Offline, value-free parser diagnostics from immutable capture bodies.
 * Mirrors sigaa/onboard/probe.py; the feature inventory mirrors the parser
 * half of sigaa/onboard/features.py (capturing live pages is not ported).
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ParseError } from "../../../core/src/domain/errors.js";
import { LookupError, ValueError } from "../../../core/src/domain/python.js";
import { getInstitution } from "../institutions/registry.js";
import { parseAttendance } from "../parsers/attendance.js";
import { pageFingerprint } from "../parsers/common.js";
import { parseCurriculum } from "../parsers/curriculum.js";
import { parseExtensionParticipations } from "../parsers/extensao.js";
import { parseGrades, parseTurmaGrades } from "../parsers/grades.js";
import { parseMaterials } from "../parsers/materials.js";
import { parseOpenTurmas } from "../parsers/matricula.js";
import { parseNewsBody, parseNewsList } from "../parsers/news.js";
import { parseClassmates, parseProfessors } from "../parsers/participantes.js";
import { parseCoursePlan } from "../parsers/plano.js";
import { parseDeadlines, parseStudent, parseTurmas } from "../parsers/portal.js";
import { parseTarefaBody } from "../parsers/tarefa.js";
import { parseTarefaList } from "../parsers/tarefa-list.js";
import { parseActivityTopics } from "../parsers/topicos.js";
import { isTruthy, resolveVariant, type Variant } from "../parsers/variants.js";

type Parser = ((html: string, ...args: never[]) => unknown) & { variants?: readonly Variant<never[], unknown>[] };

interface Feature {
  key: string;
  parser: Parser;
  needsTurma: boolean;
  /** The parser returns a plain dict (task fields), not a model. */
  returnsDict?: boolean;
}

const feature = (key: string, parser: unknown, needsTurma = false, returnsDict = false): Feature =>
  ({ key, parser: parser as Parser, needsTurma, returnsDict });

/** The single inventory, in sigaa/onboard/features.py's order. */
export const FEATURES: readonly Feature[] = [
  feature("student", parseStudent),
  feature("turmas", parseTurmas),
  feature("deadlines", parseDeadlines),
  feature("grades", parseGrades),
  feature("extension", parseExtensionParticipations),
  feature("curriculum", parseCurriculum),
  feature("turma_grades", parseTurmaGrades, true),
  feature("attendance", parseAttendance, true),
  feature("plan", parseCoursePlan, true),
  feature("professors", parseProfessors, true),
  feature("classmates", parseClassmates, true),
  feature("materials", parseMaterials, true),
  feature("news", parseNewsList, true),
  feature("activity_topics", parseActivityTopics, true),
  feature("task_list", parseTarefaList, true),
  feature("news_body", (html: string) => parseNewsBody(html), true),
  feature("task", parseTarefaBody, false, true),
  feature("matricula", parseOpenTurmas),
];

const CAPTURE_STATUSES: ReadonlySet<string> = new Set(["unsupported", "nav_failed", "not_captured"]);

/** A file directly inside the capture directory, never a link or a path. */
export function captureFile(directory: string, name: string): string {
  const candidate = join(directory, name);
  const parts = name.split("/").filter(part => part && part !== ".");
  let regular = false;
  try {
    const info = lstatSync(candidate);
    regular = info.isFile();
  } catch {
    regular = false;
  }
  if (parts[parts.length - 1] !== name || !regular) throw new ValueError("invalid capture file");
  return candidate;
}

type Fields = Record<string, boolean>;

function isModel(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only counts and model field-presence booleans may leave a capture. */
function summarize(value: unknown, returnsDict: boolean): [number, Fields] {
  if (value === null || value === undefined) return [0, {}];
  if (Array.isArray(value)) {
    const present: Fields = {};
    for (const item of value) {
      if (!isModel(item)) continue;
      for (const [name, field] of Object.entries(item)) present[name] = (present[name] ?? false) || isTruthy(field);
    }
    return [value.length, present];
  }
  if (isModel(value) && !returnsDict) {
    const present: Fields = Object.fromEntries(Object.entries(value).map(([name, field]) => [name, isTruthy(field)]));
    let count: number;
    if ("records" in value) count = (value.records as unknown[]).length;
    else if ("schedule" in value && "evaluations" in value) {
      count = (value.schedule as unknown[]).length + (value.evaluations as unknown[]).length;
    } else if ("units" in value) {
      count = (value.units as unknown[]).length + ((value.assessments as unknown[] | undefined) ?? []).length
        + Number(isTruthy(value.result));
    } else count = 1;
    return [count, present];
  }
  // Do not expose arbitrary task labels as keys; they come from private HTML.
  const count = isModel(value) ? Object.keys(value).length : Number(isTruthy(value));
  return [count, { content: isTruthy(value) && !(isModel(value) && Object.keys(value).length === 0) }];
}

/** What probe() catches as an unrecognized capture (the reference's ParseError, ValueError, KeyError, TypeError, OSError, LookupError). */
function isUnrecognized(error: unknown): boolean {
  return error instanceof ParseError || error instanceof ValueError || error instanceof LookupError
    || error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError
    || (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string");
}

export interface ProbeRow {
  feature: string;
  sample: number;
  status: string;
  count: number;
  fields: Fields;
  variant: string | null;
  fingerprint: unknown;
}

export interface ProbeResult {
  institution: string;
  captured_at: unknown;
  versions: string[];
  features: ProbeRow[];
}

type Entry = Record<string, unknown>;

function decode(body: Buffer, encoding: string): string {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encoding, { fatal: true });
  } catch {
    throw new LookupError(`unknown encoding: ${encoding}`);
  }
  try {
    return decoder.decode(body);
  } catch {
    throw new ValueError(`'${encoding}' codec can't decode the capture`);
  }
}

export function probe(directory: string): ProbeResult {
  const manifest = JSON.parse(readFileSync(captureFile(directory, "manifest.json"), "utf8")) as Entry;
  const provider = getInstitution(manifest.institution as string);
  const entries = (manifest.entries as Entry[] | undefined) ?? [];
  const results: ProbeRow[] = [];
  for (const item of FEATURES) {
    let captured = entries.filter(entry => entry.feature === item.key);
    if (!captured.length) captured = [{ status: "not_captured" }];
    captured.forEach((entry, position) => {
      const row: ProbeRow = {
        feature: item.key, sample: position + 1, status: "not_captured",
        count: 0, fields: {}, variant: null, fingerprint: null,
      };
      results.push(row);
      if (entry.status !== "captured") {
        row.status = CAPTURE_STATUSES.has(entry.status as string) ? entry.status as string : "unrecognized";
        return;
      }
      try {
        const body = readFileSync(captureFile(directory, entry.file as string));
        if (createHash("sha256").update(body).digest("hex") !== entry.sha256) throw new ValueError("capture hash mismatch");
        const html = decode(body, (entry.encoding as string) || "utf-8");
        row.fingerprint = pageFingerprint(html);
        const result = item.needsTurma
          ? (item.parser as (html: string, turmaId: unknown) => unknown)(html, entry.turma_id ?? null)
          : item.parser(html);
        const variants = item.parser.variants ?? [];
        row.variant = variants.length ? resolveVariant(item.key, html, variants).name : `${item.key}-builtin`;
        [row.count, row.fields] = summarize(result, Boolean(item.returnsDict));
        row.status = row.count ? "ok" : "empty_confirmed";
      } catch (error) {
        if (!isUnrecognized(error)) throw error;
        row.status = "unrecognized";
      }
    });
  }
  const versions = new Set(entries.filter(entry => isTruthy(entry.sigaa_version)).map(entry => String(entry.sigaa_version)));
  return {
    institution: provider.profile.key,
    captured_at: manifest.captured_at ?? null,
    versions: [...versions].sort(),
    features: results,
  };
}
