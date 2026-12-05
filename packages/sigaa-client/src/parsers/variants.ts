/**
 * Recognize a page before parsing it; unmatched markup always fails loudly.
 * Mirrors sigaa/parsers/_variants.py.
 */
import { UnrecognizedPageError } from "../../../core/src/domain/errors.js";
import { pageFingerprint, type Soup, toSoup } from "./common.js";

export interface Variant<Args extends unknown[], Result> {
  readonly name: string;
  readonly matches: (soup: Soup) => boolean;
  readonly parse: (soup: Soup, ...args: Args) => Result;
}

const LOGIN_FIELD_RE = /login|user|usuario/i;

/**
 * A password field in a form with a login/username field: a session bounce.
 *
 * A password field alone (for example a confirmation on an authenticated
 * page) does not make the page a login page.
 */
export function isLoginForm(soup: Soup): boolean {
  for (const password of soup.select('input[type="password"]')) {
    const form = password.findParent("form");
    if (form === null) continue;
    for (const field of form.select('input[type="text"], input[type="email"], input:not([type])')) {
      if (LOGIN_FIELD_RE.test(`${field.attr("name")} ${field.attr("id")}`)) return true;
    }
  }
  return false;
}

export function resolveVariant<Args extends unknown[], Result>(
  feature: string,
  html: string | Soup,
  variants: readonly Variant<Args, Result>[],
): Variant<Args, Result> {
  const soup = toSoup(html);
  // Never let a login form satisfy a permissive content selector.
  if (isLoginForm(soup)) throw new UnrecognizedPageError(feature, pageFingerprint(soup));
  for (const variant of variants) {
    if (variant.matches(soup)) return variant;
  }
  throw new UnrecognizedPageError(feature, pageFingerprint(soup));
}

export function parseWithVariants<Args extends unknown[], Result>(
  feature: string,
  html: string | Soup,
  variants: readonly Variant<Args, Result>[],
  ...args: Args
): Result {
  const soup = toSoup(html);
  return resolveVariant(feature, soup, variants).parse(soup, ...args);
}

/** Python truthiness of a parser result: empty lists, strings and null are falsy. */
export function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  return true;
}

export interface PageParserOptions<Result> {
  matches: (soup: Soup) => boolean;
  empty?: (soup: Soup) => boolean;
  validate?: (result: Result, soup: Soup) => boolean;
  name?: string;
}

export type PageParser<Args extends unknown[], Result> = ((html: string | Soup, ...args: Args) => Result) & {
  readonly variants: readonly Variant<Args, Result>[];
  readonly feature: string;
};

/**
 * Turn a parser of an already-built soup into a public page parser.
 *
 * The public function keeps taking the page HTML, builds the soup once, and
 * hands that same soup to the recognizer, the parser and the validators. It
 * also exposes variant metadata to offline probes.
 */
export function pageParser<Args extends unknown[], Result>(
  feature: string,
  options: PageParserOptions<Result>,
  parser: (soup: Soup, ...args: Args) => Result,
): PageParser<Args, Result> {
  const empty = options.empty ?? (() => false);
  const validate = options.validate ?? (() => true);
  const variant: Variant<Args, Result> = {
    name: options.name ?? "recognized-layout",
    matches: options.matches,
    parse(soup, ...args) {
      const result = parser(soup, ...args);
      if ((!isTruthy(result) && !empty(soup)) || !validate(result, soup)) {
        throw new UnrecognizedPageError(feature, pageFingerprint(soup));
      }
      return result;
    },
  };
  const variants = [variant] as const;
  const wrapped = (html: string | Soup, ...args: Args) => parseWithVariants(feature, html, variants, ...args);
  return Object.assign(wrapped, { variants, feature });
}
