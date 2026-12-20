/**
 * Parse a turma's Plano de Curso page (Cronograma de Aulas + Avaliações).
 * Mirrors sigaa/parsers/plano.py.
 */
import type { CoursePlan, PlanEntry, PlanEvaluation } from "../../../core/src/domain/models.js";
import { type Element, pySplit } from "../html/soup.js";
import { casefold, fold, type Soup } from "./common.js";
import { type PageParser, pageParser, parseWithVariants } from "./variants.js";

const FEATURE = "plan";
const SCHEDULE_CAPTION = "cronograma de aulas";
const EVALUATIONS_CAPTION = "avalia";
// Column labels the positional reader relies on, in order.
const SCHEDULE_COLUMNS = ["inicio", "fim", "descricao"];
const EVALUATION_COLUMNS = ["data", "descricao"];
// SIGAA's own declaration that the teacher registered no plan (observed on UFG's
// 4.2.651, 2026-09-26): the class page comes back with this warning instead of
// the plan tables. Only this exact message is trusted as "no plan".
const NO_PLAN = "esta turma ainda nao possui um plano cadastrado.";

function recognizedPlan(soup: Soup): boolean {
  return tableByCaption(soup, SCHEDULE_CAPTION) !== null || tableByCaption(soup, EVALUATIONS_CAPTION) !== null;
}

/**
 * Only the two tables the parser reads are checked. Rows it skips (short
 * rows, rows without a first cell) stay skipped; a table that labels its
 * columns must label the ones read by position.
 */
function validPlan(_result: CoursePlan | null, soup: Soup): boolean {
  for (const [caption, columns] of [[SCHEDULE_CAPTION, SCHEDULE_COLUMNS], [EVALUATIONS_CAPTION, EVALUATION_COLUMNS]] as const) {
    const table = tableByCaption(soup, caption);
    const headers = table ? table.select("th").map(th => fold(th.getText(" ", true))) : [];
    if (headers.length > 0 && !columns.every((label, index) => headers[index] === label)) return false;
  }
  return true;
}

/** Extract schedule and evaluation dates. Returns null if no plan tables. */
const parsePlanTables = pageParser(
  FEATURE,
  { matches: recognizedPlan, validate: validPlan, name: "course-plan-tables" },
  (soup: Soup, idTurma: string): CoursePlan | null => {
    const cronograma = tableByCaption(soup, SCHEDULE_CAPTION);
    const avaliacoes = tableByCaption(soup, EVALUATIONS_CAPTION);
    if (cronograma === null && avaliacoes === null) return null;

    const schedule: PlanEntry[] = rows(cronograma, SCHEDULE_COLUMNS.length)
      .map(cells => ({ start: cells[0], end: cells[1], description: cells[2] }));
    const evaluations: PlanEvaluation[] = rows(avaliacoes, EVALUATION_COLUMNS.length)
      .map(cells => ({ date: cells[0], description: cells[1] }));
    return { id_turma: idTurma, schedule, evaluations };
  },
);

function tableByCaption(soup: Soup, captionPrefix: string): Element | null {
  for (const table of soup.select("table")) {
    const caption = table.find("caption");
    if (caption && casefold(caption.getText("", true)).startsWith(captionPrefix)) return table;
  }
  return null;
}

function rows(table: Element | null, width: number): string[][] {
  if (table === null) return [];
  const out: string[][] = [];
  for (const row of table.select("tbody tr")) {
    const cells = row.findAll("td").map(td => pySplit(td.getText(" ", true)).join(" "));
    if (cells.length >= width && cells[0]) out.push(cells.slice(0, width));
  }
  return out;
}

function declaresNoPlan(soup: Soup): boolean {
  const warnings = soup.select("#painel-erros ul.warning > li").map(item => fold(item.getText(" ", true)));
  return warnings.length === 1 && warnings[0] === NO_PLAN && !recognizedPlan(soup);
}

const parseNoPlan = pageParser(
  FEATURE,
  { matches: declaresNoPlan, empty: declaresNoPlan, name: "course-plan-not-registered" },
  (_soup: Soup, _idTurma: string): CoursePlan | null => null,
);

const PLAN_VARIANTS = [...parsePlanTables.variants, ...parseNoPlan.variants];

export const parseCoursePlan: PageParser<[string], CoursePlan | null> = Object.assign(
  (html: string | Soup, idTurma: string) => parseWithVariants(FEATURE, html, PLAN_VARIANTS, idTurma),
  { variants: PLAN_VARIANTS, feature: FEATURE },
);
