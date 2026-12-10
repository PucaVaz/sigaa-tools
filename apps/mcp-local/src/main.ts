#!/usr/bin/env node
import { homedir } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { institutionCapabilities } from "../../../packages/core/src/domain/capabilities.js";
import { defaultDbPath, openStore } from "../../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../../packages/storage-sqlite/src/repository.js";
import { registerStoreTools } from "../../../packages/mcp/src/store-tools.js";
import { registerSyncTool } from "../../../packages/mcp/src/sync-tool.js";
import { getInstitution } from "../../../packages/sigaa-client/src/institutions/registry.js";
import { selectKeyring } from "../../../packages/credentials/src/keyring.js";
import { defaultInstitution, defaultMode, Settings } from "../../../packages/credentials/src/settings.js";

const SERVER_VERSION = "0.0.0";

function localToday() {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

async function main(): Promise<void> {
  const env = process.env;
  const platform = process.platform;
  // An unrecognized mode refuses to start, so a typo never exposes the full
  // local surface. Hosted mode withholds only the disk-writing download tools;
  // none is ported yet.
  defaultMode(env);
  // SIGAA_INSTITUTION, else the institution `sigaa login` saved in the keyring, else the default.
  const institution = defaultInstitution({ env, platform, keyring: selectKeyring({ env, platform }), institutions: institutionCapabilities });
  const dbPath = defaultDbPath(env, homedir(), institution);
  const server = new McpServer({ name: `sigaa-${institution}`, version: SERVER_VERSION });
  registerStoreTools(server, {
    institution,
    openRepository: () => new SqliteRepository(openStore(dbPath)),
    today: localToday,
  });
  // Registered last, like the reference's sigaa_sync.
  registerSyncTool(server, {
    institution,
    settings: () => new Settings({
      env,
      platform,
      home: homedir(),
      keyring: selectKeyring({ env, platform }),
      institutions: key => getInstitution(key).profile,
      warn: message => console.error(message),
    }),
    openRepository: () => new SqliteRepository(openStore(dbPath)),
  });
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(`sigaa-mcp-ts: ${(error as Error).message}`);
  process.exitCode = 1;
});
