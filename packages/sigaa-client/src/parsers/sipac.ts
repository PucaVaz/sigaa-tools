/**
 * Parsers for SIPAC/UFPB's public administrative-process portal.
 * Mirrors sigaa/parsers/sipac.py.
 */
import { ParseError } from "../../../core/src/domain/errors.js";
import type {
  SipacAttachedFile,
  SipacDocument,
  SipacInterestedParty,
  SipacMovement,
  SipacProcess,
  SipacProcessSearchPage,
  SipacProcessSearchResult,
  SipacStatusChange,
} from "../../../core/src/domain/models.js";
import { type Element, PY_WHITESPACE, parseHtml, pySplit } from "../html/soup.js";
import { casefold, type Soup } from "./common.js";
import { ValueError } from "../../../core/src/domain/python.js";
import { pyRepr } from "../../../core/src/domain/python.js";
import { urljoin, urlparse } from "./py-url.js";

export { ValueError };

export const PUBLIC_HOST = "https://sipac.ufpb.br";
const PUBLIC_NETLOC = "sipac.ufpb.br";
const WS = `[${PY_WHITESPACE}]`;
export const PROCESS_NUMBER_RE = new RegExp(
  `^${WS}*(\\p{Nd}{5})${WS}*[.]${WS}*(\\p{Nd}{6})${WS}*[/]${WS}*(\\p{Nd}{4})${WS}*[-]${WS}*(\\p{Nd}{2})${WS}*$`,
  "u",
);
export const IDENTIFIER_RE = /^\p{Nd}{1,14}$/u;
export const NO_RESULTS_TEXT = "nenhum processo encontrado de acordo com os parâmetros de busca";
export const DOCUMENT_VIEW_ONCLICK_RE = new RegExp(
  `window[.]open[(]${WS}*(['"])(/public/jsp/processos/documento_visualizacao[.]jsf[?]idDoc=\\p{Nd}+)\\1${WS}*[,)]`,
  "u",
);
const RESULT_COUNT_RE = new RegExp(`([0-9]+)${WS}+Registro\\(s\\)${WS}+Encontrado\\(s\\)`, "iu");
const PROCESS_NUMBER_SEPARATORS_RE = /[./-]/;
const ASCII_DIGITS_RE = /^[0-9]+$/;
const TRAILING_COLONS_RE = /:+$/;
const PROCESS_QUERY_TYPE = "100";
const NAME_QUERY_TYPE = "200";
const IDENTIFIER_QUERY_TYPE = "300";
const UFPB_PROTOCOL_RADICAL = "23074";
const DEFAULT_SUBMIT_VALUE = "Consultar Processo";
const MIN_RESULT_CELLS = 4;
const MIN_NAME_LENGTH = 3;
const MAX_NAME_LENGTH = 200;
const PAGINATION_OPTION_PREFIX = "pag.";
const YES_VALUES = new Set(["sim", "yes", "true"]);
const VIEW_DOCUMENT_ALT = "Visualizar Documento";

/**
 * Raised when SIPAC returns a page that does not match its public contract.
 *
 * The reference also derives from ValueError; a TypeScript class has one
 * base, so callers that catch rejected values must name this class too.
 */
export class SipacParseError extends ParseError {}

export type InterestedQueryType = "name" | "identifier";

export interface InterestedSearch {
  name?: string | null;
  identifier?: string | null;
}

export function normalizeProcessNumber(value: string): string {
  const match = PROCESS_NUMBER_RE.exec(value);
  if (match === null) throw new ValueError("invalid SIPAC process number; expected 00000.000000/0000-00");
  const [, radical, sequence, year, checkDigits] = match;
  return `${radical}.${sequence}/${year}-${checkDigits}`;
}

function processForm(soup: Soup): Element {
  const form = soup.selectOne("form#processoForm");
  if (form === null) throw new SipacParseError("SIPAC public process form was not found");
  return form;
}

function hiddenFields(form: Element): Record<string, string> {
  return Object.fromEntries(form.select("input[type=hidden][name]").map(field => [field.attr("name"), field.attr("value")]));
}

function submitControl(form: Element): Element {
  const submit = form.selectOne('input[type="submit"][name]');
  if (submit === null) throw new SipacParseError("SIPAC public process submit control was not found");
  return submit;
}

export function buildProcessSearchPayload(html: string, processNumber: string): Record<string, string> {
  const number = normalizeProcessNumber(processNumber);
  const [radical, sequence, year, checkDigits] = number.split(PROCESS_NUMBER_SEPARATORS_RE);
  const form = processForm(parseHtml(html));
  const payload = hiddenFields(form);
  const submit = submitControl(form);
  Object.assign(payload, {
    tipo_consulta: PROCESS_QUERY_TYPE,
    RADICAL_PROTOCOLO: radical,
    NUM_PROTOCOLO: sequence,
    ANO_PROTOCOLO: year,
    DV_PROTOCOLO: checkDigits,
    INTERESSADO: "",
    CPF_CNPJ: "",
    [submit.attr("name")]: submit.attr("value", DEFAULT_SUBMIT_VALUE),
  });
  return payload;
}

/** Build the observed JSF payload for one public interested-party query. */
export function buildInterestedSearchPayload(
  html: string,
  search: InterestedSearch,
): [InterestedQueryType, string, Record<string, string>] {
  const [queryType, query] = normalizeInterestedSearch(search);
  const form = processForm(parseHtml(html));
  const payload = hiddenFields(form);
  const submit = submitControl(form);
  Object.assign(payload, {
    tipo_consulta: queryType === "name" ? NAME_QUERY_TYPE : IDENTIFIER_QUERY_TYPE,
    RADICAL_PROTOCOLO: UFPB_PROTOCOL_RADICAL,
    NUM_PROTOCOLO: "",
    ANO_PROTOCOLO: "",
    DV_PROTOCOLO: "",
    INTERESSADO: queryType === "name" ? query : "",
    CPF_CNPJ: queryType === "identifier" ? query : "",
    [submit.attr("name")]: submit.attr("value", DEFAULT_SUBMIT_VALUE),
  });
  return [queryType, query, payload];
}

export function normalizeInterestedSearch({ name = null, identifier = null }: InterestedSearch): [InterestedQueryType, string] {
  if ((name === null) === (identifier === null)) {
    throw new ValueError("provide exactly one SIPAC search field: name or identifier");
  }
  if (name !== null) {
    const query = pySplit(name).join(" ");
    const length = [...query].length;
    if (length < MIN_NAME_LENGTH || length > MAX_NAME_LENGTH) {
      throw new ValueError("SIPAC interested-party name must have 3 to 200 characters");
    }
    return ["name", query];
  }
  const query = pySplit(identifier ?? "").join("");
  if (!IDENTIFIER_RE.test(query)) throw new ValueError("SIPAC identifier must contain 1 to 14 digits only");
  return ["identifier", query];
}

export interface SearchPageOptions {
  queryType: string;
  query: string;
  page: number;
}

export function parseProcessSearchPage(
  html: string,
  { queryType, query, page }: SearchPageOptions,
): SipacProcessSearchPage {
  const soup = parseHtml(html);
  const results: SipacProcessSearchResult[] = [];
  for (const table of soup.select("table.listagem")) {
    for (const row of ownRows(table)) {
      const cells = ownCells(row);
      if (cells.length < MIN_RESULT_CELLS) continue;
      let number: string;
      try {
        number = normalizeProcessNumber(text(cells[0]));
      } catch (error) {
        if (error instanceof ValueError) continue;
        throw error;
      }
      const link = row.selectOne('a[href*="processo_detalhado.jsf"]');
      const publicUrl = publicUrlOf(link ? link.get("href") : undefined);
      if (publicUrl === null) throw new SipacParseError("SIPAC process result has no safe detail link");
      results.push({
        number,
        subject: text(cells[1]),
        interested_parties: cells[2].strippedStrings(),
        origin_unit: text(cells[3]),
        public_url: publicUrl,
      });
    }
  }

  const pageText = soup.getText(" ", true);
  const countMatch = RESULT_COUNT_RE.exec(pageText);
  const noResults = casefold(pageText).includes(NO_RESULTS_TEXT);
  let totalResults: number;
  if (results.length === 0 && noResults) {
    totalResults = 0;
  } else if (results.length === 0) {
    throw new SipacParseError("SIPAC search page has no official empty-result marker");
  } else if (countMatch === null) {
    throw new SipacParseError("SIPAC search page has no result count or empty-result marker");
  } else {
    totalResults = Number(countMatch[1]);
  }
  const pageSelect = paginationSelect(soup);
  const totalPages = pageSelect ? pageSelect.findAll("option").length : (results.length > 0 ? 1 : 0);
  if (page < 1 || (totalPages && page > totalPages)) {
    throw new ValueError(`SIPAC search page must be between 1 and ${totalPages}`);
  }
  return {
    query_type: queryType,
    query,
    page,
    total_pages: totalPages,
    total_results: totalResults,
    results,
  };
}

export interface BaseUrlOptions {
  baseUrl?: string;
}

/** Replay SIPAC's dynamic JSF result form for a one-based page number. */
export function buildResultsPageRequest(
  html: string,
  page: number,
  { baseUrl = PUBLIC_HOST }: BaseUrlOptions = {},
): [string, Record<string, string>] {
  if (page < 2) throw new ValueError("pagination request requires page 2 or greater");
  const soup = parseHtml(html);
  const form = soup.selectOne("form#documentoForm");
  const pageSelect = paginationSelect(soup);
  if (form === null || pageSelect === null || !pageSelect.get("name")) {
    throw new SipacParseError("SIPAC result pagination form was not found");
  }
  const options = pageSelect.findAll("option");
  if (page > options.length) throw new ValueError(`SIPAC search page must be between 1 and ${options.length}`);
  const payload = hiddenFields(form);
  payload[pageSelect.attr("name")] = options[page - 1].attr("value", String(page - 1));
  const action = publicUrlOf(form.get("action"), baseUrl);
  if (action === null) throw new SipacParseError("SIPAC result pagination action is not safe");
  return [action, payload];
}

export function parseProcessDetailUrl(
  html: string,
  processNumber: string,
  { baseUrl = PUBLIC_HOST }: BaseUrlOptions = {},
): string | null {
  const number = normalizeProcessNumber(processNumber);
  const soup = parseHtml(html);
  for (const table of soup.select("table.listagem")) {
    for (const row of ownRows(table)) {
      const cells = ownCells(row);
      if (cells.length === 0 || text(cells[0]) !== number) continue;
      const link = row.selectOne('a[href*="processo_detalhado.jsf"]');
      if (link === null) throw new SipacParseError("SIPAC process result has no detail link");
      return publicUrlOf(link.get("href"), baseUrl);
    }
  }
  if (casefold(soup.getText(" ", true)).includes(NO_RESULTS_TEXT)) return null;
  throw new SipacParseError("SIPAC process result page has no matching row or empty marker");
}

export function parsePublicProcess(html: string, { publicUrl }: { publicUrl: string }): SipacProcess {
  const soup = parseHtml(html);
  const fields = parseGeneralFields(soup);
  const number = fields.get("Processo");
  if (!number) throw new SipacParseError("SIPAC process detail page has no process number");
  const field = (label: string) => fields.get(label) ?? null;

  return {
    number: normalizeProcessNumber(number),
    public_url: publicUrl,
    origin: field("Origem do Processo"),
    opened_at: field("Data de Autuação"),
    opened_by: field("Usuário de Autuação"),
    subject: field("Assunto do Processo"),
    detailed_subject: field("Assunto Detalhado"),
    nature: field("Natureza do Processo"),
    origin_unit: field("Unidade de Origem"),
    status: field("Status"),
    registered_on: field("Data de Cadastro"),
    note: field("Observação") || null,
    interested_parties: parseInterestedParties(soup),
    documents: parseDocuments(soup),
    movements: parseMovements(soup),
    status_changes: parseStatusChanges(soup),
    attached_files: parseAttachedFiles(soup),
  };
}

function parseGeneralFields(soup: Soup): Map<string, string> {
  for (const table of soup.findAll("table")) {
    const rows = ownRows(table);
    if (!rows.some(row => rowLabel(row) === "Processo")) continue;
    const fields = new Map<string, string>();
    for (const row of rows) {
      const cells = ownCells(row);
      if (cells.length !== 2 || cells[0].name !== "th") continue;
      fields.set(text(cells[0]).replace(TRAILING_COLONS_RE, ""), text(cells[1]));
    }
    return fields;
  }
  throw new SipacParseError("SIPAC process general-data table was not found");
}

function parseInterestedParties(soup: Soup): SipacInterestedParty[] {
  const table = tableByCaption(soup, "Interessados Deste Processo");
  if (table === null) return [];
  return dataRows(table, ["Tipo", "Identificador", "Nome"])
    .filter(([, values]) => values.length >= 3)
    .map(([, values]) => ({ kind: values[0], identifier: values[1], name: values[2] }));
}

function parseDocuments(soup: Soup): SipacDocument[] {
  const table = tableByCaption(soup, "Documentos do Processo");
  if (table === null) return [];
  const rows = dataRows(table, ["Ordem", "Documento (Espécie)", "Data do Documento", "Origem", "Natureza"]);
  const documents: SipacDocument[] = [];
  for (const [row, values] of rows) {
    if (values.length < 5 || !ASCII_DIGITS_RE.test(values[0])) continue;
    let downloadUrl: string | null = null;
    for (const link of row.findAll("a", { attrs: { href: true } })) {
      const image = link.find("img");
      if (image && image.get("alt") === VIEW_DOCUMENT_ALT) {
        downloadUrl = publicUrlOf(link.get("href")) ?? documentViewUrl(link.get("onclick"));
        break;
      }
    }
    documents.push({
      order: Number(values[0]),
      kind: values[1],
      date: values[2],
      origin: values[3],
      nature: values[4],
      download_url: downloadUrl,
    });
  }
  return documents;
}

function parseMovements(soup: Soup): SipacMovement[] {
  const table = tableByCaption(soup, "Movimentações do Processo");
  if (table === null) return [];
  const rows = dataRows(table, [
    "Data Origem", "Unidade Origem", "Unidade Destino", "Enviado Por", "Recebido Em", "Recebido Por", "Urgente",
  ]);
  return rows
    .filter(([, values]) => values.length >= 7)
    .map(([, values]) => ({
      sent_at: values[0],
      origin_unit: values[1],
      destination_unit: values[2],
      sent_by: values[3],
      received_at: values[4] || null,
      received_by: values[5] || null,
      urgent: isYes(values[6]),
    }));
}

function parseStatusChanges(soup: Soup): SipacStatusChange[] {
  const table = tableByCaption(soup, "Alterações Ocorridas no Processo");
  if (table === null) return [];
  return dataRows(table, ["Data", "Usuário", "Status", "Obs."])
    .filter(([, values]) => values.length >= 4)
    .map(([, values]) => ({ date: values[0], user: values[1], status: values[2], note: values[3] || null }));
}

function parseAttachedFiles(soup: Soup): SipacAttachedFile[] {
  const table = tableByCaption(soup, "Arquivos anexados ao Processo");
  if (table === null) return [];
  const attached: SipacAttachedFile[] = [];
  for (const [row, values] of dataRows(table, ["Nome", "Descrição"])) {
    if (values.length === 0) continue;
    const link = row.find("a", { attrs: { href: true } });
    attached.push({
      name: values[0],
      description: values.length > 1 && values[1] ? values[1] : null,
      download_url: link ? publicUrlOf(link.get("href")) : null,
    });
  }
  return attached;
}

function tableByCaption(soup: Soup, captionText: string): Element | null {
  for (const table of soup.findAll("table")) {
    const caption = table.find("caption", { recursive: false });
    if (caption !== null && text(caption) === captionText) return table;
  }
  return null;
}

function paginationSelect(soup: Soup): Element | null {
  const form = soup.selectOne("form#documentoForm");
  if (form === null) return null;
  for (const select of form.findAll("select", { attrs: { name: true } })) {
    const options = select.findAll("option");
    if (options.length > 0 && options.every(option => casefold(text(option)).startsWith(PAGINATION_OPTION_PREFIX))) {
      return select;
    }
  }
  return null;
}

function ownRows(table: Element): Element[] {
  return table.findAll("tr").filter(row => row.findParent("table") === table);
}

function ownCells(row: Element): Element[] {
  return row.findAll(["th", "td"], { recursive: false });
}

function dataRows(table: Element, expectedHeaders: readonly string[]): [Element, string[]][] {
  const rows = ownRows(table);
  if (rows.length === 0) return [];
  const header = ownCells(rows[0]).map(text);
  if (expectedHeaders.some((label, index) => header[index] !== label)) {
    throw new SipacParseError(`unexpected columns in SIPAC table ${pyRepr(text(table.find("caption")))}`);
  }
  return rows.slice(1).map(row => [row, ownCells(row).map(text)]);
}

function rowLabel(row: Element): string | null {
  const first = row.find(["th", "td"], { recursive: false });
  if (first === null || first.name !== "th") return null;
  return text(first).replace(TRAILING_COLONS_RE, "");
}

function publicUrlOf(href: string | undefined, baseUrl = PUBLIC_HOST): string | null {
  if (!href || href.startsWith("#") || href.toLowerCase().startsWith("javascript:")) return null;
  const url = urljoin(baseUrl, href);
  const parsed = urlparse(url);
  if (parsed.scheme !== "https" || parsed.netloc !== PUBLIC_NETLOC) return null;
  return url;
}

function documentViewUrl(onclick: string | undefined): string | null {
  if (!onclick) return null;
  const match = DOCUMENT_VIEW_ONCLICK_RE.exec(onclick);
  return match === null ? null : publicUrlOf(match[2]);
}

function isYes(value: string): boolean {
  return YES_VALUES.has(casefold(value));
}

function text(element: Element | null): string {
  return element !== null ? element.getText(" ", true) : "";
}
