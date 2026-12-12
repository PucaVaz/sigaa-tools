/**
 * Create an explicit, unsupported provider skeleton inside a source checkout.
 * Mirrors sigaa/onboard/scaffold.py.
 *
 * The reference's registry discovers every module that defines PROFILE and
 * NAVIGATOR, so its generated file is the only edit. ESM has no package scan:
 * here the registry lists its providers, so the scaffold also adds the new
 * module to that list, in module-name order. Store-side commands and MCP tools
 * check features through core's own capability table (core may not import
 * this package), so the scaffold adds a featureless entry there too; otherwise
 * the new key would be an unknown institution to them. The generated provider inherits
 * nothing from another institution: every navigation step throws until live
 * captures establish how it works.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";

import { compareCodePoints, FileNotFoundError, pyRepr, ValueError } from "../python.js";
import { urlsplit } from "../parsers/py-url.js";

export const PROVIDERS_PATH = "packages/sigaa-client/src/institutions";
export const REGISTRY_PATH = `${PROVIDERS_PATH}/registry.ts`;
export const CORE_CAPABILITIES_PATH = "packages/core/src/domain/capabilities.ts";
const FIXTURES_PATH = "tests/fixtures";

const KEY_RE = /^[a-z][a-z0-9_]{1,31}$/;
const RESERVED: ReadonlySet<string> = new Set(["base", "registry"]);
const RESERVED_PREFIX = "auth_";
const HTTPS_DEFAULT_PORT = 443;
const MAX_PORT = 65535;
const KEY_ERROR = "institution key must be a short Python module name";
// The key becomes an `import * as <key>` binding in registry.ts (strict-mode ESM),
// where Python only needs a module path, so these extra keys are refused here.
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  "arguments", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
  "else", "enum", "eval", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in",
  "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static",
  "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);
const TOP_LEVEL_IMPORT_RE = /^import (?:type )?(?:\* as (\w+)|\{([^}]*)\})/gm;
const TOP_LEVEL_DECLARATION_RE = /^(?:export )?(?:const|let|var|function|class) (\w+)/gm;
const HOST_ERROR = "host must be a plain HTTPS origin";

const IMPORT_RE = /^import \* as ([a-z][a-z0-9_]*) from "\.\/([a-z][a-z0-9_]*)\.js";\n/gm;
const MODULES_RE = /^const MODULES = \[([^\]]*)\];$/m;
const CORE_TABLE_START = "const INSTITUTIONS: ReadonlyMap<string, InstitutionCapabilities> = new Map([\n";
const CORE_TABLE_END = "\n]);\n";

const template = (key: string, host: string) => `/**
 * ${key} provider skeleton. Every step throws until live captures establish it.
 */
import { NavigationError } from "../../../core/src/domain/errors.js";
import { InstitutionProfile, type Navigator } from "./base.js";

export const HOST = ${JSON.stringify(host)};
// Confirm with \`sigaa onboard login-probe\` before implementing login.
export const LOGON_URL = HOST + "/sigaa/logon.jsf";

export const PROFILE = new InstitutionProfile({
  key: ${JSON.stringify(key)},
  label: ${JSON.stringify(key.toUpperCase())},
  host: HOST,
  logonUrl: LOGON_URL,
  portalEntryUrl: "",
  portalActionUrl: "",
  avaUrl: "",
  curriculumEntryUrl: "",
  curriculumDataUrl: "",
  matriculaInstrucoesUrl: "",
  matriculaTurmasCurriculoUrl: "",
  authMarker: "",
  loginRedirectMarker: "",
  keyringService: ${JSON.stringify(`sigaa-${key}`)},
  slotTimes: {},
  slotMinutes: 50,
  menuLabels: {},
  capabilities: new Set(),
  provisional: true,
});

function pending(step: string): NavigationError {
  return new NavigationError(\`${key} \${step} requires live onboarding captures\`);
}

export class PendingNavigator implements Navigator {
  async login(): Promise<string> {
    throw pending("login");
  }

  looksLoggedOut(): boolean {
    throw pending("session check");
  }

  portalReached(): boolean {
    throw pending("portal check");
  }

  async portalMenuPost(): Promise<string> {
    throw pending("portal navigation");
  }

  async enterTurma(): Promise<string> {
    throw pending("class navigation");
  }

  async turmaMenuPost(): Promise<string> {
    throw pending("class menu");
  }

  async openEvent(): Promise<string> {
    throw pending("event navigation");
  }
}

export const NAVIGATOR = new PendingNavigator();
`;

function validKey(key: string): boolean {
  return KEY_RE.test(key) && !RESERVED.has(key) && !key.startsWith(RESERVED_PREFIX);
}

/** `urlsplit(host).port`, raising like Python for a port that is not a number in range. */
function portOf(hostinfo: string): number | null {
  const bracket = hostinfo.indexOf("[");
  const afterHost = bracket === -1 ? hostinfo : hostinfo.slice(hostinfo.indexOf("]", bracket) + 1 || hostinfo.length);
  const colon = afterHost.indexOf(":");
  const port = colon === -1 ? "" : afterHost.slice(colon + 1);
  if (!port) return null;
  if (!/^[0-9]+$/.test(port)) throw new ValueError(`Port could not be cast to integer value as ${pyRepr(port)}`);
  const number = Number(port);
  if (number > MAX_PORT) throw new ValueError("Port out of range 0-65535");
  return number;
}

/** Python's `_check_bracketed_netloc`, which `urlsplit` runs when the netloc has both brackets. */
function checkBracketedNetloc(netloc: string): void {
  const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
  const open = hostinfo.indexOf("[");
  let hostname: string;
  if (open !== -1) {
    if (open > 0) throw new ValueError("Invalid IPv6 URL");
    const bracketed = hostinfo.slice(open + 1);
    const close = bracketed.indexOf("]");
    hostname = close === -1 ? bracketed : bracketed.slice(0, close);
    const rest = close === -1 ? "" : bracketed.slice(close + 1);
    if (rest && !rest.startsWith(":")) throw new ValueError("Invalid IPv6 URL");
  } else {
    hostname = hostinfo.split(":")[0];
  }
  if (hostname.startsWith("v")) {
    if (!/^v[a-fA-F0-9]+\..+$/s.test(hostname)) throw new ValueError("IPvFuture address is invalid");
    return;
  }
  const version = isIP(hostname);
  if (version === 0) throw new ValueError(`${pyRepr(hostname)} does not appear to be an IPv4 or IPv6 address`);
  if (version === 4) throw new ValueError("An IPv4 address cannot be in brackets");
}

function validHost(host: string): boolean {
  const url = urlsplit(host);
  const userinfoEnd = url.netloc.lastIndexOf("@");
  const userinfo = userinfoEnd === -1 ? null : url.netloc.slice(0, userinfoEnd);
  const hostinfo = url.netloc.slice(userinfoEnd + 1);
  if (url.netloc.includes("[") && url.netloc.includes("]")) checkBracketedNetloc(url.netloc);
  const hostname = hostinfo.includes("[")
    ? hostinfo.slice(hostinfo.indexOf("[") + 1).split("]")[0]
    : hostinfo.split(":")[0];
  const colon = userinfo === null ? -1 : userinfo.indexOf(":");
  const username = userinfo === null ? null : colon === -1 ? userinfo : userinfo.slice(0, colon);
  const password = userinfo === null || colon === -1 ? null : userinfo.slice(colon + 1);
  // Python evaluates these in order and stops at the first failure, so the
  // port (which can raise) is read only when everything before it passed.
  if (url.scheme !== "https" || !hostname || (url.path !== "" && url.path !== "/")
      || url.query || url.fragment || username || password) return false;
  const port = portOf(hostinfo);
  return port === null || port === HTTPS_DEFAULT_PORT;
}

/** Names the registry module declares at top level; a provider binding must not reuse one. */
function declaredNames(registry: string): Set<string> {
  const names = new Set<string>();
  for (const [, namespace, specifiers] of registry.matchAll(TOP_LEVEL_IMPORT_RE)) {
    if (namespace) names.add(namespace);
    for (const specifier of (specifiers ?? "").split(",")) {
      const local = specifier.trim().replace(/^type /, "").split(/\s+as\s+/).at(-1);
      if (local) names.add(local);
    }
  }
  for (const [, name] of registry.matchAll(TOP_LEVEL_DECLARATION_RE)) names.add(name);
  return names;
}

/** The registry source with `key` imported and listed, both in module-name order. */
function registeredSource(registry: string, key: string): string {
  const imports = [...registry.matchAll(IMPORT_RE)];
  const modules = MODULES_RE.exec(registry);
  if (!imports.length || modules === null) throw new ValueError("the institution registry has no provider list to extend");
  const names = modules[1].split(",").map(name => name.trim()).filter(Boolean);
  if (names.includes(key) || imports.some(match => match[1] === key)) throw new ValueError("institution already exists");
  if (declaredNames(registry).has(key)) {
    throw new ValueError(`institution key ${pyRepr(key)} clashes with a name already declared in the registry`);
  }
  const following = imports.find(match => compareCodePoints(match[2], key) > 0);
  const insertAt = following ? following.index : (imports.at(-1)?.index as number) + (imports.at(-1)?.[0].length as number);
  const line = `import * as ${key} from "./${key}.js";\n`;
  const withImport = registry.slice(0, insertAt) + line + registry.slice(insertAt);
  const listed = [...names, key].sort(compareCodePoints).join(", ");
  return withImport.replace(MODULES_RE, `const MODULES = [${listed}];`);
}

/** The core capability table with a featureless, unconfirmed-schedule entry for `key` appended. */
function coreTableSource(source: string, key: string): string {
  const start = source.indexOf(CORE_TABLE_START);
  const end = start === -1 ? -1 : source.indexOf(CORE_TABLE_END, start);
  if (end === -1) throw new ValueError("the core capability table has no institution list to extend");
  if (source.slice(start, end).includes(`[${JSON.stringify(key)}, {`)) throw new ValueError("institution already exists");
  const entry = `\n  [${JSON.stringify(key)}, {\n    key: ${JSON.stringify(key)},\n    capabilities: new Set<Capability>(),\n`
    + "    slotTimes: {},\n    slotMinutes: CLASS_MINUTES,\n  }],";
  return source.slice(0, end) + entry + source.slice(end);
}

function readSource(path: string): string {
  if (!existsSync(path)) throw new FileNotFoundError(path);
  return readFileSync(path, "utf8");
}

/** Write `<key>.ts`, register it and create its fixture directory; returns the module's path. */
export function scaffold(root: string, key: string, host: string): string {
  if (!validKey(key)) throw new ValueError(KEY_ERROR);
  if (!validHost(host)) throw new ValueError(HOST_ERROR);
  if (RESERVED_WORDS.has(key)) throw new ValueError(`institution key ${pyRepr(key)} is a reserved word in TypeScript`);
  const target = join(root, PROVIDERS_PATH, `${key}.ts`);
  if (existsSync(target)) throw new ValueError("institution already exists");
  const registryPath = join(root, REGISTRY_PATH);
  const corePath = join(root, CORE_CAPABILITIES_PATH);
  // Extend both tables before writing anything, so a refused edit leaves no half-written provider.
  const registry = registeredSource(readSource(registryPath), key);
  const coreTable = coreTableSource(readSource(corePath), key);
  writeFileSync(target, template(key, host.replace(/\/+$/, "")));
  writeFileSync(registryPath, registry);
  writeFileSync(corePath, coreTable);
  const fixtures = join(root, FIXTURES_PATH, key);
  mkdirSync(fixtures, { recursive: true });
  const keep = join(fixtures, ".gitkeep");
  if (!existsSync(keep)) writeFileSync(keep, "");
  return target;
}
