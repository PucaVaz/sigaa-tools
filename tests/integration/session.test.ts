/**
 * Session behavior against loopback servers. Mirrors tests/test_transport_retry.py,
 * the session parts of test_institutions.py, test_academic_documents.py,
 * test_selecao_extensao.py (form encoding) and test_http_configuration.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { STAGE_AUTH, STAGE_NETWORK, UnsafeUrlError, errorStage } from "../../packages/core/src/domain/errors.js";
import {
  CookieJar,
  ConnectError,
  HTTPStatusError,
  ReadTimeout,
  RemoteProtocolError,
  USER_AGENT,
} from "../../packages/sigaa-client/src/http/client.js";
import {
  AuthError,
  CONNECT_RETRIES,
  encodeForm,
  extractViewstate,
  MAX_RESENDS,
  Session,
} from "../../packages/sigaa-client/src/http/session.js";
import type { InstitutionProfile, Navigator } from "../../packages/sigaa-client/src/institutions/base.js";
import { PROFILE as UFPB, UfpbNavigator } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { assertParity } from "../support/parser-parity.js";
import {
  type Handler,
  html,
  loopbackProfile,
  type LoopbackServer,
  redirect,
  startServer,
  withServer,
} from "../support/loopback.js";

const PAGE = "<html><body>turma virtual</body></html>";
const FORM = { formMenu: "formMenu" };
const SHORT_TIMEOUT_SECONDS = 0.2;
const LOGGED_OUT_PAGE = '<html><a href="/sigaa/logon.jsf">Entrar</a></html>';

function secret(): string {
  return randomBytes(16).toString("base64url");
}

/** A navigator whose login is a counter; `loggedOut` decides what counts as a dead session. */
class FakeNavigator {
  logins = 0;
  readonly seenUrls: string[] = [];
  constructor(private readonly loggedOut: (text: string, url: string) => boolean = () => false) {}

  async login(): Promise<string> {
    this.logins++;
    return "portal";
  }

  looksLoggedOut(text: string, url = ""): boolean {
    this.seenUrls.push(url);
    return this.loggedOut(text, url);
  }
}

interface Context {
  server: LoopbackServer;
  profile: InstitutionProfile;
  session: Session;
  waits: number[];
}

async function withSession(
  handler: Handler,
  fn: (context: Context) => Promise<void>,
  options: { navigator?: (profile: InstitutionProfile) => unknown; authenticated?: boolean; timeout?: number } = {},
): Promise<void> {
  await withServer(handler, async server => {
    const profile = loopbackProfile(UFPB, server.origin);
    const waits: number[] = [];
    const navigator = (options.navigator?.(profile) ?? new UfpbNavigator(profile)) as Navigator;
    const session = new Session("test-student", secret(), {
      profile,
      navigator,
      sleep: async seconds => {
        waits.push(seconds);
      },
      timeout: options.timeout ?? SHORT_TIMEOUT_SECONDS,
    });
    session.authenticated = options.authenticated ?? true;
    try {
      await fn({ server, profile, session, waits });
    } finally {
      session.close();
    }
  });
}

/** Loses the first `failures` responses with `how`, then answers. */
function flaky(failures: number, how: "hang" | "drop" = "hang"): Handler {
  let seen = 0;
  return () => (++seen <= failures ? how : html(PAGE));
}

test("a GET is resent after a read timeout", async () => {
  await withSession(flaky(1), async ({ server, profile, session, waits }) => {
    assert.equal(await session.get(profile.avaUrl), PAGE);
    assert.equal(server.requests.length, 2);
    assert.equal(waits.length, 1);
  });
});

test("a navigation postback is resent after a read timeout", async () => {
  await withSession(flaky(1), async ({ server, profile, session }) => {
    assert.equal(await session.postNavigation(profile.avaUrl, FORM), PAGE);
    assert.equal(server.requests.length, 2);
    assert.deepEqual(server.requests[1].body, server.requests[0].body);
  });
});

test("a navigation postback is resent after a dropped connection", async () => {
  await withSession(flaky(1, "drop"), async ({ server, profile, session }) => {
    assert.equal(await session.postNavigation(profile.avaUrl, FORM), PAGE);
    assert.equal(server.requests.length, 2);
  });
});

test("a state-changing form is never resent", async () => {
  for (const how of ["hang", "drop"] as const) {
    await withSession(flaky(1, how), async ({ server, profile, session, waits }) => {
      await assert.rejects(session.post(profile.avaUrl, FORM), how === "hang" ? ReadTimeout : RemoteProtocolError);
      assert.equal(server.requests.length, 1);
      assert.deepEqual(waits, []);
    });
  }
});

test("resending stops at the bound and stays a network failure", async () => {
  await withSession(flaky(MAX_RESENDS + 1), async ({ server, profile, session }) => {
    await assert.rejects(session.postNavigation(profile.avaUrl, FORM), (error: unknown) =>
      error instanceof ReadTimeout && errorStage(error) === STAGE_NETWORK);
    assert.equal(server.requests.length, MAX_RESENDS + 1);
  });
});

test("each resend waits longer than the one before", async () => {
  await withSession(flaky(MAX_RESENDS), async ({ profile, session, waits }) => {
    await session.get(profile.avaUrl);
    assert.deepEqual(waits, [...waits].sort((a, b) => a - b));
    assert.equal(new Set(waits).size, MAX_RESENDS);
    assert.equal(waits.length, MAX_RESENDS);
  });
});

test("an HTTP error status is not resent", async () => {
  await withSession(() => ({ status: 503 }), async ({ server, profile, session }) => {
    await assert.rejects(session.get(profile.avaUrl), (error: unknown) =>
      error instanceof HTTPStatusError && error.status === 503 && errorStage(error) === STAGE_NETWORK);
    assert.equal(server.requests.length, 1);
  });
});

test("a connection that was never established is retried, even for a form post", async () => {
  // Connection failures happen before any byte is sent, so every request may retry them.
  assert.ok(CONNECT_RETRIES > 0);
  const closed = await startServer(() => html(PAGE));
  await closed.close();
  const profile = loopbackProfile(UFPB, closed.origin);
  const waits: number[] = [];
  const session = new Session("test-student", secret(), {
    profile,
    navigator: new UfpbNavigator(profile),
    sleep: async seconds => {
      waits.push(seconds);
    },
  });
  session.authenticated = true;
  try {
    await assert.rejects(session.post(profile.avaUrl, FORM), (error: unknown) =>
      error instanceof ConnectError && errorStage(error) === STAGE_NETWORK);
    assert.equal(waits.length, CONNECT_RETRIES);
  } finally {
    session.close();
  }
});

test("UFPB turma navigation uses resendable postbacks", async () => {
  let navigationPosts = 0;
  const recording = {
    postNavigation: async () => {
      navigationPosts++;
      return PAGE;
    },
  } as unknown as Session;
  const principal = '<form id="formMenu">'
    + "<a href=\"#\" onclick=\"jsfcljs(document.getElementById('formMenu'),"
    + "{'menu:plano':'menu:plano'},'');\">Plano de Curso</a>"
    + '<input name="javax.faces.ViewState" value="j_id2"/></form>';
  await new UfpbNavigator().turmaMenuPost(recording, principal, "Plano de Curso");
  assert.equal(navigationPosts, 1);
});

test("a redirect is rejected before the request or a credential is sent", async () => {
  await withSession(() => redirect("https://evil.example/", 307), async ({ server, profile, session }) => {
    await assert.rejects(session.post(profile.logonUrl, { "form:senha": secret() }), UnsafeUrlError);
    assert.equal(server.requests.length, 1);
  });
});

test("a blocked hop names only scheme and host and stages as network", async () => {
  const token = secret();
  assert.throws(() => UFPB.validateUrl(`http://student:${token}@sigaa.ufpb.br/sigaa/portal/?token=${token}`),
    (error: unknown) => {
      assert.ok(error instanceof UnsafeUrlError);
      assert.equal(error.message, "request blocked: http://sigaa.ufpb.br is not HTTPS");
      assert.deepEqual([error.scheme, error.host], ["http", "sigaa.ufpb.br"]);
      return errorStage(error) === STAGE_NETWORK;
    });
  let origin = "";
  await withSession(() => redirect(`${origin.replace("//", `//student:${token}@`)}/sigaa/portal/?token=${token}`),
    async ({ server, profile, session }) => {
      origin = server.origin;
      await assert.rejects(session.get(profile.portalEntryUrl), (error: unknown) => {
        assert.ok(error instanceof UnsafeUrlError);
        assert.ok(error.message.includes("http://127.0.0.1"));
        for (const leaked of [token, "student", "/portal"]) assert.ok(!error.message.includes(leaked), leaked);
        return errorStage(error) === STAGE_NETWORK;
      });
    });
});

test("the session gives the navigator the final response URL", async () => {
  let navigator: FakeNavigator | undefined;
  await withSession(request => (request.path === "/start" ? redirect("/final") : html("<html>page</html>")),
    async ({ server, session }) => {
      await session.get(`${server.origin}/start`);
      assert.deepEqual(navigator?.seenUrls, [`${server.origin}/final`]);
    }, { navigator: () => (navigator = new FakeNavigator()) });
});

test("an unauthenticated session signs in before its first request", async () => {
  let navigator: FakeNavigator | undefined;
  await withSession(() => html(PAGE), async ({ profile, session }) => {
    await session.get(profile.avaUrl);
    await session.get(profile.avaUrl);
    assert.equal(navigator?.logins, 1);
    assert.ok(session.authenticated);
  }, { navigator: () => (navigator = new FakeNavigator()), authenticated: false });
});

test("a session that stays logged out after re-login is an auth failure", async () => {
  let navigator: FakeNavigator | undefined;
  await withSession(() => html(LOGGED_OUT_PAGE), async ({ server, profile, session }) => {
    await assert.rejects(session.get(profile.avaUrl), (error: unknown) =>
      error instanceof AuthError && error.message === "session lost and re-login did not restore it"
      && errorStage(error) === STAGE_AUTH);
    assert.equal(navigator?.logins, 1);
    assert.equal(server.requests.length, 2);
  }, { navigator: () => (navigator = new FakeNavigator(text => text.includes("logon.jsf"))) });
});

test("a download can delegate the auth retry to the JSF operation", async () => {
  await withSession(() => html(LOGGED_OUT_PAGE), async ({ server, session }) => {
    await assert.rejects(session.postDownload(`${server.origin}/report`, {}, { retryOnAuth: false }), (error: unknown) =>
      error instanceof AuthError && error.message === "session expired before download postback");
    assert.equal(session.authenticated, false);
    assert.equal(server.requests.length, 1);
  });
});

test("a download signs in again once and returns bytes with their headers", async () => {
  let alive = false;
  let navigator: FakeNavigator | undefined;
  const pdf = Buffer.from("%PDF-1.7\nsynthetic fixture");
  await withSession(() => (alive
    ? { status: 200, headers: { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="h.pdf"' }, body: pdf }
    : html(LOGGED_OUT_PAGE)), async ({ server, session }) => {
    const relogin = navigator as FakeNavigator;
    relogin.login = async () => {
      relogin.logins++;
      alive = true;
      return "portal";
    };
    const download = await session.postDownload(`${server.origin}/report`, { a: "1" });
    assert.deepEqual(download, {
      content: pdf, contentType: "application/pdf", contentDisposition: 'attachment; filename="h.pdf"',
    });
    assert.equal(relogin.logins, 1);
    assert.deepEqual(await session.postBytes(`${server.origin}/report`, {}), pdf);
    alive = false;
    const fetched = await session.getDownload(`${server.origin}/file`);
    assert.equal(relogin.logins, 2);
    assert.deepEqual(fetched.content, pdf);
  }, { navigator: () => (navigator = new FakeNavigator(text => text.includes("logon.jsf"))) });
});

test("a download still logged out after re-login is an auth failure", async () => {
  await withSession(() => html(LOGGED_OUT_PAGE), async ({ server, session }) => {
    await assert.rejects(session.postDownload(`${server.origin}/report`, {}), (error: unknown) =>
      error instanceof AuthError && error.message === "session lost and re-login did not restore it");
    assert.equal(session.authenticated, false);
  }, { navigator: () => new FakeNavigator(text => text.includes("logon.jsf")) });
});

test("the session posts the encoded body only when a charset is given", async () => {
  await withSession(() => html("Sair do SIGAA"), async ({ server, profile, session }) => {
    await session.post(profile.avaUrl, { field: "ção" }, { charset: "cp1252" });
    await session.post(profile.avaUrl, { field: "ção" });
    assert.deepEqual(server.requests.map(r => [r.headers["content-type"], r.body.toString("latin1")]), [
      ["application/x-www-form-urlencoded", "field=%E7%E3o"],
      ["application/x-www-form-urlencoded", "field=%C3%A7%C3%A3o"],
    ]);
    await assert.rejects(session.post(profile.avaUrl, { field: "ok 🙂" }, { charset: "cp1252" }), (error: unknown) =>
      error instanceof Error && error.name === "ValueError" && /cannot store/.test(error.message));
    assert.equal(server.requests.length, 2);
  });
});

test("a list value repeats the key, and cookies and the User-Agent are sent", async () => {
  await withSession(request => (request.path === "/set"
    ? { status: 200, headers: { "Set-Cookie": ["JSESSIONID=abc; Path=/", "sigscookie=1; Path=/sigaa"] }, body: PAGE }
    : html(PAGE)), async ({ server, profile, session }) => {
    await session.get(`${server.origin}/set`);
    await session.postNavigation(profile.avaUrl, { many: ["1", "2"], one: "a b~*" });
    const post = server.requests[1];
    assert.equal(post.body.toString("latin1"), "many=1&many=2&one=a+b~%2A");
    assert.equal(post.headers.cookie, "sigscookie=1; JSESSIONID=abc");
    assert.equal(post.headers["user-agent"], USER_AGENT);
  });
});

test("extract_viewstate and encode_form match the Python reference", t => {
  const pages = [
    '<input type="hidden" name="javax.faces.ViewState" id="javax.faces.ViewState" value="j_id7" />',
    '<input value="j_id9" name="javax.faces.ViewState">',
    '<input name="javax.faces.ViewState" value="a&amp;b">',
    "<html></html>",
  ];
  const forms: Array<[Record<string, string | string[]>, string]> = [
    [{ field: "período º – ção", many: ["1", "2"] }, "cp1252"],
    [{ field: "ok 🙂" }, "cp1252"],
    [{ field: "a😀😀b​ c🙂" }, "cp1252"],
    [{ "chave ç": "€ ‰", vazio: [] }, "cp1252"],
    [{ field: "€" }, "latin-1"],
    [{ field: "\x81" }, "cp1252"],
    [{ field: "ção 🙂" }, "utf-8"],
    [{ field: "x" }, "no-such-codec"],
  ];
  assertParity(t, [
    ...pages.flatMap(page => [
      { name: `extract_viewstate ${page}`, python: { call: "sigaa.http:extract_viewstate", args: [page] }, typescript: () => extractViewstate(page) },
      { name: `extract_viewstate default ${page}`, python: { call: "sigaa.http:extract_viewstate", args: [page, "j_id2"] }, typescript: () => extractViewstate(page, "j_id2") },
    ]),
    ...forms.map(([data, charset]) => ({
      name: `encode_form ${JSON.stringify(data)} ${charset}`,
      python: { call: "sigaa.http:encode_form", args: [data, charset] },
      typescript: () => ({ $bytes: encodeForm(data, charset).toString("base64") }),
    })),
  ]);
});

test("reject single-label cookie domains but retain valid parent domains", () => {
  const jar = new CookieJar();
  const url = new URL("https://portal.example.br/");
  jar.extract(url, ["wide=1; Domain=.br", "bare=1; Domain=br", "valid=1; Domain=.example.br"]);
  assert.equal(jar.header(url), "valid=1");
});
