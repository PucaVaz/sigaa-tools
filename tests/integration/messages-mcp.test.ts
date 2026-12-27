/**
 * MCP `sigaa_list_messages` and `sigaa_get_message` against the loopback mock
 * UFPB (TS-only tools: the Python reference has none to compare with).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { TOOL_ORDER } from "../../packages/mcp/src/live-tools.js";
import { type MockUfpbOptions, startMockUfpb } from "../mock-ufpb/server.js";
import { listTools } from "../support/parity.js";
import { type CallOutcome, callTool, liveEnv, mcpSession, removeSandbox, sandbox } from "../support/live-parity.js";

const LIST = "sigaa_list_messages";
const GET = "sigaa_get_message";
const TEACHER_MESSAGE = "5822870";

interface Call {
  name: string;
  args?: Record<string, unknown>;
  institution?: string;
  credentials?: boolean;
}

async function callMessages(options: MockUfpbOptions, calls: Call[]): Promise<CallOutcome[]> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const box = sandbox();
  try {
    const outcomes: CallOutcome[] = [];
    for (const call of calls) {
      const env = liveEnv("typescript", box, {
        origin: mock.origin,
        institution: call.institution,
        credentials: call.credentials === false ? null : { username: "aluno.teste", password },
      });
      const session = await mcpSession("typescript", "", env, { surface: "full" });
      try {
        outcomes.push(await callTool(session, box, call.name, call.args ?? {}));
      } finally {
        await session.close();
      }
    }
    return outcomes;
  } finally {
    removeSandbox(box);
    await mock.close();
  }
}

function errorText(outcome: CallOutcome): string {
  assert.equal(outcome.isError, true);
  return (outcome.content as { text: string }[])[0].text;
}

test("the TS-only tools follow the reference's list, local and hosted; parity runs hide them", async () => {
  const box = sandbox();
  try {
    const env = liveEnv("typescript", box);
    const names = async (extra: Record<string, string>, full: boolean) =>
      (await listTools({ ...env, ...extra }, { full })).map(tool => tool.name);
    assert.deepEqual(await names({}, true), [...TOOL_ORDER, LIST, GET, "sigaa_submit_tarefa"]);
    assert.deepEqual((await names({ SIGAA_MODE: "hosted" }, true)).slice(-2), [LIST, GET]);
    assert.deepEqual(await names({}, false), [...TOOL_ORDER]);
    const schemas = await listTools(env, { full: true });
    assert.deepEqual(schemas.find(tool => tool.name === GET)?.inputSchema, {
      properties: { message_id: { title: "Message Id", type: "string" } },
      required: ["message_id"],
      title: `${GET}Arguments`,
      type: "object",
    });
  } finally {
    removeSandbox(box);
  }
});

test("lists the inbox; unread_only drops read messages", async () => {
  const [all] = await callMessages({}, [{ name: LIST }]);
  const [unread] = await callMessages({ pages: { inbox: "caixa_postal_inbox_read.html" } }, [
    { name: LIST, args: { unread_only: true } },
  ]);
  assert.equal(all.isError, false);
  const rows = (all.structuredContent as { result: Record<string, unknown>[] }).result;
  assert.deepEqual(rows.map(row => row.id), [TEACHER_MESSAGE, "5684333", "5575092"]);
  assert.deepEqual(rows[0], {
    id: TEACHER_MESSAGE,
    subject: "[TESTE 2026.2] - Mensagem de exemplo sobre a ativi...",
    sender: "yuska",
    sender_unit: "CI - DI (11.01.34.01.01)",
    date: "18/12/2026 18:31",
    unread: true,
  });
  assert.deepEqual((unread.structuredContent as { result: { id: string }[] }).result.map(row => row.id),
    ["5684333", "5575092"]);
});

test("opens one message with its decoded body and no recipient", async () => {
  const [outcome] = await callMessages({}, [{ name: GET, args: { message_id: TEACHER_MESSAGE } }]);
  assert.equal(outcome.isError, false);
  const message = JSON.parse((outcome.content as { text: string }[])[0].text) as Record<string, unknown>;
  assert.equal(message.id, TEACHER_MESSAGE);
  assert.equal(message.sender, "YUSKA PAOLA COSTA AGUIAR");
  assert.match(message.body as string, /^oi Aluno,\n\nMensagem de exemplo/);
  assert.equal(Object.hasOwn(message, "recipient"), false);
});

test("failures are tool errors, never an empty inbox", async () => {
  const [unlisted] = await callMessages({}, [{ name: GET, args: { message_id: "1" } }]);
  const [changed] = await callMessages({ changedMarkup: true }, [{ name: LIST }]);
  const [ufg, noAccount] = await callMessages({}, [
    { name: LIST, institution: "ufg" }, { name: LIST, credentials: false },
  ]);
  assert.equal(errorText(unlisted), `Error executing tool ${GET}: message lookup failed: message not in the inbox: '1'`);
  assert.equal(errorText(changed), `Error executing tool ${LIST}: message lookup failed: unrecognized messages page`);
  assert.equal(errorText(ufg), `Error executing tool ${LIST}: ufg: unsupported feature messages`);
  assert.equal(errorText(noAccount), `Error executing tool ${LIST}: no credentials available`);
});

test("tool descriptions say opening an unread message marks it read, never that the tools are read-only", async () => {
  const box = sandbox();
  try {
    const tools = await listTools(liveEnv("typescript", box), { full: true });
    const description = (name: string) => tools.find(tool => tool.name === name)?.description ?? "";
    assert.doesNotMatch(description(LIST), /read-only/);
    assert.doesNotMatch(description(GET), /read-only/);
    assert.match(description(GET), /marks it read in SIGAA/);
    assert.match(description(LIST), /does not mark/);
  } finally {
    removeSandbox(box);
  }
});
