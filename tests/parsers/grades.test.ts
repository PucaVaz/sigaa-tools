import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGrades, parseTurmaGrades } from "../../packages/sigaa-client/src/parsers/grades.js";
import { resolveVariant } from "../../packages/sigaa-client/src/parsers/variants.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { NEW_LAYOUT_PAGE, prependToBody, rotateFirstCell } from "./turma-html-edits.js";

const ID_TURMA = "369279";
const GRADES = readFixture("grades.html");
const VERNOTAS = readFixture("vernotas.html");
const NOT_POSTED = readFixture("turma_grades_not_posted.html");
const SUB_ASSESSMENTS = readFixture("vernotas_sub_assessments.html");
const REPORT_TABLE_RE = /<table class="tabelaRelatorio">[\s\S]*?<\/table>/g;

const GRADES_FIXTURES = [
  "grades.html", "grades_empty.html", "grades_changed_markup.html", "vernotas.html", "auth_redirect.html", "portal.html",
];
// Edits from tests/test_parser_contract.py.
const GRADES_EDITED: [string, string][] = [
  ["columns reordered", rotateFirstCell(GRADES)],
  ["short row", GRADES.replace("</tbody>", '<tr><td colspan="16">Trancamento em 2026.1</td></tr></tbody>')],
  ["row without a code", GRADES.replace("<td>DSCO00022</td>", "<td></td>")],
  ["reordered with a malformed row", rotateFirstCell(GRADES).replace("<td>SISTEMAS DISTRIBUÍDOS</td>", "")],
  ["reordered row without a discipline", rotateFirstCell(GRADES).replace("SISTEMAS DISTRIBUÍDOS", "")],
  ["report without semester tables", GRADES.replace(REPORT_TABLE_RE, "")],
  ["no report heading or tables", GRADES.replace(REPORT_TABLE_RE, "").replace(/<h3>[\s\S]*?<\/h3>/, "")],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
];

const TURMA_FIXTURES = [
  "vernotas.html", "vernotas_sub_assessments.html", "turma_grades_empty.html", "turma_grades_changed_markup.html",
  "turma_grades_not_posted.html", "grades.html", "auth_redirect.html", "portal.html",
];
// Sub-assessment row edited like tests/test_turma_grades.py: Mat, Nome,
// T1..T4, Nota 1, Nota 2, Nota 3, Exame, Resultado, Faltas, Sit.
const EDITED_SUB_ROW = ["12345678901", "FULANO DE TAL SILVA", "7,5", "8,0", "", "", "7,8", "6,0", "", "", "6,9", "0", "APROVADO"]
  .map(value => `<td>${value}</td>`).join("");
const TURMA_EDITED: [string, string][] = [
  ["page without grades", "<html><body>no grades</body></html>"],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
  ["another report table first", prependToBody(VERNOTAS, '<table class="tabelaRelatorio"><tr><th>Legenda</th></tr>'
    + "<tr><td>REP: reprovado</td></tr></table>")],
  ["report without data rows", VERNOTAS.replace(/<tbody>[\s\S]*?<\/tbody>/, "<tbody></tbody>")],
  ["report without tbody", VERNOTAS.replace(/<tbody>[\s\S]*?<\/tbody>/, "")],
  ["row that does not fit the header", VERNOTAS.replace("<td>12345678901</td>", "")],
  ["unexpected system message", NOT_POSTED.replace("Ainda n&#227;o foram lan&#231;adas notas.", "Comportamento inesperado do sistema.")],
  ["session expired message", NOT_POSTED.replace("Ainda n&#227;o foram lan&#231;adas notas.", "Sua sessão expirou.")],
  ["notice outside the error panel", NOT_POSTED.replace('id="painel-erros"', 'id="outro-painel"')],
  ["sub-assessments with unit grades", SUB_ASSESSMENTS.replace(/<tr class="linhaPar">[\s\S]*?<\/tr>/, `<tr class="linhaPar">${EDITED_SUB_ROW}</tr>`)],
  ["sub-header that does not cover the spans", SUB_ASSESSMENTS.replace('<th id="aval_48410395" style="text-align: right;">T4</th>', "")],
  ["unparseable colspan", SUB_ASSESSMENTS.replace('colspan="5"', 'colspan="cinco"')],
  ["padded colspan", SUB_ASSESSMENTS.replace('colspan="5"', 'colspan=" 5 "')],
];

function gradesCase(name: string, html: string): ParityCase {
  return {
    name: `parse_grades ${name}`,
    python: { call: "sigaa.parsers.grades:parse_grades", args: [html] },
    typescript: () => parseGrades(html),
  };
}

function turmaCase(name: string, html: string): ParityCase {
  return {
    name: `parse_turma_grades ${name}`,
    python: { call: "sigaa.parsers.grades:parse_turma_grades", args: [html, ID_TURMA] },
    typescript: () => parseTurmaGrades(html, ID_TURMA),
  };
}

test("grade parsers match the Python reference", t => {
  assertParity(t, [
    ...GRADES_FIXTURES.map(name => gradesCase(name, readFixture(name))),
    ...GRADES_EDITED.map(([name, html]) => gradesCase(name, html)),
    ...TURMA_FIXTURES.map(name => turmaCase(name, readFixture(name))),
    ...TURMA_EDITED.map(([name, html]) => turmaCase(name, html)),
  ]);
});

test("grade report variants are chosen by their headers", () => {
  assert.equal(resolveVariant("grades", GRADES, parseGrades.variants).name, "ufpb-16col");
  assert.equal(resolveVariant("grades", rotateFirstCell(GRADES), parseGrades.variants).name, "grade-headers");
  assert.equal(resolveVariant("turma_grades", NOT_POSTED, parseTurmaGrades.variants).name, "grades-not-posted");
});
