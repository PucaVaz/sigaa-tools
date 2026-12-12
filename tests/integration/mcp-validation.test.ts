import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { runParity, type McpCase } from "../support/parity.js";
import { referencePython } from "../support/reference-python.js";

test("MCP arguments match Python coercion and validation errors without network access", async t => {
  const python = referencePython();
  if (!python) { t.skip("SIGAA_REFERENCE_PYTHON not configured"); return; }
  const dir = mkdtempSync(join(tmpdir(), "sigaa-validation-"));
  try {
    const store = join(dir, "store.db");
    const repo = new SqliteRepository(openStore(store));
    repo.upsertTurma({ id_turma: "369279", code: "DSCO00022", name: "SISTEMAS DISTRIBUÍDOS", room: null, schedule_raw: null, semester: "2026.1" });
    for (const id of ["unread", "seen"]) repo.insertNews({ id, id_turma: "369279", title: id, date: "01/12/2026", body: null });
    repo.markNewsSeen(["seen"]);
    repo.close();
    const cases: McpCase[] = [
      ...["false", "TRUE", "off", "yes", "0", "1", 0, 1].map(unread_only => ({
        name: `boolean ${JSON.stringify(unread_only)}`,
        calls: [{ tool: "sigaa_list_news", arguments: { unread_only } }],
      })),
      ...["invalid", null, [], {}, 2].map(unread_only => ({
        name: `invalid boolean ${JSON.stringify(unread_only)}`,
        calls: [{ tool: "sigaa_list_news", arguments: { unread_only } }],
      })),
      ...["2", "2.0", " 2 ", "1_000", true, "x", 1.5, [], null].map(period => ({
        // Capability refusal follows validation and prevents any network request.
        name: `integer ${JSON.stringify(period)}`, institution: "ufcg",
        calls: [{ tool: "sigaa_get_curriculum", arguments: { period } }],
      })),
      { name: "multiple errors", calls: [{ tool: "sigaa_list_news", arguments: { class_code: 12, unread_only: [] } }] },
      { name: "missing required", calls: [{ tool: "sigaa_get_news_body", arguments: {} }] },
      { name: "enum", institution: "ufcg", calls: [{ tool: "sigaa_get_curriculum", arguments: { status: "wrong" } }] },
    ];
    const { mismatches } = await runParity({ python, store, cliCases: [], mcpCases: cases });
    assert.deepEqual(mismatches, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
