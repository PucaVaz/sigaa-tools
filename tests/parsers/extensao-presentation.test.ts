import { test } from "node:test";

import {
  filterOpportunities,
  opportunitiesToDict,
  participationsToDict,
  selectionToDict,
} from "../../packages/core/src/features/extensao.js";
import type { ExtensionRegistration } from "../../packages/core/src/domain/models.js";
import { parseExtensionParticipations } from "../../packages/sigaa-client/src/parsers/extensao.js";
import {
  parseOpportunities,
  parseRegistrationResult,
  parseSelectionForm,
} from "../../packages/sigaa-client/src/parsers/selecao-extensao.js";
import type { ProbeArg } from "../support/python-probe.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.extensao";
const PARTICIPATIONS = parseExtensionParticipations(readFixture("extensao_documentos.html"));
const OPPORTUNITIES = parseOpportunities(readFixture("selecao_extensao_resultados.html"));
const FORM = parseSelectionForm(readFixture("selecao_extensao_inscricao.html"));
const REGISTRATIONS = ["sucesso", "recusa", "inscricao"].map(name =>
  parseRegistrationResult(readFixture(`selecao_extensao_${name}.html`)));
// From tests/test_selecao_extensao.py, plus an empty and an accented query.
const QUERIES = ["trilha", "formacao TRILHA", "trilha ufpb", "  ", "", "FORMAÇÃO", null];

function model(name: string, value: object): ProbeArg {
  return { $model: name, fields: value as Record<string, ProbeArg> };
}

const participations = (items: object[]) => items.map(item => model("ExtensionParticipation", item));
const opportunities = (items: object[]) => items.map(item => model("ExtensionOpportunity", item));
const unknownKind = { ...PARTICIPATIONS[0], kind: "other_kind" };

test("extension presentation helpers match the Python reference", t => {
  const cases: ParityCase[] = [
    ...[PARTICIPATIONS, [], [...PARTICIPATIONS, unknownKind]].map((items, index) => ({
      name: `participations_to_dict #${index}`,
      python: { call: `${MODULE}:participations_to_dict`, args: [participations(items)] },
      typescript: () => participationsToDict(items),
    })),
    ...QUERIES.map(query => ({
      name: `filter_opportunities ${JSON.stringify(query)}`,
      python: { call: `${MODULE}:filter_opportunities`, args: [opportunities(OPPORTUNITIES), query] },
      typescript: () => filterOpportunities(OPPORTUNITIES, query),
    })),
    ...QUERIES.map(query => ({
      name: `opportunities_to_dict ${JSON.stringify(query)}`,
      python: {
        call: `${MODULE}:opportunities_to_dict`,
        args: [opportunities(OPPORTUNITIES.slice(0, 2))],
        kwargs: { listed: OPPORTUNITIES.length, query },
      },
      typescript: () => opportunitiesToDict(OPPORTUNITIES.slice(0, 2), { listed: OPPORTUNITIES.length, query }),
    })),
    ...[...REGISTRATIONS, null].map((registration: ExtensionRegistration | null, index) => ({
      name: `selection_to_dict #${index}`,
      python: {
        call: `${MODULE}:selection_to_dict`,
        args: [model("ExtensionSelectionForm", FORM), registration && model("ExtensionRegistration", registration)],
      },
      typescript: () => selectionToDict(FORM, registration),
    })),
  ];
  assertParity(t, cases);
});
