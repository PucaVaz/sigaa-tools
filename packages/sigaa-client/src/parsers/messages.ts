/**
 * Caixa Postal (SIGAA's internal mailbox) parsers. TS-only: the Python
 * reference has no equivalent.
 *
 * The inbox states how many records it holds ("N Registro(s) Encontrado(s)").
 * A list is returned only when its rows match that count, so a markup change,
 * a second page or a lost row raises instead of passing for a short or empty
 * inbox.
 */
import { ParseError, UnrecognizedPageError } from "../../../core/src/domain/errors.js";
import type { Message, MessageSummary } from "../../../core/src/domain/models.js";
import type { Element } from "../html/soup.js";
import { clean, jsfParams, pageFingerprint, toSoup } from "./common.js";

export class MessageParseError extends ParseError {}

const INBOX_TABLE_ID = "form:itens";
const COUNTER_ID = "form:contador";
const COUNTER_LABEL = "Registro(s) Encontrado(s)";
const ROW_ID_RE = /^form:itens:(\d+):verMsg$/;
// An unread row and a read row carry different ids: "msgResumido" /
// "datacadastrostrMsg" in bold with a closed envelope, "tituloResumido" /
// "datacadastrostr" with an open one.
const UNREAD_ROW = { icon: "envelopeFechado", subject: "msgResumido", date: "datacadastrostrMsg" };
const READ_ROW = { icon: "envelopeAberto", subject: "tituloResumido", date: "datacadastrostr" };
const MESSAGE_ID_PARAM = "idMensagem";
const FORM_ID = "form";
const VIEWSTATE = "javax.faces.ViewState";
// "-- Marcar Mensagem --": the mark-message menu's no-op choice. Any other
// selected value would mark messages read or unread when the form is posted.
const MARK_MESSAGE_SELECT = "form:selectOpMarcarMsg";
const MARK_MESSAGE_NOOP = "8";
const MESSAGE_TABLE_SELECTOR = "table.lerMsg";
const MESSAGE_BODY_SELECTOR = "#mensagem span";
const SUBJECT_LABEL = "Assunto:";
const SENDER_LABEL = "Remetente:";
const UNIT_LABEL = "Unidade:";
const DATE_LABEL = "Data/Hora:";
// "28006 - YUSKA PAOLA COSTA AGUIAR": a SIGAA user id before the name.
const SENDER_ID_PREFIX_RE = /^\d+\s+-\s+/;
// JavaScript escape() output: no whitespace and at least one %XX or %uXXXX.
const ESCAPED_BODY_RE = /^[^\s]*%(?:u[0-9A-Fa-f]{4}|[0-9A-Fa-f]{2})[^\s]*$/;
const ESCAPE_SEQUENCE_RE = /%u([0-9A-Fa-f]{4})|%([0-9A-Fa-f]{2})/g;
const HEX = 16;

/** The inbox rows; raises unless they match SIGAA's own record count. */
export function parseMessageList(html: string): MessageSummary[] {
  const soup = toSoup(html);
  const table = soup.find("table", { attrs: { id: INBOX_TABLE_ID } });
  if (table === null) throw new UnrecognizedPageError("messages", pageFingerprint(soup));
  const messages = inboxRows(table).map(parseRow);
  const expected = recordCount(soup);
  if (messages.length !== expected) {
    throw new MessageParseError(`inbox lists ${messages.length} of ${expected} messages`);
  }
  return messages;
}

/** One opened message. `messageId` is the id the inbox listed it under. */
export function parseMessage(html: string, messageId: string): Message {
  const soup = toSoup(html);
  const table = soup.selectOne(MESSAGE_TABLE_SELECTOR);
  const bodyNode = soup.selectOne(MESSAGE_BODY_SELECTOR);
  if (table === null || bodyNode === null) throw new UnrecognizedPageError("message", pageFingerprint(soup));
  const header = headerFields(table);
  return {
    id: messageId,
    subject: requiredField(header, SUBJECT_LABEL),
    sender: requiredField(header, SENDER_LABEL).replace(SENDER_ID_PREFIX_RE, ""),
    sender_unit: requiredField(header, UNIT_LABEL),
    date: requiredField(header, DATE_LABEL),
    body: decodeBody(bodyNode.getText()),
  };
}

/**
 * The form action and the fields a browser posts when the student clicks a
 * message's subject.
 *
 * Null when the inbox does not list `messageId`. Only the row's own view link
 * is replayed, with the form's selects at their rendered values; checkboxes
 * are left unticked, so nothing is selected for removal or marking.
 */
export function buildOpenMessagePostback(inboxHtml: string, messageId: string): [string, Record<string, string>] | null {
  const soup = toSoup(inboxHtml);
  const link = soup.findAll("a").find(anchor =>
    ROW_ID_RE.test(anchor.attr("id")) && jsfParams(anchor.attr("onclick"))[MESSAGE_ID_PARAM] === messageId);
  if (link === undefined) return null;
  const form = soup.find("form", { attrs: { id: FORM_ID } });
  if (form === null || !form.attr("action")) throw new MessageParseError("inbox form not found");
  const fields: Record<string, string> = { [FORM_ID]: FORM_ID, ...selectDefaults(form) };
  if (fields[MARK_MESSAGE_SELECT] !== MARK_MESSAGE_NOOP) {
    throw new MessageParseError("the mark-message menu does not default to its no-op choice");
  }
  const linkId = link.attr("id");
  const viewState = form.find("input", { attrs: { name: VIEWSTATE } });
  if (viewState === null) throw new MessageParseError("inbox form has no ViewState");
  return [form.attr("action"), { ...fields, [linkId]: linkId, [MESSAGE_ID_PARAM]: messageId, [VIEWSTATE]: viewState.attr("value") }];
}

function inboxRows(table: Element): Element[] {
  const body = table.find("tbody");
  return body === null ? [] : body.findAll("tr", { recursive: false });
}

function parseRow(row: Element): MessageSummary {
  const anchors = row.findAll("a");
  const view = anchors.find(anchor => ROW_ID_RE.test(anchor.attr("id")));
  const id = view === undefined ? undefined : jsfParams(view.attr("onclick"))[MESSAGE_ID_PARAM];
  if (view === undefined || !id) throw new MessageParseError("inbox row has no message id");
  const prefix = view.attr("id").replace(/verMsg$/, "");
  const icons = new Set(row.findAll("img").map(image => image.attr("id")));
  const unread = icons.has(`${prefix}${UNREAD_ROW.icon}`);
  if (unread === icons.has(`${prefix}${READ_ROW.icon}`)) {
    throw new MessageParseError(`inbox row ${id} is neither read nor unread`);
  }
  const ids = unread ? UNREAD_ROW : READ_ROW;
  const subject = anchorText(anchors, `${prefix}${ids.subject}`);
  const senderParts = row.find("span", { attrs: { id: `${prefix}panelRemetente` } })
    ?.findAll("span", { recursive: false }).map(part => clean(part.getText()));
  const date = anchorText(anchors, `${prefix}${ids.date}`);
  if (subject === null || date === null || senderParts?.length !== 2) {
    throw new MessageParseError(`inbox row ${id} is missing its subject, sender or date`);
  }
  return { id, subject, sender: senderParts[0], sender_unit: senderParts[1], date, unread };
}

function anchorText(anchors: Element[], id: string): string | null {
  const anchor = anchors.find(candidate => candidate.attr("id") === id);
  return anchor === undefined ? null : clean(anchor.getText());
}

function recordCount(soup: Element): number {
  const counter = soup.find("span", { attrs: { id: COUNTER_ID } });
  const label = counter?.parent?.getText() ?? "";
  const count = counter === null ? "" : clean(counter.getText());
  if (!/^\d+$/.test(count) || !clean(label).includes(COUNTER_LABEL)) {
    throw new MessageParseError("inbox record count not found");
  }
  return Number(count);
}

function headerFields(table: Element): Map<string, string> {
  const fields = new Map<string, string>();
  for (const row of table.findAll("tr")) {
    const cells = row.findAll("td", { recursive: false });
    const label = cells[0]?.find("strong");
    if (cells.length === 2 && label) fields.set(clean(label.getText()), clean(cells[1].getText()));
  }
  return fields;
}

function requiredField(fields: Map<string, string>, label: string): string {
  const value = fields.get(label);
  if (!value) throw new MessageParseError(`message header ${label} not found`);
  return value;
}

/** SIGAA stores some bodies through JavaScript escape(); decode those like unescape(). */
function decodeBody(text: string): string {
  if (!ESCAPED_BODY_RE.test(text)) return text;
  return text.replace(ESCAPE_SEQUENCE_RE, (_sequence, unicode: string | undefined, byte: string | undefined) =>
    String.fromCharCode(parseInt(unicode ?? byte ?? "", HEX)));
}

function selectDefaults(form: Element): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const select of form.findAll("select")) {
    const name = select.attr("name");
    const options = select.findAll("option");
    const chosen = options.find(option => option.has("selected")) ?? options[0];
    if (name && chosen !== undefined) fields[name] = chosen.attr("value");
  }
  return fields;
}
