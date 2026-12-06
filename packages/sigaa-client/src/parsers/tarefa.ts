/**
 * Open and scrape a portal deadline event (tarefa/atividade).
 * Mirrors sigaa/parsers/tarefa.py.
 *
 * Each deadline on a portal turma card is a dropdown anchor whose JSF postback
 * navigates into the Turma Virtual and renders the event page — for a tarefa, the
 * "Responder tarefa" form. We replay that postback (same form/field the browser
 * posts), then read the `label` / `div.campo` rows it lays the details out in.
 */
import { type Element, findParent, parseHtml, pyStrip, TextNode } from "../html/soup.js";
import { casefold, type Soup } from "./common.js";
import { inlineLinkTargets } from "./links.js";
import { pageParser } from "./variants.js";

// jsfcljs(getElementById('<form>'),{'<field>':'<field>','id':'<event>','idTurma':'<turma>'},'')
const ONCLICK_RE = /getElementById\('([^']+)'\),\{'([^']+)':'[^']+','id':'(\d+)','idTurma':'(\d+)'/;
// SIGAA renders this when a task is opened outside its submission window.
const NOTICE_RE = /Esta tarefa só estará dispon/i;
// The "Arquivo do Professor" row links to the teacher's attached file.
const ATTACHMENT_RE = /Baixar arquivo enviado/i;
const NOTICE_FIELD = "Aviso";
const EVENT_LEGEND_WORDS = ["tarefa", "atividade", "respond"];
const TRAILING_COLONS_RE = /:+$/;

/** Build the JSF POST that opens one portal event page, or null if absent. */
export function buildEventPostback(portalHtml: string, eventId: string, viewstate: string): Record<string, string> | null {
  for (const anchor of parseHtml(portalHtml).select("a[onclick]")) {
    const onclick = anchor.attr("onclick");
    if (!onclick.includes(`'id':'${eventId}'`)) continue;
    const match = ONCLICK_RE.exec(onclick);
    if (!match) return null;
    const [, formId, field, , idTurma] = match;
    return {
      [formId]: formId,
      [field]: field,
      id: eventId,
      idTurma,
      "javax.faces.ViewState": viewstate,
    };
  }
  return null;
}

function recognizedEvent(soup: Soup): boolean {
  return eventForm(soup) !== null || findAnyString(soup, NOTICE_RE) !== null;
}

/**
 * Scrape an event form's label/value rows (Descrição, Período, ...).
 *
 * Returns the rows keyed by their (colon-stripped) label, or null if the page
 * carries no recognizable event detail form.
 */
export const parseTarefaBody = pageParser(
  "task",
  { matches: recognizedEvent, name: "task-detail-form" },
  (soup: Soup): Record<string, string> | null => {
    const form = eventForm(soup);
    if (form === null) {
      const notice = findAnyString(soup, NOTICE_RE);
      return notice ? { [NOTICE_FIELD]: pyStrip(notice.data) } : null;
    }
    const fields: Record<string, string> = {};
    for (const item of form.select("ul.form > li")) {
      const label = item.find("label");
      const campo = item.find("div", { class: "campo" });
      if (label && campo) {
        const key = pyStrip(label.getText(" ", true).replace(TRAILING_COLONS_RE, ""));
        inlineLinkTargets(campo);
        fields[key] = campo.getText(" ", true);
      }
    }
    return Object.keys(fields).length > 0 ? fields : null;
  },
);

/** The href of the teacher's attached file on a tarefa page, or null. */
export function findProfessorAttachment(html: string): string | null {
  const node = findAnyString(parseHtml(html), ATTACHMENT_RE);
  if (node === null) return null;
  const anchor = findParent(node, "a");
  return anchor?.get("href") || null;
}

/** The form holding the detail rows, found via its legend or its layout. */
function eventForm(soup: Soup): Element | null {
  for (const legend of soup.findAll("legend")) {
    const text = casefold(legend.getText("", true));
    if (EVENT_LEGEND_WORDS.some(word => text.includes(word))) return legend.findParent("form") ?? legend.parent;
  }
  const campo = soup.find("div", { class: "campo" });
  return campo ? campo.findParent("form") : null;
}

/**
 * BeautifulSoup's `find(string=pattern)`, which also matches comments.
 *
 * `Element.findString` skips comments; this parser keeps the reference's
 * reading, where a notice inside a comment still counts.
 */
function findAnyString(soup: Soup, pattern: RegExp): TextNode | null {
  for (const node of soup.descendants()) {
    if (node instanceof TextNode && pattern.test(node.data)) return node;
  }
  return null;
}
