import { Capability, requireCapability } from "../../core/src/domain/capabilities.js";
import { sync, type SyncDependencies, type SyncResult, type SyncSettings } from "../../sigaa-client/src/services/sync.js";
import type { McpContext } from "./context.js";
import { openStudentRepository, studentInstitution, studentSyncSettings, tenantSyncClient } from "./student.js";
import { attendanceUpdate, gradeUpdate } from "./store-tools.js";
import { dictResult, type ToolSpec } from "./tool-registry.js";

// `sigaa_sync` of sigaa/mcp_server.py. A failed sync is reported inside the
// returned dict (ok/error); only a refused capability or unusable settings
// come back as a tool error.

export type SyncRunner = (settings: SyncSettings, fetchBodies: boolean, dependencies?: SyncDependencies) => Promise<SyncResult>;

export const SYNC_TOOL_NAME = "sigaa_sync";

export function syncToolSpec(context: McpContext, runSync: SyncRunner = sync): ToolSpec {
  return {
    name: SYNC_TOOL_NAME,
    description: "Refresh the local store from SIGAA.",
    params: [{ name: "fetch_bodies", type: "boolean", default: false }],
    output: "none",
    run: async args => {
      requireCapability(studentInstitution(context), Capability.PORTAL);
      // A fresh Settings per call, as the reference builds `Settings()` each time.
      const settings = studentSyncSettings(context);
      const fetchBodies = Boolean(args.fetch_bodies);
      // A tenant syncs on its own session-cookie client, which the sync closes.
      const client = tenantSyncClient(context);
      const result = client === null ? await runSync(settings, fetchBodies) : await runSync(settings, fetchBodies, { client });
      return dictResult(syncPayload(context, result));
    },
  };
}

function syncPayload(context: McpContext, result: SyncResult): Record<string, unknown> {
  const repo = openStudentRepository(context);
  try {
    return {
      ok: result.ok,
      error: result.error,
      classes: result.turma_count,
      grade_rows: result.grade_count,
      new_news: result.new_items.map(item => ({ id: item.id, date: item.date, title: item.title })),
      new_materials: result.new_materials.map(item => ({ id: item.id, topic: item.topic, title: item.title, kind: item.kind })),
      grade_updates: result.grade_updates.map(grade => gradeUpdate(repo, grade)),
      attendance_updates: result.attendance_updates.map(item => attendanceUpdate(repo, item)),
      new_deadlines: result.new_deadlines.map(item => ({ id: item.id, date: item.date, kind: item.kind, title: item.title })),
      unsupported: result.unsupported,
    };
  } finally {
    repo.close();
  }
}
