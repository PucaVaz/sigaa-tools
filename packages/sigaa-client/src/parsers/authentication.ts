/**
 * Pure parsing of SIGAA authentication pages (ALTCHA widget, JSF ViewState,
 * structural privacy-preserving page fingerprints).
 */
import { createHash } from "node:crypto";

import { UnrecognizedPageError } from "../../../core/src/domain/errors.js";

export interface AltchaWidget {
  readonly name: string;
  readonly challenge: string;
}

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const ALTCHA_TAG_RE = /<altcha-widget\b([^>]*)\/?\s*>/i;
const ATTR_RE =
  /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const FORM_TAG_RE = /<form\b([^>]*)>/gi;
const TABLE_TAG_RE = /<table\b[^>]*>/gi;
const VIEWSTATE_NAME_FIRST_RE =
  /name\s*=\s*["']javax\.faces\.ViewState["'][^>]*value\s*=\s*["']([^"']+)["']/i;
const VIEWSTATE_VALUE_FIRST_RE =
  /value\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["']javax\.faces\.ViewState["']/i;

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function parseAttributes(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(raw)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(key, decodeHtmlEntities(val));
  }
  return attrs;
}

/**
 * Privacy-preserving structural fingerprint (no cell text, input values,
 * query strings, or cookies participate).
 */
export function pageFingerprint(html: string): string {
  const stripped = html.replace(HTML_COMMENT_RE, "");
  const forms: string[] = [];
  FORM_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FORM_TAG_RE.exec(stripped)) !== null) {
    const attrs = parseAttributes(match[1]);
    const id = attrs.get("id") ?? "";
    const rawAction = attrs.get("action") ?? "";
    const path = rawAction.split("?")[0].split(";")[0];
    forms.push(`${id}:${path}`);
  }
  forms.sort();
  const tableMatches = stripped.match(TABLE_TAG_RE);
  const digest = createHash("sha256")
    .update(forms.join("\n"))
    .digest("hex")
    .slice(0, 16);
  return `forms=${forms.length},tables=${tableMatches ? tableMatches.length : 0},sig=${digest}`;
}

/**
 * Extract the `<altcha-widget>` from a login page, or return `null` when none
 * is present. A widget missing its `challenge` attribute is unrecognized
 * markup rather than the absence of a captcha.
 */
export function altchaWidget(html: string): AltchaWidget | null {
  const stripped = html.replace(HTML_COMMENT_RE, "");
  const tag = ALTCHA_TAG_RE.exec(stripped);
  if (!tag) {
    return null;
  }
  const attrs = parseAttributes(tag[1]);
  const challenge = attrs.get("challenge") ?? "";
  if (!challenge) {
    throw new UnrecognizedPageError("altcha widget", pageFingerprint(html));
  }
  const name = attrs.get("name") || "altcha";
  return Object.freeze({ name, challenge });
}

/** Extract `javax.faces.ViewState` from a JSF HTML response. */
export function extractViewState(html: string, fallback = "j_id1"): string {
  const stripped = html.replace(HTML_COMMENT_RE, "");
  const m1 = VIEWSTATE_NAME_FIRST_RE.exec(stripped);
  if (m1) return decodeHtmlEntities(m1[1]);
  const m2 = VIEWSTATE_VALUE_FIRST_RE.exec(stripped);
  if (m2) return decodeHtmlEntities(m2[1]);
  return fallback;
}
