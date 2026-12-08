/**
 * UFPB password login with ALTCHA solving, through a Session against a
 * loopback SIGAA. Mirrors tests/test_session_auth.py (UFPB parts) and
 * tests/test_ufpb_logged_out.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync, randomBytes } from "node:crypto";

import {
  CaptchaError,
  LoginRejectedError,
  MissingCredentialsError,
  STAGE_AUTH,
  STAGE_NETWORK,
  STAGE_PARSE,
  UnrecognizedPageError,
  UnsafeUrlError,
  errorStage,
} from "../../packages/core/src/domain/errors.js";
import { MAX_COST } from "../../packages/sigaa-client/src/auth/altcha.js";
import { HTTPStatusError } from "../../packages/sigaa-client/src/http/client.js";
import { Session } from "../../packages/sigaa-client/src/http/session.js";
import type { InstitutionProfile } from "../../packages/sigaa-client/src/institutions/base.js";
import { PROFILE as UFPB, UfpbNavigator } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { altchaWidget } from "../../packages/sigaa-client/src/parsers/authentication.js";
import { readFixture } from "../support/parser-parity.js";
import {
  formFields,
  type Handler,
  html,
  loopbackProfile,
  type LoopbackServer,
  type RecordedRequest,
  redirect,
  withServer,
} from "../support/loopback.js";

const UFPB_LOGON_HTML = readFixture("ufpb_logon.html");
const PORTAL_HTML = readFixture("portal.html");
const AUTH_REDIRECT_HTML = readFixture("auth_redirect.html");
// Synthetic: the real page is a 677-byte public shell without "Sair do SIGAA",
// a login form or a logon.jsf link.
const PUBLIC_AREA_HTML = "<html><head><title>SIGAA</title></head><body></body></html>";

function randomPassword(): string {
  return randomBytes(16).toString("base64url");
}

/** A challenge like the endpoint serves: random nonce and salt, future expiry. */
function challengeJson(options: { cost?: number; algorithm?: string } = {}) {
  return {
    parameters: {
      algorithm: options.algorithm ?? "PBKDF2/SHA-256",
      cost: options.cost ?? 10,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      keyLength: 32,
      keyPrefix: "00",
      nonce: randomBytes(16).toString("hex"),
      salt: randomBytes(16).toString("hex"),
    },
    signature: randomBytes(32).toString("hex"),
  };
}

async function withUfpb(
  handler: (request: RecordedRequest, profile: InstitutionProfile) => ReturnType<Handler>,
  password: string | null,
  fn: (session: Session, server: LoopbackServer, profile: InstitutionProfile) => Promise<void>,
): Promise<void> {
  let profile = UFPB;
  await withServer(request => handler(request, profile), async server => {
    profile = loopbackProfile(UFPB, server.origin);
    const session = new Session("test-student", password, { profile, navigator: new UfpbNavigator(profile) });
    try {
      await fn(session, server, profile);
    } finally {
      session.close();
    }
  });
}

/** A UFPB that accepts any login. */
function loginHandler(options: { challenge?: unknown; logonHtml?: string; challengeStatus?: number } = {}) {
  return (request: RecordedRequest) => {
    if (request.path === "/sigaa/gerarDesafioCaptcha") {
      return html(JSON.stringify(options.challenge ?? challengeJson()), { status: options.challengeStatus ?? 200 });
    }
    if (request.path === "/sigaa/logon.jsf") return html(options.logonHtml ?? UFPB_LOGON_HTML);
    return html(PORTAL_HTML);
  };
}

test("altchaWidget reads the login page and refuses a widget without a challenge URL", () => {
  assert.deepEqual(altchaWidget(UFPB_LOGON_HTML), { name: "altcha", challenge: "/sigaa/gerarDesafioCaptcha" });
  assert.equal(altchaWidget(AUTH_REDIRECT_HTML), null);
  assert.throws(
    () => altchaWidget('<html><body><altcha-widget name="altcha"></altcha-widget></body></html>'),
    (error: unknown) => error instanceof UnrecognizedPageError && errorStage(error) === STAGE_PARSE,
  );
});

test("the UFPB profile allows only its HTTPS origin and file host", () => {
  UFPB.validateUrl("https://sigaa.ufpb.br/sigaa/gerarDesafioCaptcha");
  UFPB.validateUrl("https://sig-arq.ufpb.br/arquivos/1/material.pdf");
  for (const bad of [
    "http://sigaa.ufpb.br/sigaa/gerarDesafioCaptcha",
    "https://evil.example/sigaa/gerarDesafioCaptcha",
    "https://sigaa.ufpb.br:8443/sigaa/gerarDesafioCaptcha",
    "https://user:pass@sigaa.ufpb.br/sigaa/gerarDesafioCaptcha",
  ]) {
    assert.throws(
      () => UFPB.validateUrl(bad),
      (error: unknown) => error instanceof UnsafeUrlError && errorStage(error) === STAGE_NETWORK,
      bad,
    );
  }
});

test("UFPB signs in by password after solving the captcha", async () => {
  const challenge = challengeJson();
  const password = randomPassword();
  const sessionCookie = `JSESSIONID=${randomBytes(8).toString("hex")}`;
  const posts: Array<Record<string, string[]>> = [];
  const portalCookies: Array<string | undefined> = [];
  await withUfpb((request, profile) => {
    if (request.path === "/sigaa/logon.jsf" && request.method === "POST") {
      posts.push(formFields(request.body));
      // The post-login redirect targets a classic URL that 404s; the real
      // flow ignores it and enters through portalEntryUrl instead.
      return {
        status: 302,
        headers: {
          "Set-Cookie": `${sessionCookie}; Path=/sigaa; HttpOnly`,
          Location: "http://sigaa.ufpb.br/sigaa/portais/discente/discente.jsf",
        },
      };
    }
    if (request.path === "/sigaa/gerarDesafioCaptcha") return html(JSON.stringify(challenge));
    if (request.path === "/sigaa/logon.jsf") return html(UFPB_LOGON_HTML);
    if (request.url === profile.portalEntryUrl) return redirect(profile.portalActionUrl);
    portalCookies.push(request.headers.cookie);
    return html(PORTAL_HTML);
  }, password, async (session, server) => {
    assert.ok((await session.login()).includes(UFPB.authMarker));
    assert.ok(session.authenticated);
    const steps = server.requests.map(r => `${r.method} ${r.path}`);
    assert.deepEqual(steps.slice(0, 3), ["GET /sigaa/logon.jsf", "GET /sigaa/gerarDesafioCaptcha", "POST /sigaa/logon.jsf"]);
  });
  assert.deepEqual(portalCookies, [sessionCookie]);
  assert.equal(posts.length, 1);
  const fields = posts[0];
  assert.deepEqual(fields["form:login"], ["test-student"]);
  assert.deepEqual(fields["form:senha"], [password]);
  assert.deepEqual(fields["form:entrar"], ["Entrar"]);
  assert.deepEqual(fields["javax.faces.ViewState"], ["j_id1"]);
  const payload = JSON.parse(Buffer.from(fields.altcha[0], "base64").toString("utf8"));
  assert.deepEqual(payload.challenge.parameters, challenge.parameters);
  assert.equal(payload.challenge.signature, challenge.signature);
  // Verify the answer the way the server does: one derivation at the posted counter.
  const parameters = challenge.parameters;
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(payload.solution.counter, 0);
  const key = pbkdf2Sync(
    Buffer.concat([Buffer.from(parameters.nonce, "hex"), counter]),
    Buffer.from(parameters.salt, "hex"),
    parameters.cost,
    parameters.keyLength,
    "sha256",
  ).toString("hex");
  assert.equal(payload.solution.derivedKey, key);
  assert.ok(key.startsWith(parameters.keyPrefix));
});

test("UFPB rejected credentials or captcha is reported", async () => {
  await withUfpb(request => {
    if (request.path === "/sigaa/gerarDesafioCaptcha") return html(JSON.stringify(challengeJson()));
    if (request.path === "/sigaa/logon.jsf") return html(UFPB_LOGON_HTML);
    return html(AUTH_REDIRECT_HTML);
  }, randomPassword(), async session => {
    await assert.rejects(session.login(), (error: unknown) =>
      error instanceof LoginRejectedError && errorStage(error) === STAGE_AUTH
      && /rejected the credentials or captcha/.test(error.message));
  });
});

test("a UFPB login page without the ALTCHA widget is never posted", async () => {
  await withUfpb(() => html(AUTH_REDIRECT_HTML), randomPassword(), async (session, server) => {
    await assert.rejects(session.login(), (error: unknown) =>
      error instanceof UnrecognizedPageError && error.message === "unrecognized login page");
    assert.ok(server.requests.every(r => r.method === "GET" && r.path === "/sigaa/logon.jsf"));
  });
});

test("UFPB posts the password only after the captcha is solved", async () => {
  assert.equal(UFPB.authMode, "password");
  await withUfpb(loginHandler(), randomPassword(), async (session, server) => {
    await session.login();
    const steps = server.requests.map(r => `${r.method} ${r.path}`);
    assert.deepEqual(steps.slice(0, 3), ["GET /sigaa/logon.jsf", "GET /sigaa/gerarDesafioCaptcha", "POST /sigaa/logon.jsf"]);
    assert.equal(steps.filter(step => step === "POST /sigaa/logon.jsf").length, 1);
  });
});

test("an unanswerable captcha never posts the password", async () => {
  const cases: Array<[string, Parameters<typeof loginHandler>[0], new (...args: never[]) => Error]> = [
    ["unsupported algorithm", { challenge: challengeJson({ algorithm: "ARGON2ID" }) }, CaptchaError],
    ["cost out of reach", { challenge: challengeJson({ cost: MAX_COST + 1 }) }, CaptchaError],
    ["widget without challenge URL", {
      logonHtml: UFPB_LOGON_HTML.replace(' challenge="/sigaa/gerarDesafioCaptcha"', ""),
    }, UnrecognizedPageError],
    ["challenge endpoint down", { challengeStatus: 500 }, HTTPStatusError],
    ["challenge URL outside the institution", {
      logonHtml: UFPB_LOGON_HTML.replace('challenge="/sigaa/gerarDesafioCaptcha"', 'challenge="https://evil.example/captcha"'),
    }, UnsafeUrlError],
  ];
  for (const [name, options, expected] of cases) {
    const password = randomPassword();
    await withUfpb(loginHandler(options), password, async (session, server) => {
      await assert.rejects(session.login(), (error: unknown) => {
        assert.ok(error instanceof expected, `${name}: got ${String(error)}`);
        assert.ok(!error.message.includes(password));
        return true;
      });
      assert.ok(server.requests.every(r => r.method === "GET"), name);
    });
  }
});

test("a UFPB password that is an illegal cookie key still logs in", async () => {
  for (const separator of ["@", ",", "/", "(", "?", "{", "<"]) {
    const hex = () => randomBytes(4).toString("hex");
    const password = `${hex()}${separator}${hex()}=${hex()}`;
    await withUfpb(loginHandler(), password, async (session, server) => {
      assert.ok((await session.login()).includes(UFPB.authMarker));
      const post = server.requests.find(r => r.method === "POST") as RecordedRequest;
      assert.deepEqual(formFields(post.body)["form:senha"], [password]);
    });
  }
});

test("an empty password or a stored browser session is refused before any request", async () => {
  const cookie = `JSESSIONID=${randomBytes(16).toString("hex")}`;
  const secrets: Array<string | null> = [
    "",
    null,
    cookie,
    `${cookie}; sigscookie=${randomBytes(8).toString("hex")}`,
    // Shapes the cookie parser drops or rejects, which must still be refused.
    `Cookie: ${cookie}\nHost: sigaa.ufpb.br`,
    `consent given; ${cookie}`,
    cookie.toLowerCase(),
    `theme=dark;\t${cookie}`,
  ];
  for (const secret of secrets) {
    await withUfpb(() => html("must never be reached"), secret, async (session, server) => {
      await assert.rejects(session.login(), (error: unknown) => {
        assert.ok(error instanceof MissingCredentialsError);
        assert.equal(errorStage(error), STAGE_AUTH);
        if (secret) assert.ok(!error.message.includes(secret));
        return true;
      });
      assert.equal(server.requests.length, 0);
    });
  }
});

test("the UFPB navigator tells the portal from the login form", () => {
  const navigator = new UfpbNavigator();
  assert.ok(navigator.portalReached(PORTAL_HTML, UFPB.portalActionUrl));
  assert.ok(!navigator.portalReached(AUTH_REDIRECT_HTML, UFPB.logonUrl));
});

test("the public area URL is logged out whatever the text", () => {
  const navigator = new UfpbNavigator();
  assert.ok(navigator.looksLoggedOut(PUBLIC_AREA_HTML, `${UFPB.host}/publico/`));
  assert.ok(navigator.looksLoggedOut("", `${UFPB.host}/publico`));
  assert.ok(!navigator.looksLoggedOut(PUBLIC_AREA_HTML, `${UFPB.host}/publicon/`));
  assert.ok(!navigator.looksLoggedOut(PUBLIC_AREA_HTML, UFPB.portalActionUrl));
});

test("a session dying mid-run signs in again instead of reaching the parsers", async () => {
  let alive = false;
  let posts = 0;
  const page = `<html>${UFPB.authMarker}</html>`;
  await withUfpb((request, profile) => {
    if (request.path === "/sigaa/logon.jsf" && request.method === "POST") {
      posts++;
      alive = true;
      return html(page);
    }
    if (request.path === "/sigaa/gerarDesafioCaptcha") return html(JSON.stringify(challengeJson()));
    if (request.path === "/sigaa/logon.jsf") return html(UFPB_LOGON_HTML);
    if (request.url === `${profile.host}/publico/`) return html(PUBLIC_AREA_HTML);
    if (!alive) return redirect(`${profile.host}/publico/`);
    return html(page);
  }, randomPassword(), async (session, _server, profile) => {
    await session.login();
    alive = false;
    assert.equal(await session.get(profile.avaUrl), page);
  });
  assert.equal(posts, 2);
});
