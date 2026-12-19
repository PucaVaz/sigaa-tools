import { CaptchaError } from "../../../core/src/domain/errors.js";

/** Environment variable selecting the ALTCHA proof-of-work backend. */
export const BACKEND_ENV = "SIGAA_ALTCHA_BACKEND";

/** The widget encodes the counter as a big-endian uint32; this is its hard ceiling. */
export const MAX_COUNTER = 0xffffffff;

/**
 * One derivation cannot be interrupted, so the timeout is only as responsive as
 * a single attempt. 10M iterations is ~1s of native PBKDF2 (2000x SIGAA's cost
 * of 5000); anything above is refused instead of hanging an unattended run.
 * 64 bytes is the longest digest emitted by the widget's PBKDF2 algorithms.
 */
export const MAX_COST = 10_000_000;
export const MAX_KEY_LENGTH = 64;

/** Give-up bounds matching the Python reference. */
export const MAX_ATTEMPTS = 100_000;
export const TIMEOUT_SECONDS = 90.0;

export const PBKDF2_ALGORITHMS = new Set<Pbkdf2Algorithm>([
  "PBKDF2/SHA-256",
  "PBKDF2/SHA-384",
  "PBKDF2/SHA-512",
]);

export type Pbkdf2Algorithm =
  | "PBKDF2/SHA-256"
  | "PBKDF2/SHA-384"
  | "PBKDF2/SHA-512";

export type AltchaBackendName = "auto" | "cpu" | "metal" | "cuda";
export type GpuBackendName = "metal" | "cuda";

export interface Challenge {
  readonly algorithm: Pbkdf2Algorithm;
  readonly cost: number;
  readonly keyLength: number;
  readonly keyPrefix: string;
  readonly nonce: string;
  readonly salt: string;
  readonly signature: string;
  readonly parameters: Record<string, unknown>;
}

export interface Solution {
  readonly counter: number;
  readonly derivedKey: string;
  readonly timeMs: number;
}

export interface SolveOptions {
  maxAttempts?: number;
  timeoutSeconds?: number;
  nowMs?: () => number;
  deriveKey?: (
    digest: string,
    password: Uint8Array,
    salt: Uint8Array,
    iterations: number,
    keylen: number,
  ) => Uint8Array;
}

export interface BackendSolver {
  solve(
    challenge: Challenge,
    options?: { maxAttempts?: number; timeoutSeconds?: number },
  ): Solution;
}

export interface SolveChallengeOptions extends SolveOptions {
  backend?: string;
  backends?: Partial<Record<GpuBackendName, BackendSolver | null>>;
  cpuSolve?: (challenge: Challenge, options?: SolveOptions) => Solution;
}

const HEX_BYTES_RE = /^(?:[0-9a-fA-F]{2})+$/;

export function hexBytes(value: string, name: string): Buffer {
  if (typeof value !== "string" || !HEX_BYTES_RE.test(value)) {
    throw new CaptchaError(`ALTCHA challenge ${name} is not hexadecimal`);
  }
  return Buffer.from(value, "hex");
}
