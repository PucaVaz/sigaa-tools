/**
 * Deterministic privacy, test, lint, and compatibility gate.
 * Mirrors sigaa/onboard/check.py; the test and lint gate runs this checkout's
 * `npm test` and `npm run lint` where the reference runs pytest and Ruff.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { constants } from "node:os";

import { compareCodePoints, pyRepr, ValueError } from "../python.js";
import { decodeBytes, UnicodeDecodeError } from "../http/charset.js";
import { pyStrip, pySplit, PY_WHITESPACE } from "../html/soup.js";
import { fold } from "../parsers/common.js";
import { formSecretValues } from "../parsers/onboarding.js";
import { textRepresentations } from "../parsers/privacy.js";
import { captureFile, probe } from "./probe.js";

export interface Finding {
  source: string;
  file_index: number;
  category: string;
}

/** Runs one gate command in the checkout and returns its exit status. */
export type CheckRunner = (command: string, args: string[], cwd: string) => number;

/** The gate commands, under the labels `checks` reports them with. */
export const CHECK_COMMANDS: ReadonlyArray<readonly [label: string, command: string, args: readonly string[]]> = [
  ["test", "npm", ["test"]],
  ["lint", "npm", ["run", "lint"]],
];

const S = `[${PY_WHITESPACE}]`;
// Python's \d matches every Unicode decimal digit, and re.IGNORECASE folds İ
// and ı onto i (the u flag already folds ſ and K onto s and k); the
// patterns spell that out so they match what the reference matches.
const D = "\\p{Nd}";
const I = "[iİı]";
const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["cpf", new RegExp(`(?<!${D})${D}{3}\\.${D}{3}\\.${D}{3}-${D}{2}(?!${D})`, "u")],
  ["session", new RegExp(`(?:jsess${I}on${I}d|s${I}gscook${I}e)${S}*[=:]${S}*["']?[A-Za-z0-9_.\\-İı]{8,}`, "iu")],
  ["cookie", new RegExp(`(?:set-cook${I}e|cook${I}e)${S}*:${S}*[^\\r\\n]+=[^\\r\\n;]+`, "iu")],
  ["viewstate", new RegExp(
    `name=["']javax\\.faces\\.V${I}ewState["'][^>]*value=["'](?!j_${I}d${D}+["'])[^"']+["']`, "iu",
  )],
];
const ELEVEN_DIGITS_RE = new RegExp(`(?<!${D})${D}{11}(?!${D})`, "gu");
const DIGIT_RE = new RegExp(`^${D}$`, "u");
const JSF_ID_RE = /^j_id\d+$/;
const REGEX_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;

const PRIVATE_SUFFIXES: ReadonlySet<string> = new Set([".db", ".sqlite3", ".pdf"]);
const NAME_TOKEN_MIN_LENGTH = 4;
const SOURCES = ["committed", "staged", "working", "untracked"] as const;
const UTF32_BOMS = [Buffer.from([0xff, 0xfe, 0x00, 0x00]), Buffer.from([0x00, 0x00, 0xfe, 0xff])];
const UTF16_BOMS = [Buffer.from([0xff, 0xfe]), Buffer.from([0xfe, 0xff])];
const MAX_CODE_POINT = 0x10ffff;
const SURROGATES_START = 0xd800;
const SURROGATES_END = 0xdfff;
const UTF32_UNIT = 4;
const DECIMAL_DIGITS = 10;
const IDENTITY_KEYS = ["username", "name", "matricula"];
const NO_VERIFIED_FEATURES = "no_verified_features";
const UNRESOLVED: ReadonlySet<string> = new Set(["unrecognized", "nav_failed"]);
const VERIFIED: ReadonlySet<string> = new Set(["ok", "empty_confirmed"]);

/** Python's `subprocess.CalledProcessError` from `run(..., check=True)`. */
export class CalledProcessError extends Error {
  constructor(command: readonly string[], status: number) {
    super(`Command '[${command.map(pyRepr).join(", ")}]' returned non-zero exit status ${status}.`);
    this.name = new.target.name;
  }
}

/** Python's `AttributeError`, raised by `.get` on a JSON value that is not an object. */
export class AttributeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Python's `UnicodeError` subclass a strict UTF-16/32 decode raises. */
class UnicodeError extends Error {}

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pyTypeName(value: unknown): string {
  if (value === null) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "str";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  return "dict";
}

/** A JSON value the reference calls `.get` on. */
function asDict(value: unknown): Dict {
  if (!isDict(value)) throw new AttributeError(`'${pyTypeName(value)}' object has no attribute 'get'`);
  return value;
}

/** Python truthiness of a JSON value. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return true;
}

function finding(source: string, index: number, category: string): Finding {
  return { source, file_index: index, category };
}

function git(root: string, args: string[]): Buffer {
  const result = spawnSync("git", args, { cwd: root, maxBuffer: Number.MAX_SAFE_INTEGER });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new CalledProcessError(["git", ...args], result.status ?? -1);
  return result.stdout;
}

function succeeds(root: string, args: string[]): boolean {
  const result = spawnSync("git", args, { cwd: root, stdio: "ignore" });
  if (result.error) throw result.error;
  return result.status === 0;
}

/** `output.split(b"\0")`: an empty output is one empty name. */
function splitNul(output: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let index = output.indexOf(0); index !== -1; index = output.indexOf(0, start)) {
    parts.push(output.subarray(start, index));
    start = index + 1;
  }
  parts.push(output.subarray(start));
  return parts;
}

function identityValues(value: unknown): string[] {
  if (isDict(value)) return Object.values(value).flatMap(identityValues);
  if (Array.isArray(value)) return value.flatMap(identityValues);
  return typeof value === "string" && value ? [value] : [];
}

function escapeRegExp(text: string): string {
  return text.replace(REGEX_SPECIAL_RE, "\\$&");
}

/**
 * Match any identity value, each name token of 4+ letters, and the e-mail
 * local part, accent- and case-insensitively. Tokens match as whole words only.
 *
 * This fails closed: a teacher or place sharing a surname with the student is
 * also a finding (see docs/onboarding.md).
 */
function identityPattern(identity: Dict): RegExp | null {
  const anywhere = identityValues(identity).map(fold);
  const words: string[] = [];
  const name = identity.name;
  if (typeof name === "string") words.push(...pySplit(fold(name)).filter(token => [...token].length >= NAME_TOKEN_MIN_LENGTH));
  const email = identity.email;
  if (typeof email === "string" && email.includes("@")) words.push(fold(email).split("@")[0]);
  // Folded text is ASCII, so ASCII word boundaries are Python's \w boundaries.
  const alternatives = [
    ...anywhere.filter(Boolean).map(escapeRegExp),
    ...words.filter(Boolean).map(word => `(?<!\\w)${escapeRegExp(word)}(?!\\w)`),
  ];
  return alternatives.length ? new RegExp(alternatives.join("|")) : null;
}

function committedPaths(root: string, baseRef: string | null): Buffer[] {
  if (!succeeds(root, ["rev-parse", "--verify", "HEAD"])) return []; // An unborn repository has only staged/untracked content.
  for (const ref of baseRef ? [baseRef] : ["origin/main", "main"]) {
    if (!succeeds(root, ["rev-parse", "--verify", ref])) {
      if (baseRef) throw new ValueError("privacy scan base ref does not exist");
      continue;
    }
    const base = git(root, ["merge-base", ref, "HEAD"]).toString("utf8").trim();
    return splitNul(git(root, ["diff", "--name-only", "--diff-filter=ACMR", "-z", base, "HEAD"]));
  }
  // Without a baseline, scan every committed file instead of skipping it.
  return splitNul(git(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]));
}

function decodeUtf32(content: Buffer): string {
  const littleEndian = content[0] === 0xff;
  if ((content.length - UTF32_UNIT) % UTF32_UNIT) throw new UnicodeError("truncated data");
  let text = "";
  for (let offset = UTF32_UNIT; offset < content.length; offset += UTF32_UNIT) {
    const codePoint = littleEndian ? content.readUInt32LE(offset) : content.readUInt32BE(offset);
    if (codePoint > MAX_CODE_POINT || (codePoint >= SURROGATES_START && codePoint <= SURROGATES_END)) {
      throw new UnicodeError("code point not in range");
    }
    text += String.fromCodePoint(codePoint);
  }
  return text;
}

function decodeUtf16(content: Buffer): string {
  const label = content[0] === 0xff ? "utf-16le" : "utf-16be";
  try {
    return new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(content.subarray(UTF16_BOMS[0].length));
  } catch {
    throw new UnicodeError("illegal UTF-16 data");
  }
}

/** UTF-32/16 by byte-order mark, else UTF-8, Windows-1252, then Latin-1; malformed UTF-16/32 raises. */
function decodePrivateText(content: Buffer): string {
  if (UTF32_BOMS.some(bom => content.subarray(0, bom.length).equals(bom))) return decodeUtf32(content);
  if (UTF16_BOMS.some(bom => content.subarray(0, bom.length).equals(bom))) return decodeUtf16(content);
  for (const codec of ["utf-8", "cp1252"]) {
    try {
      return decodeBytes(content, codec);
    } catch (error) {
      if (!(error instanceof UnicodeDecodeError)) throw error;
    }
  }
  return decodeBytes(content, "latin-1");
}

/** `int(c)` of a Unicode decimal digit: its position in its run of ten. */
function digitValue(char: string): number {
  let codePoint = char.codePointAt(0) as number;
  let offset = 0;
  while (DIGIT_RE.test(String.fromCodePoint(codePoint - 1))) {
    codePoint--;
    offset++;
  }
  return offset % DECIMAL_DIGITS;
}

function validCpf(value: string): boolean {
  const digits = [...value].map(digitValue);
  if (new Set(digits).size === 1) return false;
  for (const length of [9, 10]) {
    let sum = 0;
    for (let index = 0; index < length; index++) sum += digits[index] * (length + 1 - index);
    const checkDigit = (sum * 10) % 11;
    if (digits[length] !== (checkDigit === 10 ? 0 : checkDigit)) return false;
  }
  return true;
}

/** `PurePosixPath(name)`: its parts, final component and that component's suffix. */
function pathParts(name: string): { parts: string[]; base: string; suffix: string } {
  const parts = name.split("/").filter(part => part && part !== ".");
  const base = parts.at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return { parts, base, suffix: dot > 0 && dot < base.length - 1 ? base.slice(dot) : "" };
}

function isSymlink(path: Buffer): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function scanText(source: string, index: number, text: string, pattern: RegExp | null): Finding[] {
  const findings: Finding[] = [];
  const representations = textRepresentations(text);
  if (pattern && representations.some(value => pattern.test(fold(value)))) findings.push(finding(source, index, "identity"));
  for (const value of formSecretValues(text)) {
    if (value && !JSF_ID_RE.test(value)) findings.push(finding(source, index, "form_secret"));
  }
  for (const [candidate] of text.matchAll(ELEVEN_DIGITS_RE)) {
    if (validCpf(candidate)) {
      findings.push(finding(source, index, "cpf"));
      break;
    }
  }
  for (const [category, regex] of PATTERNS) {
    if (regex.test(text)) findings.push(finding(source, index, category));
  }
  return findings;
}

/**
 * Scan committed changes, staged blobs, working changes and untracked files.
 *
 * Findings expose categories and file indices, never matched private values.
 */
export function privacyFindings(root: string, identity: Dict, baseRef: string | null = null): Finding[] {
  const staged = splitNul(git(root, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]));
  const untracked = splitNul(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
  const committed = committedPaths(root, baseRef);
  const working = splitNul(git(root, ["diff", "--name-only", "--diff-filter=ACMR", "-z"]));
  const pattern = identityPattern(identity);
  const lists: Record<(typeof SOURCES)[number], Buffer[]> = { committed, staged, working, untracked };
  const findings: Finding[] = [];
  for (const source of SOURCES) {
    lists[source].forEach((raw, index) => {
      if (!raw.length) return;
      const name = raw.toString("utf8");
      const path = Buffer.concat([Buffer.from(`${root}/`), raw]);
      const { parts, base, suffix } = pathParts(name);
      if (parts.includes("captures") || PRIVATE_SUFFIXES.has(suffix) || base.startsWith(".env")) {
        findings.push(finding(source, index, "private_artifact"));
        return;
      }
      if (isSymlink(path)) {
        findings.push(finding(source, index, "symlink"));
        return;
      }
      let content: Buffer;
      if (source === "committed") content = git(root, ["show", `HEAD:${name}`]);
      else if (source === "staged") content = git(root, ["show", `:${name}`]);
      else content = readFileSync(path);
      let text: string;
      try {
        text = `${name}\n${decodePrivateText(content)}`;
      } catch (error) {
        if (!(error instanceof UnicodeError)) throw error;
        findings.push(finding(source, index, "encoding"));
        return;
      }
      findings.push(...scanText(source, index, text, pattern));
    });
  }
  return findings;
}

/** The exit status as Python's `returncode` reports it: negative for a signal. */
function returnCode(status: number | null, signal: NodeJS.Signals | null): number {
  if (status !== null) return status;
  return signal === null ? -1 : -constants.signals[signal];
}

export const npmRunner: CheckRunner = (command, args, cwd) => {
  // Output is discarded like the reference's capture_output: only the status counts.
  const result = spawnSync(command, args, { cwd, stdio: "ignore" });
  if (result.error) throw result.error;
  return returnCode(result.status, result.signal);
};

function explained(explanations: Dict, feature: string): boolean {
  if (!Object.hasOwn(explanations, feature)) return false;
  const explanation = explanations[feature];
  // str(value).strip(): only a string can be blank.
  return typeof explanation !== "string" || pyStrip(explanation) !== "";
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort(compareCodePoints);
}

export function check(
  root: string,
  directory: string,
  explanations: unknown = null,
  baseRef: string | null = null,
  runner: CheckRunner = npmRunner,
): Record<string, unknown> {
  const identity: unknown = JSON.parse(readFileSync(captureFile(directory, "identity.json"), "utf8"));
  const fields = asDict(identity);
  if (!IDENTITY_KEYS.every(key => pyTruthy(fields[key]))) {
    return { ok: false, error: "private identity.json lacks username, name, or matricula" };
  }
  const findings = privacyFindings(root, fields, baseRef);
  if (findings.length) return { ok: false, privacy_findings: findings };
  const result = probe(directory);
  const reasons = pyTruthy(explanations) ? asDict(explanations) : {};
  const unresolved = result.features
    .filter(row => UNRESOLVED.has(row.status) && !explained(reasons, row.feature))
    .map(row => row.feature);
  if (!result.features.some(row => VERIFIED.has(row.status))) unresolved.push(NO_VERIFIED_FEATURES);
  const checks: Record<string, number> = {};
  for (const [label, command, args] of CHECK_COMMANDS) checks[label] = runner(command, [...args], root);
  return {
    ok: !unresolved.length && Object.values(checks).every(code => code === 0),
    checks,
    unresolved_features: sortedUnique(unresolved),
    not_captured: sortedUnique(result.features.filter(row => row.status === "not_captured").map(row => row.feature)),
  };
}
