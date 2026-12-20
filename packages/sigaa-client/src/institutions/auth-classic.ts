/**
 * Classic SIGAA form authentication, with fields discovered from each render.
 *
 * The flow is based on JucaGF/sigaa-tools-ufcg (MIT); see docs/institutions/ufcg.md.
 * No enrollment worker or submission logic is included.
 *
 * Mirrors sigaa/institutions/auth_classic.py.
 */
import { LoginRejectedError, MissingCredentialsError } from "../../../core/src/domain/errors.js";
import type { Session } from "../http/session.js";
import { authenticatedPortal, hasAccountPicker, hasLoginForm, loginAction } from "../parsers/authentication.js";
import type { InstitutionProfile } from "./base.js";

export { loginAction };

export async function performLogin(session: Session, profile: InstitutionProfile): Promise<string> {
  const username = session.username;
  const password = session.password;
  if (!username || !password) throw new MissingCredentialsError("missing SIGAA username or password");
  const client = session.client;
  const page = (await client.get(profile.logonUrl, { followRedirects: true })).raiseForStatus();
  const action = loginAction(page.text, page.url);
  // Check the action before adding secrets. Request hooks also guard redirects.
  profile.validateUrl(action.action);
  const fields = { ...action.fields, [action.username_field]: username, [action.password_field]: password };
  let response = (await client.post(action.action, { data: fields, followRedirects: true })).raiseForStatus();
  if (authenticatedPortal(response.text, response.url, profile)) return response.text;
  if (hasLoginForm(response.text)) throw new LoginRejectedError("login rejected; check credentials or required CAPTCHA/2FA");
  // An account/vínculo picker must be handled by the student, never bypassed.
  if (hasAccountPicker(response.text)) throw new LoginRejectedError("login requires account selection");
  response = (await client.get(profile.portalEntryUrl, { followRedirects: true })).raiseForStatus();
  if (!authenticatedPortal(response.text, response.url, profile)) {
    throw new LoginRejectedError("login did not reach the authenticated student portal");
  }
  return response.text;
}
