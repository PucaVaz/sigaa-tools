/**
 * UFPB password login flow with automatic ALTCHA proof-of-work solving.
 *
 * Mirrors `sigaa/institutions/ufpb.py`:
 * - refuses missing credentials and legacy browser-session Cookie headers
 *   before issuing any network request;
 * - parses `<altcha-widget>` from the logon page and refuses to post the
 *   password if the widget is missing, malformed, points outside the
 *   institution origin, or serves an unanswerable challenge;
 * - solves the proof-of-work via `solveChallenge` (Metal -> CUDA -> CPU
 *   fallback, or forced backend via `SIGAA_ALTCHA_BACKEND`) and posts the
 *   exact widget-compatible base64 JSON payload alongside the credentials.
 */
import {
  LoginRejectedError,
  MissingCredentialsError,
  NetworkError,
  UnrecognizedPageError,
} from "../../../core/src/domain/errors.js";
import { assertOkStatus, type HttpClient } from "../http/client.js";
import {
  validateInstitutionUrl,
  type InstitutionAuthProfile,
} from "../institutions/ufpb.js";
import { altchaWidget } from "../parsers/authentication.js";
import { pageFingerprint } from "../parsers/common.js";
import { extractViewstate as extractViewState } from "../http/session.js";
import {
  formFieldValue,
  parseChallenge,
  solveChallenge,
  type SolveChallengeOptions,
} from "./altcha.js";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function namesCookie(secret: string, name: string): boolean {
  return new RegExp(`(?:^|[;:\\s])${escapeRegex(name)}=`, "i").test(secret);
}

/**
 * Refuse a stored browser session Cookie header in password mode before any
 * HTTP request is sent. Never quotes the secret in the error message.
 */
export function refuseBrowserSession(
  profile: InstitutionAuthProfile,
  password: string,
): void {
  if (profile.sessionCookieNames.size === 0) {
    return;
  }
  for (const name of profile.sessionCookieNames) {
    if (!namesCookie(password, name)) {
      return;
    }
  }
  throw new MissingCredentialsError(
    `stored secret for ${profile.label} is a browser session Cookie header, ` +
      "not a password; run `sigaa login` again and paste the password",
  );
}

/**
 * Fetch and solve the login page's ALTCHA challenge; return its hidden form
 * field entry (`{ [widget.name]: base64Payload }`).
 */
export async function answerCaptcha(
  client: HttpClient,
  loginHtml: string,
  pageUrl: string,
  profile: InstitutionAuthProfile,
  solveOptions?: SolveChallengeOptions,
): Promise<Record<string, string>> {
  const widget = altchaWidget(loginHtml);
  if (widget === null) {
    throw new UnrecognizedPageError("login", pageFingerprint(loginHtml));
  }
  const challengeUrl = new URL(widget.challenge, pageUrl).toString();
  validateInstitutionUrl(profile, challengeUrl);
  const response = await client.get(challengeUrl);
  assertOkStatus(response);
  const challenge = parseChallenge(response.text);
  const solution = solveChallenge(challenge, solveOptions);
  return { [widget.name]: formFieldValue(challenge, solution) };
}

/**
 * Authenticate against UFPB SIGAA and return the rendered portal HTML.
 * Raises `LoginRejectedError` if the resulting portal is not authenticated.
 */
export async function performUfpbLogin(
  client: HttpClient,
  username: string,
  password: string,
  profile: InstitutionAuthProfile,
  solveOptions?: SolveChallengeOptions,
): Promise<string> {
  if (!username || !password) {
    throw new MissingCredentialsError("missing SIGAA username or password");
  }
  refuseBrowserSession(profile, password);

  const loginPage = await client.get(profile.logonUrl);
  assertOkStatus(loginPage);

  const captchaField = await answerCaptcha(
    client,
    loginPage.text,
    loginPage.url,
    profile,
    solveOptions,
  );

  const fields: Record<string, string> = {
    form: "form",
    "form:width": "1280",
    "form:height": "800",
    "form:login": username,
    "form:senha": password,
    "form:entrar": "Entrar",
    "javax.faces.ViewState": extractViewState(loginPage.text),
    ...captchaField,
  };

  // The post-login redirect targets the deprecated classic portal; the session
  // cookie is set regardless, so ignore HTTP errors on the post itself.
  try {
    await client.postForm(profile.logonUrl, fields, { followRedirects: false });
  } catch (err) {
    if (!(err instanceof NetworkError) && !(err instanceof TypeError)) {
      throw err;
    }
  }

  const portal = await client.get(profile.portalEntryUrl);
  assertOkStatus(portal);
  if (!portal.text.includes(profile.authMarker)) {
    throw new LoginRejectedError(
      "login failed: SIGAA rejected the credentials or captcha",
    );
  }
  return portal.text;
}
