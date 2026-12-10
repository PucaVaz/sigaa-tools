import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Capability, requireCapability } from "../../core/src/domain/capabilities.js";
import { sync, type SyncResult, type SyncSettings } from "../../sigaa-client/src/services/sync.js";
import { attendanceUpdate, gradeUpdate, type ClosableRepository } from "./store-tools.js";

// `sigaa_sync` of sigaa/mcp_server.py, registered last like the reference. A
// failed sync is reported inside the returned dict (ok/error); only a refused
// capability or unusable settings come back as a tool error.

export interface SyncToolDependencies {
  institution: string;
  /** A fresh Settings per call, as the reference builds `Settings()` each time. */
  settings: () => SyncSettings;
  openRepository: () => ClosableRepository;
  runSync?: (settings: SyncSettings, fetchBodies: boolean) => Promise<SyncResult>;
}

const TOOL_NAME = "sigaa_sync";
const DESCRIPTION = "Refresh the local store from SIGAA.";

type TextBlock = { type: "text"; text: string };
type ToolResult = { content: TextBlock[]; isError: boolean };

export function registerSyncTool(server: McpServer, deps: SyncToolDependencies): void {
  const callback = async ({ fetch_bodies }: { fetch_bodies?: boolean }): Promise<ToolResult> => {
    try {
      requireCapability(deps.institution, Capability.PORTAL);
      const result = await (deps.runSync ?? sync)(deps.settings(), Boolean(fetch_bodies));
      return { content: [{ type: "text", text: JSON.stringify(syncPayload(deps, result), null, 2) }], isError: false };
    } catch (error) {
      return { content: [{ type: "text", text: `Error executing tool ${TOOL_NAME}: ${(error as Error).message}` }], isError: true };
    }
  };
  server.registerTool(TOOL_NAME, { description: DESCRIPTION, inputSchema: { fetch_bodies: z.boolean().optional() } as never }, callback as never);
}

function syncPayload(deps: SyncToolDependencies, result: SyncResult): Record<string, unknown> {
  const repo = deps.openRepository();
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
