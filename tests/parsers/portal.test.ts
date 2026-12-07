import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildMenuPostback,
  classMenuPostback,
  findMenuField,
  jscookMenuPostback,
  parseDeadlines,
  parseStudent,
  parseTurmas,
  portalFormId,
} from "../../packages/sigaa-client/src/parsers/portal.js";
import { resolveVariant } from "../../packages/sigaa-client/src/parsers/variants.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.parsers.portal";
const PAGE_FIXTURES = [
  "portal.html", "portal_documents.html", "auth_redirect.html", "turma.html",
  "ufg/portal.html", "ufg/portal_menu.html", "ufcg/portal.html", "ufcg/portal_script_menu.html",
];
const UNRECOGNIZED = '<html><table class="new-layout"><tr><td>Unexpected</td></tr></table></html>';

/** Replace exactly one occurrence, so a fixture edit can never silently miss. */
function edit(html: string, from: string, to: string): string {
  assert.equal(html.split(from).length, 2, `expected one occurrence of ${from}`);
  return html.replace(from, () => to);
}

const PORTAL = readFixture("portal.html");
const UFG = readFixture("ufg/portal.html");
const UFG_TBODY_END = '<tr><td colspan="5" id="linha_1050315" style="display: none;"></td></tr>\n</tbody>';
const UFG_ACTIVITY_ROW = UFG.slice(UFG.indexOf('<tr class="odd">\n<td style="text-align:center;">'), UFG.indexOf("</tbody>", UFG.indexOf("formAtividades")));
const UFG_TURMA_ROWS = UFG.slice(UFG.indexOf('<tr class="odd">\n<td class="descricao">'), UFG.indexOf(UFG_TBODY_END) + UFG_TBODY_END.length - "</tbody>".length);
const UFG_ACTIVITY_ANCHOR = UFG_ACTIVITY_ROW.slice(UFG_ACTIVITY_ROW.indexOf("<a "), UFG_ACTIVITY_ROW.indexOf("</a>") + "</a>".length);

// Inline edits from tests/test_grades_deadlines.py, tests/test_ufg_portal.py,
// tests/test_parsers.py and tests/test_academic_documents.py.
const PAGE_EDITS: Record<string, string> = {
  "portal non-event link in a deadline menu": edit(
    PORTAL, "</a></li>\n              </ul>",
    '</a></li><li><a href="#" onclick="abrirCalendario();return false">ver todas</a></li>\n              </ul>',
  ),
  "portal menu with only non-event links": PORTAL.replace(
    /onclick="[^"]*'id':'45959072'[^"]*"/, 'onclick="abrirCalendario();return false"',
  ),
  "portal event without a date": PORTAL.replace(/<div class="info">[\s\S]*?<\/div>/, ""),
  "portal without class cards": PORTAL.replace(/<ul class="eventos-turma list-inline">[\s\S]*?<\/div><\/li>\s*<\/ul>|<ul class="eventos-turma"><\/ul>/g, ""),
  "ufg turma row of unknown shape": edit(UFG, UFG_TBODY_END, UFG_TBODY_END.replace("</tbody>", "<tr><td>?</td><td>?</td></tr></tbody>")),
  "ufg turma without hidden id": edit(UFG, '<input name="idTurma" type="hidden" value="1051979"/>', ""),
  "ufg empty class table": edit(UFG, UFG_TURMA_ROWS, ""),
  "ufg activity row without a link": edit(UFG, UFG_ACTIVITY_ANCHOR, ""),
  "ufg empty activity table": edit(UFG, UFG_ACTIVITY_ROW, ""),
  "ufg student without matricula": edit(UFG, "<tr><td>Matrícula:</td><td>000000000</td></tr>", ""),
  "unrecognized markup": UNRECOGNIZED,
};

const FORMATTED_JSFCLJS = `
    <a href="#" onclick="
      if (typeof jsfcljs == 'function') {
        jsfcljs(
          document.getElementById('portal'),
          { 'portal:link0' : 'portal:link0', 'idTurma' : '369279' },
          ''
        );
      }
      return false
    ">SISTEMAS DISTRIBUÍDOS</a>
    `;
const DOCUMENTS = readFixture("portal_documents.html");
const DOCUMENTS_WITHOUT_VIEWSTATE = edit(DOCUMENTS, '<input type="hidden" name="javax.faces.ViewState" value="j_id1">', "");
const MENU = readFixture("ufg/turma_menu.html");
const MENU_DOUBLED = MENU.replace(
  "</form>",
  "<a href=\"#\" onclick=\"jsfcljs(document.getElementById('formMenu'),{'formMenu:x':'formMenu:x'},'');\">Ver Notas</a></form>",
);
const PORTAL_MENU = readFixture("ufg/portal_menu.html");
const PORTAL_MENU_DOUBLED = PORTAL_MENU.replace(
  "]]];", ", [null, 'Minhas Notas', 'x:A]#{ y }', 'menu:form_menu_discente', null]]]];",
);

const pages: [string, string][] = [
  ...PAGE_FIXTURES.map(name => [name, readFixture(name)] as [string, string]),
  ...["student", "turmas", "deadlines"].flatMap(feature => [
    `${feature}_empty.html`, `${feature}_changed_markup.html`,
  ]).map(name => [name, readFixture(name)] as [string, string]),
  ...Object.entries(PAGE_EDITS),
];

function call(name: string, fn: string, args: unknown[], ts: () => unknown): ParityCase {
  return { name: `${fn} ${name}`, python: { call: `${MODULE}:${fn}`, args: args as never }, typescript: ts };
}

test("portal page parsers match the Python reference", t => {
  const cases: ParityCase[] = pages.flatMap(([name, html]) => [
    call(name, "parse_student", [html], () => parseStudent(html)),
    call(name, "parse_turmas", [html], () => parseTurmas(html)),
    call(name, "parse_deadlines", [html], () => parseDeadlines(html)),
    call(name, "portal_form_id", [html], () => portalFormId(html)),
  ]);
  assertParity(t, cases);
});

test("portal variant names match the Python tests", () => {
  assert.equal(resolveVariant("student", UFG, parseStudent.variants).name, "ufg-student");
  assert.equal(resolveVariant("turmas", UFG, parseTurmas.variants).name, "ufg-turmas");
  assert.equal(resolveVariant("deadlines", UFG, parseDeadlines.variants).name, "ufg-deadlines");
  assert.equal(resolveVariant("student", PORTAL, parseStudent.variants).name, "beta-student");
  assert.equal(resolveVariant("turmas", PORTAL, parseTurmas.variants).name, "beta-turmas");
  assert.equal(resolveVariant("deadlines", PORTAL, parseDeadlines.variants).name, "beta-deadlines");
});

test("portal menu helpers match the Python reference", t => {
  const menuFieldCases: [string, string, string][] = [
    ["portal.html", PORTAL, "SISTEMAS DISTRIBUÍDOS"],
    ["portal.html", PORTAL, "Nonexistent Item"],
    ["formatted jsfcljs", FORMATTED_JSFCLJS, "SISTEMAS DISTRIBUÍDOS"],
    ["portal_documents.html", DOCUMENTS, "Histórico acadêmico"],
  ];
  const postbackLabels = [
    "Histórico acadêmico", "Declaração de vínculo", "Atestado de matrícula",
    "DECLARAÇÃO DE VÍNCULO".normalize("NFD"), "Nonexistent Item",
  ];
  const cases: ParityCase[] = [
    ...menuFieldCases.map(([name, html, label]) =>
      call(`${name} ${label}`, "find_menu_field", [html, label], () => findMenuField(html, label))),
    ...postbackLabels.map(label =>
      call(`portal_documents.html ${label}`, "build_menu_postback", [DOCUMENTS, label], () => buildMenuPostback(DOCUMENTS, label))),
    call("viewstate override", "build_menu_postback", [DOCUMENTS, "Histórico acadêmico", "j_id9"],
      () => buildMenuPostback(DOCUMENTS, "Histórico acadêmico", "j_id9")),
    call("without viewstate", "build_menu_postback", [DOCUMENTS_WITHOUT_VIEWSTATE, "Histórico acadêmico"],
      () => buildMenuPostback(DOCUMENTS_WITHOUT_VIEWSTATE, "Histórico acadêmico")),
    call("portal.html class link", "build_menu_postback", [PORTAL, "SISTEMAS DISTRIBUÍDOS"],
      () => buildMenuPostback(PORTAL, "SISTEMAS DISTRIBUÍDOS")),
    call("anchor outside a form", "build_menu_postback", [FORMATTED_JSFCLJS, "SISTEMAS DISTRIBUÍDOS"],
      () => buildMenuPostback(FORMATTED_JSFCLJS, "SISTEMAS DISTRIBUÍDOS")),
    ...["Ver Notas", "Frequência", "Plano de Curso", "Participantes", "Situação dos Discentes"].map(label =>
      call(`turma_menu ${label}`, "class_menu_postback", [MENU, label], () => classMenuPostback(MENU, label))),
    call("turma_menu doubled", "class_menu_postback", [MENU_DOUBLED, "Ver Notas"], () => classMenuPostback(MENU_DOUBLED, "Ver Notas")),
    call("empty page", "class_menu_postback", ["<html></html>", "Ver Notas"], () => classMenuPostback("<html></html>", "Ver Notas")),
    ...["Minhas Notas", "Declaração de Vínculo", "Consultar Histórico", "Ensino"].map(label =>
      call(`portal_menu ${label}`, "jscook_menu_postback", [PORTAL_MENU, label], () => jscookMenuPostback(PORTAL_MENU, label))),
    call("portal_menu doubled", "jscook_menu_postback", [PORTAL_MENU_DOUBLED, "Minhas Notas"],
      () => jscookMenuPostback(PORTAL_MENU_DOUBLED, "Minhas Notas")),
    call("empty page", "jscook_menu_postback", ["<html></html>", "Minhas Notas"], () => jscookMenuPostback("<html></html>", "Minhas Notas")),
    ...["Matrícula Extraordinária", "Minhas Notas"].map(label => {
      const html = readFixture("ufcg/portal_script_menu.html");
      return call(`ufcg script menu ${label}`, "jscook_menu_postback", [html, label], () => jscookMenuPostback(html, label));
    }),
  ];
  assertParity(t, cases);
});
