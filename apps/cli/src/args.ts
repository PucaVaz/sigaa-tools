// A small argparse-compatible parser: global options before the command,
// command options after it, `--opt value` or `--opt=value`, unique-prefix
// abbreviations, choices, and exit status 2 for every usage error.

export interface OptionSpec {
  name: string;
  /** Attribute the value lands in; defaults to the name without dashes. */
  dest?: string;
  takesValue: boolean;
  choices?: readonly string[];
  help?: string;
}

export interface CommandSpec {
  name: string;
  help: string;
  options: OptionSpec[];
  /** Skip option parsing: the command is recognized but handled elsewhere. */
  passthrough?: boolean;
}

export type ParsedValues = Record<string, string | boolean | undefined>;

export interface ParsedArgs {
  global: ParsedValues;
  command: string | null;
  values: ParsedValues;
  help: boolean;
}

export class UsageError extends Error {}

const HELP_FLAGS = new Set(["-h", "--help"]);

export function parseCommandLine(argv: string[], globalOptions: OptionSpec[], commands: CommandSpec[]): ParsedArgs {
  const global: ParsedValues = {};
  let index = consumeOptions(argv, 0, globalOptions, global, true);
  if (global.help) return { global, command: null, values: {}, help: true };
  if (index >= argv.length) return { global, command: null, values: {}, help: false };

  const name = argv[index];
  const command = commands.find(candidate => candidate.name === name);
  if (!command) {
    const choices = commands.map(candidate => `'${candidate.name}'`).join(", ");
    throw new UsageError(`argument command: invalid choice: '${name}' (choose from ${choices})`);
  }
  const values: ParsedValues = {};
  if (command.passthrough) return { global, command: command.name, values, help: false };
  index = consumeOptions(argv, index + 1, command.options, values, false);
  if (index < argv.length) throw new UsageError(`unrecognized arguments: ${argv.slice(index).join(" ")}`);
  return { global, command: command.name, values, help: Boolean(values.help) };
}

function consumeOptions(argv: string[], start: number, options: OptionSpec[], into: ParsedValues, stopAtPositional: boolean): number {
  let index = start;
  while (index < argv.length) {
    const token = argv[index];
    if (HELP_FLAGS.has(token)) {
      into.help = true;
      index++;
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      if (stopAtPositional) return index;
      throw new UsageError(`unrecognized arguments: ${argv.slice(index).join(" ")}`);
    }
    const [flag, inline] = splitInline(token);
    const option = matchOption(flag, options);
    const dest = option.dest ?? option.name.replace(/^-+/, "").replace(/-/g, "_");
    if (!option.takesValue) {
      if (inline !== undefined) throw new UsageError(`argument ${option.name}: ignored explicit argument '${inline}'`);
      into[dest] = true;
      index++;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && next !== "-")) {
        throw new UsageError(`argument ${option.name}: expected one argument`);
      }
      value = next;
      index++;
    }
    if (option.choices && !option.choices.includes(value)) {
      const choices = option.choices.map(choice => `'${choice}'`).join(", ");
      throw new UsageError(`argument ${option.name}: invalid choice: '${value}' (choose from ${choices})`);
    }
    into[dest] = value;
    index++;
  }
  return index;
}

function splitInline(token: string): [string, string | undefined] {
  const equals = token.indexOf("=");
  return equals === -1 ? [token, undefined] : [token.slice(0, equals), token.slice(equals + 1)];
}

function matchOption(flag: string, options: OptionSpec[]): OptionSpec {
  const exact = options.find(option => option.name === flag);
  if (exact) return exact;
  const prefixed = flag.startsWith("--") ? options.filter(option => option.name.startsWith(flag)) : [];
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) {
    throw new UsageError(`ambiguous option: ${flag} could match ${prefixed.map(option => option.name).join(", ")}`);
  }
  throw new UsageError(`unrecognized arguments: ${flag}`);
}

export function usage(program: string, globalOptions: OptionSpec[], commands: CommandSpec[]): string {
  const globals = globalOptions.map(option => `[${option.name}${option.takesValue ? ` ${option.name.slice(2).toUpperCase()}` : ""}]`).join(" ");
  return `usage: ${program} [-h] ${globals} {${commands.map(command => command.name).join(",")}} ...`;
}

export function help(program: string, globalOptions: OptionSpec[], commands: CommandSpec[]): string {
  const lines = [usage(program, globalOptions, commands), "", "commands:"];
  for (const command of commands) lines.push(`  ${command.name.padEnd(20)} ${command.help}`);
  return lines.join("\n");
}
