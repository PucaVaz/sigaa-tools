import { test } from "node:test";

import { parseTarefaList } from "../../packages/sigaa-client/src/parsers/tarefa-list.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { NEW_LAYOUT_PAGE } from "./turma-html-edits.js";

const ID_TURMA = "377491";
const TAREFAS = readFixture("tarefas.html");
const FIXTURES = [
  "tarefas.html", "task_list_empty.html", "task_list_changed_markup.html",
  "auth_redirect.html", "portal.html", "turma.html",
];
// Edits from tests/test_class_activities.py.
const EDITED: [string, string][] = [
  ["empty listing without its notice", readFixture("task_list_empty.html").replace("Nenhum item foi encontrado", "")],
  ["row without a delivery period", TAREFAS.replace(
    /de 21\/09\/2026 &#224;s 08h00\s*a {2}23\/09\/2026 &#224;s 23h59/, "",
  )],
  ["listing class renamed", TAREFAS.replaceAll('class="listing"', 'class="grid"')],
  ["group without a legend", TAREFAS.replace("<legend>Tarefas Individuais</legend>", "")],
  ["description row missing", TAREFAS.replace(/<tr class="even">\s*<td class="first">Responder[\s\S]*?<\/tr>/, "")],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
];

function listCase(name: string, html: string): ParityCase {
  return {
    name: `parse_tarefa_list ${name}`,
    python: { call: "sigaa.parsers.tarefa_list:parse_tarefa_list", args: [html, ID_TURMA] },
    typescript: () => parseTarefaList(html, ID_TURMA),
  };
}

test("tarefa list parser matches the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.map(name => listCase(name, readFixture(name))),
    ...EDITED.map(([name, html]) => listCase(name, html)),
  ]);
});
