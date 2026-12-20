/**
 * Parse the Notícias panel on a Turma Virtual Principal page, and news bodies.
 * Mirrors sigaa/parsers/news.py.
 *
 * An empty result is only trusted when SIGAA says so ("Não há notícias
 * cadastradas"). A page without the panel, or a panel whose rows are not
 * recognized, raises `NewsParseError` so a markup change can never pass for a
 * quiet class.
 */
import { ParseError, UnrecognizedPageError } from "../../../core/src/domain/errors.js";
import type { NewsItem } from "../../../core/src/domain/models.js";
import { Element, parseHtml, previousElements, TextNode } from "../html/soup.js";
import { fold, pageFingerprint, type Soup } from "./common.js";
import { inlineLinkTargets } from "./links.js";

const PANEL_HEADER_RE = /Not(?:&iacute;|í)cias/;
const JSFCLJS_PARAM_RE = /jsfcljs\([^,]+,\{'([^']+)':'([^']+)'\}/;
const EMPTY_PANEL_RE = /nao ha noticias/;
const DATE_RE = /\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/;

export class NewsParseError extends ParseError {}

export function parseNewsList(turmaHtml: string, idTurma: string): NewsItem[] {
  const panel = newsPanel(parseHtml(turmaHtml));
  if (panel === null) throw new NewsParseError(`news panel not found on the class page (class ${idTurma})`);

  const items: NewsItem[] = [];
  for (const form of panel.findAll("form")) {
    const idInput = form.find("input", { attrs: { name: "id" } });
    if (!idInput || !idInput.get("value")) continue;
    const [date, title] = dateAndTitle(form);
    items.push({
      id: idInput.attr("value"),
      id_turma: idTurma,
      date,
      title,
      body: null,
      form_id: form.get("id") ?? null,
    });
  }
  if (items.length === 0 && !declaresNoNews(panel)) {
    throw new NewsParseError(`news panel has no recognizable rows and no empty-panel notice (class ${idTurma})`);
  }
  return items;
}

/** Build the JSF POST fields that open one news item's full body. */
export function buildBodyPostback(turmaHtml: string, newsId: string, viewstate: string): Record<string, string> | null {
  const soup = parseHtml(turmaHtml);
  const idInput = soup.find("input", { attrs: { name: "id", value: newsId } });
  if (!idInput) return null;
  const form = idInput.findParent("form");
  if (!form) return null;

  const formId = form.attr("id");
  const fields: Record<string, string> = { [formId]: formId, id: newsId, "javax.faces.ViewState": viewstate };
  const anchor = form.find("a", { attrs: { onclick: true } });
  if (anchor) {
    const match = JSFCLJS_PARAM_RE.exec(anchor.attr("onclick"));
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

/**
 * Extract the news article text from the Visualizar response page.
 *
 * Link targets are kept inline: teachers write remote-class links as
 * `<a href="https://meet...">clique aqui</a>`, and plain text extraction
 * would drop the only part that matters.
 */
export function parseNewsBody(bodyHtml: string): string {
  const soup = parseHtml(bodyHtml);
  const container =
    soup.find("div", { class: /descricao/ })
    ?? soup.find("td", { class: /descricao/ })
    ?? soup.find("div", { attrs: { id: /conteudo/i } });
  if (container === null) throw new UnrecognizedPageError("news_body", pageFingerprint(soup));
  inlineLinkTargets(container);
  return container.getText("\n", true);
}

/** The Notícias panel body that every Turma Virtual Principal page carries. */
export function newsPanel(soup: Soup): Element | null {
  for (const header of soup.findAll("div", { class: /headerBloco/ })) {
    if (PANEL_HEADER_RE.test(header.getText("", true))) {
      // The body div is not an immediate sibling (a hidden input div and a
      // closing form sit between), so scan forward for the panel body.
      return header.findNext("div", { class: /rich-stglpanel-body/ }) ?? header.parent;
    }
  }
  return null;
}

function declaresNoNews(panel: Element): boolean {
  return EMPTY_PANEL_RE.test(fold(panel.getText(" ", true)));
}

/**
 * Date and title sit as `<date text><br><i>title</i>` before the form.
 *
 * The scan stops at the previous row's form, so a row without its own title
 * never borrows the title of the announcement above it.
 */
function dateAndTitle(form: Element): [string, string] {
  let date = "";
  let title = "";
  for (const node of previousElements(form)) {
    if (node instanceof Element && node.name === "form") break;
    if (!title && node instanceof Element && node.name === "i") {
      title = node.getText("", true);
    } else if (node instanceof TextNode && !date && node.parent?.name !== "i") {
      const match = DATE_RE.exec(node.data);
      if (match) date = match[0];
    }
    if (date && title) break;
  }
  return [date, title];
}
