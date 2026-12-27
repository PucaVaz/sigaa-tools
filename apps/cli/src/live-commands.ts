import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cliSettings, configContext, processConfig } from "./settings-context.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { Capability, institutionCapabilities, requireCapability } from "../../../packages/core/src/domain/capabilities.js";
import { HTTPError, NetworkError, UnsupportedFeatureError } from "../../../packages/core/src/domain/errors.js";
import type { Turma } from "../../../packages/core/src/domain/models.js";
import { PyFloat, pyFormatFixed, pyJsonDumps } from "../../../packages/core/src/domain/py-json.js";
import { curriculumToDict } from "../../../packages/core/src/features/curriculum.js";
import type { ComponentView } from "../../../packages/core/src/features/curriculum.js";
import {
  filterOpportunities,
  OPPORTUNITY_SEARCH_TIMEOUT_SECONDS,
  opportunitiesToDict,
  participationsToDict,
  selectionToDict,
} from "../../../packages/core/src/features/extensao.js";
import { resolveClassId } from "../../../packages/core/src/features/store-queries.js";
import { selectKeyring } from "../../../packages/credentials/src/keyring.js";
import { defaultInstitution, Settings } from "../../../packages/credentials/src/settings.js";
import { SigaaClient } from "../../../packages/sigaa-client/src/client.js";
import {
  ATESTADO_MATRICULA,
  AcademicDocumentError,
  DECLARACAO_VINCULO,
  HISTORICO,
  writeAcademicDocument,
} from "../../../packages/sigaa-client/src/documents.js";
import { FileExistsError } from "../../../packages/core/src/domain/python.js";
import { isLiveError } from "../../../packages/sigaa-client/src/live-errors.js";
import { parseMessages, parseRequestNumber } from "../../../packages/sigaa-client/src/parsers/matricula.js";
import { STATUS_REGISTERED, STATUS_UNCONFIRMED } from "../../../packages/sigaa-client/src/parsers/selecao-extensao.js";
import { CraUnavailableError } from "../../../packages/sigaa-client/src/parsers/transcript.js";
import { findClassmates, searchComplete, searchToDict } from "../../../packages/sigaa-client/src/services/classmates.js";
import type { ClassmateSearch } from "../../../packages/sigaa-client/src/services/classmates.js";
import { createSipacClient } from "../../../packages/sigaa-client/src/sipac-factory.js";
import { publicProcessSearchToDict, publicProcessToDict, SipacProcessNotFound } from "../../../packages/sigaa-client/src/sipac.js";
import { curriculumWithFloats } from "../../../packages/mcp/src/live-tools.js";
import { openStore } from "../../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../../packages/storage-sqlite/src/repository.js";
import type { CommandSpec, OptionSpec, ParsedArgs, ParsedValues } from "./args.js";
import { pyPad, pyRepr, pyTruncate } from "./python-format.js";

// The networked commands of sigaa/cli.py, output, messages and exit codes
// included. Each handler mirrors its _cmd_* function.

export const EXIT_FAILURE = 1;
const PROGRESS_BAR_WIDTH = 16;
const PERCENT = 100;

export interface LiveIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

export interface LiveContext extends LiveIo {
  values: ParsedValues;
  /** Null for the public commands that run without Settings. */
  settings: Settings | null;
}

export type LiveHandler = (context: LiveContext) => Promise<number>;

export interface LiveCommand {
  spec: CommandSpec;
  capability: Capability | null;
  /** argparse `public_without_settings`: never resolve Settings or credentials. */
  publicWithoutSettings?: boolean;
  run: LiveHandler;
  /** Handlers of the command's sub-commands, by name. */
  subcommandHandlers?: Readonly<Record<string, LiveHandler>>;
  /** Run `run` when no sub-command is given, instead of printing help. */
  runsWithoutSubcommand?: boolean;
}

export const flag = (name: string, help?: string): OptionSpec => ({ name, takesValue: false, help });
const value = (name: string, extra: Partial<OptionSpec> = {}): OptionSpec => ({ name, takesValue: true, ...extra });
export const JSON_FLAG = flag("--json");

export function line(context: LiveIo, text = ""): void {
  context.out(`${text}\n`);
}

export function errorLine(context: LiveIo, text: string): void {
  context.err(`${text}\n`);
}

export function printJson(context: LiveIo, data: unknown, indent = 2): void {
  line(context, pyJsonDumps(data, { indent, ensureAscii: false }));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Python's round(): half to even. */
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const difference = value - floor;
  if (difference > 0.5) return floor + 1;
  if (difference < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Python truthiness of a JSON-like value. */
function truthy(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "" && value !== 0 && value !== false;
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? "None" : String(value);
}

export interface Credentials {
  settings: Settings;
  username: string;
  password: string;
}

/** Resolved credentials, or null after printing the reference's problem message. */
export function credentials(context: LiveContext): Credentials | null {
  const settings = context.settings as Settings;
  const password = settings.resolvePassword();
  if (!settings.username || !password) {
    errorLine(context, textOf(settings.credentialsProblem()));
    return null;
  }
  return { settings, username: settings.username, password };
}

export async function withClient<T>(found: Credentials, use: (client: SigaaClient) => Promise<T>, timeout?: number): Promise<T> {
  const client = new SigaaClient(found.username, found.password, { institution: found.settings.institution, timeout });
  try {
    return await use(client);
  } finally {
    client.close();
  }
}

/** Run a live read; a failure the reference catches prints `<prefix>: <message>` and exits 1. */
export async function guarded(
  context: LiveIo,
  prefix: string,
  run: () => Promise<number>,
  catches: (error: unknown) => boolean = isLiveError,
): Promise<number> {
  try {
    return await run();
  } catch (error) {
    if (!catches(error)) throw error;
    errorLine(context, `${prefix}: ${message(error)}`);
    return EXIT_FAILURE;
  }
}

const liveOrDocumentError = (error: unknown) => error instanceof AcademicDocumentError || isLiveError(error);

export function openRepository(context: LiveContext): SqliteRepository {
  return new SqliteRepository(openStore((context.settings as Settings).dbPath));
}

// ---------------------------------------------------------------- curriculum

const COMPONENT_GROUPS: [status: string, label: string][] = [
  ["enrolled", "Enrolled"],
  ["pending", "Pending"],
  ["completed", "Completed"],
  ["unknown", "Other status"],
];

function progressBar(percent: number, width = PROGRESS_BAR_WIDTH): string {
  const bounded = Math.max(0.0, Math.min(percent, PERCENT));
  const filled = pyRound((bounded / PERCENT) * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

function printCurriculum(context: LiveIo, data: Record<string, unknown>): void {
  line(context, "Curriculum progress");
  if (truthy(data.maximum_completion_term)) line(context, `  Maximum completion term: ${textOf(data.maximum_completion_term)}`);

  const cra = data.cra as { value: number | null; source: string };
  if (cra.value !== null) line(context, `  CRA: ${pyFormatFixed(cra.value, 2)} (official academic transcript)`);
  else if (cra.source === "not_requested") line(context, "  CRA: not requested");
  else line(context, "  CRA: unavailable (not reported in the transcript yet)");

  const semester = data.semester_workload_hours as { minimum: number | null; maximum: number | null };
  if (semester.minimum !== null || semester.maximum !== null) {
    const minimum = semester.minimum !== null ? String(semester.minimum) : "?";
    const maximum = semester.maximum !== null ? String(semester.maximum) : "?";
    line(context, `  Semester workload: ${minimum}-${maximum} h`);
  }

  line(context, "\nWorkload");
  const progress = data.progress as Record<string, unknown>[];
  if (!progress.length) line(context, "  No workload progress reported.");
  for (const item of progress) {
    const percent = item.completed_percent as number;
    line(context,
      `  ${pyPad(pyTruncate(item.description as string, 28), 28)} `
      + `${pyPad(String(item.completed_hours), 4, "right")}/${pyPad(String(item.total_hours), 4)} h `
      + `${progressBar(percent)} ${pyPad(pyFormatFixed(percent, 2), 6, "right")}%`);
  }

  const components = data.components as Record<string, unknown>[];
  for (const [status, label] of COMPONENT_GROUPS) {
    const group = components.filter(component => component.status === status);
    if (!group.length) continue;
    line(context, `\n${label} (${group.length})`);
    for (const component of group) {
      const period = component.period !== null ? `P${String(component.period)}` : "other";
      const nature = component.required ? "required" : "option";
      line(context,
        `  ${pyPad(pyTruncate(component.code as string, 12), 12)} `
        + `${pyPad(textOf(component.workload_hours), 3, "right")} h `
        + `${pyPad(period, 6, "right")} ${pyPad(nature, 8)} ${textOf(component.name)}`);
      if ("prerequisite" in component) {
        line(context, `      prerequisite: ${truthy(component.prerequisite) ? textOf(component.prerequisite) : "-"}`);
        line(context, `      corequisite:  ${truthy(component.corequisite) ? textOf(component.corequisite) : "-"}`);
      }
    }
  }
  if (!components.length) line(context, "\nNo components match the selected filters.");

  const counts = data.counts as Record<string, number>;
  line(context,
    "\nSummary: "
    + `${counts.completed} completed | `
    + `${counts.enrolled} enrolled | `
    + `${counts.pending_required} required pending | `
    + `${counts.pending_optional} optional choices pending`);
  if ((data.query as { status: string }).status === "current" && counts.pending_optional) {
    line(context,
      "Optional pending components are choices toward remaining workload, "
      + "not all individually required. Use --status pending to inspect them.");
  }
}

const curriculum: LiveHandler = async context => {
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  const { values } = context;
  let status;
  try {
    status = await withClient(found, client => client.getCurriculumStatus({ includeCra: !values.no_cra }));
  } catch (error) {
    if (!liveOrDocumentError(error)) throw error;
    errorLine(context, `curriculum lookup failed: ${message(error)}`);
    return EXIT_FAILURE;
  }
  const data = curriculumToDict(status, {
    status: values.status as ComponentView,
    requiredOnly: Boolean(values.required_only),
    period: (values.period as number | undefined) ?? null,
    includeRequirements: Boolean(values.requirements),
  });
  if (values.json) printJson(context, curriculumWithFloats(data));
  else printCurriculum(context, data);
  return 0;
};

// ---------------------------------------------------------------------- cra

const cra: LiveHandler = async context => {
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  let data: { value: number | null; source: string };
  try {
    data = { value: Number(await withClient(found, client => client.getCra())), source: "academic_transcript" };
  } catch (error) {
    if (error instanceof CraUnavailableError) data = { value: null, source: "unavailable" };
    else if (liveOrDocumentError(error)) {
      errorLine(context, `CRA lookup failed: ${message(error)}`);
      return EXIT_FAILURE;
    } else throw error;
  }
  if (context.values.json) {
    printJson(context, { value: data.value === null ? null : new PyFloat(data.value), source: data.source });
  } else if (data.value === null) {
    line(context, "CRA: unavailable (the academic transcript does not report one yet)");
  } else {
    line(context, `CRA: ${pyFormatFixed(data.value, 2)}`);
    line(context, "Source: official academic transcript");
  }
  return 0;
};

// ----------------------------------------------------------------- extensao

const EXTENSAO_KIND_LABELS: [kind: string, label: string][] = [
  ["team_member", "Team member"],
  ["audience", "Audience"],
  ["extension_student", "Extension student"],
];

type Participation = Record<string, unknown>;

function extensaoHeading(participation: Participation): string {
  const prefix = participation.action_code || participation.year;
  return prefix ? `${textOf(prefix)} - ${textOf(participation.title)}` : textOf(participation.title);
}

function extensaoDetails(participation: Participation): string {
  const parts: unknown[] = [participation.category, participation.role];
  const [start, end] = [participation.start_date, participation.end_date];
  if (start || end) parts.push(`${start ? textOf(start) : "?"} – ${end ? textOf(end) : "?"}`);
  if (participation.registered_on) parts.push(`registered ${textOf(participation.registered_on)}`);
  if (participation.frequency) parts.push(`frequency ${textOf(participation.frequency)}`);
  parts.push(participation.status);
  return parts.filter(part => truthy(part)).map(textOf).join(" | ");
}

function extensaoDocuments(participation: Participation): string {
  const available = ([["declaração", participation.declaration_available], ["certificado", participation.certificate_available]] as const)
    .filter(([, available]) => available)
    .map(([name]) => name);
  return available.length ? available.join(", ") : "none available yet";
}

function printExtensao(context: LiveIo, data: { participations: Participation[]; counts: Record<string, number> }): void {
  const { participations } = data;
  if (!participations.length) {
    line(context, "No extension participations listed in SIGAA.");
    return;
  }
  for (const [kind, label] of EXTENSAO_KIND_LABELS) {
    const group = participations.filter(participation => participation.kind === kind);
    if (!group.length) continue;
    line(context, `${label} (${group.length})`);
    for (const participation of group) {
      line(context, `  ${extensaoHeading(participation)}`);
      line(context, `    ${extensaoDetails(participation)}`);
      line(context, `    documents: ${extensaoDocuments(participation)}`);
    }
    line(context);
  }
  line(context,
    `Summary: ${data.counts.declarations_available} declaration(s) and `
    + `${data.counts.certificates_available} certificate(s) available`);
}

const extensao: LiveHandler = async context => {
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  return guarded(context, "extension lookup failed", async () => {
    const data = participationsToDict(await withClient(found, client => client.listExtensionParticipations()));
    if (context.values.json) printJson(context, data);
    else printExtensao(context, data as unknown as { participations: Participation[]; counts: Record<string, number> });
    return 0;
  });
};

function printExtensionSelection(context: LiveIo, data: ReturnType<typeof selectionToDict>): void {
  const action = data.action as unknown as Record<string, unknown>;
  const code = action.action_code ? `${textOf(action.action_code)} - ` : "";
  line(context, `${code}${textOf(action.title)}`);
  const details = [action.kind, action.coordinator, action.unit, action.funding];
  line(context, `  ${details.filter(detail => truthy(detail)).map(textOf).join(" | ")}`);
  if (!data.submitted) {
    line(context, "nothing submitted; re-run with --qualifications and --confirm to register");
    return;
  }
  line(context, `status: ${data.status}`);
  for (const text of data.messages) line(context, `  ${text}`);
  if (data.status === STATUS_UNCONFIRMED) {
    line(context, "  SIGAA answered without a confirmation; check 'Visualizar Resultados das inscrições'");
  }
}

async function listExtensionOpportunities(context: LiveContext, client: SigaaClient): Promise<number> {
  const { values } = context;
  const listed = await client.listExtensionOpportunities((values.year as number | undefined) ?? null);
  const query = (values.search as string | undefined) ?? null;
  const data = opportunitiesToDict(filterOpportunities(listed, query), { listed: listed.length, query });
  if (values.json) {
    printJson(context, data);
    return 0;
  }
  for (const opportunity of data.opportunities) {
    const status = opportunity.can_apply ? "open" : "closed";
    const paid = opportunity.paid_slots !== null ? String(opportunity.paid_slots) : "?";
    line(context,
      `${pyPad(opportunity.opportunity_id, 7, "right")} ${pyPad(status, 6)} `
      + `${pyPad(paid, 2, "right")} paid  `
      + `${pyPad(opportunity.unit_code || "", 12)} ${opportunity.title}`);
  }
  errorLine(context, `${data.matched} of ${data.listed} opportunities`);
  return 0;
}

async function applyExtensionSelection(context: LiveContext, client: SigaaClient): Promise<number> {
  const { values } = context;
  const selectionHtml = await client.openExtensionSelection(values.apply as string, (values.year as number | undefined) ?? null);
  const form = client.describeExtensionSelection(selectionHtml);
  const registration = values.confirm
    ? await client.registerExtensionInterest(selectionHtml, values.qualifications as string, (values.lattes as string | undefined) ?? null)
    : null;
  const data = selectionToDict(form, registration);
  if (values.json) printJson(context, data);
  else printExtensionSelection(context, data);
  return registration === null || registration.status === STATUS_REGISTERED ? 0 : EXIT_FAILURE;
}

const selecaoExtensao: LiveHandler = async context => {
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  const { values } = context;
  if (values.confirm && !values.apply) {
    errorLine(context, "--confirm requires --apply");
    return EXIT_FAILURE;
  }
  if (values.confirm && !((values.qualifications as string | undefined) ?? "").trim()) {
    errorLine(context, "--confirm requires --qualifications");
    return EXIT_FAILURE;
  }
  return guarded(context, "extension selection failed", () => withClient(found, client =>
    values.apply ? applyExtensionSelection(context, client) : listExtensionOpportunities(context, client),
  OPPORTUNITY_SEARCH_TIMEOUT_SECONDS));
};

// -------------------------------------------------------------------- sipac

function printSipacProcess(context: LiveIo, data: ReturnType<typeof publicProcessToDict>): void {
  line(context, `${data.number}  [${data.status || "status unavailable"}]`);
  line(context, `  ${data.detailed_subject || data.subject || "No subject reported"}`);
  if (data.origin_unit) line(context, `  Origin: ${data.origin_unit}`);
  if (data.opened_at) line(context, `  Opened: ${data.opened_at}`);
  line(context,
    `  Interested parties: ${data.interested_parties.length} | `
    + `Documents: ${data.documents.length} | `
    + `Movements: ${data.movements.length}`);
  for (const movement of data.movements) {
    line(context, `    ${textOf(movement.sent_at)}: ${textOf(movement.origin_unit)} -> ${textOf(movement.destination_unit)}`);
  }
  line(context, `  Public URL: ${data.public_url}`);
}

function printSipacSearch(context: LiveIo, data: ReturnType<typeof publicProcessSearchToDict>): void {
  const { pagination } = data;
  const totalPages = pagination.total_pages || 1;
  line(context,
    `${pagination.total_results} public process(es) for `
    + `${data.query.type} ${pyRepr(data.query.value)} `
    + `(page ${pagination.page}/${totalPages})`);
  for (const result of data.results) {
    line(context, `${textOf(result.number)}  ${textOf(result.subject)}`);
    if (result.interested_parties.length) line(context, `  Interested: ${result.interested_parties.join(", ")}`);
    line(context, `  Origin: ${textOf(result.origin_unit)}`);
    line(context, `  Public URL: ${textOf(result.public_url)}`);
  }
}

// Public SIPAC lookups deliberately ignore stored credentials.
const sipacProcess: LiveHandler = async context => guarded(context, "SIPAC process lookup failed", async () => {
  const data = publicProcessToDict(await createSipacClient().getPublicProcess(context.values.number as string));
  if (context.values.json) printJson(context, data);
  else printSipacProcess(context, data);
  return 0;
}, error => error instanceof SipacProcessNotFound || isLiveError(error));

const sipacSearch: LiveHandler = async context => guarded(context, "SIPAC process search failed", async () => {
  const { values } = context;
  const data = publicProcessSearchToDict(await createSipacClient().searchPublicProcesses({
    name: (values.name as string | undefined) ?? null,
    identifier: (values.identifier as string | undefined) ?? null,
    page: values.page as number,
  }));
  if (values.json) printJson(context, data);
  else printSipacSearch(context, data);
  return 0;
});

// ---------------------------------------------------------------- matricula

const matricula: LiveHandler = async context => {
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  const { values } = context;
  const selected = values.select as string[] | undefined;
  if (values.confirm && !selected) {
    errorLine(context, "--confirm requires --select");
    return EXIT_FAILURE;
  }
  return guarded(context, "matrícula failed", () => withClient(found, async client => {
    const curriculoHtml = await client.openMatriculaCurriculo();
    if (!selected) {
      const turmas = await client.listOpenTurmas(curriculoHtml);
      if (values.json) {
        printJson(context, turmas, 1);
        return 0;
      }
      for (const turma of turmas) {
        const flags = (turma.has_reservation ? "R" : "-") + (turma.allowed ? "A" : "-");
        line(context,
          `${turma.turma_id} ${flags} ${pyPad(turma.level || "", 3)} ${pyPad(turma.component_code, 9)} `
          + `${pyPad(pyTruncate(turma.component_name, 40), 40)} ${pyPad(pyTruncate(turma.kind, 10), 10)} ${pyPad(turma.turma_label || "", 8)} `
          + `${pyPad(turma.schedule_raw || "", 10)} ${turma.teachers || ""}`);
      }
      line(context, "\nflags: R = seats reserved for your course, A = matrícula permitida");
      return 0;
    }
    const selecionadas = await client.selectMatriculaTurmas(selected, curriculoHtml);
    for (const text of parseMessages(selecionadas)) line(context, text);
    if (!values.confirm) {
      line(context, "selection staged only; re-run with --confirm to submit");
      return 0;
    }
    const receipt = await client.confirmMatricula(selecionadas);
    for (const text of parseMessages(receipt)) line(context, text);
    const number = parseRequestNumber(receipt);
    line(context, number ? `solicitação nº ${number}` : "no request number found; verify in SIGAA");
    return 0;
  }));
};

// --------------------------------------------------------------- documents

function expandUser(path: string): string {
  if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
  return path;
}

// The reference catches no network error here: one ends the command with a traceback.
const documentError = (error: unknown) => error instanceof AcademicDocumentError || (isLiveError(error) && !isNetworkFailure(error));

function isNetworkFailure(error: unknown): boolean {
  return error instanceof HTTPError || error instanceof NetworkError;
}

function academicDocument(kind: string): LiveHandler {
  return async context => {
    const out = context.values.out as string;
    const force = Boolean(context.values.force);
    const alreadyThere = `output already exists: ${out} (pass --force to overwrite)`;
    if (existsSync(expandUser(out)) && !force) {
      errorLine(context, alreadyThere);
      return EXIT_FAILURE;
    }
    const found = credentials(context);
    if (found === null) return EXIT_FAILURE;
    let document;
    try {
      document = await withClient(found, client => client.downloadAcademicDocument(kind));
    } catch (error) {
      if (!documentError(error)) throw error;
      errorLine(context, `download failed: ${message(error)}`);
      return EXIT_FAILURE;
    }
    try {
      writeAcademicDocument(document, out, { overwrite: force });
    } catch (error) {
      if (!(error instanceof FileExistsError)) throw error;
      errorLine(context, alreadyThere);
      return EXIT_FAILURE;
    }
    line(context, `wrote ${out} (${document.content.length} bytes, ${document.media_type})`);
    return 0;
  };
}

// ---------------------------------------------------------------- materials

/** str(PurePosixPath(directory) / name). */
function pyPathJoin(directory: string, name: string): string {
  const absolute = directory.startsWith("/");
  const parts = [...directory.split("/"), ...name.split("/")].filter(part => part && part !== ".");
  const joined = parts.join("/");
  if (absolute) return `/${joined}`;
  return joined || ".";
}

/** `sigaa materials --download ID` / `--download-all`. */
export async function downloadMaterials(context: LiveContext): Promise<number> {
  const repo = openRepository(context);
  let stored;
  try {
    const idTurma = resolveClassId(repo, context.values.klass as string | undefined);
    const found = credentials(context);
    if (found === null) return EXIT_FAILURE;
    stored = repo.getMaterials({ id_turma: idTurma, kind: "file" });
    const wanted = context.values.download as string | undefined;
    if (wanted) {
      stored = stored.filter(material => material.id === wanted);
      if (!stored.length) {
        errorLine(context, `file material ${wanted} not in store — run \`sigaa sync\` first`);
        return EXIT_FAILURE;
      }
    }
    const outDir = (context.values.dir as string | undefined) ?? ".";
    mkdirSync(outDir, { recursive: true });
    const materials = stored;
    return await guarded(context, "download failed", () => withClient(found, async client => {
      const turmas = new Map((await client.listTurmas()).map(turma => [turma.id_turma, turma]));
      for (const material of materials) {
        const turma = turmas.get(material.id_turma);
        if (turma === undefined) {
          errorLine(context, `  ! ${material.title}: class not found`);
          continue;
        }
        const [content, filename] = await client.downloadMaterial(turma, material.id);
        const path = pyPathJoin(outDir, filename);
        writeFileSync(path, content);
        line(context, `  wrote ${path} (${content.length} bytes)`);
      }
      return 0;
    }));
  } finally {
    repo.close();
  }
}

// ----------------------------------------------------- per-class live reports

/** Resolve --class to [client, live Turma], or null after printing an error. */
async function liveTurma(context: LiveContext): Promise<[SigaaClient, Turma] | null> {
  const found = credentials(context);
  if (found === null) return null;
  const klass = context.values.klass as string;
  const repo = openRepository(context);
  let idTurma: string;
  try {
    const stored = repo.getTurma(klass);
    idTurma = stored ? stored.id_turma : klass;
  } finally {
    repo.close();
  }
  const client = new SigaaClient(found.username, found.password, { institution: found.settings.institution });
  let turma;
  try {
    turma = (await client.listTurmas()).find(candidate => candidate.id_turma === idTurma || candidate.code === klass);
  } catch (error) {
    client.close();
    if (!isLiveError(error)) throw error;
    errorLine(context, `class lookup failed: ${message(error)}`);
    return null;
  }
  if (turma === undefined) {
    client.close();
    errorLine(context, `class ${pyRepr(klass)} not found`);
    return null;
  }
  return [client, turma];
}

const attendance: LiveHandler = async context => {
  const live = await liveTurma(context);
  if (live === null) return EXIT_FAILURE;
  const [client, turma] = live;
  let report;
  try {
    report = await client.getAttendance(turma);
  } catch (error) {
    if (!isLiveError(error)) throw error;
    errorLine(context, `attendance lookup failed: ${message(error)}`);
    return EXIT_FAILURE;
  } finally {
    client.close();
  }
  if (report === null) {
    errorLine(context, "attendance map not available for this class");
    return EXIT_FAILURE;
  }
  if (context.values.json) {
    printJson(context, {
      class_id: report.id_turma,
      records: report.records.map(record => ({ date: record.date, status: record.status, justified: record.justified })),
      total_absences: report.total_absences,
      justified_absences: report.justified_absences,
      max_absences: report.max_absences,
    });
    return 0;
  }
  line(context, textOf(turma.name));
  for (const record of report.records) {
    line(context, `  [${record.date}] ${record.status}${record.justified ? " (justificada)" : ""}`);
  }
  line(context,
    `  faltas: ${textOf(report.total_absences)} / ${textOf(report.max_absences)} `
    + `(justificadas: ${textOf(report.justified_absences)})`);
  return 0;
};

const plan: LiveHandler = async context => {
  const live = await liveTurma(context);
  if (live === null) return EXIT_FAILURE;
  const [client, turma] = live;
  let report;
  try {
    report = await client.getCoursePlan(turma);
  } catch (error) {
    if (!isLiveError(error)) throw error;
    errorLine(context, `course plan lookup failed: ${message(error)}`);
    return EXIT_FAILURE;
  } finally {
    client.close();
  }
  if (report === null) {
    errorLine(context, "course plan not available for this class");
    return EXIT_FAILURE;
  }
  if (context.values.json) {
    printJson(context, {
      class_id: report.id_turma,
      schedule: report.schedule.map(entry => ({ start: entry.start, end: entry.end, description: entry.description })),
      evaluations: report.evaluations.map(entry => ({ date: entry.date, description: entry.description })),
    });
    return 0;
  }
  line(context, textOf(turma.name));
  if (report.evaluations.length) {
    line(context, "  avaliações:");
    for (const entry of report.evaluations) line(context, `    [${entry.date}] ${entry.description}`);
  }
  if (report.schedule.length) {
    line(context, "  cronograma:");
    for (const entry of report.schedule) {
      const span = entry.start === entry.end ? entry.start : `${entry.start} – ${entry.end}`;
      line(context, `    [${span}] ${entry.description}`);
    }
  }
  return 0;
};

function printClassmates(context: LiveIo, search: ClassmateSearch): void {
  for (const failure of search.failures) {
    const label = failure.turma.code || failure.turma.id_turma;
    errorLine(context, `warning: roster of ${label} not read: ${failure.error}`);
  }
  if (!search.matches.length) {
    line(context, `no classmate matching ${pyRepr(search.query)} in ${search.searched.length} classes`);
    return;
  }
  for (const match of search.matches) {
    line(context, match.name);
    for (const turma of match.turmas) line(context, `  ${pyPad(turma.code || "?", 12)} ${textOf(turma.name)}`);
  }
}

const classmates: LiveHandler = async context => {
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  let search: ClassmateSearch;
  try {
    search = await withClient(found, client => findClassmates(client, context.values.name as string));
  } catch (error) {
    if (!isLiveError(error)) throw error;
    errorLine(context, `classmate lookup failed: ${message(error)}`);
    return EXIT_FAILURE;
  }
  if (context.values.json) printJson(context, searchToDict(search));
  else printClassmates(context, search);
  // An unread roster may hold the classmate, so a partial search is a failure.
  return searchComplete(search) ? 0 : EXIT_FAILURE;
};

// ------------------------------------------------------------ registration

const COMPONENT_VIEW_CHOICES = ["current", "enrolled", "pending", "completed", "all"];
const REQUIRED_CLASS = value("--class", { dest: "klass", required: true, help: "class code" });

function documentOptions(defaultOut: string): OptionSpec[] {
  return [
    value("--out", { default: defaultOut, help: `output file (default: ${defaultOut})` }),
    flag("--force", "overwrite an existing output file"),
  ];
}

export const LIVE_COMMANDS: LiveCommand[] = [
  {
    spec: {
      name: "curriculum", help: "live CRA, curriculum progress, enrolled and pending components",
      options: [
        value("--status", { choices: COMPONENT_VIEW_CHOICES, default: "current", help: "components to return (default: enrolled + required pending)" }),
        flag("--required-only", "hide optional components"),
        value("--period", { type: "int", help: "filter by curriculum period" }),
        flag("--requirements", "include prerequisite and corequisite expressions"),
        flag("--no-cra", "skip the academic-transcript request"), JSON_FLAG,
      ],
    },
    capability: Capability.CURRICULUM_JSON, run: curriculum,
  },
  { spec: { name: "cra", help: "show the official CRA from the transcript", options: [JSON_FLAG] }, capability: Capability.DOCUMENTS, run: cra },
  {
    spec: { name: "extensao", help: "extension participations and which declarations/certificates are available (networked)", options: [JSON_FLAG] },
    capability: Capability.EXTENSAO, run: extensao,
  },
  {
    spec: {
      name: "selecao-extensao", help: "extension opportunities: search, and register interest in a selection (networked)",
      options: [
        value("--search", { metavar: "TEXT", help: "keep titles containing every word" }),
        value("--year", { type: "int", help: "action year (default: the current year)" }),
        value("--apply", { metavar: "OPPORTUNITY_ID", help: "open this opportunity's selection form" }),
        value("--qualifications", { metavar: "TEXT", help: "Qualificações text sent to the coordinator" }),
        value("--lattes", { metavar: "URL", help: "Currículo Lattes link (optional)" }),
        flag("--confirm", "press 'Registrar-se como Interessado' (submits the registration)"), JSON_FLAG,
      ],
    },
    capability: Capability.EXTENSION_SELECTION, run: selecaoExtensao,
  },
  {
    spec: {
      name: "sipac", help: "query SIPAC's public administrative-process portal", options: [],
      subcommands: [
        { name: "process", help: "look up one public process by its full number", options: [JSON_FLAG], positionals: [{ name: "number", help: "e.g. 23074.056437/2026-26" }] },
        {
          name: "search", help: "search public processes by interested-party name or identifier",
          options: [
            value("--name", { help: "interested-party name" }),
            value("--identifier", { help: "interested-party registration, CPF, or CNPJ (digits only)" }),
            value("--page", { type: "int", default: 1 }), JSON_FLAG,
          ],
          exclusive: [{ options: ["--name", "--identifier"], required: true }],
        },
      ],
    },
    capability: Capability.SIPAC, publicWithoutSettings: true, run: async () => EXIT_FAILURE,
  },
  {
    spec: {
      name: "matricula", help: "matrícula on-line: list open sections, select, confirm (networked)",
      options: [
        value("--select", { nargs: "+", metavar: "TURMA_ID", help: "add these sections to the enrollment request" }),
        flag("--confirm", "press CONFIRMAR MATRÍCULAS after selecting (submits the request)"), JSON_FLAG,
      ],
    },
    capability: Capability.MATRICULA, run: matricula,
  },
  {
    spec: { name: "historico", help: "download the academic transcript PDF (networked)", options: documentOptions("historico.pdf") },
    capability: Capability.DOCUMENTS, run: academicDocument(HISTORICO),
  },
  {
    spec: { name: "declaracao-vinculo", help: "download the enrollment declaration PDF (networked)", options: documentOptions("declaracao-vinculo.pdf") },
    capability: Capability.DOCUMENTS, run: academicDocument(DECLARACAO_VINCULO),
  },
  {
    spec: { name: "atestado-matricula", help: "download the printable enrollment certificate HTML (networked)", options: documentOptions("atestado-matricula.html") },
    capability: Capability.DOCUMENTS, run: academicDocument(ATESTADO_MATRICULA),
  },
  {
    spec: { name: "attendance", help: "per-date attendance map for a class (networked)", options: [REQUIRED_CLASS, JSON_FLAG] },
    capability: Capability.ATTENDANCE, run: attendance,
  },
  {
    spec: { name: "plan", help: "Plano de Curso: cronograma + evaluation dates (networked)", options: [REQUIRED_CLASS, JSON_FLAG] },
    capability: Capability.PLAN, run: plan,
  },
  {
    spec: { name: "classmates", help: "which of your classes a classmate takes, by name (networked)", options: [JSON_FLAG], positionals: [{ name: "name", help: "the classmate's name or the start of its words; case and accents are ignored" }] },
    capability: Capability.CLASSMATES, run: classmates,
  },
];

const SUBCOMMAND_HANDLERS: Record<string, LiveHandler> = { "sipac process": sipacProcess, "sipac search": sipacSearch };

/** `_settings(args, institution)`: Settings() with the --user and --db overrides. */
function settingsFor(global: ParsedValues, io: LiveIo): Settings {
  return cliSettings(configContext(processConfig(io.err)), global);
}

function activeInstitution(): string {
  const env = process.env;
  const platform = process.platform;
  return defaultInstitution({ env, platform, keyring: selectKeyring({ env, platform }), institutions: institutionCapabilities });
}

/**
 * Run a parsed live command the way `sigaa.cli.main` does: Settings unless the
 * command is public, the capability check, then the handler; an unsupported
 * feature prints the reference's message (JSON with --json) and exits 1.
 * Returns null when a command with sub-commands got none (main prints help).
 */
export async function runLiveCommand(command: LiveCommand, parsed: ParsedArgs, io: LiveIo): Promise<number | null> {
  let run = command.run;
  if (command.spec.subcommands) {
    if (parsed.subcommand) {
      run = command.subcommandHandlers?.[parsed.subcommand] ?? SUBCOMMAND_HANDLERS[`${command.spec.name} ${parsed.subcommand}`];
    } else if (!command.runsWithoutSubcommand) {
      return null;
    }
  }
  const settings = command.publicWithoutSettings ? null : settingsFor(parsed.global, io);
  const context: LiveContext = { ...io, values: parsed.values, settings };
  try {
    if (command.capability !== null) requireCapability(settings ? settings.institution : activeInstitution(), command.capability);
    return await run(context);
  } catch (error) {
    if (!(error instanceof UnsupportedFeatureError)) throw error;
    if (parsed.values.json) line(io, pyJsonDumps({ error: error.message, status: "unsupported" }));
    else errorLine(io, error.message);
    return EXIT_FAILURE;
  }
}

/** `materials --download/--download-all`, which the reference serves from the materials command. */
export async function runMaterialsDownload(parsed: ParsedArgs, io: LiveIo): Promise<number> {
  return downloadMaterials({ ...io, values: parsed.values, settings: settingsFor(parsed.global, io) });
}
