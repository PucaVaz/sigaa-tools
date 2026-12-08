/**
 * Typed failures, each tagged with the pipeline stage that produced it.
 *
 * The stage is what automation keys on: a watcher must be able to distinguish
 * login failures, page-shape parse errors, and empty updates without parsing
 * free-form messages.
 */

export const STAGE_AUTH = "auth" as const;
export const STAGE_NETWORK = "network" as const;
export const STAGE_PARSE = "parse" as const;
export const STAGE_SYNC = "sync" as const;

export type ErrorStage =
  | typeof STAGE_AUTH
  | typeof STAGE_NETWORK
  | typeof STAGE_PARSE
  | typeof STAGE_SYNC;

export class SigaaError extends Error {
  readonly stage: ErrorStage = STAGE_SYNC;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class MissingCredentialsError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_AUTH;
}

export class LoginRejectedError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_AUTH;
}

export class CaptchaError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_AUTH;
}

export class ParseError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_PARSE;
}

export class NetworkError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_NETWORK;
  readonly status?: number;

  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

export class UnsupportedFeatureError extends SigaaError {}

export class UnsafeUrlError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_NETWORK;
  readonly scheme: string;
  readonly host: string | null;
  readonly port: number | null;

  constructor(scheme: string, host: string | null, port: number | null, reason: string) {
    const origin = `${scheme}://${host ?? ""}${port !== null ? `:${port}` : ""}`;
    super(`request blocked: ${origin} ${reason}`);
    this.scheme = scheme;
    this.host = host;
    this.port = port;
  }
}

/** Structural page digest (counts and hashes only, never page values). */
export type PageFingerprint = Readonly<Record<string, string | number>>;

export class UnrecognizedPageError extends ParseError {
  readonly feature: string;
  readonly fingerprint: PageFingerprint | string;

  constructor(feature: string, fingerprint: PageFingerprint | string) {
    super(`unrecognized ${feature} page`);
    this.feature = feature;
    this.fingerprint = fingerprint;
  }
}

export class NavigationError extends ParseError {}

export class WrongTurmaError extends NavigationError {
  readonly expected: string;
  readonly displayed: string;

  constructor(expected: string, displayed: string) {
    super(`expected turma ${expected}, SIGAA answered with ${displayed}`);
    this.expected = expected;
    this.displayed = displayed;
  }
}

export class SsoRedirectError extends LoginRejectedError {
  readonly host: string | null;

  constructor(host: string | null) {
    super(`session expired: SIGAA redirected to single sign-on at ${host}`);
    this.host = host;
  }
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function hasNetworkCode(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const code = (value as { code?: unknown }).code;
  if (typeof code === "string") {
    return NETWORK_ERROR_CODES.has(code) || code.startsWith("UND_ERR_");
  }
  const cause = (value as { cause?: unknown }).cause;
  return cause !== undefined && cause !== value && hasNetworkCode(cause);
}

/**
 * Base of every transport and HTTP status failure, like `httpx.HTTPError`.
 * Not a SigaaError: the reference raises httpx's own errors and stages them
 * as `network` in `error_stage`.
 */
export class HTTPError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export function errorStage(error: unknown): ErrorStage {
  if (error instanceof SigaaError) {
    return error.stage;
  }
  if (error instanceof HTTPError) {
    return STAGE_NETWORK;
  }
  if (hasNetworkCode(error)) {
    return STAGE_NETWORK;
  }
  return STAGE_SYNC;
}
