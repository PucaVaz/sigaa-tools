/**
 * Task submission below the surfaces (TS-only, issue #78): the rule for which
 * local file may be read, the confirmation token, and SigaaClient's prepare
 * (read-only) and send (one upload) steps against the loopback mock UFPB.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { STATUS_SUBMITTED, STATUS_UNKNOWN, SubmissionFormError } from "../../packages/sigaa-client/src/parsers/tarefa-submission.js";
import {
  confirmationToken,
  MAX_SUBMISSION_BYTES,
  readSubmissionFile,
  SubmissionFileError,
  type SubmissionFile,
} from "../../packages/sigaa-client/src/services/task-submission.js";
import { installMockOrigin } from "../support/mock-origin.js";
import {
  type MockUfpb,
  type MockUfpbOptions,
  requestTo,
  startMockUfpb,
  TAREFA_SUBMISSION_PATH,
} from "../mock-ufpb/server.js";

const USERNAME = "aluno.teste";
const EVENT = "45959072";
const CONTENT = Buffer.from("def soma(a, b):\n    return a + b\n");
const UPLOAD_PAGES = { tarefa: "tarefa_envio.html" };

function withDir(fn: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sigaa-submission-")));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refused(path: string, reason: RegExp, options: { home?: string; protectedPaths?: string[] } = {}): void {
  assert.throws(() => readSubmissionFile(path, { home: options.home ?? "/nonexistent", protectedPaths: options.protectedPaths }),
    (error: unknown) => error instanceof SubmissionFileError && error.name === "SubmissionFileError" && reason.test(error.message),
    `${path}: ${reason}`);
}

test("a regular file is read once, by its real path, with its size and hash", () => {
  withDir(dir => {
    const path = join(dir, "solução.py");
    writeFileSync(path, CONTENT);
    const file = readSubmissionFile(path, { home: dir });
    assert.deepEqual({ ...file, content: file.content.toString() }, {
      name: "solução.py",
      path,
      size: CONTENT.length,
      sha256: createHash("sha256").update(CONTENT).digest("hex"),
      content: CONTENT.toString(),
    });
    assert.equal(readSubmissionFile("~/solução.py", { home: dir }).path, path);
  });
});

test("relative paths, missing files, directories, devices and FIFOs are refused", () => {
  withDir(dir => {
    refused("solucao.py", /absolute/);
    refused(join(dir, "missing.py"), /not found/);
    refused(dir, /not a regular file/);
    refused("/dev/null", /not a regular file/);
    const fifo = join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    refused(fifo, /not a regular file/);
  });
});

test("a symbolic link is refused, so the file read is the file named", () => {
  withDir(dir => {
    const target = join(dir, "real.py");
    writeFileSync(target, CONTENT);
    symlinkSync(target, join(dir, "link.py"));
    refused(join(dir, "link.py"), /symbolic link/);
  });
});

test("empty and oversized files are refused", () => {
  withDir(dir => {
    writeFileSync(join(dir, "vazio.py"), "");
    refused(join(dir, "vazio.py"), /empty/);
    writeFileSync(join(dir, "grande.zip"), "");
    truncateSync(join(dir, "grande.zip"), MAX_SUBMISSION_BYTES + 1);
    refused(join(dir, "grande.zip"), /larger than/);
  });
});

test("hidden files and directories, and the SIGAA store, are refused", () => {
  withDir(dir => {
    mkdirSync(join(dir, ".ssh"));
    writeFileSync(join(dir, ".ssh", "id_ed25519"), CONTENT);
    writeFileSync(join(dir, ".env"), CONTENT);
    refused(join(dir, ".ssh", "id_ed25519"), /hidden/);
    refused(join(dir, ".env"), /hidden/);
    const store = join(dir, "sigaa.db");
    writeFileSync(store, CONTENT);
    writeFileSync(`${store}-wal`, CONTENT);
    refused(store, /SIGAA store/, { protectedPaths: [store] });
    refused(`${store}-wal`, /SIGAA store/, { protectedPaths: [store] });
  });
});

test("the confirmation token binds the task to the exact file content and name", () => {
  const file = (content: Buffer, name = "a.py"): SubmissionFile => ({
    name, path: `/x/${name}`, size: content.length, sha256: createHash("sha256").update(content).digest("hex"), content,
  });
  const token = confirmationToken(EVENT, file(CONTENT));
  assert.match(token, /^[0-9a-f]{16}$/);
  assert.equal(confirmationToken(EVENT, file(CONTENT)), token);
  assert.notEqual(confirmationToken("45959073", file(CONTENT)), token);
  assert.notEqual(confirmationToken(EVENT, file(Buffer.from("outro"))), token);
  assert.notEqual(confirmationToken(EVENT, file(CONTENT, "b.py")), token);
});

async function withMock<T>(options: MockUfpbOptions, fn: (client: SigaaClient, mock: MockUfpb, file: SubmissionFile) => Promise<T>): Promise<T> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const restore = installMockOrigin(mock.origin);
  const client = new SigaaClient(USERNAME, password);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sigaa-submission-")));
  try {
    writeFileSync(join(dir, "solução.py"), CONTENT);
    return await fn(client, mock, readSubmissionFile(join(dir, "solução.py"), { home: dir }));
  } finally {
    client.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
}

const uploadsTo = (mock: MockUfpb) => mock.requests.filter(requestTo("POST", TAREFA_SUBMISSION_PATH));

test("preparing a submission reads the task page and sends nothing", async () => {
  await withMock({ pages: UPLOAD_PAGES }, async (client, mock, file) => {
    const prepared = await client.prepareTaskSubmission(EVENT, file);
    assert.equal(prepared.url, `${mock.origin}${TAREFA_SUBMISSION_PATH}`);
    assert.deepEqual(prepared.task?.["Nome da Tarefa"], "Atividade Exemplo");
    assert.deepEqual(prepared.form.defaultedFields, []);
    assert.equal(uploadsTo(mock).length, 0);
  });
});

test("a page that is not an unambiguous upload form is refused before any upload", async () => {
  await withMock({}, async (client, mock, file) => {
    await assert.rejects(client.prepareTaskSubmission(EVENT, file), SubmissionFormError);
    assert.equal(uploadsTo(mock).length, 0);
  });
});

test("an acknowledged upload is submitted, sent once with the form's fields and the file", async () => {
  await withMock({ pages: UPLOAD_PAGES }, async (client, mock, file) => {
    const outcome = await client.sendTaskSubmission(await client.prepareTaskSubmission(EVENT, file));
    assert.deepEqual(outcome, { status: STATUS_SUBMITTED, messages: ["Operação realizada com sucesso!"], reason: null });
    assert.equal(uploadsTo(mock).length, 1);
    const [upload] = mock.uploads;
    assert.deepEqual(upload.fields.map(([name]) => name),
      ["formResponder", "formResponder:id", "formResponder:enviar", "javax.faces.ViewState"]);
    assert.equal(upload.fileField, "formResponder:idArquivo");
    assert.equal(upload.filename, "solução.py", "sent in cp1252, read back as Latin-1");
    assert.deepEqual(upload.content, CONTENT);
  });
});

test("an upload without SIGAA's acknowledgement is unknown and never sent again", async () => {
  const scenarios: [string, MockUfpbOptions, RegExp][] = [
    ["no success message", { pages: { ...UPLOAD_PAGES, taskReceipt: "tarefa_envio.html" } }, /success message/],
    ["a warning", { pages: { ...UPLOAD_PAGES, taskReceipt: "turma_grades_not_posted.html" } }, /success message/],
    ["the login page", { pages: { ...UPLOAD_PAGES, taskReceipt: "auth_redirect.html" } }, /login page/],
    ["a dropped connection", { pages: UPLOAD_PAGES, faults: [{ match: requestTo("POST", TAREFA_SUBMISSION_PATH), kind: "drop" }] },
      /no answer/],
    ["HTTP 500", { pages: UPLOAD_PAGES, faults: [{ match: requestTo("POST", TAREFA_SUBMISSION_PATH), kind: "500" }] }, /no answer/],
  ];
  for (const [name, options, reason] of scenarios) {
    await withMock(options, async (client, mock, file) => {
      const prepared = await client.prepareTaskSubmission(EVENT, file);
      const logins = mock.state.logins;
      const outcome = await client.sendTaskSubmission(prepared);
      assert.equal(outcome.status, STATUS_UNKNOWN, name);
      assert.match(outcome.reason ?? "", reason, name);
      assert.equal(uploadsTo(mock).length, 1, `${name}: sent exactly once`);
      assert.equal(mock.state.logins, logins, `${name}: no re-login`);
    });
  }
});
