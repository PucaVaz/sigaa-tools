import { test } from "node:test";

import { parseMessages, parseOpenTurmas, parseRequestNumber } from "../../packages/sigaa-client/src/parsers/matricula.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.parsers.matricula";
// From tests/test_matricula.py.
const PAGE = `
<table>
<tr><td>1º Nível</td></tr>
<tr><td><img src="/sigaa/img/graduacao/matriculas/matricula_permitida.png"/></td>
    <td>* ABC1234 - COMPONENTE UM (Obrig. Currículo)</td></tr>
<tr><td><input type="checkbox" name="selecaoTurmas" value="111" id="cc_1t_01s_1CHK'_temReservas'"/></td>
    <td>Turma 01</td><td>FULANO DE TAL</td><td>24M23</td><td>SALA 1</td><td>60 alunos</td></tr>
<tr><td><img src="/sigaa/img/graduacao/matriculas/matricula_negada.png"/></td>
    <td>* DEF5678 - COMPONENTE DOIS (Optativa)</td></tr>
<tr><td><input type="checkbox" name="selecaoTurmas" value="222" id="cc_2t_01s_1CHK"/></td>
    <td>Turma 02</td><td>BELTRANA DA SILVA</td><td>35T45</td><td>SALA 2</td><td>40 alunos</td></tr>
</table>
`;
const SECTION_WITHOUT_COMPONENT = `<table><tr><td><input type="checkbox" name="selecaoTurmas" value="9"/></td><td>Turma 01</td></tr></table>`;
const SECTION_WITH_NOTE = PAGE.replace("<td>60 alunos</td>", "<td>Essa turma possui reserva</td><td>60 alunos</td><td>FIM</td>");
const LABEL_LAST = `<table><tr><td>* GHI9012 - TRES (Optativa)</td></tr>
<tr><td><input type="checkbox" name="selecaoTurmas" value="3"/></td><td>24M23</td><td>Turma 03</td></tr></table>`;
const OPEN_TURMA_PAGES: [string, string][] = [
  ["inline page", PAGE],
  ["section without a component header", SECTION_WITHOUT_COMPONENT],
  ["section with a reservation note", SECTION_WITH_NOTE],
  ["turma label in the last cell", LABEL_LAST],
  ...["matricula_empty.html", "matricula_changed_markup.html", "auth_redirect.html", "portal.html"]
    .map(name => [name, readFixture(name)] as [string, string]),
];
const MESSAGE_PAGES = [
  "<html><body>As seguintes turmas foram selecionadas com sucesso: X - Turma 01.</body></html>",
  `<html><body>${"Texto anterior longo. ".repeat(10)}Turmas submetidas com sucesso</body></html>`,
  "<html><body>Você não possui reserva nesta turma.</body></html>",
  '<html><body><div id="painel-erros"><ul><li> Erro   um </li><li></li></ul></div><p class="info">Aviso\n info</p><ul class="erros"><li>E2</li></ul><div class="aviso">A</div></body></html>',
  "<html><body>nada</body></html>",
];
const REQUEST_PAGES = [
  "<html><body>Solicitação de Matrícula N° 633511 Imprimir</body></html>",
  "<html><body>Solicitacao   de\nMatricula No 42</body></html>",
  "<html><body>nada</body></html>",
];

test("matricula parsers match the Python reference", t => {
  const cases: ParityCase[] = [
    ...OPEN_TURMA_PAGES.map(([name, html]) => ({
      name: `parse_open_turmas ${name}`,
      python: { call: `${MODULE}:parse_open_turmas`, args: [html] },
      typescript: () => parseOpenTurmas(html),
    })),
    ...MESSAGE_PAGES.map(html => ({
      name: `parse_messages ${html}`,
      python: { call: `${MODULE}:parse_messages`, args: [html] },
      typescript: () => parseMessages(html),
    })),
    ...REQUEST_PAGES.map(html => ({
      name: `parse_request_number ${html}`,
      python: { call: `${MODULE}:parse_request_number`, args: [html] },
      typescript: () => parseRequestNumber(html),
    })),
  ];
  assertParity(t, cases);
});
