import { test } from "node:test";

import {
  altchaWidget,
  authenticatedPortal,
  hasAccountPicker,
  hasLoginForm,
  loginAction,
} from "../../packages/sigaa-client/src/parsers/authentication.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const UFCG_LOGON = "https://sigaa.ufcg.edu.br/sigaa/verTelaLogin.do";
const UFCG_PORTAL = "https://sigaa.ufcg.edu.br/sigaa/portais/discente/discente.jsf";
const UFG_PORTAL = "https://sigaa.sistemas.ufg.br/sigaa/portais/discente/discente.jsf";
const UFPB_LOGON = "https://sigaa.ufpb.br/sigaa/logon.jsf";

const PAGES = [
  "ufpb_logon.html", "auth_redirect.html", "portal.html", "portal_documents.html",
  "ufcg/login.html", "ufcg/portal.html", "ufcg/portal_script_menu.html",
  "ufg/portal.html", "ufg/portal_menu.html", "ufg/turma_menu.html", "ufg/turma_topics.html",
  "ufg/plan_not_registered.html",
];

const UFCG_LOGIN = readFixture("ufcg/login.html");
// From tests/test_classic_auth.py and test_session_auth.py.
const INLINE: Record<string, string> = {
  "renamed login fields": UFCG_LOGIN.replace("user.login", "account").replace("user.senha", "passcode"),
  "foreign action": UFCG_LOGIN.replace("/sigaa/logar.do", "https://foreign.example/logar.do"),
  "ambiguous form": UFCG_LOGIN + UFCG_LOGIN,
  "altcha without challenge": '<html><body><altcha-widget name="altcha"></altcha-widget></body></html>',
  "altcha in a comment": '<html><body><!-- <altcha-widget challenge="/x"></altcha-widget> --></body></html>',
  "altcha without name": '<altcha-widget challenge="/c"></altcha-widget>',
  "ufpb widget without challenge": readFixture("ufpb_logon.html").replace(' challenge="/sigaa/gerarDesafioCaptcha"', ""),
  "repeated hidden fields": `<form action="logar.do"><input type="hidden" name="a" value="1">
    <input type="hidden" name="a" value="2"><input type="hidden" name="a" value="3">
    <input type="hidden" name="width" value="0"><input type="hidden" name="height">
    <input type="text" name="u"><input type="password" name="p"><input type="submit" name="go" value="Entrar"></form>`,
  "two submits": `<form action="x"><input type="text" name="u"><input type="password" name="p">
    <input type="submit" name="a"><input type="submit" name="b"></form>`,
  "email user, no action": '<form><input type="email" name="u"><input type="password" name="p"></form>',
  "email user": '<form action="/x"><input type="email" name="u"><input type="password" name="p"></form>',
  "two users": '<form action="/x"><input type="text" name="u"><input type="text" name="v"><input type="password" name="p"></form>',
  "account picker": '<form><select name="vinculoSelecionado"><option>1</option></select></form>',
  "account picker capitalized": '<form><select name="idVinculo"></select></form>',
  "account input": '<form><input name="vinculo"></form>',
  "logOff without sair": '<a href="/sigaa/logar.do?dispatch=logOff">Exit</a>',
  "logOff twice in query": '<a href="/sigaa/logar.do?dispatch=logOff&dispatch=logOff">Sair</a>',
  "logOff escaped": '<a href="/sigaa/logar.do?x=&dispatch=log%4Fff#top">Sair do sistema</a>',
  "logOff with password": '<a href="/sigaa/logar.do?dispatch=logOff">Sair</a><input type="password">',
  "empty": "",
};

function pages(): Array<[string, string]> {
  return [...PAGES.map(name => [name, readFixture(name)] as [string, string]), ...Object.entries(INLINE)];
}

test("authentication parsers match the Python reference", t => {
  const cases: ParityCase[] = [];
  for (const [name, html] of pages()) {
    cases.push(
      {
        name: `altcha_widget ${name}`,
        python: { call: "sigaa.parsers.authentication:altcha_widget", args: [html] },
        typescript: () => altchaWidget(html),
      },
      {
        name: `has_login_form ${name}`,
        python: { call: "sigaa.parsers.authentication:has_login_form", args: [html] },
        typescript: () => hasLoginForm(html),
      },
      {
        name: `has_account_picker ${name}`,
        python: { call: "sigaa.parsers.authentication:has_account_picker", args: [html] },
        typescript: () => hasAccountPicker(html),
      },
    );
    for (const url of [UFCG_LOGON, UFPB_LOGON]) {
      cases.push({
        name: `login_action ${name} ${url}`,
        python: { call: "sigaa.parsers.authentication:login_action", args: [html, url] },
        typescript: () => loginAction(html, url),
      });
    }
    for (const [key, url, entry] of [
      ["ufcg", UFCG_PORTAL, UFCG_PORTAL],
      ["ufcg", `${UFCG_PORTAL};jsessionid=1A2B`, UFCG_PORTAL],
      ["ufcg", UFCG_LOGON, UFCG_PORTAL],
      ["ufg", UFG_PORTAL, UFG_PORTAL],
      ["ufpb", "https://sigaa.ufpb.br/sigaa/portal/discente/", "https://sigaa.ufpb.br/sigaa/portal/discente/"],
      ["ufcg", "", UFCG_PORTAL],
    ]) {
      cases.push({
        name: `authenticated_portal ${name} ${key} ${url}`,
        python: { call: "tests.support.institution_probe:authenticated_portal", args: [key, html, url] },
        typescript: () => authenticatedPortal(html, url, { portalEntryUrl: entry }),
      });
    }
  }
  assertParity(t, cases);
});
