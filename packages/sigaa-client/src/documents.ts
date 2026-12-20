/**
 * Academic document contracts and response validation.
 *
 * SIGAA exposes these reports as JSF postbacks from the student portal. Two are
 * PDF downloads; the enrollment certificate is printable HTML. Keep response
 * validation here so callers never write a successful HTTP 200 login/error page
 * under a misleading extension.
 *
 * Mirrors sigaa/documents.py.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { pyStrip } from "./html/soup.js";
import { decodeBytes } from "./http/charset.js";
import { MenuLabel, type InstitutionProfile } from "./institutions/base.js";
import { casefold, toSoup } from "./parsers/common.js";
import { FileExistsError, pyRepr, ValueError } from "./python.js";

export const HISTORICO = "historico";
export const DECLARACAO_VINCULO = "declaracao-vinculo";
export const ATESTADO_MATRICULA = "atestado-matricula";

/** SIGAA did not return the requested academic document. */
export class AcademicDocumentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export interface AcademicDocumentSpec {
  readonly menu_label: MenuLabel;
  readonly media_type: string;
}

export interface AcademicDocument {
  readonly kind: string;
  readonly media_type: string;
  readonly content: Buffer;
  readonly charset: string | null;
}

const PDF_MEDIA_TYPE = "application/pdf";
const HTML_MEDIA_TYPE = "text/html";
const PDF_MAGIC = Buffer.from("%PDF-", "latin1");
const ATESTADO_FALLBACK_CHARSET = "iso-8859-1";
const ATESTADO_HEADING = "atestado de matrícula";
const ATESTADO_REQUIRED_IDS = ["identificacao", "matriculas", "autenticacao"];
const DEFAULT_FILENAME = "documento";
const MAX_FILENAME_LENGTH = 240;
const TRUNCATED_BASE_LENGTH = 220;
const TRUNCATED_SUFFIX_LENGTH = 16;
const PRIVATE_FILE_MODE = 0o600;
const ERRNO_EEXIST = 17;
const TEMP_NAME_BYTES = 6;

export const DOCUMENT_SPECS: ReadonlyMap<string, AcademicDocumentSpec> = new Map([
  [HISTORICO, { menu_label: MenuLabel.HISTORICO, media_type: PDF_MEDIA_TYPE }],
  [DECLARACAO_VINCULO, { menu_label: MenuLabel.DECLARACAO_VINCULO, media_type: PDF_MEDIA_TYPE }],
  [ATESTADO_MATRICULA, { menu_label: MenuLabel.ATESTADO, media_type: HTML_MEDIA_TYPE }],
]);

const UNSAFE_FILENAME_RE = /[\\/:*?"<>|\x00-\x1f]+/g;
const WINDOWS_RESERVED: ReadonlySet<string> = new Set([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);

export function documentSpec(kind: string): AcademicDocumentSpec {
  const spec = DOCUMENT_SPECS.get(kind);
  if (spec === undefined) {
    const choices = [...DOCUMENT_SPECS.keys()].join(", ");
    throw new ValueError(`unknown academic document ${pyRepr(kind)}; choose one of: ${choices}`);
  }
  return spec;
}

/** Validate a SIGAA response and return its media metadata. */
export function validateAcademicDocument(
  kind: string,
  content: Buffer,
  contentType: string | null,
  options: { profile: InstitutionProfile },
): AcademicDocument {
  const spec = documentSpec(kind);
  const [mediaType, charset] = parseContentType(contentType);
  if (spec.media_type === PDF_MEDIA_TYPE) {
    if (mediaType !== PDF_MEDIA_TYPE || !content.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      throw new AcademicDocumentError(`SIGAA did not return a valid PDF for ${kind}`);
    }
  } else {
    if (mediaType !== HTML_MEDIA_TYPE) throw new AcademicDocumentError(`SIGAA did not return HTML for ${kind}`);
    validateAtestadoHtml(content, charset);
  }
  const portable = kind === ATESTADO_MATRICULA ? withSigaaBaseUrl(content, options.profile.host) : content;
  return { kind, media_type: mediaType, content: portable, charset };
}

/** Reduce a server-supplied filename to one safe local path component. */
export function sanitizeDownloadFilename(name: string): string {
  let normalized = pyStrip(name.normalize("NFC"));
  normalized = normalized.split(/[/\\]/).at(-1) as string;
  normalized = stripDots(pyStrip(normalized.replace(UNSAFE_FILENAME_RE, "_")));
  if (!normalized) return DEFAULT_FILENAME;
  const stem = normalized.split(".")[0].toUpperCase();
  if (WINDOWS_RESERVED.has(stem)) normalized = `_${normalized}`;
  const chars = [...normalized];
  if (chars.length > MAX_FILENAME_LENGTH) {
    const dot = normalized.lastIndexOf(".");
    if (dot === -1) {
      normalized = chars.slice(0, MAX_FILENAME_LENGTH).join("");
    } else {
      const base = [...normalized.slice(0, dot)].slice(0, TRUNCATED_BASE_LENGTH).join("");
      const suffix = [...normalized.slice(dot + 1)].slice(0, TRUNCATED_SUFFIX_LENGTH).join("");
      normalized = `${base}.${suffix}`;
    }
  }
  return normalized;
}

function stripDots(text: string): string {
  return text.replace(/^\.+|\.+$/g, "");
}

function expandUser(path: string): string {
  if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
  return path;
}

/** Write bytes to a 0600 file, atomically when replacing an existing one. Returns the resolved path. */
export function writePrivateFile(path: string, content: Buffer, options: { overwrite?: boolean } = {}): string {
  const target = expandUser(path);
  if (options.overwrite) atomicReplace(target, content);
  else exclusiveWrite(target, content);
  return realpathSync(resolve(target));
}

/** Write private document bytes, atomically when replacing an existing file. */
export function writeAcademicDocument(
  document: AcademicDocument,
  path: string,
  options: { overwrite?: boolean } = {},
): string {
  return writePrivateFile(path, document.content, options);
}

function exclusiveWrite(target: string, content: Buffer): void {
  let descriptor: number;
  try {
    descriptor = openSync(target, "wx", PRIVATE_FILE_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new FileExistsError(`[Errno ${ERRNO_EEXIST}] File exists: ${pyRepr(target)}`);
    }
    throw error;
  }
  try {
    writeDescriptor(descriptor, content);
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  }
}

function atomicReplace(target: string, content: Buffer): void {
  const temporary = join(dirname(target), `.${basename(target)}.${randomBytes(TEMP_NAME_BYTES).toString("hex")}.tmp`);
  const descriptor = openSync(temporary, "wx", PRIVATE_FILE_MODE);
  try {
    writeDescriptor(descriptor, content);
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function writeDescriptor(descriptor: number, content: Buffer): void {
  try {
    let written = 0;
    while (written < content.length) written += writeSync(descriptor, content, written);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** `Content-Type` -> (media type, charset), the way `email.message.Message` reads them. */
export function parseContentType(value: string | null): [string, string | null] {
  if (!value) return ["", null];
  const semicolon = value.indexOf(";");
  const main = pyStrip(semicolon === -1 ? value : value.slice(0, semicolon)).toLowerCase();
  const mediaType = main.split("/").length === 2 ? main : "text/plain";
  const charset = contentParameter(value, "charset");
  // Charset names must be US-ASCII; RFC 2046 makes them case-insensitive.
  const usable = charset !== null && /^[\x00-\x7f]*$/.test(charset) ? charset.toLowerCase() : null;
  return [mediaType, usable ? usable : null];
}

/** `email.message._parseparam` + `get_param(name)`: quote-aware `;` splitting, unquoted values. */
function contentParameter(value: string, name: string): string | null {
  let rest = `;${value}`;
  const parameters: Array<[string, string]> = [];
  while (rest.startsWith(";")) {
    rest = rest.slice(1);
    let end = rest.indexOf(";");
    while (end > 0 && (countOf(rest.slice(0, end), '"') - countOf(rest.slice(0, end), '\\"')) % 2 !== 0) {
      end = rest.indexOf(";", end + 1);
    }
    if (end < 0) end = rest.length;
    const part = rest.slice(0, end);
    const equals = part.indexOf("=");
    if (equals === -1) parameters.push([pyStrip(part), ""]);
    else parameters.push([pyStrip(part.slice(0, equals)).toLowerCase(), pyStrip(part.slice(equals + 1))]);
    rest = rest.slice(end);
  }
  const match = parameters.find(([key]) => key.toLowerCase() === name.toLowerCase());
  return match === undefined ? null : unquoteParameter(match[1]);
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function unquoteParameter(value: string): string {
  if (value.length > 1) {
    if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\\\/g, "\\").replace(/\\"/g, '"');
    if (value.startsWith("<") && value.endsWith(">")) return value.slice(1, -1);
  }
  return value;
}

function validateAtestadoHtml(content: Buffer, charset: string | null): void {
  if (content.length === 0) throw new AcademicDocumentError("SIGAA returned an empty enrollment certificate");
  let html: string;
  try {
    html = decodeBytes(content, charset || ATESTADO_FALLBACK_CHARSET);
  } catch (error) {
    throw new AcademicDocumentError("SIGAA returned an unreadable enrollment certificate", { cause: error });
  }
  const soup = toSoup(html);
  const heading = soup.find("h3");
  const headingText = heading ? casefold(heading.getText(" ", true)) : "";
  const complete = ATESTADO_REQUIRED_IDS.every(id => soup.find(null, { attrs: { id } }) !== null);
  if (!headingText.includes(ATESTADO_HEADING) || !complete) {
    throw new AcademicDocumentError("SIGAA returned an unexpected enrollment certificate page");
  }
}

// Bytes handled as Latin-1 text map one byte to one character, so these
// byte-level patterns behave like the reference's `re` over bytes.
const BASE_TAG_RE = /<base[ \t\n\r\f\v]/i;
const HEAD_TAG_RE = /(<head(?:[ \t\n\r\f\v][^>]*)?>)/i;

/** Make the saved report's root-relative official assets work under file://. */
function withSigaaBaseUrl(content: Buffer, host: string): Buffer {
  const text = content.toString("latin1");
  if (BASE_TAG_RE.test(text)) return content;
  if (!HEAD_TAG_RE.test(text)) {
    throw new AcademicDocumentError("SIGAA returned an enrollment certificate without a head");
  }
  const base = `<base href="${host}/">`;
  return Buffer.from(text.replace(HEAD_TAG_RE, (tag: string) => `${tag}\n${base}`), "latin1");
}
