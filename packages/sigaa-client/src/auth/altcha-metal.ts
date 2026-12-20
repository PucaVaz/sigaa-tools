/**
 * Metal (Apple GPU) backend for the ALTCHA proof-of-work.
 *
 * Mirrors `sigaa/altcha_metal.py`: compiles the embedded MSL SHA-256 PBKDF2
 * kernel at runtime via the optional N-API Metal addon (`altcha_metal.node`),
 * self-checks on first use against `node:crypto` `pbkdf2Sync`, dispatches
 * doubling batches (`4096..16384`), and re-verifies every winning counter on
 * the CPU before returning it.
 *
 * On any failure (non-macOS, unbuilt addon, no Metal device, compile error,
 * unsupported prefix/cost, wrong output), raises `MetalUnavailable` so
 * `solveChallenge` falls back transparently to CUDA/CPU in `auto` mode.
 */
import { pbkdf2Sync } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { CaptchaError } from "../../../core/src/domain/errors.js";
import {
  MAX_ATTEMPTS,
  MAX_COUNTER,
  TIMEOUT_SECONDS,
  type Challenge,
  type Solution,
} from "./altcha-types.js";

export const MAX_PREFIX_BYTES = 16;
export const REQUIRED_NONCE_SALT = 16;

export const BATCH_START = 4096;
export const MAX_BATCH = 16384;
export const MAX_COST = 150_000;

export const SELF_CHECK_NONCE = "3016cc87fed81d41d9f0dc767169159f";
export const SELF_CHECK_SALT = "d22ddfafba367c98c9d14b0f6a8d3ced";
export const SELF_CHECK_COST = 10;
export const SELF_CHECK_COUNTER = 752;

export const SHADER_SOURCE = `
#include <metal_stdlib>
using namespace metal;

constant uint K[64] = {
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
constant uint IV[8] = {0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
                       0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19};

static inline uint rotr(uint x, uint n) { return (x >> n) | (x << (32 - n)); }

#define S0(x)  (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22))
#define S1(x)  (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25))
#define s0(x)  (rotr(x, 7) ^ rotr(x, 18) ^ ((x) >> 3))
#define s1(x)  (rotr(x, 17) ^ rotr(x, 19) ^ ((x) >> 10))
#define CH(e, f, g)  ((g) ^ ((e) & ((f) ^ (g))))
#define MAJ(a, b, c) (((a) & (b)) | ((c) & ((a) | (b))))
#define EXP(i) w[(i) & 15] += s1(w[((i) - 2) & 15]) + w[((i) - 7) & 15] + s0(w[((i) - 15) & 15])
#define RND(a, b, c, d, e, f, g, h, i) { \\
    uint t1 = h + S1(e) + CH(e, f, g) + K[i] + w[(i) & 15]; \\
    h = t1 + S0(a) + MAJ(a, b, c); d += t1; }
#define RNDE(a, b, c, d, e, f, g, h, i) { EXP(i); RND(a, b, c, d, e, f, g, h, i) }
#define R8(R, i) \\
    R(a, b, c, d, e, f, g, h, (i));     R(h, a, b, c, d, e, f, g, (i) + 1); \\
    R(g, h, a, b, c, d, e, f, (i) + 2); R(f, g, h, a, b, c, d, e, (i) + 3); \\
    R(e, f, g, h, a, b, c, d, (i) + 4); R(d, e, f, g, h, a, b, c, (i) + 5); \\
    R(c, d, e, f, g, h, a, b, (i) + 6); R(b, c, d, e, f, g, h, a, (i) + 7);

static inline __attribute__((always_inline)) void compress(thread uint *st, thread const uint *blk) {
  uint w[16];
  #pragma unroll
  for (int i = 0; i < 16; i++) w[i] = blk[i];
  uint a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
  R8(RND, 0)  R8(RND, 8)
  R8(RNDE, 16) R8(RNDE, 24) R8(RNDE, 32) R8(RNDE, 40) R8(RNDE, 48) R8(RNDE, 56)
  st[0] += a; st[1] += b; st[2] += c; st[3] += d; st[4] += e; st[5] += f; st[6] += g; st[7] += h;
}

struct Params {
  uint nonce[4]; uint salt[4]; uint target[4];
  uint base; uint cost; uint plen; uint count;
};

static bool prefix_hit(thread const uint *t, constant uint *tgt, uint n) {
  uint full = n >> 2u;
  for (uint i = 0; i < full; ++i) if (t[i] != tgt[i]) return false;
  uint rem = n & 3u;
  if (rem) {
    uint shift = 8u * (4u - rem);
    if ((t[full] >> shift) != (tgt[full] >> shift)) return false;
  }
  return true;
}

static inline __attribute__((always_inline))
void pbkdf2_body(constant Params &p, device uint *out, device atomic_uint *found, uint gid) {
  if (gid >= p.count) return;
  uint blk[16];

  uint ist[8], ost[8];
  for (int i = 0; i < 8; i++) { ist[i] = IV[i]; ost[i] = IV[i]; }
  for (int i = 0; i < 16; i++) blk[i] = (i < 4 ? p.nonce[i] : (i == 4 ? p.base + gid : 0u)) ^ 0x36363636u;
  compress(ist, blk);
  for (int i = 0; i < 16; i++) blk[i] ^= 0x36363636u ^ 0x5c5c5c5cu;
  compress(ost, blk);

  uint st[8], u[8], t[8];
  for (int i = 0; i < 8; i++) st[i] = ist[i];
  for (int i = 0; i < 4; i++) blk[i] = p.salt[i];
  blk[4] = 1; blk[5] = 0x80000000u;
  for (int i = 6; i < 15; i++) blk[i] = 0;
  blk[15] = (64 + 20) * 8;
  compress(st, blk);
  for (int i = 0; i < 8; i++) blk[i] = st[i];
  blk[8] = 0x80000000u;
  for (int i = 9; i < 15; i++) blk[i] = 0;
  blk[15] = (64 + 32) * 8;
  for (int i = 0; i < 8; i++) st[i] = ost[i];
  compress(st, blk);
  for (int i = 0; i < 8; i++) { u[i] = st[i]; t[i] = st[i]; }

  for (uint it = 1; it < p.cost; it++) {
    #pragma unroll
    for (int i = 0; i < 8; i++) { blk[i] = u[i]; st[i] = ist[i]; }
    blk[8] = 0x80000000u; blk[9] = 0; blk[10] = 0; blk[11] = 0;
    blk[12] = 0; blk[13] = 0; blk[14] = 0; blk[15] = (64 + 32) * 8;
    compress(st, blk);
    #pragma unroll
    for (int i = 0; i < 8; i++) { blk[i] = st[i]; st[i] = ost[i]; }
    compress(st, blk);
    #pragma unroll
    for (int i = 0; i < 8; i++) { u[i] = st[i]; t[i] ^= st[i]; }
  }

  for (int i = 0; i < 8; i++) out[gid * 8 + i] = t[i];
  if (prefix_hit(t, p.target, p.plen)) {
    atomic_fetch_min_explicit(found, gid, memory_order_relaxed);
  }
}

kernel void pbkdf2(constant Params &p [[buffer(0)]], device uint *out [[buffer(1)]],
                   device atomic_uint *found [[buffer(2)]], uint gid [[thread_position_in_grid]]) {
  pbkdf2_body(p, out, found, gid);
}
`;

export class MetalUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetalUnavailable";
  }
}

export interface NativeMetalAddon {
  available(): boolean;
  init(shaderSource: string, maxBatch: number): void;
  runBatch(params: Uint8Array): { found: number; key: Buffer } | null;
}

type SolverState =
  | { kind: "new" }
  | { kind: "ready"; solver: MetalSolver }
  | { kind: "failed"; error: MetalUnavailable };

let state: SolverState = { kind: "new" };

const require = createRequire(import.meta.url);

function addonCandidatePaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    resolve(here, "../../native/altcha_metal.node"),
    resolve(here, "../../../../packages/sigaa-client/native/altcha_metal.node"),
  ];
}

function loadNativeAddon(): NativeMetalAddon {
  if (process.platform !== "darwin") {
    throw new MetalUnavailable("Metal backend is only available on macOS");
  }
  for (const candidate of addonCandidatePaths()) {
    if (existsSync(candidate)) {
      try {
        return require(candidate) as NativeMetalAddon;
      } catch (err) {
        throw new MetalUnavailable(
          `failed to load Metal addon: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  throw new MetalUnavailable(
    "Metal native addon is not built (run `npm run build:metal` on macOS)",
  );
}

/** Whether this machine has a built Metal addon and a Metal GPU device. */
export function available(): boolean {
  try {
    return loadNativeAddon().available();
  } catch {
    return false;
  }
}

export function wholeBytePrefix(keyPrefix: string): Buffer {
  if (keyPrefix.length % 2 !== 0) {
    throw new MetalUnavailable("GPU kernel compares whole-byte prefixes only");
  }
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(keyPrefix)) {
    throw new MetalUnavailable("GPU kernel needs a hexadecimal prefix");
  }
  const prefix = Buffer.from(keyPrefix, "hex");
  if (prefix.length < 1 || prefix.length > MAX_PREFIX_BYTES) {
    throw new MetalUnavailable(
      `GPU kernel compares prefixes of 1..${MAX_PREFIX_BYTES} bytes`,
    );
  }
  return prefix;
}

function decodeNativeKey(raw: Uint8Array): string {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = Buffer.allocUnsafe(32);
  for (let i = 0; i < 8; i++) {
    out.writeUInt32BE(buf.readUInt32LE(i * 4), i * 4);
  }
  return out.toString("hex");
}

function packParams(
  nonce: Buffer,
  salt: Buffer,
  target: readonly [number, number, number, number],
  prefixBytes: number,
  cost: number,
  base: number,
  count: number,
): Buffer {
  const params = Buffer.allocUnsafe(16 * 4);
  for (let i = 0; i < 4; i++) {
    params.writeUInt32LE(nonce.readUInt32BE(i * 4), i * 4);
  }
  for (let i = 0; i < 4; i++) {
    params.writeUInt32LE(salt.readUInt32BE(i * 4), (4 + i) * 4);
  }
  for (let i = 0; i < 4; i++) {
    params.writeUInt32LE(target[i] >>> 0, (8 + i) * 4);
  }
  params.writeUInt32LE(base >>> 0, 12 * 4);
  params.writeUInt32LE(cost >>> 0, 13 * 4);
  params.writeUInt32LE(prefixBytes >>> 0, 14 * 4);
  params.writeUInt32LE(count >>> 0, 15 * 4);
  return params;
}

function deriveCpuSha256(
  nonce: Buffer,
  salt: Buffer,
  counter: number,
  cost: number,
): string {
  const input = Buffer.allocUnsafe(nonce.length + 4);
  nonce.copy(input, 0);
  input.writeUInt32BE(counter >>> 0, nonce.length);
  return pbkdf2Sync(input, salt, cost, 32, "sha256").toString("hex");
}

export class MetalSolver {
  private readonly addon: NativeMetalAddon;
  public runBatchOverride:
    | ((
        nonce: Buffer,
        salt: Buffer,
        target: readonly [number, number, number, number],
        prefixBytes: number,
        cost: number,
        base: number,
        count: number,
      ) => { offset: number; key: string } | null)
    | null = null;

  constructor(addon?: NativeMetalAddon) {
    this.addon = addon ?? loadNativeAddon();
    if (!this.addon.available()) {
      throw new MetalUnavailable("no Metal device on this machine");
    }
    try {
      this.addon.init(SHADER_SOURCE, MAX_BATCH);
    } catch (err) {
      throw new MetalUnavailable(
        err instanceof Error ? err.message : String(err),
      );
    }
    this.selfCheck();
  }

  solve(
    challenge: Challenge,
    options?: { maxAttempts?: number; timeoutSeconds?: number },
  ): Solution {
    const maxAttempts = options?.maxAttempts ?? MAX_ATTEMPTS;
    const timeoutSeconds = options?.timeoutSeconds ?? TIMEOUT_SECONDS;

    if (challenge.algorithm !== "PBKDF2/SHA-256" || challenge.keyLength !== 32) {
      throw new MetalUnavailable(
        "GPU kernel only does PBKDF2/SHA-256 with 32-byte keys",
      );
    }
    if (
      !/^(?:[0-9a-fA-F]{2})+$/.test(challenge.nonce) ||
      !/^(?:[0-9a-fA-F]{2})+$/.test(challenge.salt)
    ) {
      throw new MetalUnavailable("GPU kernel needs hexadecimal nonce and salt");
    }
    const nonce = Buffer.from(challenge.nonce, "hex");
    const salt = Buffer.from(challenge.salt, "hex");
    if (nonce.length !== REQUIRED_NONCE_SALT || salt.length !== REQUIRED_NONCE_SALT) {
      throw new MetalUnavailable("GPU kernel expects a 16-byte nonce and salt");
    }
    if (challenge.cost > MAX_COST) {
      throw new MetalUnavailable(
        `GPU dispatch would outlast the timeout check above cost ${MAX_COST}`,
      );
    }
    const prefix = wholeBytePrefix(challenge.keyPrefix);
    const target: [number, number, number, number] = [0, 0, 0, 0];
    for (let i = 0; i < prefix.length; i++) {
      target[i >> 2] = (target[i >> 2] | (prefix[i] << (8 * (3 - (i & 3))))) >>> 0;
    }

    const started = performance.now();
    const limit = Math.min(maxAttempts, MAX_COUNTER + 1);
    let base = 0;
    let batch = BATCH_START;
    while (base < limit) {
      batch = Math.min(batch, limit - base);
      const hit = this.runBatch(
        nonce,
        salt,
        target,
        prefix.length,
        challenge.cost,
        base,
        batch,
      );
      if (hit !== null) {
        const counter = base + hit.offset;
        MetalSolver.verify(challenge, nonce, salt, counter, hit.key);
        return Object.freeze({
          counter,
          derivedKey: hit.key,
          timeMs: performance.now() - started,
        });
      }
      base += batch;
      batch = Math.min(batch * 2, MAX_BATCH);
      if ((performance.now() - started) / 1000 > timeoutSeconds) {
        throw new CaptchaError(
          `ALTCHA not solved within ${timeoutSeconds}s (${base} attempts, prefix '${challenge.keyPrefix}')`,
        );
      }
    }
    throw new CaptchaError(
      `ALTCHA not solved after ${maxAttempts} attempts (prefix '${challenge.keyPrefix}')`,
    );
  }

  static verify(
    challenge: Challenge,
    nonce: Buffer,
    salt: Buffer,
    counter: number,
    key: string,
  ): void {
    const expected = deriveCpuSha256(nonce, salt, counter, challenge.cost);
    if (key !== expected || !expected.startsWith(challenge.keyPrefix.toLowerCase())) {
      throw new MetalUnavailable(
        "GPU answer disagrees with hashlib at the winning counter",
      );
    }
  }

  private runBatch(
    nonce: Buffer,
    salt: Buffer,
    target: readonly [number, number, number, number],
    prefixBytes: number,
    cost: number,
    base: number,
    count: number,
  ): { offset: number; key: string } | null {
    if (this.runBatchOverride) {
      return this.runBatchOverride(nonce, salt, target, prefixBytes, cost, base, count);
    }
    const params = packParams(nonce, salt, target, prefixBytes, cost, base, count);
    let result: { found: number; key: Buffer } | null;
    try {
      result = this.addon.runBatch(params);
    } catch (err) {
      throw new MetalUnavailable(
        err instanceof Error ? err.message : String(err),
      );
    }
    if (result === null) {
      return null;
    }
    return { offset: result.found, key: decodeNativeKey(result.key) };
  }

  private selfCheck(): void {
    const nonce = Buffer.from(SELF_CHECK_NONCE, "hex");
    const salt = Buffer.from(SELF_CHECK_SALT, "hex");
    const hit = this.runBatch(
      nonce,
      salt,
      [0, 0, 0, 0],
      1,
      SELF_CHECK_COST,
      SELF_CHECK_COUNTER,
      1,
    );
    if (hit === null || hit.offset !== 0) {
      throw new MetalUnavailable("GPU self-check did not produce its known key");
    }
    const expected = deriveCpuSha256(nonce, salt, SELF_CHECK_COUNTER, SELF_CHECK_COST);
    if (hit.key !== expected) {
      throw new MetalUnavailable("GPU output disagrees with hashlib at the self-check");
    }
  }
}

/** Solve on the Apple Metal GPU, or raise `MetalUnavailable` to fall back. */
export function solve(
  challenge: Challenge,
  options?: { maxAttempts?: number; timeoutSeconds?: number },
): Solution {
  if (state.kind === "failed") {
    throw state.error;
  }
  if (state.kind !== "ready") {
    try {
      const solver = new MetalSolver();
      state = { kind: "ready", solver };
    } catch (err) {
      const failure =
        err instanceof MetalUnavailable
          ? err
          : new MetalUnavailable(
              `Metal init failed: ${err instanceof Error ? err.message : String(err)}`,
            );
      state = { kind: "failed", error: failure };
      throw failure;
    }
  }
  return state.solver.solve(challenge, options);
}

/** Internal test hooks matching Python's `_STATE` inspection. */
export function getSolverState(): SolverState {
  return state;
}

export function resetSolverState(): void {
  state = { kind: "new" };
}
