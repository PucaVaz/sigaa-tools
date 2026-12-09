import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DEFAULT_INSTITUTION } from "../../core/src/domain/capabilities.js";
import { MissingCredentialsError } from "../../core/src/domain/errors.js";
import { defaultDbPath } from "../../storage-sqlite/src/store.js";
import type { Env, KeyringBackend } from "./keyring.js";

/**
 * Configuration: paths, server mode and credential resolution (sigaa/config.py).
 *
 * The username resolves from SIGAA_USER first, then the active account saved
 * in keyring. Passwords resolve keyring-first, environment-second. Nothing is
 * ever written to disk in plaintext by this module.
 */

export const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

export const KEYRING_ACTIVE_USERNAME = "__active_username__";
export const KEYRING_ACTIVE_INSTITUTION = "__active_institution__";
export const KEYRING_SETTINGS_SERVICE = "sigaa-tools";
export const PASSWORD_ENV = "SIGAA_PASS";
export const SESSION_ENV = "SIGAA_SESSION";
export const SYNC_SESSIONS_ENV = "SIGAA_SYNC_SESSIONS";
// Most independent logins one sync opens: by default one per class, up to this.
// Seven is the highest count measured live at UFPB (every class read correctly,
// no server slowdown); a student with more classes shares logins between them.
// The work is network waiting, so the machine barely matters: seven simultaneous
// login proofs-of-work took 0.2 s on a laptop and 0.7 s on a small VM.
export const MAX_SYNC_SESSIONS = 7;

// MCP tool surfaces. Local keeps every tool; hosted is the reduced surface for a
// shared deployment. Nothing is ever removed from the local/self-hosted build.
export const LOCAL_MODE = "local";
export const HOSTED_MODE = "hosted";
export const SERVER_MODES: readonly string[] = [LOCAL_MODE, HOSTED_MODE];

const SESSION_BUS_ENV = "DBUS_SESSION_BUS_ADDRESS";
const GROUP_OR_OTHER_WRITABLE = 0o022;
// Bytes a D-Bus address may carry literally (Python's quote(..., safe="/-_.")).
const DBUS_LITERAL_BYTE = /^[A-Za-z0-9_.~/-]$/;
const KEYRING_ADVICE = "check session D-Bus and keyring availability";

export type AuthMode = "password" | "session";

/** The slice of an institution profile that credential resolution reads. */
export interface CredentialProfile {
  key: string;
  label: string;
  keyringService: string;
  authMode: AuthMode;
  sessionCookieNames: ReadonlySet<string>;
  provisional: boolean;
}

export interface PathInfo {
  isDirectory(): boolean;
  isSocket(): boolean;
  mode: number;
  uid: number;
}

export interface SessionBusProbe {
  uid(): number;
  /** Throws when the path cannot be inspected. */
  lstat(path: string): PathInfo;
}

export interface InstitutionContext<P extends { key: string } = { key: string }> {
  /** Mutable: session bus discovery writes DBUS_SESSION_BUS_ADDRESS into it. */
  env: Env;
  platform: string;
  keyring: KeyringBackend;
  /** The registered institution for a key; throws `unknown institution: '<key>'`. */
  institutions: (key: string) => P;
  sessionBus?: SessionBusProbe;
}

export interface ConfigContext extends InstitutionContext<CredentialProfile> {
  home: string;
  /** Where keyring read failures are reported (Python logs a warning). */
  warn: (message: string) => void;
}

const nodeSessionBusProbe: SessionBusProbe = {
  uid: () => process.getuid?.() ?? -1,
  lstat: path => lstatSync(path),
};

function percentEncodePath(path: string): string {
  let encoded = "";
  for (const byte of Buffer.from(path)) {
    const char = String.fromCharCode(byte);
    encoded += DBUS_LITERAL_BYTE.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

function isPrivateBus(directoryInfo: PathInfo, busInfo: PathInfo, uid: number): boolean {
  return directoryInfo.isDirectory()
    && directoryInfo.uid === uid
    && (directoryInfo.mode & GROUP_OR_OTHER_WRITABLE) === 0
    && busInfo.isSocket()
    && busInfo.uid === uid;
}

/**
 * Discover the current user's Linux session bus before keyring initializes.
 *
 * Keep explicit addresses, including nonstandard transports, untouched.
 * Discovery only supplies an address; it never unlocks a keyring.
 */
export function ensureSessionBus(env: Env, platform: string, probe: SessionBusProbe = nodeSessionBusProbe): void {
  if (platform !== "linux" || env[SESSION_BUS_ENV] !== undefined) return;
  const uid = probe.uid();
  const runtime = env.XDG_RUNTIME_DIR;
  const candidates = runtime ? [runtime] : [];
  candidates.push(`/run/user/${uid}`);
  for (const directory of candidates) {
    if (!isAbsolute(directory)) continue;
    const bus = join(directory, "bus");
    let directoryInfo: PathInfo;
    let busInfo: PathInfo;
    try {
      directoryInfo = probe.lstat(directory);
      busInfo = probe.lstat(bus);
    } catch {
      continue;
    }
    if (!isPrivateBus(directoryInfo, busInfo, uid)) continue;
    // D-Bus addresses percent-encode bytes outside their literal alphabet.
    env[SESSION_BUS_ENV] = `unix:path=${percentEncodePath(bus)}`;
    return;
  }
}

function prepareKeyring(context: InstitutionContext<{ key: string }>): void {
  ensureSessionBus(context.env, context.platform, context.sessionBus);
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** SIGAA_INSTITUTION, else the institution saved by login, else the default. */
export function defaultInstitution(context: InstitutionContext): string {
  prepareKeyring(context);
  let key: string | null | undefined = context.env.SIGAA_INSTITUTION;
  if (!key) {
    try {
      key = context.keyring.getPassword(KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION);
    } catch {
      // An unreadable keyring means no saved institution: fall back to the default.
    }
  }
  return context.institutions(key || DEFAULT_INSTITUTION).key;
}

function expandUser(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

function institutionDbPath(context: ConfigContext, institution?: string | null): string {
  const key = context.institutions(institution || defaultInstitution(context)).key;
  return defaultDbPath(context.env, context.home, key);
}

/** Private directory used by MCP download tools (override via SIGAA_DOWNLOAD_DIR). */
export function defaultDownloadDir(context: ConfigContext): string {
  const override = context.env.SIGAA_DOWNLOAD_DIR;
  if (override) return expandUser(override, context.home);
  return join(dirname(institutionDbPath(context)), "downloads");
}

/**
 * Which tool surface the MCP server exposes (override via SIGAA_MODE).
 *
 * `local` is the default and exposes everything. `hosted` is for a shared,
 * multi-tenant deployment and drops the tools that write to the server's disk.
 * An unrecognized value raises rather than falling back, so a typo cannot start
 * a hosted process with the full surface.
 */
export function defaultMode(env: Env): string {
  const mode = (env.SIGAA_MODE ?? "").trim().toLowerCase();
  if (!mode) return LOCAL_MODE;
  if (!SERVER_MODES.includes(mode)) {
    throw new Error(`SIGAA_MODE must be one of: ${SERVER_MODES.join(", ")} (got ${pyRepr(mode)})`);
  }
  return mode;
}

/** Return the environment override or the last account saved by login. */
export function defaultUsername(context: ConfigContext, institution?: string | null): string | null {
  prepareKeyring(context);
  const username = context.env.SIGAA_USER;
  if (username) return username;
  try {
    const service = context.institutions(institution || defaultInstitution(context)).keyringService;
    return context.keyring.getPassword(service, KEYRING_ACTIVE_USERNAME) || null;
  } catch (error) {
    context.warn(`Cannot read account from OS keyring (${errorType(error)}); ${KEYRING_ADVICE}`);
    return null;
  }
}

/** Logins used by one sync (override via SIGAA_SYNC_SESSIONS; 1 is sequential). */
export function defaultSyncSessions(env: Env): number {
  const raw = env[SYNC_SESSIONS_ENV];
  if (raw === undefined) return MAX_SYNC_SESSIONS;
  const count = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(count >= 1 && count <= MAX_SYNC_SESSIONS)) {
    throw new Error(`${SYNC_SESSIONS_ENV} must be between 1 and ${MAX_SYNC_SESSIONS}`);
  }
  return count;
}

/** The environment variable that holds the secret when keyring cannot. */
export function secretEnv(profile: Pick<CredentialProfile, "authMode">): string {
  return profile.authMode === "session" ? SESSION_ENV : PASSWORD_ENV;
}

export interface SettingsOptions {
  dbPath?: string | null;
  username?: string | null;
  institution?: string | null;
  syncSessions?: number | null;
}

export class Settings {
  dbPath: string;
  username: string | null;
  institution: string;
  syncSessions: number;

  constructor(private readonly context: ConfigContext, options: SettingsOptions = {}) {
    this.institution = options.institution ?? defaultInstitution(context);
    this.syncSessions = options.syncSessions ?? defaultSyncSessions(context.env);
    this.profile();
    this.dbPath = options.dbPath ?? institutionDbPath(context, this.institution);
    this.username = options.username ?? defaultUsername(context, this.institution);
  }

  /**
   * keyring first (Keychain), then the environment fallback.
   *
   * For a `session` institution the secret is a browser session's Cookie
   * header and the fallback is SIGAA_SESSION, so a password is never sent
   * as a cookie.
   */
  resolvePassword(): string | null {
    const profile = this.profile();
    prepareKeyring(this.context);
    if (this.username) {
      try {
        const secret = this.context.keyring.getPassword(profile.keyringService, this.username);
        if (secret) return secret;
      } catch (error) {
        this.context.warn(`Cannot read password from OS keyring (${errorType(error)}); ${KEYRING_ADVICE}`);
      }
    }
    return this.context.env[secretEnv(profile)] ?? null;
  }

  /**
   * Return `[username, password]` or throw MissingCredentialsError.
   *
   * The message names what is missing and how to fix it, never a secret.
   */
  requireCredentials(): [string, string] {
    if (!this.username) {
      throw new MissingCredentialsError(
        "missing credentials: no SIGAA account configured (run `sigaa login`, or set SIGAA_USER)",
      );
    }
    const password = this.resolvePassword();
    if (!password) throw new MissingCredentialsError(this.missingSecretMessage(this.username));
    return [this.username, password];
  }

  /** Why credentials cannot be resolved, or null when they can. */
  credentialsProblem(): string | null {
    try {
      this.requireCredentials();
    } catch (error) {
      if (error instanceof MissingCredentialsError) return error.message;
      throw error;
    }
    return null;
  }

  private profile(): CredentialProfile {
    return this.context.institutions(this.institution || DEFAULT_INSTITUTION);
  }

  private missingSecretMessage(username: string): string {
    const profile = this.profile();
    const env = this.context.env;
    const secret = profile.authMode === "session" ? "session" : "password";
    let message =
      `missing credentials: no ${secret} for account ${pyRepr(username)} ` +
      `in the keyring (run \`sigaa login\`; ${secretEnv(profile)} is an optional fallback)`;
    if (profile.authMode === "session" && env[PASSWORD_ENV]) {
      message += `. ${PASSWORD_ENV} is not used for ${profile.label}: its login needs a browser sign-in`;
    }
    if (profile.authMode === "password" && env[SESSION_ENV]) {
      message += `. ${SESSION_ENV} is not used for ${profile.label}: its login takes a password`;
    }
    return message;
  }
}

/** repr() of a str: single quotes unless the text has one and no double quote. */
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes("\"") ? "\"" : "'";
  let body = "";
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (char === "\\") body += "\\\\";
    else if (char === quote) body += `\\${quote}`;
    else if (char === "\n") body += "\\n";
    else if (char === "\r") body += "\\r";
    else if (char === "\t") body += "\\t";
    else if (code < 0x20 || code === 0x7f) body += `\\x${code.toString(16).padStart(2, "0")}`;
    else body += char;
  }
  return `${quote}${body}${quote}`;
}
