/**
 * Parse the Turma Virtual 'Participantes' page.
 * Mirrors sigaa/parsers/participantes.py.
 *
 * The teaching staff is extracted in full. The page also lists every enrolled
 * student with a personal e-mail address; from that block only the names are
 * read, for live classmate lookups, and the e-mails are never parsed or returned.
 */
import type { Classmate, Professor } from "../../../core/src/domain/models.js";
import { Element, type Node } from "../html/soup.js";
import { fold, normalized, type Soup } from "./common.js";
import { pageParser } from "./variants.js";

// Python's \b after a letter: no word character may follow.
const PROFESSOR_LEGEND_RE = /^professor(es)?(?![\p{L}\p{N}_])/u;
const PROFESSOR_COUNT_RE = /^professores?\s*\((\d+)\)$/;
const STUDENT_LEGEND_RE = /^alunos?(?![\p{L}\p{N}_])/u;
const STUDENT_COUNT_RE = /^alunos?\s*\((\d+)\)$/;
const DEPARTMENT_LABEL = "departamento";
const EMAIL_LABEL = "e-mail";
const ROSTER_CLASS = "participantes";
const TRAILING_COLONS_RE = /:+$/;

function roleLegend(soup: Soup, legendRe: RegExp): Element | null {
  return soup.select("fieldset legend").find(legend => legendRe.test(normalized(legend.getText(" ", true)))) ?? null;
}

/** The count in the same 'Role (n)' legend the role's table is read from. */
function roleCount(soup: Soup, legendRe: RegExp, countRe: RegExp): number | null {
  const legend = roleLegend(soup, legendRe);
  const match = legend ? countRe.exec(fold(legend.getText())) : null;
  return match ? Number.parseInt(match[1], 10) : null;
}

function professorCount(soup: Soup): number | null {
  return roleCount(soup, PROFESSOR_LEGEND_RE, PROFESSOR_COUNT_RE);
}

function studentCount(soup: Soup): number | null {
  return roleCount(soup, STUDENT_LEGEND_RE, STUDENT_COUNT_RE);
}

/** Teaching staff listed under the 'Professores' fieldset of a turma. */
export const parseProfessors = pageParser(
  "professors",
  {
    matches: soup => professorCount(soup) !== null,
    empty: soup => professorCount(soup) === 0,
    validate: (result, soup) => result.length === professorCount(soup),
    name: "participants-role-count",
  },
  (soup: Soup, idTurma: string): Professor[] => {
    const table = roleTable(soup, PROFESSOR_LEGEND_RE);
    if (table === null) return [];

    const professors: Professor[] = [];
    for (const row of table.select("tr")) {
      const name = participantName(row);
      if (!name) continue;
      const fields = labelledFields(row);
      professors.push({
        id_turma: idTurma,
        name,
        department: fields.get(DEPARTMENT_LABEL) ?? null,
        email: fields.get(EMAIL_LABEL) ?? null,
      });
    }
    return professors;
  },
);

/**
 * Names of the students listed under the 'Alunos' fieldset of a turma.
 *
 * Unlike the teachers' table, the roster holds two students per row, so each
 * name is read from its own cell.
 */
export const parseClassmates = pageParser(
  "classmates",
  {
    matches: soup => studentCount(soup) !== null,
    empty: soup => studentCount(soup) === 0,
    validate: (result, soup) => result.length === studentCount(soup),
    name: "participants-role-count",
  },
  (soup: Soup, idTurma: string): Classmate[] => {
    const table = roleTable(soup, STUDENT_LEGEND_RE);
    if (table === null) return [];
    return table.select("td")
      .map(participantName)
      .filter(name => name !== "")
      .map(name => ({ id_turma: idTurma, name }));
  },
);

function participantName(element: Element): string {
  const nameElement = element.selectOne("strong");
  return nameElement ? nameElement.getText(" ", true) : "";
}

/**
 * The participantes table that follows a role's 'Role (n)' legend.
 *
 * SIGAA renders one table per role, each preceded by its own fieldset legend,
 * so the role is identified by the legend rather than by table position.
 */
function roleTable(soup: Soup, legendRe: RegExp): Element | null {
  const legend = roleLegend(soup, legendRe);
  if (legend === null) return null;
  const table = legend.findParent("fieldset")!.findNext(["table", "fieldset"]);
  return table !== null && table.name === "table" && table.classes.includes(ROSTER_CLASS) ? table : null;
}

/**
 * Map each `Label: <em>value</em>` pair in the participant cell.
 *
 * The label is a bare text node in front of the value's `em`, so the pair is
 * recovered by walking back from each `em` rather than by line splitting.
 */
function labelledFields(row: Element): Map<string, string> {
  const fields = new Map<string, string>();
  for (const valueElement of row.select("em")) {
    const label = precedingLabel(valueElement);
    const value = valueElement.getText(" ", true);
    if (label && value && !fields.has(label)) fields.set(label, value);
  }
  return fields;
}

function precedingLabel(valueElement: Element): string | null {
  for (const node of valueElement.previousSiblings()) {
    const text = normalized(nodeText(node));
    if (!text) continue;
    return text.endsWith(":") ? text.replace(TRAILING_COLONS_RE, "") : null;
  }
  return null;
}

/** BeautifulSoup's `get_text(" ", strip=True)` on any node; a comment has no text. */
function nodeText(node: Node): string {
  if (node instanceof Element) return node.getText(" ", true);
  return node.kind === "comment" ? "" : node.data;
}
