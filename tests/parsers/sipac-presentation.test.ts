import { test } from "node:test";

import type { SipacProcess, SipacProcessSearchPage } from "../../packages/core/src/domain/models.js";
import { parseProcessSearchPage, parsePublicProcess } from "../../packages/sigaa-client/src/parsers/sipac.js";
import { publicProcessSearchToDict, publicProcessToDict } from "../../packages/sigaa-client/src/sipac.js";
import type { ProbeArg } from "../support/python-probe.js";
import { assertParity, readFixture } from "../support/parser-parity.js";

const DETAIL_URL = "https://sipac.ufpb.br/public/jsp/processos/processo_detalhado.jsf?id=123";
const PROCESS = parsePublicProcess(readFixture("sipac_process.html"), { publicUrl: DETAIL_URL });
const SEARCH_PAGE = parseProcessSearchPage(readFixture("sipac_interested_results.html"),
  { queryType: "name", query: "JANE EXAMPLE", page: 1 });
const EMPTY_PAGE: SipacProcessSearchPage = { ...SEARCH_PAGE, total_pages: 0, total_results: 0, results: [] };

const models = (name: string, items: object[]): ProbeArg[] =>
  items.map(item => ({ $model: name, fields: item as Record<string, ProbeArg> }));

function processModel(process: SipacProcess): ProbeArg {
  return {
    $model: "SipacProcess",
    fields: {
      ...(process as unknown as Record<string, ProbeArg>),
      interested_parties: models("SipacInterestedParty", process.interested_parties),
      documents: models("SipacDocument", process.documents),
      movements: models("SipacMovement", process.movements),
      status_changes: models("SipacStatusChange", process.status_changes),
      attached_files: models("SipacAttachedFile", process.attached_files),
    },
  };
}

function pageModel(page: SipacProcessSearchPage): ProbeArg {
  return {
    $model: "SipacProcessSearchPage",
    fields: { ...(page as unknown as Record<string, ProbeArg>), results: models("SipacProcessSearchResult", page.results) },
  };
}

test("SIPAC presentation helpers match the Python reference", t => {
  assertParity(t, [
    {
      name: "public_process_to_dict",
      python: { call: "sigaa.sipac:public_process_to_dict", args: [processModel(PROCESS)] },
      typescript: () => publicProcessToDict(PROCESS),
    },
    ...[SEARCH_PAGE, EMPTY_PAGE].map((page, index) => ({
      name: `public_process_search_to_dict #${index}`,
      python: { call: "sigaa.sipac:public_process_search_to_dict", args: [pageModel(page)] },
      typescript: () => publicProcessSearchToDict(page),
    })),
  ]);
});
