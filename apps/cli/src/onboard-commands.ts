import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CaptchaError,
  LoginRejectedError,
  MissingCredentialsError,
  NavigationError,
  ParseError,
  SigaaError,
  SsoRedirectError,
  UnrecognizedPageError,
  UnsafeUrlError,
  UnsupportedFeatureError,
  WrongTurmaError,
} from "../../../packages/core/src/domain/errors.js";
import { pyJsonDumps } from "../../../packages/core/src/domain/py-json.js";
import { FileNotFoundError } from "../../../packages/core/src/domain/python.js";
import { HTTPError } from "../../../packages/sigaa-client/src/http/client.js";
import { AuthError } from "../../../packages/sigaa-client/src/http/session.js";
import { capture, ReadOnlyViolation } from "../../../packages/sigaa-client/src/onboard/capture.js";
import { CalledProcessError, check } from "../../../packages/sigaa-client/src/onboard/check.js";
import { defaultInstitution } from "../../../packages/credentials/src/settings.js";
import { getInstitution } from "../../../packages/sigaa-client/src/institutions/registry.js";
import { loginProbe } from "../../../packages/sigaa-client/src/onboard/login-probe.js";
import { probe } from "../../../packages/sigaa-client/src/onboard/probe.js";
import { report } from "../../../packages/sigaa-client/src/onboard/report.js";
import { scaffold } from "../../../packages/sigaa-client/src/onboard/scaffold.js";
import type { CommandSpec, OptionSpec, ParsedArgs } from "./args.js";
import type { LiveIo } from "./live-commands.js";
import { cliSettings, configContext, processConfig } from "./settings-context.js";

// `sigaa onboard`, from sigaa/onboard/cli.py: the same sub-commands, output,
// files and exit statuses. An exception the reference leaves uncaught ends the
// command the way its traceback does: the exception line on stderr, exit 1.

const EXIT_FAILURE = 1;
const UNRESOLVED: ReadonlySet<string> = new Set(["unrecognized", "nav_failed"]);

const value = (name: string, extra: Partial<OptionSpec> = {}): OptionSpec => ({ name, takesValue: true, ...extra });
const flag = (name: string): OptionSpec => ({ name, takesValue: false });
const JSON_FLAG = flag("--json");

const INSTITUTION = value("--institution");

export const ONBOARD_SPEC: CommandSpec = {
  name: "onboard",
  help: "private institution onboarding harness",
  options: [],
  subcommands: [
    {
      name: "login-probe", help: "fingerprint a public login form; does not log in",
      options: [INSTITUTION, value("--url", { help: "public HTTPS login page for an unregistered institution" }), JSON_FLAG],
    },
    {
      name: "capture", help: "capture private raw pages from the selected account",
      options: [INSTITUTION, value("--out", { default: "captures" }), flag("--include-matricula"), JSON_FLAG],
    },
    { name: "probe", help: "report parser status without student values", options: [value("--from", { dest: "source" }), INSTITUTION, JSON_FLAG] },
    {
      name: "init", help: "scaffold an unsupported institution provider",
      positionals: [{ name: "key" }], options: [value("--host", { required: true })],
    },
    {
      name: "check", help: "scan private data, run tests and lint, check probe",
      options: [
        value("--from", { dest: "source", required: true }),
        value("--explanations", { help: "JSON feature-to-explanation mapping" }), JSON_FLAG,
        value("--base", { help: "Git ref for scanning committed changes (default: origin/main)" }),
      ],
    },
    { name: "report", help: "write compatibility documentation and a PR body", options: [value("--from", { dest: "source", required: true })] },
  ],
};

// The exceptions the reference defines in sigaa/errors.py; its traceback names
// them with their module.
const SIGAA_ERRORS: ReadonlySet<unknown> = new Set([
  SigaaError, MissingCredentialsError, LoginRejectedError, CaptchaError, ParseError, UnsupportedFeatureError,
  UnsafeUrlError, UnrecognizedPageError, NavigationError, WrongTurmaError, SsoRedirectError,
]);

/** The name Python's traceback gives an exception class: module-qualified unless it is a builtin. */
function pythonExceptionName(error: Error): string {
  if (error instanceof ReadOnlyViolation) return `sigaa.onboard.capture.${error.name}`;
  if (error instanceof AuthError) return `sigaa.http.${error.name}`;
  if (error instanceof CalledProcessError) return `subprocess.${error.name}`;
  if (error instanceof HTTPError) return `httpx.${error.name}`;
  if (SIGAA_ERRORS.has(error.constructor)) return `sigaa.errors.${error.name}`;
  return error.name;
}

/** The last line(s) of the traceback Python prints for an exception nothing caught. */
function uncaughtExceptionLine(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const name = pythonExceptionName(error);
  return error.message ? `${name}: ${error.message}` : name;
}

type Handler = (parsed: ParsedArgs, io: LiveIo) => number | Promise<number>;

function settingsFor(parsed: ParsedArgs, io: LiveIo) {
  return cliSettings(configContext(processConfig(io.err)), parsed.global, parsed.values.institution as string | undefined);
}

function printProbe(directory: string, io: LiveIo): number {
  const result = probe(directory);
  io.out(`${pyJsonDumps(result, { indent: 2 })}\n`);
  return Number(result.features.some(row => UNRESOLVED.has(row.status)));
}

const runLoginProbe: Handler = async (parsed, io) => {
  const key = (parsed.values.institution as string | undefined) || defaultInstitution(configContext(processConfig(io.err)));
  const { result, recognized } = await loginProbe(getInstitution(key).profile, parsed.values.url as string | undefined);
  io.out(`${pyJsonDumps(result, { indent: 2 })}\n`);
  return recognized ? 0 : EXIT_FAILURE;
};

const runCapture: Handler = async (parsed, io) => {
  const [directory, manifest] = await capture(settingsFor(parsed, io), {
    output: parsed.values.out as string,
    includeMatricula: Boolean(parsed.values.include_matricula),
  });
  const statuses = manifest.entries.map(entry => entry.status);
  const result = {
    directory,
    captured: statuses.filter(status => status === "captured").length,
    nav_failed: statuses.filter(status => status === "nav_failed").length,
  };
  io.out(`${pyJsonDumps(result, { indent: 2 })}\n`);
  return result.nav_failed ? EXIT_FAILURE : 0;
};

const runProbe: Handler = async (parsed, io) => {
  let directory = parsed.values.source as string | undefined;
  // Offline probing reads only the capture, so it must not resolve local
  // credentials or the active institution; a live probe builds them itself.
  if (directory === undefined) [directory] = await capture(settingsFor(parsed, io));
  return printProbe(directory, io);
};

const runInit: Handler = (parsed, io) => {
  io.out(`${scaffold(resolve("."), parsed.values.key as string, parsed.values.host as string)}\n`);
  return 0;
};

function readExplanations(path: string | undefined): unknown {
  if (!path) return null;
  if (!existsSync(path)) throw new FileNotFoundError(path);
  return JSON.parse(readFileSync(path, "utf8"));
}

const runCheck: Handler = (parsed, io) => {
  const explanations = readExplanations(parsed.values.explanations as string | undefined);
  const result = check(resolve("."), parsed.values.source as string, explanations, (parsed.values.base as string | undefined) ?? null);
  io.out(`${pyJsonDumps(result, { indent: 2 })}\n`);
  return result.ok ? 0 : EXIT_FAILURE;
};

const runReport: Handler = (parsed, io) => {
  const [path, body] = report(parsed.values.source as string, resolve("."));
  io.out(`Wrote ${path}\n\n${body}\n`);
  return 0;
};

const HANDLERS: Readonly<Record<string, Handler>> = {
  "login-probe": runLoginProbe,
  capture: runCapture,
  probe: runProbe,
  init: runInit,
  check: runCheck,
  report: runReport,
};

/** Exit status, or null when no sub-command was given (main prints help). */
export function runOnboard(parsed: ParsedArgs, io: LiveIo, _program: string): Promise<number> | null {
  const sub = parsed.subcommand;
  if (!sub) return null;
  const handler = HANDLERS[sub];
  return Promise.resolve()
    .then(() => handler(parsed, io))
    .catch((error: unknown) => {
      io.err(`${uncaughtExceptionLine(error)}\n`);
      return EXIT_FAILURE;
    });
}
