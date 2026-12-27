/**
 * The student a hosted MCP call acts for.
 *
 * A local install serves one student, resolved from the keyring or the
 * environment by `Settings`. A hosted deployment serves many from one
 * process: its auth layer resolves each call to a `Tenant` and runs the call
 * inside `runAsTenant`, so every store read and every SIGAA request of every
 * tool uses that student's own database and session, never the server's
 * keyring, environment or store. Outside a scope nothing changes.
 *
 * The scope is an AsyncLocalStorage, so it follows the call through every
 * await. Enter it where the caller's identity is known (around the
 * transport's request handling), not in code that runs after the request.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

import { ValueError } from "../../core/src/domain/python.js";
import { parseCookieHeader } from "../../sigaa-client/src/institutions/auth-session.js";
import { getInstitution } from "../../sigaa-client/src/institutions/registry.js";

export interface TenantFields {
  /** The student's SIGAA login. */
  readonly username: string;
  /** Institution key (`ufpb`, ...). */
  readonly institution: string;
  /** The tenant's own SQLite store; never shared with another tenant. */
  readonly dbPath: string;
  /** A SIGAA Cookie header from `SigaaClient.exportSessionCookie()`. */
  readonly sessionCookie: string;
}

function requireText(name: string, value: unknown): string {
  if (typeof value !== "string" || !value) throw new ValueError(`tenant ${name} is required`);
  return value;
}

/** One student of a hosted deployment. Immutable; the cookie never shows in its views. */
export class Tenant {
  readonly username: string;
  readonly institution: string;
  readonly dbPath: string;
  // A live SIGAA credential, in a true private field: String(), JSON,
  // util.inspect and Object.keys never see it, so it cannot reach a log line.
  readonly #sessionCookie: string;

  constructor(fields: TenantFields) {
    this.username = requireText("username", fields.username);
    this.institution = getInstitution(requireText("institution", fields.institution)).profile.key;
    this.dbPath = requireText("dbPath", fields.dbPath);
    // Refused here, with a message that never quotes the header.
    parseCookieHeader(fields.sessionCookie);
    this.#sessionCookie = fields.sessionCookie;
    Object.freeze(this);
  }

  /** The SIGAA Cookie header; pass it only to `SigaaClient.fromSessionCookie`. */
  get sessionCookie(): string {
    return this.#sessionCookie;
  }

  toString(): string {
    return `Tenant(username=${this.username}, institution=${this.institution}, dbPath=${this.dbPath})`;
  }

  toJSON(): Omit<TenantFields, "sessionCookie"> {
    return { username: this.username, institution: this.institution, dbPath: this.dbPath };
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

const scope = new AsyncLocalStorage<Tenant>();

/** Run `call` (and everything it awaits) on behalf of `tenant`. */
export function runAsTenant<T>(tenant: Tenant, call: () => T): T {
  if (!(tenant instanceof Tenant)) throw new ValueError("runAsTenant needs a Tenant");
  return scope.run(tenant, call);
}

/** The tenant of the running call, or null on a single-student install. */
export function currentTenant(): Tenant | null {
  return scope.getStore() ?? null;
}
