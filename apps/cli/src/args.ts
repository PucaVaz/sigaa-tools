// A port of the parts of Python 3.13's argparse that `sigaa` uses, so parsing,
// `-h`, usage errors and their exit statuses match the reference byte for
// byte: store / store_true / help / sub-parser actions, `nargs="+"`, `type`,
// `choices`, required options and positionals, mutually exclusive groups,
// unique-prefix abbreviations, `--opt=value`, and HelpFormatter's wrapping.
// The algorithms follow argparse's own (the O/A pattern matching in
// `_parse_known_args`, `_format_usage`, `_format_action`) rather than a
// re-derivation, because the observable details live in their corner cases.
import { pyRepr } from "../../../packages/core/src/domain/python.js";
import { codePointLength, fill, wrap } from "./textwrap.js";

/** argparse `type=`: `convert` raises ArgumentTypeError, or any other error for "invalid <name> value". */
export interface TypeSpec {
  name: string;
  convert: (raw: string) => string | number;
}

export interface OptionSpec {
  name: string;
  /** Attribute the value lands in; defaults to the name without dashes. */
  dest?: string;
  takesValue: boolean;
  choices?: readonly string[];
  help?: string;
  metavar?: string;
  /** argparse `type=int`, or another conversion. */
  type?: "int" | TypeSpec;
  /** argparse `nargs="+"`: one or more values, collected in a list. */
  nargs?: "+";
  required?: boolean;
  default?: string | number | boolean;
}

export interface PositionalSpec {
  name: string;
  dest?: string;
  help?: string;
}

export interface ExclusiveGroup {
  /** Option names, as declared; declared next to each other, in this order. */
  options: string[];
  required: boolean;
}

export interface CommandSpec {
  name: string;
  help: string;
  /** argparse `description=`, shown under the usage in `-h`. */
  description?: string;
  /** Options and positionals are added in this order, after `-h`. */
  options: OptionSpec[];
  positionals?: PositionalSpec[];
  exclusive?: ExclusiveGroup[];
  /** A command whose first argument names one of these. */
  subcommands?: CommandSpec[];
}

export interface ProgramSpec {
  prog: string;
  description?: string;
  options: OptionSpec[];
  commands: CommandSpec[];
}

export type ParsedValue = string | boolean | number | string[] | undefined;
export type ParsedValues = Record<string, ParsedValue>;

export interface ParsedArgs {
  global: ParsedValues;
  command: string | null;
  /** The sub-command of a command with sub-commands, or null when none was given. */
  subcommand?: string | null;
  values: ParsedValues;
}

/** A usage error raised outside the parser; reported as `argument ...` like argparse's. */
export class UsageError extends Error {}

/** argparse's ArgumentTypeError: a `type` callable's own message. */
export class ArgumentTypeError extends Error {}

/** argparse's `parser.exit()`: what to print and the status to exit with. */
export class ParserExit extends Error {
  constructor(readonly status: number, readonly stdout: string, readonly stderr: string) {
    super(`argparse exit ${status}`);
  }
}

const EXIT_USAGE = 2;
const PREFIX = "-";
const HELP_TEXT = "show this help message and exit";
const DEFAULT_COLUMNS = 80;
// HelpFormatter(width=columns - 2, indent_increment=2, max_help_position=24).
const RIGHT_MARGIN = 2;
const INDENT_INCREMENT = 2;
const MAX_HELP_POSITION = 24;
const MIN_TEXT_WIDTH = 11;
const SHORT_PROG_FRACTION = 0.75;
const NEGATIVE_NUMBER = /^-\d+$|^-\d*\.\d+$/;
// Python's int(): surrounding whitespace, a sign and single underscores between digits.
const PYTHON_INT = /^\s*[+-]?\d+(?:_\d+)*\s*$/;
const PYTHON_INT_SEPARATORS = /[\s_]/g;
const ASCII_WHITESPACE_RUN = /[ \t\n\r\x0b\x0c]+/g;
const LONG_BREAK = /\n\n\n+/g;

const INT_TYPE: TypeSpec = {
  name: "int",
  convert: raw => {
    if (!PYTHON_INT.test(raw)) throw new Error(`invalid literal for int() with base 10: ${pyRepr(raw)}`);
    return Number(raw.replace(PYTHON_INT_SEPARATORS, ""));
  },
};

/**
 * shutil.get_terminal_size().columns: COLUMNS when it is a positive integer,
 * else the size of a terminal stdout, else 80.
 */
export function terminalColumns(columnsVariable: string | undefined, stdoutColumns: number | undefined): number {
  if (columnsVariable !== undefined && PYTHON_INT.test(columnsVariable)) {
    const columns = Number(columnsVariable.replace(PYTHON_INT_SEPARATORS, ""));
    if (columns > 0) return columns;
  }
  return stdoutColumns || DEFAULT_COLUMNS;
}

// ------------------------------------------------------------------ actions

type Nargs = null | 0 | "+" | "A...";
type ActionKind = "store" | "store_true" | "help" | "parsers";

interface Action {
  kind: ActionKind;
  optionStrings: string[];
  /** null is argparse's SUPPRESS: nothing lands in the namespace. */
  dest: string | null;
  nargs: Nargs;
  choices: readonly string[] | null;
  required: boolean;
  default: ParsedValue;
  help: string | null;
  metavar: string | null;
  type: TypeSpec | null;
  parsers?: Map<string, Parser>;
  /** `_ChoicesPseudoAction`s: one help row per sub-command. */
  choiceRows?: Action[];
}

interface MutexGroup {
  actions: Action[];
  required: boolean;
}

class ArgumentError extends Error {
  constructor(readonly argumentName: string | null, message: string) {
    super(message);
  }

  toString(): string {
    return this.argumentName === null ? this.message : `argument ${this.argumentName}: ${this.message}`;
  }
}

function actionName(action: Action | null): string | null {
  if (action === null) return null;
  if (action.optionStrings.length) return action.optionStrings.join("/");
  if (action.metavar !== null) return action.metavar;
  if (action.dest !== null) return action.dest;
  if (action.choices?.length) return `{${action.choices.join(",")}}`;
  return null;
}

function baseAction(kind: ActionKind, optionStrings: string[], dest: string | null): Action {
  return {
    kind, optionStrings, dest, nargs: null, choices: null, required: false, default: undefined,
    help: null, metavar: null, type: null,
  };
}

function optionAction(spec: OptionSpec): Action {
  const dest = spec.dest ?? spec.name.replace(/^-+/, "").replace(/-/g, "_");
  if (!spec.takesValue) {
    return { ...baseAction("store_true", [spec.name], dest), nargs: 0, default: false, help: spec.help ?? null, required: Boolean(spec.required) };
  }
  return {
    ...baseAction("store", [spec.name], dest),
    nargs: spec.nargs ?? null,
    choices: spec.choices ?? null,
    required: Boolean(spec.required),
    default: spec.default,
    help: spec.help ?? null,
    metavar: spec.metavar ?? null,
    type: spec.type === "int" ? INT_TYPE : spec.type ?? null,
  };
}

function positionalAction(spec: PositionalSpec): Action {
  return { ...baseAction("store", [], spec.dest ?? spec.name), required: true, help: spec.help ?? null };
}

// ------------------------------------------------------------------- parser

type Namespace = Map<string, ParsedValue>;
type OptionTuple = [action: Action | null, optionString: string, separator: string | null, explicitArgument: string | null];

class Parser {
  readonly actions: Action[] = [];
  readonly positionals: Action[] = [];
  readonly optionals: Action[] = [];
  readonly groups: MutexGroup[] = [];
  readonly optionStringActions = new Map<string, Action>();

  constructor(readonly prog: string, readonly description: string | null, readonly columns: number) {
    this.add({ ...baseAction("help", ["-h", "--help"], null), nargs: 0, help: HELP_TEXT });
  }

  add(action: Action): Action {
    this.actions.push(action);
    (action.optionStrings.length ? this.optionals : this.positionals).push(action);
    for (const option of action.optionStrings) this.optionStringActions.set(option, action);
    return action;
  }

  // --------------------------------------------------------- parse_args

  parseArgs(args: string[]): Namespace {
    const [namespace, extras] = this.parseKnownArgs(args);
    if (extras.length) this.error(`unrecognized arguments: ${extras.join(" ")}`);
    return namespace;
  }

  /** `parse_known_args`: argparse errors exit through this parser's `error()`. */
  parseKnownArgs(args: string[]): [Namespace, string[]] {
    const namespace: Namespace = new Map();
    for (const action of this.actions) {
      if (action.dest !== null && !namespace.has(action.dest)) namespace.set(action.dest, action.default);
    }
    try {
      return this.parseKnown(args, namespace);
    } catch (error) {
      if (error instanceof ArgumentError) this.error(error.toString());
      throw error;
    }
  }

  error(message: string): never {
    throw new ParserExit(EXIT_USAGE, "", `${this.formatUsage()}${this.prog}: error: ${message}\n`);
  }

  private parseKnown(argStrings: string[], namespace: Namespace): [Namespace, string[]] {
    const conflicts = new Map<Action, Action[]>();
    for (const group of this.groups) {
      group.actions.forEach((action, index) => {
        const list = conflicts.get(action) ?? [];
        list.push(...group.actions.slice(0, index), ...group.actions.slice(index + 1));
        conflicts.set(action, list);
      });
    }

    const optionIndices = new Map<number, OptionTuple[]>();
    let pattern = "";
    for (let index = 0; index < argStrings.length; index++) {
      if (argStrings[index] === "--") {
        pattern += "-" + "A".repeat(argStrings.length - index - 1);
        break;
      }
      const tuples = this.parseOptional(argStrings[index]);
      if (tuples === null) pattern += "A";
      else {
        optionIndices.set(index, tuples);
        pattern += "O";
      }
    }

    const seen = new Set<Action>();
    const seenNonDefault = new Set<Action>();
    const extras: string[] = [];
    const subExtras: string[] = [];

    const takeAction = (action: Action, args: string[], optionString: string | null = null) => {
      seen.add(action);
      const values = this.getValues(action, args);
      if (action.optionStrings.length || args.length) {
        seenNonDefault.add(action);
        for (const conflict of conflicts.get(action) ?? []) {
          if (seenNonDefault.has(conflict)) {
            throw new ArgumentError(actionName(action), `not allowed with argument ${actionName(conflict)}`);
          }
        }
      }
      this.invoke(action, namespace, values, optionString, subExtras);
    };

    const consumeOptional = (startIndex: number): number => {
      const tuples = optionIndices.get(startIndex) as OptionTuple[];
      if (tuples.length > 1) {
        const options = tuples.map(tuple => tuple[1]).join(", ");
        throw new ArgumentError(null, `ambiguous option: ${argStrings[startIndex]} could match ${options}`);
      }
      let [action, optionString, separator, explicit] = tuples[0];
      const taken: [Action, string[], string][] = [];
      let stop: number;
      for (;;) {
        if (action === null) {
          extras.push(argStrings[startIndex]);
          return startIndex + 1;
        }
        if (explicit !== null) {
          const count = this.matchArgument(action, "A");
          if (count === 0 && optionString[1] !== PREFIX && explicit !== "") {
            if (separator || explicit[0] === PREFIX) {
              throw new ArgumentError(actionName(action), `ignored explicit argument ${pyRepr(explicit)}`);
            }
            taken.push([action, [], optionString]);
            optionString = PREFIX + explicit[0];
            const next = this.optionStringActions.get(optionString);
            if (next) {
              action = next;
              explicit = explicit.slice(1);
              if (!explicit) separator = explicit = null;
              else if (explicit[0] === "=") {
                separator = "=";
                explicit = explicit.slice(1);
              } else separator = "";
            } else {
              extras.push(PREFIX + explicit);
              stop = startIndex + 1;
              break;
            }
          } else if (count === 1) {
            stop = startIndex + 1;
            taken.push([action, [explicit], optionString]);
            break;
          } else {
            throw new ArgumentError(actionName(action), `ignored explicit argument ${pyRepr(explicit)}`);
          }
        } else {
          const start = startIndex + 1;
          const count = this.matchArgument(action, pattern.slice(start));
          stop = start + count;
          taken.push([action, argStrings.slice(start, stop), optionString]);
          break;
        }
      }
      for (const [takenAction, args, takenOption] of taken) takeAction(takenAction, args, takenOption);
      return stop;
    };

    const positionals = [...this.positionals];
    const consumePositionals = (startIndex: number): number => {
      const counts = this.matchPartial(positionals, pattern.slice(startIndex));
      counts.forEach((count, position) => {
        const action = positionals[position];
        const args = argStrings.slice(startIndex, startIndex + count);
        if (action.nargs === "A...") {
          if (pattern[startIndex] === "-") args.splice(args.indexOf("--"), 1);
        } else if (pattern.slice(startIndex, startIndex + count).includes("-")) {
          args.splice(args.indexOf("--"), 1);
        }
        startIndex += count;
        takeAction(action, args);
      });
      positionals.splice(0, counts.length);
      return startIndex;
    };

    let startIndex = 0;
    const maxOptionIndex = optionIndices.size ? Math.max(...optionIndices.keys()) : -1;
    while (startIndex <= maxOptionIndex) {
      let nextOptionIndex = startIndex;
      while (nextOptionIndex <= maxOptionIndex && !optionIndices.has(nextOptionIndex)) nextOptionIndex++;
      if (startIndex !== nextOptionIndex) {
        const positionalsEnd = consumePositionals(startIndex);
        if (positionalsEnd > startIndex) {
          startIndex = positionalsEnd;
          continue;
        }
        startIndex = positionalsEnd;
      }
      if (!optionIndices.has(startIndex)) {
        extras.push(...argStrings.slice(startIndex, nextOptionIndex));
        startIndex = nextOptionIndex;
      }
      startIndex = consumeOptional(startIndex);
    }
    const stopIndex = consumePositionals(startIndex);
    extras.push(...argStrings.slice(stopIndex));

    const required: string[] = [];
    for (const action of this.actions) {
      if (seen.has(action)) continue;
      if (action.required) required.push(actionName(action) as string);
      else if (typeof action.default === "string" && action.dest !== null && namespace.get(action.dest) === action.default) {
        namespace.set(action.dest, this.getValue(action, action.default));
      }
    }
    if (required.length) throw new ArgumentError(null, `the following arguments are required: ${required.join(", ")}`);
    for (const group of this.groups) {
      if (group.required && !group.actions.some(action => seenNonDefault.has(action))) {
        const names = group.actions.map(action => actionName(action)).join(" ");
        throw new ArgumentError(null, `one of the arguments ${names} is required`);
      }
    }
    return [namespace, [...extras, ...subExtras]];
  }

  private invoke(action: Action, namespace: Namespace, values: ParsedValue, optionString: string | null, subExtras: string[]): void {
    switch (action.kind) {
      case "help":
        throw new ParserExit(0, this.formatHelp(), "");
      case "store_true":
        namespace.set(action.dest as string, true);
        return;
      case "store":
        namespace.set(action.dest as string, values);
        return;
      case "parsers": {
        const [name, ...rest] = values as string[];
        if (action.dest !== null) namespace.set(action.dest, name);
        const parser = action.parsers?.get(name) as Parser;
        const [subNamespace, extras] = parser.parseKnownArgs(rest);
        for (const [key, value] of subNamespace) namespace.set(key, value);
        subExtras.push(...extras);
        return;
      }
    }
    void optionString;
  }

  private parseOptional(argString: string): OptionTuple[] | null {
    if (!argString || argString[0] !== PREFIX) return null;
    const exact = this.optionStringActions.get(argString);
    if (exact) return [[exact, argString, null, null]];
    if (argString.length === 1) return null;
    const equals = argString.indexOf("=");
    if (equals !== -1) {
      const option = this.optionStringActions.get(argString.slice(0, equals));
      if (option) return [[option, argString.slice(0, equals), "=", argString.slice(equals + 1)]];
    }
    const tuples = this.optionTuples(argString);
    if (tuples.length) return tuples;
    // No option of this parser looks like a negative number, so "-5" is a value.
    if (NEGATIVE_NUMBER.test(argString)) return null;
    if (argString.includes(" ")) return null;
    return [[null, argString, null, null]];
  }

  private optionTuples(optionString: string): OptionTuple[] {
    const tuples: OptionTuple[] = [];
    const equals = optionString.indexOf("=");
    const prefix = equals === -1 ? optionString : optionString.slice(0, equals);
    const separator = equals === -1 ? null : "=";
    const explicit = equals === -1 ? null : optionString.slice(equals + 1);
    if (optionString[1] === PREFIX) {
      for (const [candidate, action] of this.optionStringActions) {
        if (candidate.startsWith(prefix)) tuples.push([action, candidate, separator, explicit]);
      }
      return tuples;
    }
    const shortPrefix = optionString.slice(0, 2);
    const shortExplicit = optionString.slice(2);
    for (const [candidate, action] of this.optionStringActions) {
      if (candidate === shortPrefix) tuples.push([action, candidate, "", shortExplicit]);
      else if (candidate.startsWith(prefix)) tuples.push([action, candidate, separator, explicit]);
    }
    return tuples;
  }

  private nargsPattern(action: Action): string {
    const option = action.optionStrings.length > 0;
    switch (action.nargs) {
      case null: return option ? "([A])" : "(-*A-*)";
      case "+": return option ? "(A+)" : "(-*A[A-]*)";
      case "A...": return option ? "(A[AO]*)" : "(-*A[-AO]*)";
      case 0: return option ? "([AO]{0})" : "((?:-*A){0}-*)";
    }
  }

  private matchArgument(action: Action, pattern: string): number {
    const match = new RegExp(`^${this.nargsPattern(action)}`).exec(pattern);
    if (match === null) {
      const message = action.nargs === null ? "expected one argument"
        : action.nargs === "+" ? "expected at least one argument"
          : `expected ${action.nargs} arguments`;
      throw new ArgumentError(actionName(action), message);
    }
    return match[1].length;
  }

  private matchPartial(actions: Action[], pattern: string): number[] {
    for (let count = actions.length; count > 0; count--) {
      const match = new RegExp(`^${actions.slice(0, count).map(action => this.nargsPattern(action)).join("")}`).exec(pattern);
      if (match === null) continue;
      const result = match.slice(1).map(group => group.length);
      if (match[0].length < pattern.length && pattern[match[0].length] === "O") {
        while (result.length && !result[result.length - 1]) result.pop();
      }
      return result;
    }
    return [];
  }

  private getValues(action: Action, args: string[]): ParsedValue {
    if (args.length === 1 && action.nargs === null) {
      const value = this.getValue(action, args[0]);
      this.checkValue(action, value);
      return value;
    }
    if (action.nargs === "A...") {
      this.checkValue(action, args[0]);
      return args;
    }
    const values = args.map(arg => this.getValue(action, arg));
    for (const value of values) this.checkValue(action, value);
    return values as string[];
  }

  private getValue(action: Action, raw: string): string | number {
    if (action.type === null) return raw;
    try {
      return action.type.convert(raw);
    } catch (error) {
      if (error instanceof ArgumentTypeError) throw new ArgumentError(actionName(action), error.message);
      throw new ArgumentError(actionName(action), `invalid ${action.type.name} value: ${pyRepr(raw)}`);
    }
  }

  private checkValue(action: Action, value: string | number): void {
    if (action.choices === null || action.choices.includes(value as string)) return;
    const choices = action.choices.join(", ");
    throw new ArgumentError(actionName(action), `invalid choice: ${pyRepr(String(value))} (choose from ${choices})`);
  }

  // ------------------------------------------------------------- help

  formatUsage(): string {
    const formatter = new HelpFormatter(this.prog, this.columns);
    formatter.addUsage(this.actions, this.groups);
    return formatter.formatHelp();
  }

  formatHelp(): string {
    const formatter = new HelpFormatter(this.prog, this.columns);
    formatter.addUsage(this.actions, this.groups);
    formatter.addText(this.description);
    for (const [title, actions] of [["positional arguments", this.positionals], ["options", this.optionals]] as const) {
      formatter.startSection(title);
      formatter.addArguments(actions);
      formatter.endSection();
    }
    return formatter.formatHelp();
  }
}

// ------------------------------------------------------------ HelpFormatter

type Item = () => string;

interface Section {
  parent: Section | null;
  heading: string | null;
  items: Item[];
}

function spaces(count: number): string {
  return " ".repeat(Math.max(0, count));
}

/** Python's `'%-*s' % (width, text)`. */
function leftJustify(text: string, width: number): string {
  return text + spaces(width - codePointLength(text));
}

class HelpFormatter {
  private readonly width: number;
  private readonly maxHelpPosition: number;
  private currentIndent = 0;
  private actionMaxLength = 0;
  private readonly root: Section = { parent: null, heading: null, items: [] };
  private current: Section = this.root;

  constructor(private readonly prog: string, columns: number) {
    this.width = columns - RIGHT_MARGIN;
    this.maxHelpPosition = Math.min(MAX_HELP_POSITION, Math.max(this.width - 20, INDENT_INCREMENT * 2));
  }

  private indent(): void {
    this.currentIndent += INDENT_INCREMENT;
  }

  private dedent(): void {
    this.currentIndent -= INDENT_INCREMENT;
  }

  private formatSection(section: Section): string {
    if (section.parent !== null) this.indent();
    const itemHelp = section.items.map(item => item()).join("");
    if (section.parent !== null) this.dedent();
    if (!itemHelp) return "";
    const heading = section.heading !== null ? `${spaces(this.currentIndent)}${section.heading}:\n` : "";
    return `\n${heading}${itemHelp}\n`;
  }

  startSection(heading: string): void {
    this.indent();
    const section: Section = { parent: this.current, heading, items: [] };
    this.current.items.push(() => this.formatSection(section));
    this.current = section;
  }

  endSection(): void {
    this.current = this.current.parent as Section;
    this.dedent();
  }

  addText(text: string | null): void {
    if (text !== null) this.current.items.push(() => this.formatText(text));
  }

  addUsage(actions: Action[], groups: MutexGroup[], prefix?: string): void {
    this.current.items.push(() => this.formatUsage(actions, groups, prefix));
  }

  addArguments(actions: readonly Action[]): void {
    for (const action of actions) {
      const lengths = [codePointLength(this.invocation(action)) + this.currentIndent];
      if (action.choiceRows) {
        this.indent();
        for (const row of action.choiceRows) lengths.push(codePointLength(this.invocation(row)) + this.currentIndent);
        this.dedent();
      }
      this.actionMaxLength = Math.max(this.actionMaxLength, ...lengths);
      this.current.items.push(() => this.formatAction(action));
    }
  }

  formatHelp(): string {
    let help = this.formatSection(this.root);
    if (help) help = `${help.replace(LONG_BREAK, "\n\n").replace(/^\n+|\n+$/g, "")}\n`;
    return help;
  }

  private formatUsage(actions: Action[], groups: MutexGroup[], prefix = "usage: "): string {
    const prog = this.prog;
    const optionals = actions.filter(action => action.optionStrings.length);
    const positionals = actions.filter(action => !action.optionStrings.length);
    let usage = [prog, this.usageParts([...optionals, ...positionals], groups)[0].join(" ")].filter(Boolean).join(" ");
    const textWidth = this.width - this.currentIndent;
    if (codePointLength(prefix) + codePointLength(usage) > textWidth) {
      const [parts, positionalStart] = this.usageParts([...optionals, ...positionals], groups, optionals.length);
      const optionParts = parts.slice(0, positionalStart);
      const positionalParts = parts.slice(positionalStart);
      const getLines = (lineParts: string[], indent: string, linePrefix?: string): string[] => {
        const lines: string[] = [];
        let line: string[] = [];
        const indentLength = codePointLength(indent);
        let lineLength = linePrefix !== undefined ? codePointLength(linePrefix) - 1 : indentLength - 1;
        for (const part of lineParts) {
          if (lineLength + 1 + codePointLength(part) > textWidth && line.length) {
            lines.push(indent + line.join(" "));
            line = [];
            lineLength = indentLength - 1;
          }
          line.push(part);
          lineLength += codePointLength(part) + 1;
        }
        if (line.length) lines.push(indent + line.join(" "));
        if (linePrefix !== undefined) lines[0] = lines[0].slice(indent.length);
        return lines;
      };
      let lines: string[];
      if (codePointLength(prefix) + codePointLength(prog) <= SHORT_PROG_FRACTION * textWidth) {
        const indent = spaces(codePointLength(prefix) + codePointLength(prog) + 1);
        if (optionParts.length) {
          lines = getLines([prog, ...optionParts], indent, prefix);
          lines.push(...getLines(positionalParts, indent));
        } else if (positionalParts.length) {
          lines = getLines([prog, ...positionalParts], indent, prefix);
        } else {
          lines = [prog];
        }
      } else {
        const indent = spaces(codePointLength(prefix));
        lines = getLines([...optionParts, ...positionalParts], indent);
        if (lines.length > 1) lines = [...getLines(optionParts, indent), ...getLines(positionalParts, indent)];
        lines = [prog, ...lines];
      }
      usage = lines.join("\n");
    }
    return `${prefix}${usage}\n\n`;
  }

  /** `_get_actions_usage_parts_with_split`: usage parts, and where positionals start. */
  private usageParts(actions: Action[], groups: MutexGroup[], optionCount?: number): [string[], number] {
    const grouped = new Set<Action>();
    const inserts: [number, number, MutexGroup][] = [];
    for (const group of groups) {
      const start = actions.indexOf(group.actions[0]);
      if (start === -1) continue;
      const end = start + group.actions.length;
      if (group.actions.every((action, offset) => actions[start + offset] === action)) {
        group.actions.forEach(action => grouped.add(action));
        inserts.push([start, end, group]);
      }
    }
    const parts: (string | null)[] = actions.map(action => {
      if (!action.optionStrings.length) {
        let part = this.formatArgs(action, action.dest as string);
        if (grouped.has(action) && part.startsWith("[") && part.endsWith("]")) part = part.slice(1, -1);
        return part;
      }
      let part = action.nargs === 0 ? action.optionStrings[0]
        : `${action.optionStrings[0]} ${this.formatArgs(action, (action.dest as string).toUpperCase())}`;
      if (!action.required && !grouped.has(action)) part = `[${part}]`;
      return part;
    });
    const separated = new Set<number>();
    for (const [start, end, group] of inserts.sort((left, right) => right[0] - left[0] || right[1] - left[1])) {
      const groupParts = parts.slice(start, end).filter((part): part is string => part !== null);
      const [open, close] = group.required ? (groupParts.length > 1 ? ["(", ")"] : ["", ""]) : ["[", "]"];
      groupParts[0] = open + groupParts[0];
      groupParts[groupParts.length - 1] = groupParts[groupParts.length - 1] + close;
      groupParts.slice(0, -1).forEach((part, offset) => {
        if (!separated.has(start + offset)) {
          parts[start + offset] = `${part} |`;
          separated.add(start + offset);
        }
      });
      parts[start + groupParts.length - 1] = groupParts[groupParts.length - 1];
      for (let index = start + groupParts.length; index < end; index++) parts[index] = null;
    }
    const positionalStart = optionCount === undefined ? 0 : parts.slice(0, optionCount).filter(part => part !== null).length;
    return [parts.filter((part): part is string => part !== null), positionalStart];
  }

  private formatText(text: string): string {
    const textWidth = Math.max(this.width - this.currentIndent, MIN_TEXT_WIDTH);
    const indent = spaces(this.currentIndent);
    return `${fill(text.replace(ASCII_WHITESPACE_RUN, " ").trim(), textWidth, indent, indent)}\n\n`;
  }

  private formatAction(action: Action): string {
    const helpPosition = Math.min(this.actionMaxLength + 2, this.maxHelpPosition);
    const helpWidth = Math.max(this.width - helpPosition, MIN_TEXT_WIDTH);
    const actionWidth = helpPosition - this.currentIndent - 2;
    let header = this.invocation(action);
    let indentFirst = 0;
    if (!action.help) header = `${spaces(this.currentIndent)}${header}\n`;
    else if (codePointLength(header) <= actionWidth) header = `${spaces(this.currentIndent)}${leftJustify(header, actionWidth)}  `;
    else {
      header = `${spaces(this.currentIndent)}${header}\n`;
      indentFirst = helpPosition;
    }
    const parts = [header];
    if (action.help && action.help.trim()) {
      // `_expand_help` would %-format the help; no `sigaa` help string has a %.
      const lines = wrap(action.help.replace(ASCII_WHITESPACE_RUN, " ").trim(), helpWidth);
      parts.push(`${spaces(indentFirst)}${lines[0]}\n`);
      for (const line of lines.slice(1)) parts.push(`${spaces(helpPosition)}${line}\n`);
    } else if (!header.endsWith("\n")) {
      parts.push("\n");
    }
    if (action.choiceRows) {
      this.indent();
      for (const row of action.choiceRows) parts.push(this.formatAction(row));
      this.dedent();
    }
    return parts.join("");
  }

  private invocation(action: Action): string {
    if (!action.optionStrings.length) return this.metavar(action, action.dest as string);
    if (action.nargs === 0) return action.optionStrings.join(", ");
    return `${action.optionStrings.join(", ")} ${this.formatArgs(action, (action.dest as string).toUpperCase())}`;
  }

  private metavar(action: Action, fallback: string): string {
    if (action.metavar !== null) return action.metavar;
    if (action.choices !== null) return `{${action.choices.join(",")}}`;
    return fallback;
  }

  private formatArgs(action: Action, fallback: string): string {
    const metavar = this.metavar(action, fallback);
    switch (action.nargs) {
      case null: return metavar;
      case "+": return `${metavar} [${metavar} ...]`;
      case "A...": return `${metavar} ...`;
      case 0: return "";
    }
  }
}

// ------------------------------------------------------------ construction

function addArguments(parser: Parser, spec: { options: OptionSpec[]; positionals?: PositionalSpec[]; exclusive?: ExclusiveGroup[] }): void {
  for (const positional of spec.positionals ?? []) parser.add(positionalAction(positional));
  const byName = new Map(spec.options.map(option => [option.name, parser.add(optionAction(option))]));
  for (const group of spec.exclusive ?? []) {
    parser.groups.push({ actions: group.options.map(name => byName.get(name) as Action), required: group.required });
  }
}

function subcommandDest(command: CommandSpec): string {
  return `${command.name.replace(/-/g, "_")}_command`;
}

function addSubparsers(parser: Parser, commands: CommandSpec[], dest: string, columns: number): void {
  const parsers = new Map<string, Parser>();
  const rows: Action[] = [];
  for (const command of commands) {
    const child = new Parser(`${parser.prog} ${command.name}`, command.description ?? null, columns);
    addArguments(child, command);
    if (command.subcommands) addSubparsers(child, command.subcommands, subcommandDest(command), columns);
    parsers.set(command.name, child);
    rows.push({ ...baseAction("store", [], command.name), metavar: command.name, help: command.help });
  }
  parser.add({
    ...baseAction("parsers", [], dest), nargs: "A...", choices: [...parsers.keys()], parsers, choiceRows: rows,
  });
}

const COMMAND_DEST = "command";

function buildParser(program: ProgramSpec, columns: number): Parser {
  const parser = new Parser(program.prog, program.description ?? null, columns);
  addArguments(parser, program);
  addSubparsers(parser, program.commands, COMMAND_DEST, columns);
  return parser;
}

function pick(namespace: Namespace, keep: (key: string) => boolean): ParsedValues {
  const values: ParsedValues = {};
  for (const [key, value] of namespace) if (keep(key)) values[key] = value;
  return values;
}

/** Parse like `parser.parse_args(argv)`; `-h` and usage errors throw ParserExit. */
export function parseCommandLine(argv: string[], program: ProgramSpec, columns: number): ParsedArgs {
  const namespace = buildParser(program, columns).parseArgs(argv);
  const globalDests = new Set(program.options.map(option => optionAction(option).dest as string));
  const commandName = (namespace.get(COMMAND_DEST) as string | undefined) ?? null;
  const command = program.commands.find(candidate => candidate.name === commandName);
  const nestedDest = command?.subcommands ? subcommandDest(command) : null;
  const parsed: ParsedArgs = {
    global: pick(namespace, key => globalDests.has(key)),
    command: commandName,
    values: pick(namespace, key => !globalDests.has(key) && key !== COMMAND_DEST && key !== nestedDest),
  };
  if (nestedDest !== null) parsed.subcommand = (namespace.get(nestedDest) as string | undefined) ?? null;
  return parsed;
}

/** `parser.format_help()` of the top-level parser. */
export function formatProgramHelp(program: ProgramSpec, columns: number): string {
  return buildParser(program, columns).formatHelp();
}
