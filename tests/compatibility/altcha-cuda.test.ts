/**
 * CUDA GPU backend tests, mirroring `tests/test_altcha_cuda.py`.
 *
 * Three layers, so most of it runs without an NVIDIA GPU:
 * - the kernel source is compiled for the host with a tiny CUDA shim and
 *   checked against pbkdf2Sync (needs only a C++ compiler; skipped without one);
 * - error handling and the prefix/cost limits, with the CUDA addon absent;
 * - the live tests, skipped unless a CUDA device and driver are present.
 */
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BACKEND_ENV,
  type Challenge,
  parseChallenge,
  solve as solveCpu,
  solveChallenge,
} from "../../packages/sigaa-client/src/auth/altcha.js";
import * as altchaCuda from "../../packages/sigaa-client/src/auth/altcha-cuda.js";
import { CaptchaError } from "../../packages/core/src/domain/errors.js";

// Public playground challenge whose recorded widget answer is counter 377.
const PLAYGROUND = JSON.stringify({
  parameters: {
    algorithm: "PBKDF2/SHA-256",
    cost: 5000,
    keyLength: 32,
    keyPrefix: "00",
    nonce: "def62607ef45c3c00a49817fffeb3f03",
    salt: "9eef6216b095a7d52c421e64a2143baf",
  },
  signature: "5e3ff246feae497ec9cef9333aebe55ac1c076625a73b5c032b737f2aa347a9d",
});

const NONCE = "3016cc87fed81d41d9f0dc767169159f";
const SALT = "d22ddfafba367c98c9d14b0f6a8d3ced";

function derive(challenge: Challenge, counter: number): string {
  const nonce = Buffer.from(challenge.nonce, "hex");
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(counter, 0);
  return pbkdf2Sync(
    Buffer.concat([nonce, counterBuf]),
    Buffer.from(challenge.salt, "hex"),
    challenge.cost,
    32,
    "sha256",
  ).toString("hex");
}

function makeChallenge(
  prefix: string,
  opts?: { cost?: number; nonce?: string; salt?: string },
): Challenge {
  return {
    algorithm: "PBKDF2/SHA-256",
    cost: opts?.cost ?? 10,
    keyLength: 32,
    keyPrefix: prefix,
    nonce: opts?.nonce ?? NONCE,
    salt: opts?.salt ?? SALT,
    signature: "s".repeat(64),
    parameters: {},
  };
}

function withEnv<T>(name: string, value: string | undefined, fn: () => T): T {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

// --- the kernel source, run on the host --------------------------------------

const SHIM = `
#include <cstdio>
#include <cstdint>
#include <cstdlib>
#define __global__
#define __device__
#define __constant__ static const
#define __forceinline__ inline
struct U3 { unsigned x; };
static U3 threadIdx, blockIdx, blockDim;
static inline unsigned __funnelshift_r(unsigned lo, unsigned hi, unsigned n) {
  return (unsigned)((((uint64_t)hi << 32) | lo) >> (n & 31)); }
static inline unsigned atomicMin(unsigned *a, unsigned v) {
  unsigned o = *a; if (v < o) *a = v; return o; }
`;

const MAIN = `
int main(int argc, char **argv) {
  unsigned p[16];
  for (int i = 0; i < 16; i++) p[i] = (unsigned)strtoul(argv[1 + i], 0, 10);
  static unsigned out[16384 * 8];
  unsigned found = 0xFFFFFFFFu;
  blockDim.x = 1;
  for (unsigned g = 0; g < p[15]; g++) { blockIdx.x = g; threadIdx.x = 0; pbkdf2(p, out, &found); }
  printf("%u", found);
  if (found != 0xFFFFFFFFu) for (int i = 0; i < 8; i++) printf(" %08x", out[found * 8 + i]);
  printf("\\n");
  return 0;
}
`;

type HostKernel = (
  prefix: string,
  cost: number,
  base: number,
  count: number,
  nonce?: string,
  salt?: string,
) => { counter: number; key: string } | null;

function findCompiler(): string | null {
  for (const name of ["clang++", "g++"]) {
    const found = spawnSync(name, ["--version"], { encoding: "utf8" });
    if (found.status === 0) return name;
  }
  return null;
}

function buildHostKernel(t: TestContext): HostKernel | null {
  const compiler = findCompiler();
  if (compiler === null) {
    t.skip("no C++ compiler to run the kernel on the host");
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), "sigaa-ts-cuda-kernel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "kernel.cpp");
  const binary = join(dir, "kernel.bin");
  writeFileSync(source, SHIM + altchaCuda.SHADER_SOURCE + MAIN);
  const build = spawnSync(compiler, ["-O2", "-std=c++17", "-o", binary, source], {
    encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);

  return (prefix, cost, base, count, nonce = NONCE, salt = SALT) => {
    const nonceBuf = Buffer.from(nonce, "hex");
    const saltBuf = Buffer.from(salt, "hex");
    const words: number[] = [];
    for (let i = 0; i < 4; i++) words.push(nonceBuf.readUInt32BE(i * 4));
    for (let i = 0; i < 4; i++) words.push(saltBuf.readUInt32BE(i * 4));
    words.push(...altchaCuda.prefixTarget(prefix));
    words.push(base, cost, prefix.length, count);
    const run = spawnSync(binary, words.map(String), { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = run.stdout.split(/\s+/).filter(Boolean);
    const found = Number(out[0]);
    return found !== 0xffffffff ? { counter: found, key: out.slice(1).join("") } : null;
  };
}

test("host-compiled CUDA kernel reproduces pbkdf2Sync", (t) => {
  const hostKernel = buildHostKernel(t);
  if (!hostKernel) return;

  const challenge = parseChallenge(PLAYGROUND);
  const widget = hostKernel("00", challenge.cost, 0, 1000, challenge.nonce, challenge.salt);
  assert.equal(widget?.counter, 377);
  assert.equal(widget?.key, derive(challenge, 377));

  const selfCheck = hostKernel("00", 10, 0, 2000);
  assert.equal(selfCheck?.counter, altchaCuda.SELF_CHECK_COUNTER);
  assert.equal(selfCheck?.key, derive(makeChallenge("00"), altchaCuda.SELF_CHECK_COUNTER));

  // Prefix lengths in hex digits: odd ones end half-way through a byte, 8 is one word.
  for (const length of [1, 2, 3, 5, 7, 8, 9, 15, 16, 17, 31, 32]) {
    const prefix = derive(makeChallenge("00"), 12).slice(0, length);
    const hit = hostKernel(prefix, 10, 0, 100);
    assert.ok(hit !== null && hit.counter <= 12, `length ${length}`);
    assert.equal(hit.key, derive(makeChallenge("00"), hit.counter));
    assert.ok(hit.key.startsWith(prefix));
  }

  const offset = hostKernel("00", 10, 700, 100); // 752 is in 700..799
  assert.equal(offset?.counter, 52);

  assert.equal(hostKernel("00".repeat(16), 10, 0, 50), null);

  // The target pads an odd prefix with a 0 digit. A counter whose key has
  // another digit there must still hit: a byte-wide compare would miss it.
  let oddCounter = 0;
  while (derive(makeChallenge("00"), oddCounter)[3] === "0") oddCounter++;
  const oddKey = derive(makeChallenge("00"), oddCounter);
  assert.deepEqual(hostKernel(oddKey.slice(0, 3), 10, oddCounter, 1), {
    counter: 0,
    key: oddKey,
  });
});

// --- without the addon or a device --------------------------------------------

test("CUDA addon absent: init failure is remembered, not retried on every login", (t) => {
  if (altchaCuda.available()) {
    t.skip("a CUDA device is present on this machine");
    return;
  }
  altchaCuda.resetSolverState();
  try {
    assert.throws(
      () => altchaCuda.solve(makeChallenge("00")),
      (err: unknown) =>
        err instanceof altchaCuda.CudaUnavailable && /CUDA init failed/.test(err.message),
    );
    assert.equal(altchaCuda.getSolverState().kind, "failed");
  } finally {
    altchaCuda.resetSolverState();
  }
});

test("CUDA addon absent: available() is false", (t) => {
  if (process.platform === "linux" || process.platform === "win32") {
    t.skip("only meaningful where the CUDA addon is never built");
    return;
  }
  assert.equal(altchaCuda.available(), false);
});

test("CUDA addon absent: forced cuda is a captcha failure, auto is solved on CPU", (t) => {
  if (altchaCuda.available()) {
    t.skip("a CUDA device is present on this machine");
    return;
  }
  altchaCuda.resetSolverState();
  try {
    withEnv(BACKEND_ENV, "cuda", () => {
      assert.throws(
        () => solveChallenge(makeChallenge("00")),
        (err: unknown) =>
          err instanceof CaptchaError && /CUDA backend requested/.test(err.message),
      );
    });
    const challenge = makeChallenge("00");
    assert.equal(
      solveChallenge(challenge, { backends: { metal: null } }).counter,
      solveCpu(challenge).counter,
    );
  } finally {
    altchaCuda.resetSolverState();
  }
});

test("prefixTarget refuses prefixes the CUDA kernel cannot compare", () => {
  for (const prefix of ["zz", "0g", "0".repeat(33), ""]) {
    assert.throws(
      () => altchaCuda.prefixTarget(prefix),
      altchaCuda.CudaUnavailable,
      `should refuse ${JSON.stringify(prefix)}`,
    );
  }
});

test("prefixTarget packs hex digits big-endian", () => {
  for (const [prefix, target] of [
    ["00ff", [0x00ff0000, 0, 0, 0]],
    ["000", [0, 0, 0, 0]],
    ["abc", [0xabc00000, 0, 0, 0]],
    ["123456789", [0x12345678, 0x90000000, 0, 0]],
  ] as const) {
    assert.deepEqual(altchaCuda.prefixTarget(prefix), [...target]);
  }
});

test("CudaSolver refuses to construct on a machine the addon says has no device", () => {
  altchaCuda.resetSolverState();
  assert.throws(
    () =>
      new altchaCuda.CudaSolver({
        available: () => false,
        init: () => assert.fail("must not compile the kernel without a device"),
        runBatch: () => assert.fail("must not dispatch without a device"),
      }),
    (err: unknown) =>
      err instanceof altchaCuda.CudaUnavailable && /no CUDA device/.test(err.message),
  );
});

// --- live: a CUDA device and driver --------------------------------------------

test("CUDA live GPU tests (when a CUDA device and driver are available)", async (t) => {
  if (!altchaCuda.available()) {
    t.skip("no CUDA device on this machine");
    return;
  }
  altchaCuda.resetSolverState();

  await t.test("reproduces the official playground widget solution on CUDA GPU", () => {
    const solution = altchaCuda.solve(parseChallenge(PLAYGROUND));
    assert.equal(solution.counter, 377);
    assert.ok(solution.derivedKey.startsWith("00"));
  });

  await t.test("CUDA keys match pbkdf2Sync", () => {
    const challenge = parseChallenge(PLAYGROUND);
    const solution = altchaCuda.solve(challenge);
    assert.equal(solution.derivedKey, derive(challenge, solution.counter));
  });

  await t.test("solves deterministic mode on CUDA GPU", () => {
    const key = derive(makeChallenge("00"), 12);
    assert.equal(altchaCuda.solve(makeChallenge(key.slice(0, 32))).counter, 12);
  });

  await t.test("solveChallenge auto routes through CUDA GPU with identical output", () => {
    const challenge = parseChallenge(PLAYGROUND);
    const solution = solveChallenge(challenge, { backends: { metal: null } });
    assert.equal(solution.counter, 377);
    assert.equal(solution.derivedKey, derive(challenge, 377));
  });

  await t.test("odd-length prefixes are solved like the CPU solves them", () => {
    for (const prefix of ["0", "000", "00000"]) {
      const challenge = makeChallenge(prefix);
      const gpu = altchaCuda.solve(challenge, { maxAttempts: 2_000_000 });
      const cpu = solveCpu(challenge, { maxAttempts: 2_000_000 });
      assert.deepEqual([gpu.counter, gpu.derivedKey], [cpu.counter, cpu.derivedKey]);
    }
  });

  await t.test("foreign key from another dispatch is refused", () => {
    const challenge = makeChallenge("00");
    altchaCuda.solve(challenge);
    const st = altchaCuda.getSolverState();
    assert.equal(st.kind, "ready");
    const foreign =
      "00" + derive(makeChallenge("00", { nonce: randomBytes(16).toString("hex") }), 0).slice(2);
    st.solver.runBatchOverride = () => ({ offset: 0, key: foreign });
    try {
      assert.throws(
        () => altchaCuda.solve(challenge),
        (err: unknown) =>
          err instanceof altchaCuda.CudaUnavailable && /disagrees with hashlib/.test(err.message),
      );
    } finally {
      st.solver.runBatchOverride = null;
    }
  });

  await t.test("give-up bounds match the CPU solver", () => {
    const unreachable = makeChallenge("00".repeat(16));
    assert.throws(
      () => altchaCuda.solve(unreachable, { maxAttempts: 10 }),
      (err: unknown) => err instanceof CaptchaError && /after 10 attempts/.test(err.message),
    );
    assert.throws(
      () => solveCpu(unreachable, { maxAttempts: 10 }),
      (err: unknown) => err instanceof CaptchaError && /after 10 attempts/.test(err.message),
    );
  });

  await t.test("cost exceeding the CUDA dispatch safety bound is left to CPU", () => {
    assert.throws(
      () => altchaCuda.solve(makeChallenge("00", { cost: altchaCuda.MAX_COST + 1 })),
      (err: unknown) =>
        err instanceof altchaCuda.CudaUnavailable && /cost/.test(err.message),
    );
  });
});
