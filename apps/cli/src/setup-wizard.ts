/**
 * Interactive first-run setup and generated config helpers (sigaa/setup_wizard.py).
 *
 * Every side channel is injected (terminal, keyring, SIGAA client, sync, PATH
 * lookup, working directory) so the wizard runs unchanged against fakes.
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_INSTITUTION } from "../../../packages/core/src/domain/capabilities.js";
import { LoginRejectedError, MissingCredentialsError } from "../../../packages/core/src/domain/errors.js";
import type { Student } from "../../../packages/core/src/domain/models.js";
import { pyRepr, ValueError } from "../../../packages/core/src/domain/python.js";
import type { Env } from "../../../packages/credentials/src/keyring.js";
import {
  KEYRING_ACTIVE_INSTITUTION,
  KEYRING_ACTIVE_USERNAME,
  KEYRING_SETTINGS_SERVICE,
  Settings,
  ensureSessionBus,
  secretEnv,
} from "../../../packages/credentials/src/settings.js";
import type { ConfigContext, CredentialProfile } from "../../../packages/credentials/src/settings.js";
import { pyStrip } from "../../../packages/sigaa-client/src/html/soup.js";
import { allInstitutions } from "../../../packages/sigaa-client/src/institutions/registry.js";

/** Python's KeyboardInterrupt: not an Exception, so "catch everything" handlers let it through. */
export class KeyboardInterrupt extends Error {
  constructor() {
    super("");
    this.name = "KeyboardInterrupt";
  }
}

/** Python's EOFError, raised when input runs out. */
export class EOFError extends Error {
  constructor(message = "") {
    super(message);
    this.name = "EOFError";
  }
}

export interface WizardIO {
  /** Python `input()`: the prompt goes to stdout. */
  input(prompt: string): Promise<string>;
  /** Python `getpass.getpass()`: never echoes what is typed. */
  getpass(prompt: string): Promise<string>;
  out(text: string): void;
  err(text: string): void;
}

export interface LoginClient {
  getStudent(): Promise<Student>;
  close(): void;
}

export type ClientFactory = (username: string | null, password: string | null, institution: string | null | undefined) => LoginClient;

/** The fields of the reference SyncResult the wizard reads. */
export interface InitSyncResult {
  ok: boolean;
  error: string | null;
  turma_count: number;
  new_items: readonly unknown[];
}

export type SyncRunner = (settings: Settings) => Promise<InitSyncResult>;

export interface ScriptLookup {
  /** shutil.which */
  which: (name: string) => string | null;
  /** The running interpreter (Python's sys.executable): console scripts sit next to it. */
  executable: string;
  platform?: string;
}

export interface WizardDeps extends ScriptLookup {
  context: ConfigContext;
  io: WizardIO;
  clientFactory: ClientFactory;
  sync: SyncRunner;
  cwd: string;
  /** platform.system(): "Darwin", "Linux", "Windows". */
  systemName: string;
}

export interface LoginResult {
  name: string;
  matricula: string;
  password_stored: boolean;
  storage_message: string;
  password: string;
}

export interface InitOptions {
  /** Enables the institution picker; pass it only when the institution was not chosen explicitly. */
  settingsFor?: (key: string) => Settings;
}

// npm package npx resolves the MCP server from; it ships the `sigaa-mcp` bin.
export const NPM_PACKAGE = "sigaa-tools";

const INCORRECT_CREDENTIALS = "incorrect username or password. check credentials and try again.";
const NETWORK_FAILURE = "network error. check your internet connection and try again.";
const CREDENTIAL_HINTS = ["unauthorized", "401", "login"];
const NETWORK_HINTS = ["connection", "network", "timeout"];
const YES_ANSWERS = new Set(["y", "yes", "s", "sim"]);
const LAUNCHD_LABEL = "ai.sigaa.sync";
const PYTHON_INT = /^[+-]?[0-9]+(?:_[0-9]+)*$/;
// shlex.quote leaves a word alone when it has only these characters (re.ASCII \w).
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

function profileOf(context: ConfigContext, key?: string | null): CredentialProfile {
  return context.institutions(key || DEFAULT_INSTITUTION);
}

function exceptionText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `int(text)` for the ASCII forms Python accepts, else null. */
function pythonInt(text: string): number | null {
  return PYTHON_INT.test(text) ? Number(text.replaceAll("_", "")) : null;
}

export async function selectInstitution(io: WizardIO, options: { default?: string | null } = {}) {
  const institutions = allInstitutions().map(provider => provider.profile).filter(profile => !profile.provisional);
  const found = institutions.findIndex(profile => profile.key === options.default);
  const fallback = found === -1 ? 0 : found;
  io.out("Institution:\n");
  institutions.forEach((institution, index) => io.out(`  ${index + 1}. ${institution.label}\n`));
  const answer = pyStrip(await io.input(`Choose institution [${fallback + 1}]: `));
  if (!answer) return institutions[fallback];
  const choice = pythonInt(answer);
  // Python indexing: 0 and negative choices count from the end of the list.
  const index = choice === null ? Number.NaN : choice - 1 < 0 ? institutions.length + choice - 1 : choice - 1;
  const selected = Number.isInteger(index) ? institutions[index] : undefined;
  if (selected === undefined) {
    io.out(`Unknown choice ${pyRepr(answer)}; using ${institutions[fallback].label}.\n`);
    return institutions[fallback];
  }
  return selected;
}

function loginFailure(error: unknown, context: ConfigContext, institution?: string | null): ValueError {
  if (error instanceof LoginRejectedError || error instanceof MissingCredentialsError) {
    // An imported session has no password to get wrong; keep the reason.
    if (profileOf(context, institution).authMode === "session") return new ValueError(error.message, { cause: error });
    return new ValueError(INCORRECT_CREDENTIALS, { cause: error });
  }
  const message = exceptionText(error).toLowerCase();
  if (CREDENTIAL_HINTS.some(hint => message.includes(hint))) return new ValueError(INCORRECT_CREDENTIALS, { cause: error });
  if (NETWORK_HINTS.some(hint => message.includes(hint))) return new ValueError(NETWORK_FAILURE, { cause: error });
  return new ValueError(`login failed: ${exceptionText(error)}`, { cause: error });
}

async function fetchStudent(deps: WizardDeps, username: string, password: string, institution?: string | null): Promise<Student> {
  try {
    const client = deps.clientFactory(username, password, institution);
    try {
      return await client.getStudent();
    } finally {
      client.close();
    }
  } catch (error) {
    if (error instanceof KeyboardInterrupt) throw error;
    throw loginFailure(error, deps.context, institution);
  }
}

export async function verifyAndStoreLogin(
  deps: WizardDeps,
  username: string,
  password: string,
  options: { institution?: string | null } = {},
): Promise<LoginResult> {
  const { institution } = options;
  const student = await fetchStudent(deps, username, password, institution);
  const { context } = deps;
  const profile = profileOf(context, institution);
  const secretKind = profile.authMode === "session" ? "session" : "password";
  let passwordStored = true;
  let storageMessage = `${secretKind} stored in keyring`;
  ensureSessionBus(context.env, context.platform, context.sessionBus);
  try {
    context.keyring.setPassword(profile.keyringService, username, password);
    context.keyring.setPassword(profile.keyringService, KEYRING_ACTIVE_USERNAME, username);
    context.keyring.setPassword(KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, profile.key);
  } catch {
    passwordStored = false;
    storageMessage = `keyring unavailable; set SIGAA_USER and ${secretEnv(profile)} in your shell`;
  }
  return { name: student.name, matricula: student.matricula, password_stored: passwordStored, storage_message: storageMessage, password };
}

export async function promptLogin(deps: WizardDeps, settings: Settings): Promise<LoginResult> {
  const { io } = deps;
  if (!settings.username) settings.username = pyStrip(await io.input("SIGAA username: "));
  let password: string;
  if (profileOf(deps.context, settings.institution).authMode === "session") {
    // A captcha guards the login: the student logs in with a browser; we store
    // the SIGAA session's Cookie header in place of a password.
    io.out("Log in to SIGAA in your browser, then copy the request's whole Cookie value\n");
    io.out("(DevTools > Network > any SIGAA page > Request Headers > Cookie). Keep every\n");
    io.out("cookie in it: the Application tab can miss ones SIGAA needs.\n");
    io.out("Use a private window and close it without signing out: signing out\n");
    io.out("ends the session this tool reuses.\n");
    password = pyStrip(await io.getpass("SIGAA Cookie header: "));
  } else {
    password = await io.getpass("SIGAA password: ");
  }
  const result = await verifyAndStoreLogin(deps, settings.username, password, { institution: settings.institution });
  io.out(`login ok: ${result.name} (${result.matricula}) - ${result.storage_message}\n`);
  return result;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return !statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** shutil.which on POSIX. */
export function which(name: string, env: Env): string | null {
  if (name.includes("/")) return isExecutableFile(name) ? name : null;
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory || ".", name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Path(p).resolve(): symlinks resolved when the path exists, made absolute otherwise. */
function resolvePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function resolveScript(name: string, lookup: ScriptLookup): string {
  const found = lookup.which(name);
  if (found) return found;
  const suffix = (lookup.platform ?? process.platform) === "win32" && !name.endsWith(".exe") ? ".exe" : "";
  return join(dirname(resolvePath(lookup.executable)), `${name}${suffix}`);
}

export interface McpServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Return an MCP server entry, preferring a portable `npx` invocation.
 *
 * Pass `username` only when keyring cannot store the active account; the
 * server otherwise reads it back itself, keeping the config free of personal
 * data so it can be committed alongside the project.
 */
export function buildMcpServer(options: { username?: string | null; institution?: string | null }, lookup: ScriptLookup): McpServer {
  const server: McpServer = lookup.which("npx")
    ? { command: "npx", args: ["-y", "--package", NPM_PACKAGE, "sigaa-mcp"] }
    : { command: resolveScript("sigaa-mcp", lookup) };
  const env: Record<string, string> = {};
  if (options.username) env.SIGAA_USER = options.username;
  if (options.institution) env.SIGAA_INSTITUTION = options.institution;
  if (Object.keys(env).length) server.env = env;
  return server;
}

function expandUser(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

export function mergeMcpConfig(path: string, server: McpServer | Record<string, unknown>, home: string): boolean {
  const target = expandUser(path, home);
  const data: Record<string, unknown> = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : {};
  if (!("mcpServers" in data)) data.mcpServers = {};
  const servers = data.mcpServers as Record<string, unknown>;
  const changed = !isDeepStrictEqual(servers.sigaa, server);
  servers.sigaa = server;
  mkdirSync(dirname(target), { recursive: true });
  // json.dumps(data, ensure_ascii=False, indent=2) has this layout for JSON data.
  writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return changed;
}

/** xml.sax.saxutils.escape */
function xmlEscape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll(">", "&gt;").replaceAll("<", "&lt;");
}

/** shlex.quote */
function shellQuote(text: string): string {
  if (!text) return "''";
  if (SHELL_SAFE.test(text)) return text;
  return `'${text.replaceAll("'", "'\"'\"'")}'`;
}

export interface ScheduleOptions {
  /** Absolute node: launchd and cron run with a PATH where `#!/usr/bin/env node` finds none. */
  nodeCmd: string;
  sigaaCmd: string;
  username: string;
  institution?: string | null;
}

export function buildLaunchdPlist({ nodeCmd, sigaaCmd, username, institution }: ScheduleOptions): string {
  const institutionXml = institution ? `<key>SIGAA_INSTITUTION</key><string>${xmlEscape(institution)}</string>` : "";
  return (
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" +
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\"\n" +
    "  \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n" +
    "<plist version=\"1.0\"><dict>\n" +
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>\n` +
    "  <key>ProgramArguments</key>\n" +
    "  <array>\n" +
    `    <string>${xmlEscape(nodeCmd)}</string>\n` +
    `    <string>${xmlEscape(sigaaCmd)}</string>\n` +
    "    <string>sync</string>\n" +
    "  </array>\n" +
    "  <key>EnvironmentVariables</key>\n" +
    `  <dict><key>SIGAA_USER</key><string>${xmlEscape(username)}</string>${institutionXml}</dict>\n` +
    "  <key>StartInterval</key><integer>1800</integer>\n" +
    "</dict></plist>\n"
  );
}

export function buildCronLine({ nodeCmd, sigaaCmd, username, institution }: ScheduleOptions): string {
  const selection = institution ? ` SIGAA_INSTITUTION=${shellQuote(institution)}` : "";
  return `*/30 * * * * SIGAA_USER=${shellQuote(username)}${selection} ${shellQuote(nodeCmd)} ${shellQuote(sigaaCmd)} sync`;
}

export function writeEnvTemplate(context: ConfigContext, path: string, options: { username: string; institution?: string | null }): void {
  const profile = profileOf(context, options.institution);
  const placeholder = profile.authMode === "session" ? "cookie-header" : "password";
  writeFileSync(
    expandUser(path, context.home),
    `SIGAA_USER=${options.username}\n${secretEnv(profile)}=replace-with-your-${placeholder}\n`,
    "utf8",
  );
}

async function confirm(io: WizardIO, prompt: string): Promise<boolean> {
  return YES_ANSWERS.has(pyStrip(await io.input(prompt)).toLowerCase());
}

async function promptLoginUntilOk(deps: WizardDeps, settings: Settings): Promise<LoginResult | null> {
  for (;;) {
    try {
      return await promptLogin(deps, settings);
    } catch (error) {
      if (error instanceof KeyboardInterrupt) throw error;
      deps.io.err(`login failed: ${exceptionText(error)}\n`);
      if (!(await confirm(deps.io, "Try again? [y/N]: "))) return null;
    }
  }
}

/** Settings for the first sync: the secret just verified, not a keyring read. */
function syncSettings(context: ConfigContext, settings: Settings, login: LoginResult): Settings {
  class InitSettings extends Settings {
    override resolvePassword(): string | null {
      return login.password;
    }
  }
  return new InitSettings(context, { dbPath: settings.dbPath, username: settings.username, institution: settings.institution });
}

function writeSchedule(deps: WizardDeps, username: string, institution: string): void {
  const { io, context } = deps;
  const sigaaCmd = resolveScript("sigaa", deps);
  const nodeCmd = deps.executable;
  if (deps.systemName === "Darwin") {
    const plistPath = join(context.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, buildLaunchdPlist({ nodeCmd, sigaaCmd, username, institution }), "utf8");
    io.out(`wrote ${plistPath}\n`);
    io.out(`load it with: launchctl load ${plistPath}\n`);
    return;
  }
  io.out("Add this cron entry:\n");
  io.out(`${buildCronLine({ nodeCmd, sigaaCmd, username, institution })}\n`);
  io.out(`The secret must come from keyring or ${secretEnv(profileOf(context, institution))}.\n`);
}

function printCheatsheet(io: WizardIO): void {
  io.out("\nNext commands:\n");
  io.out("  sigaa whatsnew\n");
  io.out("  sigaa classes --schedule\n");
  io.out("  sigaa news --unread\n");
  io.out("  sigaa sync\n");
}

/** Run the wizard. */
export async function runInit(deps: WizardDeps, initial: Settings, options: InitOptions = {}): Promise<number> {
  const { io, context } = deps;
  let settings = initial;
  io.out("sigaa init\n");
  let institution: CredentialProfile;
  if (options.settingsFor === undefined) {
    institution = profileOf(context, settings.institution);
  } else {
    institution = await selectInstitution(io, { default: settings.institution });
    if (institution.key !== settings.institution) settings = options.settingsFor(institution.key);
  }
  io.out(`Using ${institution.label}.\n`);

  const login = await promptLoginUntilOk(deps, settings);
  if (login === null) return 1;

  io.out("Running first sync...\n");
  const result = await deps.sync(syncSettings(context, settings, login));
  if (!result.ok) {
    io.err(`sync failed: ${result.error ?? "None"}\n`);
    return 1;
  }
  io.out(`synced ${result.turma_count} classes, ${result.new_items.length} news\n`);

  const username = settings.username || "";
  if (!login.password_stored) {
    const secret = secretEnv(institution);
    io.out("Keyring is unavailable on this machine.\n");
    io.out(`Set ${secret} in your environment before running network commands.\n`);
    if (await confirm(io, "Write a .env template without the secret? [y/N]: ")) {
      writeEnvTemplate(context, join(deps.cwd, ".env"), { username, institution: institution.key });
      io.out(`wrote .env template; fill ${secret} yourself and keep it private\n`);
    }
  }

  if (await confirm(io, "Wire MCP for Claude Code in .mcp.json? [y/N]: ")) {
    const defaultMcp = join(deps.cwd, ".mcp.json");
    const answer = pyStrip(await io.input(`MCP config path [${defaultMcp}]: `));
    const mcpPath = answer ? expandUser(answer, context.home) : defaultMcp;
    // The active account comes back from keyring, so only pin it in the
    // config when keyring could not store it.
    const server = buildMcpServer({ username: login.password_stored ? null : username, institution: settings.institution }, deps);
    mergeMcpConfig(resolve(deps.cwd, mcpPath), server, context.home);
    io.out(`wrote MCP server config to ${mcpPath}\n`);
  }

  if (await confirm(io, "Install scheduled sync? [y/N]: ")) writeSchedule(deps, username, settings.institution);

  printCheatsheet(io);
  return 0;
}

export interface InitCommandOptions {
  settings: Settings;
  institutionOption: string | undefined;
  env: Env;
  settingsFor: (key: string) => Settings;
  runInit: (settings: Settings, options?: InitOptions) => Promise<number>;
}

/** sigaa/cli.py `_cmd_init`: the picker only when no institution was chosen explicitly. */
export async function initCommand({ settings, institutionOption, env, settingsFor, runInit: run }: InitCommandOptions): Promise<number> {
  if (institutionOption || env.SIGAA_INSTITUTION) return run(settings);
  return run(settings, { settingsFor });
}
