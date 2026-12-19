import { test } from "node:test";
import { randomBytes } from "node:crypto";

import { formSecretValues, loginForms, sigaaVersion } from "../../packages/sigaa-client/src/parsers/onboarding.js";
import { textRepresentations } from "../../packages/sigaa-client/src/parsers/privacy.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const PAGE_FIXTURES = [
  "portal.html", "auth_redirect.html", "turma.html", "ufpb_logon.html", "ufcg/login.html", "ufcg/portal.html",
  "ufg/portal.html", "ufg/portal_menu.html", "portal_documents.html", "tarefa.html", "sipac_process.html",
];
// From tests/test_onboard_capture.py and tests/test_onboard_verify.py, plus
// the markup html.parser treats differently from lxml.
const INLINE_PAGES = [
  "<html><footer>SIGAA v4.20.6-test.4</footer>\xe9</html>",
  '<div id="rodape">SIGAA | Versão 3.12.45 - copyright</div>',
  "<footer>versao4.1.2-beta.7 x</footer>",
  "<footer>no version here 4</footer>",
  '<input value="token-value" name="javax.faces.ViewState">',
  `<form action="/sigaa/logar.do?dispatch=logOn"><input name="user.login"><input type="password" name="user.senha" value="${randomBytes(16).toString("hex")}"></form>`,
  '<form action="/x"><input name="form:login"><input name="form:senha"></form><form><input></form>',
  "<td>Antonio</td>", "<p>Prof. COSTA</p>", "contato: jose.costa", "<td>COSTAS</td>", "<td>da</td>",
  "<td>José Silva</td>", "<p>Cl&aacute;udia</p>", "<p>Cl&#225;udia</p>", "<b>Cl</b>áudia",
  "<span>Cláudia</span><span>Vieira</span>", "<p>Cláudia Vieira</p>", "sanitized working copy",
  "<p>a<!--c-->b</p>", "<div>\n  <span>x</span>\n</div>", '<script>var a="<b>";</script>t', "<template><p>x</p></template>y",
  "<pre>  </pre>", "a &ampx b &amp c &notin; &#65 &#x41;z &semi; &amp;amp;", "a<?x?>b", "a<![CDATA[c]]>b", "a<!DOCTYPE html>b",
  "a<!x>b", "a</ x>b", "a<br>b</br>c", "a</br>b", "x<div/>y", "<title>a&amp;b<i></title>z", "a &#x41g &#65; &#0; &#128; &#1;",
  "a<b", "a<", "a&", "a&#", "a &#12", "a <div", "a<!--x", "<p>\n</p>\r\n", "<rt>r</rt>s", "<p>a</p>\n\n<p>b</p>",
  '<a title="x>y">t</a>u', "<div class=a b>c</div>", "a</>b", "<style>p{}</style>q</style>r", "a&lt;b&gt;c", "a<!--x--!>b",
  "<table><tr>x<td>y</td></tr></table>", "&amp;lt;p&amp;gt;text", "<textarea>  </textarea>",
];

const pages: [string, string][] = [
  ...PAGE_FIXTURES.map(name => [name, readFixture(name)] as [string, string]),
  ...INLINE_PAGES.map(html => [JSON.stringify(html), html] as [string, string]),
];

test("onboarding metadata and privacy representations match the Python reference", t => {
  const cases: ParityCase[] = pages.flatMap(([name, html]) => [
    { name: `sigaa_version ${name}`, python: { call: "sigaa.parsers.onboarding:sigaa_version", args: [html] }, typescript: () => sigaaVersion(html) },
    { name: `login_forms ${name}`, python: { call: "sigaa.parsers.onboarding:login_forms", args: [html] }, typescript: () => loginForms(html) },
    { name: `form_secret_values ${name}`, python: { call: "sigaa.parsers.onboarding:form_secret_values", args: [html] }, typescript: () => formSecretValues(html) },
    { name: `text_representations ${name}`, python: { call: "sigaa.parsers.privacy:text_representations", args: [html] }, typescript: () => textRepresentations(html) },
  ]);
  assertParity(t, cases);
});
