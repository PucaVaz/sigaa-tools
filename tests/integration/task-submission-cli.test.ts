/**
 * `sigaa enviar-tarefa` against the loopback mock UFPB (TS-only command,
 * issue #78). Without `--confirm` it previews and sends nothing; `--confirm`
 * takes the token the preview printed; an unacknowledged upload exits 3
 * ("unknown"), distinct from a failure (1).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { type MockUfpb, type MockUfpbOptions, startMockUfpb } from "../mock-ufpb/server.js";
import { type CliResult, liveEnv, removeSandbox, runCli, sandbox } from "../support/live-parity.js";
import type { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";

const COMMAND = "enviar-tarefa";
const EVENT = "45959072";
const UPLOAD_PAGES = { tarefa: "tarefa_envio.html" };
const CONTENT = "def soma(a, b):\n    return a + b\n";
const EXIT_UNKNOWN = 3;
const SANDBOX_FILE = "<sandbox>/work/solução.py";

function seed(repo: SqliteRepository): void {
  repo.upsertDeadline({ id: EVENT, id_turma: "369279", kind: "tarefa", title: "Trabalho 1", date: "19/05 à 02/06", detail: null, body: null });
}

type Args = (file: string, previous: CliResult[]) => string[];

async function runCommands(options: MockUfpbOptions, runs: Args[], surface: "full" | "reference" = "full"): Promise<{ results: CliResult[]; mock: MockUfpb }> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const box = sandbox(seed);
  const file = join(box.work, "solução.py");
  writeFileSync(file, CONTENT);
  try {
    const env = liveEnv("typescript", box, { origin: mock.origin, credentials: { username: "aluno.teste", password } });
    const results: CliResult[] = [];
    for (const args of runs) results.push(await runCli("typescript", "", box, args(file, results), env, { surface }));
    return { results, mock };
  } finally {
    removeSandbox(box);
    await mock.close();
  }
}

const previewJson: Args = file => [COMMAND, EVENT, file, "--json"];
const confirmWithToken: Args = (file, previous) => [
  COMMAND, EVENT, file, "--confirm", (JSON.parse(previous[0].stdout) as { confirmation_token: string }).confirmation_token,
];

test("a preview prints the task, the file and the command that confirms it, and sends nothing", async () => {
  const { results: [json, text], mock } = await runCommands({ pages: UPLOAD_PAGES }, [previewJson, file => [COMMAND, EVENT, file]]);
  assert.equal(json.status, 0);
  const preview = JSON.parse(json.stdout) as Record<string, unknown>;
  assert.equal(preview.status, "confirmation_required");
  const token = preview.confirmation_token as string;
  const sha256 = (preview.file as { sha256: string }).sha256;
  assert.deepEqual(text, {
    status: 0,
    stdout: [
      `Task: Atividade Exemplo (deadline ${EVENT})`,
      "Period: Inicia em 15/06/2026 às 00h00 e finaliza em 20/06/2026 às 23h59",
      `File: ${SANDBOX_FILE} (${Buffer.byteLength(CONTENT)} bytes, sha256 ${sha256})`,
      "",
      "Nothing was sent. To submit this exact file, run:",
      `  sigaa ${COMMAND} ${EVENT} '${SANDBOX_FILE}' --confirm ${token}`,
      "",
    ].join("\n"),
    stderr: "",
  });
  assert.equal(mock.uploads.length, 0);
});

test("--confirm with the preview's token uploads once and exits 0 on SIGAA's acknowledgement", async () => {
  const { results: [, confirmed], mock } = await runCommands({ pages: UPLOAD_PAGES }, [previewJson, confirmWithToken]);
  assert.deepEqual(confirmed, {
    status: 0,
    stdout: "submitted: SIGAA acknowledged the upload\n  Operação realizada com sucesso!\n",
    stderr: "",
  });
  assert.equal(mock.uploads.length, 1);
});

test("an unacknowledged upload exits 3 and says to check SIGAA before submitting again", async () => {
  const { results: [, confirmed, json], mock } = await runCommands(
    { pages: { ...UPLOAD_PAGES, taskReceipt: "tarefa_envio.html" } },
    [previewJson, confirmWithToken, (file, previous) => [...confirmWithToken(file, previous), "--json"]],
  );
  assert.equal(confirmed.status, EXIT_UNKNOWN);
  assert.equal(confirmed.stdout, "");
  assert.equal(confirmed.stderr, "outcome unknown: SIGAA's answer did not carry its success message\n"
    + "The upload may have reached SIGAA. Check the task in SIGAA (Turma Virtual > Tarefas) before submitting again.\n");
  assert.equal(json.status, EXIT_UNKNOWN);
  assert.equal((JSON.parse(json.stdout) as { status: string }).status, "unknown");
  assert.equal(mock.uploads.length, 2, "one upload per confirmed run, none retried");
});

test("a wrong token or a refused form exits 1 and sends nothing", async () => {
  const { results: [wrong, refused], mock } = await runCommands({}, [
    file => [COMMAND, EVENT, file, "--confirm", "0123456789abcdef"],
    file => [COMMAND, EVENT, file],
  ]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /confirmation token does not match this task and file/);
  assert.deepEqual(refused, {
    status: 1,
    stdout: "",
    stderr: "task submission failed before upload (nothing was sent): the upload form is not multipart/form-data\n",
  });
  assert.equal(mock.uploads.length, 0);
});

test("the command is TS-only: parity runs do not see it", async () => {
  const { results: [hidden] } = await runCommands({}, [file => [COMMAND, EVENT, file]], "reference");
  assert.equal(hidden.status, 2);
  assert.match(hidden.stderr, /invalid choice: 'enviar-tarefa'/);
});
