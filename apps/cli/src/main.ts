#!/usr/bin/env node
import { Capability, requireCapability } from "../../../packages/core/src/domain/capabilities.js";
import { UnsupportedFeatureError } from "../../../packages/core/src/domain/errors.js";
import { openStore } from "../../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../../packages/storage-sqlite/src/repository.js";
import { pythonJsonDumps } from "../../../packages/storage-sqlite/src/python-json.js";
import { cliSettings, configContext, processConfig, uncaughtErrorLine } from "./settings-context.js";
import { runSetupCommand, SETUP_COMMANDS } from "./login-commands.js";
import { help, parseCommandLine, usage, UsageError } from "./args.js";
import type { CommandSpec, OptionSpec, ParsedArgs, ParsedValues } from "./args.js";
import * as store from "./store-commands.js";
import * as live from "./sync-commands.js";
import { LIVE_COMMANDS, runLiveCommand, runMaterialsDownload } from "./live-commands.js";
import { ONBOARD_SPEC, runOnboard } from "./onboard-commands.js";
import type { StoreCommand } from "./store-commands.js";

const PROGRAM = "sigaa-ts";
const EXIT_USAGE = 2;
const EXIT_FAILURE = 1;

const flag = (name: string, dest?: string): OptionSpec => ({ name, dest, takesValue: false });
const value = (name: string, dest?: string, choices?: readonly string[]): OptionSpec => ({ name, dest, takesValue: true, choices });
const JSON_FLAG = flag("--json");

const GLOBAL_OPTIONS: OptionSpec[] = [value("--user"), value("--db")];

interface PortedCommand {
  spec: CommandSpec;
  capability: Capability | null;
  run: StoreCommand;
}

const PORTED: PortedCommand[] = [
  { spec: { name: "classes", help: "list classes from the store", options: [flag("--schedule"), flag("--professors"), value("--professor"), JSON_FLAG] }, capability: Capability.PORTAL, run: store.classes },
  { spec: { name: "grades", help: "list grades from the store", options: [value("--semester"), value("--class", "klass"), JSON_FLAG] }, capability: Capability.GRADES, run: store.grades },
  { spec: { name: "deadlines", help: "list assessment/task deadlines from the store", options: [value("--class", "klass"), JSON_FLAG] }, capability: Capability.PORTAL, run: store.deadlines },
  { spec: { name: "ics", help: "export classes + deadlines as an .ics calendar", options: [value("--out")] }, capability: Capability.CALENDAR, run: store.ics },
  { spec: { name: "news", help: "list news from the store", options: [value("--class", "klass"), flag("--unread"), flag("--mark-seen"), JSON_FLAG] }, capability: Capability.NEWS, run: store.news },
  { spec: { name: "materials", help: "list class materials from the store", options: [value("--class", "klass"), value("--kind", undefined, ["file", "link"]), value("--download"), flag("--download-all"), value("--dir"), JSON_FLAG] }, capability: Capability.MATERIALS, run: store.materials },
  { spec: { name: "whatsnew", help: "everything unseen: news, materials, deadlines, grades", options: [flag("--mark-seen"), JSON_FLAG] }, capability: null, run: store.whatsnew },
];

interface LiveCommandEntry {
  spec: CommandSpec;
  validate?: (values: ParsedValues) => void;
  run: live.LiveCommand;
}

const LIVE: LiveCommandEntry[] = [
  { spec: { name: "sync", help: "fetch SIGAA and persist new news", options: live.SYNC_OPTIONS }, run: live.syncCommand },
  { spec: { name: "watch", help: "sync and emit change events (for cron, systemd, notification bridges)", options: live.WATCH_OPTIONS }, validate: live.validateWatchValues, run: live.watchCommand },
];

// Reference commands that have no TypeScript port yet: named so they fail
// explicitly instead of looking like typos or succeeding with nothing.
const NOT_PORTED: string[] = [];

const SETUP_SPECS: CommandSpec[] = [
  { name: "login", help: "store password in keychain and verify", options: [value("--institution")] },
  { name: "init", help: "interactive first-run setup wizard", options: [value("--institution")] },
];

function commandSpecs(): CommandSpec[] {
  return [
    ...SETUP_SPECS,
    ...PORTED.map(command => command.spec),
    ...LIVE.map(command => command.spec),
    ...LIVE_COMMANDS.map(command => command.spec),
    ONBOARD_SPEC,
    ...NOT_PORTED.map(name => ({ name, help: "(not ported to TypeScript yet)", options: [], passthrough: true })),
  ];
}

function localToday() {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

async function runLive(command: LiveCommandEntry, global: ParsedValues, values: ParsedValues, out: (text: string) => void, err: (text: string) => void): Promise<number> {
  let settings;
  try {
    settings = cliSettings(configContext(processConfig(err)), global);
  } catch (error) {
    err(`${uncaughtErrorLine(error)}\n`);
    return EXIT_FAILURE;
  }
  const interrupt = live.sigintInterrupt();
  let code: number;
  try {
    code = await command.run({ settings, values, out, err, interrupted: interrupt.promise });
  } finally {
    interrupt.dispose();
  }
  // A Ctrl-C can leave a sync's sockets or the sleep timer open; once the
  // output is flushed, nothing else is left to do.
  if (interrupt.fired()) process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
  return code;
}

function main(argv: string[]): number | Promise<number> {
  const specs = commandSpecs();
  const out = (text: string) => process.stdout.write(text);
  const err = (text: string) => process.stderr.write(text);
  let parsed: ParsedArgs;
  try {
    parsed = parseCommandLine(argv, GLOBAL_OPTIONS, specs);
    if (!parsed.help) LIVE.find(candidate => candidate.spec.name === parsed.command)?.validate?.(parsed.values);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`${usage(PROGRAM, GLOBAL_OPTIONS, specs)}\n${PROGRAM}: error: ${error.message}\n`);
    return EXIT_USAGE;
  }
  if (parsed.help) {
    out(`${help(PROGRAM, GLOBAL_OPTIONS, specs)}\n`);
    return 0;
  }
  if (parsed.command && NOT_PORTED.includes(parsed.command)) {
    err(`${PROGRAM}: command '${parsed.command}' is not ported to TypeScript yet; use the Python \`sigaa\`\n`);
    return EXIT_USAGE;
  }
  const liveCommand = LIVE.find(candidate => candidate.spec.name === parsed.command);
  if (liveCommand) return runLive(liveCommand, parsed.global, parsed.values, out, err);
  if (parsed.command === ONBOARD_SPEC.name) {
    const code = runOnboard(parsed, { out, err }, PROGRAM);
    if (code !== null) return code;
    out(`${help(PROGRAM, GLOBAL_OPTIONS, specs)}\n`);
    return EXIT_FAILURE;
  }
  const networked = LIVE_COMMANDS.find(candidate => candidate.spec.name === parsed.command);
  if (networked) {
    return runLiveCommand(networked, parsed, { out, err }).then(code => {
      if (code !== null) return code;
      out(`${help(PROGRAM, GLOBAL_OPTIONS, specs)}\n`);
      return EXIT_FAILURE;
    });
  }
  const command = PORTED.find(candidate => candidate.spec.name === parsed.command);
  if (!command && !SETUP_COMMANDS.includes(parsed.command ?? "")) {
    out(`${help(PROGRAM, GLOBAL_OPTIONS, specs)}\n`);
    return EXIT_FAILURE;
  }

  const config = processConfig(err);
  let settings;
  try {
    settings = cliSettings(configContext(config), parsed.global, parsed.values.institution as string | undefined);
  } catch (error) {
    err(`${uncaughtErrorLine(error)}\n`);
    return EXIT_FAILURE;
  }
  if (!command) return runSetupCommand(parsed, settings, config, out);
  const { institution, dbPath } = settings;

  try {
    if (command.capability) requireCapability(institution, command.capability);
    if (command.spec.name === "materials" && (parsed.values.download || parsed.values.download_all)) {
      return runMaterialsDownload(parsed, { out, err });
    }
    const repo = new SqliteRepository(openStore(dbPath));
    try {
      return command.run({ repo, values: parsed.values, institution, today: localToday(), out, err });
    } finally {
      repo.close();
    }
  } catch (error) {
    if (error instanceof UnsupportedFeatureError) {
      if (parsed.values.json) out(`${pythonJsonDumps({ error: error.message, status: "unsupported" })}\n`);
      else err(`${error.message}\n`);
      return EXIT_FAILURE;
    }
    err(`${PROGRAM}: unable to use the local store: ${(error as Error).message}\n`);
    return EXIT_FAILURE;
  }
}

Promise.resolve()
  .then(() => main(process.argv.slice(2)))
  .then(code => { process.exitCode = code; }, (error: unknown) => {
    // Python ends in a traceback; its last line is the part worth reproducing.
    process.stderr.write(`${uncaughtErrorLine(error)}\n`);
    process.exitCode = EXIT_FAILURE;
  });
