/**
 * The task (tarefa) upload form and SIGAA's answer to an upload. TS-only
 * (issue #78); the Python reference cannot submit tasks.
 *
 * Neither page has been captured from a live task open for submission (see
 * docs/migration/compatibility.md, "Task submission"), so both parsers fail
 * closed instead of guessing:
 *
 * - `parseSubmissionForm` accepts only one unambiguous form: a JSF POST with
 *   `multipart/form-data` encoding, exactly one named file field and exactly one
 *   named button labelled "Enviar...". Anything else is refused before an upload
 *   is attempted. The other controls are posted as a browser would post them
 *   untouched, and the visible ones are named so a preview can show them.
 * - `parseSubmissionAnswer` reports `submitted` only for SIGAA's explicit
 *   success sentence inside a message panel, with no error message on the page.
 *   Every other answer is `unknown`: the upload may or may not have been stored.
 */
import { ParseError } from "../../../core/src/domain/errors.js";
import { type Element, parseHtml } from "../html/soup.js";
import { clean, fold, maskEmails, type Soup } from "./common.js";
import { TASK_CLOSED_NOTICE_RE } from "./tarefa.js";

export const STATUS_SUBMITTED = "submitted";
export const STATUS_UNKNOWN = "unknown";
export type SubmissionStatus = typeof STATUS_SUBMITTED | typeof STATUS_UNKNOWN;

const MULTIPART = "multipart/form-data";
const POST = "post";
const VIEWSTATE = "javax.faces.ViewState";
const SUBMIT_LABEL_RE = /^enviar\b/;
const CONTROL_TAGS: ReadonlySet<string> = new Set(["input", "textarea", "select", "button"]);
// Input types a browser never posts as a plain field.
const UNPOSTED_INPUT_TYPES: ReadonlySet<string> = new Set(["submit", "button", "image", "reset", "file"]);
const CHECKABLE_INPUT_TYPES: ReadonlySet<string> = new Set(["checkbox", "radio"]);
const DEFAULT_CHECKBOX_VALUE = "on";
const DEFAULT_BUTTON_TYPE = "submit";
// The success sentence the extension-selection flow expects from SIGAA UFPB.
// UNVERIFIED for task uploads (and not captured live anywhere in this repository):
// a different sentence leaves the outcome unknown, never submitted.
const SUCCESS_SENTENCES: readonly string[] = ["operacao realizada com sucesso"];
const NEGATION_RE = /\bnao\b/;
// Message panels: the Turma Virtual's #painel-erros lists and the portal's Bootstrap alerts.
const PANEL_SUCCESS_CLASSES: readonly string[] = ["info", "success"];
const ALERT_SUCCESS_CLASSES: readonly string[] = ["alert-success"];
const ALERT_FAILURE_CLASSES: readonly string[] = ["alert-danger", "alert-warning", "alert-error"];
const MESSAGE_PANEL_ID = "painel-erros";
const MESSAGE_LIST_CLASSES: readonly string[] = ["erros", "error", "warning", ...PANEL_SUCCESS_CLASSES];

/** A task page whose upload form is missing, ambiguous or not one this client can submit. */
export class SubmissionFormError extends ParseError {}

export interface SubmissionForm {
  /** The form's action, as written (relative to the host). */
  readonly action: string;
  readonly fileField: string;
  /** Every other field, in document order, with the pressed button among them. */
  readonly fields: ReadonlyArray<readonly [string, string]>;
  /** Visible fields left at the value SIGAA rendered. */
  readonly defaultedFields: readonly string[];
}

export interface SubmissionAnswer {
  readonly status: SubmissionStatus;
  /** SIGAA's messages on the answer, e-mail addresses masked. */
  readonly messages: readonly string[];
}

export function parseSubmissionForm(html: string): SubmissionForm {
  const soup = parseHtml(html);
  const form = uploadForm(soup);
  const fileInputs = inputsOfType(form, "file");
  if (fileInputs.length > 1) throw new SubmissionFormError("several file fields in the upload form; refusing to guess");
  if (!fileInputs[0].attr("name")) throw new SubmissionFormError("the upload form's file field has no name");
  if (form.attr("enctype").toLowerCase() !== MULTIPART) {
    throw new SubmissionFormError(`the upload form is not ${MULTIPART}`);
  }
  if (form.attr("method").toLowerCase() !== POST) throw new SubmissionFormError("the upload form is not a POST");
  if (!form.attr("action")) throw new SubmissionFormError("the upload form has no action");
  const button = sendButton(form);
  const posted = postedControls(form, button);
  if (!posted.some(([name]) => name === VIEWSTATE)) throw new SubmissionFormError("the upload form has no JSF ViewState");
  return {
    action: form.attr("action"),
    fileField: fileInputs[0].attr("name"),
    fields: posted.map(([name, value]) => [name, value] as const),
    defaultedFields: posted.filter(([, , visible]) => visible).map(([name]) => name),
  };
}

export function parseSubmissionAnswer(html: string): SubmissionAnswer {
  const soup = parseHtml(html);
  const failures = [...panelMessages(soup, false), ...alertMessages(soup, ALERT_FAILURE_CLASSES)];
  const successes = [...panelMessages(soup, true), ...alertMessages(soup, ALERT_SUCCESS_CLASSES)];
  const acknowledged = failures.length === 0 && successes.some(isSuccessSentence);
  return {
    status: acknowledged ? STATUS_SUBMITTED : STATUS_UNKNOWN,
    messages: [...successes, ...failures].map(maskEmails),
  };
}

function uploadForm(soup: Soup): Element {
  const forms = soup.findAll("form").filter(form => inputsOfType(form, "file").length > 0);
  if (forms.length === 1) return forms[0];
  if (forms.length > 1) throw new SubmissionFormError("several upload forms on the task page; refusing to guess");
  const closed = soup.findString(TASK_CLOSED_NOTICE_RE);
  if (closed !== null) throw new SubmissionFormError(`the task is not open for submission: ${clean(closed.data)}`);
  throw new SubmissionFormError("no file upload form on the task page (the task may be closed or take no file)");
}

function controls(form: Element): Element[] {
  return [...form.descendantElements()].filter(element => CONTROL_TAGS.has(element.name));
}

function inputType(control: Element): string {
  return control.attr("type", "text").toLowerCase();
}

function inputsOfType(form: Element, type: string): Element[] {
  return controls(form).filter(control => control.name === "input" && inputType(control) === type);
}

function isSubmitControl(control: Element): boolean {
  if (control.name === "button") return control.attr("type", DEFAULT_BUTTON_TYPE).toLowerCase() === DEFAULT_BUTTON_TYPE;
  return control.name === "input" && inputType(control) === "submit";
}

function buttonLabel(control: Element): string {
  return control.name === "button" ? control.getText(" ", true) : control.attr("value");
}

function sendButton(form: Element): Element {
  const sending = controls(form).filter(control => isSubmitControl(control) && SUBMIT_LABEL_RE.test(fold(buttonLabel(control))));
  if (sending.length !== 1 || !sending[0].attr("name")) {
    throw new SubmissionFormError('the upload form must have exactly one "Enviar" button, with a name; refusing to guess');
  }
  return sending[0];
}

/** [name, value, visible] of each control a browser would post when `button` is pressed. */
function postedControls(form: Element, button: Element): [string, string, boolean][] {
  const posted: [string, string, boolean][] = [];
  for (const control of controls(form)) {
    const name = control.attr("name");
    if (!name || control.has("disabled")) continue;
    if (control === button) {
      posted.push([name, buttonLabel(control), false]);
    } else if (control.name === "textarea") {
      posted.push([name, control.getText(), true]);
    } else if (control.name === "select") {
      posted.push(...selectedOptions(control).map((value): [string, string, boolean] => [name, value, true]));
    } else if (control.name === "input") {
      const type = inputType(control);
      if (UNPOSTED_INPUT_TYPES.has(type)) continue;
      if (CHECKABLE_INPUT_TYPES.has(type)) {
        if (control.has("checked")) posted.push([name, control.attr("value", DEFAULT_CHECKBOX_VALUE), true]);
      } else {
        posted.push([name, control.attr("value"), type !== "hidden"]);
      }
    }
  }
  return posted;
}

/** The values a browser posts for an untouched select: its selected options, else a single select's first. */
function selectedOptions(select: Element): string[] {
  const options = select.findAll("option").filter(option => !option.has("disabled"));
  const selected = options.filter(option => option.has("selected"));
  let chosen: Element[];
  if (select.has("multiple")) chosen = selected;
  else chosen = selected.length > 0 ? selected.slice(-1) : options.slice(0, 1);
  return chosen.map(option => option.get("value") ?? option.getText("", true));
}

function panelMessages(soup: Soup, successes: boolean): string[] {
  const lists = soup.findAll("ul").filter(list => list.classes.some(name => MESSAGE_LIST_CLASSES.includes(name))
    || list.findParent("div", { attrs: { id: MESSAGE_PANEL_ID } }) !== null);
  return lists
    .filter(list => list.classes.some(name => PANEL_SUCCESS_CLASSES.includes(name)) === successes)
    .flatMap(list => list.findAll("li").map(item => clean(item.getText(" ", true))))
    .filter(Boolean);
}

function alertMessages(soup: Soup, alertClasses: readonly string[]): string[] {
  return soup.findAll("div", { class: "alert" })
    .filter(alert => alert.classes.some(name => alertClasses.includes(name)))
    .flatMap(alert => {
      const items = alert.findAll("li");
      return (items.length > 0 ? items : [alert]).map(item => clean(item.getText(" ", true)));
    })
    .filter(Boolean);
}

function isSuccessSentence(message: string): boolean {
  const folded = fold(message);
  return SUCCESS_SENTENCES.some(sentence => folded.startsWith(sentence)) && !NEGATION_RE.test(folded);
}
