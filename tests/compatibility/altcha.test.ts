/**
 * ALTCHA proof-of-work tests against recorded official widget vectors,
 * Python reference parity, staged errors, and backend dispatch contracts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { referencePython } from "../support/reference-python.js";

import {
  BACKEND_ENV,
  MAX_COST,
  MAX_KEY_LENGTH,
  type BackendSolver,
  type Challenge,
  type Solution,
  formFieldValue,
  parseChallenge,
  solve,
  solveChallenge,
} from "../../packages/sigaa-client/src/auth/altcha.js";
import {
  CaptchaError,
  STAGE_AUTH,
  errorStage,
} from "../../packages/core/src/domain/errors.js";

// Real public challenge served by /sigaa/gerarDesafioCaptcha (expired; no session data).
const SIGAA_CHALLENGE = JSON.parse(
  '{"parameters":{"algorithm":"PBKDF2/SHA-256","cost":5000,"expiresAt":1794830960,' +
    '"keyLength":32,"keyPrefix":"00","nonce":"f3903dcbb0b2a2d5643cb2d1deeb718d",' +
    '"salt":"d5965c8037867402a56ef4a9e3b0a238"},' +
    '"signature":"8f6594573c2bf3f67f46d6f9f6b86c7107541a425671a8b6884e2164b2000629"}',
);

// Recorded widget output from playground.altcha.org: counter 377.
const PLAYGROUND_NONCE = "def62607ef45c3c00a49817fffeb3f03";
const PLAYGROUND_SALT = "9eef6216b095a7d52c421e64a2143baf";
const PLAYGROUND_COUNTER = 377;
const PLAYGROUND_KEY =
  "009357f88ba40f5121a622711de129e181a922d34091644bc6cb2906ef0eeab7";

function derive(
  nonceHex: string,
  saltHex: string,
  counter: number,
  cost: number,
  length = 32,
  digest = "sha256",
): string {
  const nonce = Buffer.from(nonceHex, "hex");
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(counter, 0);
  return pbkdf2Sync(
    Buffer.concat([nonce, counterBuf]),
    Buffer.from(saltHex, "hex"),
    cost,
    length,
    digest,
  ).toString("hex");
}

function playgroundChallenge(): Challenge {
  return {
    algorithm: "PBKDF2/SHA-256",
    cost: 5000,
    keyLength: 32,
    keyPrefix: "00",
    nonce: PLAYGROUND_NONCE,
    salt: PLAYGROUND_SALT,
    signature:
      "25f23f1b6cf746a212bcf1ee73ddb64f13c6c3b0b5fd7bc0f7bc71d0b06129da",
    parameters: {
      algorithm: "PBKDF2/SHA-256",
      cost: 5000,
      keyLength: 32,
      keyPrefix: "00",
      nonce: PLAYGROUND_NONCE,
      salt: PLAYGROUND_SALT,
    },
  };
}

const EASY_NONCE = "3016cc87fed81d41d9f0dc767169159f";
const EASY_SALT = "d22ddfafba367c98c9d14b0f6a8d3ced";
const EASY_CHALLENGE: Challenge = {
  algorithm: "PBKDF2/SHA-256",
  cost: 10,
  keyLength: 32,
  keyPrefix: derive(EASY_NONCE, EASY_SALT, 12, 10).slice(0, 32),
  nonce: EASY_NONCE,
  salt: EASY_SALT,
  signature: "s".repeat(64),
  parameters: {},
};

function makeStubBackend(options?: {
  fail?: boolean;
  error?: Error;
}): BackendSolver & { calls: Challenge[] } {
  const calls: Challenge[] = [];
  const err = options?.error ?? (options?.fail ? new Error("no device") : null);
  return {
    calls,
    solve(challenge) {
      calls.push(challenge);
      if (err) throw err;
      return { counter: 1, derivedKey: "00ff", timeMs: 1.0 };
    },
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

test("solve reproduces the official playground widget solution", () => {
  const solution = solve(playgroundChallenge());

  assert.equal(solution.counter, PLAYGROUND_COUNTER);
  assert.equal(solution.derivedKey, PLAYGROUND_KEY);
  assert.equal(
    solution.derivedKey,
    derive(PLAYGROUND_NONCE, PLAYGROUND_SALT, 377, 5000),
  );
});

test("deterministic mode finds the published counter", () => {
  const key = derive(EASY_NONCE, EASY_SALT, 12, 10);
  const challenge: Challenge = {
    algorithm: "PBKDF2/SHA-256",
    cost: 10,
    keyLength: 32,
    keyPrefix: key.slice(0, 32),
    nonce: EASY_NONCE,
    salt: EASY_SALT,
    signature: "s".repeat(64),
    parameters: { keyPrefix: key.slice(0, 32) },
  };

  const solution = solve(challenge);
  assert.equal(solution.counter, 12);
  assert.equal(solution.derivedKey, key);
});

test("solve supports PBKDF2/SHA-384 and PBKDF2/SHA-512", () => {
  for (const [algorithm, digest, keyLength] of [
    ["PBKDF2/SHA-384", "sha384", 48],
    ["PBKDF2/SHA-512", "sha512", 64],
  ] as const) {
    const key = derive(EASY_NONCE, EASY_SALT, 7, 10, keyLength, digest);
    const challenge: Challenge = {
      algorithm,
      cost: 10,
      keyLength,
      keyPrefix: key.slice(0, 16),
      nonce: EASY_NONCE,
      salt: EASY_SALT,
      signature: "s".repeat(64),
      parameters: {},
    };
    const solution = solve(challenge);
    assert.equal(solution.counter, 7);
    assert.equal(solution.derivedKey, key);
  }
});

test("parseChallenge parses the challenge SIGAA serves", () => {
  const challenge = parseChallenge(JSON.stringify(SIGAA_CHALLENGE));

  assert.equal(challenge.algorithm, "PBKDF2/SHA-256");
  assert.equal(challenge.cost, 5000);
  assert.equal(challenge.keyPrefix, "00");
  assert.equal(challenge.keyLength, 32);
  assert.deepEqual(challenge.parameters, SIGAA_CHALLENGE.parameters);
  assert.equal(challenge.signature, SIGAA_CHALLENGE.signature);
});

test("formFieldValue matches exact official widget base64 JSON payload", () => {
  const challenge = parseChallenge(JSON.stringify(SIGAA_CHALLENGE));
  const solution: Solution = {
    counter: 123,
    derivedKey: "00ab",
    timeMs: 128.8,
  };

  const field = formFieldValue(challenge, solution);
  const decoded = Buffer.from(field, "base64").toString("utf8");

  assert.equal(
    decoded,
    JSON.stringify({
      challenge: {
        parameters: SIGAA_CHALLENGE.parameters,
        signature: SIGAA_CHALLENGE.signature,
      },
      solution: { counter: 123, derivedKey: "00ab", time: 128.8 },
    }),
  );
});

test("parseChallenge refuses malformed, unsupported, or out-of-bounds payloads", () => {
  const invalidPayloads = [
    "",
    "not json",
    "[1, 2]",
    '{"signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}}',
    '{"parameters": {"algorithm": "SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "ARGON2ID", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "SCRYPT", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 0, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1.5, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "nothex", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "abc", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "nothex"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd", "keyLength": 0}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd", "keyLength": null}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": ""}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": true, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}',
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd", "keyLength": true}, "signature": "x"}',
    `{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": ${MAX_COST + 1}, "keyPrefix": "00", "nonce": "ab", "salt": "cd"}, "signature": "x"}`,
    `{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "00", "nonce": "ab", "salt": "cd", "keyLength": ${MAX_KEY_LENGTH + 1}}, "signature": "x"}`,
    '{"parameters": {"algorithm": "PBKDF2/SHA-256", "cost": 1, "keyPrefix": "0000", "nonce": "ab", "salt": "cd", "keyLength": 1}, "signature": "x"}',
  ];

  for (const text of invalidPayloads) {
    assert.throws(() => parseChallenge(text), CaptchaError, `should reject: ${text}`);
  }
});

test("parseChallenge accepts largest allowed cost and keyLength", () => {
  const body = {
    parameters: {
      algorithm: "PBKDF2/SHA-512",
      cost: MAX_COST,
      keyLength: MAX_KEY_LENGTH,
      keyPrefix: "00",
      nonce: "ab",
      salt: "cd",
    },
    signature: "x",
  };
  const challenge = parseChallenge(JSON.stringify(body));
  assert.equal(challenge.cost, MAX_COST);
  assert.equal(challenge.keyLength, MAX_KEY_LENGTH);
});

test("solve gives up when prefix is out of reach and counts exact derivations", () => {
  const derivations: Buffer[] = [];
  const unreachable: Challenge = {
    algorithm: "PBKDF2/SHA-256",
    cost: 10,
    keyLength: 32,
    keyPrefix: "00".repeat(16),
    nonce: "ab",
    salt: "cd",
    signature: "s".repeat(64),
    parameters: {},
  };

  assert.throws(
    () =>
      solve(unreachable, {
        maxAttempts: 10,
        deriveKey: (digest, password, salt, iterations, keylen) => {
          derivations.push(Buffer.from(password));
          return pbkdf2Sync(password, salt, iterations, keylen, digest);
        },
      }),
    (err: unknown) => err instanceof CaptchaError && /10 attempts/.test(err.message),
  );

  assert.equal(derivations.length, 10);
  const expectedLast = Buffer.concat([
    Buffer.from("ab", "hex"),
    Buffer.from([0, 0, 0, 9]),
  ]);
  assert.deepEqual(derivations[derivations.length - 1], expectedLast);
});

test("solve stops when timeoutSeconds is exceeded", () => {
  let tick = 0;
  const times = [1000, 1000, 3500];
  const unreachable: Challenge = {
    algorithm: "PBKDF2/SHA-256",
    cost: 10,
    keyLength: 32,
    keyPrefix: "00".repeat(16),
    nonce: "ab",
    salt: "cd",
    signature: "s".repeat(64),
    parameters: {},
  };

  assert.throws(
    () =>
      solve(unreachable, {
        maxAttempts: 100,
        timeoutSeconds: 2,
        nowMs: () => times[Math.min(tick++, times.length - 1)],
      }),
    (err: unknown) => err instanceof CaptchaError && /within 2s/.test(err.message),
  );
});

test("solve time is formatted with one decimal like the widget", () => {
  const challenge = parseChallenge(JSON.stringify(SIGAA_CHALLENGE));
  for (const [timeMs, posted] of [
    [128.84, "128.8"],
    [134.96, "135"],
    [0.5952499923296273, "0.6"],
    [135.0, "135"],
  ] as const) {
    const field = formFieldValue(challenge, {
      counter: 1,
      derivedKey: "00",
      timeMs,
    });
    const decoded = Buffer.from(field, "base64").toString("utf8");
    assert.ok(decoded.endsWith(`"time":${posted}}}`), `got ${decoded}`);
  }
});

test("CaptchaError is staged as auth", () => {
  assert.equal(errorStage(new CaptchaError("unsolved")), STAGE_AUTH);
});

test("solveChallenge backend dispatch: auto, cpu, metal, cuda, fallback, timeout", () => {
  // auto uses metal when working
  const metalOk = makeStubBackend();
  const cudaOk = makeStubBackend();
  const sol1 = solveChallenge(EASY_CHALLENGE, {
    backend: "auto",
    backends: { metal: metalOk, cuda: cudaOk },
  });
  assert.equal(sol1.counter, 1);
  assert.equal(metalOk.calls.length, 1);
  assert.equal(cudaOk.calls.length, 0);

  // auto falls back from absent metal to cuda
  const cuda2 = makeStubBackend();
  const sol2 = solveChallenge(EASY_CHALLENGE, {
    backend: "auto",
    backends: { metal: null, cuda: cuda2 },
  });
  assert.equal(sol2.counter, 1);
  assert.equal(cuda2.calls.length, 1);

  // auto tries cuda after metal fails
  const metalFail = makeStubBackend({ fail: true });
  const cuda3 = makeStubBackend();
  solveChallenge(EASY_CHALLENGE, {
    backend: "auto",
    backends: { metal: metalFail, cuda: cuda3 },
  });
  assert.equal(metalFail.calls.length, 1);
  assert.equal(cuda3.calls.length, 1);

  // auto falls back to CPU when every GPU fails or is absent
  assert.equal(
    solveChallenge(EASY_CHALLENGE, {
      backend: "auto",
      backends: { metal: makeStubBackend({ fail: true }), cuda: makeStubBackend({ fail: true }) },
    }).counter,
    12,
  );
  assert.equal(
    solveChallenge(EASY_CHALLENGE, {
      backend: "auto",
      backends: { metal: null, cuda: null },
    }).counter,
    12,
  );

  // auto falls back on unexpected errors from metal or cuda
  for (const err of [new TypeError("non-hex"), new RangeError("out of range"), new Error("os")]) {
    assert.equal(
      solveChallenge(EASY_CHALLENGE, {
        backend: "auto",
        backends: { metal: makeStubBackend({ error: err }), cuda: null },
      }).counter,
      12,
    );
    assert.equal(
      solveChallenge(EASY_CHALLENGE, {
        backend: "auto",
        backends: { metal: null, cuda: makeStubBackend({ error: err }) },
      }).counter,
      12,
    );
  }

  // forced metal never falls back and does not touch cuda
  const cudaUntouched = makeStubBackend();
  assert.throws(
    () =>
      solveChallenge(EASY_CHALLENGE, {
        backend: "metal",
        backends: { metal: makeStubBackend({ fail: true }), cuda: cudaUntouched },
      }),
    (err: unknown) => err instanceof CaptchaError && /Metal backend requested/.test(err.message),
  );
  assert.equal(cudaUntouched.calls.length, 0);

  // forced cuda never falls back and does not touch metal
  const metalUntouched = makeStubBackend();
  assert.throws(
    () =>
      solveChallenge(EASY_CHALLENGE, {
        backend: "cuda",
        backends: { metal: metalUntouched, cuda: makeStubBackend({ fail: true }) },
      }),
    (err: unknown) => err instanceof CaptchaError && /CUDA backend requested/.test(err.message),
  );
  assert.equal(metalUntouched.calls.length, 0);

  // cpu never touches metal or cuda
  const throwingMetal: BackendSolver = {
    solve() {
      throw new Error("CPU backend must not touch Metal");
    },
  };
  const throwingCuda: BackendSolver = {
    solve() {
      throw new Error("CPU backend must not touch CUDA");
    },
  };
  assert.equal(
    solveChallenge(EASY_CHALLENGE, {
      backend: "cpu",
      backends: { metal: throwingMetal, cuda: throwingCuda },
    }).counter,
    12,
  );

  // unknown backend value is refused via env var
  withEnv(BACKEND_ENV, "gpu", () => {
    assert.throws(
      () => solveChallenge(EASY_CHALLENGE, { backends: { metal: null, cuda: null } }),
      (err: unknown) => err instanceof CaptchaError && err.message.includes(BACKEND_ENV),
    );
  });

  // GPU giving up with CaptchaError is not retried on CPU
  for (const gpu of ["metal", "cuda"] as const) {
    const giveUp = makeStubBackend({
      error: new CaptchaError("ALTCHA not solved after 5 attempts"),
    });
    assert.throws(
      () =>
        solveChallenge(EASY_CHALLENGE, {
          backend: "auto",
          backends: {
            metal: gpu === "metal" ? giveUp : null,
            cuda: gpu === "cuda" ? giveUp : null,
          },
          cpuSolve: () => {
            throw new Error("bounds were reached; CPU must not search again");
          },
        }),
      (err: unknown) => err instanceof CaptchaError && /5 attempts/.test(err.message),
    );
  }

  // CPU fallback gets only the remaining time after GPU failure
  const clockValues = [100_000, 130_000];
  let idx = 0;
  let seen: { maxAttempts?: number; timeoutSeconds?: number } | undefined;
  solveChallenge(EASY_CHALLENGE, {
    backend: "auto",
    maxAttempts: 50,
    timeoutSeconds: 90,
    nowMs: () => clockValues[idx++],
    backends: { metal: makeStubBackend({ fail: true }), cuda: null },
    cpuSolve: (_challenge, opts) => {
      seen = { maxAttempts: opts?.maxAttempts, timeoutSeconds: opts?.timeoutSeconds };
      return { counter: 12, derivedKey: "00", timeMs: 1.0 };
    },
  });
  assert.deepEqual(seen, { maxAttempts: 50, timeoutSeconds: 60 });
});

test("cross-runtime parity with Python reference sigaa.altcha", (t) => {
  const py = referencePython();
  if (!py) {
    t.skip("reference python virtualenv not present");
    return;
  }
  const challengeJson = JSON.stringify(SIGAA_CHALLENGE);
  const tsChallenge = parseChallenge(challengeJson);
  const tsSolution = solve(tsChallenge);
  const tsField = formFieldValue(tsChallenge, {
    ...tsSolution,
    timeMs: 128.84,
  });

  const pyCode = [
    "import json, sys",
    "from sigaa.altcha import parse_challenge, solve, form_field_value, Solution",
    "c = parse_challenge(sys.argv[1])",
    "s = solve(c)",
    "f = form_field_value(c, Solution(s.counter, s.derived_key, 128.84))",
    "print(json.dumps({'counter': s.counter, 'derived_key': s.derived_key, 'field': f}))",
  ].join("; ");

  const res = spawnSync(py, ["-c", pyCode, challengeJson], {
    encoding: "utf8",
    cwd: resolve("."),
  });
  assert.equal(res.status, 0, res.stderr);
  const pyOut = JSON.parse(res.stdout) as {
    counter: number;
    derived_key: string;
    field: string;
  };
  assert.equal(tsSolution.counter, pyOut.counter);
  assert.equal(tsSolution.derivedKey, pyOut.derived_key);
  assert.equal(tsField, pyOut.field);
});
