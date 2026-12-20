import { test } from "node:test";

import {
  buildEventPostback, findProfessorAttachment, parseTarefaBody,
} from "../../packages/sigaa-client/src/parsers/tarefa.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { NEW_LAYOUT_PAGE } from "./turma-html-edits.js";

const FORM_URL = "https://docs.google.com/forms/d/e/FORM-EXEMPLO/viewform";
const TAREFA = readFixture("tarefa.html");
const BODY_FIXTURES = [
  "tarefa.html", "task_empty.html", "task_changed_markup.html", "auth_redirect.html", "portal.html", "turma.html",
];
// Inline pages from tests/test_parsers.py and tests/test_class_activities.py,
// plus the layouts _event_form falls back to.
const BODY_PAGES: [string, string][] = [
  ["description with a link", TAREFA.replace(
    "Enunciado da atividade de exemplo.", `Responda o <a href="${FORM_URL}">formulário</a>.`,
  )],
  ["closed notice", "<html><body><ul><li>Esta tarefa só estará disponível no período de X.</li></ul></body></html>"],
  ["closed notice in a comment", "<html><body><!-- Esta tarefa só estará disponível --><p>x</p></body></html>"],
  ["empty page", "<html><body></body></html>"],
  ["form found by its campo layout", '<html><body><form><ul class="form"><li><label>Nome:</label>'
    + '<div class="campo">A</div></li><li><label>Nome::</label><div class="campo">B</div></li></ul></form></body></html>'],
  ["legend outside a form", '<html><body><fieldset><legend>Atividade</legend><ul class="form"><li>'
    + '<label>Prazo</label><div class="campo">amanhã</div></li></ul></fieldset></body></html>'],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
];
const ATTACHMENT_PAGES: [string, string][] = [
  ["tarefa.html", TAREFA],
  ["no attachment", "<html><body><a href='/x'>Outro link</a></body></html>"],
  ["attachment anchor without href", "<html><body><a>Baixar arquivo enviado pelo professor</a></body></html>"],
  ["attachment text outside an anchor", "<html><body><p>Baixar arquivo enviado pelo professor</p></body></html>"],
];
const ODD_ONCLICK = "<html><body><a onclick=\"jsfcljs(x,{'id':'123'},'')\">x</a></body></html>";
const POSTBACKS: [string, string, string][] = [
  ["portal.html", readFixture("portal.html"), "45959072"],
  ["portal.html missing event", readFixture("portal.html"), "00000000"],
  ["ufg/portal.html", readFixture("ufg/portal.html"), "127274006"],
  ["onclick without the postback shape", ODD_ONCLICK, "123"],
];

test("tarefa parsers match the Python reference", t => {
  const cases: ParityCase[] = [
    ...[...BODY_FIXTURES.map((name): [string, string] => [name, readFixture(name)]), ...BODY_PAGES].map(([name, html]) => ({
      name: `parse_tarefa_body ${name}`,
      python: { call: "sigaa.parsers.tarefa:parse_tarefa_body", args: [html] },
      typescript: () => parseTarefaBody(html),
    })),
    ...ATTACHMENT_PAGES.map(([name, html]) => ({
      name: `find_professor_attachment ${name}`,
      python: { call: "sigaa.parsers.tarefa:find_professor_attachment", args: [html] },
      typescript: () => findProfessorAttachment(html),
    })),
    ...POSTBACKS.map(([name, html, eventId]) => ({
      name: `build_event_postback ${name}`,
      python: { call: "sigaa.parsers.tarefa:build_event_postback", args: [html, eventId, "vs1"] },
      typescript: () => buildEventPostback(html, eventId, "vs1"),
    })),
  ];
  assertParity(t, cases);
});
