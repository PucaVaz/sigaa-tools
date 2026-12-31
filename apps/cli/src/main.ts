#!/usr/bin/env node
import { Capability, requireCapability } from "../../../packages/core/src/domain/capabilities.js";
import { UnsupportedFeatureError } from "../../../packages/core/src/domain/errors.js";
import { openStore } from "../../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../../packages/storage-sqlite/src/repository.js";
import { pythonJsonDumps } from "../../../packages/storage-sqlite/src/python-json.js";
import { cliSettings, configContext, processConfig, uncaughtErrorLine } from "./settings-context.js";
import { runSetupCommand, SETUP_COMMANDS } from "./login-commands.js";
import { formatProgramHelp, parseCommandLine, ParserExit, terminalColumns } from "./args.js";
import type { CommandSpec, OptionSpec, ParsedArgs, ParsedValues, ProgramSpec } from "./args.js";
import * as store from "./store-commands.js";
import * as live from "./sync-commands.js";
import { LIVE_COMMANDS, runLiveCommand, runMaterialsDownload } from "./live-commands.js";
import { TS_ONLY_COMMANDS } from "./ts-only-commands.js";
import { ONBOARD_SPEC, runOnboard } from "./onboard-commands.js";
import type { StoreCommand } from "./store-commands.js";

const PROGRAM = "sigaa";
const EXIT_FAILURE = 1;

const DESCRIPTION = "SIGAA client";

const flag = (name: string, help?: string): OptionSpec => ({ name, takesValue: false, help });
const value = (name: string, extra: Partial<OptionSpec> = {}): OptionSpec => ({ name, takesValue: true, ...extra });
const JSON_FLAG = flag("--json");
const CLASS_FILTER = value("--class", { dest: "klass", help: "filter by class code" });

const GLOBAL_OPTIONS: OptionSpec[] = [value("--user", { help: "override SIGAA username" }), value("--db", { help: "override SQLite path" })];

// sigaa/cli.py's add_parser order, which `-h` lists and invalid-choice errors name.
const COMMAND_ORDER = [
  "login", "init", "sync", "classes", "grades", "curriculum", "cra", "extensao", "selecao-extensao", "sipac",
  "deadlines", "ics", "matricula", "historico", "declaracao-vinculo", "atestado-matricula", "news", "materials",
  "attendance", "plan", "classmates", "messages", "enviar-tarefa", "whatsnew", "watch", "onboard",
];

interface PortedCommand {
  spec: CommandSpec;
  capability: Capability | null;
  run: StoreCommand;
}

const PORTED: PortedCommand[] = [
  {
    spec: {
      name: "classes", help: "list classes from the store",
      options: [
        flag("--schedule", "decode schedule codes"), flag("--professors", "show each class's teachers"),
        value("--professor", { help: "only classes taught by a teacher whose name contains this text" }), JSON_FLAG,
      ],
    },
    capability: Capability.PORTAL, run: store.classes,
  },
  {
    spec: {
      name: "grades", help: "list grades from the store",
      options: [
        value("--semester", { help: "filter by semester, e.g. 2025.1" }),
        value("--class", { dest: "klass", help: "show one class's per-turma grade breakdown" }), JSON_FLAG,
      ],
    },
    capability: Capability.GRADES, run: store.grades,
  },
  { spec: { name: "deadlines", help: "list assessment/task deadlines from the store", options: [CLASS_FILTER, JSON_FLAG] }, capability: Capability.PORTAL, run: store.deadlines },
  { spec: { name: "ics", help: "export classes + deadlines as an .ics calendar", options: [value("--out", { help: "output file (default: stdout)" })] }, capability: Capability.CALENDAR, run: store.ics },
  { spec: { name: "news", help: "list news from the store", options: [CLASS_FILTER, flag("--unread"), flag("--mark-seen"), JSON_FLAG] }, capability: Capability.NEWS, run: store.news },
  {
    spec: {
      name: "materials", help: "list class materials; download with --download/--download-all",
      options: [
        CLASS_FILTER, value("--kind", { choices: ["file", "link"], help: "filter by kind" }),
        value("--download", { metavar: "ID", help: "download one material by id (networked)" }),
        flag("--download-all", "download all file materials (networked)"),
        value("--dir", { default: ".", help: "output directory for downloads (default: .)" }), JSON_FLAG,
      ],
    },
    capability: Capability.MATERIALS, run: store.materials,
  },
  { spec: { name: "whatsnew", help: "everything unseen: news, materials, deadlines, grades", options: [flag("--mark-seen", "clear items after showing them"), JSON_FLAG] }, capability: null, run: store.whatsnew },
];

interface LiveCommandEntry {
  spec: CommandSpec;
  run: live.LiveCommand;
}

const LIVE: LiveCommandEntry[] = [
  { spec: { name: "sync", help: "fetch SIGAA and persist new news", description: live.SYNC_DESCRIPTION, options: live.SYNC_OPTIONS }, run: live.syncCommand },
  {
    spec: {
      name: "watch", help: "sync and emit change events (for cron, systemd, notification bridges)",
      description: live.WATCH_DESCRIPTION, options: live.WATCH_OPTIONS, exclusive: live.WATCH_EXCLUSIVE,
    },
    run: live.watchCommand,
  },
];

const INSTITUTION_OPTION = value("--institution", { help: "institution key" });
const SETUP_SPECS: CommandSpec[] = [
  { name: "login", help: "store password in keychain and verify", options: [INSTITUTION_OPTION] },
  { name: "init", help: "interactive first-run setup wizard", options: [INSTITUTION_OPTION] },
];

function program(): ProgramSpec {
  const commands = [
    ...SETUP_SPECS,
    ...PORTED.map(command => command.spec),
    ...LIVE.map(command => command.spec),
    ...LIVE_COMMANDS.map(command => command.spec),
    ...TS_ONLY_COMMANDS.map(command => command.spec),
    ONBOARD_SPEC,
  ].sort((left, right) => COMMAND_ORDER.indexOf(left.name) - COMMAND_ORDER.indexOf(right.name));
  return { prog: PROGRAM, description: DESCRIPTION, options: GLOBAL_OPTIONS, commands };
}

/** argparse wraps help to shutil.get_terminal_size(), which asks stdout even for errors printed to stderr. */
function helpColumns(): number {
  return terminalColumns(process.env.COLUMNS, process.stdout.isTTY ? process.stdout.columns : undefined);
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
  const spec = program();
  const columns = helpColumns();
  const out = (text: string) => process.stdout.write(text);
  const err = (text: string) => process.stderr.write(text);
  // `parser.print_help()`, which the reference prints when no command ran.
  const printHelp = () => out(formatProgramHelp(spec, columns));
  let parsed: ParsedArgs;
  try {
    parsed = parseCommandLine(argv, spec, columns);
  } catch (error) {
    if (!(error instanceof ParserExit)) throw error;
    out(error.stdout);
    err(error.stderr);
    return error.status;
  }
  const liveCommand = LIVE.find(candidate => candidate.spec.name === parsed.command);
  if (liveCommand) return runLive(liveCommand, parsed.global, parsed.values, out, err);
  if (parsed.command === ONBOARD_SPEC.name) {
    const code = runOnboard(parsed, { out, err }, PROGRAM);
    if (code !== null) return code;
    printHelp();
    return EXIT_FAILURE;
  }
  const networked = [...LIVE_COMMANDS, ...TS_ONLY_COMMANDS].find(candidate => candidate.spec.name === parsed.command);
  if (networked) {
    return runLiveCommand(networked, parsed, { out, err }).then(code => {
      if (code !== null) return code;
      printHelp();
      return EXIT_FAILURE;
    });
  }
  const command = PORTED.find(candidate => candidate.spec.name === parsed.command);
  if (!command && !SETUP_COMMANDS.includes(parsed.command ?? "")) {
    printHelp();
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
