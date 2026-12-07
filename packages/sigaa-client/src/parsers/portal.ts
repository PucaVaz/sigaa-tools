/**
 * Parse the rendered discente portal: the student header and the turma table.
 * Mirrors sigaa/parsers/portal.py.
 */
import { pyRepr, ValueError } from "../../../core/src/domain/python.js";
import type { Deadline, Student, Turma } from "../../../core/src/domain/models.js";
import { type Element, parseHtml, PY_WHITESPACE, pyStrip } from "../html/soup.js";
import { htmlUnescape } from "../html/unescape.js";
import { fold, jsfParams, normalized, type Soup } from "./common.js";
import { type PageParser, pageParser, parseWithVariants, type Variant } from "./variants.js";

// Python's `\s`, `\w` and `\b` are Unicode-aware.
const S = `[${PY_WHITESPACE}]`;
const W = "[\\p{L}\\p{N}_]";
const BOUNDARY_BEFORE = `(?<!${W})`;
const BOUNDARY_AFTER = `(?!${W})`;

const PORTAL_FORM_RE = /j_id_jsp_\p{Nd}+_1$/u;
const TURMA_PARAM_RE = /\{'([^']+)':'[^']+','idTurma':'(\p{Nd}+)'\}/u;
const EVENT_PARAM_RE = /'id':'(\p{Nd}+)','idTurma':'(\p{Nd}+)'/u;
const MENU_KIND_RE = new RegExp(`^dropdown-menu-(${W}+)$`, "u");
// Event kinds that are real deadlines (news lives in its own channel).
const DEADLINE_KINDS = new Set(["avaliacao", "atividade", "tarefa", "enquete"]);
const MATRICULA_RE = new RegExp(`${BOUNDARY_BEFORE}(\\p{Nd}{11})${BOUNDARY_AFTER}`, "u");
const SEMESTER_RE = new RegExp(`Semestre atual:${S}*([\\p{Nd}.]+)`, "u");
const COURSE_RE = new RegExp(`\\n${S}*([A-ZÀ-Ú][^\\n]*-${S}*GRADUA[ÇC][ÃA]O)`, "u");
const NAME_RE = new RegExp(`Ol[áa],${S}*\\n?${S}*([A-ZÀ-Ú][A-ZÀ-Ú .]+?)${S}*\\n`, "u");
const EMAIL_RE = new RegExp(`[\\p{L}\\p{N}_.+-]+@[\\p{L}\\p{N}_.-]+\\.${W}+`, "u");
const UFG_ID_RE = /^\p{Nd}+$/u;
// One JSCook leaf: [icon, 'label', 'action', 'form id', null]. Branches carry a
// null action and are never matched.
const JSCOOK_ITEM_RE = new RegExp(`'([^']*)',${S}*'([^']+)',${S}*'([^']+)',${S}*null${S}*\\]`, "gu");
const VIEWSTATE = "javax.faces.ViewState";
const JSCOOK_ACTION = "jscook_action";

function text(soup: Soup): string {
  return soup.getText("\n", true);
}

function portalForm(soup: Soup): Element | null {
  return soup.find("form", { attrs: { id: PORTAL_FORM_RE } });
}

/** The id of the main discente portal form (target of menu postbacks). */
export function portalFormId(html: string): string {
  const form = portalForm(parseHtml(html));
  if (!form) throw new ValueError("portal form not found");
  return form.attr("id");
}

function firstKey(params: Record<string, string>): string | null {
  return Object.keys(params)[0] ?? null;
}

function selfNamedKey(params: Record<string, string>): string | null {
  return Object.entries(params).find(([key, value]) => key === value)?.[0] ?? null;
}

/**
 * The JSF postback field for a sidebar menu item, matched by decoded text.
 *
 * Matches on the anchor's rendered text (handles HTML entities like `&iacute;`).
 */
export function findMenuField(html: string, linkText: string): string | null {
  const anchor = findMenuAnchor(parseHtml(html), linkText);
  if (anchor) {
    const params = jsfParams(anchor.attr("onclick"));
    return selfNamedKey(params) ?? firstKey(params);
  }
  return null;
}

function hiddenFields(form: Element): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const node of form.select("input[type=hidden][name]")) fields[node.attr("name")] = node.attr("value");
  return fields;
}

/**
 * Build the current JSF form payload for a visible portal menu item.
 *
 * Component ids and ViewState change between renders. Mirror the browser by
 * copying the selected form's hidden inputs (including `subsistema`) and all
 * parameters from the anchor's `jsfcljs` call instead of hardcoding ids.
 */
export function buildMenuPostback(
  html: string, linkText: string, viewstate: string | null = null,
): Record<string, string> | null {
  const anchor = findMenuAnchor(parseHtml(html), linkText);
  if (anchor === null) return null;
  const form = anchor.findParent("form");
  if (form === null) throw new ValueError(`portal menu item has no form: ${pyRepr(linkText)}`);

  const formName = form.get("name") || form.get("id");
  if (!formName) throw new ValueError("portal form has no name or id");

  const fields = hiddenFields(form);
  fields[formName] = formName;
  Object.assign(fields, jsfParams(anchor.attr("onclick")));
  if (viewstate !== null) fields[VIEWSTATE] = viewstate;
  if (!fields[VIEWSTATE]) throw new ValueError("portal form has no javax.faces.ViewState");
  return fields;
}

function findMenuAnchor(soup: Soup, linkText: string): Element | null {
  const target = normalized(linkText);
  for (const anchor of soup.select("a[onclick*='jsfcljs']")) {
    if (normalized(anchor.getText(" ", true)) === target) return anchor;
  }
  return null;
}

function first(pattern: RegExp, value: string): string | null {
  return pattern.exec(value)?.[1] ?? null;
}

function cell(cells: Element[], index: number): string | null {
  if (index < cells.length) return cells[index].getText(" ", true) || null;
  return null;
}

function directCells(row: Element): Element[] {
  return row.findAll("td", { recursive: false });
}

function showsStudent(soup: Soup): boolean {
  const value = text(soup);
  return NAME_RE.test(value) && MATRICULA_RE.test(value);
}

const betaStudent = pageParser<[], Student>("student", {
  matches: showsStudent,
  validate: result => Boolean(result.name && result.matricula),
  name: "beta-student",
}, (soup): Student => {
  const value = text(soup);
  const course = first(COURSE_RE, value);
  return {
    matricula: first(MATRICULA_RE, value) ?? "",
    name: first(NAME_RE, value) ?? "",
    course: course ? pyStrip(course) : null,
    email: EMAIL_RE.exec(value)?.[0] ?? null,
    semester: first(SEMESTER_RE, value),
  };
});

function turmaAnchors(soup: Soup): Element[] {
  return soup.select("a[onclick*='idTurma']")
    .filter(anchor => anchor.findParent("tr") !== null && anchor.findParent("ul") === null);
}

const betaTurmas = pageParser<[], Turma[]>("turmas", {
  matches: soup => portalForm(soup) !== null,
  empty: soup => fold(text(soup)).includes("nao ha turmas"),
  validate: (result, soup) =>
    result.every(turma => turma.name && turma.field && turma.form_id) && result.length === turmaAnchors(soup).length,
  name: "beta-turmas",
}, (soup): Turma[] => {
  const form = portalForm(soup);
  const formId = form ? form.attr("id") : null;
  const semester = first(SEMESTER_RE, text(soup));

  const turmas: Turma[] = [];
  for (const anchor of soup.select("a[onclick*='idTurma']")) {
    const match = TURMA_PARAM_RE.exec(anchor.attr("onclick"));
    if (!match) continue;
    const row = anchor.findParent("tr");
    const cells = row ? directCells(row) : [];
    turmas.push({
      id_turma: match[2],
      name: anchor.getText("", true),
      code: cell(cells, 0),
      room: cell(cells, 2),
      schedule_raw: cell(cells, 3),
      semester,
      field: match[1],
      form_id: formId,
    });
  }
  return turmas;
});

function menuKind(classes: string[]): string | null {
  for (const cls of classes) {
    const match = MENU_KIND_RE.exec(cls);
    if (match && match[1] !== "right") return match[1];
  }
  return null;
}

function deadlineMenus(soup: Soup): Element[] {
  return soup.select('ul[class*="dropdown-menu-"]').filter(menu => DEADLINE_KINDS.has(menuKind(menu.classes) ?? ""));
}

/**
 * Event links in the deadline dropdowns. Other links there (for example
 * "ver todas") have never been deadlines and are not counted.
 */
function eventAnchors(soup: Soup): Element[] {
  return deadlineMenus(soup).flatMap(menu =>
    menu.select("li > a[onclick]").filter(anchor => EVENT_PARAM_RE.test(anchor.attr("onclick"))));
}

/** Deadline dropdowns, or the portal form of a student with no class cards. */
function showsDeadlines(soup: Soup): boolean {
  return soup.select('ul[class*="dropdown-menu-"]').length > 0 || portalForm(soup) !== null;
}

function eventDate(info: Element | null): [string, string | null] {
  if (info === null) return ["", null];
  const tempo = info.selectOne(".tempo-decorrido");
  const detail = tempo ? tempo.getText(" ", true) : null;
  if (tempo) tempo.extract();
  return [info.getText(" ", true), detail];
}

/** Extract assessment/task deadlines from the portal turma event dropdowns. */
const betaDeadlines = pageParser<[], Deadline[]>("deadlines", {
  matches: showsDeadlines,
  empty: soup => eventAnchors(soup).length === 0,
  // Read at portal level: a false rejection fails the whole sync, so an event
  // without a date is kept, as it always was.
  validate: (result, soup) => result.length === eventAnchors(soup).length && result.every(deadline => deadline.title),
  name: "beta-deadlines",
}, (soup): Deadline[] => {
  const deadlines: Deadline[] = [];
  for (const menu of soup.select('ul[class*="dropdown-menu-"]')) {
    const kind = menuKind(menu.classes);
    if (kind === null || !DEADLINE_KINDS.has(kind)) continue;
    for (const anchor of menu.select("li > a[onclick]")) {
      const match = EVENT_PARAM_RE.exec(anchor.attr("onclick"));
      if (!match) continue;
      const title = anchor.selectOne(".titulo");
      const [date, detail] = eventDate(anchor.selectOne(".info"));
      deadlines.push({
        id: match[1],
        id_turma: match[2],
        kind,
        title: title ? title.getText(" ", true) : "",
        date,
        detail,
        body: null,
      });
    }
  }
  return deadlines;
});

// UFG classic discente portal (SIGAA 4.2.651, live capture 2026-09-26). Every
// selector below is anchored to that page; anything else fails as unrecognized.

function foldedText(element: Element): string {
  return fold(element.getText(" ", true));
}

/**
 * The "Dados Institucionais" table. SIGAA renders two id="agenda-docente"
 * elements; only the one directly under #perfil-docente holds it.
 */
function ufgProfileTable(soup: Soup): Element | null {
  for (const panel of soup.select("div#perfil-docente > div#agenda-docente")) {
    const heading = panel.find("h4", { recursive: false });
    const tables = panel.findAll("table", { recursive: false });
    if (heading && foldedText(heading) === "dados institucionais" && tables.length === 1) return tables[0];
  }
  return null;
}

/** Value cell of a two-cell `<td>Label:</td><td>value</td>` profile row. */
function ufgLabel(soup: Soup, label: string): string | null {
  const table = ufgProfileTable(soup);
  for (const row of table ? table.select("tr") : []) {
    const cells = directCells(row);
    if (cells.length === 2 && foldedText(cells[0]) === label) return cells[1].getText(" ", true) || null;
  }
  return null;
}

function ufgSemester(soup: Soup): string | null {
  const node = soup.selectOne("#info-usuario .periodo-atual strong");
  return node ? node.getText(" ", true) : null;
}

const ufgStudent = pageParser<[], Student>("student", {
  matches: soup => Boolean(soup.selectOne("#info-usuario .usuario span") && ufgLabel(soup, "matricula:")),
  validate: result => Boolean(result.name && result.matricula),
  name: "ufg-student",
}, (soup): Student => ({
  matricula: ufgLabel(soup, "matricula:") ?? "",
  name: soup.selectOne("#info-usuario .usuario span")!.getText(" ", true),
  course: ufgLabel(soup, "curso:"),
  email: ufgLabel(soup, "e-mail:"),
  semester: ufgSemester(soup),
}));

const UFG_TURMA_HEADERS = ["componente curricular", "local", "horario"];

/** The one class table in #turmas-portal (not the updates rotator above it). */
function ufgTurmaTable(soup: Soup): Element | null {
  const panel = soup.selectOne("div#turmas-portal.simple-panel");
  const tables = (panel ? panel.findAll("table", { recursive: false }) : []).filter(table => {
    const labels = table.select("thead > tr > th").map(foldedText).slice(0, UFG_TURMA_HEADERS.length);
    return labels.length === UFG_TURMA_HEADERS.length && labels.every((label, index) => label === UFG_TURMA_HEADERS[index]);
  });
  return tables.length === 1 ? tables[0] : null;
}

const UFG_TURMA_CELLS = 6;

/** A class row, or null when the row has any other shape. */
function ufgTurma(row: Element, semester: string | null): Turma | null {
  const cells = directCells(row);
  if (cells.length !== UFG_TURMA_CELLS || !cells[0].classes.includes("descricao")) return null;
  const form = cells[0].find("form", { recursive: false });
  const idInput = form ? form.selectOne("input[name=idTurma]") : null;
  const anchors = form ? form.select("a[onclick]") : [];
  if (!(form && form.attr("id").startsWith("form_acessarTurmaVirtual")
    && idInput && UFG_ID_RE.test(idInput.attr("value")) && anchors.length === 1)) {
    return null;
  }
  const params = jsfParams(anchors[0].attr("onclick"));
  const field = selfNamedKey(params);
  if (Object.keys(params).length !== 1 || !field || !field.startsWith(`${form.attr("id")}:`)) return null;
  return {
    id_turma: idInput.attr("value"),
    name: anchors[0].getText(" ", true),
    code: null,
    room: cell(cells, 1),
    schedule_raw: cell(cells, 2),
    semester,
    field,
    form_id: form.attr("id"),
  };
}

function ufgHiddenRow(row: Element): boolean {
  const cells = directCells(row);
  return cells.length === 1 && cells[0].has("colspan")
    && cells[0].attr("id").startsWith("linha_")
    && !cells[0].getText("", true) && cells[0].find(true) === null;
}

const ufgTurmas = pageParser<[], Turma[]>("turmas", {
  matches: soup => ufgTurmaTable(soup) !== null,
  validate: result => result.length > 0 && result.every(turma => turma.name),
  name: "ufg-turmas",
}, (soup): Turma[] => {
  const semester = ufgSemester(soup);
  const turmas: Turma[] = [];
  for (const row of ufgTurmaTable(soup)!.select("tbody > tr")) {
    if (ufgHiddenRow(row)) continue;
    const turma = ufgTurma(row, semester);
    if (turma === null) return []; // one unreadable row makes the whole page unrecognized
    turmas.push(turma);
  }
  return turmas;
});

const UFG_ACTIVITY_HEADERS = ["", "data", "atividade"];

function ufgActivityTable(soup: Soup): Element | null {
  const form = soup.selectOne("form#formAtividades");
  const panel = form ? form.selectOne("div#avaliacao-portal.simple-panel") : null;
  const heading = panel ? panel.find("h4", { recursive: false }) : null;
  const tables = panel ? panel.findAll("table", { recursive: false }) : [];
  if (!(heading && foldedText(heading) === "minhas atividades" && tables.length === 1)) return null;
  const labels = tables[0].select("thead > tr > th").map(foldedText);
  const matchesHeaders = labels.length === UFG_ACTIVITY_HEADERS.length
    && labels.every((label, index) => label === UFG_ACTIVITY_HEADERS[index]);
  return matchesHeaders ? tables[0] : null;
}

const UFG_ACTIVITY_CELLS = 3;

function ufgDeadline(row: Element): Deadline | null {
  const cells = directCells(row);
  if (cells.length !== UFG_ACTIVITY_CELLS) return null;
  const anchors = cells[2].select("a[onclick]");
  const labels = cells[2].findAll("strong");
  if (anchors.length !== 1 || labels.length !== 1) return null;
  const params = jsfParams(anchors[0].attr("onclick"));
  const kind = pyStrip(foldedText(labels[0]).replace(/:+$/, ""));
  const eventId = params.id ?? "";
  const idTurma = params.idTurma ?? "";
  const title = anchors[0].getText(" ", true);
  const date = cells[1].getText(" ", true);
  if (!(DEADLINE_KINDS.has(kind) && UFG_ID_RE.test(eventId) && UFG_ID_RE.test(idTurma) && title && date)) return null;
  return { id: eventId, id_turma: idTurma, kind, title, date, detail: null, body: null };
}

const ufgDeadlines = pageParser<[], Deadline[]>("deadlines", {
  matches: soup => ufgActivityTable(soup) !== null,
  validate: result => result.length > 0,
  name: "ufg-deadlines",
}, (soup): Deadline[] => {
  const deadlines: Deadline[] = [];
  for (const row of ufgActivityTable(soup)!.select("tbody > tr")) {
    const deadline = ufgDeadline(row);
    if (deadline === null) return []; // one unreadable row makes the whole page unrecognized
    deadlines.push(deadline);
  }
  return deadlines;
});

/** One public page parser that tries each layout's variants in order. */
function withVariants<Result>(
  feature: string, ...parsers: PageParser<[], Result>[]
): PageParser<[], Result> {
  const variants: readonly Variant<[], Result>[] = parsers.flatMap(parser => parser.variants);
  const parse = (html: string | Soup) => parseWithVariants(feature, html, variants);
  return Object.assign(parse, { variants, feature });
}

export const parseStudent = withVariants("student", betaStudent, ufgStudent);
export const parseTurmas = withVariants("turmas", betaTurmas, ufgTurmas);
export const parseDeadlines = withVariants("deadlines", betaDeadlines, ufgDeadlines);

/**
 * Fields a browser posts when clicking one Turma Virtual `formMenu` item.
 *
 * Every hidden input of the form (SIGAA renders one more than the item's own
 * field) plus the clicked item's field. Null unless exactly one item in the
 * form carries that label with a single self-named jsfcljs field.
 */
export function classMenuPostback(html: string, label: string): Record<string, string> | null {
  const form = parseHtml(html).selectOne("form#formMenu");
  if (form === null) return null;
  const target = normalized(label);
  const anchors = form.select("a[onclick*='jsfcljs']")
    .filter(anchor => normalized(anchor.getText(" ", true)) === target);
  if (anchors.length !== 1) return null;
  const params = jsfParams(anchors[0].attr("onclick"));
  const field = firstKey(params);
  if (field === null || Object.keys(params).length !== 1 || params[field] !== field) return null;
  const fields = hiddenFields(form);
  fields[field] = field;
  return fields;
}

/**
 * Fields a browser posts when clicking one item of a classic portal's JSCook
 * sidebar (UFG): every hidden input of the item's form, with `jscook_action`
 * set to the item's action. Null unless exactly one leaf in that form carries
 * the label.
 */
export function jscookMenuPostback(html: string, label: string): Record<string, string> | null {
  const soup = parseHtml(html);
  const target = normalized(label);
  const matches: [Element, string][] = [];
  for (const form of soup.select("form[id]")) {
    if (form.find("input", { attrs: { name: JSCOOK_ACTION } }) === null) continue;
    for (const script of form.findAll("script")) {
      for (const [, itemLabel, action, formId] of (script.string ?? "").matchAll(JSCOOK_ITEM_RE)) {
        if (formId === form.attr("id") && normalized(htmlUnescape(itemLabel)) === target) matches.push([form, action]);
      }
    }
  }
  if (matches.length !== 1) return null;
  const [form, action] = matches[0];
  const fields = hiddenFields(form);
  fields[JSCOOK_ACTION] = action;
  return fields;
}
