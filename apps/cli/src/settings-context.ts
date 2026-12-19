import { homedir } from "node:os";
import { getInstitution } from "../../../packages/sigaa-client/src/institutions/registry.js";
import { selectKeyring } from "../../../packages/credentials/src/keyring.js";
import type { Env, KeyringBackend } from "../../../packages/credentials/src/keyring.js";
import { Settings } from "../../../packages/credentials/src/settings.js";
import type { ConfigContext } from "../../../packages/credentials/src/settings.js";
import type { ParsedValues } from "./args.js";

/** What a CLI process resolves its settings from. */
export interface ProcessConfig {
  env: Env;
  platform: string;
  home: string;
  keyring: KeyringBackend;
  /** Python logs keyring warnings to stderr through logging's last-resort handler. */
  err: (text: string) => void;
}

export function processConfig(err: (text: string) => void): ProcessConfig {
  const env = process.env;
  const platform = process.platform;
  return { env, platform, home: homedir(), keyring: selectKeyring({ env, platform }), err };
}

export function configContext(config: ProcessConfig): ConfigContext {
  return {
    env: config.env,
    platform: config.platform,
    keyring: config.keyring,
    home: config.home,
    institutions: key => getInstitution(key).profile,
    warn: message => config.err(`${message}\n`),
  };
}

function expandUser(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home}/${path.slice(2)}`;
  return path;
}

/** sigaa/cli.py `_settings`: the institution's settings with `--user` and `--db` applied. */
export function cliSettings(context: ConfigContext, global: ParsedValues, institution?: string | null): Settings {
  const settings = institution ? new Settings(context, { institution }) : new Settings(context);
  const user = global.user;
  if (typeof user === "string" && user) settings.username = user;
  const db = global.db;
  if (typeof db === "string" && db) settings.dbPath = expandUser(db, context.home);
  return settings;
}

/**
 * The last line of the traceback Python prints for an exception nothing caught
 * (e.g. `ValueError: unknown institution: 'x'`); the process then exits 1.
 */
export function uncaughtErrorLine(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message ? `${error.name}: ${error.message}` : error.name;
}
