import { test } from "node:test";

import {
  buildInterestedSearchPayload,
  buildProcessSearchPayload,
  buildResultsPageRequest,
  normalizeInterestedSearch,
  normalizeProcessNumber,
  parseProcessDetailUrl,
  parseProcessSearchPage,
  parsePublicProcess,
} from "../../packages/sigaa-client/src/parsers/sipac.js";
import type { ProbeArg } from "../support/python-probe.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.parsers.sipac";
const FORM = readFixture("sipac_search_form.html");
const RESULTS = readFixture("sipac_search_results.html");
const INTERESTED = readFixture("sipac_interested_results.html");
const PROCESS = readFixture("sipac_process.html");
const NUMBER = "23074.000001/2099-10";
const MISSING_NUMBER = "23074.999999/2099-99";
const DETAIL_URL = "https://sipac.ufpb.br/public/jsp/processos/processo_detalhado.jsf?id=123";
const SIPAC_FIXTURES = ["sipac_search_form.html", "sipac_search_results.html", "sipac_interested_results.html",
  "sipac_process.html", "auth_redirect.html", "portal.html"];
const pages: [string, string][] = SIPAC_FIXTURES.map(name => [name, readFixture(name)]);

// Inline pages from tests/test_sipac_parser.py and tests/test_sipac_search_parser.py.
const EMPTY = "<html><body>Nenhum processo encontrado de acordo com os parâmetros de busca passados.</body></html>";
const EMPTY_CENTERED = "<html><body><center>Nenhum processo encontrado de acordo com os "
  + "parâmetros de busca passados.</center></body></html>";
const PORTAL_FAILURES = [
  "<html><body>Manutenção temporária</body></html>",
  "<html><body><form id='loginForm'></form></body></html>",
  "<html><body>0 Registro(s) Encontrado(s)</body></html>",
  "<html><body>2 Registro(s) Encontrado(s)</body></html>",
];
const ORIGINAL_ONCLICK = "window.open('/public/jsp/processos/documento_visualizacao.jsf?idDoc=2',"
  + "'','width=800,height=600, scrollbars');";
const UNSAFE_ONCLICKS = [
  "window.open('/public/jsp/processos/documento_visualizacao.jsf?idDoc=invalid')",
  "window.open('https://example.com/public/jsp/processos/documento_visualizacao.jsf?idDoc=2')",
];
const EXTERNAL_ACTION = INTERESTED.replace("/public/jsp/processos/processos.jsf", "https://evil.example/processos.jsf");
const PROCESS_WITHOUT_NUMBER = PROCESS.replace(">Processo:<", ">Outro:<");
const PROCESS_WITH_CHANGED_COLUMNS = PROCESS.replace("<th>Ordem</th>", "<th>Posição</th>");

function parityCase(function_: string, label: string, args: ProbeArg[], kwargs: Record<string, ProbeArg>,
  run: () => unknown): ParityCase {
  return { name: `${function_} ${label}`, python: { call: `${MODULE}:${function_}`, args, kwargs }, typescript: run };
}

test("SIPAC parsers match the Python reference", t => {
  const searchPages: [string, string][] = [
    ...pages, ["empty", EMPTY], ["empty centered", EMPTY_CENTERED],
    ...PORTAL_FAILURES.map((html, index): [string, string] => [`portal failure ${index}`, html]),
  ];
  const processPages: [string, string][] = [
    ...pages, ["without number", PROCESS_WITHOUT_NUMBER], ["changed columns", PROCESS_WITH_CHANGED_COLUMNS],
    ...UNSAFE_ONCLICKS.map((onclick, index): [string, string] =>
      [`unsafe onclick ${index}`, PROCESS.replace(ORIGINAL_ONCLICK, onclick)]),
  ];
  const interestedQueries: Record<string, ProbeArg>[] = [
    { name: "  Jane   Example " }, { identifier: " 1234567 " }, {}, { name: "Jane", identifier: "123" },
    { name: " x " }, { identifier: "123.456" }, { identifier: "1".repeat(15) }, { name: "a".repeat(201) },
    { name: "ção" }, { identifier: "" }, { name: null },
  ];
  const kw = (query: Record<string, ProbeArg>) => query as { name?: string | null; identifier?: string | null };
  assertParity(t, [
    ...[" 23074.000001 / 2099 - 10 ", NUMBER, "23074-1", "23074.000001/2099-10\n", "", "23074.000001/2099-1"]
      .map(value => parityCase("normalize_process_number", JSON.stringify(value), [value], {},
        () => normalizeProcessNumber(value))),
    ...pages.flatMap(([label, html]) => [NUMBER, "bad"].map(number =>
      parityCase("build_process_search_payload", `${label} ${number}`, [html, number], {},
        () => buildProcessSearchPayload(html, number)))),
    ...interestedQueries.map(query =>
      parityCase("normalize_interested_search", JSON.stringify(query), [], query,
        () => normalizeInterestedSearch(kw(query)))),
    ...pages.flatMap(([label, html]) => interestedQueries.slice(0, 3).map(query =>
      parityCase("build_interested_search_payload", `${label} ${JSON.stringify(query)}`, [html], query,
        () => buildInterestedSearchPayload(html, kw(query))))),
    ...searchPages.flatMap(([label, html]) => [1, 2, 3, 4, 0].map(page =>
      parityCase("parse_process_search_page", `${label} page ${page}`, [html],
        { query_type: "name", query: "JANE EXAMPLE", page },
        () => parseProcessSearchPage(html, { queryType: "name", query: "JANE EXAMPLE", page })))),
    ...[...pages, ["external action", EXTERNAL_ACTION] as [string, string]].flatMap(([label, html]) =>
      [1, 2, 3, 4].map(page =>
        parityCase("build_results_page_request", `${label} page ${page}`, [html, page], {},
          () => buildResultsPageRequest(html, page)))),
    parityCase("build_results_page_request", "custom base", [INTERESTED, 2], { base_url: "https://sipac.ufpb.br/x/" },
      () => buildResultsPageRequest(INTERESTED, 2, { baseUrl: "https://sipac.ufpb.br/x/" })),
    ...[...pages, ["empty", EMPTY] as [string, string]].flatMap(([label, html]) =>
      [NUMBER, MISSING_NUMBER, "bad"].map(number =>
        parityCase("parse_process_detail_url", `${label} ${number}`, [html, number], {},
          () => parseProcessDetailUrl(html, number)))),
    parityCase("parse_process_detail_url", "other base", [RESULTS, NUMBER], { base_url: "https://evil.example" },
      () => parseProcessDetailUrl(RESULTS, NUMBER, { baseUrl: "https://evil.example" })),
    ...processPages.map(([label, html]) =>
      parityCase("parse_public_process", label, [html], { public_url: DETAIL_URL },
        () => parsePublicProcess(html, { publicUrl: DETAIL_URL }))),
  ]);
});
