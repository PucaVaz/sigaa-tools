import { test } from "node:test";

import { parseExtensionParticipations } from "../../packages/sigaa-client/src/parsers/extensao.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const PAGE = readFixture("extensao_documentos.html");
const FIXTURES = [
  "extensao_documentos.html", "extensao_documentos_vazio.html", "auth_redirect.html", "portal.html",
  "selecao_extensao_busca.html",
];

// Inline variants from tests/test_extensao_parser.py and tests/test_parser_contract.py.
function withoutFirstParticipationRow(): string {
  const start = PAGE.indexOf("<td> Fulano de Tal da Silva </td>");
  const end = PAGE.indexOf("</tr>", start);
  return PAGE.slice(0, start) + PAGE.slice(end);
}

const INLINE: [string, string][] = [
  ["unrelated page", "<html><body><p>Sessão expirada</p></body></html>"],
  ["unrecognized markup", '<html><table class="new-layout"><tr><td>Unexpected</td></tr></table></html>'],
  ["missing column", PAGE.replace("<th>Situa&#231;&#227;o</th>", "<th>Estado</th>")],
  ["unknown table", PAGE.replace("como p&#250;blico alvo", "como avaliador")],
  ["block without a participation row", withoutFirstParticipationRow()],
];

function participationsCase(name: string, html: string): ParityCase {
  return {
    name: `parse_extension_participations ${name}`,
    python: { call: "sigaa.parsers.extensao:parse_extension_participations", args: [html] },
    typescript: () => parseExtensionParticipations(html),
  };
}

test("extension documents parser matches the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.map(name => participationsCase(name, readFixture(name))),
    ...INLINE.map(([name, html]) => participationsCase(name, html)),
  ]);
});
