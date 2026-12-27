/**
 * The task upload form and SIGAA's answer to an upload (TS-only, issue #78).
 *
 * Neither page has been captured live (see the fixtures' headers), so both
 * parsers fail closed: any form that is not unambiguously one file field, one
 * "Enviar" button and a JSF multipart POST is refused before anything is sent,
 * and only SIGAA's explicit success message, with no error beside it, counts
 * as submitted. Everything else is an unknown outcome, never a failure.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseSubmissionAnswer,
  parseSubmissionForm,
  STATUS_SUBMITTED,
  STATUS_UNKNOWN,
  SubmissionFormError,
} from "../../packages/sigaa-client/src/parsers/tarefa-submission.js";
import { readFixture } from "../support/parser-parity.js";

const UPLOAD_FORM = readFixture("tarefa_envio.html");
const ACTION = "/sigaa/ava/TarefaTurma/enviarTarefa.jsf";

function form(inner: string, attributes = `action="${ACTION}" enctype="multipart/form-data" method="post"`): string {
  return `<html><body><form id="f" ${attributes}><input type="hidden" name="f" value="f"/>${inner}`
    + '<input type="hidden" name="javax.faces.ViewState" value="j_id9"/></form></body></html>';
}

const FILE = '<input type="file" name="f:arquivo"/>';
const SEND = '<input type="submit" name="f:enviar" value="Enviar"/>';

function refusal(html: string, reason: RegExp): void {
  assert.throws(() => parseSubmissionForm(html), (error: unknown) =>
    error instanceof SubmissionFormError && reason.test(error.message), String(reason));
}

test("the upload form yields its action, file field and the fields a browser would post", () => {
  assert.deepEqual(parseSubmissionForm(UPLOAD_FORM), {
    action: ACTION,
    fileField: "formResponder:idArquivo",
    fields: [
      ["formResponder", "formResponder"],
      ["formResponder:id", "11112222"],
      ["formResponder:enviar", "Enviar"],
      ["javax.faces.ViewState", "j_id4"],
    ],
    defaultedFields: [],
  });
});

test("visible fields are posted at their rendered values and named, unchecked and disabled ones are left out", () => {
  const parsed = parseSubmissionForm(form(FILE
    + '<textarea name="f:comentario"></textarea>'
    + '<select name="f:tipo"><option value="1">A</option><option value="2" selected="selected">B</option></select>'
    + '<input type="checkbox" name="f:aviso" value="sim"/>'
    + '<input type="checkbox" name="f:copia" checked="checked"/>'
    + '<input type="text" name="f:desligado" value="x" disabled="disabled"/>'
    + '<button type="submit" name="f:enviarTarefa">Enviar tarefa</button>'));
  assert.deepEqual(parsed.fields, [
    ["f", "f"], ["f:comentario", ""], ["f:tipo", "2"], ["f:copia", "on"], ["f:enviarTarefa", "Enviar tarefa"],
    ["javax.faces.ViewState", "j_id9"],
  ]);
  assert.deepEqual(parsed.defaultedFields, ["f:comentario", "f:tipo", "f:copia"]);
});

test("a closed task, a page without an upload form, or several are refused", () => {
  refusal("<html><body><ul><li>Esta tarefa só estará disponível no período de 01/07/2026.</li></ul></body></html>",
    /not open for submission/);
  refusal(readFixture("portal.html"), /no file upload form/);
  refusal(readFixture("task_empty.html"), /no file upload form/);
  refusal(form(FILE + SEND) + form(FILE + SEND), /several upload forms/);
  refusal(form(FILE + '<input type="file" name="f:outro"/>' + SEND), /several file fields/);
});

test("a form that is not a JSF multipart POST is refused", () => {
  // tarefa.html, the page get_tarefa_body reads, has a file field but no multipart encoding or Enviar button.
  refusal(readFixture("tarefa.html"), /not multipart\/form-data/);
  refusal(form(FILE + SEND, `action="${ACTION}" enctype="multipart/form-data" method="get"`), /not a POST/);
  refusal(form(FILE + SEND, 'enctype="multipart/form-data" method="post"'), /no action/);
  refusal(`<html><body><form action="${ACTION}" enctype="multipart/form-data" method="post">${FILE}${SEND}</form></body></html>`,
    /ViewState/);
});

test("exactly one Enviar button must name the submission", () => {
  refusal(form(FILE), /exactly one "Enviar" button/);
  refusal(form(FILE + '<input type="submit" name="f:salvar" value="Salvar rascunho"/>'), /exactly one "Enviar" button/);
  refusal(form(FILE + SEND + '<input type="submit" name="f:enviar2" value="Enviar"/>'), /exactly one "Enviar" button/);
  refusal(form(FILE + '<input type="submit" value="Enviar"/>'), /exactly one "Enviar" button/);
});

test("only SIGAA's explicit success message counts as submitted", () => {
  assert.deepEqual(parseSubmissionAnswer(readFixture("tarefa_envio_sucesso.html")), {
    status: STATUS_SUBMITTED, messages: ["Operação realizada com sucesso!"],
  });
  assert.deepEqual(parseSubmissionAnswer(readFixture("selecao_extensao_sucesso.html")), {
    status: STATUS_SUBMITTED,
    messages: ["Operação realizada com sucesso. E-mail de confirmação enviado para: [e-mail]"],
  });
});

test("an answer without that message, or with an error beside it, is an unknown outcome", () => {
  const panel = (items: string) => `<html><body><div id="painel-erros">${items}</div></body></html>`;
  const cases: [string, string, string[]][] = [
    ["the form again", UPLOAD_FORM, []],
    ["a warning", readFixture("turma_grades_not_posted.html"), ["Ainda não foram lançadas notas."]],
    ["success and error", panel('<ul class="info"><li>Operação realizada com sucesso!</li></ul>'
      + '<ul class="erros"><li>Arquivo: campo obrigatório.</li></ul>'),
    ["Operação realizada com sucesso!", "Arquivo: campo obrigatório."]],
    ["a negated sentence", panel('<ul class="info"><li>Operação não realizada com sucesso.</li></ul>'),
      ["Operação não realizada com sucesso."]],
    ["another info message", panel('<ul class="info"><li>Tarefa disponível até 20/06/2026.</li></ul>'),
      ["Tarefa disponível até 20/06/2026."]],
    ["the sentence outside a message panel", "<html><body><p>Operação realizada com sucesso!</p></body></html>", []],
    ["a danger alert", readFixture("selecao_extensao_recusa.html"),
      ["Você já realizou a inscrição para esta ação de extensão, portanto não pode realizar novamente."]],
  ];
  for (const [name, html, messages] of cases) {
    assert.deepEqual(parseSubmissionAnswer(html), { status: STATUS_UNKNOWN, messages }, name);
  }
});
