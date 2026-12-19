/**
 * Parse grade reports.
 * Mirrors sigaa/parsers/grades.py.
 *
 * The Relatório de Notas has one `tabelaRelatorio` per semester (16 columns:
 * Código, Disciplina, Unidade 1..10, Exame Final, Resultado, Faltas, Situação).
 * A turma's Ver Notas report is a single `tabelaRelatorio` whose header drives a
 * variable column set (Matrícula, Nome, Unid. 1..N, Exame Final, Resultado, Faltas,
 * Sit.) with one data row — the student's own grades. A unit may span several
 * columns, one per sub-assessment, named by a second header row.
 */
import { UnrecognizedPageError } from "../../../core/src/domain/errors.js";
import type { Assessment, Grade, TurmaGrade } from "../../../core/src/domain/models.js";
import { type Element, pyStrip } from "../html/soup.js";
import { fold, pageFingerprint, type Soup } from "./common.js";
import { type PageParser, pageParser, parseWithVariants, type Variant } from "./variants.js";

const UNIT_COUNT = 10; // Unidade 1..10
const UFPB_16COL_WIDTH = 16;
const EXAM_CELL = 12;
const RESULT_CELL = 13;
const ABSENCES_CELL = 14;
const STATUS_CELL = 15;
const FIRST_UNIT_CELL = 2;
const GRADES_FEATURE = "grades";
const TURMA_GRADES_FEATURE = "turma_grades";
const HEADER_CELLS = ["th", "td"];
const TURMA_REPORT_HEADERS = ["matricula", "nome", "faltas"];
const GRADE_REPORT_HEADERS = ["codigo", "disciplina", "resultado", "faltas", "situacao"];
const UNIT_PREFIX = "unid";
const UNIT_GRADE_LABEL = "nota";
const EMPTY_GRADE_MARKERS = ["", "--"];
const GRADES_NOT_POSTED_NOTICE = "ainda nao foram lancadas notas";
const GRADES_REPORT_HEADING = "relatorio de notas";
const UFPB_16COL_HEADERS = [
  "codigo", "disciplina", ...Array.from({ length: UNIT_COUNT }, (_, index) => `unidade. ${index + 1}`),
  "exame final", "resultado", "faltas", "situacao",
];
// Python's int() accepts surrounding whitespace, a sign and digit underscores.
const PY_INT_RE = /^[+-]?\d+(?:_\d+)*$/;

type Column = [group: string, sub: string];

function parseGrades16col(soup: Soup): Grade[] {
  const grades: Grade[] = [];
  for (const table of soup.findAll("table", { class: "tabelaRelatorio" })) {
    const semester = semesterOf(table);
    for (const row of table.findAll("tr")) {
      const cells = row.findAll("td").map(cell => cell.getText(" ", true));
      if (cells.length < UFPB_16COL_WIDTH) continue; // header (<th>) or malformed row
      grades.push(rowToGrade(semester, cells));
    }
  }
  return grades;
}

function rowToGrade(semester: string, cells: string[]): Grade {
  return {
    semester,
    code: cells[0],
    discipline: cells[1],
    units: cells.slice(FIRST_UNIT_CELL, FIRST_UNIT_CELL + UNIT_COUNT).filter(unit => unit), // drop empty unit columns
    exam: clean(cells[EXAM_CELL]),
    result: clean(cells[RESULT_CELL]),
    absences: clean(cells[ABSENCES_CELL]),
    status: clean(cells[STATUS_CELL]),
  };
}

function semesterOf(table: Element): string {
  const caption = table.find("caption");
  return caption ? caption.getText("", true) : "";
}

function gradeTables(soup: Soup): Element[] {
  return soup.select("table.tabelaRelatorio");
}

function gradeHeaders(table: Element): string[] {
  const row = table.find("tr");
  return row ? row.findAll(HEADER_CELLS).map(cell => fold(cell.getText(" ", true))) : [];
}

function includesAll(values: string[], required: readonly string[]): boolean {
  return required.every(value => values.includes(value));
}

/** The report table whose header names the student columns; reads stay inside it. */
function turmaGradeTable(soup: Soup): Element | null {
  return gradeTables(soup).find(table => includesAll(gradeHeaders(table), TURMA_REPORT_HEADERS)) ?? null;
}

/**
 * No data row at all: nothing posted yet (not yet seen live). A row that
 * does not fit the header is not empty and still fails.
 */
function turmaGradesEmpty(soup: Soup): boolean {
  return !turmaGradeTable(soup)!.findAll("tr").slice(1).some(row => row.find("td") !== null);
}

/** Extract the student's grade row from a turma's Ver Notas report. */
const parseTurmaGradeHeaders = pageParser(
  TURMA_GRADES_FEATURE,
  { matches: soup => turmaGradeTable(soup) !== null, empty: turmaGradesEmpty, name: "class-grade-headers" },
  (soup: Soup, idTurma: string): TurmaGrade | null => {
    const table = turmaGradeTable(soup);
    if (table === null) return null;
    const rows = table.findAll("tr");
    if (rows.length === 0) return null;

    const [columns, dataRows] = turmaGradeColumns(rows);
    if (columns === null) return null;
    const data = firstDataRow(dataRows, columns.length);
    if (data === null) return null;

    const units: string[] = [];
    const assessments: Assessment[] = [];
    const byLabel = new Map<string, string>();
    columns.slice(0, data.length).forEach(([group, sub], index) => {
      const value = data[index];
      if (!fold(group).startsWith(UNIT_PREFIX)) {
        byLabel.set(fold(group), value);
      } else if (!sub || fold(sub) === UNIT_GRADE_LABEL) {
        if (value) units.push(value);
      } else if (clean(value)) {
        assessments.push({ unit: group, label: sub, grade: value });
      }
    });
    const labelled = (label: string) => clean(byLabel.get(label) ?? "");
    return {
      id_turma: idTurma,
      units,
      exam: labelled("exame final"),
      result: labelled("resultado"),
      absences: labelled("faltas"),
      status: labelled("sit.") ?? labelled("situacao"),
      assessments,
    };
  },
);

/**
 * Label each data column as `[group, sub]` and return the rows after the header.
 *
 * A unit split into sub-assessments spans several columns of the first header
 * row, and a second header row (`#trAval`, seen live v26.9.3) names each of
 * them: T1, T2, ... and `Nota` for the unit grade. Without that row every
 * column is its own group. A second row that does not cover the spans is not
 * guessed at: the columns are null.
 */
function turmaGradeColumns(rows: Element[]): [Column[] | null, Element[]] {
  const groups = rows[0].findAll(HEADER_CELLS)
    .flatMap(cell => Array.from({ length: colspan(cell) }, () => cell.getText(" ", true)));
  const second = rows.length > 1 ? rows[1] : null;
  if (second === null || second.find("td") !== null || second.find("th") === null) {
    return [groups.map((group): Column => [group, ""]), rows.slice(1)];
  }
  const subs = second.findAll("th").map(cell => cell.getText(" ", true));
  if (subs.length !== groups.length) return [null, rows.slice(2)];
  return [groups.map((group, index): Column => [group, subs[index]]), rows.slice(2)];
}

function colspan(cell: Element): number {
  const raw = cell.get("colspan") || "1";
  const text = pyStrip(raw);
  if (!PY_INT_RE.test(text)) return 1;
  return Math.max(1, Number.parseInt(text.replaceAll("_", ""), 10));
}

/**
 * Until the teacher posts a grade, SIGAA answers Ver Notas with the class
 * Principal page and this notice in its error panel (seen live, v26.9.1).
 * Only a panel carrying nothing but this notice is trusted as "no grade".
 */
function declaresNoGradesPosted(soup: Soup): boolean {
  const panel = soup.selectOne("#painel-erros");
  const messages = panel ? panel.select("li").map(item => fold(item.getText(" ", true))) : [];
  return messages.length > 0 && messages.every(message => message.includes(GRADES_NOT_POSTED_NOTICE));
}

const TURMA_GRADE_VARIANTS: Variant<[string], TurmaGrade | null>[] = [
  ...parseTurmaGradeHeaders.variants,
  { name: "grades-not-posted", matches: declaresNoGradesPosted, parse: () => null },
];

export const parseTurmaGrades: PageParser<[string], TurmaGrade | null> = Object.assign(
  (html: string | Soup, idTurma: string) => parseWithVariants(TURMA_GRADES_FEATURE, html, TURMA_GRADE_VARIANTS, idTurma),
  { variants: TURMA_GRADE_VARIANTS, feature: TURMA_GRADES_FEATURE },
);

function firstDataRow(rows: Element[], width: number): string[] | null {
  for (const row of rows) {
    const cells = row.findAll("td");
    if (cells.length === width) return cells.map(cell => cell.getText(" ", true));
  }
  return null;
}

function clean(value: string): string | null {
  const stripped = pyStrip(value);
  return EMPTY_GRADE_MARKERS.includes(stripped) ? null : stripped;
}

/**
 * The Relatório de Notas page itself, recognized even with no semester table.
 *
 * Not yet seen live for a student with no grades: the heading is the marker
 * the report carries above its tables (see ACCEPTANCE.md).
 */
function isGradesReport(soup: Soup): boolean {
  return soup.select("h1, h2, h3, h4, legend, caption")
    .some(node => fold(node.getText(" ", true)).includes(GRADES_REPORT_HEADING));
}

function matchesGrades(soup: Soup): boolean {
  const tables = gradeTables(soup);
  if (tables.length === 0) return isGradesReport(soup);
  return tables.every(table => includesAll(gradeHeaders(table), GRADE_REPORT_HEADERS));
}

function unrecognizedGrades(soup: Soup): UnrecognizedPageError {
  return new UnrecognizedPageError(GRADES_FEATURE, pageFingerprint(soup));
}

function gradesByHeader(soup: Soup): Grade[] {
  const out: Grade[] = [];
  for (const table of gradeTables(soup)) {
    const headers = gradeHeaders(table);
    const semester = semesterOf(table);
    for (const row of table.select("tr").slice(1)) {
      const cells = row.findAll("td", { recursive: false });
      if (cells.length === 0) continue;
      if (cells.length !== headers.length) throw unrecognizedGrades(soup);
      const values = new Map<string, string>();
      headers.forEach((header, index) => values.set(header, cells[index].getText(" ", true)));
      const value = (header: string) => values.get(header) ?? "";
      if (!value("codigo") || !value("disciplina")) throw unrecognizedGrades(soup);
      out.push({
        semester,
        code: value("codigo"),
        discipline: value("disciplina"),
        units: [...values].filter(([header, unit]) => header.startsWith(UNIT_PREFIX) && unit).map(([, unit]) => unit),
        exam: clean(value("exame final")),
        result: clean(value("resultado")),
        absences: clean(value("faltas")),
        status: clean(value("situacao")),
      });
    }
  }
  return out;
}

/**
 * The positional reader, unchanged. Rows with fewer than 16 cells have always
 * been skipped (not yet seen live either way); a row it reads without a code
 * or a discipline is not a grade row.
 */
function grades16col(soup: Soup): Grade[] {
  const grades = parseGrades16col(soup);
  if (grades.some(grade => !grade.code || !grade.discipline)) throw unrecognizedGrades(soup);
  return grades;
}

function matches16col(soup: Soup): boolean {
  return matchesGrades(soup) && gradeTables(soup).every(table => {
    const headers = gradeHeaders(table);
    return headers.length === UFPB_16COL_HEADERS.length && headers.every((header, index) => header === UFPB_16COL_HEADERS[index]);
  });
}

const GRADE_VARIANTS: readonly Variant<[], Grade[]>[] = [
  { name: "ufpb-16col", matches: matches16col, parse: grades16col },
  { name: "grade-headers", matches: matchesGrades, parse: gradesByHeader },
];

export const parseGrades: PageParser<[], Grade[]> = Object.assign(
  (html: string | Soup) => parseWithVariants(GRADES_FEATURE, html, GRADE_VARIANTS),
  { variants: GRADE_VARIANTS, feature: GRADES_FEATURE },
);
