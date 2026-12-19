import assert from "node:assert/strict";
import { test } from "node:test";

import { parseCoursePlan } from "../../packages/sigaa-client/src/parsers/plano.js";
import { resolveVariant } from "../../packages/sigaa-client/src/parsers/variants.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { appendToBody, NEW_LAYOUT_PAGE } from "./turma-html-edits.js";

const ID_TURMA = "369279";
const UFG_ID_TURMA = "1051061";
const PLANO = readFixture("plano.html");
const NO_PLAN = readFixture("ufg/plan_not_registered.html");
const FIXTURES = [
  "plano.html", "plan_empty.html", "plan_changed_markup.html", "ufg/plan_not_registered.html",
  "auth_redirect.html", "portal.html", "turma.html",
];
// Edits from tests/test_plano.py and tests/test_ufg_portal.py.
const EDITED: [string, string][] = [
  ["page without plan tables", "<html><body>nothing</body></html>"],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
  ["rows the reader skips", PLANO.replace(
    "</tbody>", '<tr><td colspan="3">Sem aula (feriado)</td></tr><tr><td></td><td>x</td><td>y</td></tr></tbody>',
  )],
  ["another evaluations table", appendToBody(PLANO, "<table><caption>Avaliações anteriores</caption><tbody>"
    + "<tr><td>a</td><td>b</td><td>c</td><td>d</td></tr></tbody></table>")],
  ["schedule columns relabelled", PLANO.replace('<p align="center">Início</p>', '<p align="center">Fim</p>')],
  ["another warning instead of the no-plan notice", NO_PLAN.replace(
    "Esta turma ainda não possui um plano cadastrado.", "Ocorreu um erro inesperado.",
  )],
  ["no-plan notice next to another warning", NO_PLAN.replace("</li>", "</li><li>Outro aviso.</li>")],
];

function planCase(name: string, html: string, idTurma = ID_TURMA): ParityCase {
  return {
    name: `parse_course_plan ${name}`,
    python: { call: "sigaa.parsers.plano:parse_course_plan", args: [html, idTurma] },
    typescript: () => parseCoursePlan(html, idTurma),
  };
}

test("course plan parser matches the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.map(name => planCase(name, readFixture(name))),
    ...EDITED.map(([name, html]) => planCase(name, html)),
    planCase("ufg no plan", NO_PLAN, UFG_ID_TURMA),
  ]);
});

test("a class without a registered plan resolves to the not-registered variant", () => {
  assert.equal(resolveVariant("plan", NO_PLAN, parseCoursePlan.variants).name, "course-plan-not-registered");
});
