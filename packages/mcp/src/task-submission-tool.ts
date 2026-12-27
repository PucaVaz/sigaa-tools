/**
 * `sigaa_submit_tarefa`: upload a file to a task (tarefa). TS-only (issue #78).
 *
 * Confirmation-gated: a call without `confirm` only previews (it opens the
 * task page, read-only, and returns a confirmation token); a confirming call
 * must echo that token, which binds it to the exact file content. Hidden in
 * hosted mode (HOSTED_HIDDEN_TOOLS), because it reads a file from the
 * server's disk. An upload SIGAA does not explicitly acknowledge is reported
 * as `unknown`, never as an error, and is never retried.
 */
import { homedir } from "node:os";

import { Capability, requireCapability } from "../../core/src/domain/capabilities.js";
import type { StoredDeadline } from "../../core/src/domain/models.js";
import { STATUS_UNKNOWN } from "../../sigaa-client/src/parsers/tarefa-submission.js";
import {
  outcomeToDict,
  previewToDict,
  readSubmissionFile,
  requireConfirmation,
  requireTaskDeadline,
} from "../../sigaa-client/src/services/task-submission.js";
import type { McpContext } from "./context.js";
import { guarded, requireCredentials, text, withClient } from "./live-tools.js";
import { openStudentRepository, refuseServerDiskForTenant, studentInstitution } from "./student.js";
import { dictResult } from "./tool-registry.js";
import type { ToolSpec } from "./tool-registry.js";

export const SUBMIT_TAREFA_TOOL = "sigaa_submit_tarefa";
const BEFORE_UPLOAD_PREFIX = "task submission failed before upload (nothing was sent)";
const SYNC_TOOL = "sigaa_sync";
const TOKEN_PARAM = "confirmation_token";
const PREVIEW_NEXT_STEP = "Nothing was sent. Show the student this task and file; only if they explicitly approve "
  + `this exact submission, call again with confirm=true and this ${TOKEN_PARAM}.`;
const UNKNOWN_NEXT_STEP = "The upload may have reached SIGAA. Do not call this tool again on your own: ask the "
  + "student to open the task in SIGAA (Turma Virtual > Tarefas) and check whether the file is there before submitting again.";

const DESCRIPTION = `Submit a file to an open task (tarefa) by its deadline id.

    WRITES TO SIGAA when \`\`confirm\`\` is true: the file is uploaded as the
    student's answer to the task, as pressing 'Enviar' on the task page does.
    Only submit when the student asked for this exact task and file.

    With \`\`confirm\`\` false (the default) nothing is sent: the tool opens the
    task page, checks its upload form and returns \`\`status\`\`
    \`\`confirmation_required\`\` with the task, the file (real path, size,
    sha256) and a \`\`confirmation_token\`\`. Confirm by calling again with
    \`\`confirm\`\` true and that token; it only matches the same task and the
    same file content.

    \`\`file_path\`\` must be an absolute path to a regular, non-empty file of
    at most 20 MiB; symbolic links, hidden files and directories, and the SIGAA
    store are refused. \`\`status\`\` is \`\`submitted\`\` only when SIGAA
    explicitly acknowledges the upload. Otherwise it is \`\`unknown\`\`: the
    upload may have been stored, so never retry it; ask the student to check
    the task in SIGAA first. Errors raised before the upload mean nothing was
    sent. Run sigaa_sync first to learn deadline ids.
    `;

export function taskSubmissionToolSpecs(context: McpContext): Map<string, ToolSpec> {
  const tool: ToolSpec = {
    name: SUBMIT_TAREFA_TOOL,
    description: DESCRIPTION,
    params: [
      text("deadline_id"),
      text("file_path"),
      { name: "confirm", type: "boolean", default: false },
      { name: TOKEN_PARAM, type: "string", nullable: true, default: null },
    ],
    output: "none",
    run: async args => {
      refuseServerDiskForTenant(SUBMIT_TAREFA_TOOL);
      requireCapability(studentInstitution(context), Capability.TASKS);
      const deadlineId = args.deadline_id as string;
      const confirm = Boolean(args.confirm);
      const settings = context.settings();
      const deadline = requireTaskDeadline(storedDeadlines(context), deadlineId, SYNC_TOOL);
      const file = readSubmissionFile(args.file_path as string, { home: homedir(), protectedPaths: [settings.dbPath] });
      if (confirm) requireConfirmation(deadline.id, file, args[TOKEN_PARAM] as string | null, TOKEN_PARAM);
      const found = requireCredentials(context);
      const result = await withClient(found, async client => {
        const prepared = await guarded(BEFORE_UPLOAD_PREFIX, () => client.prepareTaskSubmission(deadline.id, file));
        if (!confirm) return { ...previewToDict(deadline, file, prepared), next_step: PREVIEW_NEXT_STEP };
        const outcome = await client.sendTaskSubmission(prepared);
        const answer = outcomeToDict(deadline, file, prepared, outcome);
        return outcome.status === STATUS_UNKNOWN ? { ...answer, next_step: UNKNOWN_NEXT_STEP } : answer;
      });
      return dictResult(result);
    },
  };
  return new Map([[tool.name, tool]]);
}

function storedDeadlines(context: McpContext): StoredDeadline[] {
  const repo = openStudentRepository(context);
  try {
    return repo.getDeadlines();
  } finally {
    repo.close();
  }
}
