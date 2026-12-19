// A small argparse-compatible parser: global options before the command,
// command options after it, `--opt value` or `--opt=value`, unique-prefix
// abbreviations, choices, `type=int`, `nargs="+"`, required options,
// positionals, one level of sub-commands, mutually exclusive groups, and exit
// status 2 for every usage error.

export interface OptionSpec {
  name: string;
  /** Attribute the value lands in; defaults to the name without dashes. */
  dest?: string;
  takesValue: boolean;
  choices?: readonly string[];
  help?: string;
  /** argparse `type=int`. */
  type?: "int";
  /** argparse `nargs="+"`: one or more values, collected in a list. */
  nargs?: "+";
  required?: boolean;
  default?: string | number | boolean;
}

export interface PositionalSpec {
  name: string;
  dest?: string;
}

export interface ExclusiveGroup {
  /** Option names, as declared. */
  options: string[];
  required: boolean;
}

export interface CommandSpec {
  name: string;
  help: string;
  options: OptionSpec[];
  /** Skip option parsing: the command is recognized but handled elsewhere. */
  passthrough?: boolean;
  positionals?: PositionalSpec[];
  exclusive?: ExclusiveGroup[];
  /** A command whose first argument names one of these. */
  subcommands?: CommandSpec[];
}

export type ParsedValue = string | boolean | number | string[] | undefined;
export type ParsedValues = Record<string, ParsedValue>;

export interface ParsedArgs {
  global: ParsedValues;
  command: string | null;
  /** The sub-command of a command with sub-commands, or null when none was given. */
  subcommand?: string | null;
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
  if (command.subcommands) {
    const subName = argv[index + 1];
    if (subName === undefined) return { global, command: command.name, subcommand: null, values, help: false };
    if (HELP_FLAGS.has(subName)) return { global, command: command.name, subcommand: null, values, help: true };
    const sub = command.subcommands.find(candidate => candidate.name === subName);
    if (!sub) {
      const choices = command.subcommands.map(candidate => `'${candidate.name}'`).join(", ");
      throw new UsageError(`argument ${command.name}_command: invalid choice: '${subName}' (choose from ${choices})`);
    }
    const subValues = sub.passthrough ? {} : parseCommandArguments(argv, index + 2, sub);
    return { global, command: command.name, subcommand: sub.name, values: subValues, help: Boolean(subValues.help) };
  }
  const parsed = parseCommandArguments(argv, index + 1, command);
  return { global, command: command.name, values: parsed, help: Boolean(parsed.help) };
}

function destOf(option: OptionSpec): string {
  return option.dest ?? option.name.replace(/^-+/, "").replace(/-/g, "_");
}

function parseCommandArguments(argv: string[], start: number, command: CommandSpec): ParsedValues {
  const values: ParsedValues = {};
  const positionals: string[] = [];
  consumeOptions(argv, start, command.options, values, false, positionals);
  if (values.help) return values;
  const expected = command.positionals ?? [];
  if (positionals.length > expected.length) {
    throw new UsageError(`unrecognized arguments: ${positionals.slice(expected.length).join(" ")}`);
  }
  expected.forEach((positional, position) => {
    if (position < positionals.length) values[positional.dest ?? positional.name] = positionals[position];
  });
  for (const group of command.exclusive ?? []) {
    const present = group.options.filter(name => values[destOf(matchOption(name, command.options))] !== undefined);
    if (present.length > 1) throw new UsageError(`argument ${present[1]}: not allowed with argument ${present[0]}`);
    if (group.required && present.length === 0) {
      throw new UsageError(`one of the arguments ${group.options.join(" ")} is required`);
    }
  }
  const missing = [
    ...command.options.filter(option => option.required && values[destOf(option)] === undefined).map(option => option.name),
    ...expected.slice(positionals.length).map(positional => positional.name),
  ];
  if (missing.length) throw new UsageError(`the following arguments are required: ${missing.join(", ")}`);
  for (const option of command.options) {
    if (option.default !== undefined && values[destOf(option)] === undefined) values[destOf(option)] = option.default;
  }
  return values;
}

// argparse reads "-5" or "-.5" as a value, not an option, when no option looks like a negative number.
const NEGATIVE_NUMBER = /^-\d+$|^-\d*\.\d+$/;

function isOptionLike(token: string): boolean {
  return token.startsWith("-") && token !== "-" && !NEGATIVE_NUMBER.test(token);
}

// Python's int(): surrounding whitespace, a sign and single underscores between digits.
const PYTHON_INT = /^\s*[+-]?\d+(?:_\d+)*\s*$/;

function convert(option: OptionSpec, value: string): string | number {
  if (option.type !== "int") return value;
  if (!PYTHON_INT.test(value)) throw new UsageError(`argument ${option.name}: invalid int value: '${value}'`);
  return Number(value.trim().replace(/_/g, ""));
}

function consumeOptions(
  argv: string[],
  start: number,
  options: OptionSpec[],
  into: ParsedValues,
  stopAtPositional: boolean,
  positionals?: string[],
): number {
  let index = start;
  while (index < argv.length) {
    const token = argv[index];
    if (HELP_FLAGS.has(token)) {
      into.help = true;
      index++;
      continue;
    }
    if (!isOptionLike(token)) {
      if (stopAtPositional) return index;
      if (positionals) {
        positionals.push(token);
        index++;
        continue;
      }
      throw new UsageError(`unrecognized arguments: ${argv.slice(index).join(" ")}`);
    }
    const [flag, inline] = splitInline(token);
    const option = matchOption(flag, options);
    const dest = destOf(option);
    if (!option.takesValue) {
      if (inline !== undefined) throw new UsageError(`argument ${option.name}: ignored explicit argument '${inline}'`);
      into[dest] = true;
      index++;
      continue;
    }
    if (option.nargs === "+") {
      const collected = inline === undefined ? [] : [inline];
      while (index + 1 < argv.length && !isOptionLike(argv[index + 1])) collected.push(argv[++index]);
      if (!collected.length) throw new UsageError(`argument ${option.name}: expected at least one argument`);
      into[dest] = collected;
      index++;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || isOptionLike(next)) {
        throw new UsageError(`argument ${option.name}: expected one argument`);
      }
      value = next;
      index++;
    }
    if (option.choices && !option.choices.includes(value)) {
      const choices = option.choices.map(choice => `'${choice}'`).join(", ");
      throw new UsageError(`argument ${option.name}: invalid choice: '${value}' (choose from ${choices})`);
    }
    into[dest] = convert(option, value);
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
