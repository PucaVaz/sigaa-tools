/**
 * End-to-end UFPB login + ALTCHA captcha solving tests against a deterministic
 * loopback mock HTTP server, mirroring `tests/test_session_auth.py`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

import {
  CaptchaError,
  LoginRejectedError,
  MissingCredentialsError,
  NetworkError,
  STAGE_AUTH,
  STAGE_NETWORK,
  STAGE_PARSE,
  UnrecognizedPageError,
  UnsafeUrlError,
  errorStage,
} from "../../packages/core/src/domain/errors.js";
import { MAX_COST } from "../../packages/sigaa-client/src/auth/altcha.js";
import { performUfpbLogin } from "../../packages/sigaa-client/src/auth/ufpb-login.js";
import { SigaaHttpClient } from "../../packages/sigaa-client/src/http/client.js";
import {
  UFPB_PROFILE,
  type InstitutionAuthProfile,
  validateInstitutionUrl,
} from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { altchaWidget } from "../../packages/sigaa-client/src/parsers/authentication.js";

const FIXTURES = resolve("tests/fixtures");
const UFPB_LOGON_HTML = readFileSync(resolve(FIXTURES, "ufpb_logon.html"), "utf8");
const PORTAL_HTML = readFileSync(resolve(FIXTURES, "portal.html"), "utf8");
const AUTH_REDIRECT_HTML = readFileSync(
  resolve(FIXTURES, "auth_redirect.html"),
  "utf8",
);

function randomPassword(): string {
  return randomBytes(16).toString("base64url");
}

function makeChallengeJson(opts?: {
  cost?: number;
  algorithm?: string;
  keyPrefix?: string;
}) {
  return {
    parameters: {
      algorithm: opts?.algorithm ?? "PBKDF2/SHA-256",
      cost: opts?.cost ?? 10,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      keyLength: 32,
      keyPrefix: opts?.keyPrefix ?? "00",
      nonce: randomBytes(16).toString("hex"),
      salt: randomBytes(16).toString("hex"),
    },
    signature: randomBytes(32).toString("hex"),
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  body: string;
  cookie?: string;
}

async function withMockUfpb(
  handler: (
    req: IncomingMessage,
    body: string,
    res: ServerResponse,
    origin: string,
  ) => void,
  fn: (ctx: {
    profile: InstitutionAuthProfile;
    client: SigaaHttpClient;
    requests: RecordedRequest[];
    origin: string;
  }) => Promise<void>,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  let origin = "";

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "GET",
        path: new URL(req.url ?? "/", origin).pathname,
        body,
        cookie: req.headers.cookie,
      });
      handler(req, body, res, origin);
    });
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const addr = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${addr.port}`;

  const profile: InstitutionAuthProfile = Object.freeze({
    ...UFPB_PROFILE,
    host: origin,
    logonUrl: `${origin}/sigaa/logon.jsf`,
    portalEntryUrl: `${origin}/sigaa/portal/discente/`,
    portalActionUrl: `${origin}/sigaa/portais/discente/beta/discente.jsf`,
    allowInsecureLoopback: true,
  });

  const client = new SigaaHttpClient({
    validateUrl: (u) => validateInstitutionUrl(profile, u),
  });

  try {
    await fn({ profile, client, requests, origin });
  } finally {
    await new Promise<void>((res, rej) =>
      server.close((err) => (err ? rej(err) : res())),
    );
  }
}

test("altchaWidget parses ufpb_logon.html and rejects widget without challenge", () => {
  const widget = altchaWidget(UFPB_LOGON_HTML);
  assert.deepEqual(widget, {
    name: "altcha",
    challenge: "/sigaa/gerarDesafioCaptcha",
  });

  assert.equal(altchaWidget(AUTH_REDIRECT_HTML), null);
  assert.equal(
    altchaWidget(
      '<html><body><!-- <altcha-widget challenge="/x"></altcha-widget> --></body></html>',
    ),
    null,
  );
  assert.throws(
    () =>
      altchaWidget(
        '<html><body><altcha-widget name="altcha"></altcha-widget></body></html>',
      ),
    (err: unknown) =>
      err instanceof UnrecognizedPageError && errorStage(err) === STAGE_PARSE,
  );
});

test("validateInstitutionUrl enforces production HTTPS and origin invariants", () => {
  validateInstitutionUrl(UFPB_PROFILE, "https://sigaa.ufpb.br/sigaa/gerarDesafioCaptcha");
  validateInstitutionUrl(UFPB_PROFILE, "https://sig-arq.ufpb.br/download/123");

  for (const bad of [
    "http://sigaa.ufpb.br/sigaa/gerarDesafioCaptcha",
    "https://evil.example/sigaa/gerarDesafioCaptcha",
    "https://sigaa.ufpb.br:8443/sigaa/gerarDesafioCaptcha",
    "https://user:pass@sigaa.ufpb.br/sigaa/gerarDesafioCaptcha",
  ]) {
    assert.throws(
      () => validateInstitutionUrl(UFPB_PROFILE, bad),
      (err: unknown) => err instanceof UnsafeUrlError && errorStage(err) === STAGE_NETWORK,
      `should block ${bad}`,
    );
  }
});

test("UFPB signs in by password after solving ALTCHA and server verifies proof-of-work", async () => {
  const challenge = makeChallengeJson();
  const password = randomPassword();
  const sessionCookie = `JSESSIONID=${randomBytes(8).toString("hex")}`;
  let verifiedPostFields: URLSearchParams | null = null;

  await withMockUfpb(
    (req, body, res, origin) => {
      const path = new URL(req.url ?? "/", origin).pathname;
      if (path === "/sigaa/logon.jsf" && req.method === "POST") {
        verifiedPostFields = new URLSearchParams(body);
        res.writeHead(302, {
          "Set-Cookie": `${sessionCookie}; Path=/sigaa; HttpOnly`,
          // Real UFPB bounces to an http classic URL; the client ignores it.
          Location: "http://sigaa.ufpb.br/sigaa/portais/discente/discente.jsf",
        });
        res.end();
        return;
      }
      if (path === "/sigaa/gerarDesafioCaptcha") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(challenge));
        return;
      }
      if (path === "/sigaa/logon.jsf") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(UFPB_LOGON_HTML);
        return;
      }
      if (path === "/sigaa/portal/discente/") {
        res.writeHead(302, { Location: `${origin}/sigaa/portais/discente/beta/discente.jsf` });
        res.end();
        return;
      }
      if (path === "/sigaa/portais/discente/beta/discente.jsf") {
        assert.equal(req.headers.cookie, sessionCookie);
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(PORTAL_HTML);
        return;
      }
      res.writeHead(404);
      res.end("unexpected route");
    },
    async ({ profile, client, requests }) => {
      const portal = await performUfpbLogin(client, "test-student", password, profile);
      assert.ok(portal.includes(UFPB_PROFILE.authMarker));

      const steps = requests.map((r) => `${r.method} ${r.path}`);
      assert.deepEqual(steps.slice(0, 3), [
        "GET /sigaa/logon.jsf",
        "GET /sigaa/gerarDesafioCaptcha",
        "POST /sigaa/logon.jsf",
      ]);
      assert.equal(
        steps.filter((s) => s === "POST /sigaa/logon.jsf").length,
        1,
      );

      assert.ok(verifiedPostFields !== null);
      assert.equal(verifiedPostFields.get("form:login"), "test-student");
      assert.equal(verifiedPostFields.get("form:senha"), password);
      assert.equal(verifiedPostFields.get("form:entrar"), "Entrar");
      assert.equal(verifiedPostFields.get("javax.faces.ViewState"), "j_id1");

      const rawAltcha = verifiedPostFields.get("altcha");
      assert.ok(rawAltcha);
      const payload = JSON.parse(
        Buffer.from(rawAltcha, "base64").toString("utf8"),
      ) as {
        challenge: { parameters: typeof challenge.parameters; signature: string };
        solution: { counter: number; derivedKey: string; time: number };
      };
      assert.deepEqual(payload.challenge.parameters, challenge.parameters);
      assert.equal(payload.challenge.signature, challenge.signature);

      // Server-side verification: single PBKDF2 derivation at posted counter.
      const p = challenge.parameters;
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(payload.solution.counter, 0);
      const expectedKey = pbkdf2Sync(
        Buffer.concat([Buffer.from(p.nonce, "hex"), counterBuf]),
        Buffer.from(p.salt, "hex"),
        p.cost,
        p.keyLength,
        "sha256",
      ).toString("hex");
      assert.equal(payload.solution.derivedKey, expectedKey);
      assert.ok(expectedKey.startsWith(p.keyPrefix));
    },
  );
});

test("UFPB rejected credentials or captcha raises LoginRejectedError", async () => {
  const challenge = makeChallengeJson();
  await withMockUfpb(
    (req, _body, res, origin) => {
      const path = new URL(req.url ?? "/", origin).pathname;
      if (path === "/sigaa/gerarDesafioCaptcha") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(challenge));
        return;
      }
      if (path === "/sigaa/logon.jsf") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(UFPB_LOGON_HTML);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(AUTH_REDIRECT_HTML);
    },
    async ({ profile, client }) => {
      await assert.rejects(
        () => performUfpbLogin(client, "test-student", randomPassword(), profile),
        (err: unknown) =>
          err instanceof LoginRejectedError &&
          errorStage(err) === STAGE_AUTH &&
          /rejected the credentials or captcha/.test(err.message),
      );
    },
  );
});

test("unanswerable captcha, missing widget, or unsafe challenge URL never posts the password", async () => {
  const cases: Array<{
    name: string;
    logonHtml: string;
    challengeStatus?: number;
    challengeBody?: unknown;
    expectedError: new (...args: never[]) => Error;
  }> = [
    {
      name: "missing widget",
      logonHtml: AUTH_REDIRECT_HTML,
      expectedError: UnrecognizedPageError,
    },
    {
      name: "widget without challenge URL",
      logonHtml: UFPB_LOGON_HTML.replace(
        ' challenge="/sigaa/gerarDesafioCaptcha"',
        "",
      ),
      expectedError: UnrecognizedPageError,
    },
    {
      name: "challenge URL escaping institution origin",
      logonHtml: UFPB_LOGON_HTML.replace(
        'challenge="/sigaa/gerarDesafioCaptcha"',
        'challenge="https://evil.example/captcha"',
      ),
      expectedError: UnsafeUrlError,
    },
    {
      name: "unsupported algorithm ARGON2ID",
      logonHtml: UFPB_LOGON_HTML,
      challengeBody: makeChallengeJson({ algorithm: "ARGON2ID" }),
      expectedError: CaptchaError,
    },
    {
      name: "cost out of reach",
      logonHtml: UFPB_LOGON_HTML,
      challengeBody: makeChallengeJson({ cost: MAX_COST + 1 }),
      expectedError: CaptchaError,
    },
    {
      name: "challenge endpoint HTTP 500",
      logonHtml: UFPB_LOGON_HTML,
      challengeStatus: 500,
      challengeBody: { error: "down" },
      expectedError: NetworkError,
    },
  ];

  for (const c of cases) {
    const password = randomPassword();
    await withMockUfpb(
      (req, _body, res, origin) => {
        const path = new URL(req.url ?? "/", origin).pathname;
        if (path === "/sigaa/gerarDesafioCaptcha") {
          res.writeHead(c.challengeStatus ?? 200, {
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify(c.challengeBody ?? makeChallengeJson()));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(c.logonHtml);
      },
      async ({ profile, client, requests }) => {
        await assert.rejects(
          () => performUfpbLogin(client, "test-student", password, profile),
          (err: unknown) => {
            assert.ok(
              err instanceof c.expectedError,
              `${c.name}: expected ${c.expectedError.name}, got ${String(err)}`,
            );
            assert.ok(!err.message.includes(password));
            return true;
          },
        );
        assert.ok(
          requests.every((r) => r.method === "GET"),
          `${c.name}: password must never be POSTed`,
        );
      },
    );
  }
});

test("empty password or stored browser session cookie is refused before any HTTP request", async () => {
  const cookie = `JSESSIONID=${randomBytes(16).toString("hex")}`;
  const badSecrets = [
    "",
    cookie,
    `${cookie}; sigscookie=${randomBytes(8).toString("hex")}`,
    `Cookie: ${cookie}\nHost: sigaa.ufpb.br`,
    `consent given; ${cookie}`,
    cookie.toLowerCase(),
    `theme=dark;\t${cookie}`,
  ];

  for (const secret of badSecrets) {
    await withMockUfpb(
      (_req, _body, res) => {
        res.writeHead(200);
        res.end("must never be reached");
      },
      async ({ profile, client, requests }) => {
        await assert.rejects(
          () => performUfpbLogin(client, "test-student", secret, profile),
          (err: unknown) => {
            assert.ok(err instanceof MissingCredentialsError);
            assert.equal(errorStage(err), STAGE_AUTH);
            if (secret) assert.ok(!err.message.includes(secret));
            return true;
          },
        );
        assert.equal(requests.length, 0);
      },
    );
  }
});
