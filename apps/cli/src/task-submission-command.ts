/**
 * `sigaa enviar-tarefa <deadline_id> <file> [--confirm TOKEN] [--json]`:
 * upload a file to a task (tarefa). TS-only (issue #78).
 *
 * Without `--confirm` it previews: the task page is opened read-only and the
 * command that confirms this exact file is printed. `--confirm` takes the
 * token from that preview, so it only matches the same task and file content.
 * Exit codes: 0 previewed or submitted, 1 refused before the upload (nothing
 * was sent), 3 unknown outcome (the upload may have been stored; check SIGAA
 * before submitting again). Nothing is ever retried.
 */
import { homedir } from "node:os";

import { Capability } from "../../../packages/core/src/domain/capabilities.js";
import type { Settings } from "../../../packages/credentials/src/settings.js";
import { STATUS_SUBMITTED, STATUS_UNKNOWN } from "../../../packages/sigaa-client/src/parsers/tarefa-submission.js";
import {
  outcomeToDict,
  previewToDict,
  readSubmissionFile,
  requireConfirmation,
  requireTaskDeadline,
  SubmissionFileError,
  SubmissionRequestError,
} from "../../../packages/sigaa-client/src/services/task-submission.js";
import {
  credentials,
  EXIT_FAILURE,
  errorLine,
  guarded,
  JSON_FLAG,
  line,
  type LiveCommand,
  type LiveContext,
  type LiveHandler,
  type LiveIo,
  openRepository,
  printJson,
  withClient,
} from "./live-commands.js";

const COMMAND = "enviar-tarefa";
const EXIT_UNKNOWN = 3;
const BEFORE_UPLOAD_PREFIX = "task submission failed before upload (nothing was sent)";
const SYNC_COMMAND = "`sigaa sync`";
const TOKEN_NAME = "confirmation token";
const UNKNOWN_ADVICE = "The upload may have reached SIGAA. Check the task in SIGAA (Turma Virtual > Tarefas) before submitting again.";
const MESSAGE_INDENT = "  ";

/** POSIX shell single quoting, so the printed confirmation command can be pasted as is. */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function printPreview(context: LiveIo, preview: Record<string, unknown>): void {
  const file = preview.file as { path: string; bytes: number; sha256: string };
  line(context, `Task: ${(preview.task_name ?? preview.title) as string} (deadline ${preview.deadline_id as string})`);
  if (preview.period) line(context, `Period: ${preview.period as string}`);
  line(context, `File: ${file.path} (${file.bytes} bytes, sha256 ${file.sha256})`);
  const defaulted = preview.defaulted_fields as string[];
  if (defaulted.length) line(context, `Fields sent with SIGAA's default value: ${defaulted.join(", ")}`);
  line(context);
  line(context, "Nothing was sent. To submit this exact file, run:");
  line(context, `${MESSAGE_INDENT}sigaa ${COMMAND} ${preview.deadline_id as string} ${shellQuote(file.path)} `
    + `--confirm ${preview.confirmation_token as string}`);
}

function printOutcome(context: LiveIo, outcome: Record<string, unknown>): void {
  const messages = outcome.messages as string[];
  if (outcome.status === STATUS_SUBMITTED) {
    line(context, "submitted: SIGAA acknowledged the upload");
    for (const message of messages) line(context, `${MESSAGE_INDENT}${message}`);
    return;
  }
  errorLine(context, `outcome unknown: ${outcome.reason as string}`);
  for (const message of messages) errorLine(context, `${MESSAGE_INDENT}${message}`);
  errorLine(context, UNKNOWN_ADVICE);
}

function storedDeadlines(context: LiveContext) {
  const repo = openRepository(context);
  try {
    return repo.getDeadlines();
  } finally {
    repo.close();
  }
}

const submitTask: LiveHandler = async context => {
  const settings = context.settings as Settings;
  const deadlineId = context.values.deadline_id as string;
  const token = (context.values.confirm as string | null | undefined) ?? null;
  const confirm = token !== null;
  const prepare = () => {
    const deadline = requireTaskDeadline(storedDeadlines(context), deadlineId, SYNC_COMMAND);
    const file = readSubmissionFile(context.values.file as string, { home: homedir(), protectedPaths: [settings.dbPath] });
    if (confirm) requireConfirmation(deadline.id, file, token, TOKEN_NAME);
    return { deadline, file };
  };
  let request: ReturnType<typeof prepare>;
  try {
    request = prepare();
  } catch (error) {
    if (!(error instanceof SubmissionFileError || error instanceof SubmissionRequestError)) throw error;
    errorLine(context, error.message);
    return EXIT_FAILURE;
  }
  const { deadline, file } = request;
  const found = credentials(context);
  if (found === null) return EXIT_FAILURE;
  return guarded(context, BEFORE_UPLOAD_PREFIX, () => withClient(found, async client => {
    const prepared = await client.prepareTaskSubmission(deadline.id, file);
    if (!confirm) {
      const preview = previewToDict(deadline, file, prepared);
      if (context.values.json) printJson(context, preview);
      else printPreview(context, preview);
      return 0;
    }
    const outcome = outcomeToDict(deadline, file, prepared, await client.sendTaskSubmission(prepared));
    if (context.values.json) printJson(context, outcome);
    else printOutcome(context, outcome);
    return outcome.status === STATUS_UNKNOWN ? EXIT_UNKNOWN : 0;
  }));
};

export const TASK_SUBMISSION_COMMAND: LiveCommand = {
  spec: {
    name: COMMAND,
    help: "submit a file to a task: preview, then --confirm with the printed token (networked)",
    options: [
      {
        name: "--confirm",
        takesValue: true,
        metavar: "TOKEN",
        help: "upload the file; TOKEN is the one the preview printed for this task and file",
      },
      JSON_FLAG,
    ],
    positionals: [
      { name: "deadline_id", help: "the task's id (`id` in `sigaa deadlines --json`)" },
      { name: "file", help: "absolute path of the file to submit" },
    ],
  },
  capability: Capability.TASKS,
  run: submitTask,
};
