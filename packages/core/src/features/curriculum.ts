/**
 * Shared curriculum filtering and JSON-safe presentation.
 * Mirrors sigaa/curriculum.py.
 */
import type { CurriculumComponent, CurriculumStatus } from "../domain/models.js";
import { pyRepr, ValueError } from "../domain/python.js";

export const COMPONENT_VIEWS = ["current", "enrolled", "pending", "completed", "all"] as const;
export type ComponentView = (typeof COMPONENT_VIEWS)[number];

const SCHEMA_VERSION = 1;
const COUNTED_STATES = ["completed", "enrolled", "pending", "unknown"] as const;

export interface CurriculumFilter {
  status?: ComponentView;
  requiredOnly?: boolean;
  period?: number | null;
}

export interface CurriculumQuery extends CurriculumFilter {
  includeRequirements?: boolean;
}

function isVisible(component: CurriculumComponent, status: ComponentView): boolean {
  if (status === "current") {
    return component.status === "enrolled" || (component.status === "pending" && component.required);
  }
  return status === "all" || component.status === status;
}

/** Filter components without changing summary counts or progress. */
export function filterCurriculumComponents(
  components: CurriculumComponent[],
  { status = "current", requiredOnly = false, period = null }: CurriculumFilter = {},
): CurriculumComponent[] {
  if (!(COMPONENT_VIEWS as readonly string[]).includes(status)) {
    const choices = COMPONENT_VIEWS.join(", ");
    throw new ValueError(`unknown component status ${pyRepr(status)}; choose one of: ${choices}`);
  }
  return components.filter(component =>
    isVisible(component, status)
    && (!requiredOnly || component.required)
    && (period === null || component.period === period));
}

function countWhere(components: CurriculumComponent[], predicate: (component: CurriculumComponent) => boolean): number {
  return components.filter(predicate).length;
}

/** Return the stable JSON contract shared by CLI and MCP. */
export function curriculumToDict(
  curriculum: CurriculumStatus,
  { status = "current", requiredOnly = false, period = null, includeRequirements = false }: CurriculumQuery = {},
): Record<string, unknown> {
  const selected = filterCurriculumComponents(curriculum.components, { status, requiredOnly, period });
  const all = curriculum.components;
  const counts: Record<string, number> = {};
  for (const state of COUNTED_STATES) counts[state] = countWhere(all, component => component.status === state);
  counts.pending_required = countWhere(all, component => component.status === "pending" && component.required);
  counts.pending_optional = countWhere(all, component => component.status === "pending" && !component.required);

  return {
    schema_version: SCHEMA_VERSION,
    curriculum: curriculum.curriculum,
    maximum_completion_term: curriculum.maximum_completion_term,
    semester_workload_hours: {
      minimum: curriculum.min_semester_workload_hours,
      maximum: curriculum.max_semester_workload_hours,
    },
    cra: {
      value: curriculum.cra !== null ? Number(curriculum.cra) : null,
      source: curriculum.cra_source,
    },
    progress: curriculum.progress.map(item => ({
      description: item.description,
      completed_hours: item.completed_hours,
      total_hours: item.total_hours,
      remaining_hours: Math.max(item.total_hours - item.completed_hours, 0),
      completed_percent: item.completed_percent,
    })),
    counts,
    query: {
      status,
      required_only: requiredOnly,
      period,
      include_requirements: includeRequirements,
    },
    returned_count: selected.length,
    components: selected.map(component => componentToDict(component, includeRequirements)),
  };
}

function componentToDict(component: CurriculumComponent, includeRequirements: boolean): Record<string, unknown> {
  const data: Record<string, unknown> = {
    code: component.code,
    name: component.name,
    status: component.status,
    status_raw: component.status_raw,
    required: component.required,
    period: component.period,
    period_raw: component.period_raw,
    workload_hours: component.workload_hours,
    integration_type: component.integration_type,
    prerequisite_met: component.prerequisite_met,
  };
  if (includeRequirements) {
    data.prerequisite = component.prerequisite;
    data.corequisite = component.corequisite;
  }
  return data;
}
