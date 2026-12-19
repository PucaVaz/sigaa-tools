/**
 * ALTCHA proof-of-work (v2): solve SIGAA's login captcha without a browser.
 *
 * The login form embeds `<altcha-widget challenge="...">` (official widget
 * 3.5.0). The widget fetches a signed challenge, brute-forces a counter until
 * PBKDF2(nonce || counter, salt, cost) starts with `keyPrefix`, and posts a
 * base64 JSON payload in a hidden form field.
 *
 * Encoding and payload shape match the official widget and the Python
 * reference (`sigaa/altcha.py`):
 * - the counter is appended to the hex-decoded nonce as a big-endian uint32;
 * - the posted field is base64 JSON of `{"challenge": {"parameters": ...,
 *   "signature": ...}, "solution": {...}}` with `parameters` echoed verbatim.
 *
 * `solveChallenge` selects the backend (`auto`, `cpu`, `metal`, `cuda` via
 * `SIGAA_ALTCHA_BACKEND`): optional Metal/CUDA GPU backends when built and
 * working, falling back transparently to the native OpenSSL/Node `pbkdf2Sync`
 * CPU floor.
 */
import { pbkdf2Sync } from "node:crypto";
import { performance } from "node:perf_hooks";

import { CaptchaError } from "../../../core/src/domain/errors.js";
import * as cudaBackend from "./altcha-cuda.js";
import * as metalBackend from "./altcha-metal.js";
import {
  BACKEND_ENV,
  MAX_ATTEMPTS,
  MAX_COST,
  MAX_COUNTER,
  MAX_KEY_LENGTH,
  PBKDF2_ALGORITHMS,
  TIMEOUT_SECONDS,
  type AltchaBackendName,
  type BackendSolver,
  type Challenge,
  type GpuBackendName,
  type Pbkdf2Algorithm,
  type Solution,
  type SolveChallengeOptions,
  type SolveOptions,
  hexBytes,
} from "./altcha-types.js";

export {
  BACKEND_ENV,
  CaptchaError,
  MAX_ATTEMPTS,
  MAX_COST,
  MAX_COUNTER,
  MAX_KEY_LENGTH,
  PBKDF2_ALGORITHMS,
  TIMEOUT_SECONDS,
  hexBytes,
  type AltchaBackendName,
  type BackendSolver,
  type Challenge,
  type GpuBackendName,
  type Pbkdf2Algorithm,
  type Solution,
  type SolveChallengeOptions,
  type SolveOptions,
};

const GPU_BACKENDS: ReadonlyArray<readonly [GpuBackendName, string, BackendSolver]> = [
  ["metal", "Metal", metalBackend],
  ["cuda", "CUDA", cudaBackend],
];

const VALID_BACKENDS = new Set<string>(["auto", "cpu", "metal", "cuda"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function requiredString(parameters: Record<string, unknown>, key: string): string {
  const value = parameters[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new CaptchaError(`ALTCHA challenge parameter '${key}' is missing`);
  }
  return value;
}

function requiredInteger(parameters: Record<string, unknown>, key: string): number {
  const value = parameters[key];
  if (!isInteger(value)) {
    throw new CaptchaError(`ALTCHA challenge parameter '${key}' is missing`);
  }
  return value;
}

function defaultDeriveKey(
  digest: string,
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keylen: number,
): Uint8Array {
  return pbkdf2Sync(password, salt, iterations, keylen, digest);
}

/**
 * Parse the challenge endpoint's JSON body, refusing anything else.
 *
 * The v2 format is `{"parameters": {...}, "signature": "..."}`. The v1 flat
 * format is an incompatible protocol and is rejected.
 */
export function parseChallenge(text: string): Challenge {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new CaptchaError("ALTCHA challenge is not JSON");
  }
  if (!isPlainObject(payload) || !isPlainObject(payload.parameters)) {
    throw new CaptchaError("ALTCHA challenge has no parameters object");
  }
  if (typeof payload.signature !== "string" || payload.signature.length === 0) {
    throw new CaptchaError("ALTCHA challenge has no signature");
  }
  const parameters = payload.parameters;
  const algorithm = requiredString(parameters, "algorithm");
  if (!PBKDF2_ALGORITHMS.has(algorithm as Pbkdf2Algorithm)) {
    throw new CaptchaError(`unsupported ALTCHA algorithm: ${algorithm}`);
  }
  const cost = requiredInteger(parameters, "cost");
  if (cost < 1 || cost > MAX_COST) {
    throw new CaptchaError(
      `ALTCHA cost must be between 1 and ${MAX_COST}, got ${cost}`,
    );
  }
  const nonce = requiredString(parameters, "nonce");
  const salt = requiredString(parameters, "salt");
  const rawKeyPrefix = parameters.keyPrefix;
  if (typeof rawKeyPrefix !== "string") {
    throw new CaptchaError("ALTCHA challenge parameter 'keyPrefix' is missing");
  }
  if (rawKeyPrefix.length === 0) {
    throw new CaptchaError("ALTCHA keyPrefix is empty");
  }
  const keyLength = Object.prototype.hasOwnProperty.call(parameters, "keyLength")
    ? parameters.keyLength
    : 32;
  if (!isInteger(keyLength) || keyLength < 1 || keyLength > MAX_KEY_LENGTH) {
    throw new CaptchaError(
      `ALTCHA keyLength must be an integer between 1 and ${MAX_KEY_LENGTH}, got ${String(keyLength)}`,
    );
  }
  if (rawKeyPrefix.length > keyLength * 2) {
    throw new CaptchaError("ALTCHA keyPrefix is longer than the key");
  }
  hexBytes(nonce, "nonce");
  hexBytes(salt, "salt");

  return Object.freeze({
    algorithm: algorithm as Pbkdf2Algorithm,
    cost,
    keyLength,
    keyPrefix: rawKeyPrefix,
    nonce,
    salt,
    signature: payload.signature,
    parameters,
  });
}

/**
 * Brute-force the counter on CPU, starting at 0 like the widget does.
 *
 * `maxAttempts` is the number of derivations: counters `0..maxAttempts - 1`.
 */
export function solve(challenge: Challenge, options?: SolveOptions): Solution {
  const maxAttempts = options?.maxAttempts ?? MAX_ATTEMPTS;
  const timeoutSeconds = options?.timeoutSeconds ?? TIMEOUT_SECONDS;
  const nowMs = options?.nowMs ?? (() => performance.now());
  const customDerive = options?.deriveKey;
  const deriveKey = customDerive ?? defaultDeriveKey;

  const prefix = challenge.keyPrefix.toLowerCase();
  const nonce = hexBytes(challenge.nonce, "nonce");
  const salt = hexBytes(challenge.salt, "salt");
  const hashName = challenge.algorithm
    .replace(/^PBKDF2\//, "")
    .replace(/-/g, "")
    .toLowerCase();

  const input = Buffer.allocUnsafe(nonce.length + 4);
  nonce.copy(input, 0);

  const limit = Math.min(maxAttempts, MAX_COUNTER + 1);
  const started = nowMs();

  for (let counter = 0; counter < limit; counter++) {
    input.writeUInt32BE(counter, nonce.length);
    const password = customDerive ? Buffer.from(input) : input;
    const raw = deriveKey(hashName, password, salt, challenge.cost, challenge.keyLength);
    const derived = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("hex");
    if (derived.startsWith(prefix)) {
      return Object.freeze({
        counter,
        derivedKey: derived,
        timeMs: nowMs() - started,
      });
    }
    if ((nowMs() - started) / 1000 > timeoutSeconds) {
      throw new CaptchaError(
        `ALTCHA not solved within ${timeoutSeconds}s (${counter + 1} attempts, prefix '${prefix}')`,
      );
    }
  }

  throw new CaptchaError(
    `ALTCHA not solved after ${maxAttempts} attempts (prefix '${prefix}')`,
  );
}

/**
 * Solve with the best backend available, CPU as the floor.
 *
 * In `auto` mode, Metal and then CUDA are tried when available and passing
 * self-check. Any GPU failure short of `CaptchaError` (give-up bounds) falls
 * through to the next backend and finally CPU, restarting at counter 0 inside
 * what is left of the timeout. Forced `metal`/`cuda` never fall back.
 */
export function solveChallenge(
  challenge: Challenge,
  options?: SolveChallengeOptions,
): Solution {
  const rawBackend =
    (options?.backend ?? process.env[BACKEND_ENV] ?? "auto").trim().toLowerCase() ||
    "auto";
  if (!VALID_BACKENDS.has(rawBackend)) {
    throw new CaptchaError(
      `${BACKEND_ENV} must be auto, cpu, metal or cuda, got '${rawBackend}'`,
    );
  }
  const backend = rawBackend as AltchaBackendName;
  const maxAttempts = options?.maxAttempts ?? MAX_ATTEMPTS;
  const timeoutSeconds = options?.timeoutSeconds ?? TIMEOUT_SECONDS;
  const nowMs = options?.nowMs ?? (() => performance.now());
  const cpuSolve = options?.cpuSolve ?? solve;
  const started = nowMs();

  if (backend !== "cpu") {
    for (const [name, label, defaultSolver] of GPU_BACKENDS) {
      if (backend !== "auto" && backend !== name) {
        continue;
      }
      const solver =
        options?.backends && Object.prototype.hasOwnProperty.call(options.backends, name)
          ? options.backends[name]
          : defaultSolver;
      if (!solver) {
        if (backend === name) {
          throw new CaptchaError(
            `${label} backend requested by ${BACKEND_ENV}=${name} is unavailable: cannot solve`,
          );
        }
        continue;
      }
      try {
        return solver.solve(challenge, { maxAttempts, timeoutSeconds });
      } catch (err) {
        if (err instanceof CaptchaError) {
          throw err;
        }
        if (backend === name) {
          throw new CaptchaError(
            `${label} backend requested by ${BACKEND_ENV}=${name} is unavailable: cannot solve`,
          );
        }
      }
    }
  }

  const remainingSeconds = Math.max(0, timeoutSeconds - (nowMs() - started) / 1000);
  return cpuSolve(challenge, {
    maxAttempts,
    timeoutSeconds: remainingSeconds,
    nowMs,
    deriveKey: options?.deriveKey,
  });
}

function widgetTime(timeMs: number): number {
  const rounded = Math.round(timeMs * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** The base64 JSON payload the widget puts in its hidden form field. */
export function formFieldValue(challenge: Challenge, solution: Solution): string {
  const payload = {
    challenge: {
      parameters: challenge.parameters,
      signature: challenge.signature,
    },
    solution: {
      counter: solution.counter,
      derivedKey: solution.derivedKey,
      time: widgetTime(solution.timeMs),
    },
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}
