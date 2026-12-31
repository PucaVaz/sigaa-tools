/**
 * Institution profiles, the registry, classic and imported-session logins and
 * the UFCG/UFG navigators. Mirrors tests/test_institutions.py (profile parts),
 * test_classic_auth.py, test_session_auth.py and test_ufg.py, against
 * loopback servers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { Capability, institutionCapabilities } from "../../packages/core/src/domain/capabilities.js";
import {
  LoginRejectedError,
  MissingCredentialsError,
  NavigationError,
  SsoRedirectError,
  STAGE_AUTH,
  UnsafeUrlError,
  UnsupportedFeatureError,
  errorStage,
} from "../../packages/core/src/domain/errors.js";
import type { Turma } from "../../packages/core/src/domain/models.js";
import { Session } from "../../packages/sigaa-client/src/http/session.js";
import { parseCookieHeader } from "../../packages/sigaa-client/src/institutions/auth-session.js";
import * as authSession from "../../packages/sigaa-client/src/institutions/auth-session.js";
import { type InstitutionProfile, MenuLabel, type Navigator } from "../../packages/sigaa-client/src/institutions/base.js";
import { allInstitutions, DEFAULT, getInstitution } from "../../packages/sigaa-client/src/institutions/registry.js";
import { UfcgNavigator, PROFILE as UFCG } from "../../packages/sigaa-client/src/institutions/ufcg.js";
import { UfgNavigator, PROFILE as UFG } from "../../packages/sigaa-client/src/institutions/ufg.js";
import { authenticatedPortal } from "../../packages/sigaa-client/src/parsers/authentication.js";
import { readFixture } from "../support/fixtures.js";
import { SHIPPED_PROVIDERS } from "../support/pristine-registry.js";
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

const UFCG_PORTAL = readFixture("ufcg/portal.html");
const UFCG_LOGIN = readFixture("ufcg/login.html");
const SSO = "sso.example.edu.br";

function secret(): string {
  return randomBytes(16).toString("base64url");
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function cookie(): string {
  return `JSESSIONID=${hex(16)}; sigscookie=${hex(8)}`;
}

async function withLogin(
  base: InstitutionProfile,
  makeNavigator: (profile: InstitutionProfile) => unknown,
  handler: (request: RecordedRequest, profile: InstitutionProfile) => ReturnType<Handler>,
  password: string,
  fn: (session: Session, server: LoopbackServer, profile: InstitutionProfile) => Promise<void>,
): Promise<void> {
  let profile = base;
  await withServer(request => handler(request, profile), async server => {
    profile = loopbackProfile(base, server.origin);
    const session = new Session("test-student", password, { profile, navigator: makeNavigator(profile) as Navigator });
    try {
      await fn(session, server, profile);
    } finally {
      session.close();
    }
  });
}

test("the registry resolves the default first and refuses unknown keys", () => {
  assert.equal(getInstitution().profile.key, DEFAULT);
  assert.equal(getInstitution(null).profile.key, DEFAULT);
  // A branch onboarding a new institution lists one more provider; the shipped ones keep this order.
  const keys = allInstitutions().map(i => i.profile.key);
  assert.deepEqual(keys.filter(key => SHIPPED_PROVIDERS.includes(key)), ["ufpb", "ufcg", "ufg"]);
  assert.equal(keys[0], DEFAULT);
  assert.throws(() => getInstitution("unknown"), (error: unknown) =>
    error instanceof Error && error.name === "ValueError" && error.message === "unknown institution: 'unknown'");
  // The setup wizard offers only onboarded institutions.
  assert.deepEqual(allInstitutions().filter(i => !i.profile.provisional).map(i => i.profile.key), ["ufpb"]);
  for (const institution of allInstitutions()) {
    assert.equal(typeof institution.navigator.portalReached, "function", institution.profile.key);
  }
});

test("profiles agree with the store-side capability table in core", () => {
  for (const { profile } of allInstitutions()) {
    const core = institutionCapabilities(profile.key);
    assert.deepEqual([...profile.capabilities].sort(), [...core.capabilities].sort(), profile.key);
    assert.deepEqual(JSON.parse(JSON.stringify(profile.slotTimes)), JSON.parse(JSON.stringify(core.slotTimes)), profile.key);
    assert.equal(profile.slotMinutes, core.slotMinutes);
  }
});

test("password institutions are unchanged and UFG is a provisional session profile", () => {
  assert.equal(UFCG.authMode, "password");
  assert.equal(UFCG.ssoHosts.size, 0);
  assert.equal(getInstitution("ufpb").profile.authMode, "password");
  assert.equal(getInstitution("ufpb").profile.ssoHosts.size, 0);
  assert.deepEqual([...getInstitution("ufpb").profile.fileHosts], ["sig-arq.ufpb.br"]);
  assert.equal(UFG.host, "https://sigaa.sistemas.ufg.br");
  assert.equal(UFG.authMode, "session");
  assert.deepEqual([...UFG.ssoHosts], ["sso.ufg.br"]);
  assert.ok(UFG.provisional);
  for (const missing of [Capability.TASKS, Capability.CALENDAR, Capability.MATRICULA, Capability.DOCUMENTS, Capability.CLASSMATES]) {
    assert.throws(() => UFG.require(missing), UnsupportedFeatureError);
  }
  assert.deepEqual(UFG.menuLabels, {
    [MenuLabel.GRADES]: "Minhas Notas",
    [MenuLabel.TURMA_GRADES]: "Ver Notas",
    [MenuLabel.ATTENDANCE]: "Frequência",
    [MenuLabel.PLAN]: "Plano de Curso",
    [MenuLabel.PARTICIPANTS]: "Participantes",
  });
});

// --- classic authentication (UFCG) ----------------------------------------

test("classic login uses the rendered fields and follows redirects", async () => {
  for (const portal of ["ufcg/portal.html", "ufcg/portal_script_menu.html"]) {
    const password = secret();
    const login = UFCG_LOGIN.replace("user.login", "account").replace("user.senha", "passcode");
    const posted: Array<Record<string, string[]>> = [];
    await withLogin(UFCG, profile => new UfcgNavigator(profile), (request, profile) => {
      if (request.path.endsWith("verTelaLogin.do")) return html(login);
      if (request.method === "POST") {
        posted.push(formFields(request.body));
        return redirect(profile.portalEntryUrl);
      }
      return html(readFixture(portal));
    }, password, async (session, server) => {
      assert.ok((await session.login()).includes("dispatch=logOff"));
      assert.ok(session.authenticated);
      assert.equal(server.requests.length, 3);
    });
    assert.deepEqual(posted[0].account, ["test-student"]);
    assert.deepEqual(posted[0].passcode, [password]);
    assert.deepEqual(posted[0].width, ["1280"]);
  }
});

test("classic login blocks a foreign action and a foreign redirect", async () => {
  for (const viaRedirect of [false, true]) {
    const login = viaRedirect ? UFCG_LOGIN : UFCG_LOGIN.replace("/sigaa/logar.do", "https://foreign.example/logar.do");
    await withLogin(UFCG, profile => new UfcgNavigator(profile), request =>
      (request.method === "GET" ? html(login) : redirect("https://foreign.example/", 307)), secret(), async (session, server) => {
      await assert.rejects(session.login(), UnsafeUrlError);
      assert.equal(server.requests.length, viaRedirect ? 2 : 1);
    });
  }
});

test("a classic rejection does not fall back past the login", async () => {
  await withLogin(UFCG, profile => new UfcgNavigator(profile), () => html(UFCG_LOGIN), secret(), async (session, server) => {
    await assert.rejects(session.login(), (error: unknown) =>
      error instanceof LoginRejectedError && error.message === "login rejected; check credentials or required CAPTCHA/2FA");
    assert.equal(server.requests.length, 2);
  });
});

test("classic login refuses missing credentials before any request", async () => {
  await withLogin(UFCG, profile => new UfcgNavigator(profile), () => html(UFCG_LOGIN), "", async (session, server) => {
    await assert.rejects(session.login(), MissingCredentialsError);
    assert.equal(server.requests.length, 0);
  });
});

test("UFCG navigation beyond login waits for live onboarding", async () => {
  const navigator = new UfcgNavigator();
  await assert.rejects(navigator.portalMenuPost(), NavigationError);
  await assert.rejects(navigator.enterTurma(), NavigationError);
  await assert.rejects(navigator.turmaMenuPost(), NavigationError);
  await assert.rejects(navigator.openEvent(), NavigationError);
});

// --- imported browser sessions ----------------------------------------------

/** UFCG switched to session mode behind a made-up SSO, as test_session_auth.py does. */
const SESSION_PROFILE = UFCG.replace({ authMode: "session", ssoHosts: new Set([SSO]) });

function sessionNavigator(profile: InstitutionProfile): unknown {
  return {
    login: (session: Session) => authSession.performLogin(session, profile),
    looksLoggedOut: (_text: string, url = "") => url.endsWith("/expired.jsp"),
    portalReached: (text: string, url = "") => authenticatedPortal(text, url, profile),
  };
}

const ssoBounce = () => redirect(`https://${SSO}/cas/login?service=x`);

test("an imported session reaches the portal with the stored cookies", async () => {
  const header = cookie();
  await withLogin(SESSION_PROFILE, sessionNavigator, () => html(UFCG_PORTAL), header, async (session, server, profile) => {
    assert.ok((await session.login()).includes("dispatch=logOff"));
    assert.ok(session.authenticated);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].url, profile.portalEntryUrl);
    assert.equal(server.requests[0].headers.cookie, header);
    assert.equal(server.requests[0].method, "GET");
  });
});

test("an expired session never follows the SSO redirect", async () => {
  await withLogin(SESSION_PROFILE, sessionNavigator, ssoBounce, cookie(), async (session, server) => {
    await assert.rejects(session.login(), (error: unknown) => {
      assert.ok(error instanceof SsoRedirectError);
      // Callers that catch LoginRejectedError still handle it.
      assert.ok(error instanceof LoginRejectedError);
      assert.equal(errorStage(error), STAGE_AUTH);
      assert.ok(!error.message.includes("cas/login"));
      return true;
    });
    assert.ok(server.requests.length > 0);
  });
});

test("an SSO bounce mid-session is an auth failure", async () => {
  await withLogin(SESSION_PROFILE, sessionNavigator, (request, profile) =>
    (request.url === profile.portalEntryUrl ? html(UFCG_PORTAL) : ssoBounce()), cookie(), async (session, _server, profile) => {
    await session.login();
    await assert.rejects(session.client.get(profile.avaUrl, { followRedirects: true }), SsoRedirectError);
  });
});

test("an imported session landing on a login page is an expired session", async () => {
  await withLogin(SESSION_PROFILE, sessionNavigator, () => html(UFCG_LOGIN), cookie(), async session => {
    await assert.rejects(session.login(), (error: unknown) => error instanceof LoginRejectedError && /expired/.test(error.message));
  });
});

test("a fork's own expired page without a login form is an expired session", async () => {
  await withLogin(SESSION_PROFILE, sessionNavigator, (request, profile) => (request.path.endsWith("/expired.jsp")
    ? html("<html><body></body></html>")
    : redirect(`${profile.host}/sigaa/expired.jsp`)), cookie(), async session => {
    await assert.rejects(session.login(), (error: unknown) => error instanceof LoginRejectedError && /expired/.test(error.message));
  });
});

test("an imported session that reaches neither portal nor login is reported", async () => {
  await withLogin(SESSION_PROFILE, sessionNavigator, () => html("<html>elsewhere</html>"), cookie(), async session => {
    await assert.rejects(session.login(), (error: unknown) => error instanceof LoginRejectedError
      && error.message === "imported session did not reach the authenticated student portal");
  });
});

test("a malformed session is refused before any request", async () => {
  for (const header of ["", "not a cookie", "a=b\r\nX-Injected: 1"]) {
    await withLogin(SESSION_PROFILE, sessionNavigator, () => html(""), header, async (session, server) => {
      await assert.rejects(session.login(), MissingCredentialsError);
      assert.equal(server.requests.length, 0);
    });
  }
});

test("a session missing the institution's cookies is refused before any request", async () => {
  const profile = SESSION_PROFILE.replace({ sessionCookieNames: new Set(["JSESSIONID"]) });
  await withLogin(profile, sessionNavigator, () => html(""), "other=1", async (session, server) => {
    await assert.rejects(session.login(), (error: unknown) => error instanceof MissingCredentialsError
      && error.message.startsWith("stored secret for UFCG (provisional) is not a browser session"));
    assert.equal(server.requests.length, 0);
  });
});

test("a secret with an illegal cookie key is refused without quoting it", () => {
  for (const separator of ["@", ",", "/", "(", "?", "{", "<"]) {
    const prefix = hex(4);
    const suffix = hex(4);
    assert.throws(() => parseCookieHeader(`${prefix}${separator}${suffix}=${hex(4)}`), (error: unknown) => {
      assert.ok(error instanceof MissingCredentialsError);
      assert.equal(errorStage(error), STAGE_AUTH);
      assert.ok(!error.message.includes(prefix) && !error.message.includes(suffix));
      return true;
    });
  }
});

// --- UFG -----------------------------------------------------------------------

const UFG_PORTAL_FIXTURE = readFixture("ufg/portal.html");
const CAS = "https://sso.ufg.br/cas/login?locale=pt_BR&service=https%3A%2F%2Fsigaa.sistemas.ufg.br%2Fsigaa%2FverTelaLogin.do";

function withUfg(
  handler: (request: RecordedRequest, profile: InstitutionProfile) => ReturnType<Handler>,
  fn: (session: Session, server: LoopbackServer, profile: InstitutionProfile, navigator: UfgNavigator) => Promise<void>,
  header = `JSESSIONID=${hex(16)}`,
): Promise<void> {
  let navigator: UfgNavigator | undefined;
  return withLogin(UFG, profile => (navigator = new UfgNavigator(profile)), handler, header,
    (session, server, profile) => fn(session, server, profile, navigator as UfgNavigator));
}

test("UFG login replays the imported session on SIGAA only", async () => {
  const header = `JSESSIONID=${hex(16)}`;
  await withUfg(() => html(UFCG_PORTAL), async (session, server, profile) => {
    assert.ok((await session.login()).includes("dispatch=logOff"));
    assert.deepEqual(server.requests.map(r => r.url), [profile.portalEntryUrl]);
    assert.equal(server.requests[0].headers.cookie, header);
  }, header);
});

test("an expired UFG session stops at the CAS redirect", async () => {
  await withUfg(() => redirect(CAS), async (session, server) => {
    await assert.rejects(session.login(), (error: unknown) => error instanceof SsoRedirectError && /sso\.ufg\.br/.test(error.message));
    assert.ok(server.requests.length > 0);
  });
});

test("a dead UFG session bounces to expirada.jsp and is an auth failure", async () => {
  await withUfg((request, profile) => (request.path.endsWith("expirada.jsp")
    ? html("<html><body></body></html>")
    : redirect(`${profile.host}/sigaa/expirada.jsp`)), async (session, _server, profile, navigator) => {
    await assert.rejects(session.login(), (error: unknown) =>
      error instanceof LoginRejectedError && /expired/.test(error.message) && errorStage(error) === STAGE_AUTH);
    assert.ok(navigator.looksLoggedOut("", `${profile.host}/sigaa/expirada.jsp`));
  });
});

test("a dead UFG session mid-sync triggers a re-login, not a parse", async () => {
  let portalCalls = 0;
  await withUfg((request, profile) => {
    if (request.url === profile.portalEntryUrl) {
      portalCalls++;
      if (portalCalls === 1) return html(UFCG_PORTAL);
    }
    return request.path.endsWith("expirada.jsp") ? html("<html></html>") : redirect(`${profile.host}/sigaa/expirada.jsp`);
  }, async (session, _server, profile) => {
    await session.login();
    await assert.rejects(session.get(profile.avaUrl), (error: unknown) => error instanceof LoginRejectedError && /expired/.test(error.message));
  });
  // The expired page was never handed back as content: a re-login was attempted.
  assert.equal(portalCalls, 2);
});

function recordPosts(answer: string) {
  const posts: Array<[string, Record<string, string[]>]> = [];
  const handler = (request: RecordedRequest) => {
    if (request.method === "POST") {
      posts.push([request.url, formFields(request.body)]);
      return html(answer);
    }
    return html(UFCG_PORTAL);
  };
  return { posts, handler };
}

test("UFG enter_turma replays the portal class form", async () => {
  // parse_turmas(ufg/portal.html)[1], as tests/test_ufg.py reads it.
  const turma: Turma = {
    id_turma: "1050315", name: "", code: null, room: null, schedule_raw: null, semester: null,
    form_id: "form_acessarTurmaVirtualj_id_3", field: "form_acessarTurmaVirtualj_id_3:turmaVirtualj_id_3",
  };
  const { posts, handler } = recordPosts("<html>principal</html>");
  await withUfg(handler, async (session, _server, profile, navigator) => {
    await session.login();
    assert.equal(await navigator.enterTurma(session, UFG_PORTAL_FIXTURE, turma), "<html>principal</html>");
    await assert.rejects(navigator.enterTurma(session, UFG_PORTAL_FIXTURE, { ...turma, form_id: null }), (error: unknown) =>
      error instanceof NavigationError && error.message === "class '1050315' has no portal form to replay");
    assert.deepEqual(posts, [[profile.portalActionUrl, {
      form_acessarTurmaVirtualj_id_3: ["form_acessarTurmaVirtualj_id_3"],
      "form_acessarTurmaVirtualj_id_3:turmaVirtualj_id_3": ["form_acessarTurmaVirtualj_id_3:turmaVirtualj_id_3"],
      idTurma: ["1050315"],
      "javax.faces.ViewState": ["j_id4"],
    }]]);
  });
});

test("the UFG class menu posts the form to the Turma Virtual", async () => {
  const menu = readFixture("ufg/turma_menu.html");
  const { posts, handler } = recordPosts("<html>notas</html>");
  await withUfg(handler, async (session, _server, profile, navigator) => {
    await session.login();
    assert.equal(await navigator.turmaMenuPost(session, menu, "Ver Notas"), "<html>notas</html>");
    await assert.rejects(navigator.turmaMenuPost(session, menu, "Situação dos Discentes"), NavigationError);
    assert.deepEqual(posts, [[profile.avaUrl, {
      formMenu: ["formMenu"],
      "formMenu:j_id_jsp_2083335174_44": ["formMenu:j_id_jsp_2083335174_45"],
      "formMenu:j_id_jsp_2083335174_70": ["formMenu:j_id_jsp_2083335174_70"],
      "javax.faces.ViewState": ["j_id8"],
    }]]);
  });
});

test("the UFG portal menu posts the JSCook form", async () => {
  const menu = readFixture("ufg/portal_menu.html");
  const { posts, handler } = recordPosts("<html>notas</html>");
  await withUfg(handler, async (session, _server, profile, navigator) => {
    await session.login();
    assert.equal(await navigator.portalMenuPost(session, menu, "Minhas Notas"), "<html>notas</html>");
    await assert.rejects(navigator.portalMenuPost(session, menu, "Consultar Histórico"), NavigationError);
    await assert.rejects(navigator.openEvent(), NavigationError);
    assert.equal(posts.length, 1);
    const [url, fields] = posts[0];
    assert.equal(url, profile.portalActionUrl);
    assert.deepEqual(fields.jscook_action, [
      "menu_form_menu_discente_j_id_jsp_1051041857_97_menu:A]#{ relatorioNotasAluno.gerarRelatorio }",
    ]);
    assert.deepEqual(new Set(Object.keys(fields)), new Set(["menu:form_menu_discente", "id", "jscook_action", "javax.faces.ViewState"]));
  });
});
