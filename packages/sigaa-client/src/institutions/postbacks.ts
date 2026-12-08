/**
 * The JSF postback builders the navigators replay.
 *
 * Private copies of sigaa/parsers/portal.py (`find_menu_field`,
 * `build_menu_postback`, `class_menu_postback`, `jscook_menu_postback`) and
 * sigaa/parsers/tarefa.py (`build_event_postback`), kept here until the
 * portal and tarefa parser ports land; then the navigators import those.
 */
import { type Element, parseHtml } from "../html/soup.js";
import { jsfParams, normalized } from "../parsers/common.js";
import { pyRepr, ValueError } from "../python.js";

export type PostbackFields = Record<string, string>;

const EVENT_ONCLICK_RE = /getElementById\('([^']+)'\),\{'([^']+)':'[^']+','id':'(\d+)','idTurma':'(\d+)'/;
// One JSCook leaf: [icon, 'label', 'action', 'form id', null]. Branches carry a
// null action and are never matched.
const JSCOOK_ITEM_RE = /'([^']*)',\s*'([^']+)',\s*'([^']+)',\s*null\s*\]/g;
const JSF_ANCHOR_SELECTOR = "a[onclick*='jsfcljs']";

function findMenuAnchor(soup: Element, linkText: string): Element | null {
  const target = normalized(linkText);
  return soup.select(JSF_ANCHOR_SELECTOR).find(anchor => normalized(anchor.getText(" ", true)) === target) ?? null;
}

function hiddenFields(form: Element): PostbackFields {
  const fields: PostbackFields = {};
  for (const hidden of form.select('input[type="hidden"][name]')) fields[hidden.attr("name")] = hidden.attr("value");
  return fields;
}

/** The JSF postback field for a sidebar menu item, matched by decoded text. */
export function findMenuField(html: string, linkText: string): string | null {
  const anchor = findMenuAnchor(parseHtml(html), linkText);
  if (anchor === null) return null;
  const params = Object.entries(jsfParams(anchor.attr("onclick")));
  const source = params.find(([key, value]) => key === value)?.[0];
  return source ?? params[0]?.[0] ?? null;
}

/**
 * Build the current JSF form payload for a visible portal menu item.
 *
 * Component ids and ViewState change between renders. Mirror the browser by
 * copying the selected form's hidden inputs (including `subsistema`) and all
 * parameters from the anchor's `jsfcljs` call instead of hardcoding ids.
 */
export function buildMenuPostback(html: string, linkText: string, viewstate: string | null = null): PostbackFields | null {
  const anchor = findMenuAnchor(parseHtml(html), linkText);
  if (anchor === null) return null;
  const form = anchor.findParent("form");
  if (form === null) throw new ValueError(`portal menu item has no form: ${pyRepr(linkText)}`);
  const formName = form.get("name") || form.get("id");
  if (!formName) throw new ValueError("portal form has no name or id");
  const fields = hiddenFields(form);
  fields[formName] = formName;
  Object.assign(fields, jsfParams(anchor.attr("onclick")));
  if (viewstate !== null) fields["javax.faces.ViewState"] = viewstate;
  if (!fields["javax.faces.ViewState"]) throw new ValueError("portal form has no javax.faces.ViewState");
  return fields;
}

/**
 * Fields a browser posts when clicking one Turma Virtual `formMenu` item.
 *
 * Every hidden input of the form (SIGAA renders one more than the item's own
 * field) plus the clicked item's field. Null unless exactly one item in the
 * form carries that label with a single self-named jsfcljs field.
 */
export function classMenuPostback(html: string, label: string): PostbackFields | null {
  const form = parseHtml(html).selectOne("form#formMenu");
  if (form === null) return null;
  const target = normalized(label);
  const anchors = form.select(JSF_ANCHOR_SELECTOR).filter(anchor => normalized(anchor.getText(" ", true)) === target);
  if (anchors.length !== 1) return null;
  const params = Object.entries(jsfParams(anchors[0].attr("onclick")));
  if (params.length !== 1 || params[0][1] !== params[0][0]) return null;
  const field = params[0][0];
  const fields = hiddenFields(form);
  fields[field] = field;
  return fields;
}

/** Python's `html.unescape`, through the HTML parser's character references. */
function unescapeHtml(text: string): string {
  if (!text.includes("&")) return text;
  const textarea = parseHtml(`<textarea>${text.replace(/</g, "&lt;")}</textarea>`).find("textarea");
  return textarea?.getText() ?? text;
}

/**
 * Fields a browser posts when clicking one item of a classic portal's JSCook
 * sidebar (UFG): every hidden input of the item's form, with `jscook_action`
 * set to the item's action. Null unless exactly one leaf in that form carries
 * the label.
 */
export function jscookMenuPostback(html: string, label: string): PostbackFields | null {
  const soup = parseHtml(html);
  const target = normalized(label);
  const matches: Array<[Element, string]> = [];
  for (const form of soup.select("form[id]")) {
    if (form.find("input", { attrs: { name: "jscook_action" } }) === null) continue;
    for (const script of form.findAll("script")) {
      for (const [, itemLabel, action, formId] of (script.string ?? "").matchAll(JSCOOK_ITEM_RE)) {
        if (formId === form.attr("id") && normalized(unescapeHtml(itemLabel)) === target) matches.push([form, action]);
      }
    }
  }
  if (matches.length !== 1) return null;
  const [form, action] = matches[0];
  const fields = hiddenFields(form);
  fields.jscook_action = action;
  return fields;
}

/** Build the JSF POST that opens one portal event page, or null if absent. */
export function buildEventPostback(portalHtml: string, eventId: string, viewstate: string): PostbackFields | null {
  for (const anchor of parseHtml(portalHtml).select("a[onclick]")) {
    const onclick = anchor.attr("onclick");
    if (!onclick.includes(`'id':'${eventId}'`)) continue;
    const match = EVENT_ONCLICK_RE.exec(onclick);
    if (!match) return null;
    const [, formId, field, , idTurma] = match;
    return { [formId]: formId, [field]: field, id: eventId, idTurma, "javax.faces.ViewState": viewstate };
  }
  return null;
}
