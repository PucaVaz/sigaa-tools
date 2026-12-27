import type { LiveCommand } from "./live-commands.js";
import { MESSAGES_COMMAND } from "./messages-command.js";
import { TASK_SUBMISSION_COMMAND } from "./task-submission-command.js";

/**
 * Networked commands with no Python equivalent. A separate, mutable list so
 * parity runs can hide them (tests/support/reference-surface.ts).
 */
export const TS_ONLY_COMMANDS: LiveCommand[] = [MESSAGES_COMMAND, TASK_SUBMISSION_COMMAND];
