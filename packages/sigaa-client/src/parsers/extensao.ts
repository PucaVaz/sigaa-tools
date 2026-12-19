/**
 * Parse the extension documents page ('Certificados e Declarações').
 * Mirrors sigaa/parsers/extensao.py.
 *
 * The page (`/sigaa/extensao/DocumentosAutenticados/lista.jsf`) lists the
 * student's participations in extension actions in up to three `listagem`
 * tables, one per kind: team member, audience and extension student. Inside a
 * table every action repeats the same block: a `td.subFormulario` heading
 * ("<ano> - <título>" or "<código> - <título>"), a row of `th` column labels,
 * then the participation cells followed by up to three action-icon cells
 * (Visualizar, Emitir Declaração, Emitir Certificado). An empty icon cell means
 * that document cannot be issued yet.
 *
 * SIGAA nests those rows inside an outer `td`, which is invalid HTML: lxml
 * hoists the cells out of their row, html.parser keeps them nested. The parser
 * therefore walks the leaf cells of each table in document order instead of
 * trusting the row structure.
 *
 * An empty result is only returned for a recognized page that lists no action
 * at all. A page that is not the documents page, an unknown table, or an action
 * block whose cells cannot be matched to its labels raises `ExtensaoParseError`
 * so a markup change never passes for "no participations".
 */
import { ParseError } from "../../../core/src/domain/errors.js";
import {
  KIND_AUDIENCE,
  KIND_EXTENSION_STUDENT,
  KIND_TEAM_MEMBER,
} from "../../../core/src/features/extensao.js";
import type { ExtensionParticipation } from "../../../core/src/domain/models.js";
import { type Element, parseHtml } from "../html/soup.js";
import { clean, fold, jsfParams, type Soup } from "./common.js";
import { pyRepr } from "../../../core/src/domain/python.js";

export { KIND_AUDIENCE, KIND_EXTENSION_STUDENT, KIND_TEAM_MEMBER };

const PAGE_FORM_ACTION = "DocumentosAutenticados";

// Folded caption fragment -> participation kind.
const CAPTION_KINDS: readonly [string, string][] = [
  ["membro de equipe", KIND_TEAM_MEMBER],
  ["publico alvo", KIND_AUDIENCE],
  ["como discente", KIND_EXTENSION_STUDENT],
];

type ParticipationField =
  | "category" | "role" | "start_date" | "end_date" | "registered_on" | "frequency" | "status";

// Folded column label -> model field. The first column of every table is the
// student's own name; it is required (so a shifted layout is caught) but mapped
// to null and never returned.
const COLUMN_FIELDS: Readonly<Record<string, ReadonlyMap<string, ParticipationField | null>>> = {
  [KIND_TEAM_MEMBER]: new Map([
    ["membro projeto", null],
    ["categoria", "category"],
    ["funcao", "role"],
    ["inicio", "start_date"],
    ["fim", "end_date"],
  ]),
  [KIND_AUDIENCE]: new Map([
    ["participante", null],
    ["categoria", "category"],
    ["participacao", "role"],
    ["data do cadastro", "registered_on"],
    ["frequencia", "frequency"],
  ]),
  [KIND_EXTENSION_STUDENT]: new Map([
    ["discente", null],
    ["vinculo", "role"],
    ["inicio", "start_date"],
    ["fim", "end_date"],
    ["situacao", "status"],
  ]),
};

const CODED_HEADING_RE = /^(?<code>[A-Z]{2,}\d+-(?<year>\d{4}))\s+-\s+(?<title>.+)$/u;
const YEAR_HEADING_RE = /^(?<year>\d{4})\s+-\s+(?<title>.+)$/u;
const RECORD_ID_PARAMS = ["idMembro", "idCadastroParticipante", "idDiscenteExtensao"];
const EMPTY_NOTICE_RE = /\b(nenhum|nenhuma|nao ha|nao possui)\b/;
const DECLARATION_MARKERS = ["declaracao", "comprovante.png"];
const CERTIFICATE_MARKERS = ["certificado", "certificate.png"];

export class ExtensaoParseError extends ParseError {}

interface ActionBlock {
  heading: string;
  labels: string[];
  cells: Element[];
}

/** All extension participations listed on the documents page. */
export function parseExtensionParticipations(html: string): ExtensionParticipation[] {
  const form = documentsForm(parseHtml(html));
  if (form === null) throw new ExtensaoParseError("extension documents page not recognized");

  const participations: ExtensionParticipation[] = [];
  for (const table of form.findAll("table", { class: "listagem" })) {
    const kind = tableKind(table);
    for (const block of actionBlocks(table)) participations.push(participation(kind, block));
  }
  return participations;
}

function documentsForm(soup: Soup): Element | null {
  return soup.findAll("form").find(form => form.attr("action").includes(PAGE_FORM_ACTION)) ?? null;
}

function tableKind(table: Element): string {
  const caption = table.find("caption");
  const captionText = caption ? fold(caption.getText(" ", true)) : "";
  for (const [fragment, kind] of CAPTION_KINDS) {
    if (captionText.includes(fragment)) return kind;
  }
  throw new ExtensaoParseError(`unknown extension participation table: ${pyRepr(captionText)}`);
}

function cellText(cell: Element): string {
  return clean(cell.getText(" ", true));
}

function actionBlocks(table: Element): ActionBlock[] {
  const blocks: ActionBlock[] = [];
  let current: ActionBlock | null = null;
  for (const cell of leafCells(table)) {
    const text = cellText(cell);
    if (cell.classes.includes("subFormulario")) {
      current = { heading: text, labels: [], cells: [] };
      blocks.push(current);
    } else if (current === null) {
      if (text && !EMPTY_NOTICE_RE.test(fold(text))) {
        throw new ExtensaoParseError("extension table has cells outside any action block");
      }
    } else if (cell.name === "th") {
      if (text) current.labels.push(text);
    } else {
      current.cells.push(cell);
    }
  }
  return blocks;
}

/** Table cells that contain no other cell, in document order. */
function leafCells(table: Element): Element[] {
  return table.findAll(["td", "th"]).filter(cell => cell.find(["td", "th", "tr"]) === null);
}

function participation(kind: string, block: ActionBlock): ExtensionParticipation {
  const columns = COLUMN_FIELDS[kind];
  const foldedLabels = block.labels.map(fold);
  const missing = [...columns.keys()].filter(label => !foldedLabels.includes(label));
  if (missing.length > 0) {
    throw new ExtensaoParseError(`extension ${kind} block is missing columns: ${missing.join(", ")}`);
  }
  const dataCells = block.cells.slice(0, foldedLabels.length);
  if (dataCells.length < foldedLabels.length) {
    throw new ExtensaoParseError(`extension ${kind} block has no participation row`);
  }
  const actionCells = block.cells.slice(foldedLabels.length);
  for (const cell of actionCells) {
    if (cellText(cell) && cell.find("a") === null) {
      throw new ExtensaoParseError(`extension ${kind} block has more than one row`);
    }
  }

  const values: Partial<Record<ParticipationField, string | null>> = {};
  foldedLabels.forEach((label, index) => {
    const fieldName = columns.get(label);
    if (fieldName) values[fieldName] = cellText(dataCells[index]) || null;
  });

  const [code, year, title] = splitHeading(block.heading);
  const anchors = actionCells.flatMap(cell => cell.findAll("a"));
  return {
    kind,
    title,
    action_code: code,
    year,
    category: values.category ?? null,
    role: values.role ?? null,
    start_date: values.start_date ?? null,
    end_date: values.end_date ?? null,
    registered_on: values.registered_on ?? null,
    frequency: values.frequency ?? null,
    status: values.status ?? null,
    declaration_available: anchors.some(anchor => isDocumentLink(anchor, DECLARATION_MARKERS)),
    certificate_available: anchors.some(anchor => isDocumentLink(anchor, CERTIFICATE_MARKERS)),
    sigaa_id: recordId(anchors),
  };
}

/** `PJ000-2099 - Título` -> (code, 2099, title); `2099 - Título` -> (null, 2099, title). */
function splitHeading(heading: string): [string | null, number | null, string] {
  const coded = CODED_HEADING_RE.exec(heading);
  if (coded) return [coded.groups!.code, Number(coded.groups!.year), coded.groups!.title];
  const dated = YEAR_HEADING_RE.exec(heading);
  if (dated) return [null, Number(dated.groups!.year), dated.groups!.title];
  return [null, null, heading];
}

/** Match by the icon's title/alt/src: SIGAA does not give every link an id. */
function isDocumentLink(anchor: Element, markers: readonly string[]): boolean {
  const parts = [anchor.attr("title")];
  for (const image of anchor.findAll("img")) parts.push(image.attr("alt"), image.attr("src"));
  const label = fold(parts.join(" "));
  return markers.some(marker => label.includes(marker));
}

function recordId(anchors: Element[]): string | null {
  for (const anchor of anchors) {
    const params = jsfParams(anchor.attr("onclick"));
    for (const name of RECORD_ID_PARAMS) {
      if (params[name]) return params[name];
    }
  }
  return null;
}
