#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { institutionCapabilities } from "../../../packages/core/src/domain/capabilities.js";
import { openStore } from "../../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../../packages/storage-sqlite/src/repository.js";
import { registerSigaaTools } from "../../../packages/mcp/src/live-tools.js";
import { selectKeyring } from "../../../packages/credentials/src/keyring.js";
import { defaultDownloadDir, defaultInstitution, defaultMode, Settings } from "../../../packages/credentials/src/settings.js";
import { SigaaClient } from "../../../packages/sigaa-client/src/client.js";
import { nodeConfigContext } from "../../../packages/sigaa-client/src/settings-context.js";
import { createSipacClient } from "../../../packages/sigaa-client/src/sipac-factory.js";

const SERVER_VERSION = "0.0.0";

function localToday() {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

async function main(): Promise<void> {
  const env = process.env;
  const platform = process.platform;
  // An unrecognized mode refuses to start, so a typo never exposes the full
  // local surface. Hosted mode withholds the disk-writing download tools.
  const mode = defaultMode(env);
  // SIGAA_INSTITUTION, else the institution `sigaa login` saved in the keyring, else the default.
  const activeInstitution = () =>
    defaultInstitution({ env, platform, keyring: selectKeyring({ env, platform }), institutions: institutionCapabilities });
  const settings = () => new Settings(nodeConfigContext(env, platform));
  const server = new McpServer({ name: `sigaa-${activeInstitution()}`, version: SERVER_VERSION });
  registerSigaaTools(server, {
    institution: activeInstitution,
    settings,
    openRepository: () => new SqliteRepository(openStore(settings().dbPath)),
    today: localToday,
    downloadDir: () => defaultDownloadDir(nodeConfigContext(env, platform)),
    createClient: (username, password, options) => new SigaaClient(username, password, options),
    createSipacClient,
  }, mode);
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(`sigaa-mcp-ts: ${(error as Error).message}`);
  process.exitCode = 1;
});
