import { institutionCapabilities } from "../../core/src/domain/capabilities.js";
import type { CalendarDate } from "../../core/src/features/ics.js";
import { selectKeyring } from "../../credentials/src/keyring.js";
import { defaultDownloadDir, defaultInstitution, Settings } from "../../credentials/src/settings.js";
import { SigaaClient } from "../../sigaa-client/src/client.js";
import { nodeConfigContext } from "../../sigaa-client/src/settings-context.js";
import { createSipacClient } from "../../sigaa-client/src/sipac-factory.js";
import { SqliteRepository } from "../../storage-sqlite/src/repository.js";
import { openStore } from "../../storage-sqlite/src/store.js";
import type { McpContext } from "./context.js";

function localToday(): CalendarDate {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

/**
 * The context `sigaa-mcp` runs on: this machine's keyring account and
 * environment, the SQLite store and real SIGAA/SIPAC clients. A hosted
 * embedding registers the tools on the same context and enters a tenant
 * scope per call (`tenancy.ts`).
 */
export function nodeMcpContext(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): McpContext {
  // SIGAA_INSTITUTION, else the institution `sigaa login` saved in the keyring, else the default.
  const institution = () =>
    defaultInstitution({ env, platform, keyring: selectKeyring({ env, platform }), institutions: institutionCapabilities });
  const settings = () => new Settings(nodeConfigContext(env, platform));
  const openAt = (dbPath: string) => new SqliteRepository(openStore(dbPath));
  return {
    institution,
    settings,
    openRepository: () => openAt(settings().dbPath),
    openStore: openAt,
    today: localToday,
    downloadDir: () => defaultDownloadDir(nodeConfigContext(env, platform)),
    createClient: (username, password, options) => new SigaaClient(username, password, options),
    createSessionClient: (username, cookieHeader, options) => SigaaClient.fromSessionCookie(username, cookieHeader, options),
    createSipacClient,
  };
}
