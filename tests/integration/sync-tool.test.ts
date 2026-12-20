/**
 * The `sigaa_sync` MCP tool: its wire format and the unsupported list
 * (tests/test_sync_capabilities.py::test_mcp_sync_names_the_skipped_features).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { LoginRejectedError } from "../../packages/core/src/domain/errors.js";
import type { McpContext } from "../../packages/mcp/src/context.js";
import { syncToolSpec } from "../../packages/mcp/src/sync-tool.js";
import { registerToolSpec } from "../../packages/mcp/src/tool-registry.js";
import { sync, type ClientFactory, type SyncSettings } from "../../packages/sigaa-client/src/services/sync.js";
import { FakeSigaa, fakeSettings, installPartialInstitution, partialClient, TempStore } from "../support/fake-sigaa.js";
import { readFixture } from "../support/parser-parity.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { openStore } from "../../packages/storage-sqlite/src/store.js";

async function callSync(
  institution: string,
  settings: () => SyncSettings,
  clientFactory: ClientFactory,
  args: Record<string, unknown> = {},
) {
  const server = new McpServer({ name: "test", version: "0" });
  const dbPath = () => settings().dbPath;
  // sigaa_sync reads only these members of the per-call context.
  const context = {
    institution: () => institution,
    settings,
    openRepository: () => new SqliteRepository(openStore(dbPath())),
  } as unknown as McpContext;
  registerToolSpec(server, syncToolSpec(context, (given, fetchBodies) => sync(given, fetchBodies, { clientFactory })));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await client.callTool({ name: "sigaa_sync", arguments: args });
  } finally {
    await client.close();
  }
}

test("sigaa_sync names the skipped features", async () => {
  const store = new TempStore();
  const restore = installPartialInstitution();
  try {
    const response = await callSync("ufg", () => fakeSettings(store.path, { institution: "ufg" }), partialClient([]));

    const content = response.content as Array<{ type: string; text: string }>;
    assert.equal(response.isError ?? false, false);
    assert.equal(content.length, 1);
    const payload = JSON.parse(content[0].text);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.unsupported, ["grades", "plan", "activity_topics", "task_list", "attendance", "participants"]);
  } finally {
    restore();
    store.dispose();
  }
});

test("sigaa_sync returns the reference dict as one indented JSON block", async () => {
  const store = new TempStore();
  const fake = new FakeSigaa();
  fake.addClass("900001", "TEST0001", "news_remote_class.html");
  fake.bodies.set("90000001", readFixture("news_remote_class_body.html"));
  try {
    const response = await callSync("ufpb", () => fakeSettings(store.path), fake.factory, { fetch_bodies: true });

    const content = response.content as Array<{ type: string; text: string }>;
    assert.equal(response.structuredContent, undefined);
    assert.equal(content[0].text, JSON.stringify({
      ok: true, error: null, classes: 1, grade_rows: 0,
      new_news: [{ id: "90000001", date: "13/09/2026 21:58", title: "Aula remota" }],
      new_materials: [], grade_updates: [], attendance_updates: [], new_deadlines: [], unsupported: [],
    }, null, 2));
  } finally {
    store.dispose();
  }
});

test("sigaa_sync reports a failed sync in the dict, not as a tool error", async () => {
  const store = new TempStore();
  const fake = new FakeSigaa();
  fake.failure = new LoginRejectedError("login failed: SIGAA rejected the credentials");
  try {
    const response = await callSync("ufpb", () => fakeSettings(store.path), fake.factory);

    const payload = JSON.parse((response.content as Array<{ text: string }>)[0].text);
    assert.equal(response.isError ?? false, false);
    assert.deepEqual([payload.ok, payload.error], [false, "login failed: SIGAA rejected the credentials"]);
  } finally {
    store.dispose();
  }
});

test("sigaa_sync refuses an institution without the portal", async () => {
  const store = new TempStore();
  try {
    const response = await callSync("ufcg", () => fakeSettings(store.path, { institution: "ufcg" }), new FakeSigaa().factory);

    assert.equal(response.isError, true);
    assert.deepEqual(response.content, [{ type: "text", text: "Error executing tool sigaa_sync: ufcg: unsupported feature portal" }]);
  } finally {
    store.dispose();
  }
});
