/**
 * Parse the extension selection flow ('Vagas de Bolsas Disponíveis').
 * Mirrors sigaa/parsers/selecao_extensao.py.
 *
 * Three pages, reached in order from the portal menu:
 *
 * 1. The search form (`form#busca`, `/sigaa/graduacao/agregador_bolsa/busca.jsf`).
 *    Choosing the EXTENSÃO scholarship type and pressing Buscar answers with
 * 2. the results (`form#listagemResultado`): one `table.listagem` row per
 *    opportunity, each with a 'Participar da Seleção de Bolsas de Extensão' link
 *    carrying `idOportunidade`. Following that link opens
 * 3. the confirmation form (`/sigaa/extensao/DiscenteExtensao/inscricao_discente.jsf`):
 *    the action's details, a required Qualificações text, an optional Currículo
 *    Lattes and the 'Registrar-se como Interessado' button.
 *
 * SIGAA reports the outcome of a search or a registration in Bootstrap alerts
 * (`div.alert-success|warning|danger`). A registration answers with the portal
 * page carrying an `alert-success`; only that counts as registered. An empty
 * opportunity list is only trusted when SIGAA says "Nenhuma oportunidade foi
 * encontrada"; every other unexpected page raises so a markup change never passes
 * for "nothing open" or for a successful registration.
 *
 * The success alert names the student's e-mail; every message is returned with
 * e-mail addresses masked.
 */
import { NavigationError, ParseError, UnrecognizedPageError } from "../../../core/src/domain/errors.js";
import type {
  ExtensionOpportunity,
  ExtensionRegistration,
  ExtensionSelectionForm,
} from "../../../core/src/domain/models.js";
import { type Element, parseHtml, pyStrip } from "../html/soup.js";
import { clean, fold, jsfParams, pageFingerprint, type Soup } from "./common.js";
import { pyRepr } from "../../../core/src/domain/python.js";
import { pageParser } from "./variants.js";

export const FEATURE = "extension_opportunities";
export const SELECTION_FEATURE = "extension_selection";

export const STATUS_REGISTERED = "registered";
export const STATUS_REJECTED = "rejected";
export const STATUS_UNCONFIRMED = "unconfirmed";

const SEARCH_FORM_ID = "busca";
const RESULTS_FORM_ID = "listagemResultado";
const SELECTION_FORM_ACTION = "inscricao_discente";
const EXTENSION_TYPE_LABEL = "extensao";
const SEARCH_BUTTON_LABEL = "buscar";
const REGISTER_BUTTON_LABEL = "registrar-se";
const APPLY_LINK_MARKER = "cadastrarInteresseParticipacaoExtensao";
const DETAILS_LINK_MARKER = "vetProjDetalhes";
const QUALIFICATIONS_SUFFIX = "qualificacoes_dados_aluno";
const LATTES_SUFFIX = "lattes_dados_aluno";
const RESULTS_CAPTION = "oportunidades encontradas";
const NO_OPPORTUNITIES_NOTICE = "nenhuma oportunidade foi encontrada";

type ResultField = "title" | "paid_slots" | "coordinator" | "unit";
type ActionField = "action_code" | "title" | "coordinator" | "kind" | "unit" | "funding";

// Folded column header -> model field.
const RESULT_COLUMNS: ReadonlyMap<string, ResultField> = new Map([
  ["descricao da bolsa", "title"],
  ["vagas remuneradas", "paid_slots"],
  ["responsavel", "coordinator"],
  ["unidade", "unit"],
]);

// Folded label on the confirmation page -> model field. A whitelist: the same
// page shows the student's e-mail and phone, which must never be returned.
const ACTION_FIELDS: ReadonlyMap<string, ActionField> = new Map([
  ["codigo", "action_code"],
  ["titulo da acao", "title"],
  ["coordenacao", "coordinator"],
  ["tipo da acao", "kind"],
  ["unidade proponente", "unit"],
  ["fonte de financiamento", "funding"],
]);

const SUCCESS_ALERTS = ["alert-success"];
const FAILURE_ALERTS = ["alert-danger", "alert-warning", "alert-error"];
const OTHER_ALERTS = ["alert-info"];
// Message lists of the older SIGAA layout, kept so a refusal is never missed.
const LEGACY_FAILURE_SELECTOR = "ul.erros li, ul.warning li, #painel-erros li";
const EMAIL_RE = /[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu;
const EMAIL_MASK = "[e-mail]";
const ASCII_DIGITS_RE = /^[0-9]+$/;
const TRAILING_COLONS_RE = /:+$/;

/** SIGAA refused to open the selection form and said why. */
export class SelectionRejectedError extends ParseError {
  readonly messages: string[];

  constructor(messages: string[]) {
    super(`SIGAA refused the selection: ${messages.join(" | ")}`);
    this.messages = messages;
  }
}

/** Python's `KeyError` for `tag["attr"]` on a tag without that attribute. */
class KeyError extends Error {
  constructor(key: string) {
    super(pyRepr(key));
    this.name = "KeyError";
  }
}

function required(element: Element, attribute: string): string {
  const value = element.get(attribute);
  if (value === undefined) throw new KeyError(attribute);
  return value;
}

export type Postback = [action: string, fields: Record<string, string>];

/**
 * Form action and payload that search the extension opportunities.
 *
 * Mirrors the browser: every default field of the search form is sent, the
 * scholarship type is set to EXTENSÃO and, when given, the year replaces the
 * one SIGAA pre-fills (the current year).
 */
export function buildSearchPostback(html: string, year: number | null = null): Postback {
  const soup = parseHtml(html);
  const form = soup.find("form", { attrs: { id: SEARCH_FORM_ID } });
  const typeSelect = form ? form.find("select", { attrs: { id: `${SEARCH_FORM_ID}:tipo` } }) : null;
  if (form === null || typeSelect === null) throw new UnrecognizedPageError(FEATURE, pageFingerprint(soup));
  const extensionType = typeSelect.findAll("option")
    .find(option => fold(option.getText()) === EXTENSION_TYPE_LABEL)?.get("value");
  const button = submitButton(form, SEARCH_BUTTON_LABEL);
  if (!extensionType || button === null) throw new UnrecognizedPageError(FEATURE, pageFingerprint(soup));

  const fields = defaultFields(form);
  fields[required(typeSelect, "name")] = extensionType;
  if (year !== null) fields[`${SEARCH_FORM_ID}:buscaAnoAtividade`] = String(year);
  fields[required(button, "name")] = button.attr("value");
  return [form.attr("action"), fields];
}

function resultsTable(soup: Soup): Element | null {
  const form = soup.find("form", { attrs: { id: RESULTS_FORM_ID } });
  if (form === null) return null;
  for (const table of form.findAll("table", { class: "listagem" })) {
    const caption = table.find("caption");
    if (caption && fold(caption.getText(" ", true)).includes(RESULTS_CAPTION)) return table;
  }
  return null;
}

function declaresNoOpportunities(soup: Soup): boolean {
  return alertMessages(soup, FAILURE_ALERTS).some(message => fold(message).includes(NO_OPPORTUNITIES_NOTICE));
}

function dataRows(soup: Soup): Element[] {
  const table = resultsTable(soup);
  return table ? table.findAll("tr").filter(row => row.find("td") !== null) : [];
}

/** Every opportunity listed on the search results page. */
export const parseOpportunities = pageParser(
  FEATURE,
  {
    matches: soup => resultsTable(soup) !== null || declaresNoOpportunities(soup),
    empty: declaresNoOpportunities,
    validate: (result: ExtensionOpportunity[], soup) => result.length === dataRows(soup).length,
    name: "opportunity-results",
  },
  (soup: Soup): ExtensionOpportunity[] => {
    const table = resultsTable(soup);
    if (table === null) return [];
    const columns = resultColumns(table);
    if (columns === null) return [];
    return dataRows(soup)
      .map(row => opportunity(row, columns))
      .filter((found): found is ExtensionOpportunity => found !== null);
  },
);

function resultColumns(table: Element): Map<ResultField, number> | null {
  const header = table.findAll("tr").find(row => row.find("th") !== null);
  if (header === undefined) return null;
  const labels = header.findAll("th").map(cell => fold(cell.getText(" ", true)));
  if ([...RESULT_COLUMNS.keys()].some(label => !labels.includes(label))) return null;
  return new Map([...RESULT_COLUMNS].map(([label, field]) => [field, labels.indexOf(label)]));
}

function cellText(cell: Element): string {
  return clean(cell.getText(" ", true));
}

function opportunity(row: Element, columns: Map<ResultField, number>): ExtensionOpportunity | null {
  const cells = row.findAll("td");
  if (cells.length <= Math.max(...columns.values())) return null;
  const column = (field: ResultField) => cells[columns.get(field)!];
  const applyId = linkParam(row, APPLY_LINK_MARKER, "idOportunidade");
  const opportunityId = applyId || linkParam(row, DETAILS_LINK_MARKER, "id");
  const title = cellText(column("title"));
  if (!opportunityId || !title) return null;
  const unitCell = column("unit");
  const unitCode = cellText(unitCell) || null;
  const unitSpan = unitCell.find("span", { attrs: { title: true } });
  const slots = cellText(column("paid_slots"));
  return {
    opportunity_id: opportunityId,
    title,
    paid_slots: ASCII_DIGITS_RE.test(slots) ? Number(slots) : null,
    coordinator: cellText(column("coordinator")) || null,
    unit: unitSpan ? clean(unitSpan.attr("title")) : unitCode,
    unit_code: unitCode,
    can_apply: applyId !== null,
  };
}

function linkParam(row: Element, marker: string, param: string): string | null {
  for (const anchor of row.findAll("a", { attrs: { id: true } })) {
    if (anchor.attr("id").includes(marker)) return jsfParams(anchor.attr("onclick"))[param] || null;
  }
  return null;
}

/** Form action and payload of one row's 'Participar da Seleção' link. */
export function buildApplyPostback(html: string, opportunityId: string): Postback {
  const soup = parseHtml(html);
  const form = soup.find("form", { attrs: { id: RESULTS_FORM_ID } });
  if (form === null) throw new UnrecognizedPageError(FEATURE, pageFingerprint(soup));
  for (const anchor of form.findAll("a", { attrs: { id: true } })) {
    if (!anchor.attr("id").includes(APPLY_LINK_MARKER)) continue;
    const params = jsfParams(anchor.attr("onclick"));
    if (params.idOportunidade === String(opportunityId)) {
      const fields = hiddenFields(form);
      fields[RESULTS_FORM_ID] = RESULTS_FORM_ID;
      Object.assign(fields, params);
      return [form.attr("action"), fields];
    }
  }
  throw new NavigationError(
    `extension opportunity ${pyRepr(String(opportunityId))} is not open for selection in this search`,
  );
}

function selectionForm(soup: Soup): Element | null {
  return soup.findAll("form").find(form =>
    form.attr("action").includes(SELECTION_FORM_ACTION) && namedField(form, "textarea", QUALIFICATIONS_SUFFIX) !== null,
  ) ?? null;
}

/** The action shown on the confirmation page, before anything is submitted. */
export function parseSelectionForm(html: string): ExtensionSelectionForm {
  const soup = parseHtml(html);
  const form = requireSelectionForm(soup);
  const opportunityInput = form.find("input", { attrs: { name: "id", type: "hidden" } });
  const values: Partial<Record<ActionField, string | null>> = {};
  for (const row of form.findAll("tr")) {
    const label = row.find("th");
    const value = row.find("td");
    if (label === null || value === null) continue;
    const fieldName = ACTION_FIELDS.get(pyStrip(fold(label.getText(" ", true)).replace(TRAILING_COLONS_RE, "")));
    if (fieldName) values[fieldName] = cellText(value) || null;
  }
  if (opportunityInput === null || !opportunityInput.get("value") || !values.title) {
    throw new UnrecognizedPageError(SELECTION_FEATURE, pageFingerprint(soup));
  }
  return {
    opportunity_id: opportunityInput.attr("value"),
    title: values.title,
    action_code: values.action_code ?? null,
    coordinator: values.coordinator ?? null,
    kind: values.kind ?? null,
    unit: values.unit ?? null,
    funding: values.funding ?? null,
  };
}

/** Form action and payload of 'Registrar-se como Interessado'. */
export function buildRegistrationPostback(
  html: string,
  qualifications: string,
  lattesUrl: string | null = null,
): Postback {
  const soup = parseHtml(html);
  const form = requireSelectionForm(soup);
  const button = submitButton(form, REGISTER_BUTTON_LABEL);
  const lattes = namedField(form, "input", LATTES_SUFFIX);
  if (button === null) throw new UnrecognizedPageError(SELECTION_FEATURE, pageFingerprint(soup));
  const fields = hiddenFields(form);
  fields[required(namedField(form, "textarea", QUALIFICATIONS_SUFFIX)!, "name")] = qualifications;
  if (lattes !== null) fields[required(lattes, "name")] = lattesUrl || "";
  fields[required(button, "name")] = button.attr("value");
  return [form.attr("action"), fields];
}

/** Classify SIGAA's answer to the registration postback. */
export function parseRegistrationResult(html: string): ExtensionRegistration {
  const soup = parseHtml(html);
  const failures = [...alertMessages(soup, FAILURE_ALERTS), ...texts(soup, LEGACY_FAILURE_SELECTOR)];
  const successes = alertMessages(soup, SUCCESS_ALERTS);
  if (failures.length > 0) return { status: STATUS_REJECTED, messages: [...failures, ...successes] };
  if (successes.length > 0) return { status: STATUS_REGISTERED, messages: successes };
  return { status: STATUS_UNCONFIRMED, messages: alertMessages(soup, OTHER_ALERTS) };
}

function requireSelectionForm(soup: Soup): Element {
  const form = selectionForm(soup);
  if (form !== null) return form;
  const refusals = [...alertMessages(soup, FAILURE_ALERTS), ...texts(soup, LEGACY_FAILURE_SELECTOR)];
  if (refusals.length > 0) throw new SelectionRejectedError(refusals);
  throw new UnrecognizedPageError(SELECTION_FEATURE, pageFingerprint(soup));
}

function alertMessages(soup: Soup, alertClasses: readonly string[]): string[] {
  const messages: string[] = [];
  for (const alert of soup.findAll("div", { class: "alert" })) {
    if (!alert.classes.some(name => alertClasses.includes(name))) continue;
    const listItems = alert.findAll("li");
    const contents = listItems.length > 0 ? listItems : alert.select(".conteudo");
    const items = contents.length > 0 ? contents : [alert];
    messages.push(...items.map(message));
  }
  return messages.filter(text => text);
}

function texts(soup: Soup, selector: string): string[] {
  return soup.select(selector).map(message).filter(text => text);
}

function message(node: Element): string {
  return cellText(node).replace(EMAIL_RE, EMAIL_MASK);
}

function namedField(form: Element, tag: string, suffix: string): Element | null {
  return form.findAll(tag).find(node => node.attr("name").endsWith(suffix)) ?? null;
}

function submitButton(form: Element, labelFragment: string): Element | null {
  return form.select('input[type="submit"][name]').find(button => fold(button.attr("value")).includes(labelFragment)) ?? null;
}

function hiddenFields(form: Element): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const hidden of form.select('input[type="hidden"][name]')) fields[required(hidden, "name")] = hidden.attr("value");
  return fields;
}

/**
 * What a browser submits for an untouched form, minus its buttons.
 *
 * Unchecked checkboxes and option-less selects are not sent; a select without
 * a `selected` option sends its first one.
 */
function defaultFields(form: Element): Record<string, string> {
  const fields = hiddenFields(form);
  for (const textInput of form.select('input[type="text"][name]')) fields[required(textInput, "name")] = textInput.attr("value");
  for (const select of form.select("select[name]")) {
    const options = select.findAll("option");
    if (options.length === 0) continue;
    const chosen = options.find(option => option.has("selected")) ?? options[0];
    fields[required(select, "name")] = chosen.attr("value");
  }
  return fields;
}
