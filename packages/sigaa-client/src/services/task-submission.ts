/**
 * Which local file a task submission may read, and the token that binds a
 * confirmation to it. TS-only (issue #78).
 *
 * The file rule, applied before anything is sent:
 *
 * - the path is absolute (`~/` is expanded against the user's home);
 * - its last component is not a symbolic link, so the file read is the file
 *   named, and it is opened with O_NOFOLLOW so a link swapped in afterwards is
 *   refused too;
 * - no component of its resolved real path is hidden (starts with "."), which
 *   keeps configuration and secrets (~/.ssh, .env, ~/.local/share/...) out;
 * - it is not the SIGAA store or one of its companion files;
 * - the opened descriptor is a regular file (not a directory, device or FIFO,
 *   opened non-blocking so a FIFO cannot hang the call) of 1 byte up to
 *   MAX_SUBMISSION_BYTES, and it is read once; those same bytes are uploaded.
 *
 * MAX_SUBMISSION_BYTES is this client's cap, not SIGAA's: SIGAA's own limit is
 * not known and may be lower, in which case SIGAA answers with an error and the
 * outcome is reported as unknown.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, sep } from "node:path";

import type { StoredDeadline } from "../../../core/src/domain/models.js";
import type { PreparedSubmission, SubmissionOutcome } from "../client.js";
import { pyRepr, ValueError } from "../python.js";

export const MAX_SUBMISSION_BYTES = 20 * 1024 * 1024;
export const STATUS_CONFIRMATION_REQUIRED = "confirmation_required";
// Deadline kinds whose event page is a task page.
const TASK_KINDS: ReadonlySet<string> = new Set(["tarefa", "atividade"]);
const TASK_NAME_FIELD = "Nome da Tarefa";
const PERIOD_FIELD = "Período";
const TOKEN_LENGTH = 16;
const TOKEN_DOMAIN = "sigaa-task-submission";
const HOME_PREFIX = "~/";
const HIDDEN_PREFIX = ".";
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** A local file the submission rule refuses; nothing was sent. */
export class SubmissionFileError extends ValueError {}

/** A submission request refused before any request to SIGAA. */
export class SubmissionRequestError extends ValueError {}

export interface SubmissionFile {
  readonly name: string;
  /** The resolved real path that was read. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly content: Buffer;
}

export interface SubmissionFileOptions {
  readonly home: string;
  /** Paths whose file, and files named after it (`<path>-wal`, `<path>.bak`), are never read. */
  readonly protectedPaths?: readonly string[];
}

export function readSubmissionFile(requested: string, options: SubmissionFileOptions): SubmissionFile {
  const path = requested.startsWith(HOME_PREFIX) ? join(options.home, requested.slice(HOME_PREFIX.length)) : requested;
  if (!isAbsolute(path)) throw new SubmissionFileError(`file_path must be an absolute path: ${pyRepr(requested)}`);
  if (lstatOrNull(path)?.isSymbolicLink()) {
    throw new SubmissionFileError(`file_path is a symbolic link; pass the file itself: ${pyRepr(requested)}`);
  }
  const realPath = realPathOf(path, requested);
  if (realPath.split(sep).some(part => part.startsWith(HIDDEN_PREFIX))) {
    throw new SubmissionFileError(`refusing to send a hidden file or a file in a hidden directory: ${pyRepr(realPath)}`);
  }
  if (isProtected(realPath, options.protectedPaths ?? [])) {
    throw new SubmissionFileError(`refusing to send the SIGAA store: ${pyRepr(realPath)}`);
  }
  const content = readRegularFile(realPath);
  return {
    name: basename(realPath),
    path: realPath,
    size: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
    content,
  };
}

/**
 * What a confirmed submission must echo: a digest of the task and the exact file.
 *
 * Not a secret. It makes the confirming call name the file content the preview
 * showed, so a file changed after the preview, or a confirmation made without
 * a preview, is refused before anything is sent.
 */
export function confirmationToken(deadlineId: string, file: SubmissionFile): string {
  return createHash("sha256")
    .update([TOKEN_DOMAIN, deadlineId, file.name, file.sha256].join("\0"))
    .digest("hex")
    .slice(0, TOKEN_LENGTH);
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function realPathOf(path: string, requested: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new SubmissionFileError(`file not found: ${pyRepr(requested)}`);
    throw new SubmissionFileError(`cannot read ${pyRepr(requested)}: ${(error as Error).message}`);
  }
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isProtected(realPath: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some(path => realPath.startsWith(realPathOrSelf(path)));
}

function readRegularFile(path: string): Buffer {
  let descriptor: number;
  try {
    descriptor = openSync(path, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new SubmissionFileError(`file_path is a symbolic link; pass the file itself: ${pyRepr(path)}`);
    throw new SubmissionFileError(`cannot open ${pyRepr(path)}: ${(error as Error).message}`);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new SubmissionFileError(`not a regular file: ${pyRepr(path)}`);
    if (stat.size === 0) throw new SubmissionFileError(`refusing to send an empty file: ${pyRepr(path)}`);
    if (stat.size > MAX_SUBMISSION_BYTES) {
      throw new SubmissionFileError(`file is larger than ${MAX_SUBMISSION_BYTES} bytes: ${pyRepr(path)}`);
    }
    return readExactly(descriptor, stat.size, path);
  } finally {
    closeSync(descriptor);
  }
}

/** Read `size` bytes; a file that grew or shrank meanwhile is refused. */
function readExactly(descriptor: number, size: number, path: string): Buffer {
  const buffer = Buffer.alloc(size + 1);
  let total = 0;
  for (;;) {
    const read = readSync(descriptor, buffer, total, buffer.length - total, null);
    if (read === 0) break;
    total += read;
    if (total > size) break;
  }
  if (total !== size) throw new SubmissionFileError(`file changed while it was read: ${pyRepr(path)}`);
  return buffer.subarray(0, size);
}

/** The stored deadline a submission targets; it must exist and be a task. */
export function requireTaskDeadline(deadlines: readonly StoredDeadline[], deadlineId: string, syncCommand: string): StoredDeadline {
  const deadline = deadlines.find(candidate => candidate.id === deadlineId);
  if (deadline === undefined) {
    throw new SubmissionRequestError(`deadline id ${deadlineId} not found in store; run ${syncCommand} first`);
  }
  if (deadline.kind === null || !TASK_KINDS.has(deadline.kind)) {
    throw new SubmissionRequestError(`deadline id ${deadlineId} is not a tarefa (kind: ${deadline.kind ?? "unknown"})`);
  }
  return deadline;
}

/** Refuse a confirmation that does not echo the token a preview of this task and file returned. */
export function requireConfirmation(deadlineId: string, file: SubmissionFile, token: string | null, tokenName: string): void {
  if (!token) throw new SubmissionRequestError(`confirming needs the ${tokenName} a preview returned; preview first`);
  if (token !== confirmationToken(deadlineId, file)) {
    throw new SubmissionRequestError(
      `${tokenName} does not match this task and file (the file may have changed since the preview); preview again`,
    );
  }
}

function summary(deadline: StoredDeadline, file: SubmissionFile, prepared: PreparedSubmission): Record<string, unknown> {
  return {
    deadline_id: deadline.id,
    title: deadline.title,
    task_name: prepared.task?.[TASK_NAME_FIELD] ?? null,
    period: prepared.task?.[PERIOD_FIELD] ?? null,
    file: { name: file.name, path: file.path, bytes: file.size, sha256: file.sha256 },
  };
}

export function previewToDict(deadline: StoredDeadline, file: SubmissionFile, prepared: PreparedSubmission): Record<string, unknown> {
  return {
    status: STATUS_CONFIRMATION_REQUIRED,
    ...summary(deadline, file, prepared),
    defaulted_fields: [...prepared.form.defaultedFields],
    confirmation_token: confirmationToken(deadline.id, file),
  };
}

export function outcomeToDict(
  deadline: StoredDeadline, file: SubmissionFile, prepared: PreparedSubmission, outcome: SubmissionOutcome,
): Record<string, unknown> {
  return { status: outcome.status, ...summary(deadline, file, prepared), messages: [...outcome.messages], reason: outcome.reason };
}
