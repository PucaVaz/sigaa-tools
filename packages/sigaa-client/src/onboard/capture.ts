/** Capture actual response bodies without submitting academic changes. Mirrors sigaa/onboard/capture.py. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, statSync, writeSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { Capability } from "../../../core/src/domain/capabilities.js";
import { SigaaError } from "../../../core/src/domain/errors.js";
import type { Turma } from "../../../core/src/domain/models.js";
import { pyJsonDumps } from "../../../core/src/domain/py-json.js";
import { FileExistsError, pyRepr, ValueError } from "../python.js";
import { SigaaClient } from "../client.js";
import { lookupCodec, UnicodeDecodeError } from "../http/charset.js";
import { FORM_CONTENT_TYPE, type FormData, type HttpResponse, type OutgoingRequest } from "../http/client.js";
import type { Session } from "../http/session.js";
import { sigaaVersion } from "../parsers/onboarding.js";
import { parseStudent, parseTurmas } from "../parsers/portal.js";
import { urlsplit, urlunsplit } from "../parsers/py-url.js";
import { CaptureUnavailable, type CaptureSession, FEATURES, type Feature } from "./features.js";

export const DEFAULT_OUTPUT = "captures";
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const ERRNO_EEXIST = 17;
const ENTRY_NUMBER_WIDTH = 2;
const READ_ONLY_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
// The portal parsers are probed even when a provider declares no portal capability.
const PORTAL_FEATURES: ReadonlySet<string> = new Set(["student", "turmas", "deadlines"]);
// Path checks the reference treats as "not a symlink" instead of failing.
const IGNORED_LSTAT_ERRORS: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EBADF", "ELOOP"]);

const BLOCKED_WORDS = ["confirmar", "enviar", "cadastrar", "submeter", "botaoSubmissao", "btaoSelecionarTurmas"];
// Python's re.IGNORECASE also folds İ and ı onto i (and ſ, K onto s, k, which
// the u flag already does), so a disguised control is refused here too.
const BLOCKED = new RegExp(BLOCKED_WORDS.join("|").replace(/i/gi, "[iİı]"), "iu");

/** A capture request attempted to submit a state-changing control. */
export class ReadOnlyViolation extends SigaaError {}

/** `parse_qsl(text, keep_blank_values=True)`, percent-decoding as UTF-8 with replacement. */
function parseQsl(text: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const pair of text.split("&")) {
    if (!pair) continue;
    const equals = pair.indexOf("=");
    const [name, value] = equals === -1 ? [pair, ""] : [pair.slice(0, equals), pair.slice(equals + 1)];
    pairs.push([unquotePlus(name), unquotePlus(value)]);
  }
  return pairs;
}

function unquotePlus(text: string): string {
  const bytes: number[] = [];
  const plain = text.replace(/\+/g, " ");
  for (let index = 0; index < plain.length; index++) {
    const hex = plain.slice(index + 1, index + 3);
    if (plain[index] === "%" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      const codePoint = plain.codePointAt(index) as number;
      const char = String.fromCodePoint(codePoint);
      bytes.push(...Buffer.from(char, "utf8"));
      index += char.length - 1;
    }
  }
  return new TextDecoder("utf-8").decode(Buffer.from(bytes));
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name);
  return key === undefined ? "" : headers[key];
}

/**
 * Guard the session's transport too, including navigator calls.
 *
 * Only registry fetchers are dispatched by capture. The additional guard runs
 * before each HTTP POST, even if a provider uses the raw HTTP client directly.
 * `lastResponse` holds only the most recent non-redirect response, which
 * capture reads right after each fetcher returns.
 */
export class ReadOnlySession implements CaptureSession {
  lastResponse: HttpResponse | null = null;

  constructor(private readonly wrapped: Session) {
    wrapped.client.requestHooks.push((_url, request) => this.guardRequest(request));
    wrapped.client.responseHooks.push(response => this.record(response));
  }

  static validatePost(data: FormData): void {
    for (const [key, value] of Object.entries(data)) {
      const values = typeof value === "string" ? [value] : value;
      if (BLOCKED.test(key) || values.some(item => BLOCKED.test(String(item)))) {
        throw new ReadOnlyViolation("capture refused a submission control");
      }
    }
  }

  get(url: string): Promise<string> {
    return this.wrapped.get(url);
  }

  post(url: string, data: FormData): Promise<string> {
    ReadOnlySession.validatePost(data);
    return this.wrapped.post(url, data);
  }

  postNavigation(url: string, data: FormData): Promise<string> {
    ReadOnlySession.validatePost(data);
    return this.wrapped.postNavigation(url, data);
  }

  private guardRequest(request: OutgoingRequest): void {
    if (READ_ONLY_METHODS.has(request.method)) return;
    if (request.method !== "POST") throw new ReadOnlyViolation("capture refused a non-navigation HTTP method");
    if (!headerValue(request.headers, "content-type").startsWith(FORM_CONTENT_TYPE)) {
      throw new ReadOnlyViolation("capture only allows URL-encoded navigation forms");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(request.body ?? Buffer.alloc(0));
    } catch {
      throw new UnicodeDecodeError("utf-8");
    }
    for (const [key, value] of parseQsl(text)) ReadOnlySession.validatePost({ [key]: value });
  }

  private record(response: HttpResponse): void {
    if (!response.isRedirect) this.lastResponse = response;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (IGNORED_LSTAT_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

/** `Path.absolute()`: anchored at the working directory, `..` kept. */
function absolute(path: string): string {
  const parts = path.split("/").filter(part => part && part !== ".");
  const joined = `/${parts.join("/")}`;
  return isAbsolute(path) ? joined : `${process.cwd().replace(/\/$/, "")}${joined === "/" ? "" : joined}`;
}

/** `PurePath.parents` of an absolute path, nearest first. */
function parents(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  const result: string[] = [];
  for (let length = parts.length - 1; length >= 0; length--) result.push(`/${parts.slice(0, length).join("/")}`);
  return result;
}

/** Create each missing directory privately; reject symlinks in the path. */
export function privateDirectory(path: string): void {
  const target = absolute(path);
  for (const parent of [...parents(target).reverse(), target]) {
    if (isSymlink(parent)) throw new ValueError("capture path cannot contain symlinks");
    if (!existsSync(parent)) mkdirSync(parent, { mode: PRIVATE_DIRECTORY_MODE });
  }
  chmodSync(target, PRIVATE_DIRECTORY_MODE);
}

export function privateWrite(path: string, content: Buffer): void {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_FILE_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new FileExistsError(`[Errno ${ERRNO_EEXIST}] File exists: ${pyRepr(path)}`);
    }
    throw error;
  }
  try {
    writeSync(descriptor, content);
  } finally {
    closeSync(descriptor);
  }
}

/** Scheme, host and path only: no `;jsessionid=`, query or fragment. */
export function safeUrl(url: string): string {
  const parsed = urlsplit(String(url));
  return urlunsplit({ scheme: parsed.scheme, netloc: parsed.netloc, path: parsed.path.split(";")[0], query: "", fragment: "" });
}

function git(args: string[]) {
  const result = spawnSync("git", args, { stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  return result;
}

function isEmptyDirectory(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false;
  } catch {
    return false;
  }
  return readdirSync(path).length === 0;
}

/** Require a Git-ignored directory in every containing repository. */
export function validateOutput(output: string): string {
  const unresolved = absolute(output);
  for (const parent of [unresolved, ...parents(unresolved)]) {
    if (isSymlink(parent)) throw new ValueError("capture path cannot contain symlinks");
  }
  const path = resolve(output);
  if (path.split("/").includes(".git")) throw new ValueError("capture output cannot be Git metadata");
  for (const parent of [path, ...parents(path)]) {
    if (isSymlink(parent)) throw new ValueError("capture path cannot contain symlinks");
    const marker = join(parent, ".git");
    if (!existsSync(marker)) continue;
    // An empty directory is not a Git repository (some sandboxes create
    // these placeholders). Nonempty or unreadable metadata fails closed.
    if (isEmptyDirectory(marker)) continue;
    const ignored = git(["-C", parent, "check-ignore", "-q", `${path}/`]);
    const tracked = git(["--literal-pathspecs", "-C", parent, "ls-files", "-z", "--", path]);
    if (ignored.status !== 0 || tracked.status !== 0 || tracked.stdout.length) {
      throw new ValueError("capture output must be Git-ignored and contain no tracked files");
    }
  }
  return path;
}

export interface CaptureSettings {
  readonly institution: string;
  requireCredentials(): [string, string];
}

export type ManifestEntry = Record<string, unknown> & { feature: string; status?: string };

export interface Manifest {
  institution: string;
  captured_at: string;
  entries: ManifestEntry[];
}

export interface CaptureOptions {
  output?: string;
  includeMatricula?: boolean;
  /** Test seam: the reference's tests monkeypatch FEATURES and SigaaClient. */
  features?: readonly Feature[];
  openClient?: (username: string, password: string, institution: string) => SigaaClient;
}

const MICROSECONDS_PER_MILLISECOND = 1000;
const MICROSECOND_DIGITS = 6;

/** `datetime.now(timezone.utc).strftime("%Y-%m-%dT%H%M%S.%fZ")`. */
function utcStamp(): string {
  const micros = Math.floor((performance.timeOrigin + performance.now()) * MICROSECONDS_PER_MILLISECOND);
  const date = new Date(Math.floor(micros / MICROSECONDS_PER_MILLISECOND));
  const pad = (value: number) => String(value).padStart(2, "0");
  const fraction = String(micros % (MICROSECONDS_PER_MILLISECOND * MICROSECONDS_PER_MILLISECOND)).padStart(MICROSECOND_DIGITS, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
    + `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}.${fraction}Z`;
}

/** httpx's `Response.encoding`: the header charset when Python knows it, else UTF-8. */
function responseEncoding(response: HttpResponse): string {
  const charset = response.charset?.toLowerCase();
  if (!charset) return "utf-8";
  try {
    lookupCodec(charset);
    return charset;
  } catch {
    try {
      new TextDecoder(charset);
      return charset;
    } catch {
      return "utf-8";
    }
  }
}

/** `type(exc).__name__`. */
function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const openSigaaClient = (username: string, password: string, institution: string) =>
  new SigaaClient(username, password, { institution });

export async function capture(settings: CaptureSettings, options: CaptureOptions = {}): Promise<[string, Manifest]> {
  const output = validateOutput(options.output ?? DEFAULT_OUTPUT);
  const [username, password] = settings.requireCredentials();
  const stamp = utcStamp();
  const directory = join(output, settings.institution, stamp);
  privateDirectory(directory);
  const manifest: Manifest = { institution: settings.institution, captured_at: stamp, entries: [] };
  const identity: Record<string, unknown> = { username };
  const client = (options.openClient ?? openSigaaClient)(username, password, settings.institution);
  try {
    const recorder = new ReadOnlySession(client.session);
    await client.portal();
    const portalCapable = client.profile.capabilities.has(Capability.PORTAL);
    try {
      const student = portalCapable ? await client.getStudent() : parseStudent(await client.portal());
      identity.name = student.name ?? null;
      identity.matricula = student.matricula ?? null;
      identity.email = student.email ?? null;
    } catch {
      // Keep the private portal even when a new fork cannot identify the student.
    }
    privateWrite(join(directory, "identity.json"), Buffer.from(pyJsonDumps(identity)));
    let turmaError: string | null = null;
    let turmas: Turma[];
    try {
      turmas = (portalCapable ? await client.listTurmas() : parseTurmas(await client.portal())).slice(0, 2);
    } catch (error) {
      turmas = [];
      turmaError = errorType(error);
    }
    for (const feature of options.features ?? FEATURES) {
      const contexts: Array<Turma | null> = feature.needsTurma ? turmas : [null];
      if (!contexts.length) {
        const entry: ManifestEntry = { feature: feature.key, status: "not_captured" };
        if (turmaError) Object.assign(entry, { status: "nav_failed", error_type: turmaError });
        manifest.entries.push(entry);
      }
      for (const turma of contexts) {
        const entry: ManifestEntry = { feature: feature.key, turma_id: turma ? turma.id_turma : null, source_action: feature.key };
        manifest.entries.push(entry);
        if (!client.profile.capabilities.has(feature.capability) && !PORTAL_FEATURES.has(feature.key)) {
          entry.status = "unsupported";
          continue;
        }
        if (feature.optIn && !options.includeMatricula) {
          entry.status = "not_captured";
          continue;
        }
        try {
          const html = await feature.fetcher(client, turma, recorder);
          const response = recorder.lastResponse;
          // A fetcher that served cached HTML or parsed an extra page
          // last has no raw response of its own to save.
          if (response === null || response.text !== html) throw new CaptureUnavailable("raw HTTP response unavailable");
          const filename = `${String(manifest.entries.length).padStart(ENTRY_NUMBER_WIDTH, "0")}-${feature.key}.body`;
          privateWrite(join(directory, filename), response.content);
          Object.assign(entry, {
            status: "captured",
            file: filename,
            method: response.method,
            http_status: response.status,
            content_type: response.header("content-type") ?? "",
            encoding: responseEncoding(response),
            final_url: safeUrl(response.url),
            sha256: createHash("sha256").update(response.content).digest("hex"),
            sigaa_version: sigaaVersion(response.text),
          });
        } catch (error) {
          if (error instanceof CaptureUnavailable) Object.assign(entry, { status: "not_captured", error_type: errorType(error) });
          else Object.assign(entry, { status: "nav_failed", error_type: errorType(error) });
        }
      }
    }
  } finally {
    client.close();
  }
  privateWrite(join(directory, "manifest.json"), Buffer.from(pyJsonDumps(manifest, { indent: 2 })));
  return [directory, manifest];
}
