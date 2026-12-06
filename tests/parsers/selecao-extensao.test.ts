import { test } from "node:test";

import {
  buildApplyPostback,
  buildRegistrationPostback,
  buildSearchPostback,
  parseOpportunities,
  parseRegistrationResult,
  parseSelectionForm,
} from "../../packages/sigaa-client/src/parsers/selecao-extensao.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.parsers.selecao_extensao";
const page = (name: string) => readFixture(`selecao_extensao_${name}.html`);
const ALL_PAGES = ["busca", "resultados", "vazio", "layout_alterado", "inscricao", "sucesso", "recusa"];
const UNRELATED = ["auth_redirect.html", "portal.html"];
const TRILHA_ID = "16743";
const CLOSED_ID = "15720";
const QUALIFICATIONS = "Experiência em programação e monitoria de Cálculo – 2º período";
const LATTES_URL = "http://lattes.cnpq.br/0000000000000000";

// Inline variants from tests/test_selecao_extensao.py.
const SEARCH_WITHOUT_EXTENSION_TYPE = page("busca").replace('<option value="2">EXTENS&#195;O</option>', "");
const ROW_WITHOUT_ID = page("resultados")
  .replace("'id':'14225'", "'other':'14225'")
  .replace("'idOportunidade':'14225'", "'other':'14225'");

type Pages = [string, string][];
const fixturePages: Pages = [
  ...ALL_PAGES.map((name): [string, string] => [name, page(name)]),
  ...UNRELATED.map((name): [string, string] => [name, readFixture(name)]),
];

function parityCase(function_: string, label: string, args: (string | number | null)[], run: () => unknown): ParityCase {
  return { name: `${function_} ${label}`, python: { call: `${MODULE}:${function_}`, args }, typescript: run };
}

test("extension selection parsers match the Python reference", t => {
  const searchPages: Pages = [...fixturePages, ["search without extension type", SEARCH_WITHOUT_EXTENSION_TYPE]];
  const resultPages: Pages = [...fixturePages, ["row without an id", ROW_WITHOUT_ID]];
  assertParity(t, [
    ...searchPages.map(([label, html]) =>
      parityCase("build_search_postback", label, [html], () => buildSearchPostback(html))),
    parityCase("build_search_postback", "with year", [page("busca"), 2025], () => buildSearchPostback(page("busca"), 2025)),
    ...resultPages.map(([label, html]) =>
      parityCase("parse_opportunities", label, [html], () => parseOpportunities(html))),
    ...[TRILHA_ID, CLOSED_ID, "99999"].flatMap(id => [page("resultados"), page("busca")].map((html, index) =>
      parityCase("build_apply_postback", `${index ? "busca" : "resultados"} ${id}`, [html, id], () => buildApplyPostback(html, id)))),
    ...fixturePages.map(([label, html]) =>
      parityCase("parse_selection_form", label, [html], () => parseSelectionForm(html))),
    ...fixturePages.flatMap(([label, html]) => [
      parityCase("build_registration_postback", `${label} without lattes`, [html, QUALIFICATIONS, null],
        () => buildRegistrationPostback(html, QUALIFICATIONS, null)),
      parityCase("build_registration_postback", `${label} with lattes`, [html, QUALIFICATIONS, LATTES_URL],
        () => buildRegistrationPostback(html, QUALIFICATIONS, LATTES_URL)),
    ]),
    ...fixturePages.map(([label, html]) =>
      parityCase("parse_registration_result", label, [html], () => parseRegistrationResult(html))),
  ]);
});
