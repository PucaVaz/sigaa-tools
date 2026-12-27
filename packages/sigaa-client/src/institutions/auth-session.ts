/**
 * Authentication by an imported browser session, for SSO the tool cannot pass.
 *
 * Some institutions put SIGAA behind a single sign-on that enforces reCAPTCHA, so
 * no username/password form can be submitted unattended. The student logs in with
 * a browser and stores that session's Cookie header with `sigaa login`; this
 * helper replays it against SIGAA only. It never contacts the SSO host: a bounce
 * there raises `SsoRedirectError` from the request guard before it is sent.
 *
 * Mirrors sigaa/institutions/auth_session.py.
 */
import { LoginRejectedError, MissingCredentialsError } from "../../../core/src/domain/errors.js";
import { pyStrip } from "../html/soup.js";
import type { Session } from "../http/session.js";
import { hasLoginForm } from "../parsers/authentication.js";
import { casefold } from "../parsers/common.js";
import { type InstitutionProfile, urlsplit } from "./base.js";

const NOT_A_COOKIE = "stored SIGAA session is not a Cookie header; paste the whole Cookie value "
  + "from the browser (e.g. `JSESSIONID=...; other=...`), not a bare value";
const COOKIE_PREFIX = "cookie:";

// http.cookies.SimpleCookie's grammar (Python 3.13), with its ASCII-only classes.
const SPACE = "[ \\t\\n\\r\\f\\v]";
const KEY_CHARS = "\\w!#%&'~_`><@,:/$*+\\-.^|)(?}{=";
const VALUE_CHARS = `${KEY_CHARS}\\[\\]`;
const COOKIE_PATTERN = new RegExp(
  `${SPACE}*([${KEY_CHARS}]+?)`
    + `(${SPACE}*=${SPACE}*("(?:[^\\\\"]|\\\\[^\\n])*"|(?:\\w{3,6}day|\\w{3}),${SPACE}[\\w \\t\\n\\r\\f\\v-]{9,11}${SPACE}[\\d:]{8}${SPACE}GMT|[${VALUE_CHARS}]*))?`
    + `${SPACE}*(${SPACE}+|;|$)`,
  "y",
);
const LEGAL_KEY_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~:]+$/;
const RESERVED_ATTRIBUTES: ReadonlySet<string> = new Set([
  "expires", "path", "comment", "domain", "max-age", "secure", "httponly", "version", "samesite",
]);
const FLAG_ATTRIBUTES: ReadonlySet<string> = new Set(["secure", "httponly"]);
const CONTROL_CHARACTER_RE = /[\x00-\x1f\x7f]/;
const QUOTED_ESCAPE_RE = /\\(?:([0-3][0-7][0-7])|([^\n]))/g;
const OCTAL = 8;

class CookieError extends Error {}

/** `http.cookies._unquote`: strip the quotes and decode `\"` and `\012` escapes. */
function unquote(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  return value.slice(1, -1).replace(QUOTED_ESCAPE_RE, (_match, octal: string | undefined, char: string | undefined) =>
    (octal ? String.fromCharCode(parseInt(octal, OCTAL)) : (char as string)));
}

type Item =
  | { kind: "attribute"; key: string; value: string }
  | { kind: "cookie"; key: string; value: string; coded: string };

// Python's str() of an attribute value: a bare flag is True, a valueless `$` attribute None.
const PY_TRUE = "True";
const PY_NONE = "None";

function hasControlCharacter(...values: string[]): boolean {
  return values.some(value => CONTROL_CHARACTER_RE.test(value));
}

/** `SimpleCookie().load(header)`; null when the header is rejected as a whole. */
function loadSimpleCookie(header: string): Map<string, string> | null {
  const items: Item[] = [];
  let morselSeen = false;
  let index = 0;
  while (index >= 0 && index < header.length) {
    COOKIE_PATTERN.lastIndex = index;
    const match = COOKIE_PATTERN.exec(header);
    if (!match) break;
    const key = match[1];
    const value = match[2] === undefined ? null : match[3];
    index = COOKIE_PATTERN.lastIndex;
    if (key.startsWith("$")) {
      if (morselSeen) items.push({ kind: "attribute", key: key.slice(1), value: value ?? PY_NONE });
    } else if (RESERVED_ATTRIBUTES.has(key.toLowerCase())) {
      if (!morselSeen) return null;
      if (value === null && !FLAG_ATTRIBUTES.has(key.toLowerCase())) return null;
      items.push({ kind: "attribute", key, value: value === null ? PY_TRUE : unquote(value) });
    } else if (value !== null) {
      items.push({ kind: "cookie", key, value: unquote(value), coded: value });
      morselSeen = true;
    } else {
      return null;
    }
  }
  const cookies = new Map<string, string>();
  for (const item of items) {
    if (item.kind === "attribute") {
      const name = item.key.toLowerCase();
      if (!RESERVED_ATTRIBUTES.has(name)) throw new CookieError("Invalid attribute");
      if (hasControlCharacter(name, item.value)) throw new CookieError("Control characters are not allowed in cookies");
    } else {
      if (!LEGAL_KEY_RE.test(item.key)) throw new CookieError("Illegal key");
      if (hasControlCharacter(item.key, item.value, item.coded)) {
        throw new CookieError("Control characters are not allowed in cookies");
      }
      cookies.set(item.key, item.value);
    }
  }
  return cookies;
}

/** `name=value; other=value` -> object. Rejects anything but a Cookie header. */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  let text = pyStrip(header || "");
  if (casefold(text).startsWith(COOKIE_PREFIX)) text = pyStrip(text.slice(text.indexOf(":") + 1));
  if (!text || text.includes("\n") || text.includes("\r")) throw new MissingCredentialsError(NOT_A_COOKIE);
  let cookies: Map<string, string> | null;
  try {
    cookies = loadSimpleCookie(text);
  } catch (error) {
    // CookieError quotes the offending key, which for a leftover password
    // is part of the secret, so it must never reach a message or the store.
    if (error instanceof CookieError) throw new MissingCredentialsError(NOT_A_COOKIE);
    throw error;
  }
  if (cookies === null || cookies.size === 0) throw new MissingCredentialsError(NOT_A_COOKIE);
  return Object.fromEntries(cookies);
}

/** What a failed replay tells the student to do. */
interface ReplayAdvice {
  readonly notASession: (label: string) => string;
  readonly expired: string;
}

const IMPORTED_SESSION_ADVICE: ReplayAdvice = {
  notASession: label => `stored secret for ${label} is not a browser session; sign in `
    + "to SIGAA in a browser and run `sigaa login` again",
  expired: "imported SIGAA session expired; run `sigaa login` again",
};

// A hosted session-cookie client: the student signs in again through the connector.
const SESSION_COOKIE_ADVICE: ReplayAdvice = {
  notASession: label => `session cookie for ${label} is not a SIGAA session; sign in again`,
  expired: "SIGAA session expired; sign in again",
};

export const SESSION_COOKIE_EXPIRED = SESSION_COOKIE_ADVICE.expired;

export function performLogin(session: Session, profile: InstitutionProfile): Promise<string> {
  return replayCookies(session, profile, session.password, IMPORTED_SESSION_ADVICE);
}

/** Replay an exported SIGAA Cookie header (`SigaaClient.fromSessionCookie`). */
export function replaySessionCookie(session: Session, profile: InstitutionProfile, cookieHeader: string): Promise<string> {
  return replayCookies(session, profile, cookieHeader, SESSION_COOKIE_ADVICE);
}

/** Where replayed cookies are stored: the SIGAA host, every path. */
export const REPLAY_PATH = "/";

export function replayDomain(profile: InstitutionProfile): string {
  return urlsplit(profile.host).hostname ?? "";
}

async function replayCookies(
  session: Session,
  profile: InstitutionProfile,
  cookieHeader: string | null,
  advice: ReplayAdvice,
): Promise<string> {
  const cookies = parseCookieHeader(cookieHeader);
  if (![...profile.sessionCookieNames].every(name => Object.hasOwn(cookies, name))) {
    throw new MissingCredentialsError(advice.notASession(profile.label));
  }
  const domain = replayDomain(profile);
  for (const [name, value] of Object.entries(cookies)) session.client.cookies.set(name, value, { domain, path: REPLAY_PATH });
  const response = (await session.client.get(profile.portalEntryUrl, { followRedirects: true })).raiseForStatus();
  if (session.navigator.portalReached(response.text, response.url)) return response.text;
  // The navigator knows its fork's own "session expired" pages, which need not
  // carry a login form (UFG's is an empty expirada.jsp).
  if (hasLoginForm(response.text) || session.navigator.looksLoggedOut(response.text, response.url)) {
    throw new LoginRejectedError(advice.expired);
  }
  throw new LoginRejectedError("imported session did not reach the authenticated student portal");
}
