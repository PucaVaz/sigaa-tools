import type { Repository } from "../../core/src/ports/repository.js";
import type { CalendarDate } from "../../core/src/features/ics.js";
import type { Settings } from "../../credentials/src/settings.js";
import type { SigaaClient, SigaaClientOptions } from "../../sigaa-client/src/client.js";
import type { SipacClient } from "../../sigaa-client/src/sipac.js";

export interface ClosableRepository extends Repository {
  close(): void;
}

/**
 * What a tool call reads from its environment.
 *
 * The reference resolves Settings, the active institution and the store on
 * every call (`Settings()`, `default_institution()`, `_repo()`), so a login
 * or SIGAA_INSTITUTION change between calls is seen without a restart; every
 * member here is called per tool call for the same reason.
 *
 * These are the server's own account and configuration. Tools do not call
 * the account members directly: they go through `student.ts`, which answers
 * for the tenant in scope (`tenancy.ts`) and falls back to these otherwise.
 */
export interface McpContext {
  institution(): string;
  settings(): Settings;
  /** The store at Settings().db_path. */
  openRepository(): ClosableRepository;
  /** The store at an explicit path (a tenant's own). */
  openStore(dbPath: string): ClosableRepository;
  today(): CalendarDate;
  /** default_download_dir(). */
  downloadDir(): string;
  createClient(username: string, password: string, options: SigaaClientOptions): SigaaClient;
  /** A client that only replays an exported session (`SigaaClient.fromSessionCookie`). */
  createSessionClient(username: string, cookieHeader: string, options: SigaaClientOptions): SigaaClient;
  createSipacClient(): SipacClient;
}
