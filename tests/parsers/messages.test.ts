/**
 * Caixa Postal parsers (TS-only: the Python reference has no equivalent).
 *
 * caixa_postal_inbox.html and caixa_postal_message.html are cut down from
 * live UFPB pages with the student's data and the teacher's subject and body
 * replaced by synthetic text; caixa_postal_inbox_read.html is the same inbox
 * after the first message was opened (a read row is rendered with other ids).
 * The empty inbox and the changed markup below are synthetic edits.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { UnrecognizedPageError } from "../../packages/core/src/domain/errors.js";
import {
  buildOpenMessagePostback,
  MessageParseError,
  parseMessage,
  parseMessageList,
} from "../../packages/sigaa-client/src/parsers/messages.js";
import { readFixture } from "../support/parser-parity.js";

const INBOX = readFixture("caixa_postal_inbox.html");
const MESSAGE = readFixture("caixa_postal_message.html");
const READ_INBOX = readFixture("caixa_postal_inbox_read.html");
const TEACHER_MESSAGE_ID = "5822870";
const UNREAD_ICON = /<img id="form:itens:1:envelopeFechado"[^>]*\/>/;
const READ_ICON = /<img id="form:itens:0:envelopeAberto"[^>]*\/>/;
const ROWS = /<tr class="rich-table-row[\s\S]*?<\/tr>/g;

function withCounter(html: string, count: string): string {
  return html.replace('<span id="form:contador">3</span>', `<span id="form:contador">${count}</span>`);
}

const EMPTY_INBOX = withCounter(INBOX.replace(ROWS, ""), "0");

test("lists every inbox row with its id, sender, unit, date and unread flag", () => {
  assert.deepEqual(parseMessageList(INBOX), [
    {
      id: TEACHER_MESSAGE_ID,
      subject: "[TESTE 2026.2] - Mensagem de exemplo sobre a ativi...",
      sender: "yuska",
      sender_unit: "CI - DI (11.01.34.01.01)",
      date: "18/12/2026 18:31",
      unread: true,
    },
    {
      id: "5684333",
      subject: "Matrícula exclusiva para INTERNATO DE MEDICINA",
      sender: "uyguaciara",
      sender_unit: "CE - DFE (11.01.18.04)",
      date: "13/01/2025 15:39",
      unread: true,
    },
    {
      id: "5575092",
      subject: "PUBLICAÇÃO DOS EDITAIS DOS PROCESSOS SELETIVOS PSR...",
      sender: "amascarenhas",
      sender_unit: "CCJ-DDP (11.01.46.11)",
      date: "07/08/2024 13:50",
      unread: true,
    },
  ]);
});

test("a read row is rendered with other ids and the open-envelope icon", () => {
  const [read, unread] = parseMessageList(READ_INBOX);
  assert.deepEqual(read, { ...parseMessageList(INBOX)[0], unread: false });
  assert.equal(unread.unread, true);
});

test("a row with neither envelope icon is a parse error, not a guess", () => {
  assert.throws(() => parseMessageList(INBOX.replace(UNREAD_ICON, "")), MessageParseError);
  assert.throws(() => parseMessageList(READ_INBOX.replace(READ_ICON, "")), MessageParseError);
});

test("an empty inbox is trusted only when SIGAA counts zero records", () => {
  assert.deepEqual(parseMessageList(EMPTY_INBOX), []);
  assert.throws(() => parseMessageList(withCounter(INBOX.replace(ROWS, ""), "3")), MessageParseError);
  assert.throws(() => parseMessageList(EMPTY_INBOX.replace(/<span id="form:contador">0<\/span>\s*Registro\(s\) Encontrado\(s\)/, "")),
    MessageParseError);
});

test("rows that disagree with the record count are a parse error, never a partial list", () => {
  assert.throws(() => parseMessageList(withCounter(INBOX, "25")), /lists 3 of 25 messages/);
});

test("a row without a message id is a parse error", () => {
  assert.throws(() => parseMessageList(INBOX.replaceAll("'idMensagem':'5684333'", "")), MessageParseError);
});

test("pages that are not the inbox are unrecognized", () => {
  for (const html of ["<html></html>", MESSAGE, INBOX.replaceAll('id="form:itens"', 'id="form:lista"')]) {
    assert.throws(() => parseMessageList(html), (error: unknown) =>
      error instanceof UnrecognizedPageError && error.feature === "messages");
  }
});

test("opens a message: full subject, sender name, unit, date and decoded body; no recipient", () => {
  assert.deepEqual(parseMessage(MESSAGE, TEACHER_MESSAGE_ID), {
    id: TEACHER_MESSAGE_ID,
    subject: "[TESTE 2026.2] - Mensagem de exemplo sobre a atividade da unidade 1",
    sender: "YUSKA PAOLA COSTA AGUIAR",
    sender_unit: "CI - DEPARTAMENTO DE INFORMÁTICA (11.01.34.01.01)",
    date: "18/12/2026 18:31",
    body: "oi Aluno,\n\nMensagem de exemplo para o fixture: atividade individual até segunda, 21/12 às 17h – "
      + "ver instruções: https://example.org/instrucoes?usp=sharing\n\n[]s\nYuska\n",
  });
});

test("a body SIGAA did not escape is kept as written", () => {
  const plain = "Prova adiada: 50% da nota\nvale até 21/12.";
  const html = MESSAGE.replace(/(<span style="white-space: pre-wrap;">)[^<]*/, `$1${plain}`);
  assert.equal(parseMessage(html, TEACHER_MESSAGE_ID).body, plain);
});

test("a message page missing a header row is a parse error", () => {
  const html = MESSAGE.replace("<strong>Remetente:</strong>", "<strong>De:</strong>");
  assert.throws(() => parseMessage(html, TEACHER_MESSAGE_ID), MessageParseError);
});

test("pages that are not a message are unrecognized", () => {
  for (const html of ["<html></html>", INBOX]) {
    assert.throws(() => parseMessage(html, TEACHER_MESSAGE_ID), (error: unknown) =>
      error instanceof UnrecognizedPageError && error.feature === "message");
  }
});

test("the open-message postback replays the row's own link with the form's defaults", () => {
  assert.deepEqual(buildOpenMessagePostback(INBOX, "5684333"), ["/cxpostal/caixa_postal.jsf", {
    form: "form",
    "form:selectOpMarcarMsg": "8",
    "form:SelectOneMenuPaginacao": "0",
    "form:itens:1:verMsg": "form:itens:1:verMsg",
    idMensagem: "5684333",
    "javax.faces.ViewState": "j_id1",
  }]);
});

test("no postback for a message the inbox does not list", () => {
  assert.equal(buildOpenMessagePostback(INBOX, "1"), null);
});

test("the postback refuses a page whose mark-message default is not the no-op option", () => {
  const html = INBOX.replace('<option value="8" selected="selected">', '<option value="8">')
    .replace('<option value="9">', '<option value="9" selected="selected">');
  assert.throws(() => buildOpenMessagePostback(html, "5684333"), MessageParseError);
});
