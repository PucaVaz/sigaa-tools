import { test } from "node:test";

import { displayedTurmaCode } from "../../packages/sigaa-client/src/parsers/turma-header.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

// From tests/test_turma_identity.py: a Turma Virtual page header, a posted
// grade report heading, and a heading that names no turma.
const TURMA_PAGE = '<html><body><p id="linkCodigoTurma" style="display:inline-block;font-weight:bold;" '
  + 'title="NOME">GDSCO0055 - </p><form id="formMenu"></form></body></html>';
const GRADE_REPORT = "<html><body><h3>GDSCO0055 - INTRODU&#199;&#195;O AO PROCESSAMENTO DIGITAL DE IMAGENS"
  + " - Turma: 01 (2026.2)</h3></body></html>";
const UNRELATED_HEADING = "<html><body><h3>Avaliação - Unidade 1</h3></body></html>";
const FIXTURES = ["turma.html", "turma_topicos.html", "vernotas.html", "portal.html", "auth_redirect.html"];

function headerCase(name: string, html: string): ParityCase {
  return {
    name: `displayed_turma_code ${name}`,
    python: { call: "sigaa.parsers.turma_header:displayed_turma_code", args: [html] },
    typescript: () => displayedTurmaCode(html),
  };
}

test("turma header matches the Python reference", t => {
  assertParity(t, [
    headerCase("turma virtual page", TURMA_PAGE),
    headerCase("posted grade report", GRADE_REPORT),
    headerCase("heading without a turma", UNRELATED_HEADING),
    ...FIXTURES.map(name => headerCase(name, readFixture(name))),
  ]);
});
