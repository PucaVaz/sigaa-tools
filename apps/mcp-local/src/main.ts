#!/usr/bin/env node
import { homedir } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_INSTITUTION, institutionCapabilities } from "../../../packages/core/src/domain/capabilities.js";
import { defaultDbPath, openStore } from "../../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../../packages/storage-sqlite/src/repository.js";
import { registerStoreTools } from "../../../packages/mcp/src/store-tools.js";

const LOCAL_MODE = "local";
const HOSTED_MODE = "hosted";
const SERVER_MODES = [LOCAL_MODE, HOSTED_MODE];
const SERVER_VERSION = "0.0.0";

/** An unrecognized mode refuses to start, so a typo never exposes the full local surface. */
function serverMode(): string {
  const mode = (process.env.SIGAA_MODE ?? "").trim().toLowerCase();
  if (!mode) return LOCAL_MODE;
  if (!SERVER_MODES.includes(mode)) throw new Error(`SIGAA_MODE must be one of: ${SERVER_MODES.join(", ")} (got '${mode}')`);
  return mode;
}

function localToday() {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

async function main(): Promise<void> {
  // Hosted mode withholds only the disk-writing download tools; none is ported yet.
  serverMode();
  // Keyring-selected institutions arrive with the credentials adapter.
  const institution = institutionCapabilities(process.env.SIGAA_INSTITUTION || DEFAULT_INSTITUTION).key;
  const dbPath = defaultDbPath(process.env, homedir(), institution);
  const server = new McpServer({ name: `sigaa-${institution}`, version: SERVER_VERSION });
  registerStoreTools(server, {
    institution,
    openRepository: () => new SqliteRepository(openStore(dbPath)),
    today: localToday,
  });
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(`sigaa-mcp-ts: ${(error as Error).message}`);
  process.exitCode = 1;
});
