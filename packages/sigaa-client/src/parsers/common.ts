/**
 * Shared normalization and diagnostics without table-cell or form values.
 * Mirrors sigaa/parsers/_common.py.
 */
import { createHash } from "node:crypto";

import type { PageFingerprint } from "../../../core/src/domain/errors.js";
import { type Element, parseHtml, pySplit } from "../html/soup.js";

const FINGERPRINT_DIGEST_LENGTH = 16;
const ASCII_ONLY_RE = /[^\x00-\x7f]/g;
const JSF_CALL_RE = /jsfcljs\([^,]+,\s*\{([\s\S]*?)\}\s*,/;
const JSF_PAIR_RE = /'([^']+)'\s*:\s*'([^']*)'/g;

/** Python's `str.casefold()` for the scripts SIGAA pages carry. */
export function casefold(value: string): string {
  return value.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

export function clean(value: string): string {
  // \x96 is the Windows-1252 en dash that SIGAA emits as the reference &#150;.
  return pySplit(value.replace(/\x96/g, "–").normalize("NFKC")).join(" ");
}

export function fold(value: string): string {
  return casefold(clean(value).normalize("NFKD").replace(ASCII_ONLY_RE, ""));
}

export function normalized(value: string): string {
  return casefold(clean(value));
}

/** Parameters of a JSF `jsfcljs(form, {...}, target)` onclick handler. */
export function jsfParams(onclick: string): Record<string, string> {
  const match = JSF_CALL_RE.exec(onclick);
  if (!match) return {};
  return Object.fromEntries([...match[1].matchAll(JSF_PAIR_RE)].map(pair => [pair[1], pair[2]]));
}

export type Soup = Element;

/** Accept a page or an already-built soup, like the reference's helpers. */
export function toSoup(html: string | Soup): Soup {
  return typeof html === "string" ? parseHtml(html) : html;
}

function digest(values: Iterable<string>): string {
  // Python sorts str by code point; JS default sort compares UTF-16 units.
  const sorted = [...values].sort((a, b) => (a === b ? 0 : codePointLess(a, b) ? -1 : 1));
  return createHash("sha256").update(sorted.join("\n"), "utf8").digest("hex").slice(0, FINGERPRINT_DIGEST_LENGTH);
}

function codePointLess(a: string, b: string): boolean {
  const left = [...a];
  const right = [...b];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index].codePointAt(0)! < right[index].codePointAt(0)!;
  }
  return left.length < right.length;
}

/** Python's `urlsplit(action).path` without a `;jsessionid=` suffix. */
function actionPath(action: string): string {
  const withoutFragment = action.split("#")[0];
  const withoutQuery = withoutFragment.split("?")[0];
  const authority = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/.exec(withoutQuery);
  let path = authority ? withoutQuery.slice(authority[0].length) : withoutQuery.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, "");
  if (!authority && path.startsWith("//")) path = path.replace(/^\/\/[^/]*/, "");
  return path.split(";")[0];
}

/**
 * Hash structural labels so even unexpected personal headings stay private.
 *
 * No cell text, input values, URL query strings, or cookies participate.
 * Counts and digests support comparisons without disclosing their contents.
 */
export function pageFingerprint(html: string | Soup): PageFingerprint {
  const soup = toSoup(html);
  const forms = soup.select("form");
  const tables = soup.select("table");
  const labels = (selector: string) => soup.select(selector).map(node => fold(node.getText(" ", true)));
  return {
    forms: forms.length,
    tables: tables.length,
    form_structure: digest(forms.map(form => `${form.attr("id")}:${actionPath(form.attr("action"))}`)),
    table_classes: digest(tables.map(table => table.classes.join(" "))),
    headers: digest(labels("th")),
    legends: digest(labels("legend")),
    captions: digest(labels("caption")),
  };
}
