/**
 * MCP `sigaa_submit_tarefa` against the loopback mock UFPB (TS-only tool,
 * issue #78). Hidden in hosted mode because it reads a file from the server's
 * disk; confirmation-gated; an upload without SIGAA's acknowledgement is an
 * unknown outcome, never an error.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { HOSTED_HIDDEN_TOOLS, TOOL_ORDER } from "../../packages/mcp/src/live-tools.js";
import { type MockUfpb, type MockUfpbOptions, startMockUfpb } from "../mock-ufpb/server.js";
import { listTools } from "../support/parity.js";
import { type CallOutcome, callTool, liveEnv, mcpSession, removeSandbox, type Sandbox, sandbox } from "../support/live-parity.js";
import type { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";

const SUBMIT = "sigaa_submit_tarefa";
const EVENT = "45959072";
const EXAM = "e-prova";
const UPLOAD_PAGES = { tarefa: "tarefa_envio.html" };
const CONTENT = "def soma(a, b):\n    return a + b\n";

function seed(repo: SqliteRepository): void {
  repo.upsertDeadline({ id: EVENT, id_turma: "369279", kind: "tarefa", title: "Trabalho 1", date: "19/05 à 02/06", detail: null, body: null });
  repo.upsertDeadline({ id: EXAM, id_turma: "369279", kind: "avaliacao", title: "Prova 1", date: "16/06", detail: null, body: null });
}

interface Run {
  calls: ((box: Sandbox, file: string, previous: CallOutcome[]) => Record<string, unknown> | "edit-file")[];
  credentials?: boolean;
}

async function runCalls(options: MockUfpbOptions, run: Run): Promise<{ outcomes: CallOutcome[]; mock: MockUfpb }> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const box = sandbox(seed);
  const file = join(box.work, "solução.py");
  writeFileSync(file, CONTENT);
  try {
    const env = liveEnv("typescript", box, {
      origin: mock.origin,
      credentials: run.credentials === false ? null : { username: "aluno.teste", password },
    });
    const session = await mcpSession("typescript", "", env, { surface: "full" });
    const outcomes: CallOutcome[] = [];
    try {
      for (const call of run.calls) {
        const args = call(box, file, outcomes);
        if (args === "edit-file") writeFileSync(file, `${CONTENT}# editado\n`);
        else outcomes.push(await callTool(session, box, SUBMIT, args));
      }
    } finally {
      await session.close();
    }
    return { outcomes, mock };
  } finally {
    removeSandbox(box);
    await mock.close();
  }
}

function result(outcome: CallOutcome): Record<string, unknown> {
  assert.equal(outcome.isError, false, JSON.stringify(outcome));
  return JSON.parse((outcome.content as { text: string }[])[0].text) as Record<string, unknown>;
}

function errorText(outcome: CallOutcome): string {
  assert.equal(outcome.isError, true, JSON.stringify(outcome));
  return (outcome.content as { text: string }[])[0].text;
}

const preview = (_box: Sandbox, file: string) => ({ deadline_id: EVENT, file_path: file });
const confirmWithToken = (_box: Sandbox, file: string, previous: CallOutcome[]) => ({
  deadline_id: EVENT, file_path: file, confirm: true, confirmation_token: result(previous[0]).confirmation_token,
});

test("the tool follows the other TS-only tools locally, and hosted mode withholds it", async () => {
  const box = sandbox();
  try {
    const env = liveEnv("typescript", box);
    const names = async (extra: Record<string, string>, full: boolean) =>
      (await listTools({ ...env, ...extra }, { full })).map(tool => tool.name);
    assert.equal((await names({}, true)).at(-1), SUBMIT);
    assert.ok(HOSTED_HIDDEN_TOOLS.has(SUBMIT));
    assert.equal((await names({ SIGAA_MODE: "hosted" }, true)).includes(SUBMIT), false);
    assert.deepEqual(await names({}, false), [...TOOL_ORDER]);
    const tool = (await listTools(env, { full: true })).find(candidate => candidate.name === SUBMIT);
    assert.deepEqual(tool?.inputSchema, {
      properties: {
        confirm: { default: false, title: "Confirm", type: "boolean" },
        confirmation_token: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Confirmation Token" },
        deadline_id: { title: "Deadline Id", type: "string" },
        file_path: { title: "File Path", type: "string" },
      },
      required: ["deadline_id", "file_path"],
      title: `${SUBMIT}Arguments`,
      type: "object",
    });
    assert.match(tool?.description ?? "", /WRITES TO SIGAA/);
    assert.match(tool?.description ?? "", /unknown/);
  } finally {
    removeSandbox(box);
  }
});

test("a preview opens the task page, sends nothing and returns the token to confirm with", async () => {
  const { outcomes: [outcome], mock } = await runCalls({ pages: UPLOAD_PAGES }, { calls: [preview] });
  const answer = result(outcome);
  assert.equal(answer.status, "confirmation_required");
  assert.equal(answer.deadline_id, EVENT);
  assert.equal(answer.title, "Trabalho 1");
  assert.equal(answer.task_name, "Atividade Exemplo");
  assert.equal(answer.period, "Inicia em 15/06/2026 às 00h00 e finaliza em 20/06/2026 às 23h59");
  assert.deepEqual(Object.keys(answer.file as object), ["name", "path", "bytes", "sha256"]);
  assert.equal((answer.file as { name: string }).name, "solução.py");
  assert.match(answer.confirmation_token as string, /^[0-9a-f]{16}$/);
  assert.match(answer.next_step as string, /Nothing was sent/);
  assert.equal(mock.uploads.length, 0);
});

test("a confirmed submission with the preview's token is uploaded once and acknowledged", async () => {
  const { outcomes: [, confirmed], mock } = await runCalls({ pages: UPLOAD_PAGES }, { calls: [preview, confirmWithToken] });
  const answer = result(confirmed);
  assert.equal(answer.status, "submitted");
  assert.deepEqual(answer.messages, ["Operação realizada com sucesso!"]);
  assert.equal(mock.uploads.length, 1);
  assert.equal(mock.uploads[0].content.toString(), CONTENT);
});

test("an upload SIGAA does not acknowledge is reported as unknown, not as an error", async () => {
  const { outcomes: [, confirmed], mock } = await runCalls(
    { pages: { ...UPLOAD_PAGES, taskReceipt: "tarefa_envio.html" } }, { calls: [preview, confirmWithToken] });
  const answer = result(confirmed);
  assert.equal(answer.status, "unknown");
  assert.match(answer.reason as string, /success message/);
  assert.match(answer.next_step as string, /may have reached SIGAA/);
  assert.match(answer.next_step as string, /before submitting again/);
  assert.equal(mock.uploads.length, 1);
});

test("confirming without the preview's token, or after the file changed, sends nothing", async () => {
  const { outcomes, mock } = await runCalls({ pages: UPLOAD_PAGES }, {
    calls: [
      (_box, file) => ({ deadline_id: EVENT, file_path: file, confirm: true }),
      (_box, file) => ({ deadline_id: EVENT, file_path: file, confirm: true, confirmation_token: "0123456789abcdef" }),
      preview,
      () => "edit-file",
      (_box, file, previous) => ({
        deadline_id: EVENT, file_path: file, confirm: true, confirmation_token: result(previous[2]).confirmation_token,
      }),
    ],
  });
  assert.match(errorText(outcomes[0]), /confirmation_token/);
  assert.match(errorText(outcomes[1]), /does not match/);
  assert.match(errorText(outcomes[3]), /does not match/);
  assert.equal(mock.uploads.length, 0);
});

test("refusals before the upload are tool errors that say nothing was sent", async () => {
  const { outcomes, mock } = await runCalls({}, {
    calls: [
      (_box, file) => ({ deadline_id: "missing", file_path: file }),
      (_box, file) => ({ deadline_id: EXAM, file_path: file }),
      () => ({ deadline_id: EVENT, file_path: "solução.py" }),
      (box) => ({ deadline_id: EVENT, file_path: box.store }),
      preview,
    ],
  });
  assert.match(errorText(outcomes[0]), /deadline id missing not found in store; run sigaa_sync first/);
  assert.match(errorText(outcomes[1]), /not a tarefa/);
  assert.match(errorText(outcomes[2]), /absolute path/);
  assert.match(errorText(outcomes[3]), /SIGAA store/);
  assert.match(errorText(outcomes[4]),
    /task submission failed before upload \(nothing was sent\): the upload form is not multipart\/form-data/);
  assert.equal(mock.uploads.length, 0);
});

test("without credentials the tool fails before any request", async () => {
  const { outcomes: [outcome], mock } = await runCalls({ pages: UPLOAD_PAGES }, { calls: [preview], credentials: false });
  assert.match(errorText(outcome), /no credentials available/);
  assert.equal(mock.requests.length, 0);
});
