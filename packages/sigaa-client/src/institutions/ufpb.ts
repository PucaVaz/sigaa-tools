/**
 * UFPB institution profile and strict URL origin validation.
 */
import {
  SsoRedirectError,
  UnsafeUrlError,
} from "../../../core/src/domain/errors.js";

export interface InstitutionAuthProfile {
  readonly key: string;
  readonly label: string;
  readonly host: string;
  readonly logonUrl: string;
  readonly portalEntryUrl: string;
  readonly portalActionUrl: string;
  readonly authMarker: string;
  readonly loginRedirectMarker: string;
  readonly publicAreaPath: string;
  readonly sessionCookieNames: ReadonlySet<string>;
  readonly fileHosts: ReadonlySet<string>;
  readonly ssoHosts: ReadonlySet<string>;
  /** Test-only escape hatch for loopback HTTP mock servers on 127.0.0.1. */
  readonly allowInsecureLoopback?: boolean;
}

export const UFPB_HOST = "https://sigaa.ufpb.br";
export const UFPB_BASE = `${UFPB_HOST}/sigaa`;

export const UFPB_PROFILE: InstitutionAuthProfile = Object.freeze({
  key: "ufpb",
  label: "UFPB",
  host: UFPB_HOST,
  logonUrl: `${UFPB_BASE}/logon.jsf`,
  portalEntryUrl: `${UFPB_BASE}/portal/discente/`,
  portalActionUrl: `${UFPB_BASE}/portais/discente/beta/discente.jsf`,
  authMarker: "Sair do SIGAA",
  loginRedirectMarker: "logon.jsf",
  publicAreaPath: "/publico",
  sessionCookieNames: new Set(["JSESSIONID"]),
  fileHosts: new Set(["sig-arq.ufpb.br"]),
  ssoHosts: new Set<string>(),
});

function parsedPort(url: URL): number | null {
  return url.port ? Number(url.port) : null;
}

/**
 * Validate that a target URL stays inside the institution's HTTPS origin (or
 * declared file hosts) and never leaks credentials or follows SSO redirects.
 */
export function validateInstitutionUrl(
  profile: InstitutionAuthProfile,
  rawUrl: string,
): void {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError("", null, null, "is not a valid URL");
  }
  const origin = new URL(profile.host);
  const scheme = target.protocol.replace(/:$/, "");
  const host = target.hostname || null;
  const port = parsedPort(target);

  if (host !== null && profile.ssoHosts.has(host)) {
    throw new SsoRedirectError(host);
  }

  const loopbackAllowed =
    Boolean(profile.allowInsecureLoopback) &&
    origin.protocol === "http:" &&
    (origin.hostname === "127.0.0.1" || origin.hostname === "localhost");

  if (loopbackAllowed) {
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new UnsafeUrlError(scheme, host, port, "is not HTTP(S)");
    }
    if (host !== origin.hostname && (host === null || !profile.fileHosts.has(host))) {
      throw new UnsafeUrlError(scheme, host, port, `is outside ${origin.hostname}`);
    }
    if (target.port !== origin.port) {
      throw new UnsafeUrlError(scheme, host, port, "uses an unexpected port");
    }
    if (target.username || target.password) {
      throw new UnsafeUrlError(scheme, host, port, "embeds credentials");
    }
    return;
  }

  let reason: string | null = null;
  if (scheme !== "https") {
    reason = "is not HTTPS";
  } else if (host !== origin.hostname && (host === null || !profile.fileHosts.has(host))) {
    reason = `is outside ${origin.hostname}`;
  } else if (port !== null && port !== 443) {
    reason = "uses a non-default port";
  } else if (target.username || target.password) {
    reason = "embeds credentials";
  }

  if (reason !== null) {
    throw new UnsafeUrlError(scheme, host, port, reason);
  }
}
