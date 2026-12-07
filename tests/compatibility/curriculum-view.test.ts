import { test } from "node:test";

import type { CurriculumComponent, CurriculumStatus } from "../../packages/core/src/domain/models.js";
import {
  COMPONENT_VIEWS,
  type ComponentView,
  curriculumToDict,
  filterCurriculumComponents,
} from "../../packages/core/src/features/curriculum.js";
import { parseCurriculum } from "../../packages/sigaa-client/src/parsers/curriculum.js";
import type { ProbeArg } from "../support/python-probe.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.curriculum";
const CURRICULUM = parseCurriculum(readFixture("curriculum.json"));
const WITH_CRA: CurriculumStatus = { ...CURRICULUM, cra: "8.42", cra_source: "academic_transcript" };

function componentModel(component: CurriculumComponent): ProbeArg {
  return { $model: "CurriculumComponent", fields: { ...component } };
}

function statusModel(curriculum: CurriculumStatus): ProbeArg {
  return {
    $model: "CurriculumStatus",
    fields: {
      ...curriculum,
      progress: curriculum.progress.map(item => ({ $model: "WorkloadProgress", fields: { ...item } })),
      components: curriculum.components.map(componentModel),
    },
  };
}

interface Query {
  status?: string;
  required_only?: boolean;
  period?: number | null;
  include_requirements?: boolean;
}

// From tests/test_curriculum_view.py, plus every view and the period filter.
const QUERIES: Query[] = [
  {}, ...COMPONENT_VIEWS.map(status => ({ status })),
  { status: "pending", required_only: true, period: 2 }, { status: "all", period: 1 },
  { status: "all", required_only: true }, { status: "pending", include_requirements: true },
  { status: "bogus" }, { status: "o'clock" },
];

function options(query: Query) {
  return {
    status: query.status as ComponentView | undefined,
    requiredOnly: query.required_only,
    period: query.period,
    includeRequirements: query.include_requirements,
  };
}

test("curriculum presentation matches the Python reference", t => {
  const cases: ParityCase[] = QUERIES.flatMap(query => {
    const { include_requirements: _, ...filterQuery } = query;
    return [
      {
        name: `filter_curriculum_components ${JSON.stringify(query)}`,
        python: {
          call: `${MODULE}:filter_curriculum_components`,
          args: [CURRICULUM.components.map(componentModel)],
          kwargs: filterQuery as Record<string, ProbeArg>,
        },
        typescript: () => filterCurriculumComponents(CURRICULUM.components, options(filterQuery)),
      },
      ...[CURRICULUM, WITH_CRA].map(curriculum => ({
        name: `curriculum_to_dict ${curriculum.cra_source} ${JSON.stringify(query)}`,
        python: { call: `${MODULE}:curriculum_to_dict`, args: [statusModel(curriculum)], kwargs: query as Record<string, ProbeArg> },
        typescript: () => curriculumToDict(curriculum, options(query)),
      })),
    ];
  });
  cases.push({
    name: "COMPONENT_VIEWS",
    // `tuple * 1` returns the constant itself through the call-only probe.
    python: { call: `${MODULE}:COMPONENT_VIEWS.__mul__`, args: [1] },
    typescript: () => COMPONENT_VIEWS,
  });
  assertParity(t, cases);
});
