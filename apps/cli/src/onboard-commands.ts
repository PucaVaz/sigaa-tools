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
const JSON_FLAG: OptionSpec = { name: "--json", takesValue: false };

const NOT_PORTED_SUBCOMMANDS = ["login-probe", "capture", "init", "check"];

export const ONBOARD_SPEC: CommandSpec = {
  name: "onboard",
  help: "private institution onboarding harness",
  options: [],
  subcommands: [
    ...NOT_PORTED_SUBCOMMANDS.map(name => ({ name, help: "(not ported to TypeScript yet)", options: [], passthrough: true })),
    { name: "probe", help: "report parser status without student values", options: [value("--from", { dest: "source" }), value("--institution"), JSON_FLAG] },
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
