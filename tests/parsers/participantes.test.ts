import { test } from "node:test";

import { parseClassmates, parseProfessors } from "../../packages/sigaa-client/src/parsers/participantes.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { NEW_LAYOUT_PAGE } from "./turma-html-edits.js";

const ID_TURMA = "379201";
const PARTICIPANTES = readFixture("participantes.html");
const FIXTURES = [
  "participantes.html", "professors_empty.html", "professors_changed_markup.html",
  "classmates_empty.html", "classmates_changed_markup.html", "auth_redirect.html", "portal.html", "turma.html",
];
// Edits from tests/test_participantes.py, plus the label-walk edge cases.
const EDITED: [string, string][] = [
  ["empty page", "<html></html>"],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
  ["roster shorter than its count", PARTICIPANTES.replace("Alunos (3)", "Alunos (4)")],
  ["staff shorter than its count", PARTICIPANTES.replace("Professores (2)", "Professores (3)")],
  ["comment between label and value", PARTICIPANTES.replace(
    "E-Mail: <em>clara@", "E-Mail: <!-- departamento: --><em>clara@",
  )],
  ["value without a colon label", PARTICIPANTES.replace("Departamento: <em>CI - DEPARTAMENTO DE INFORM", "Departamento <em>CI - DEPARTAMENTO DE INFORM")],
  ["table after the legend is not a roster", PARTICIPANTES.replace('<table class="participantes">', '<table class="outra">')],
];

function participantCases(name: string, html: string): ParityCase[] {
  return [
    {
      name: `parse_professors ${name}`,
      python: { call: "sigaa.parsers.participantes:parse_professors", args: [html, ID_TURMA] },
      typescript: () => parseProfessors(html, ID_TURMA),
    },
    {
      name: `parse_classmates ${name}`,
      python: { call: "sigaa.parsers.participantes:parse_classmates", args: [html, ID_TURMA] },
      typescript: () => parseClassmates(html, ID_TURMA),
    },
  ];
}

test("participantes parsers match the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.flatMap(name => participantCases(name, readFixture(name))),
    ...EDITED.flatMap(([name, html]) => participantCases(name, html)),
  ]);
});
