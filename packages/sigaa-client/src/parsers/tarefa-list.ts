/**
 * Parse a turma's Tarefas page (Turma Virtual > Atividades > Tarefas).
 * Mirrors sigaa/parsers/tarefa_list.py.
 *
 * Each tarefa is two rows of a `table.listing`: a title row carrying the
 * delivery period, then a row with the teacher's description. Rows of a closed
 * tarefa carry no SIGAA id, so callers identify them by turma and title.
 *
 * An empty result is only trusted when SIGAA says so ("Nenhum item foi
 * encontrado"). A page without the Tarefas fieldset, or a listing whose rows are
 * not recognized, raises `UnrecognizedPageError`.
 */
import type { ClassActivity } from "../../../core/src/domain/models.js";
import { type Element, pySplit } from "../html/soup.js";
import type { Soup } from "./common.js";
import { textAndLinks } from "./links.js";
import { pageParser } from "./variants.js";

export const TAREFA_KIND = "tarefa";

const TAREFAS_LEGEND_RE = /^\s*Tarefas\s*$/;
const EMPTY_LISTING_RE = /Nenhum item foi encontrado/i;
const TITLE_ROW_MIN_CELLS = 2;
const FIRST_CELL_CLASS = "first";

function tarefasFieldset(soup: Soup): Element | null {
  const legend = soup.find("legend", { string: TAREFAS_LEGEND_RE });
  return legend ? legend.findParent("fieldset") : null;
}

function declaresNoTarefas(soup: Soup): boolean {
  const fieldset = tarefasFieldset(soup);
  return fieldset !== null && EMPTY_LISTING_RE.test(fieldset.getText(" ", true));
}

export const parseTarefaList = pageParser(
  "task_list",
  {
    matches: soup => tarefasFieldset(soup) !== null,
    empty: declaresNoTarefas,
    // A title row without its delivery period is a layout this parser does not know.
    validate: result => result.every(tarefa => tarefa.period !== ""),
    name: "tarefas-listing",
  },
  (soup: Soup, idTurma: string): ClassActivity[] => {
    const tarefas: ClassActivity[] = [];
    for (const table of tarefasFieldset(soup)!.select("table.listing")) {
      const group = groupName(table);
      for (const row of table.select("tbody > tr")) {
        const cell = titleCell(row);
        if (cell !== null) tarefas.push(tarefa(cell, idTurma, group));
      }
    }
    return tarefas;
  },
);

/** A title row has several cells; the description row below it has one. */
function titleCell(row: Element): Element | null {
  if (row.findAll("td", { recursive: false }).length < TITLE_ROW_MIN_CELLS) return null;
  return row.find("td", { class: FIRST_CELL_CLASS, recursive: false });
}

function tarefa(cell: Element, idTurma: string, group: string | null): ClassActivity {
  const periodCell = cell.findNextSibling("td");
  const period = periodCell ? pySplit(periodCell.getText(" ", true)).join(" ") : "";
  const [description, links] = descriptionOf(cell.findParent("tr")!);
  return {
    id_turma: idTurma,
    kind: TAREFA_KIND,
    title: cell.getText(" ", true),
    period,
    description,
    links,
    group,
  };
}

/** The teacher's text sits in the row right after the title row. */
function descriptionOf(titleRow: Element): [string, string[]] {
  const row = titleRow.findNextSibling("tr");
  const cells = row ? row.findAll("td", { recursive: false }) : [];
  if (cells.length !== 1 || !cells[0].classes.includes(FIRST_CELL_CLASS)) return ["", []];
  return textAndLinks(cells[0]);
}

function groupName(table: Element): string | null {
  const fieldset = table.findParent("fieldset");
  const legend = fieldset ? fieldset.find("legend") : null;
  const name = legend ? legend.getText(" ", true) : "";
  return name && !TAREFAS_LEGEND_RE.test(name) ? name : null;
}
