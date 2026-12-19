import { resolve } from "node:path";
import { pyJsonDumps } from "../../../packages/core/src/domain/py-json.js";
import { probe } from "../../../packages/sigaa-client/src/onboard/probe.js";
import { report } from "../../../packages/sigaa-client/src/onboard/report.js";
import type { CommandSpec, OptionSpec, ParsedArgs } from "./args.js";
import type { LiveIo } from "./live-commands.js";

// `sigaa onboard`, from sigaa/onboard/cli.py. The offline sub-commands (probe
// and report over a local capture directory) are ported; the ones that reach a
// live institution, scaffold a Python provider or run the reference's test
// gate fail explicitly instead of doing nothing.

const EXIT_USAGE = 2;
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

/** Exit status, or null when no sub-command was given (main prints help). */
export function runOnboard(parsed: ParsedArgs, io: LiveIo, program: string): number | null {
  const sub = parsed.subcommand;
  if (!sub) return null;
  const source = parsed.values.source as string | undefined;
  if (sub === "probe" && source !== undefined) {
    const result = probe(source);
    io.out(`${pyJsonDumps(result, { indent: 2 })}\n`);
    return Number(result.features.some(row => UNRESOLVED.has(row.status)));
  }
  if (sub === "report" && source !== undefined) {
    const [path, body] = report(source, resolve("."));
    io.out(`Wrote ${path}\n\n${body}\n`);
    return 0;
  }
  const what = sub === "probe" ? "onboard probe without --from (a live capture)" : `onboard ${sub}`;
  io.err(`${program}: ${what} is not ported to TypeScript yet; use the Python \`sigaa\`\n`);
  return EXIT_USAGE;
}
