/**
 * Metal GPU backend tests, mirroring `tests/test_altcha_metal.py`.
 *
 * Non-device tests (prefix limits, cost limits, foreign-key verification via
 * mock addon) run everywhere; live GPU tests run on machines with a built
 * Metal addon and Metal GPU (skipped cleanly elsewhere).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";

import {
  BACKEND_ENV,
  type Challenge,
  parseChallenge,
  solve as solveCpu,
  solveChallenge,
} from "../../packages/sigaa-client/src/auth/altcha.js";
import * as altchaMetal from "../../packages/sigaa-client/src/auth/altcha-metal.js";
import { CaptchaError } from "../../packages/core/src/domain/errors.js";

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

test("wholeBytePrefix rejects prefixes the Metal kernel cannot compare", () => {
  for (const prefix of ["0", "000", "zz", "00".repeat(17)]) {
    assert.throws(
      () => altchaMetal.wholeBytePrefix(prefix),
      altchaMetal.MetalUnavailable,
      `should refuse ${prefix}`,
    );
  }
});

test("Metal live GPU tests (when Metal addon and device are available)", async (t) => {
  if (!altchaMetal.available()) {
    t.skip("no Metal addon/device on this machine");
    return;
  }

  await t.test("reproduces the official playground widget solution on Metal GPU", () => {
    const challenge = parseChallenge(PLAYGROUND);
    const solution = altchaMetal.solve(challenge);
    assert.equal(solution.counter, 377);
    assert.ok(solution.derivedKey.startsWith("00"));
    assert.equal(solution.derivedKey, derive(challenge, 377));
  });

  await t.test("solves deterministic mode on Metal GPU", () => {
    const key = derive(makeChallenge("00"), 12);
    const challenge = parseChallenge(
      JSON.stringify({
        parameters: {
          algorithm: "PBKDF2/SHA-256",
          cost: 10,
          keyLength: 32,
          keyPrefix: key.slice(0, 32),
          nonce: NONCE,
          salt: SALT,
        },
        signature: "s".repeat(64),
      }),
    );
    assert.equal(altchaMetal.solve(challenge).counter, 12);
  });

  await t.test("solveChallenge auto routes through Metal GPU with identical output", () => {
    const challenge = parseChallenge(PLAYGROUND);
    const solution = withEnv(BACKEND_ENV, "auto", () => solveChallenge(challenge));
    assert.equal(solution.counter, 377);
    assert.equal(solution.derivedKey, derive(challenge, 377));
    assert.equal(altchaMetal.getSolverState().kind, "ready");
  });

  await t.test("prefixes the Metal kernel cannot compare fall back to CPU", () => {
    for (const prefix of ["0", "000", "zz", "00".repeat(17)]) {
      assert.throws(
        () => altchaMetal.solve(makeChallenge(prefix), { maxAttempts: 20 }),
        altchaMetal.MetalUnavailable,
      );
    }
    for (const prefix of ["0", "000"]) {
      const challenge = makeChallenge(prefix);
      const solution = withEnv(BACKEND_ENV, "auto", () => solveChallenge(challenge));
      const cpu = solveCpu(challenge);
      assert.equal(solution.counter, cpu.counter);
      assert.equal(solution.derivedKey, cpu.derivedKey);
    }
  });

  await t.test("forced metal refuses odd-length prefixes", () => {
    withEnv(BACKEND_ENV, "metal", () => {
      assert.throws(
        () => solveChallenge(makeChallenge("0")),
        (err: unknown) =>
          err instanceof CaptchaError && /Metal backend requested/.test(err.message),
      );
    });
  });

  await t.test("foreign key from another dispatch is refused and falls back to CPU", () => {
    const challenge = makeChallenge("00");
    altchaMetal.solve(challenge);
    const st = altchaMetal.getSolverState();
    assert.equal(st.kind, "ready");
    const foreign =
      "00" +
      derive(makeChallenge("00", { nonce: randomBytes(16).toString("hex") }), 0).slice(2);
    st.solver.runBatchOverride = () => ({ offset: 0, key: foreign });
    try {
      assert.throws(
        () => altchaMetal.solve(challenge),
        (err: unknown) =>
          err instanceof altchaMetal.MetalUnavailable &&
          /disagrees with hashlib/.test(err.message),
      );
      const solution = withEnv(BACKEND_ENV, "auto", () => solveChallenge(challenge));
      assert.equal(solution.derivedKey, derive(challenge, solution.counter));
      assert.equal(solution.counter, solveCpu(challenge).counter);
    } finally {
      st.solver.runBatchOverride = null;
    }
  });

  await t.test("concurrent solves across 6 worker_threads each get their own key", async () => {
    const moduleUrl = new URL(
      "../../packages/sigaa-client/src/auth/altcha-metal.js",
      import.meta.url,
    ).href;
    const workerCode = `
      import { parentPort, workerData } from "node:worker_threads";
      import { pbkdf2Sync, randomBytes } from "node:crypto";
      const altchaMetal = await import(workerData.moduleUrl);
      const wrong = [];
      for (let i = 0; i < 20; i++) {
        const nonceHex = randomBytes(16).toString("hex");
        const saltHex = randomBytes(16).toString("hex");
        const challenge = {
          algorithm: "PBKDF2/SHA-256",
          cost: 50,
          keyLength: 32,
          keyPrefix: "00",
          nonce: nonceHex,
          salt: saltHex,
          signature: "s".repeat(64),
          parameters: {},
        };
        const sol = altchaMetal.solve(challenge);
        const nonce = Buffer.from(nonceHex, "hex");
        const counterBuf = Buffer.alloc(4);
        counterBuf.writeUInt32BE(sol.counter, 0);
        const expected = pbkdf2Sync(
          Buffer.concat([nonce, counterBuf]),
          Buffer.from(saltHex, "hex"),
          50,
          32,
          "sha256",
        ).toString("hex");
        if (sol.derivedKey !== expected) wrong.push(sol.counter);
      }
      parentPort.postMessage(wrong);
    `;

    const results = await Promise.all(
      Array.from({ length: 6 }, () => {
        return new Promise<number[]>((resolvePromise, rejectPromise) => {
          const worker = new Worker(workerCode, {
            eval: true,
            workerData: { moduleUrl },
          });
          worker.on("message", resolvePromise);
          worker.on("error", rejectPromise);
          worker.on("exit", (code) => {
            if (code !== 0) rejectPromise(new Error(`worker exited ${code}`));
          });
        });
      }),
    );
    assert.deepEqual(results.flat(), []);
  });

  await t.test("give-up bounds match the CPU solver", () => {
    const unreachable = makeChallenge("00".repeat(16));
    assert.throws(
      () => altchaMetal.solve(unreachable, { maxAttempts: 10 }),
      (err: unknown) => err instanceof CaptchaError && /after 10 attempts/.test(err.message),
    );
    assert.throws(
      () => solveCpu(unreachable, { maxAttempts: 10 }),
      (err: unknown) => err instanceof CaptchaError && /after 10 attempts/.test(err.message),
    );
  });

  await t.test("cost exceeding Metal dispatch safety bound is left to CPU", () => {
    assert.throws(
      () => altchaMetal.solve(makeChallenge("00", { cost: altchaMetal.MAX_COST + 1 })),
      (err: unknown) =>
        err instanceof altchaMetal.MetalUnavailable && /cost/.test(err.message),
    );
  });
});
