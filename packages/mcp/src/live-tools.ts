import { createHash, randomBytes } from "node:crypto";
import { SYNC_TOOL_NAME, syncToolSpec } from "./sync-tool.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Capability, requireCapability } from "../../core/src/domain/capabilities.js";
import { UnrecognizedPageError } from "../../core/src/domain/errors.js";
import type { Turma } from "../../core/src/domain/models.js";
import { PyFloat, pyJsonDumps } from "../../core/src/domain/py-json.js";
import { FileExistsError, pyRepr, ValueError } from "../../core/src/domain/python.js";
import { curriculumToDict } from "../../core/src/features/curriculum.js";
import type { ComponentView } from "../../core/src/features/curriculum.js";
import {
  filterOpportunities,
  OPPORTUNITY_SEARCH_TIMEOUT_SECONDS,
  opportunitiesToDict,
  participationsToDict,
  selectionToDict,
} from "../../core/src/features/extensao.js";
import { HOSTED_MODE } from "../../credentials/src/settings.js";
import type { Settings } from "../../credentials/src/settings.js";
import type { SigaaClient } from "../../sigaa-client/src/client.js";
import {
  ATESTADO_MATRICULA,
  AcademicDocumentError,
  DECLARACAO_VINCULO,
  documentSpec,
  HISTORICO,
  sanitizeDownloadFilename,
  writeAcademicDocument,
  writePrivateFile,
} from "../../sigaa-client/src/documents.js";
import { getInstitution } from "../../sigaa-client/src/institutions/registry.js";
import { isLiveError } from "../../sigaa-client/src/live-errors.js";
import { CraUnavailableError } from "../../sigaa-client/src/parsers/transcript.js";
import { findClassmates, searchToDict } from "../../sigaa-client/src/services/classmates.js";
import { publicProcessSearchToDict, publicProcessToDict, SipacProcessNotFound } from "../../sigaa-client/src/sipac.js";
import type { ClosableRepository, McpContext } from "./context.js";
import { messageToolSpecs } from "./messages-tools.js";
import { storeToolSpecs } from "./store-tools.js";
import { TS_ONLY_TOOL_ORDER } from "./ts-only-tools.js";
import {
  advertisePythonSchemas,
  dictResult,
  listResult,
  registerToolSpec,
  stringResult,
  ToolError,
} from "./tool-registry.js";
import type { ToolArgs, ToolParam, ToolResult, ToolSpec } from "./tool-registry.js";

// The networked and disk-writing tools of sigaa/mcp_server.py, the
// sigaa-document:// resources their downloads mint, and the server's full tool
// list in the reference's order.

/**
 * Every tool, in the order the reference registers (and lists) them.
 * sigaa_sync is last and registered by the sync port.
 */
export const TOOL_ORDER: readonly string[] = [
  "sigaa_list_classes", "sigaa_list_professors", "sigaa_list_news", "sigaa_get_news_body",
  "sigaa_list_materials", "sigaa_download_material", "sigaa_get_schedule", "sigaa_list_grades",
  "sigaa_get_cra", "sigaa_get_curriculum", "sigaa_list_extension_participations",
  "sigaa_search_extension_opportunities", "sigaa_apply_extension_selection",
  "sipac_get_public_process", "sipac_search_public_processes", "sigaa_get_turma_grades",
  "sigaa_get_attendance", "sigaa_get_course_plan", "sigaa_find_classmate", "sigaa_list_deadlines",
  "sigaa_get_tarefa_body", "sigaa_download_tarefa_anexo", "sigaa_export_ics", "sigaa_whats_new",
  "sigaa_download_historico", "sigaa_download_declaracao_vinculo", "sigaa_download_atestado_matricula",
  "sigaa_matricula_open_turmas", "sigaa_sync",
];

// Tools hidden in hosted mode. All five write files to the server's disk, and a shared
// deployment has no per-tenant download directory yet, so none of them belong there.
// Nothing is hidden in local mode: a self-hosted install keeps the full surface.
export const HOSTED_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "sigaa_download_material",
  "sigaa_download_tarefa_anexo",
  "sigaa_download_historico",
  "sigaa_download_declaracao_vinculo",
  "sigaa_download_atestado_matricula",
]);

/** Tool names to withhold in the given mode. Pure; the deny list lives here. */
export function hiddenToolsForMode(mode: string): ReadonlySet<string> {
  return mode === HOSTED_MODE ? HOSTED_HIDDEN_TOOLS : new Set();
}

// Deadline kinds whose event page carries a task detail form.
const TASK_KINDS: ReadonlySet<string> = new Set(["tarefa", "atividade"]);
const RESOURCE_TOKEN_BYTES = 24;
const RESOURCE_TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const PDF_MEDIA_TYPE = "application/pdf";
const HTML_MEDIA_TYPE = "text/html";
const OCTET_STREAM = "application/octet-stream";
// FastMCP answers a failed resource read with JSON-RPC error code 0.
const RESOURCE_ERROR_CODE = 0;

export const text = (name: string): ToolParam => ({ name, type: "string" });
const optionalText = (name: string): ToolParam => ({ name, type: "string", nullable: true, default: null });
const optionalInteger = (name: string): ToolParam => ({ name, type: "integer", nullable: true, default: null });
const flag = (name: string, value = false): ToolParam => ({ name, type: "boolean", default: value });

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `Path(path).resolve()`: symlinks of the existing part resolved, the rest appended. */
function resolvePath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(resolvePath(parent), basename(absolute));
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `PurePosixPath(name).name`. */
function pathName(name: string): string {
  const parts = name.split("/").filter(part => part && part !== ".");
  return parts.length ? parts[parts.length - 1] : "";
}

/**
 * Reject anything that is not already one safe path component.
 *
 * Called before the download runs, so an unsafe name fails fast instead of being
 * masked by a lookup or network error.
 */
function validateRequestedFilename(requested: string): void {
  if (!requested || pathName(requested) !== requested || sanitizeDownloadFilename(requested) !== requested) {
    throw new ToolError("filename must be one safe file name, not a path");
  }
}

interface Credentials {
  settings: Settings;
  username: string;
  password: string;
}

function credentials(context: McpContext): Credentials | null {
  const settings = context.settings();
  const password = settings.resolvePassword();
  if (!settings.username || !password) return null;
  return { settings, username: settings.username, password };
}

export function requireCredentials(context: McpContext): Credentials {
  const found = credentials(context);
  if (found === null) throw new ToolError("no credentials available");
  return found;
}

export async function withClient<T>(
  context: McpContext,
  found: Credentials,
  use: (client: SigaaClient) => Promise<T>,
  timeout?: number,
): Promise<T> {
  const client = context.createClient(found.username, found.password, { institution: found.settings.institution, timeout });
  try {
    return await use(client);
  } finally {
    client.close();
  }
}

/** Run a live read; a failure the reference catches becomes ToolError(`<prefix>: <message>`). */
export async function guarded<T>(prefix: string, run: () => Promise<T>, catches: (error: unknown) => boolean = isLiveError): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ToolError || !catches(error)) throw error;
    throw new ToolError(`${prefix}: ${message(error)}`);
  }
}

const liveOrDocumentError = (error: unknown) => error instanceof AcademicDocumentError || isLiveError(error);

/**
 * Write downloaded bytes into the private download dir under a contained, safe name.
 *
 * `requested` is caller-supplied and must already be one safe component. `serverName`
 * comes from SIGAA's Content-Disposition, so it is sanitized rather than trusted.
 */
function writeDownloadedFile(context: McpContext, content: Buffer, requested: string | null, serverName: string): string {
  let name: string;
  if (requested !== null) {
    validateRequestedFilename(requested);
    name = requested;
  } else {
    name = sanitizeDownloadFilename(serverName);
  }
  const downloadDir = resolvePath(context.downloadDir());
  const target = join(downloadDir, name);
  if (existsSync(target) || isSymlink(target)) throw new ToolError(`download already exists: ${name}`);
  mkdirSync(downloadDir, { recursive: true });
  try {
    return writePrivateFile(target, content);
  } catch (error) {
    if (error instanceof FileExistsError) throw new ToolError(`download already exists: ${name}`);
    throw error;
  }
}

interface DocumentResource {
  path: string;
  downloadDir: string;
  mediaType: string;
  size: number;
  sha256: string;
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The session's sigaa-document:// table: tokens minted by downloads, read back as resources. */
export class DocumentResources {
  private readonly resources = new Map<string, DocumentResource>();

  register(path: string, downloadDir: string, filename: string, mediaType: string, content: Buffer): string {
    let kind: string;
    if (mediaType === PDF_MEDIA_TYPE) kind = "pdf";
    else if (mediaType === HTML_MEDIA_TYPE) kind = "html";
    else throw new ToolError(`unsupported academic document media type: ${mediaType}`);

    if (isSymlink(path)) throw new ToolError("document resource cannot point to a symbolic link");
    let resolvedDir: string;
    let resolvedPath: string;
    try {
      resolvedDir = realpathSync(downloadDir);
      resolvedPath = realpathSync(path);
    } catch {
      throw new ToolError("downloaded document is no longer available");
    }
    if (dirname(resolvedPath) !== resolvedDir || basename(resolvedPath) !== filename) {
      throw new ToolError("document resource escaped its private download directory");
    }
    let token = randomBytes(RESOURCE_TOKEN_BYTES).toString("base64url");
    while (this.resources.has(token)) token = randomBytes(RESOURCE_TOKEN_BYTES).toString("base64url");
    this.resources.set(token, {
      path: resolvedPath, downloadDir: resolvedDir, mediaType, size: content.length, sha256: sha256(content),
    });
    return `sigaa-document://${kind}/${token}`;
  }

  read(token: string, expectedMediaType: string): Buffer {
    if (!RESOURCE_TOKEN_RE.test(token)) throw new ValueError("invalid document resource identifier");
    const resource = this.resources.get(token);
    if (resource === undefined || resource.mediaType !== expectedMediaType) {
      throw new ValueError("document resource was not found or has expired");
    }
    if (isSymlink(resource.path)) throw new ValueError("document resource is no longer a regular file");
    let resolved: string;
    try {
      resolved = realpathSync(resource.path);
    } catch {
      throw new ValueError("document resource is no longer available");
    }
    if (dirname(resolved) !== resource.downloadDir || !lstatSync(resolved).isFile()) {
      throw new ValueError("document resource escaped its private download directory");
    }
    const content = readFileSync(resolved);
    if (content.length !== resource.size || sha256(content) !== resource.sha256) {
      throw new ValueError("document resource changed after it was downloaded");
    }
    return content;
  }
}

/** Resolve a class code to [authenticated client, live Turma] or an error message. */
async function liveTurma(context: McpContext, classCode: string): Promise<{ client: SigaaClient; turma: Turma } | { error: string }> {
  const found = credentials(context);
  if (found === null) return { error: "no credentials available" };
  let idTurma: string;
  const repo = context.openRepository();
  try {
    const stored = repo.getTurma(classCode);
    idTurma = stored ? stored.id_turma : classCode;
  } finally {
    repo.close();
  }
  const client = context.createClient(found.username, found.password, { institution: found.settings.institution });
  let turma;
  try {
    turma = (await client.listTurmas()).find(candidate => candidate.id_turma === idTurma || candidate.code === classCode);
  } catch (error) {
    client.close();
    if (!isLiveError(error)) throw error;
    return { error: `class lookup failed: ${message(error)}` };
  }
  if (turma === undefined) {
    client.close();
    return { error: `class ${pyRepr(classCode)} not found` };
  }
  return { client, turma };
}

/** The curriculum contract with the values the reference holds as floats marked. */
function curriculumWithFloats(data: Record<string, unknown>): Record<string, unknown> {
  const cra = data.cra as { value: number | null; source: string };
  return {
    ...data,
    cra: { ...cra, value: cra.value === null ? null : new PyFloat(cra.value) },
    progress: (data.progress as Record<string, unknown>[]).map(item => ({
      ...item, completed_percent: new PyFloat(item.completed_percent as number),
    })),
  };
}

export { curriculumWithFloats };

function liveTool(
  context: McpContext,
  name: string,
  description: string,
  capability: Capability | null,
  params: ToolParam[],
  output: ToolSpec["output"],
  run: (args: ToolArgs) => Promise<ToolResult>,
): ToolSpec {
  return {
    name, description, params, output,
    run: async args => {
      if (capability !== null) requireCapability(context.institution(), capability);
      return run(args);
    },
  };
}

function openRepository(context: McpContext): ClosableRepository {
  return context.openRepository();
}

export function liveToolSpecs(context: McpContext, documents: DocumentResources): Map<string, ToolSpec> {
  const academicDocument = async (kind: string, filename: string): Promise<ToolResult> => {
    if (!filename || pathName(filename) !== filename || sanitizeDownloadFilename(filename) !== filename) {
      throw new ToolError("filename must be one safe file name, not a path");
    }
    const downloadDir = resolvePath(context.downloadDir());
    const target = join(downloadDir, filename);
    if (existsSync(target) || isSymlink(target)) throw new ToolError(`download already exists: ${filename}`);
    const found = requireCredentials(context);
    const document = await guarded("download failed",
      () => withClient(context, found, client => client.downloadAcademicDocument(kind)), liveOrDocumentError);
    mkdirSync(downloadDir, { recursive: true });
    let written: string;
    try {
      written = writeAcademicDocument(document, target);
    } catch (error) {
      if (error instanceof FileExistsError) throw new ToolError(`download already exists: ${filename}`);
      throw error;
    }
    const size = document.content.length;
    const resourceMediaType = document.media_type === HTML_MEDIA_TYPE ? OCTET_STREAM : document.media_type;
    const resourceUri = documents.register(written, downloadDir, filename, document.media_type, document.content);
    const metadata = {
      kind: document.kind,
      filename,
      mime_type: document.media_type,
      size,
      resource_uri: resourceUri,
      resource_mime_type: resourceMediaType,
    };
    const title = getInstitution(found.settings.institution).profile.menuLabels[documentSpec(document.kind).menu_label] as string;
    return {
      content: [
        { type: "text", text: `Downloaded ${filename} (${size} bytes). Open the attached MCP resource to view or save it.` },
        {
          type: "resource_link",
          name: filename,
          title,
          uri: resourceUri,
          description: "Academic document downloaded from SIGAA",
          mimeType: resourceMediaType,
          size,
        },
      ],
      structuredContent: metadata,
      isError: false,
    };
  };

  const tools: ToolSpec[] = [
    liveTool(context, "sigaa_download_material",
      "Download an uploaded class material (file) by its id. Networked. Returns the path written.",
      Capability.MATERIALS, [text("material_id"), optionalText("filename")], "string", async args => {
        const materialId = args.material_id as string;
        const filename = args.filename as string | null;
        if (filename !== null) validateRequestedFilename(filename);
        const repo = openRepository(context);
        let material;
        try {
          material = repo.getMaterials().find(candidate => candidate.id === materialId);
        } finally {
          repo.close();
        }
        if (material === undefined) return stringResult(`material id ${materialId} not found in store; run sigaa_sync first`);
        if (material.kind !== "file") return stringResult(`material ${materialId} is an external link: ${material.url}`);
        const found = credentials(context);
        if (found === null) return stringResult("no credentials available");
        let downloaded: [Buffer, string] | null;
        try {
          downloaded = await withClient(context, found, async client => {
            const turma = (await client.listTurmas()).find(candidate => candidate.id_turma === material.id_turma);
            if (turma === undefined) return null;
            return client.downloadMaterial(turma, materialId);
          });
        } catch (error) {
          if (!isLiveError(error)) throw error;
          return stringResult(`download failed: ${message(error)}`);
        }
        if (downloaded === null) return stringResult("could not locate the class for this material");
        const [content, serverName] = downloaded;
        const written = writeDownloadedFile(context, content, filename, serverName);
        return stringResult(`wrote ${written} (${content.length} bytes)`);
      }),

    liveTool(context, "sigaa_get_cra", "Get the official CRA recorded in the academic transcript. Networked.",
      Capability.DOCUMENTS, [], "none", async () => {
        const found = requireCredentials(context);
        let cra: string;
        try {
          cra = await withClient(context, found, client => client.getCra());
        } catch (error) {
          if (error instanceof CraUnavailableError) return dictResult({ value: null, source: "unavailable" });
          if (!liveOrDocumentError(error)) throw error;
          throw new ToolError(`CRA lookup failed: ${message(error)}`);
        }
        return dictResult({ value: new PyFloat(Number(cra)), source: "academic_transcript" });
      }),

    liveTool(context, "sigaa_get_curriculum",
      "Get live curriculum progress and components.\n\n    The default component view returns currently enrolled components plus\n    required pending ones. Use status=\"pending\" to inspect optional choices;\n    they are alternatives toward workload requirements, not all individually\n    required. CRA comes from the official transcript. This tool is networked.\n    ",
      Capability.CURRICULUM_JSON,
      [
        { name: "status", type: "string", enum: ["current", "enrolled", "pending", "completed", "all"], default: "current" },
        flag("required_only"), optionalInteger("period"), flag("include_requirements"), flag("include_cra", true),
      ],
      "none", async args => {
        const found = requireCredentials(context);
        return dictResult(await guarded("curriculum lookup failed", async () => {
          const curriculum = await withClient(context, found, client =>
            client.getCurriculumStatus({ includeCra: Boolean(args.include_cra) }));
          return curriculumWithFloats(curriculumToDict(curriculum, {
            status: args.status as ComponentView,
            requiredOnly: Boolean(args.required_only),
            period: args.period as number | null,
            includeRequirements: Boolean(args.include_requirements),
          }));
        }, liveOrDocumentError));
      }),

    liveTool(context, "sigaa_list_extension_participations",
      "List the student's extension (extensão) participations. Networked, read-only.\n\n    Covers the three lists on SIGAA's 'Certificados e Declarações' page: team\n    member (equipe organizadora), audience (público alvo) and extension\n    student (discente de extensão). For each participation,\n    ``declaration_available`` and ``certificate_available`` say whether SIGAA\n    currently offers that document. A certificate is only released once the\n    participation has ended (for an extension student, after the Relatório\n    Final is sent); a declaration can be issued while the participation is\n    active. This tool never issues or downloads a document.\n    ",
      Capability.EXTENSAO, [], "none", async () => {
        const found = requireCredentials(context);
        const participations = await guarded("extension lookup failed",
          () => withClient(context, found, client => client.listExtensionParticipations()));
        return dictResult(participationsToDict(participations) as unknown as Record<string, unknown>);
      }),

    liveTool(context, "sigaa_search_extension_opportunities",
      "Search the extension actions open for student selection. Networked, read-only, slow.\n\n    This is SIGAA's 'Vagas de Bolsas Disponíveis' search with the EXTENSÃO\n    type. ``query`` filters by title (every word must appear; case and accents\n    are ignored) and is required because SIGAA lists every action of the year.\n    ``year`` defaults to the current year. Each result carries the\n    ``opportunity_id`` that ``sigaa_apply_extension_selection`` takes and\n    ``can_apply``, which is false when SIGAA offers no selection link.\n    The search can take over a minute.\n    ",
      null, [text("query"), optionalInteger("year")], "none", async args => {
        const query = args.query as string;
        if (!query.trim()) throw new ToolError("query is required: SIGAA lists every extension action of the year");
        const listed = await guarded("extension opportunity search failed",
          () => withExtensionSelectionClient(context, client => client.listExtensionOpportunities(args.year as number | null)));
        return dictResult(opportunitiesToDict(filterOpportunities(listed, query), { listed: listed.length, query }) as unknown as Record<string, unknown>);
      }),

    liveTool(context, "sigaa_apply_extension_selection",
      "Register the student as interested in an extension action's selection.\n\n    WRITES TO SIGAA when ``confirm`` is true: it presses 'Registrar-se como\n    Interessado', the student becomes a candidate and the coordinator reads\n    ``qualifications``. Only confirm when the student asked for this exact\n    action and wrote or approved the qualifications text; never invent it.\n\n    With ``confirm`` false (the default) nothing is submitted: the tool opens\n    the confirmation form and returns the action it belongs to (``status``\n    ``preview``), so the title and coordinator can be checked first.\n\n    ``opportunity_id`` comes from ``sigaa_search_extension_opportunities`` and\n    ``year`` must match the year searched there. ``status`` is ``registered``\n    only when SIGAA reports success, ``rejected`` with SIGAA's messages when it\n    refuses, and ``unconfirmed`` when SIGAA answered without either: then the\n    registration must be checked in SIGAA, not assumed.\n    ",
      null,
      [text("opportunity_id"), { name: "qualifications", type: "string", default: "" }, optionalText("lattes_url"), optionalInteger("year"), flag("confirm")],
      "none", async args => {
        const qualifications = args.qualifications as string;
        if (args.confirm && !qualifications.trim()) throw new ToolError("qualifications text is required to confirm");
        const result = await guarded("extension selection failed", () => withExtensionSelectionClient(context, async client => {
          const selectionHtml = await client.openExtensionSelection(args.opportunity_id as string, args.year as number | null);
          const form = client.describeExtensionSelection(selectionHtml);
          const registration = args.confirm
            ? await client.registerExtensionInterest(selectionHtml, qualifications, args.lattes_url as string | null)
            : null;
          return selectionToDict(form, registration);
        }));
        return dictResult(result as unknown as Record<string, unknown>);
      }),

    liveTool(context, "sipac_get_public_process",
      "Get one administrative process from SIPAC/UFPB's public portal.\n\n    Pass the complete process number, for example 23074.056437/2026-26. This\n    read-only lookup is public and does not use or require SIGAA/SIPAC login\n    credentials. It returns general metadata, interested parties, documents,\n    movements, status changes, and attached files when the portal exposes them.\n    ",
      Capability.SIPAC, [text("number")], "none", async args => {
        const data = await guarded("SIPAC process lookup failed",
          async () => publicProcessToDict(await context.createSipacClient().getPublicProcess(args.number as string)),
          error => error instanceof SipacProcessNotFound || isLiveError(error));
        return dictResult(data as unknown as Record<string, unknown>);
      }),

    liveTool(context, "sipac_search_public_processes",
      "Search public SIPAC/UFPB processes by one interested party.\n\n    Provide exactly one criterion: ``name`` or a digits-only ``identifier``\n    (registration, CPF, or CNPJ). Results are read-only, unauthenticated, and\n    returned one portal page at a time. Use personal identifiers only for a\n    legitimate purpose and do not expose them unnecessarily.\n    ",
      Capability.SIPAC, [optionalText("name"), optionalText("identifier"), { name: "page", type: "integer", default: 1 }], "none",
      async args => {
        const data = await guarded("SIPAC process search failed", async () => publicProcessSearchToDict(
          await context.createSipacClient().searchPublicProcesses({
            name: args.name as string | null, identifier: args.identifier as string | null, page: args.page as number,
          })));
        return dictResult(data as unknown as Record<string, unknown>);
      }),

    liveTool(context, "sigaa_get_attendance", "Per-date attendance map (Frequência) for a class. Networked (live fetch).",
      Capability.ATTENDANCE, [text("class_code")], "none", async args => {
        const live = await liveTurma(context, args.class_code as string);
        if ("error" in live) return dictResult({ error: live.error });
        let attendance;
        try {
          attendance = await live.client.getAttendance(live.turma);
        } catch (error) {
          if (!isLiveError(error)) throw error;
          return dictResult({ error: `attendance lookup failed: ${message(error)}` });
        } finally {
          live.client.close();
        }
        if (attendance === null) return dictResult({ error: "attendance map not available for this class" });
        return dictResult({
          class_id: attendance.id_turma,
          records: attendance.records.map(record => ({ date: record.date, status: record.status, justified: record.justified })),
          total_absences: attendance.total_absences,
          justified_absences: attendance.justified_absences,
          max_absences: attendance.max_absences,
        });
      }),

    liveTool(context, "sigaa_get_course_plan",
      "Plano de Curso for a class: lecture schedule + scheduled evaluation dates.\n    Networked (live fetch).",
      Capability.PLAN, [text("class_code")], "none", async args => {
        const live = await liveTurma(context, args.class_code as string);
        if ("error" in live) return dictResult({ error: live.error });
        let plan;
        try {
          plan = await live.client.getCoursePlan(live.turma);
        } catch (error) {
          if (!isLiveError(error)) throw error;
          return dictResult({ error: `course plan lookup failed: ${message(error)}` });
        } finally {
          live.client.close();
        }
        if (plan === null) return dictResult({ error: "course plan not available for this class" });
        return dictResult({
          class_id: plan.id_turma,
          schedule: plan.schedule.map(entry => ({ start: entry.start, end: entry.end, description: entry.description })),
          evaluations: plan.evaluations.map(entry => ({ date: entry.date, description: entry.description })),
        });
      }),

    liveTool(context, "sigaa_find_classmate",
      "Find classmates by name and the classes the student shares with them. Networked.\n\n    Reads the student roster (Participantes) of every current class live and\n    returns only the matching full names. Every word of ``name`` must start a\n    word of the full name, ignoring case and accents, so a first name is\n    enough. Rosters and e-mails are never stored or returned. When\n    ``complete`` is false some rosters could not be read (see ``errors``), and\n    a missing match proves nothing.\n    ",
      Capability.CLASSMATES, [text("name")], "none", async args => {
        const found = requireCredentials(context);
        const search = await guarded("classmate lookup failed",
          () => withClient(context, found, client => findClassmates(client, args.name as string)));
        return dictResult(searchToDict(search) as unknown as Record<string, unknown>);
      }),

    liveTool(context, "sigaa_get_tarefa_body",
      "Get a task/assignment's full details (Descrição, Período, ...) by its deadline id.\n    Served from cache; fetched live if missing. Run sigaa_sync first to learn ids.",
      Capability.TASKS, [text("deadline_id")], "none", async args => {
        const deadlineId = args.deadline_id as string;
        const repo = openRepository(context);
        try {
          const item = repo.getDeadlines().find(candidate => candidate.id === deadlineId);
          if (item === undefined) return dictResult({ error: `deadline id ${deadlineId} not found in store; run sigaa_sync first` });
          if (item.body) return dictResult({ id: item.id, title: item.title, fields: JSON.parse(item.body) });
          const found = credentials(context);
          if (found === null) return dictResult({ error: "body not cached and no credentials available to fetch it" });
          let fields: Record<string, string> | null;
          try {
            fields = await withClient(context, found, client => client.getTarefaBody(deadlineId));
          } catch (error) {
            if (error instanceof UnrecognizedPageError) {
              // An avaliação or enquete page has no detail form; that is expected.
              if (item.kind === null || !TASK_KINDS.has(item.kind)) return dictResult({ error: "no detail form on this event (it may not be a tarefa)" });
              return dictResult({ error: `task page not recognized: ${message(error)}` });
            }
            if (!isLiveError(error)) throw error;
            return dictResult({ error: `task lookup failed: ${message(error)}` });
          }
          repo.updateDeadlineBody(deadlineId, pyJsonDumps(fields, { ensureAscii: false }));
          return dictResult({ id: item.id, title: item.title, fields });
        } finally {
          repo.close();
        }
      }),

    liveTool(context, "sigaa_download_tarefa_anexo",
      "Download a task's teacher attachment (Arquivo do Professor) by its deadline id.\n    Networked. Returns the path written, or a message if the task has no attachment.",
      Capability.TASKS, [text("deadline_id"), optionalText("filename")], "string", async args => {
        const deadlineId = args.deadline_id as string;
        const filename = args.filename as string | null;
        if (filename !== null) validateRequestedFilename(filename);
        const repo = openRepository(context);
        let item;
        try {
          item = repo.getDeadlines().find(candidate => candidate.id === deadlineId);
        } finally {
          repo.close();
        }
        if (item === undefined) return stringResult(`deadline id ${deadlineId} not found in store; run sigaa_sync first`);
        const found = credentials(context);
        if (found === null) return stringResult("no credentials available");
        let result: [Buffer, string] | null;
        try {
          result = await withClient(context, found, client => client.downloadTarefaAttachment(deadlineId));
        } catch (error) {
          if (!isLiveError(error)) throw error;
          return stringResult(`download failed: ${message(error)}`);
        }
        if (result === null) return stringResult("no teacher attachment on this task (or it is not a tarefa)");
        const [content, serverName] = result;
        const written = writeDownloadedFile(context, content, filename, serverName);
        return stringResult(`wrote ${written} (${content.length} bytes)`);
      }),

    liveTool(context, "sigaa_download_historico", "Download the transcript into the private MCP download directory.",
      Capability.DOCUMENTS, [{ name: "filename", type: "string", default: "historico.pdf" }], "none",
      args => academicDocument(HISTORICO, args.filename as string)),

    liveTool(context, "sigaa_download_declaracao_vinculo", "Download the declaration into the private MCP download directory.",
      Capability.DOCUMENTS, [{ name: "filename", type: "string", default: "declaracao-vinculo.pdf" }], "none",
      args => academicDocument(DECLARACAO_VINCULO, args.filename as string)),

    liveTool(context, "sigaa_download_atestado_matricula", "Download the printable HTML into the private MCP download directory.",
      Capability.DOCUMENTS, [{ name: "filename", type: "string", default: "atestado-matricula.html" }], "none",
      args => academicDocument(ATESTADO_MATRICULA, args.filename as string)),

    liveTool(context, "sigaa_matricula_open_turmas",
      "Open sections offered for enrollment (matrícula on-line). Networked, read-only.\n\n    Selection/confirmation is intentionally CLI-only ('sigaa matricula --select --confirm')\n    so an agent cannot submit an enrollment request on its own.\n    ",
      Capability.MATRICULA, [], "list", async () => {
        const found = credentials(context);
        if (found === null) return listResult([{ error: "no credentials available" }]);
        try {
          return listResult(await withClient(context, found, client => client.listOpenTurmas()));
        } catch (error) {
          if (!isLiveError(error)) throw error;
          return listResult([{ error: `matrícula lookup failed: ${message(error)}` }]);
        }
      }),
  ];
  return new Map(tools.map(spec => [spec.name, spec]));
}

async function withExtensionSelectionClient<T>(context: McpContext, use: (client: SigaaClient) => Promise<T>): Promise<T> {
  requireCapability(context.institution(), Capability.EXTENSION_SELECTION);
  const found = requireCredentials(context);
  return withClient(context, found, use, OPPORTUNITY_SEARCH_TIMEOUT_SECONDS);
}

class ResourceReadError extends Error {
  readonly code = RESOURCE_ERROR_CODE;
}

function registerDocumentResources(server: McpServer, documents: DocumentResources): void {
  const templates: [name: string, kind: string, description: string, listedMediaType: string, storedMediaType: string][] = [
    ["SIGAA academic document (PDF)", "pdf",
      "A PDF downloaded by a SIGAA academic-document tool in this server session.", PDF_MEDIA_TYPE, PDF_MEDIA_TYPE],
    ["SIGAA enrollment certificate (HTML)", "html",
      "Download-only HTML from the SIGAA enrollment-certificate tool in this server session.", OCTET_STREAM, HTML_MEDIA_TYPE],
  ];
  for (const [name, kind, description, listedMediaType, storedMediaType] of templates) {
    server.registerResource(
      name,
      new ResourceTemplate(`sigaa-document://${kind}/{token}`, { list: undefined }),
      { description, mimeType: listedMediaType },
      async (uri, variables) => {
        const token = String(variables.token);
        let content: Buffer;
        try {
          content = documents.read(token, storedMediaType);
        } catch (error) {
          throw new ResourceReadError(`Error reading resource ${uri.href}: ${message(error)}`);
        }
        return { contents: [{ uri: uri.href, mimeType: listedMediaType, blob: content.toString("base64") }] };
      },
    );
  }
}

/**
 * Register every ported tool in the reference's order, minus what the mode withholds.
 *
 * The sigaa-document:// resource handlers stay registered in every mode. When their
 * minting tools are gone the token table stays empty and every read fails closed.
 */
export function registerSigaaTools(server: McpServer, context: McpContext, mode: string): ToolSpec[] {
  const documents = new DocumentResources();
  const specs = new Map([...storeToolSpecs(context), ...liveToolSpecs(context, documents)]);
  specs.set(SYNC_TOOL_NAME, syncToolSpec(context));
  for (const [name, spec] of messageToolSpecs(context)) specs.set(name, spec);
  const hidden = hiddenToolsForMode(mode);
  const registered: ToolSpec[] = [];
  for (const name of [...TOOL_ORDER, ...TS_ONLY_TOOL_ORDER]) {
    const spec = specs.get(name);
    if (spec === undefined || hidden.has(name)) continue;
    registerToolSpec(server, spec);
    registered.push(spec);
  }
  registerDocumentResources(server, documents);
  advertisePythonSchemas(server, registered);
  return registered;
}
