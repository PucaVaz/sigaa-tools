/**
 * `sigaa messages` and `sigaa messages show` against the loopback mock UFPB
 * (TS-only command: the Python reference has none to compare with).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { type MockUfpbOptions, startMockUfpb } from "../mock-ufpb/server.js";
import { type CliResult, liveEnv, removeSandbox, runCli, sandbox } from "../support/live-parity.js";

const TEACHER_MESSAGE = "5822870";
const INBOX_TEXT = [
  "* 5822870  18/12/2026 18:31  yuska / CI - DI (11.01.34.01.01)",
  "    [TESTE 2026.2] - Mensagem de exemplo sobre a ativi...",
  "* 5684333  13/01/2025 15:39  uyguaciara / CE - DFE (11.01.18.04)",
  "    Matrícula exclusiva para INTERNATO DE MEDICINA",
  "* 5575092  07/08/2024 13:50  amascarenhas / CCJ-DDP (11.01.46.11)",
  "    PUBLICAÇÃO DOS EDITAIS DOS PROCESSOS SELETIVOS PSR...",
  "",
].join("\n");

interface Run {
  args: string[];
  institution?: string;
  credentials?: boolean;
  /** "reference" hides the TS-only commands, as parity runs do. */
  surface?: "reference" | "full";
}

async function runMessages(options: MockUfpbOptions, runs: Run[]): Promise<CliResult[]> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const box = sandbox();
  try {
    const results: CliResult[] = [];
    for (const run of runs) {
      const env = liveEnv("typescript", box, {
        origin: mock.origin,
        institution: run.institution,
        credentials: run.credentials === false ? null : { username: "aluno.teste", password },
      });
      results.push(await runCli("typescript", "", box, run.args, env, { surface: run.surface ?? "full" }));
    }
    return results;
  } finally {
    removeSandbox(box);
    await mock.close();
  }
}

test("lists the inbox as text and JSON, unread first-column mark", async () => {
  const [text, json] = await runMessages({}, [{ args: ["messages"] }, { args: ["messages", "--json"] }]);
  assert.deepEqual(text, { status: 0, stdout: INBOX_TEXT, stderr: "" });
  assert.equal(json.status, 0);
  const listed = JSON.parse(json.stdout) as Record<string, unknown>[];
  assert.deepEqual(listed[0], {
    id: TEACHER_MESSAGE,
    subject: "[TESTE 2026.2] - Mensagem de exemplo sobre a ativi...",
    sender: "yuska",
    sender_unit: "CI - DI (11.01.34.01.01)",
    date: "18/12/2026 18:31",
    unread: true,
  });
  assert.equal(listed.length, 3);
});

test("--unread keeps only unread messages", async () => {
  const [text, json] = await runMessages({ pages: { inbox: "caixa_postal_inbox_read.html" } }, [
    { args: ["messages"] }, { args: ["messages", "--unread", "--json"] },
  ]);
  assert.match(text.stdout, /^ {2}5822870 {2}18\/12\/2026 18:31/m);
  assert.deepEqual((JSON.parse(json.stdout) as { id: string }[]).map(item => item.id), ["5684333", "5575092"]);
});

test("an empty inbox says so; with --unread too", async () => {
  const [all, unread, json] = await runMessages({ pages: { inbox: "caixa_postal_inbox_empty.html" } }, [
    { args: ["messages"] }, { args: ["messages", "--unread"] }, { args: ["messages", "--json"] },
  ]);
  assert.deepEqual(all, { status: 0, stdout: "no messages\n", stderr: "" });
  assert.deepEqual(unread, { status: 0, stdout: "no unread messages\n", stderr: "" });
  assert.deepEqual(json, { status: 0, stdout: "[]\n", stderr: "" });
});

test("show prints one message with its decoded body, as text and JSON", async () => {
  const [text, json] = await runMessages({}, [
    { args: ["messages", "show", TEACHER_MESSAGE] }, { args: ["messages", "show", TEACHER_MESSAGE, "--json"] },
  ]);
  assert.deepEqual(text, {
    status: 0,
    stdout: [
      "[TESTE 2026.2] - Mensagem de exemplo sobre a atividade da unidade 1",
      "De: YUSKA PAOLA COSTA AGUIAR (CI - DEPARTAMENTO DE INFORMÁTICA (11.01.34.01.01))",
      "Data: 18/12/2026 18:31",
      "",
      "oi Aluno,",
      "",
      "Mensagem de exemplo para o fixture: atividade individual até segunda, 21/12 às 17h – ver instruções: "
        + "https://example.org/instrucoes?usp=sharing",
      "",
      "[]s",
      "Yuska",
      "",
    ].join("\n"),
    stderr: "",
  });
  const message = JSON.parse(json.stdout) as Record<string, unknown>;
  assert.equal(message.id, TEACHER_MESSAGE);
  assert.equal(message.sender, "YUSKA PAOLA COSTA AGUIAR");
  assert.equal(Object.hasOwn(message, "recipient"), false);
});

test("failures exit 1 with the reason and never print an empty inbox", async () => {
  const [unlisted] = await runMessages({}, [{ args: ["messages", "show", "1"] }]);
  const [changed, changedJson] = await runMessages({ changedMarkup: true }, [
    { args: ["messages"] }, { args: ["messages", "--json"] },
  ]);
  assert.deepEqual(unlisted, { status: 1, stdout: "", stderr: "message lookup failed: message not in the inbox: '1'\n" });
  assert.deepEqual(changed, { status: 1, stdout: "", stderr: "message lookup failed: unrecognized messages page\n" });
  assert.deepEqual(changedJson, { status: 1, stdout: "", stderr: "message lookup failed: unrecognized messages page\n" });
});

test("an institution without a mailbox and a missing account are refused", async () => {
  const [ufg, ufgJson, noAccount] = await runMessages({}, [
    { args: ["messages"], institution: "ufg" },
    { args: ["messages", "--json"], institution: "ufg" },
    { args: ["messages"], credentials: false },
  ]);
  assert.deepEqual(ufg, { status: 1, stdout: "", stderr: "ufg: unsupported feature messages\n" });
  assert.deepEqual(ufgJson, {
    status: 1, stdout: '{"error": "ufg: unsupported feature messages", "status": "unsupported"}\n', stderr: "",
  });
  assert.equal(noAccount.status, 1);
  assert.equal(noAccount.stdout, "");
  assert.notEqual(noAccount.stderr, "");
});

test("parity runs see the reference's surface: no messages command", async () => {
  const [reference, full] = await runMessages({}, [
    { args: ["--help"], surface: "reference" }, { args: ["--help"] },
  ]);
  assert.doesNotMatch(reference.stdout, /messages/);
  assert.match(full.stdout, /messages/);
});

test("help warns that showing an unread message marks it read in SIGAA", async () => {
  const [help] = await runMessages({}, [{ args: ["messages", "--help"] }]);
  assert.doesNotMatch(help.stdout, /read-only/);
  assert.match(help.stdout.replace(/\s+/g, " "), /show one message by its id; an unread message marks it read in SIGAA/);
});
