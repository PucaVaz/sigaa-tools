/**
 * `login` and `init`: sigaa/cli.py `_cmd_login` / `_cmd_init` over the setup wizard.
 */
import { SigaaClient } from "../../../packages/sigaa-client/src/client.js";
import type { Settings } from "../../../packages/credentials/src/settings.js";
import type { ParsedArgs } from "./args.js";
import { cliSettings, configContext, uncaughtErrorLine } from "./settings-context.js";
import type { ProcessConfig } from "./settings-context.js";
import { KeyboardInterrupt, initCommand, promptLogin, runInit, which } from "./setup-wizard.js";
import type { InitSyncResult, SyncRunner, WizardDeps } from "./setup-wizard.js";
import { processTerminal } from "./terminal.js";

export const SETUP_COMMANDS = ["login", "init"];

const EXIT_FAILURE = 1;
const EXIT_INTERRUPTED = 130;
// Resolved at run time: the sync service is ported separately and may not exist yet.
const SYNC_MODULE = "../../../packages/sigaa-client/src/services/sync.js";

const runSync: SyncRunner = async settings => {
  const service = (await import(SYNC_MODULE)) as { sync: (settings: Settings) => Promise<InitSyncResult> };
  return service.sync(settings);
};

function systemName(platform: string): string {
  if (platform === "darwin") return "Darwin";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform;
}

function interrupted(err: (text: string) => void): number {
  err("\nsetup cancelled\n");
  return EXIT_INTERRUPTED;
}

/** Runs `login` or `init`; a Ctrl-C anywhere ends it like Python's KeyboardInterrupt handler. */
export async function runSetupCommand(parsed: ParsedArgs, settings: Settings, config: ProcessConfig, out: (text: string) => void): Promise<number> {
  const context = configContext(config);
  const io = processTerminal(out, config.err);
  const onInterrupt = () => {
    process.exitCode = interrupted(config.err);
    io.close();
    process.exit();
  };
  process.once("SIGINT", onInterrupt);
  const deps: WizardDeps = {
    context,
    io,
    clientFactory: (username, password, institution) => new SigaaClient(username, password, { institution }),
    sync: runSync,
    which: name => which(name, config.env),
    // npm puts global command shims next to the node binary, as pip does next to python.
    executable: process.execPath,
    cwd: process.cwd(),
    systemName: systemName(config.platform),
  };
  try {
    if (parsed.command === "login") {
      await promptLogin(deps, settings);
      return 0;
    }
    const institutionOption = typeof parsed.values.institution === "string" ? parsed.values.institution : undefined;
    return await initCommand({
      settings,
      institutionOption,
      env: config.env,
      settingsFor: key => cliSettings(context, parsed.global, key),
      runInit: (initial, options) => runInit(deps, initial, options),
    });
  } catch (error) {
    if (error instanceof KeyboardInterrupt) return interrupted(config.err);
    config.err(`${uncaughtErrorLine(error)}\n`);
    return EXIT_FAILURE;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    io.close();
  }
}
