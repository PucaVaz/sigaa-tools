import { test } from "node:test";

import { buildBodyPostback, parseNewsBody, parseNewsList } from "../../packages/sigaa-client/src/parsers/news.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const REMOTE_ID_TURMA = "380001";
const LIST_FIXTURES = [
  "turma.html", "news_remote_class.html", "news_empty.html", "news_panel_missing.html",
  "news_changed_markup.html", "auth_redirect.html", "turma_topicos.html", "portal.html",
];
const BODY_FIXTURES = [
  "news_remote_class_body.html", "news_body_empty.html", "news_body_changed_markup.html", "turma.html",
];
// From tests/test_news_regression.py: a second row with no title of its own,
// and a timestamp inside a title.
const ROW_WITHOUT_TITLE = readFixture("news_remote_class.html").replace(
  "<br>\n\n    </div></div>",
  `<br>
				14/09/2026 07:00<br>
<form id="row2" name="row2" method="post" action="/sigaa/ava/index.jsf">
				<input type="hidden" name="id" value="90000003"/>
</form>
    </div></div>`,
);
const TIMESTAMP_IN_TITLE = readFixture("news_remote_class.html").replace(
  "<i>Aula remota </i>", "<i>Prova remarcada para 20/09/2026 10:00</i>",
);
const INLINE_BODY = '<div class="descricao"><a href="https://meet.google.com/x">https://meet.google.com/x</a></div>';

function listCase(name: string, html: string): ParityCase {
  return {
    name: `parse_news_list ${name}`,
    python: { call: "sigaa.parsers.news:parse_news_list", args: [html, REMOTE_ID_TURMA] },
    typescript: () => parseNewsList(html, REMOTE_ID_TURMA),
  };
}

test("news parsers match the Python reference", t => {
  const cases: ParityCase[] = [
    ...LIST_FIXTURES.map(name => listCase(name, readFixture(name))),
    listCase("row without its own title", ROW_WITHOUT_TITLE),
    listCase("timestamp inside a title", TIMESTAMP_IN_TITLE),
    ...BODY_FIXTURES.map(name => ({
      name: `parse_news_body ${name}`,
      python: { call: "sigaa.parsers.news:parse_news_body", args: [readFixture(name)] },
      typescript: () => parseNewsBody(readFixture(name)),
    })),
    {
      name: "parse_news_body link already written out",
      python: { call: "sigaa.parsers.news:parse_news_body", args: [INLINE_BODY] },
      typescript: () => parseNewsBody(INLINE_BODY),
    },
    ...[
      ["turma.html", "46214565"], ["turma.html", "does-not-exist"], ["news_remote_class.html", "90000001"],
    ].map(([name, id]) => ({
      name: `build_body_postback ${name} ${id}`,
      python: { call: "sigaa.parsers.news:build_body_postback", args: [readFixture(name), id, "j_id3"] },
      typescript: () => buildBodyPostback(readFixture(name), id, "j_id3"),
    })),
  ];
  assertParity(t, cases);
});
