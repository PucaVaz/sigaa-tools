/**
 * Pure parsing of classic authentication pages.
 * Mirrors sigaa/parsers/authentication.py.
 */
import { UnrecognizedPageError } from "../../../core/src/domain/errors.js";
import { urlsplit } from "../institutions/base.js";
import { casefold, pageFingerprint, toSoup } from "./common.js";

export type FormFields = Record<string, string | string[]>;

export interface LoginForm {
  readonly action: string;
  readonly fields: FormFields;
  readonly username_field: string;
  readonly password_field: string;
}

/**
 * The `<altcha-widget>` guarding a login form.
 *
 * `challenge` is the URL the widget fetches its signed challenge from and
 * `name` the hidden field the solved payload is posted in; the widget
 * creates that field at runtime, so it is absent from the server HTML.
 */
export interface AltchaWidget {
  readonly name: string;
  readonly challenge: string;
}

const LOGIN_FORM_SELECTOR = 'input[type="password"], form[name="loginForm"]';
const ACCOUNT_PICKER_SELECTOR = 'select[name*="vinculo"], input[name*="vinculo"], select[name*="Vinculo"]';
// The classic login form's screen-size fields; a browser fills them in with script.
const SCREEN_SIZE_FIELDS: ReadonlyArray<readonly [string, string]> = [["width", "1280"], ["height", "800"]];

/**
 * The page's ALTCHA widget, or null when the form carries no captcha.
 *
 * A widget without a challenge URL cannot be answered, so it is unrecognized
 * markup rather than the absence of a captcha.
 */
export function altchaWidget(html: string): AltchaWidget | null {
  const soup = toSoup(html);
  const node = soup.selectOne("altcha-widget");
  if (node === null) return null;
  if (!node.get("challenge")) {
    throw new UnrecognizedPageError("altcha widget", pageFingerprint(soup));
  }
  return { name: node.get("name") || "altcha", challenge: node.attr("challenge") };
}

function addField(fields: FormFields, name: string, value: string): void {
  if (!Object.hasOwn(fields, name)) {
    fields[name] = value;
    return;
  }
  const previous = fields[name];
  fields[name] = Array.isArray(previous) ? [...previous, value] : [previous, value];
}

/** Python's `urljoin(base, url)` for the page-relative actions SIGAA renders. */
export function urljoin(base: string, url: string): string {
  if (!base) return url;
  if (!url) return base;
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

export function loginAction(html: string, url: string): LoginForm {
  const soup = toSoup(html);
  const forms = soup.select("form").filter(form => form.selectOne('input[type="password"][name]') !== null);
  if (forms.length !== 1) throw new UnrecognizedPageError("login", pageFingerprint(soup));
  const form = forms[0];
  const users = form.select('input[type="text"][name], input[type="email"][name]');
  const passwords = form.select('input[type="password"][name]');
  if (users.length !== 1 || passwords.length !== 1 || !form.get("action")) {
    throw new UnrecognizedPageError("login", pageFingerprint(soup));
  }
  const fields: FormFields = {};
  for (const node of form.select('input[type="hidden"][name]')) {
    addField(fields, node.attr("name"), node.attr("value"));
  }
  for (const [name, value] of SCREEN_SIZE_FIELDS) {
    if (Object.hasOwn(fields, name)) fields[name] = value;
  }
  const submits = form.select('input[type="submit"][name]');
  if (submits.length > 1) throw new UnrecognizedPageError("login", pageFingerprint(soup));
  if (submits.length === 1) fields[submits[0].attr("name")] = submits[0].attr("value");
  return {
    action: urljoin(url, form.attr("action")),
    fields,
    username_field: users[0].attr("name"),
    password_field: passwords[0].attr("name"),
  };
}

function unquotePlus(text: string): string {
  const spaced = text.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced.replace(/%[0-9a-fA-F]{2}/g, escape => {
      try {
        return decodeURIComponent(escape);
      } catch {
        return escape;
      }
    });
  }
}

/** `parse_qs(query).get(name)`: blank values dropped, `+` and escapes decoded. */
function queryValues(query: string, name: string): string[] {
  const values: string[] = [];
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const equals = pair.indexOf("=");
    if (equals === -1) continue;
    const value = pair.slice(equals + 1);
    if (!value) continue;
    if (unquotePlus(pair.slice(0, equals)) === name) values.push(unquotePlus(value));
  }
  return values;
}

export interface PortalEntry {
  readonly portalEntryUrl: string;
}

export function authenticatedPortal(html: string, url: string, profile: PortalEntry): boolean {
  if (urlsplit(String(url)).path.split(";")[0] !== urlsplit(profile.portalEntryUrl).path) return false;
  const soup = toSoup(html);
  if (soup.selectOne(LOGIN_FORM_SELECTOR) !== null) return false;
  return soup.select("a[href]").some(anchor => {
    const dispatch = queryValues(urlsplit(anchor.attr("href")).query, "dispatch");
    return dispatch.length === 1 && dispatch[0] === "logOff" && casefold(anchor.getText()).includes("sair");
  });
}

export function hasLoginForm(html: string): boolean {
  return toSoup(html).selectOne(LOGIN_FORM_SELECTOR) !== null;
}

export function hasAccountPicker(html: string): boolean {
  return toSoup(html).selectOne(ACCOUNT_PICKER_SELECTOR) !== null;
}
