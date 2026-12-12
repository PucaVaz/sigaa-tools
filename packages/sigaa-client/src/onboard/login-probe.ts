/** Fingerprint a public login form without logging in. Mirrors `login_probe` in sigaa/onboard/cli.py. */
import { DEFAULT_TIMEOUT_SECONDS, HttpClient } from "../http/client.js";
import type { InstitutionProfile } from "../institutions/base.js";
import { type LoginForm, loginForms } from "../parsers/onboarding.js";
import { urlsplit } from "../parsers/py-url.js";
import { safeUrl } from "./capture.js";

export interface LoginProbeResult {
  url: string;
  forms: LoginForm[];
}

/**
 * GET the institution's login page (or `url`, an unregistered institution's
 * page, checked against its own HTTPS origin) and describe its forms.
 * `recognized` is whether any form matches a known login strategy.
 */
export async function loginProbe(institution: InstitutionProfile, url?: string | null): Promise<{ result: LoginProbeResult; recognized: boolean }> {
  let profile = institution;
  const target = url || profile.logonUrl;
  if (url) profile = profile.replace({ host: `https://${urlsplit(url).netloc}` });
  profile.validateUrl(target);
  const client = new HttpClient({
    followRedirects: true,
    timeout: DEFAULT_TIMEOUT_SECONDS,
    requestHooks: [hop => profile.validateUrl(hop)],
  });
  let response;
  try {
    response = (await client.get(target)).raiseForStatus();
  } finally {
    client.close();
  }
  const forms = loginForms(response.text).map(form => ({ ...form, action: safeUrl(form.action) }));
  return { result: { url: safeUrl(response.url), forms }, recognized: forms.some(form => form.strategy !== null) };
}
