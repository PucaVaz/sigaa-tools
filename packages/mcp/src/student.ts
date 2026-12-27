/**
 * The one place a tool learns whom it acts for.
 *
 * Every tool resolves its institution, store, settings and SIGAA client here.
 * Inside a tenant scope (`tenancy.ts`) they are the tenant's: its own store
 * and a client that replays its session cookie, and the server's keyring,
 * environment and store are never read. Outside a scope they are the
 * server's own account, resolved per call exactly as before.
 */
import type { SigaaClient } from "../../sigaa-client/src/client.js";
import type { SyncSettings } from "../../sigaa-client/src/services/sync.js";
import type { ClosableRepository, McpContext } from "./context.js";
import { currentTenant, type Tenant } from "./tenancy.js";
import { ToolError } from "./tool-registry.js";

/** Who a live call logs in as; `open` builds a fresh client each time. */
export interface StudentLogin {
  readonly institution: string;
  open(options?: { timeout?: number }): SigaaClient;
}

/** The institution the call acts for. */
export function studentInstitution(context: McpContext): string {
  return currentTenant()?.institution ?? context.institution();
}

/** The store the call reads and writes. */
export function openStudentRepository(context: McpContext): ClosableRepository {
  const tenant = currentTenant();
  return tenant === null ? context.openRepository() : context.openStore(tenant.dbPath);
}

/** What a sync of the call's student reads: `Settings()` locally, the tenant's store otherwise. */
export function studentSyncSettings(context: McpContext): SyncSettings {
  const tenant = currentTenant();
  return tenant === null ? context.settings() : tenantSyncSettings(tenant);
}

/** The login for live calls, or null when the server has no credentials. */
export function studentLogin(context: McpContext): StudentLogin | null {
  const tenant = currentTenant();
  if (tenant !== null) return tenantLogin(context, tenant);
  const settings = context.settings();
  const password = settings.resolvePassword();
  const username = settings.username;
  if (!username || !password) return null;
  return {
    institution: settings.institution,
    open: (options = {}) => context.createClient(username, password, { institution: settings.institution, timeout: options.timeout }),
  };
}

/**
 * A client on the tenant's own session, for a sync to run on; null outside a
 * scope, where the sync logs in from `Settings()` itself.
 */
export function tenantSyncClient(context: McpContext): SigaaClient | null {
  const tenant = currentTenant();
  return tenant === null ? null : tenantLogin(context, tenant).open();
}

/**
 * Refuse a tool that writes to the server's disk for a tenant: tenants have
 * no download directory of their own, and the server's is shared.
 */
export function refuseServerDiskForTenant(toolName: string): void {
  if (currentTenant() !== null) {
    throw new ToolError(`${toolName} is not available to a hosted tenant: it writes files to the server's disk`);
  }
}

function tenantLogin(context: McpContext, tenant: Tenant): StudentLogin {
  return {
    institution: tenant.institution,
    open: (options = {}) => context.createSessionClient(tenant.username, tenant.sessionCookie, {
      institution: tenant.institution,
      timeout: options.timeout,
    }),
  };
}

function tenantSyncSettings(tenant: Tenant): SyncSettings {
  return {
    dbPath: tenant.dbPath,
    institution: tenant.institution,
    // One exported cookie is one SIGAA session: it is never split.
    syncSessions: 1,
    requireCredentials: () => {
      throw new ToolError("a tenant syncs on its session cookie and has no password");
    },
  };
}
