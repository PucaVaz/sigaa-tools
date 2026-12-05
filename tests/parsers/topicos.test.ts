import { test } from "node:test";

import { parseActivityTopics } from "../../packages/sigaa-client/src/parsers/topicos.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { NEW_LAYOUT_PAGE } from "./turma-html-edits.js";

const ID_TURMA = "377491";
const TOPICOS = readFixture("turma_topicos.html");
const FIXTURES = [
  "turma_topicos.html", "activity_topics_empty.html", "activity_topics_changed_markup.html",
  "news_remote_class.html", "materials.html", "materials_mixed_items.html", "ufg/turma_topics.html",
  "auth_redirect.html", "portal.html", "frequencia.html",
];
// Edits from tests/test_class_activities.py.
const EDITED: [string, string][] = [
  ["one topic without a title", TOPICOS.replace('class="titulo">Aula 01', 'class="cabecalho">Aula 01')],
  ["no topic has a title", TOPICOS.replaceAll('class="titulo"', 'class="cabecalho"')],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
  ["plural activities without a period", TOPICOS.replace(
    "ATIVIDADE REMOTA -- Atividade 02 :: HQ de exemplo (21/09/2026 - 23/09/2026)", "Atividades da semana",
  )],
];

function topicsCase(name: string, html: string): ParityCase {
  return {
    name: `parse_activity_topics ${name}`,
    python: { call: "sigaa.parsers.topicos:parse_activity_topics", args: [html, ID_TURMA] },
    typescript: () => parseActivityTopics(html, ID_TURMA),
  };
}

test("activity topics parser matches the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.map(name => topicsCase(name, readFixture(name))),
    ...EDITED.map(([name, html]) => topicsCase(name, html)),
  ]);
});
